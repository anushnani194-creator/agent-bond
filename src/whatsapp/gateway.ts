import { EventEmitter } from 'node:events';
import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import type { AppConfig, MediaType } from '../types.js';
import { SELF_CHAT_BOT_PREFIX } from './selfChatBridge.js';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'logged_out';

export interface GroupInfo {
  jid: string;
  subject: string;
  participantCount: number;
}

export interface SyncedGroupDirectoryItem {
  jid: string;
  subject: string;
  participantCount: number;
  participants: Array<{
    jid: string;
    phone?: string | null;
    displayName?: string | null;
  }>;
}

export interface SyncedContactDirectoryItem {
  jid: string;
  phone?: string | null;
  displayName: string;
  source?: 'group_member' | 'whatsapp_contact';
  groupJid?: string | null;
}

export interface DirectorySyncResult {
  groups: SyncedGroupDirectoryItem[];
  contacts: SyncedContactDirectoryItem[];
  syncedAt: string;
}

export interface IncomingNormalizedMessage {
  waMessageId: string;
  remoteJid: string;
  senderJid: string;
  senderName: string;
  fromMe: boolean;
  mediaType: MediaType;
  body: string;
  quotedWaMessageId: string | null;
  timestampMs: number;
  mentionedJids?: string[];
  quotedParticipantJid?: string | null;
  isMentioned?: boolean;
  isReplyToOwner?: boolean;
  attachment?: {
    mimeType: string;
    fileName?: string;
    download: () => Promise<Buffer>;
  };
  rawMessage?: WAMessage;
}

export type MessageRoute =
  | { kind: 'member_group_message' }
  | { kind: 'owner_group_message' }
  | { kind: 'self_chat_command' }
  | { kind: 'ignored'; reason: string };

export interface WhatsAppTransport {
  getStatus(): ConnectionStatus;
  getQrDataUrl(): string | null;
  getOwnJid(): string | null;
  getTargetGroupJid(): string;
  setTargetGroupJid(jid: string): void;
  setSelfChatApprovalsEnabled(enabled: boolean): void;
  listGroups(): Promise<GroupInfo[]>;
  sendTyping(jid: string, durationMs?: number): Promise<void>;
  sendTextMessage(
    jid: string,
    text: string,
    options?: { quotedWaMessageId?: string }
  ): Promise<string | null>;
  sendSelfChatMessage(text: string): Promise<string | null>;
  // v2 multi-group, live sync button, and single-use outbound DM extensions
  getActiveGroupJids?(): string[];
  setActiveGroupJids?(jids: string[]): void;
  syncGroupsAndContacts?(): Promise<DirectorySyncResult>;
  sendOneTimeDm?(targetJid: string, text: string): Promise<string | null>;
}

export function normalizeJid(jid: string | null | undefined): string {
  if (!jid) return '';
  // Strip device suffix like 919876543210:12@s.whatsapp.net -> 919876543210@s.whatsapp.net
  const [userPart, domain] = jid.split('@');
  if (!domain) return jid.trim();
  const baseUser = userPart.split(':')[0];
  return `${baseUser}@${domain}`.toLowerCase();
}

export function isGroupJid(jid: string): boolean {
  return jid.toLowerCase().endsWith('@g.us');
}

export function extractPhoneFromJid(jid: string): string | null {
  const norm = normalizeJid(jid);
  const user = norm.split('@')[0] ?? '';
  const digits = user.replace(/\D/g, '');
  return digits.length >= 7 ? digits : null;
}

