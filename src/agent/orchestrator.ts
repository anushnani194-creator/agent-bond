import { EventEmitter } from 'node:events';
import type { AgentProvider, RuntimeControlPlane } from '../control/runtimeState.js';
import { resolveOwnerAtCommand } from '../control/targetResolver.js';
import { saveAttachmentBuffer } from '../media/downloader.js';
import { transcribeVoiceNote, type TranscriberOptions } from '../media/transcriber.js';
import type { BondDatabase, PermissionRequestRecord } from '../storage/db.js';
import { searchAllActiveGroupsForOwner, searchGroupHistory } from '../storage/historySearch.js';
import type {
  ActivityLogRecord,
  AppConfig,
  ApprovalRecord,
  DocumentRecord,
  GroupMessageRecord,
  ScheduledJobRecord,
  SyncedGroupRecord,
} from '../types.js';
import {
  detectMentionOrReply,
  normalizeJid,
  type DirectorySyncResult,
  type IncomingNormalizedMessage,
  type MessageRoute,
  type WhatsAppTransport,
} from '../whatsapp/gateway.js';
import { HumanResponder } from '../whatsapp/responder.js';
import { allowTools, describeTool } from './agentSettings.js';
import type { AgentBrain, AgentResult, AgentRunContext } from './brain.js';
import { SequentialQueue } from './queue.js';
import { triageGroupMessage } from './triage.js';

export interface OrchestratorDeps {
  config: AppConfig;
  db: BondDatabase;
  transport: WhatsAppTransport;
  brain: AgentBrain;
  runtimeState: RuntimeControlPlane;
  getTranscriberOptions: () => TranscriberOptions;
  onDataChanged?: () => Promise<void> | void;
}

export interface OwnerCommandResult {
  ok: boolean;
  replyText: string;
  action?: string;
  targetJid?: string;
  ambiguousChoices?: Array<{ index: number; label: string }>;
  /** Set when an @group command produced a draft for the Owner to review before sending. */
  approvalId?: number;
  /** Set when the agent needs the Owner's OK to use a tool before it can answer. */
  permissionRequestId?: number;
}

/** Approval reason marking a web-chat @group draft (shown inline in Chat, not in Needs me). */
export const OWNER_PREVIEW_REASON = 'Owner command preview';

export type PermissionDecision = 'allow_once' | 'allow_always' | 'deny';

interface BurstBufferEntry {
  timer: NodeJS.Timeout;
  messages: GroupMessageRecord[];
  group: SyncedGroupRecord | null;
  directlyAddressed: boolean;
}

interface TaskOptions {
  group?: SyncedGroupRecord | null;
  ownerInstruction?: string;
  directlyAddressed?: boolean;
  /** Always hold the reply for the Owner (web @group drafts, "approval first" schedules). */
  forceApproval?: boolean;
  /** Send without asking (Owner's own `!bond` summons, "send directly" schedules). */
  sendDirect?: boolean;
  /** Web-chat @group draft: shown inline in Chat instead of in Needs me. */
  ownerPreview?: boolean;
}

interface AckHandle {
  cancel: () => void;
  triggerNow: () => Promise<boolean>;
}

const NO_ACK: AckHandle = { cancel: () => {}, triggerNow: async () => false };

/**
 * Agent Bond's core loop: WhatsApp message in → decide whether the agent should look at it →
 * run the CLI brain → send the reply, hold it for the Owner, or ask the Owner for a tool permission.
 */
export class AgentOrchestrator extends EventEmitter {
  public readonly queue = new SequentialQueue();
  public readonly responder: HumanResponder;
  public readonly runtimeState: RuntimeControlPlane;
  private readonly burstBuffers = new Map<string, BurstBufferEntry>();

  constructor(private readonly deps: OrchestratorDeps) {
    super();
    this.responder = new HumanResponder(deps.transport, deps.db);
    this.runtimeState = deps.runtimeState;
  }

  public log(level: ActivityLogRecord['level'], category: string, message: string, meta?: unknown): ActivityLogRecord {
    const rec = this.deps.db.addLog(level, category, message, meta);
    this.emit('log', rec);
    return rec;
  }

  private syncInFlight: Promise<DirectorySyncResult> | null = null;
  private persistChain: Promise<unknown> = Promise.resolve();

  /** Setting key holding the ISO time of the last successful full directory sync. */
  public static readonly LAST_FULL_SYNC_KEY = 'directory_last_full_sync_at';
  /** A reconnect only triggers a new full sync if the last one is older than this. */
  public static readonly FULL_SYNC_MAX_AGE_MS = 6 * 60 * 60 * 1000;

  public getLastFullDirectorySyncAt(): string | null {
    return this.deps.db.getSetting(AgentOrchestrator.LAST_FULL_SYNC_KEY);
  }

