import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import makeWASocket, {
  decryptPollVote,
  normalizeMessageContent,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WAMessage,
  type WAVersion,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import type { AppConfig, MediaType } from '../types.js';

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'reconnecting'
  | 'qr_ready'
  | 'connected'
  | 'logged_out';

export interface DisconnectInfo {
  code: number | null;
  reason: string;
  at: string;
}

/**
 * What the Owner sees: is WhatsApp really working, not just "connected"?
 *  - working        connected and messages are arriving
 *  - not_receiving  connected, but nothing has arrived for a long time (stuck) → Reconnect
 *  - broken_link    your own messages can't be decrypted (link to your phone is broken) → Re-link
 *  - reconnecting / disconnected / logged_out / qr_ready / connecting — as the status says
 */
export type ConnectionHealth = 'working' | 'not_receiving' | 'broken_link' | ConnectionStatus;

export interface ConnectionInfo {
  status: ConnectionStatus;
  health: ConnectionHealth;
  connectedSince: string | null;
  reconnectAttempts: number;
  nextRetryAt: string | null;
  lastDisconnect: DisconnectInfo | null;
  /** When WhatsApp last delivered any message, in any chat. */
  lastMessageAt: string | null;
  /** First successful connect of this run (not reset by reconnects, so they can't hide a deaf link). */
  watchingSince: string | null;
  /** Your own messages we couldn't decrypt in the last 30 minutes. */
  ownDecryptFailures: number;
}

/** Nothing at all for this long while "connected" (65 groups) means it is stuck, not quiet. */
export const NOT_RECEIVING_AFTER_MS = 45 * 60_000;

export function computeHealth(info: Omit<ConnectionInfo, 'health'>, now = Date.now()): ConnectionHealth {
  if (info.status !== 'connected') return info.status;
  if (info.ownDecryptFailures >= 3) return 'broken_link';
  const since = info.lastMessageAt ?? info.watchingSince;
  if (since && now - Date.parse(since) > NOT_RECEIVING_AFTER_MS) return 'not_receiving';
  return 'working';
}

/** Human-readable meaning of Baileys/WhatsApp disconnect status codes. */
export function describeDisconnectCode(code: number | null | undefined): string {
  switch (code) {
    case DisconnectReason.loggedOut:
      return 'Logged out from phone (linked device removed)';
    case DisconnectReason.connectionReplaced:
      return 'Replaced by another session using the same login (is a second Agent Bond running?)';
    case DisconnectReason.restartRequired:
      return 'WhatsApp asked for a restart (normal right after pairing)';
    case DisconnectReason.connectionLost:
      return 'Connection lost / keep-alive timed out';
    case DisconnectReason.connectionClosed:
      return 'Connection closed by server';
    case DisconnectReason.badSession:
      return 'Bad session data';
    case DisconnectReason.multideviceMismatch:
      return 'Multi-device mismatch';
    case DisconnectReason.forbidden:
      return 'Forbidden (account restricted)';
    case DisconnectReason.unavailableService:
      return 'WhatsApp service unavailable';
    case 405:
      return 'WhatsApp rejected the client version (outdated) — fetching the latest version';
    default:
      return code ? `Disconnected (code ${code})` : 'Disconnected (network error)';
  }
}

/**
 * Reconnect delay policy: exponential backoff with jitter, capped. Exported for tests.
 * Returns null when we must NOT auto-reconnect.
 */
export function computeReconnectDelayMs(
  code: number | null | undefined,
  attempt: number,
  random: () => number = Math.random
): number | null {
  if (code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden) return null;
  if (code === DisconnectReason.restartRequired) return 500;
  const jitter = Math.floor(random() * 1000);
  if (code === DisconnectReason.connectionReplaced) {
    // Another client took over the session: fighting it in a tight loop makes both flap.
    return Math.min(10 * 60_000, 60_000 * Math.max(1, attempt)) + jitter;
  }
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, attempt - 1)) + jitter;
}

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
  /** Something the Owner typed in their own "Message yourself" chat. */
  | { kind: 'owner_self_chat' }
  /** Something the Owner typed in their "Bond Desk" group (a group with only the Owner in it). */
  | { kind: 'owner_desk' }
  | { kind: 'ignored'; reason: string };

/** Every message the agent writes in the Owner's self-chat starts with this, so it never reads its own notices. */
export const SELF_CHAT_AGENT_PREFIX = '🤖';