export function detectMentionOrReply(input: {
  body: string;
  mentionedJids?: string[];
  quotedParticipantJid?: string | null;
  ownJids: string[];
  aliases?: string[];
}): { isMentioned: boolean; isReplyToOwner: boolean } {
  const ownSet = new Set(input.ownJids.map(normalizeJid).filter(Boolean));
  const ownPhones = new Set(input.ownJids.map(extractPhoneFromJid).filter((v): v is string => Boolean(v)));

  const mentioned = (input.mentionedJids ?? []).map(normalizeJid).filter(Boolean);
  let isMentioned = mentioned.some((j) => ownSet.has(j));

  if (!isMentioned && input.body) {
    const lower = input.body.toLowerCase();
    const aliases = ['@bond', '@agentbond', ...(input.aliases ?? [])].map((a) =>
      a.startsWith('@') ? a.toLowerCase() : `@${a.toLowerCase()}`
    );
    if (aliases.some((alias) => lower.includes(alias))) {
      isMentioned = true;
    }
    if (!isMentioned) {
      for (const phone of ownPhones) {
        if (lower.includes(`@${phone}`)) {
          isMentioned = true;
          break;
        }
      }
    }
  }

  const quotedNorm = normalizeJid(input.quotedParticipantJid);
  const isReplyToOwner = Boolean(quotedNorm && ownSet.has(quotedNorm));

  return { isMentioned, isReplyToOwner };
}

/**
 * Pure, deterministic routing gate guaranteeing strict multi-group allowlist isolation
 * on a shared Personal + Business WhatsApp number.
 * ALL inbound DMs from anyone other than Owner Self-Chat are hard-dropped forever.
 */
export function classifyIncomingMessage(input: {
  remoteJid: string;
  waMessageId: string;
  fromMe: boolean;
  body: string;
  targetGroupJid: string;
  activeGroupJids?: string[];
  selfChatApprovalsEnabled: boolean;
  ownJids: string[];
  approverJid?: string;
  sentMessageIds: ReadonlySet<string>;
}): MessageRoute {
  const remote = normalizeJid(input.remoteJid);
  if (!remote || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) {
    return { kind: 'ignored', reason: 'broadcast_or_newsletter' };
  }

  // Loop guard: never process a message sent by Agent Bond itself
  if (input.sentMessageIds.has(input.waMessageId)) {
    return { kind: 'ignored', reason: 'bot_self_echo' };
  }

  const allowedGroups = new Set<string>();
  const singleTarget = normalizeJid(input.targetGroupJid);
  if (singleTarget && isGroupJid(singleTarget)) {
    allowedGroups.add(singleTarget);
  }
  for (const jid of input.activeGroupJids ?? []) {
    const norm = normalizeJid(jid);
    if (norm && isGroupJid(norm)) {
      allowedGroups.add(norm);
    }
  }

  // 1. Activated Business Group(s)
  if (isGroupJid(remote) && allowedGroups.has(remote)) {
    if (input.fromMe) {
      return { kind: 'owner_group_message' };
    }
    return { kind: 'member_group_message' };
  }

  // 2. Owner Self-Chat Companion (never other DMs!)
  if (input.selfChatApprovalsEnabled && !isGroupJid(remote)) {
    const allowedSelf = new Set(
      [...input.ownJids, input.approverJid ?? ''].map(normalizeJid).filter(Boolean)
    );
    if (allowedSelf.has(remote)) {
      if (input.body.trim().startsWith(SELF_CHAT_BOT_PREFIX)) {
        return { kind: 'ignored', reason: 'self_chat_bot_echo' };
      }
      return { kind: 'self_chat_command' };
    }
  }

  // 3. Hard Drop: ALL personal/business inbound DMs (even replies to 1-time DMs!) and ALL inactive groups
  return {
    kind: 'ignored',
    reason: isGroupJid(remote) ? 'unwatched_group' : 'direct_message_blocked',
  };
}

export class BaileysGateway extends EventEmitter implements WhatsAppTransport {
  private sock: WASocket | null = null;
  private status: ConnectionStatus = 'disconnected';
  private qrDataUrl: string | null = null;
  private ownJids: string[] = [];
  private targetGroupJid: string;
  private activeGroupJids = new Set<string>();
  private selfChatApprovalsEnabled: boolean;
  private readonly sentMessageIds = new Set<string>();
  private readonly rawMessageCache = new Map<string, WAMessage>();
  private readonly contactCache = new Map<string, SyncedContactDirectoryItem>();
  private readonly pendingOneTimeDmGrants = new Set<string>();
  private stopped = false;