  /**
   * Syncs WhatsApp groups & contacts into SQLite (manual Sync button, /sync command, and
   * auto-sync when a connection opens and the directory is stale) without overwriting
   * existing group settings. Concurrent calls share one in-flight sync.
   */
  public async syncDirectoryFromTransport(): Promise<DirectorySyncResult> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = (async () => {
      if (!this.deps.transport.syncGroupsAndContacts) {
        const fallbackGroups = await this.deps.transport.listGroups();
        const result: DirectorySyncResult = {
          groups: fallbackGroups.map((g) => ({
            jid: g.jid,
            subject: g.subject,
            participantCount: g.participantCount,
            participants: [],
          })),
          contacts: [],
          syncedAt: new Date().toISOString(),
        };
        await this.persistDirectorySyncResult(result, { full: true });
        return result;
      }

      const result = await this.deps.transport.syncGroupsAndContacts();
      await this.persistDirectorySyncResult(result, { full: result.groups.length > 0 });
      return result;
    })();
    try {
      return await this.syncInFlight;
    } finally {
      this.syncInFlight = null;
    }
  }

  /**
   * Called when WhatsApp (re)connects. Only runs a full sync when the directory is empty
   * or stale; a flapping connection must never trigger a full sync on every reconnect.
   */
  public async autoSyncDirectoryIfStale(nowMs = Date.now()): Promise<boolean> {
    const last = this.getLastFullDirectorySyncAt();
    const lastMs = last ? Date.parse(last) : NaN;
    const hasGroups = this.deps.db.listSyncedGroups().length > 0;
    if (hasGroups && Number.isFinite(lastMs) && nowMs - lastMs < AgentOrchestrator.FULL_SYNC_MAX_AGE_MS) {
      return false;
    }
    await this.syncDirectoryFromTransport();
    return true;
  }

  /**
   * Persists a directory sync in small transactional chunks, yielding to the event loop
   * between chunks so the WhatsApp socket keep-alive (and the web server) never stall.
   * Each contact is written once even if it appears in many groups.
   */
  public persistDirectorySyncResult(
    result: DirectorySyncResult,
    options: { full?: boolean; quiet?: boolean } = {}
  ): Promise<{ groups: number; inserted: number; updated: number; unchanged: number }> {
    const run = () => this.persistDirectoryNow(result, options);
    // Serialize persists so overlapping syncs never interleave their chunks.
    const next = this.persistChain.then(run, run);
    this.persistChain = next.catch(() => undefined);
    return next;
  }

  private async persistDirectoryNow(
    result: DirectorySyncResult,
    options: { full?: boolean; quiet?: boolean }
  ): Promise<{ groups: number; inserted: number; updated: number; unchanged: number }> {
    const totals = { groups: 0, inserted: 0, updated: 0, unchanged: 0 };
    if (result.groups.length === 0 && result.contacts.length === 0) {
      return totals;
    }
    const started = Date.now();
    const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
    const db = this.deps.db;

    // Merge participants across all groups + standalone contacts: one row write per person.
    const merged = new Map<string, { jid: string; phone?: string | null; displayName?: string | null; groupJids: string[] }>();
    const isFallbackName = (name: string | null | undefined, jid: string, phone?: string | null) =>
      !name || name === phone || name === jid.split('@')[0] || name === 'Member';
    const mergeOne = (jid: string, phone: string | null | undefined, name: string | null | undefined, groupJid?: string | null) => {
      if (!jid) return;
      const entry = merged.get(jid) ?? { jid, phone, displayName: null, groupJids: [] };
      if (!entry.phone && phone) entry.phone = phone;
      // Take the first name seen, but let a real name replace a phone-number fallback.
      const candidate = name?.trim();
      if (
        candidate &&
        (!entry.displayName ||
          (isFallbackName(entry.displayName, jid, entry.phone) && !isFallbackName(candidate, jid, phone)))
      ) {
        entry.displayName = candidate;
      }
      if (groupJid && !entry.groupJids.includes(groupJid)) entry.groupJids.push(groupJid);
      merged.set(jid, entry);
    };
    for (const g of result.groups) {
      for (const p of g.participants) mergeOne(p.jid, p.phone, p.displayName, g.jid);
    }
    for (const c of result.contacts) mergeOne(c.jid, c.phone, c.displayName, c.groupJid);

    const GROUP_CHUNK = 200;
    for (let i = 0; i < result.groups.length; i += GROUP_CHUNK) {
      const chunk = result.groups.slice(i, i + GROUP_CHUNK);
      db.transaction(() => {
        for (const g of chunk) {
          db.upsertSyncedGroup({ jid: g.jid, subject: g.subject, participantCount: g.participantCount });
        }
      });
      totals.groups += chunk.length;
      await yieldToLoop();
    }

    const CONTACT_CHUNK = 1000;
    const contacts = [...merged.values()];
    for (let i = 0; i < contacts.length; i += CONTACT_CHUNK) {
      const chunk = contacts.slice(i, i + CONTACT_CHUNK);
      const r = db.transaction(() => db.bulkUpsertSyncedContacts(chunk));
      totals.inserted += r.inserted;
      totals.updated += r.updated;
      totals.unchanged += r.unchanged;
      await yieldToLoop();
    }

    if (options.full) {
      db.setSetting(AgentOrchestrator.LAST_FULL_SYNC_KEY, result.syncedAt || new Date().toISOString());
    }
    if (result.groups.length > 0) {
      this.refreshTransportActiveGroups();
    }
    if (!options.quiet) {
      this.log(
        'info',
        'sync',
        `Synced ${result.groups.length} WhatsApp group(s) and ${contacts.length} contact(s) ` +
          `(${totals.inserted} new, ${totals.updated} updated) in ${Date.now() - started}ms.`
      );
      this.emit('directory_synced', result);
    }
    return totals;
  }

  public refreshTransportActiveGroups(): void {
    const active = this.deps.db.listSyncedGroups(true).map((g) => g.jid);
    if (this.deps.transport.setActiveGroupJids) {
      const legacyTarget = normalizeJid(this.deps.transport.getTargetGroupJid());
      const combined = new Set(active);
      if (legacyTarget) combined.add(legacyTarget);
      this.deps.transport.setActiveGroupJids(Array.from(combined));
    }
  }


  // ------------------------------------------------------------------ incoming WhatsApp messages

  public async handleRoutedMessage(route: MessageRoute, msg: IncomingNormalizedMessage): Promise<void> {
    if (route.kind === 'ignored') return;
    if (route.kind === 'owner_group_message') {
      await this.handleOwnerGroupMessage(msg);
      return;
    }
    await this.handleMemberGroupMessage(msg);
  }

  /**
   * The Owner's own messages in a group: stored as context, and they stop pending drafts for that
   * group from double-replying. `!bond <instruction>` summons the agent right there.
   */
  private async handleOwnerGroupMessage(msg: IncomingNormalizedMessage): Promise<void> {
    const saved = await this.persistMessageWithMedia(msg, 'owner');
    if (this.deps.db.markPendingApprovalsOwnerReplied(msg.remoteJid) > 0) {
      this.log('info', 'owner', 'You replied in the group yourself — pending drafts there are marked so they are not sent twice.');
      this.emit('approval_updated');
    }
    this.emit('message_recorded', saved);

    const prefix = this.runtimeState.getOwnerTriggerPrefix();
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const summon = new RegExp(`^${escaped}\\s+([\\s\\S]+)$`, 'i').exec((saved.transcript || saved.body).trim());
    if (!summon || this.runtimeState.isMasterPaused()) return;

    const group = this.deps.db.getSyncedGroup(saved.groupJid);
    const task = this.deps.db.createTask({ messageId: saved.id, waMessageId: saved.waMessageId, groupJid: saved.groupJid, status: 'queued' });
    this.log('info', 'owner', `You summoned the agent with ${prefix} in ${group?.subject ?? saved.groupJid}.`);
    await this.queue.enqueue(`task-${task.id}`, () =>
      this.processTask(task.id, saved, { group, ownerInstruction: summon[1].trim(), sendDirect: true })
    );
  }

  private async handleMemberGroupMessage(msg: IncomingNormalizedMessage): Promise<void> {
    // Always store (and transcribe) so the agent has the full conversation later.
    const saved = await this.persistMessageWithMedia(msg, 'member');
    this.emit('message_recorded', saved);

    const group = this.deps.db.getSyncedGroup(saved.groupJid);
    if (this.runtimeState.isMasterPaused() || group?.isPaused) return;

    const ownJid = this.deps.transport.getOwnJid();
    const detected = detectMentionOrReply({
      body: saved.body,
      mentionedJids: msg.mentionedJids,
      quotedParticipantJid: msg.quotedParticipantJid,
      ownJids: ownJid ? [ownJid] : [],
      aliases: group ? [group.handle, 'bond', 'agentbond'] : ['bond', 'agentbond'],
    });
    const isMentioned = Boolean(msg.isMentioned || detected.isMentioned);
    const isReplyToOwner = Boolean((group ? group.replyToOwnerTriggers : true) && (msg.isReplyToOwner || detected.isReplyToOwner));
    const directlyAddressed = isMentioned || isReplyToOwner;

    if ((group?.triggerMode ?? 'all_work') === 'mention_only' && !directlyAddressed) return;

    // Cheap pre-filter: "ok", "thanks", stickers… never cost an agent run unless the agent was addressed.
    const triage = triageGroupMessage({ mediaType: saved.mediaType, body: saved.body, transcript: saved.transcript });
    const burstKey = `${saved.groupJid}::${saved.senderJid}`;
    // A short follow-up ("for March please") belongs to the sender's open burst, so keep it.
    if (!directlyAddressed && !triage.invokeClaude && !this.burstBuffers.has(burstKey)) {
      this.log('debug', 'triage', `Skipped casual message (${triage.reason}).`, { messageId: saved.id });
      return;
    }

    // Bundle rapid-fire messages from one sender into a single agent run.
    const debounceMs = Math.max(0, this.runtimeState.getDebounceMs());
    if (debounceMs === 0) {
      await this.enqueueMemberTask(saved, group, directlyAddressed);
      return;
    }
    const key = burstKey;
    const existing = this.burstBuffers.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.messages.push(saved);
      existing.directlyAddressed ||= directlyAddressed;
      existing.timer = setTimeout(() => void this.flushBurst(key), debounceMs);
    } else {
      this.burstBuffers.set(key, {
        timer: setTimeout(() => void this.flushBurst(key), debounceMs),
        messages: [saved],
        group,
        directlyAddressed,
      });
    }
  }

  public async flushAllBursts(): Promise<void> {
    for (const key of Array.from(this.burstBuffers.keys())) await this.flushBurst(key);
  }

  private async flushBurst(key: string): Promise<void> {
    const entry = this.burstBuffers.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.burstBuffers.delete(key);
    const last = entry.messages[entry.messages.length - 1];
    const join = (pick: (m: GroupMessageRecord) => string | null) => entry.messages.map(pick).filter(Boolean).join('\n');
    const bundled: GroupMessageRecord = { ...last, body: join((m) => m.body) || last.body, transcript: join((m) => m.transcript) || last.transcript };
    await this.enqueueMemberTask(bundled, entry.group, entry.directlyAddressed);
  }

  private async enqueueMemberTask(saved: GroupMessageRecord, group: SyncedGroupRecord | null, directlyAddressed = false): Promise<void> {
    const task = this.deps.db.createTask({ messageId: saved.id, waMessageId: saved.waMessageId, groupJid: saved.groupJid, status: 'queued' });
    this.log('info', 'queue', `Looking at a message from ${saved.senderName}.`, { taskId: task.id, groupJid: saved.groupJid });
    await this.queue.enqueue(`task-${task.id}`, () => this.processTask(task.id, saved, { group, directlyAddressed }));
  }

  private async persistMessageWithMedia(
    msg: IncomingNormalizedMessage,
    role: 'owner' | 'member'
  ): Promise<GroupMessageRecord> {
    let attachmentPath: string | null = null;
    let attachmentMime: string | null = null;
    let attachmentHash: string | null = null;
    let mediaType = msg.mediaType;
    let transcript: string | null = null;

    if (msg.attachment) {
      try {
        const buffer = await msg.attachment.download();
        const savedAtt = saveAttachmentBuffer({
          buffer,
          dataDir: this.deps.config.dataDir,
          waMessageId: msg.waMessageId,
          mimeType: msg.attachment.mimeType,
          originalName: msg.attachment.fileName,
          maxAttachmentMb: this.deps.config.maxAttachmentMb,
        });
        attachmentPath = savedAtt.filePath;
        attachmentMime = savedAtt.mimeType;
        attachmentHash = savedAtt.sha256;
        mediaType = savedAtt.mediaType;

        if (mediaType === 'audio') {
          const stt = await transcribeVoiceNote(attachmentPath, this.deps.getTranscriberOptions());
          if (stt.ok && stt.transcript) {
            transcript = stt.transcript;
            this.log('info', 'voice', `Transcribed voice note via ${stt.engine}.`, {
              sender: msg.senderName,
              chars: transcript.length,
            });
          } else {
            this.log('warn', 'voice', `Voice note transcription unavailable: ${stt.error}`, {
              sender: msg.senderName,
            });
          }
        }
      } catch (err) {
        this.log(
          'warn',
          'media',
          `Skipped attachment download: ${err instanceof Error ? err.message : String(err)}`,
          { waMessageId: msg.waMessageId }
        );
      }
    }

    return this.deps.db.insertMessage({
      waMessageId: msg.waMessageId,
      groupJid: msg.remoteJid,
      senderJid: msg.senderJid,
      senderName: msg.senderName,
      role,
      mediaType,
      body: msg.body,
      transcript,
      attachmentPath,
      attachmentMime,
      attachmentHash,
      quotedWaMessageId: msg.quotedWaMessageId,
      timestampMs: msg.timestampMs,
    });
  }


  // ------------------------------------------------------------------ running the agent

  private buildGroupContext(message: GroupMessageRecord, group: SyncedGroupRecord | null, opts: TaskOptions): AgentRunContext {
    const query = [message.body, message.transcript, opts.ownerInstruction].filter(Boolean).join(' ');
    return {
      message,
      recentHistory: this.deps.db.getRecentMessages(message.groupJid, 20),
      historySearchHits: query ? searchGroupHistory(this.deps.db, message.groupJid, query, 6) : [],
      groupName: group?.subject,
      groupTone: group?.toneInstructions || undefined,
      ownerInstruction: opts.ownerInstruction,
      directlyAddressed: opts.directlyAddressed,
    };
  }

  private async processTask(taskId: number, message: GroupMessageRecord, opts: TaskOptions = {}): Promise<void> {
    if (this.runtimeState.isMasterPaused()) {
      this.finishTask(taskId, 'ignored', { internalNotes: 'Agent was paused.' });
      return;
    }
    const group = opts.group ?? this.deps.db.getSyncedGroup(message.groupJid);
    this.deps.db.updateTask(taskId, { status: 'processing', startedAt: new Date().toISOString() });

    // Members who wait long get a short human "checking on this" (the Owner never does).
    const ack: AckHandle = opts.ownerInstruction
      ? NO_ACK
      : this.responder.startDelayedAck({
          groupJid: message.groupJid,
          quotedWaMessageId: message.waMessageId,
          delayMs: this.deps.config.ackDelayMs,
          ackMessage: this.deps.config.ackMessage,
          sendTypingIndicator: this.deps.config.sendTypingIndicator,
          onAckSent: () => this.deps.db.updateTask(taskId, { ackSent: true }),
        });

    try {
      const output = await this.runWithTyping(message.groupJid, this.buildGroupContext(message, group, opts));
      await this.handleGroupResult(taskId, message, group, output, opts, ack);
    } catch (err) {
      ack.cancel();
      const errMsg = err instanceof Error ? err.message : String(err);
      this.finishTask(taskId, 'failed', { errorMessage: errMsg });
      this.log('error', 'agent', `The agent could not finish: ${errMsg}`, { taskId });
    }
  }

  /** Shows WhatsApp "typing…" in the group while the CLI thinks. */
  private async runWithTyping(groupJid: string, context: AgentRunContext): Promise<AgentResult> {
    const typing = this.deps.config.sendTypingIndicator ? this.responder.startThinkingIndicator(groupJid) : null;
    try {
      return await this.deps.brain.run(context);
    } finally {
      await typing?.stop();
    }
  }

  private finishTask(
    taskId: number,
    status: 'completed' | 'ignored' | 'failed',
    extra: { internalNotes?: string; errorMessage?: string; groupReply?: string | null; finalReplySent?: boolean; skillUsed?: string | null } = {}
  ): void {
    this.deps.db.updateTask(taskId, { status, ...extra, finishedAt: new Date().toISOString() });
  }

  private async handleGroupResult(
    taskId: number,
    message: GroupMessageRecord,
    group: SyncedGroupRecord | null,
    output: AgentResult,
    opts: TaskOptions,
    ack: AckHandle
  ): Promise<void> {
    this.log('info', 'agent', `Agent finished (${output.meta?.provider ?? 'agent'}).`, {
      taskId,
      skill: output.skill_used,
      shouldReply: output.should_reply,
      requiresApproval: output.requires_approval,
      notes: output.internal_notes,
    });

    // 1. The CLI refused a tool that isn't allowed yet → ask the Owner, resume afterwards.
    const blocked = output.meta?.permissionRequests ?? [];
    if (blocked.length > 0 && output.meta?.sessionId) {
      const req = this.createPermissionRequest(output, 'group', { groupJid: message.groupJid, taskId, messageId: message.id });
      this.deps.db.updateTask(taskId, { status: 'awaiting_approval', internalNotes: `Waiting for permission #${req.id}` });
      await ack.triggerNow();
      return;
    }

    const doc = this.saveDocument(message, output);
    const reply = this.formatGroupReply(output.group_reply, group);
    if (!output.should_reply || !reply) {
      ack.cancel();
      this.finishTask(taskId, 'ignored', { internalNotes: output.internal_notes, skillUsed: output.skill_used });
      if (doc) this.deps.db.updateDocumentStatus(doc.id, 'ignored');
      await this.deps.onDataChanged?.();
      return;
    }

    const ownerAlreadyReplied =
      message.role === 'member' && this.deps.db.hasOwnerRepliedSince(message.groupJid, message.timestampMs);
    const reasons = [
      ...(opts.ownerPreview ? [OWNER_PREVIEW_REASON] : []),
      ...(opts.forceApproval && !opts.ownerPreview ? ['Scheduled to ask you first'] : []),
      ...(output.requires_approval ? [output.approval_reason || 'The agent wants you to check this first'] : []),
      ...(ownerAlreadyReplied ? ['You already replied in the group'] : []),
    ];
    const needsOk = !opts.sendDirect && reasons.length > 0;

    if (!needsOk) {
      ack.cancel();
      if (this.runtimeState.isMasterPaused()) {
        this.finishTask(taskId, 'ignored', { internalNotes: 'Paused before the reply went out.' });
        return;
      }
      await this.responder.sendGroupReply({
        groupJid: message.groupJid,
        text: reply,
        quotedWaMessageId: message.role === 'member' ? message.waMessageId : undefined,
        sendTypingIndicator: this.deps.config.sendTypingIndicator,
      });
      if (doc) this.deps.db.updateDocumentStatus(doc.id, 'auto_approved');
      this.finishTask(taskId, 'completed', { groupReply: reply, finalReplySent: true, internalNotes: output.internal_notes, skillUsed: output.skill_used });
      await this.deps.onDataChanged?.();
      this.emit('task_completed', { taskId });
      return;
    }

    const approval = this.deps.db.createApproval({
      taskId,
      messageId: message.id,
      documentId: doc?.id ?? null,
      groupJid: message.groupJid,
      waMessageId: message.waMessageId,
      senderName: message.senderName,
      reasons,
      draftReply: reply,
      plannedActions: [],
      extractedDoc: output.extracted_document,
    });
    if (doc) this.deps.db.updateDocumentStatus(doc.id, 'pending_approval');
    if (ownerAlreadyReplied) this.deps.db.markPendingApprovalsOwnerReplied(message.groupJid);
    if (!ownerAlreadyReplied && !opts.forceApproval) await ack.triggerNow();
    else ack.cancel();
    this.deps.db.updateTask(taskId, { status: 'awaiting_approval', groupReply: reply, skillUsed: output.skill_used, internalNotes: output.internal_notes });
    await this.deps.onDataChanged?.();
    this.emit(opts.ownerPreview ? 'preview_created' : 'approval_created', approval);
  }

  private saveDocument(message: GroupMessageRecord, output: AgentResult): DocumentRecord | null {
    if (!output.extracted_document?.is_financial_document) return null;
    return this.deps.db.insertDocument({
      messageId: message.id,
      waMessageId: message.waMessageId,
      groupJid: message.groupJid,
      senderName: message.senderName,
      attachmentPath: message.attachmentPath,
      attachmentHash: message.attachmentHash,
      status: 'pending_approval',
      extracted: output.extracted_document,
      confidence: output.confidence,
      warnings: output.warnings,
    });
  }

  private formatGroupReply(reply: string | null | undefined, group: SyncedGroupRecord | null): string | null {
    const clean = (reply ?? '').trim();
    if (!clean) return null;
    const sig = group?.replySignature?.trim();
    return sig && !clean.endsWith(sig) ? `${clean}\n${sig}` : clean;
  }

  // ------------------------------------------------------------------ permission requests (CLI-native)

  private createPermissionRequest(
    output: AgentResult,
    origin: 'group' | 'owner_chat',
    where: { groupJid?: string; taskId?: number; messageId?: number }
  ): PermissionRequestRecord {
    const tools = output.meta!.permissionRequests;
    const req = this.deps.db.createPermissionRequest({
      provider: output.meta!.provider,
      sessionId: output.meta!.sessionId!,
      tools,
      origin,
      groupJid: where.groupJid ?? null,
      taskId: where.taskId ?? null,
      messageId: where.messageId ?? null,
      summary: output.internal_notes || '',
    });
    this.log('warn', 'permission', `The agent wants to use ${[...new Set(tools.map((t) => describeTool(t.tool)))].join(', ')} — waiting for you.`, {
      permissionRequestId: req.id,
    });
    this.emit('permission_created', req);
    return req;
  }

  /**
   * The Owner answered a permission request: resume the same CLI session with the tool allowed
   * (or explicitly refused) and carry on exactly where the agent stopped.
   */
  public async resolvePermission(id: number, decision: PermissionDecision): Promise<void> {
    const req = this.deps.db.getPermissionRequest(id);
    if (!req) throw new Error(`Permission request #${id} not found.`);
    if (req.status !== 'pending') throw new Error(`Permission request #${id} was already answered.`);

    const toolNames = [...new Set(req.tools.map((t) => t.tool))];
    const allowed = decision !== 'deny';
    this.deps.db.resolvePermissionRequest(id, allowed ? 'allowed' : 'denied');
    if (decision === 'allow_always') allowTools(this.deps.config.agentWorkspaceDir, toolNames);
    this.log('info', 'permission', `${allowed ? 'Allowed' : 'Declined'} ${toolNames.map(describeTool).join(', ')}${decision === 'allow_always' ? ' (always)' : ''}.`);
    this.emit('permission_updated', req);

    const labels = toolNames.map(describeTool).join(', ');
    const resume: AgentRunContext['resume'] = {
      provider: req.provider as AgentProvider,
      sessionId: req.sessionId,
      allowTools: allowed ? toolNames : [],
      note: allowed
        ? `The Owner approved: ${labels}. Use it now to finish the task, then return the final JSON.`
        : `The Owner declined: ${labels}. Do not use it. Finish as well as you can without it (say the Owner will follow up if needed), then return the final JSON.`,
    };

    await this.queue.enqueue(`permission-${id}`, async () => {
      if (req.origin === 'owner_chat') {
        try {
          const output = await this.deps.brain.run({ ...this.emptyContext(), resume });
          this.postOwnerChatAnswer(output);
        } catch (err) {
          this.addOwnerChatMessage(`I couldn't finish that: ${err instanceof Error ? err.message : String(err)}`, { ok: false });
        }
        return;
      }
      const message = req.messageId ? this.deps.db.getMessageById(req.messageId) : null;
      if (!message || !req.taskId) return;
      const group = this.deps.db.getSyncedGroup(message.groupJid);
      try {
        const output = await this.runWithTyping(message.groupJid, { ...this.buildGroupContext(message, group, {}), resume });
        await this.handleGroupResult(req.taskId, message, group, output, { group }, NO_ACK);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.finishTask(req.taskId, 'failed', { errorMessage: errMsg });
        this.log('error', 'agent', `The agent could not finish after your answer: ${errMsg}`);
      }
    });
  }

  private emptyContext(): AgentRunContext {
    return {
      message: {
        id: 0,
        waMessageId: `owner-${Date.now()}`,
        groupJid: 'owner-chat',
        senderJid: 'owner',
        senderName: 'Owner',
        role: 'owner',
        mediaType: 'text',
        body: '',
        transcript: null,
        attachmentPath: null,
        attachmentMime: null,
        attachmentHash: null,
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        createdAt: new Date().toISOString(),
      },
      recentHistory: [],
      historySearchHits: [],
    };
  }

  private addOwnerChatMessage(text: string, meta: Record<string, unknown> = {}): void {
    const entry = this.deps.db.addOwnerChat('agent', text, meta);
    this.emit('owner_chat', entry);
  }

  private postOwnerChatAnswer(output: AgentResult): void {
    if ((output.meta?.permissionRequests.length ?? 0) > 0 && output.meta?.sessionId) {
      const req = this.createPermissionRequest(output, 'owner_chat', {});
      this.addOwnerChatMessage(this.permissionAskText(req), { permissionRequestId: req.id });
      return;
    }
    this.addOwnerChatMessage((output.group_reply || output.internal_notes || 'Done.').trim(), { ok: true });
  }

  private permissionAskText(req: PermissionRequestRecord): string {
    const labels = [...new Set(req.tools.map((t) => describeTool(t.tool)))].join(', ');
    return `I need your OK to use ${labels}. Allow it below or in Needs me, and I'll continue.`;
  }

  // ------------------------------------------------------------------ approvals of drafted replies

  public async resolveApproval(
    approvalId: number,
    action: 'approve_send' | 'approve_silent' | 'reject',
    options?: { editedReply?: string; ownerNote?: string }
  ): Promise<ApprovalRecord> {
    const existing = this.deps.db.getApprovalById(approvalId);
    if (!existing) throw new Error(`Approval #${approvalId} not found.`);
    if (existing.status !== 'pending') throw new Error(`Approval #${approvalId} is already ${existing.status}.`);

    if (action === 'reject') {
      const updated = this.deps.db.resolveApproval(approvalId, 'rejected', null, options?.ownerNote);
      if (existing.documentId) this.deps.db.updateDocumentStatus(existing.documentId, 'rejected');
      this.finishTask(existing.taskId, 'completed', { finalReplySent: false });
      this.log('info', 'approval', 'You discarded a draft.');
      await this.deps.onDataChanged?.();
      this.emit('approval_updated', updated);
      return updated!;
    }

    const finalReply = (options?.editedReply ?? existing.draftReply).trim();
    if (existing.documentId) this.deps.db.updateDocumentStatus(existing.documentId, 'approved');
    let sent = false;
    if (action === 'approve_send' && finalReply) {
      await this.responder.sendGroupReply({
        groupJid: existing.groupJid,
        text: finalReply,
        quotedWaMessageId: existing.waMessageId.startsWith('owner-cmd-') ? undefined : existing.waMessageId,
        sendTypingIndicator: this.deps.config.sendTypingIndicator,
      });
      sent = true;
    }
    const status = action === 'approve_send' ? 'approved_sent' : 'approved_silent';
    const updated = this.deps.db.resolveApproval(approvalId, status, finalReply, options?.ownerNote);
    this.finishTask(existing.taskId, 'completed', { finalReplySent: sent, groupReply: finalReply });
    this.log('info', 'approval', sent ? 'You approved a reply — sent to the group.' : 'You approved without sending.');
    await this.deps.onDataChanged?.();
    this.emit('approval_updated', updated);
    return updated!;
  }

  // ------------------------------------------------------------------ the Owner's web chat

  /**
   * `@group <instruction>` → the agent drafts a message for that group (you review it);
   * `@group exact: <text>` → sent as typed; anything else → a private question to the agent.
   */
  public async handleOwnerCommand(rawText: string): Promise<OwnerCommandResult> {
    const text = rawText.trim();
    if (!text) return { ok: false, replyText: 'Type a message first.' };
    if (text.startsWith('@')) return this.executeAtCommand(text);
    return this.askAgent(text);
  }

  /** A private question from the Owner, answered by the CLI with all its skills and connectors. */
  public async askAgent(question: string): Promise<OwnerCommandResult> {
    const activeGroups = this.deps.db.listSyncedGroups(true);
    const recentChat = this.deps.db
      .listOwnerChat(12)
      .filter((c) => c.text !== question)
      .map((c) => ({ role: c.role, text: c.text }));
    try {
      const output = await this.deps.brain.run({
        ...this.emptyContext(),
        historySearchHits: searchAllActiveGroupsForOwner(this.deps.db, question, 10),
        ownerChat: { question, activeGroups: activeGroups.map((g) => `${g.subject} (@${g.handle})`), recentChat },
      });
      if ((output.meta?.permissionRequests.length ?? 0) > 0 && output.meta?.sessionId) {
        const req = this.createPermissionRequest(output, 'owner_chat', {});
        return { ok: true, action: 'permission_needed', permissionRequestId: req.id, replyText: this.permissionAskText(req) };
      }
      return { ok: true, action: 'answer', replyText: (output.group_reply || output.internal_notes || 'Done.').trim() };
    } catch (err) {
      return { ok: false, action: 'error', replyText: `I couldn't answer that: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private async executeAtCommand(rawText: string): Promise<OwnerCommandResult> {
    const resolved = resolveOwnerAtCommand(rawText, this.deps.db.listSyncedGroups(true));
    if (!resolved) return { ok: false, replyText: 'Start with @ and a group name, e.g. "@finance remind them about the invoices".' };

    if (resolved.kind === 'not_found') {
      const q = resolved.query.toLowerCase();
      const inactive = this.deps.db.listSyncedGroups(false).find((g) => !g.isActive && (g.handle.toLowerCase() === q || g.subject.toLowerCase().includes(q)));
      return inactive
        ? { ok: false, action: 'inactive_group', replyText: `"${inactive.subject}" is switched off. Turn it on in Groups first.` }
        : { ok: false, action: 'not_found', replyText: `I couldn't find an active group called "@${resolved.query}".` };
    }
    if (resolved.kind === 'ambiguous') {
      const choices = resolved.candidates.map((c, i) => ({ index: i + 1, label: `${c.label} (@${c.handle})` }));
      return {
        ok: false,
        action: 'ambiguous',
        ambiguousChoices: choices,
        replyText: [`More than one group matches "@${resolved.query}". Use the exact name:`, ...choices.map((c) => `${c.index}. ${c.label}`)].join('\n'),
      };
    }

    const { group, instruction, exactText, isRespondToRecent } = resolved;
    if (exactText) {
      const textToSend = this.formatGroupReply(exactText, group) ?? exactText;
      await this.responder.sendGroupReply({ groupJid: group.jid, text: textToSend, sendTypingIndicator: this.deps.config.sendTypingIndicator });
      this.log('info', 'owner_cmd', `You sent a message to ${group.subject}.`, { groupJid: group.jid });
      return { ok: true, action: 'group_exact_sent', targetJid: group.jid, replyText: `Sent to ${group.subject}.` };
    }

    const message = this.deps.db.insertMessage({
      waMessageId: `owner-cmd-${Date.now()}`,
      groupJid: group.jid,
      senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
      senderName: 'Owner',
      role: 'owner',
      mediaType: 'text',
      body: instruction,
      timestampMs: Date.now(),
    });
    const task = this.deps.db.createTask({ messageId: message.id, waMessageId: message.waMessageId, groupJid: group.jid, status: 'queued' });
    const ownerInstruction = isRespondToRecent
      ? `Read the latest conversation in "${group.subject}" and write the reply the group needs. Owner note: ${instruction}`
      : `Write a message for "${group.subject}" in a natural, human tone that says: ${instruction}`;

    await this.queue.enqueue(`owner-cmd-${task.id}`, () =>
      this.processTask(task.id, message, { group, ownerInstruction, forceApproval: true, ownerPreview: true })
    );

    const draft = this.deps.db.listApprovals('pending', 200).find((a) => a.taskId === task.id);
    if (draft) return { ok: true, action: 'group_preview', targetJid: group.jid, approvalId: draft.id, replyText: `Here's what I'll post in ${group.subject}:` };
    const permission = this.deps.db.listPermissionRequests('pending', 20).find((p) => p.taskId === task.id);
    if (permission) {
      return { ok: true, action: 'permission_needed', targetJid: group.jid, permissionRequestId: permission.id, replyText: this.permissionAskText(permission) };
    }
    const done = this.deps.db.getTaskById(task.id);
    return {
      ok: false,
      action: 'group_preview_failed',
      targetJid: group.jid,
      replyText:
        done?.status === 'failed'
          ? `I couldn't draft that for ${group.subject}: ${done.errorMessage ?? 'unknown error'}`
          : `Nothing to post in ${group.subject}. ${done?.internalNotes ?? ''}`.trim(),
    };
  }

  // ------------------------------------------------------------------ schedules

  public async executeScheduledJob(job: ScheduledJobRecord): Promise<string> {
    if (this.runtimeState.isMasterPaused()) throw new Error('The agent is paused');

    const group = job.groupJid ? this.deps.db.getSyncedGroup(job.groupJid) : null;
    if (!group) {
      // No group: the answer comes to the Owner's private chat (e.g. "every morning, summarise my groups").
      this.deps.db.addOwnerChat('owner', `⏰ ${job.name}: ${job.prompt}`, { scheduledJobId: job.id });
      const res = await this.askAgent(job.prompt);
      if (res.action !== 'permission_needed') this.addOwnerChatMessage(res.replyText, { ok: res.ok, scheduledJobId: job.id });
      else this.addOwnerChatMessage(res.replyText, { permissionRequestId: res.permissionRequestId });
      return `Ran "${job.name}" — answer is in your chat.`;
    }

    const message = this.deps.db.insertMessage({
      waMessageId: `sched-${job.id}-${Date.now()}`,
      groupJid: group.jid,
      senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
      senderName: 'Owner',
      role: 'owner',
      mediaType: 'text',
      body: `[Scheduled: ${job.name}] ${job.prompt}`,
      timestampMs: Date.now(),
    });
    const task = this.deps.db.createTask({ messageId: message.id, waMessageId: message.waMessageId, groupJid: group.jid, status: 'queued' });
    await this.queue.enqueue(`sched-task-${task.id}`, () =>
      this.processTask(task.id, message, {
        group,
        ownerInstruction: job.prompt,
        sendDirect: job.deliveryMode === 'direct_send',
        forceApproval: job.deliveryMode === 'approval_first',
      })
    );
    return `Ran "${job.name}" for ${group.subject}.`;
  }
}