export interface WhatsAppTransport {
  getStatus(): ConnectionStatus;
  getConnectionInfo?(): ConnectionInfo;
  start?(options?: { printTerminalQr?: boolean }): Promise<void>;
  stop?(): Promise<void>;
  /** Drop the connection and connect again, keeping the login. */
  reconnectNow?(): Promise<void>;
  /** Forget this linked device (old login kept aside) and show a fresh QR code. */
  relink?(): Promise<void>;
  getQrDataUrl(): string | null;
  getOwnJid(): string | null;
  getTargetGroupJid(): string;
  setTargetGroupJid(jid: string): void;
  listGroups(): Promise<GroupInfo[]>;
  sendTyping(jid: string, durationMs?: number): Promise<void>;
  /** Set a persistent "typing…" / cleared presence in a chat (best-effort). */
  setTypingPresence?(jid: string, typing: boolean): Promise<void>;
  /** Send a file (PDF, Excel, image…) as a WhatsApp document. */
  sendDocument?(jid: string, filePath: string, caption?: string): Promise<string | null>;
  /** Send a file into the Owner's own "Message yourself" chat. */
  sendSelfDocument?(filePath: string, caption?: string): Promise<string | null>;
  sendTextMessage(
    jid: string,
    text: string,
    /** `mentions`: people tagged in `text` as `@<number>` (phone or private id; converted to what the group uses). */
    options?: { quotedWaMessageId?: string; mentions?: string[] }
  ): Promise<string | null>;
  // multi-group allowlist and directory sync
  getActiveGroupJids?(): string[];
  setActiveGroupJids?(jids: string[]): void;
  syncGroupsAndContacts?(): Promise<DirectorySyncResult>;
  // the Owner's own "Message yourself" chat
  sendSelfMessage?(text: string, options?: { quotedWaMessageId?: string }): Promise<string | null>;
  /** A tappable poll in the self-chat (single choice). Returns its id and the secret needed to read votes. */
  sendSelfPoll?(name: string, options: string[]): Promise<{ id: string; secret: string } | null>;
  /** Reads a vote on one of our polls: the chosen option names (empty = vote removed), or null if it can't be read. */
  readPollVote?(poll: { id: string; secret: string; options: string[] }, vote: { encPayload: Uint8Array; encIv: Uint8Array }, voterJid: string): string[] | null;
  editSelfMessage?(waMessageId: string, text: string): Promise<boolean>;
  /** The Bond Desk group: the Owner's private channel instead of the self-chat (null = self-chat). */
  getOwnerDeskJid?(): string | null;
  setOwnerDeskJid?(jid: string | null): void;
  /** Creates a group with only the Owner in it (WhatsApp may refuse; then it is made by hand). */
  createOwnerDesk?(subject: string): Promise<{ jid: string; subject: string; participantCount: number }>;
}

export function normalizeJid(jid: string | null | undefined): string {
  if (!jid) return '';
  // Strip device suffix like 919876543210:12@s.whatsapp.net -> 919876543210@s.whatsapp.net
  const [userPart, domain] = jid.split('@');
  if (!domain) return jid.trim();
  const baseUser = userPart.split(':')[0];
  return `${baseUser}@${domain}`.toLowerCase();
}

/**
 * WhatsApp now often names people by a private id (`…@lid`) and gives the phone number separately.
 * Prefer the phone-number id, so one person is one contact everywhere.
 */
export function preferPhoneJid(p: { id?: string | null; phoneNumber?: string | null; lid?: string | null }): string {
  const id = p.id ?? '';
  if (id.endsWith('@lid') && p.phoneNumber) return p.phoneNumber;
  return id || p.phoneNumber || p.lid || '';
}

export function isGroupJid(jid: string): boolean {
  return jid.toLowerCase().endsWith('@g.us');
}