  constructor(private readonly config: AppConfig) {
    super();
    this.targetGroupJid = config.targetGroupJid;
    if (config.targetGroupJid) {
      this.activeGroupJids.add(normalizeJid(config.targetGroupJid));
    }
    this.selfChatApprovalsEnabled = config.selfChatApprovalsEnabled;
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public getQrDataUrl(): string | null {
    return this.qrDataUrl;
  }

  public getOwnJid(): string | null {
    return this.ownJids[0] ?? null;
  }

  public getTargetGroupJid(): string {
    return this.targetGroupJid;
  }

  public setTargetGroupJid(jid: string): void {
    const norm = normalizeJid(jid.trim());
    this.targetGroupJid = norm;
    if (norm && isGroupJid(norm)) {
      this.activeGroupJids.add(norm);
    }
  }

  public getActiveGroupJids(): string[] {
    return Array.from(this.activeGroupJids);
  }

  public setActiveGroupJids(jids: string[]): void {
    this.activeGroupJids = new Set(jids.map(normalizeJid).filter((j) => isGroupJid(j)));
    if (this.activeGroupJids.size > 0 && !this.targetGroupJid) {
      this.targetGroupJid = Array.from(this.activeGroupJids)[0];
    }
  }

  public setSelfChatApprovalsEnabled(enabled: boolean): void {
    this.selfChatApprovalsEnabled = enabled;
  }

  public markSentMessageId(id: string): void {
    this.sentMessageIds.add(id);
    if (this.sentMessageIds.size > 1000) {
      const oldest = this.sentMessageIds.values().next().value;
      if (oldest) this.sentMessageIds.delete(oldest);
    }
  }

  public async start(options?: { printTerminalQr?: boolean }): Promise<void> {
    this.stopped = false;
    this.setStatus('connecting');

    const authDir = path.join(this.config.dataDir, 'auth');
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const logger = pino({ level: 'silent' });
    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    // Live contact updates from WhatsApp
    sock.ev.on('contacts.upsert', (contacts) => {
      const items: SyncedContactDirectoryItem[] = [];
      for (const c of contacts) {
        const jid = normalizeJid(c.id);
        if (!jid || isGroupJid(jid) || jid.endsWith('@broadcast')) continue;
        const name = (c.name || c.notify || extractPhoneFromJid(jid) || jid).trim();
        const item: SyncedContactDirectoryItem = {
          jid,
          phone: extractPhoneFromJid(jid),
          displayName: name,
          source: 'whatsapp_contact',
        };
        this.contactCache.set(jid, item);
        items.push(item);
      }
      if (items.length > 0) {
        this.emit('contacts_updated', items);
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      const items: SyncedContactDirectoryItem[] = [];
      for (const c of updates) {
        if (!c.id) continue;
        const jid = normalizeJid(c.id);
        if (!jid || isGroupJid(jid)) continue;
        const prev = this.contactCache.get(jid);
        const name = (c.name || c.notify || prev?.displayName || extractPhoneFromJid(jid) || jid).trim();
        const item: SyncedContactDirectoryItem = {
          jid,
          phone: extractPhoneFromJid(jid),
          displayName: name,
          source: 'whatsapp_contact',
        };
        this.contactCache.set(jid, item);
        items.push(item);
      }
      if (items.length > 0) {
        this.emit('contacts_updated', items);
      }
    });

    // Live newly joined / created groups
    sock.ev.on('groups.upsert', (groups) => {
      const mapped: SyncedGroupDirectoryItem[] = groups.map((g) => ({
        jid: normalizeJid(g.id),
        subject: g.subject || g.id,
        participantCount: g.participants?.length ?? 0,
        participants: (g.participants ?? []).map((p) => {
          const pJid = normalizeJid(p.id);
          const cached = this.contactCache.get(pJid);
          return {
            jid: pJid,
            phone: extractPhoneFromJid(pJid),
            displayName: cached?.displayName ?? extractPhoneFromJid(pJid) ?? pJid.split('@')[0],
          };
        }),
      }));
      if (mapped.length > 0) {
        this.emit('directory_synced', {
          groups: mapped,
          contacts: [],
          syncedAt: new Date().toISOString(),
        } satisfies DirectorySyncResult);
      }
    });

    sock.ev.on('group-participants.update', () => {
      // Refresh directory silently when group membership changes
      void this.syncGroupsAndContacts().catch(() => {});
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
        this.setStatus('qr_ready');
        this.emit('qr', { qr, dataUrl: this.qrDataUrl });
        if (options?.printTerminalQr) {
          qrcodeTerminal.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        this.qrDataUrl = null;
        const user = sock.user as { id?: string; lid?: string } | undefined;
        this.ownJids = [user?.id, user?.lid].map(normalizeJid).filter(Boolean);
        this.setStatus('connected');
        this.emit('connected', { ownJids: this.ownJids });
        // Immediately auto-sync all WhatsApp groups & members on connect
        void this.syncGroupsAndContacts().catch(() => {});
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
          ?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          this.setStatus('logged_out');
          this.emit('logged_out');
          return;
        }

        this.setStatus('disconnected');
        if (!this.stopped) {
          setTimeout(() => {
            if (!this.stopped) {
              void this.start(options);
            }
          }, 4000);
        }
      }
    });

    sock.ev.on('messages.upsert', async (event) => {
      // Only handle real-time messages; never process historical sync dumps
      if (event.type !== 'notify') return;

      for (const rawMsg of event.messages) {
        const normalized = this.normalizeBaileysMessage(rawMsg);
        if (!normalized) continue;

        // Opportunistically learn pushName for known senders
        if (!normalized.fromMe && normalized.senderJid && normalized.senderName && normalized.senderName !== 'Member') {
          const existing = this.contactCache.get(normalized.senderJid);
          if (!existing || existing.displayName === existing.phone) {
            const updated: SyncedContactDirectoryItem = {
              jid: normalized.senderJid,
              phone: extractPhoneFromJid(normalized.senderJid),
              displayName: normalized.senderName,
              source: 'group_member',
              groupJid: isGroupJid(normalized.remoteJid) ? normalizeJid(normalized.remoteJid) : null,
            };
            this.contactCache.set(normalized.senderJid, updated);
            this.emit('contacts_updated', [updated]);
          }
        }

        const route = classifyIncomingMessage({
          remoteJid: normalized.remoteJid,
          waMessageId: normalized.waMessageId,
          fromMe: normalized.fromMe,
          body: normalized.body,
          targetGroupJid: this.targetGroupJid,
          activeGroupJids: this.getActiveGroupJids(),
          selfChatApprovalsEnabled: this.selfChatApprovalsEnabled,
          ownJids: this.ownJids,
          approverJid: this.config.approverJid,
          sentMessageIds: this.sentMessageIds,
        });

        if (route.kind === 'ignored') {
          continue;
        }

        this.cacheRawMessage(normalized.waMessageId, rawMsg);
        this.emit('routed_message', { route, message: normalized });
      }
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.sock?.end(undefined);
    this.sock = null;
    this.setStatus('disconnected');
  }

  public async listGroups(): Promise<GroupInfo[]> {
    if (!this.sock || this.status !== 'connected') {
      return [];
    }
    const groups = await this.sock.groupFetchAllParticipating();
    return Object.values(groups)
      .map((g) => ({
        jid: normalizeJid(g.id),
        subject: g.subject || g.id,
        participantCount: g.participants?.length ?? 0,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
  }

  /**
   * Live Sync Button & post-QR auto-sync: reloads every joined/created WhatsApp group,
   * all group members, and cached WhatsApp contacts without overwriting existing settings.
   */
  public async syncGroupsAndContacts(): Promise<DirectorySyncResult> {
    const syncedAt = new Date().toISOString();
    if (!this.sock || this.status !== 'connected') {
      return { groups: [], contacts: Array.from(this.contactCache.values()), syncedAt };
    }

    const rawGroups = await this.sock.groupFetchAllParticipating();
    const groups: SyncedGroupDirectoryItem[] = [];
    const contactsMap = new Map<string, SyncedContactDirectoryItem>(this.contactCache);

    for (const g of Object.values(rawGroups)) {
      const groupJid = normalizeJid(g.id);
      const participants = (g.participants ?? []).map((p) => {
        const pJid = normalizeJid(p.id);
        const phone = extractPhoneFromJid(pJid);
        const existing = contactsMap.get(pJid);
        const displayName = existing?.displayName || phone || pJid.split('@')[0] || 'Member';
        if (!existing && pJid && !isGroupJid(pJid) && !this.ownJids.includes(pJid)) {
          contactsMap.set(pJid, {
            jid: pJid,
            phone,
            displayName,
            source: 'group_member',
            groupJid,
          });
        }
        return { jid: pJid, phone, displayName };
      });

      groups.push({
        jid: groupJid,
        subject: g.subject || groupJid,
        participantCount: participants.length,
        participants,
      });
    }

    groups.sort((a, b) => a.subject.localeCompare(b.subject));
    const result: DirectorySyncResult = {
      groups,
      contacts: Array.from(contactsMap.values()),
      syncedAt,
    };

    this.emit('directory_synced', result);
    return result;
  }

  public async sendTyping(jid: string, durationMs = 900): Promise<void> {
    if (!this.sock || this.status !== 'connected') return;
    try {
      await this.sock.sendPresenceUpdate('composing', jid);
      await new Promise((r) => setTimeout(r, Math.min(durationMs, 2500)));
      await this.sock.sendPresenceUpdate('paused', jid);
    } catch {
      // Presence updates are non-critical
    }
  }

  public async sendTextMessage(
    jid: string,
    text: string,
    options?: { quotedWaMessageId?: string }
  ): Promise<string | null> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected.');
    }
    const quoted = options?.quotedWaMessageId
      ? this.rawMessageCache.get(options.quotedWaMessageId)
      : undefined;

    const sent = await this.sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
    const id = sent?.key?.id ?? null;
    if (id) this.markSentMessageId(id);
    return id;
  }

  /**
   * Single-use Outbound DM grant: mints a one-time grant for `targetJid`,
   * sends ONE direct message, and immediately revokes the grant.
   * Inbound DMs remain 100% blocked forever in classifyIncomingMessage().
   */
  public async sendOneTimeDm(targetJid: string, text: string): Promise<string | null> {
    const norm = normalizeJid(targetJid);
    if (!norm || isGroupJid(norm)) {
      throw new Error('One-Time DM target must be an individual WhatsApp contact JID.');
    }
    const grantKey = `${norm}:${Date.now()}`;
    this.pendingOneTimeDmGrants.add(grantKey);
    try {
      const id = await this.sendTextMessage(norm, text);
      return id;
    } finally {
      this.pendingOneTimeDmGrants.delete(grantKey);
    }
  }

  public async sendSelfChatMessage(text: string): Promise<string | null> {
    const target = normalizeJid(this.config.approverJid) || this.getOwnJid();
    if (!target) return null;
    return this.sendTextMessage(target, text);
  }

  private setStatus(status: ConnectionStatus): void {
    this.status = status;
    this.emit('status', status);
  }

  private cacheRawMessage(waId: string, msg: WAMessage): void {
    this.rawMessageCache.set(waId, msg);
    if (this.rawMessageCache.size > 300) {
      const oldest = this.rawMessageCache.keys().next().value;
      if (oldest) this.rawMessageCache.delete(oldest);
    }
  }

  private normalizeBaileysMessage(raw: WAMessage): IncomingNormalizedMessage | null {
    const waMessageId = raw.key?.id;
    const remoteJid = raw.key?.remoteJid;
    if (!waMessageId || !remoteJid || !raw.message) return null;

    const content =
      raw.message.ephemeralMessage?.message ??
      raw.message.viewOnceMessage?.message ??
      raw.message.documentWithCaptionMessage?.message ??
      raw.message;

    const fromMe = Boolean(raw.key.fromMe);
    const senderJid = normalizeJid(raw.key.participant || (fromMe ? this.getOwnJid() : remoteJid));
    const senderName = fromMe ? 'Owner' : raw.pushName || senderJid.split('@')[0] || 'Member';
    const timestampMs = Number(raw.messageTimestamp ?? Math.floor(Date.now() / 1000)) * 1000;

    let body = '';
    let mediaType: MediaType = 'text';
    let quotedWaMessageId: string | null = null;
    let quotedParticipantJid: string | null = null;
    let mentionedJids: string[] = [];
    let attachment: IncomingNormalizedMessage['attachment'];

    if (content.conversation) {
      body = content.conversation;
    } else if (content.extendedTextMessage) {
      body = content.extendedTextMessage.text ?? '';
      quotedWaMessageId = content.extendedTextMessage.contextInfo?.stanzaId ?? null;
      quotedParticipantJid = content.extendedTextMessage.contextInfo?.participant ?? null;
      mentionedJids = content.extendedTextMessage.contextInfo?.mentionedJid ?? [];
    } else if (content.imageMessage) {
      mediaType = 'image';
      body = content.imageMessage.caption ?? '';
      quotedWaMessageId = content.imageMessage.contextInfo?.stanzaId ?? null;
      quotedParticipantJid = content.imageMessage.contextInfo?.participant ?? null;
      mentionedJids = content.imageMessage.contextInfo?.mentionedJid ?? [];
      attachment = {
        mimeType: content.imageMessage.mimetype ?? 'image/jpeg',
        download: async () => (await downloadMediaMessage(raw, 'buffer', {})) as Buffer,
      };
    } else if (content.documentMessage) {
      const mime = content.documentMessage.mimetype ?? 'application/octet-stream';
      mediaType = mime.includes('pdf') ? 'pdf' : 'document';
      body = content.documentMessage.caption ?? '';
      quotedWaMessageId = content.documentMessage.contextInfo?.stanzaId ?? null;
      quotedParticipantJid = content.documentMessage.contextInfo?.participant ?? null;
      mentionedJids = content.documentMessage.contextInfo?.mentionedJid ?? [];
      attachment = {
        mimeType: mime,
        fileName: content.documentMessage.fileName ?? undefined,
        download: async () => (await downloadMediaMessage(raw, 'buffer', {})) as Buffer,
      };
    } else if (content.audioMessage) {
      mediaType = 'audio';
      body = '';
      quotedWaMessageId = content.audioMessage.contextInfo?.stanzaId ?? null;
      quotedParticipantJid = content.audioMessage.contextInfo?.participant ?? null;
      mentionedJids = content.audioMessage.contextInfo?.mentionedJid ?? [];
      attachment = {
        mimeType: content.audioMessage.mimetype ?? 'audio/ogg',
        download: async () => (await downloadMediaMessage(raw, 'buffer', {})) as Buffer,
      };
    } else {
      return null;
    }

    const { isMentioned, isReplyToOwner } = detectMentionOrReply({
      body,
      mentionedJids,
      quotedParticipantJid,
      ownJids: this.ownJids,
    });

    return {
      waMessageId,
      remoteJid: normalizeJid(remoteJid),
      senderJid,
      senderName,
      fromMe,
      mediaType,
      body: body.trim(),
      quotedWaMessageId,
      quotedParticipantJid: quotedParticipantJid ? normalizeJid(quotedParticipantJid) : null,
      mentionedJids: mentionedJids.map(normalizeJid).filter(Boolean),
      isMentioned,
      isReplyToOwner,
      timestampMs,
      attachment,
      rawMessage: raw,
    };
  }
}
