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

/**
 * Pure, deterministic routing gate guaranteeing strict single-group isolation
 * on a shared Personal + Business WhatsApp number.
 */
export function classifyIncomingMessage(input: {
  remoteJid: string;
  waMessageId: string;
  fromMe: boolean;
  body: string;
  targetGroupJid: string;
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

  const target = normalizeJid(input.targetGroupJid);

  // 1. Target Business Group
  if (target && isGroupJid(target) && remote === target) {
    if (input.fromMe) {
      return { kind: 'owner_group_message' };
    }
    return { kind: 'member_group_message' };
  }

  // 2. Optional Owner Self-Chat Approval Companion (never other DMs!)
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

  // 3. Hard Drop: ALL personal/business DMs and ALL other groups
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
  private selfChatApprovalsEnabled: boolean;
  private readonly sentMessageIds = new Set<string>();
  private readonly rawMessageCache = new Map<string, WAMessage>();
  private stopped = false;

  constructor(private readonly config: AppConfig) {
    super();
    this.targetGroupJid = config.targetGroupJid;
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
    this.targetGroupJid = jid.trim();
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

        const route = classifyIncomingMessage({
          remoteJid: normalized.remoteJid,
          waMessageId: normalized.waMessageId,
          fromMe: normalized.fromMe,
          body: normalized.body,
          targetGroupJid: this.targetGroupJid,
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
        jid: g.id,
        subject: g.subject || g.id,
        participantCount: g.participants?.length ?? 0,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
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
    let attachment: IncomingNormalizedMessage['attachment'];

    if (content.conversation) {
      body = content.conversation;
    } else if (content.extendedTextMessage) {
      body = content.extendedTextMessage.text ?? '';
      quotedWaMessageId = content.extendedTextMessage.contextInfo?.stanzaId ?? null;
    } else if (content.imageMessage) {
      mediaType = 'image';
      body = content.imageMessage.caption ?? '';
      quotedWaMessageId = content.imageMessage.contextInfo?.stanzaId ?? null;
      attachment = {
        mimeType: content.imageMessage.mimetype ?? 'image/jpeg',
        download: async () => (await downloadMediaMessage(raw, 'buffer', {})) as Buffer,
      };
    } else if (content.documentMessage) {
      const mime = content.documentMessage.mimetype ?? 'application/octet-stream';
      mediaType = mime.includes('pdf') ? 'pdf' : 'document';
      body = content.documentMessage.caption ?? '';
      quotedWaMessageId = content.documentMessage.contextInfo?.stanzaId ?? null;
      attachment = {
        mimeType: mime,
        fileName: content.documentMessage.fileName ?? undefined,
        download: async () => (await downloadMediaMessage(raw, 'buffer', {})) as Buffer,
      };
    } else if (content.audioMessage) {
      mediaType = 'audio';
      body = '';
      quotedWaMessageId = content.audioMessage.contextInfo?.stanzaId ?? null;
      attachment = {
        mimeType: content.audioMessage.mimetype ?? 'audio/ogg',
        download: async () => (await downloadMediaMessage(raw, 'buffer', {})) as Buffer,
      };
    } else {
      return null;
    }

    return {
      waMessageId,
      remoteJid,
      senderJid,
      senderName,
      fromMe,
      mediaType,
      body: body.trim(),
      quotedWaMessageId,
      timestampMs,
      attachment,
      rawMessage: raw,
    };
  }
}