export function extractPhoneFromJid(jid: string): string | null {
  const norm = normalizeJid(jid);
  if (norm.endsWith('@lid')) return null; // a private id, not a phone number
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
    const aliases = (input.aliases ?? []).map((a) =>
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
 * Direct messages are always ignored.
 */
export function classifyIncomingMessage(input: {
  remoteJid: string;
  waMessageId: string;
  fromMe: boolean;
  body: string;
  targetGroupJid: string;
  activeGroupJids?: string[];
  ownJids: string[];
  sentMessageIds: ReadonlySet<string>;
  /** The Owner's Bond Desk group. When set, the self-chat is a plain notepad. */
  deskJid?: string | null;
}): MessageRoute {
  const remote = normalizeJid(input.remoteJid);
  if (!remote || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) {
    return { kind: 'ignored', reason: 'broadcast_or_newsletter' };
  }

  // Loop guard: never process a message sent by Agent Bond itself
  if (input.sentMessageIds.has(input.waMessageId)) {
    return { kind: 'ignored', reason: 'bot_self_echo' };
  }

  // 0. The Bond Desk: only the Owner's own messages count, and it is never a team group.
  const desk = normalizeJid(input.deskJid);
  if (desk && remote === desk) {
    if (!input.fromMe) return { kind: 'ignored', reason: 'desk_other_member' };
    if (input.body.trim().startsWith(SELF_CHAT_AGENT_PREFIX)) return { kind: 'ignored', reason: 'desk_agent_echo' };
    return { kind: 'owner_desk' };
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

  // 2. The Owner's own "Message yourself" chat (never anyone else's DMs)
  if (!isGroupJid(remote) && input.fromMe) {
    const own = new Set(input.ownJids.map(normalizeJid).filter(Boolean));
    if (own.has(remote)) {
      if (desk) return { kind: 'ignored', reason: 'self_chat_notepad' };
      if (input.body.trim().startsWith(SELF_CHAT_AGENT_PREFIX)) return { kind: 'ignored', reason: 'self_chat_agent_echo' };
      return { kind: 'owner_self_chat' };
    }
  }

  // 3. Everything else is ignored: direct messages and groups the agent isn't switched on for
  return {
    kind: 'ignored',
    reason: isGroupJid(remote) ? 'unwatched_group' : 'direct_message_blocked',
  };
}

const DOC_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

/** Messages WhatsApp held for us longer than this are history, not something to answer now. */
const OFFLINE_MAX_AGE_MS = 6 * 3600_000;

export class BaileysGateway extends EventEmitter implements WhatsAppTransport {
  private sock: WASocket | null = null;
  private status: ConnectionStatus = 'disconnected';
  private qrDataUrl: string | null = null;
  private ownJids: string[] = [];
  private targetGroupJid: string;
  private activeGroupJids = new Set<string>();
  private readonly sentMessageIds = new Set<string>();
  /** Ids already handed to the app (WhatsApp can deliver one message twice around a reconnect). */
  private readonly seenMessageIds = new Set<string>();
  /** Last time WhatsApp delivered anything at all (any chat) — to notice a connection that stopped receiving. */
  private lastInboundMs = Date.now();
  private stallTimer: NodeJS.Timeout | null = null;
  /** When WhatsApp last handed us any message (any chat) — the "is it really receiving?" signal. */
  private lastMessageAt: string | null = null;
  private watchingSince: string | null = null;
  /** Times (ms) of our own messages we couldn't decrypt in the last 30 min — the link to the phone is broken. */
  private readonly ownDecryptFailures: number[] = [];
  private otherDecryptFailures = 0;
  private caughtUp = 0;
  private caughtUpTimer: NodeJS.Timeout | null = null;
  private readonly rawMessageCache = new Map<string, WAMessage>();
  private readonly contactCache = new Map<string, SyncedContactDirectoryItem>();
  private stopped = false;
  private socketGeneration = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private nextRetryAt: string | null = null;
  private connectedSince: string | null = null;
  private lastDisconnect: DisconnectInfo | null = null;
  private cachedVersion: WAVersion | null = null;
  private startOptions: { printTerminalQr?: boolean } | undefined;
  private readonly pendingGroupRefresh = new Set<string>();
  private groupRefreshTimer: NodeJS.Timeout | null = null;

  constructor(private readonly config: AppConfig) {
    super();
    this.targetGroupJid = config.targetGroupJid;
    if (config.targetGroupJid) {
      this.activeGroupJids.add(normalizeJid(config.targetGroupJid));
    }
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public getConnectionInfo(): ConnectionInfo {
    const cutoff = Date.now() - 30 * 60_000;
    const info = {
      status: this.status,
      connectedSince: this.connectedSince,
      reconnectAttempts: this.reconnectAttempts,
      nextRetryAt: this.nextRetryAt,
      lastDisconnect: this.lastDisconnect,
      lastMessageAt: this.lastMessageAt,
      watchingSince: this.watchingSince,
      ownDecryptFailures: this.ownDecryptFailures.filter((t) => t >= cutoff).length,
    };
    return { ...info, health: computeHealth(info) };
  }

  /**
   * Re-link (web app button): forget this linked device and show a fresh QR code. The old login is
   * moved aside (data/auth.replaced-<time>), never deleted, so it can be put back.
   */
  public async relink(): Promise<void> {
    await this.stop();
    const authDir = path.join(this.config.dataDir, 'auth');
    if (fs.existsSync(authDir)) {
      fs.renameSync(authDir, path.join(this.config.dataDir, `auth.replaced-${new Date().toISOString().replace(/[:.]/g, '-')}`));
    }
    this.ownDecryptFailures.length = 0;
    this.otherDecryptFailures = 0;
    this.lastMessageAt = null;
    this.watchingSince = null;
    this.reconnectAttempts = 0;
    this.cachedVersion = null;
    await this.start(this.startOptions);
  }

  /** Reconnect now (web app button): drop the socket and start a fresh one, keeping the login. */
  public async reconnectNow(): Promise<void> {
    this.reconnectAttempts = 0;
    this.teardownSocket();
    this.clearReconnectTimer();
    await this.start(this.startOptions);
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

  private ownerDeskJid: string | null = null;

  public getOwnerDeskJid(): string | null {
    return this.ownerDeskJid;
  }

  public setOwnerDeskJid(jid: string | null): void {
    const norm = normalizeJid(jid);
    this.ownerDeskJid = norm && isGroupJid(norm) ? norm : null;
  }

  public setActiveGroupJids(jids: string[]): void {
    this.activeGroupJids = new Set(jids.map(normalizeJid).filter((j) => isGroupJid(j)));
    if (this.activeGroupJids.size > 0 && !this.targetGroupJid) {
      this.targetGroupJid = Array.from(this.activeGroupJids)[0];
    }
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
    this.startOptions = options;
    this.clearReconnectTimer();
    this.setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
    try {
      await this.openSocket(options);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.handleClose(null, `Failed to start socket: ${reason}`);
    }
  }

  /**
   * Fetch the WA web version (with timeout) instead of on every reconnect.
   * Only a version that was really fetched is cached: on a network error Baileys silently returns
   * its bundled (often outdated) version with isLatest=false, and WhatsApp rejects that with 405.
   * Caching it at boot (network not up yet) made every later reconnect fail with 405 forever.
   */
  private async resolveVersion(): Promise<WAVersion | undefined> {
    if (this.cachedVersion) return this.cachedVersion;
    try {
      const res = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000).unref()),
      ]);
      if (res?.version && res.isLatest) {
        this.cachedVersion = res.version;
        return res.version;
      }
    } catch {
      // fall through to Baileys' bundled default version (not cached; retried next connect)
    }
    return undefined;
  }

  /** Close any previous socket and make its handlers inert so they can't fire twice. */
  private teardownSocket(): void {
    const old = this.sock;
    this.sock = null;
    this.socketGeneration++;
    if (old) {
      try {
        old.end(undefined);
      } catch {
        // already closed
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.nextRetryAt = null;
  }

  private handleClose(code: number | null, reasonOverride?: string): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = null;
    this.connectedSince = null;
    const reason = reasonOverride ?? describeDisconnectCode(code);
    this.lastDisconnect = { code, reason, at: new Date().toISOString() };
    // 405 = WhatsApp rejected our client version: forget it so the next connect fetches a fresh one.
    if (code === 405) this.cachedVersion = null;

    if (code === DisconnectReason.loggedOut) {
      this.teardownSocket();
      this.setStatus('logged_out');
      this.emit('disconnected', { code, reason, willRetry: false });
      this.emit('logged_out');
      return;
    }
    if (this.stopped) {
      this.setStatus('disconnected');
      return;
    }

    if (code !== DisconnectReason.restartRequired) this.reconnectAttempts++;
    const delay = computeReconnectDelayMs(code, this.reconnectAttempts);
    if (delay === null) {
      this.teardownSocket();
      this.setStatus('disconnected');
      this.emit('disconnected', { code, reason, willRetry: false });
      return;
    }

    this.nextRetryAt = new Date(Date.now() + delay).toISOString();
    this.setStatus('reconnecting');
    this.emit('disconnected', {
      code,
      reason,
      willRetry: true,
      attempt: this.reconnectAttempts,
      delayMs: delay,
    });
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) void this.start(this.startOptions);
    }, delay);
  }

  private async openSocket(options?: { printTerminalQr?: boolean }): Promise<void> {
    this.teardownSocket();
    const generation = this.socketGeneration;
    const isCurrent = () => generation === this.socketGeneration;

    const authDir = path.join(this.config.dataDir, 'auth');
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const version = await this.resolveVersion();
    if (!isCurrent() || this.stopped) return;

    // WhatsApp's own warnings (failed decryption, bad sessions…) go to data/logs/whatsapp.log.
    const logger = pino(
      { level: process.env.BAILEYS_LOG_LEVEL ?? 'warn' },
      pino.destination({ dest: path.join(this.config.dataDir, 'logs', 'whatsapp.log'), mkdir: true, sync: false })
    );
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      // We keep our own message history. Waiting for WhatsApp's history + app-state sync before
      // delivering messages is what left Bond "connected but deaf" when that sync failed.
      shouldSyncHistoryMessage: () => false,
      // Lets WhatsApp's automatic retry re-send a message we couldn't decrypt.
      getMessage: async (key) => (key.id ? this.rawMessageCache.get(key.id)?.message ?? undefined : undefined),
    });
    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    // Live contact updates from WhatsApp
    sock.ev.on('contacts.upsert', (contacts) => {
      if (!isCurrent()) return;
      const items: SyncedContactDirectoryItem[] = [];
      for (const c of contacts) {
        const jid = normalizeJid(preferPhoneJid(c));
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
      if (!isCurrent()) return;
      const items: SyncedContactDirectoryItem[] = [];
      for (const c of updates) {
        if (!c.id) continue;
        const jid = normalizeJid(preferPhoneJid(c));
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
      if (!isCurrent()) return;
      const mapped: SyncedGroupDirectoryItem[] = groups.map((g) => ({
        jid: normalizeJid(g.id),
        subject: g.subject || g.id,
        participantCount: g.participants?.length ?? 0,
        participants: (g.participants ?? []).map((p) => {
          const pJid = normalizeJid(preferPhoneJid(p));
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

    sock.ev.on('group-participants.update', (update) => {
      if (!isCurrent()) return;
      // Refresh ONLY the affected group (debounced), never the whole 300+ group directory.
      this.queueGroupRefresh(update.id);
    });

    sock.ev.on('connection.update', async (update) => {
      if (!isCurrent()) return;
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
        this.connectedSince = new Date().toISOString();
        this.watchingSince ??= this.connectedSince;
        this.clearReconnectTimer();
        this.setStatus('connected');
        // Only reset the backoff once the link has proven stable for a minute, so a
        // connect-then-drop loop still backs off instead of hammering WhatsApp.
        if (this.stableTimer) clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
          this.stableTimer = null;
          if (isCurrent() && this.status === 'connected') this.reconnectAttempts = 0;
        }, 60_000);
        this.stableTimer.unref();
        this.lastInboundMs = Date.now();
        this.startStallWatch();
        // Safety net: if Baileys is still holding events 30s after connecting, release them.
        setTimeout(() => {
          if (!isCurrent() || this.status !== 'connected') return;
          const ev = sock.ev as typeof sock.ev & { isBuffering?: () => boolean; flush?: () => boolean };
          if (ev.isBuffering?.()) {
            ev.flush?.();
            this.emit('buffer_released');
          }
        }, 30_000).unref?.();
        // The orchestrator decides whether a full directory sync is actually needed.
        this.emit('connected', { ownJids: this.ownJids });
      }

      if (connection === 'close') {
        const statusCode =
          (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode ??
          null;
        this.handleClose(statusCode);
      }
    });

    sock.ev.on('messages.upsert', async (event) => {
      if (!isCurrent()) return;
      this.lastInboundMs = Date.now();
      this.lastMessageAt = new Date().toISOString();
      for (const m of event.messages) {
        // CIPHERTEXT stub = WhatsApp delivered it but we could not decrypt it.
        if (m.messageStubType === 2) {
          if (m.key.fromMe) this.ownDecryptFailures.push(Date.now());
          else this.otherDecryptFailures++;
        }
      }
      const cutoff = Date.now() - 30 * 60_000;
      while (this.ownDecryptFailures.length && this.ownDecryptFailures[0] < cutoff) this.ownDecryptFailures.shift();
      // 'notify' = arrived live. 'append' = WhatsApp held it while we were offline (laptop asleep,
      // reconnect) and delivers it now — also our own sends echoing back. Recent held messages must
      // be answered too; our own echoes and old history must not.
      const offline = event.type !== 'notify';

      for (const rawMsg of event.messages) {
        // Taps on our polls and reactions to our messages in your own chat = answers.
        const content = normalizeMessageContent(rawMsg.message);
        if (content?.pollUpdateMessage || content?.reactionMessage) {
          const id = rawMsg.key.id ?? '';
          if (!id || this.seenMessageIds.has(id)) continue;
          this.seenMessageIds.add(id);
          const chat = normalizeJid(rawMsg.key.remoteJid);
          if (!rawMsg.key.fromMe || !(this.ownJids.includes(chat) || (this.ownerDeskJid !== null && chat === this.ownerDeskJid))) continue;
          if (content.pollUpdateMessage?.vote?.encPayload && content.pollUpdateMessage.vote.encIv) {
            this.emit('poll_vote', {
              pollId: content.pollUpdateMessage.pollCreationMessageKey?.id ?? '',
              vote: { encPayload: content.pollUpdateMessage.vote.encPayload, encIv: content.pollUpdateMessage.vote.encIv },
              voterJid: normalizeJid(rawMsg.key.participant || rawMsg.key.remoteJid),
            });
          } else if (content.reactionMessage) {
            this.emit('reaction', { targetId: content.reactionMessage.key?.id ?? '', emoji: content.reactionMessage.text ?? '' });
          }
          continue;
        }
        const normalized = this.normalizeBaileysMessage(rawMsg);
        const trace = (outcome: string) => this.trace(event.type, rawMsg, outcome);
        if (!normalized) {
          trace(`dropped: no usable content (${Object.keys(rawMsg.message ?? {}).join(',') || 'empty'}; stub ${rawMsg.messageStubType ?? '-'})`);
          continue;
        }
        if (this.seenMessageIds.has(normalized.waMessageId)) {
          trace('dropped: already seen');
          continue;
        }
        if (offline) {
          const ownEcho = normalized.fromMe && (this.sentMessageIds.has(normalized.waMessageId) || /^3EB0/i.test(normalized.waMessageId));
          if (ownEcho || Date.now() - normalized.timestampMs > OFFLINE_MAX_AGE_MS) {
            trace(ownEcho ? 'dropped: own echo (held message)' : 'dropped: older than 6h');
            continue;
          }
        }
        this.seenMessageIds.add(normalized.waMessageId);
        if (this.seenMessageIds.size > 5000) this.seenMessageIds.delete(this.seenMessageIds.values().next().value!);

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
          ownJids: this.ownJids,
          sentMessageIds: this.sentMessageIds,
          deskJid: this.ownerDeskJid,
        });

        trace(`route ${route.kind}${route.kind === 'ignored' ? ` (${route.reason})` : ''}`);
        if (route.kind === 'ignored') {
          continue;
        }

        this.cacheRawMessage(normalized.waMessageId, rawMsg);
        if (route.kind === 'owner_self_chat') this.selfChatJid = normalizeJid(normalized.remoteJid);
        if (offline) this.noteCaughtUp();
        this.emit('routed_message', { route, message: normalized });
      }
    });
  }

  /**
   * WA_TRACE=1: one line per incoming message in data/logs/trace.log — chat, from-me, type and what
   * happened to it. No message text. For finding out why a message got no answer.
   */
  private trace(type: string, raw: WAMessage, outcome: string): void {
    if (process.env.WA_TRACE !== '1') return;
    const k = raw.key;
    const own = this.ownJids.includes(normalizeJid(k.remoteJid)) ? ' [own chat]' : '';
    const desk = this.ownerDeskJid && normalizeJid(k.remoteJid) === this.ownerDeskJid ? ' [desk]' : '';
    const line = `${new Date().toISOString()} ${type} ${k.remoteJid}${own}${desk} fromMe=${Boolean(k.fromMe)} id=${(k.id ?? '').slice(0, 6)}… ${outcome}\n`;
    fs.appendFile(path.join(this.config.dataDir, 'logs', 'trace.log'), line, () => {});
  }

  /** Counts held messages handed over after a reconnect, and reports them once. */
  private noteCaughtUp(): void {
    this.caughtUp++;
    if (this.caughtUpTimer) return;
    this.caughtUpTimer = setTimeout(() => {
      this.caughtUpTimer = null;
      this.emit('caught_up', { count: this.caughtUp });
      this.caughtUp = 0;
    }, 5_000);
    this.caughtUpTimer.unref?.();
  }

  /**
   * A connection can stay "open" while WhatsApp stops delivering to it (seen after the laptop
   * sleeps or a "Bad session" error): messages then only arrive at the next reconnect. With hundreds
   * of groups, total silence for this long means that — so reconnect, which hands over what's waiting.
   */
  private startStallWatch(): void {
    if (this.stallTimer) return;
    const limitMs = Number(process.env.WA_STALL_MINUTES ?? 20) * 60_000;
    this.stallTimer = setInterval(() => {
      if (this.stopped || this.status !== 'connected' || !this.sock) return;
      if (Date.now() - this.lastInboundMs < limitMs) return;
      this.emit('receive_stalled', { silentForMs: Date.now() - this.lastInboundMs });
      this.lastInboundMs = Date.now();
      this.teardownSocket();
      this.handleClose(null, `Nothing received for ${Math.round(limitMs / 60_000)} min — reconnecting to collect waiting messages`);
    }, 60_000);
    this.stallTimer.unref?.();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
    this.clearReconnectTimer();
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.groupRefreshTimer) clearTimeout(this.groupRefreshTimer);
    this.stableTimer = null;
    this.groupRefreshTimer = null;
    this.teardownSocket();
    this.connectedSince = null;
    this.setStatus('disconnected');
  }

  /** Creates a WhatsApp group with only the Owner in it, to use as the Bond Desk. */
  public async createOwnerDesk(subject: string): Promise<{ jid: string; subject: string; participantCount: number }> {
    if (!this.sock || this.status !== 'connected') throw new Error('WhatsApp is not connected.');
    const g = await this.sock.groupCreate(subject, []);
    const jid = normalizeJid(g.id);
    return { jid, subject: g.subject || subject, participantCount: Math.max(1, g.participants?.length ?? 1) };
  }

  private queueGroupRefresh(groupJid: string): void {
    if (!groupJid) return;
    this.pendingGroupRefresh.add(groupJid);
    if (this.groupRefreshTimer) return;
    this.groupRefreshTimer = setTimeout(() => {
      this.groupRefreshTimer = null;
      void this.flushGroupRefresh();
    }, 5_000);
  }

  private async flushGroupRefresh(): Promise<void> {
    const ids = [...this.pendingGroupRefresh];
    this.pendingGroupRefresh.clear();
    if (!this.sock || this.status !== 'connected' || ids.length === 0) return;
    const groups: SyncedGroupDirectoryItem[] = [];
    for (const id of ids) {
      try {
        const g = await this.sock.groupMetadata(id);
        const groupJid = normalizeJid(g.id);
        groups.push({
          jid: groupJid,
          subject: g.subject || groupJid,
          participantCount: g.participants?.length ?? 0,
          participants: (g.participants ?? []).map((p) => {
            const pJid = normalizeJid(preferPhoneJid(p));
            const phone = extractPhoneFromJid(pJid);
            return {
              jid: pJid,
              phone,
              displayName: this.contactCache.get(pJid)?.displayName ?? phone ?? pJid.split('@')[0],
            };
          }),
        });
      } catch {
        // group may have been left/deleted; ignore
      }
    }
    if (groups.length > 0) {
      this.emit('directory_synced', {
        groups,
        contacts: [],
        syncedAt: new Date().toISOString(),
      } satisfies DirectorySyncResult);
    }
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
        const pJid = normalizeJid(preferPhoneJid(p));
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
    // No event emitted here: the caller (orchestrator) persists the result exactly once.
    return {
      groups,
      contacts: Array.from(contactsMap.values()),
      syncedAt,
    };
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

  public async sendDocument(jid: string, filePath: string, caption?: string): Promise<string | null> {
    if (!this.sock || this.status !== 'connected') throw new Error('WhatsApp is not connected.');
    const fileName = path.basename(filePath);
    const mimetype = DOC_MIME[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
    const buffer = fs.readFileSync(filePath);
    const content = mimetype.startsWith('image/')
      ? { image: buffer, caption, mimetype }
      : { document: buffer, fileName, mimetype, caption };
    const sent = await this.sock.sendMessage(jid, content);
    const id = sent?.key?.id ?? null;
    if (id) this.markSentMessageId(id);
    return id;
  }

  public async sendSelfDocument(filePath: string, caption?: string): Promise<string | null> {
    const jid = this.ownerDeskJid ?? this.selfJid();
    if (!jid) throw new Error('WhatsApp is not linked yet.');
    return this.sendDocument(jid, filePath, caption);
  }

  public async setTypingPresence(jid: string, typing: boolean): Promise<void> {
    if (!this.sock || this.status !== 'connected') return;
    try {
      await this.sock.sendPresenceUpdate(typing ? 'composing' : 'paused', jid);
    } catch {
      // Presence updates are non-critical
    }
  }

  /**
   * Tags must use the id form the group uses: newer groups name people by private id (`…@lid`),
   * older ones by phone number. Each tag (and its `@<number>` in the text) is switched to match.
   */
  private async mentionsForChat(chatJid: string, text: string, jids: string[]): Promise<{ text: string; mentions: string[] }> {
    const sock = this.sock;
    if (!sock || !chatJid.endsWith('@g.us')) return { text, mentions: jids };
    let mode: string | undefined;
    try {
      mode = (await sock.groupMetadata(chatJid)).addressingMode as string | undefined;
    } catch {
      return { text, mentions: jids };
    }
    const store = (sock as unknown as { signalRepository?: { lidMapping?: { getLIDForPN(pn: string): Promise<string | null>; getPNForLID(lid: string): Promise<string | null> } } })
      .signalRepository?.lidMapping;
    let out = text;
    const mentions: string[] = [];
    for (const jid of jids) {
      let target = jid;
      try {
        if (mode === 'lid' && !jid.endsWith('@lid')) target = normalizeJid((await store?.getLIDForPN(jid)) ?? jid);
        else if (mode !== 'lid' && jid.endsWith('@lid')) target = normalizeJid((await store?.getPNForLID(jid)) ?? jid);
      } catch {
        target = jid;
      }
      const from = jid.split('@')[0];
      const to = target.split('@')[0];
      if (from !== to) out = out.split(`@${from}`).join(`@${to}`);
      mentions.push(target);
    }
    return { text: out, mentions };
  }

  public async sendTextMessage(
    jid: string,
    text: string,
    options?: { quotedWaMessageId?: string; mentions?: string[] }
  ): Promise<string | null> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected.');
    }
    const quoted = options?.quotedWaMessageId
      ? this.rawMessageCache.get(options.quotedWaMessageId)
      : undefined;

    let body = text;
    let mentions: string[] | undefined;
    if (options?.mentions?.length) ({ text: body, mentions } = await this.mentionsForChat(jid, text, options.mentions));
    const sent = await this.sock.sendMessage(jid, mentions?.length ? { text: body, mentions } : { text: body }, quoted ? { quoted } : undefined);
    const id = sent?.key?.id ?? null;
    if (id) this.markSentMessageId(id);
    // Edits and swipe-replies to this message must go to the chat it was sent in.
    if (id && sent) this.cacheRawMessage(id, sent);
    return id;
  }



  /** The Owner's self-chat address: their own phone-number JID. */
  /**
   * The "Message yourself" chat. Newer accounts address it by the private `@lid` id, older ones by
   * the phone number — so reply into the exact chat the Owner last wrote from, and remember
   * whichever form WhatsApp accepts.
   */
  private selfChatJid: string | null = null;

  private selfJid(): string | null {
    return this.selfChatJid ?? this.ownJids.find((j) => j.endsWith('@s.whatsapp.net')) ?? this.ownJids[0] ?? null;
  }

  public async sendSelfMessage(text: string, options?: { quotedWaMessageId?: string }): Promise<string | null> {
    if (this.ownerDeskJid) {
      const desk = this.ownerDeskJid;
      const quotedHere = options?.quotedWaMessageId && normalizeJid(this.rawMessageCache.get(options.quotedWaMessageId)?.key.remoteJid) === desk;
      if (quotedHere) {
        try {
          return await this.sendTextMessage(desk, text, options);
        } catch {
          /* send without the quote */
        }
      }
      return this.sendTextMessage(desk, text);
    }
    const first = this.selfJid();
    if (!first) throw new Error('WhatsApp is not linked yet.');
    const quotedChat = options?.quotedWaMessageId
      ? normalizeJid(this.rawMessageCache.get(options.quotedWaMessageId)?.key.remoteJid)
      : '';
    const chats = [...new Set([quotedChat || first, first, ...this.ownJids].filter(Boolean))];
    let lastErr: unknown = null;
    for (const jid of chats) {
      // Quote only inside the chat the quoted message belongs to; otherwise WhatsApp says bad-request.
      const tries = options?.quotedWaMessageId && jid === quotedChat ? [options, undefined] : [undefined];
      for (const opts of tries) {
        try {
          const id = await this.sendTextMessage(jid, text, opts);
          this.selfChatJid = jid;
          return id;
        } catch (err) {
          lastErr = err;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  public async sendSelfPoll(name: string, options: string[]): Promise<{ id: string; secret: string } | null> {
    const first = this.ownerDeskJid || this.selfChatJid || this.selfJid();
    if (!this.sock || this.status !== 'connected' || !first) return null;
    const secret = randomBytes(32);
    let lastErr: unknown = null;
    for (const jid of this.ownerDeskJid ? [first] : [...new Set([first, ...this.ownJids].filter(Boolean))]) {
      try {
        const sent = await this.sock.sendMessage(jid, { poll: { name, values: options, selectableCount: 1, messageSecret: secret } });
        const id = sent?.key.id;
        if (!id) continue;
        this.sentMessageIds.add(id);
        if (sent) this.cacheRawMessage(id, sent);
        return { id, secret: secret.toString('base64') };
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    return null;
  }

  public readPollVote(poll: { id: string; secret: string; options: string[] }, vote: { encPayload: Uint8Array; encIv: Uint8Array }, voterJid: string): string[] | null {
    const key = Buffer.from(poll.secret, 'base64');
    // The phone may use our phone-number id or our LID for creator/voter — try each pairing.
    const ids = [...new Set([voterJid, ...this.ownJids].filter(Boolean))];
    for (const creator of ids) {
      for (const voter of ids) {
        try {
          const decoded = decryptPollVote(vote, { pollCreatorJid: creator, pollMsgId: poll.id, pollEncKey: key, voterJid: voter });
          const chosen = new Set((decoded.selectedOptions ?? []).map((b) => Buffer.from(b).toString('hex')));
          return poll.options.filter((o) => chosen.has(createHash('sha256').update(Buffer.from(o)).digest('hex')));
        } catch {
          /* wrong pairing — try the next */
        }
      }
    }
    return null;
  }

  /** Edits a message the agent sent in the self-chat (WhatsApp allows this for about 15 minutes). */
  public async editSelfMessage(waMessageId: string, text: string): Promise<boolean> {
    const jid = normalizeJid(this.rawMessageCache.get(waMessageId)?.key.remoteJid) || this.ownerDeskJid || this.selfJid();
    if (!this.sock || this.status !== 'connected' || !jid) return false;
    try {
      await this.sock.sendMessage(jid, { text, edit: { remoteJid: jid, fromMe: true, id: waMessageId } });
      return true;
    } catch {
      return false;
    }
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

    const content = normalizeMessageContent(raw.message);
    if (!content) return null;

    const fromMe = Boolean(raw.key.fromMe);
    const key = raw.key as typeof raw.key & { participantAlt?: string | null; remoteJidAlt?: string | null };
    // Prefer the phone-number form when WhatsApp names the sender by a private id (…@lid).
    const participant = key.participant?.endsWith('@lid') && key.participantAlt ? key.participantAlt : key.participant;
    const direct = remoteJid.endsWith('@lid') && key.remoteJidAlt ? key.remoteJidAlt : remoteJid;
    const senderJid = normalizeJid(participant || (fromMe ? this.getOwnJid() : direct));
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
