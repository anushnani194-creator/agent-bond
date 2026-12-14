import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import type { AgentProvider, RuntimeControlPlane } from '../control/runtimeState.js';
import { resolveOwnerAtCommand } from '../control/targetResolver.js';
import { saveAttachmentBuffer } from '../media/downloader.js';
import { makeTextVersion } from '../media/convert.js';
import type { TranscriberOptions } from '../media/transcriber.js';
import type { BondDatabase, PermissionRequestRecord } from '../storage/db.js';
import { searchAllActiveGroupsForOwner, searchOwnerChat, searchGroupHistory } from '../storage/historySearch.js';
import type {
  ActivityLogRecord,
  AppConfig,
  ApprovalRecord,
  DocumentRecord,
  GroupMessageRecord,
  ScheduledJobRecord,
  SyncedGroupRecord,
  TaskJob,
  TaskJobKind,
  TaskRecord,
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
import { isAutoAllowedInPrivate, readPolicy, rememberTools, taskAllowedTools } from './toolPolicy.js';
import { addFollowUps, closeFollowUps, listFollowUps, logProactive, recentProactive } from './proactive.js';
import { isRateLimitError, limitResetAt, type AgentBrain, type AgentResult, type AgentRunContext } from './brain.js';
import { LaneQueue } from './queue.js';
import { triageGroupMessage } from './triage.js';

export interface OrchestratorDeps {
  config: AppConfig;
  db: BondDatabase;
  transport: WhatsAppTransport;
  brain: AgentBrain;
  runtimeState: RuntimeControlPlane;
  getTranscriberOptions: () => TranscriberOptions;
  onDataChanged?: () => Promise<void> | void;
  /** Waits before trying a failed run again (default 10 s, then 30 s). */
  retryDelaysMs?: number[];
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
  /** Files the agent made (paths inside its folder, e.g. work/invoice-001.pdf). */
  files?: string[];
}

/** Owner-attached files for a private question. */
export interface OwnerAttachment {
  name: string;
  path: string;
  mime: string;
  textPath?: string | null;
  note?: string | null;
}

/** Light messages ("hi", "thanks", "ok") go to a small, cheap model — they don't need the big one. */
export function isSmallTalk(text: string): boolean {
  const t = text.replace(/@\S+/g, '').trim().toLowerCase();
  if (!t || t.length > 40) return false;
  return /^(hi+|hey+|hello+|hlo+|yo|sup|good (morning|afternoon|evening|night)|gm|gn|thanks?( you)?|thank u|thx|ty|ok(ay)?|cool|great|nice|bro|how (r|are) (u|you)\??|how's it going\??|👍|🙏|😊|👋)[\s!.?😊👍🙏👋]*$/.test(t);
}

const SESSION_IDLE_MS = 3 * 60 * 60_000;
const SESSION_MAX_TURNS = 30

/** Approval reason marking a web-chat @group draft (shown inline in Chat, not in Needs me). */
export const OWNER_PREVIEW_REASON = 'Owner command preview';

/** allow_task: allow it and anything else the same job needs (incl. send/money) for this one run. */
export type PermissionDecision = 'allow_once' | 'allow_task' | 'allow_always' | 'deny';

/** A member's task that hasn't started yet: their next message joins it instead of becoming a new one. */
interface OpenTask {
  taskId: number;
  timer: NodeJS.Timeout | null;
  done: Promise<void> | null;
}

/** Messages older than this (Bond was offline) are not answered on their own — they go to Needs me. */
export const STALE_MESSAGE_MS = 2 * 60 * 60_000;
/** Runs per task, counting the first one. */
const MAX_ATTEMPTS = 3;
const PRIORITY_KINDS = new Set<TaskJobKind>(['summon', 'owner_cmd']);

interface TaskOptions {
  kind?: TaskJobKind;
  /** Bond's reply to the earlier message it was answering when this one arrived. */
  previousReply?: string | null;
  group?: SyncedGroupRecord | null;
  ownerInstruction?: string;
  directlyAddressed?: boolean;
  /** Always hold the reply for the Owner (web @group drafts, "approval first" schedules). */
  forceApproval?: boolean;
  /** Send without asking (Owner's own `!bond` summons, "send directly" schedules). */
  sendDirect?: boolean;
  /** Web-chat @group draft: shown inline in Chat instead of in Needs me. */
  ownerPreview?: boolean;
  /** A member's `#bond` look-up in an internal group (read-only tools, small jobs). */
  lookup?: boolean;
  /** Set by processTask: this member may be answered directly (auto-reply group or `#bond` look-up). */
  memberDirect?: boolean;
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
  /** One line per chat; two team chats at once; the Owner's jobs first. */
  public readonly queue = new LaneQueue(2);
  public readonly responder: HumanResponder;
  public readonly runtimeState: RuntimeControlPlane;
  /** Per group + sender: the task their next message joins (until it starts). */
  private readonly openTasks = new Map<string, OpenTask>();
  /** Per group + sender: the Needs-me item that more old messages (caught up after being offline) join. */
  private readonly openMissed = new Map<string, number>();
  /** Task running in each lane right now. */
  private readonly runningTask = new Map<string, number>();
  /** Tasks this process has already scheduled (so recovery never runs one twice). */
  private readonly liveTasks = new Set<number>();
  private dataChain: Promise<void> = Promise.resolve();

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
    // Seen before (WhatsApp hands some messages over again after a restart): its task already exists.
    if (this.deps.db.getMessageByWaId(msg.waMessageId)) return;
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
    // A message starting with `!` (or `!bond` / `#bond`) is a command for the agent.
    const instruction = ownerSummon(saved.transcript || saved.body, prefix);
    if (!instruction || this.runtimeState.isMasterPaused()) return;

    const group = this.deps.db.getSyncedGroup(saved.groupJid);
    const job: TaskJob = { kind: 'summon', messageIds: [saved.id], ownerInstruction: instruction, sendDirect: true };
    if (this.isStale(saved)) {
      this.addMissed(saved, job, this.offlineReason(saved));
      return;
    }
    const task = this.createJobTask(saved, job);
    this.log('info', 'owner', `You summoned the agent with ${prefix} in ${group?.subject ?? saved.groupJid}.`);
    await this.enqueueTask(task);
  }

  /**
   * A member's message in an activated group. Every message is stored (the agent can read and search
   * all activated groups). Then, by group:
   *  - auto-reply groups (Bond-Testing): the agent answers members directly;
   *  - internal look-up groups: a teammate's `#bond …` gets a direct, read-only, labelled answer;
   *  - everywhere: a tag of the Owner (or a reply to the Owner) becomes a DRAFT for the Owner.
   */
  private async handleMemberGroupMessage(msg: IncomingNormalizedMessage): Promise<void> {
    const saved = await this.persistMessageWithMedia(msg, 'member');
    this.emit('message_recorded', saved);

    const group = this.deps.db.getSyncedGroup(saved.groupJid);
    if (this.runtimeState.isMasterPaused() || group?.isPaused) return;

    const burstKey = `${saved.groupJid}::${saved.senderJid}`;
    const openJob = this.openTasks.has(burstKey) ? this.deps.db.getTaskById(this.openTasks.get(burstKey)!.taskId)?.job ?? null : null;
    const mentionsOwner = Boolean(msg.isMentioned || msg.isReplyToOwner);
    const autoReply = this.runtimeState.canAutoReplyInGroup(saved.groupJid);
    const lookup = this.runtimeState.canLookupInGroup(saved.groupJid) && (isMemberLookup(saved.transcript || saved.body) || Boolean(openJob?.lookup));

    if (autoReply && !lookup) {
      // "ok", "thanks", stickers… never cost an agent run unless the agent or the Owner was addressed.
      const detected = detectMentionOrReply({ body: saved.body, mentionedJids: msg.mentionedJids, quotedParticipantJid: msg.quotedParticipantJid, ownJids: [], aliases: ['bond', 'agentbond', ...(group ? [group.handle] : [])] });
      const addressed = mentionsOwner || detected.isMentioned;
      const triage = triageGroupMessage({ mediaType: saved.mediaType, body: saved.body, transcript: saved.transcript });
      if (!addressed && !triage.invokeClaude && !openJob) return;
    } else if (!lookup && !mentionsOwner && !openJob) {
      return; // stored only
    }
    const direct = autoReply || lookup;
    this.log(
      'info',
      direct ? 'queue' : 'mention',
      lookup
        ? `${saved.senderName} asked #bond in ${group?.subject ?? saved.groupJid} — looking it up.`
        : direct
          ? `Answering ${saved.senderName} in ${group?.subject ?? saved.groupJid}.`
          : `${saved.senderName} mentioned you in ${group?.subject ?? saved.groupJid} — preparing a draft for you.`,
      { messageId: saved.id }
    );
    if (direct && this.isStale(saved)) {
      this.addMissed(saved, { kind: 'member', messageIds: [saved.id], directlyAddressed: true, ...(lookup ? { lookup } : {}) }, this.offlineReason(saved));
      return;
    }

    // Rapid-fire messages from one sender are drafted together, in one run. The task is saved
    // straight away, so a restart during the wait loses nothing.
    const debounceMs = Math.max(0, this.runtimeState.getDebounceMs());
    const open = this.openTasks.get(burstKey);
    const openTask = open ? this.deps.db.getTaskById(open.taskId) : null;
    if (open && openTask?.job) {
      this.deps.db.updateTask(openTask.id, {
        job: { ...openTask.job, messageIds: [...openTask.job.messageIds, saved.id] },
        ...(open.timer ? { notBeforeMs: Date.now() + debounceMs } : {}),
      });
      if (open.timer) {
        clearTimeout(open.timer);
        open.timer = setTimeout(() => void this.startOpenTask(burstKey), debounceMs);
      }
      this.log('info', 'queue', `${saved.senderName} added to their message — handling both together.`, { taskId: openTask.id });
      await open.done;
      return;
    }

    const busyWith = this.runningTask.get(saved.groupJid);
    const task = this.createJobTask(
      saved,
      { kind: 'member', messageIds: [saved.id], directlyAddressed: true, ...(direct ? {} : { forceApproval: true }), ...(lookup ? { lookup } : {}), ...(busyWith ? { afterTaskId: busyWith } : {}) },
      debounceMs > 0 ? Date.now() + debounceMs : null
    );
    const entry: OpenTask = { taskId: task.id, timer: null, done: null };
    this.openTasks.set(burstKey, entry);
    if (debounceMs === 0) {
      await this.startOpenTask(burstKey);
      return;
    }
    entry.timer = setTimeout(() => void this.startOpenTask(burstKey), debounceMs);
  }

  /** Stops the timers (Bond is shutting down). Waiting tasks stay saved and are picked up on the next start. */
  public shutdown(): void {
    for (const entry of this.openTasks.values()) if (entry.timer) clearTimeout(entry.timer);
    this.openTasks.clear();
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    this.stopJournal();
  }

  /** Sends every waiting burst to the queue now and waits until they are answered. */
  public async flushAllBursts(): Promise<void> {
    await Promise.all([...this.openTasks.keys()].map((key) => this.startOpenTask(key)));
  }

  /** The wait for more messages is over: queue the task (it still takes new messages until it starts). */
  private startOpenTask(key: string): Promise<void> {
    const entry = this.openTasks.get(key);
    if (!entry) return Promise.resolve();
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (!entry.done) {
      const task = this.deps.db.getTaskById(entry.taskId);
      entry.done = task
        ? this.enqueueTask(task, () => {
            if (this.openTasks.get(key) === entry) this.openTasks.delete(key);
          })
        : Promise.resolve();
    }
    return entry.done;
  }

  private createJobTask(message: GroupMessageRecord, job: TaskJob, notBeforeMs: number | null = null): TaskRecord {
    return this.deps.db.createTask({
      messageId: message.id,
      waMessageId: message.waMessageId,
      groupJid: message.groupJid,
      status: 'queued',
      lane: message.groupJid,
      job,
      notBeforeMs,
    });
  }

  /** Puts a saved task in its chat's line. `onStart` runs the moment it leaves the line. */
  private enqueueTask(task: TaskRecord, onStart?: () => void): Promise<void> {
    this.liveTasks.add(task.id);
    const priority = task.job ? PRIORITY_KINDS.has(task.job.kind) : false;
    return this.queue
      .enqueue(
        task.lane ?? task.groupJid,
        `task-${task.id}`,
        async () => {
          onStart?.();
          await this.runStoredTask(task.id);
        },
        { priority }
      )
      .finally(() => this.liveTasks.delete(task.id));
  }

  /** Runs a task from what is saved in the database — the same way after a restart as before it. */
  private async runStoredTask(taskId: number): Promise<void> {
    const db = this.deps.db;
    const task = db.getTaskById(taskId);
    if (!task?.job || (task.status !== 'queued' && task.status !== 'processing')) return;
    const job = task.job;
    const messages = job.messageIds.map((id) => db.getMessageById(id)).filter((m): m is GroupMessageRecord => m !== null);
    if (messages.length === 0) {
      this.finishTask(taskId, 'failed', { errorMessage: 'The message is no longer saved.' });
      return;
    }
    const message = bundleMessages(messages);
    const previous = job.afterTaskId ? db.getTaskById(job.afterTaskId) : null;
    const lane = task.lane ?? task.groupJid;
    this.runningTask.set(lane, taskId);
    try {
      await this.processTask(taskId, message, {
        kind: job.kind,
        group: db.getSyncedGroup(message.groupJid),
        directlyAddressed: job.directlyAddressed,
        ownerInstruction: job.ownerInstruction,
        sendDirect: job.sendDirect,
        forceApproval: job.forceApproval,
        ownerPreview: job.ownerPreview,
        lookup: job.lookup,
        previousReply: previous?.groupReply ?? null,
      });
    } finally {
      if (this.runningTask.get(lane) === taskId) this.runningTask.delete(lane);
    }
  }

  // ------------------------------------------------------------------ messages Bond couldn't answer

  private isStale(message: GroupMessageRecord, now = Date.now()): boolean {
    return now - message.timestampMs > STALE_MESSAGE_MS;
  }

  private offlineReason(message: GroupMessageRecord, now = Date.now()): string {
    return `It came in ${agoText(now - message.timestampMs)} while I was offline, so I didn't answer it on my own.`;
  }

  /** A message Bond won't answer by itself: it goes to Needs me for the Owner to decide. */
  private addMissed(message: GroupMessageRecord, job: TaskJob, reason: string): TaskRecord {
    const task = this.createJobTask(message, job);
    this.markMissed(task.id, reason);
    return this.deps.db.getTaskById(task.id)!;
  }

  private markMissed(taskId: number, reason: string): void {
    this.finishTask(taskId, 'failed', { errorMessage: reason, needsOwner: true });
    const task = this.deps.db.getTaskById(taskId);
    const message = task ? this.deps.db.getMessageById(task.job?.messageIds.at(-1) ?? task.messageId) : null;
    const where = task ? this.deps.db.getSyncedGroup(task.groupJid)?.subject ?? 'a group' : 'a group';
    this.log('warn', 'queue', `Couldn't answer ${message?.senderName ?? 'a message'} in ${where}: ${reason}`, { taskId });
    this.emit('missed_changed');
    this.alert(`missed:${task?.groupJid ?? ''}`, `I didn't answer ${message?.senderName ?? 'someone'} in ${where}. ${reason} It's in Needs me — tap Answer now or Dismiss.`);
  }

  /** Needs me → Answer now: run it as if it had just arrived. */
  public answerMissed(taskId: number): boolean {
    const task = this.deps.db.getTaskById(taskId);
    if (!task?.needsOwner) return false;
    const job = task.job ?? legacyJob(this.deps.db, task);
    if (!job) return false;
    this.deps.db.updateTask(taskId, { needsOwner: false, status: 'queued', attempts: 0, errorMessage: null, finishedAt: null, job, notBeforeMs: null });
    for (const [key, id] of this.openMissed) if (id === taskId) this.openMissed.delete(key);
    this.emit('missed_changed');
    void this.enqueueTask(this.deps.db.getTaskById(taskId)!).catch((err) => this.log('error', 'queue', `Answer now failed: ${String(err)}`));
    return true;
  }

  public dismissMissed(taskId: number): boolean {
    const task = this.deps.db.getTaskById(taskId);
    if (!task?.needsOwner) return false;
    this.deps.db.updateTask(taskId, { needsOwner: false, status: 'ignored', internalNotes: 'Dismissed by the Owner.' });
    for (const [key, id] of this.openMissed) if (id === taskId) this.openMissed.delete(key);
    this.emit('missed_changed');
    return true;
  }

  /**
   * After a restart: tasks that were waiting or running are picked up again. A reply that already went
   * out is never sent twice; messages older than 2 hours go to Needs me instead of a late answer.
   */
  public recoverUnfinishedTasks(now = Date.now()): { resumed: number; missed: number } {
    const db = this.deps.db;
    const held = new Set([...this.heldByGroup.values()].map((h) => h.taskId));
    let resumed = 0;
    let missed = 0;
    for (const task of db.listUnfinishedTasks()) {
      if (held.has(task.id) || this.liveTasks.has(task.id)) continue;
      if (task.finalReplySent) {
        this.finishTask(task.id, 'completed', { internalNotes: 'The reply went out before a restart.' });
        continue;
      }
      const job = task.job ?? legacyJob(db, task);
      // A draft the Owner asked for in the chat: they get told there, and can simply ask again.
      if (!job || job.kind === 'owner_cmd') {
        this.finishTask(task.id, 'failed', { errorMessage: 'Interrupted by a restart.' });
        continue;
      }
      const messages = job.messageIds.map((id) => db.getMessageById(id)).filter((m): m is GroupMessageRecord => m !== null);
      if (messages.length === 0) {
        this.finishTask(task.id, 'failed', { errorMessage: 'The message is no longer saved.' });
        continue;
      }
      const attempts = task.status === 'processing' ? task.attempts + 1 : task.attempts;
      const newest = messages[messages.length - 1];
      if (this.isStale(newest, now)) {
        db.updateTask(task.id, { job, attempts });
        this.markMissed(task.id, this.offlineReason(newest, now));
        missed++;
        continue;
      }
      if (attempts >= MAX_ATTEMPTS) {
        db.updateTask(task.id, { job, attempts });
        this.markMissed(task.id, `I was restarted in the middle of it ${attempts} times, so I stopped trying.`);
        missed++;
        continue;
      }
      db.updateTask(task.id, { status: 'queued', attempts, job });
      const fresh = db.getTaskById(task.id)!;
      const wait = Math.max(0, (task.notBeforeMs ?? 0) - now);
      this.liveTasks.add(task.id);
      const start = () => void this.enqueueTask(fresh).catch((err) => this.log('error', 'queue', `Resuming task #${task.id} failed: ${String(err)}`));
      if (wait > 0) setTimeout(start, wait).unref?.();
      else start();
      resumed++;
    }
    if (resumed || missed) {
      this.log('info', 'queue', `After the restart: picked up ${resumed} unanswered message${resumed === 1 ? '' : 's'}${missed ? `, ${missed} went to Needs me` : ''}.`);
    }
    return { resumed, missed };
  }

  /** Called when the data behind the spreadsheets changed (one export at a time). */
  private dataChanged(): Promise<void> {
    const next = this.dataChain.then(() => this.deps.onDataChanged?.());
    this.dataChain = next.catch(() => {});
    return next;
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

        if (mediaType !== 'image') {
          // A readable text version next to the file: Excel → text, Word → text, voice/video → transcript.
          const tv = await makeTextVersion(attachmentPath, attachmentMime ?? '', this.deps.getTranscriberOptions());
          if (tv.transcript) {
            transcript = tv.transcript;
            this.log('info', 'voice', `Transcribed a voice note from ${msg.senderName}.`, { chars: transcript.length });
          } else if (tv.note) {
            this.log('warn', 'media', `${msg.senderName}'s file: ${tv.note}`);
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
      ownerStyleSamples: this.deps.db
        .getRecentOwnerMessages(12, message.groupJid)
        .map((m) => m.body.replace(/\s+/g, ' ').trim().slice(0, 200)),
      ownerInstruction: opts.ownerInstruction,
      directlyAddressed: opts.directlyAddressed,
      ...(opts.lookup && !opts.ownerInstruction ? { lookup: true } : {}),
      ...(opts.previousReply ? { answeredJustBefore: opts.previousReply } : {}),
      trust: message.role === 'owner' || opts.ownerInstruction ? 'owner' : 'group',
      model: !opts.ownerInstruction && !message.attachmentPath && isSmallTalk(message.body) ? 'haiku' : undefined,
    };
  }

  // ------------------------------------------------------------------ conversation memory (CLI sessions)

  /**
   * Each conversation (your private chat, each group) keeps one CLI session for a few hours, so the
   * agent remembers what was said and what it did. A fresh one starts after 3 quiet hours, each
   * new day, or after 30 turns.
   */
  private threadSession(thread: string): string | undefined {
    try {
      const s = JSON.parse(this.deps.db.getSetting(`session:${thread}`) ?? 'null') as { id: string; atMs: number; turns: number; day: string } | null;
      if (!s) return undefined;
      if (Date.now() - s.atMs > SESSION_IDLE_MS || s.day !== new Date().toDateString() || s.turns >= SESSION_MAX_TURNS) return undefined;
      return s.id;
    } catch {
      return undefined;
    }
  }

  private saveThreadSession(thread: string, output: AgentResult): void {
    if (output.meta?.provider !== 'claude' || !output.meta.sessionId) return;
    let turns = 1;
    try {
      const prev = JSON.parse(this.deps.db.getSetting(`session:${thread}`) ?? 'null') as { id: string; turns: number } | null;
      if (prev?.id === output.meta.sessionId) turns = prev.turns + 1;
    } catch {
      /* start over */
    }
    this.deps.db.setSetting(`session:${thread}`, JSON.stringify({ id: output.meta.sessionId, atMs: Date.now(), turns, day: new Date().toDateString() }));
  }

  public forgetThread(thread: string): void {
    this.deps.db.setSetting(`session:${thread}`, 'null');
  }

  /**
   * Runs the brain. In private runs, a refused *read* on an enabled business connector is granted
   * straight away (and remembered), so the Owner is only asked about real actions.
   */
  private async runBrain(context: AgentRunContext, thread?: string): Promise<AgentResult> {
    if (thread && !context.resume && !context.continueSession) {
      const id = this.threadSession(thread);
      if (id) context = { ...context, continueSession: id };
    }
    if (!context.resume && !context.followUps) context = { ...context, followUps: this.followUpsFor(context) };
    let output: AgentResult;
    try {
      try {
        output = await this.deps.brain.run(context);
      } catch (err) {
        if (!context.continueSession || isRateLimitError(err)) throw err;
        // The old session couldn't be continued — start a fresh one.
        if (thread) this.forgetThread(thread);
        context = { ...context, continueSession: undefined };
        output = await this.deps.brain.run(context);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not logged in|please run \/login|\/login|invalid api key|authentication_error|oauth token.*(expired|revoked)|credit balance is too low/i.test(msg)) {
        this.alert('claude_auth', 'Claude is signed out on this computer, so I can\'t answer anyone. Open a terminal, run `claude`, type /login, then `bond restart`.');
      }
      throw err;
    }
    output = await this.autoAllowInPrivate(context, output);
    if (thread) this.saveThreadSession(thread, output);
    this.captureFollowUps(context, output);
    return output;
  }

  // ------------------------------------------------------------------ follow-ups, proactive runs, alerts

  /** The follow-ups to show the agent: all of them privately; this group's in a group. */
  private followUpsFor(context: AgentRunContext): AgentRunContext['followUps'] {
    const groupJid = context.ownerChat ? null : context.message?.groupJid ?? null;
    const subject = (jid: string | null) => (jid ? this.deps.db.getSyncedGroup(jid)?.subject ?? 'a group' : 'tell the Owner');
    return listFollowUps(this.deps.db)
      .filter((f) => context.trust === 'owner' || f.groupJid === groupJid)
      .slice(0, 30)
      .map((f) => ({ id: f.id, at: new Date(f.atIso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }), about: f.about, where: subject(f.groupJid) }));
  }

  private captureFollowUps(context: AgentRunContext, output: AgentResult): void {
    const db = this.deps.db;
    const here = context.ownerChat ? null : context.message?.groupJid ?? null;
    const cancel = (output.cancel_follow_ups ?? []).filter((id) => context.trust === 'owner' || listFollowUps(db).some((f) => f.id === id && f.groupJid === here));
    if (cancel.length) closeFollowUps(db, cancel, 'done');
    const items = (output.follow_ups ?? []).map((f) => {
      const g = (f.group ?? '').trim().replace(/^@/, '');
      let groupJid: string | null = null;
      if (g && /^(here|this|this group)$/i.test(g)) groupJid = here;
      else if (g) groupJid = db.listSyncedGroups(true).find((x) => x.handle.toLowerCase() === g.toLowerCase() || x.subject.toLowerCase() === g.toLowerCase())?.jid ?? here;
      return { at: f.at, about: f.about, groupJid };
    });
    const added = addFollowUps(db, items, context.trust === 'owner' && !here ? 'owner' : `group:${here ?? ''}`);
    for (const f of added) this.log('info', 'follow_up', `I'll check on this ${new Date(f.atIso).toLocaleString()}: ${f.about}`);
    if (added.length || cancel.length) this.emit('follow_ups_changed');
  }

  /**
   * The agent's own initiative (a routine, a follow-up): an Owner-trust run whose answer goes to the
   * Owner's chat and WhatsApp — only when there is something worth saying.
   */
  public async runProactive(name: string, instructions: string, opts: { model?: string; always?: boolean; routineId?: string } = {}): Promise<'sent' | 'quiet' | 'permission' | 'paused'> {
    if (this.runtimeState.isMasterPaused()) return 'paused';
    const db = this.deps.db;
    const recent = recentProactive(db).filter((r) => Date.now() - r.atMs < 3 * 86_400_000).slice(-8);
    const waiting = [
      ...db.listApprovals('pending', 20).map((a) => `- Reply waiting for approval in ${db.getSyncedGroup(a.groupJid)?.subject ?? 'a group'} (to ${a.senderName}): ${a.draftReply.slice(0, 120)}`),
      ...db.listPermissionRequests('pending', 20).map((p) => `- Waiting for permission to use ${[...new Set(p.tools.map((t) => describeTool(t.tool)))].join(', ')}`),
    ];
    const question = [
      `[Not a message from the Owner — this is your own routine: ${name}. You are reaching out to them first.]`,
      instructions,
      '',
      'Waiting for the Owner right now:',
      ...(waiting.length ? waiting : ['(nothing)']),
      '',
      'What you already told the Owner recently (never repeat it unless something changed):',
      ...(recent.length ? recent.map((r) => `- ${new Date(r.atMs).toLocaleString()} (${r.routine}): ${r.text}`) : ['(nothing)']),
      '',
      'group_reply is sent to the Owner on WhatsApp as a message from you: write it like a teammate texting — short, specific, no headings.',
      opts.always ? 'Always reply (should_reply: true).' : 'If nothing is worth their attention, set should_reply: false and group_reply: null — silence is better than noise.',
    ].join('\n');
    const output = await this.runBrain({
      ...this.emptyContext(),
      trust: 'owner',
      model: opts.model,
      ownerChat: { question, activeGroups: db.listSyncedGroups(true).map((g) => `${g.subject} (@${g.handle})`), recentChat: [] },
    });
    if ((output.meta?.permissionRequests.length ?? 0) > 0 && output.meta?.sessionId) {
      const req = this.createPermissionRequest(output, 'owner_chat', {});
      this.addOwnerChatMessage(`${name}: ${this.permissionAskText(req)}`, { permissionRequestId: req.id, source: 'proactive', routine: name });
      this.emit('proactive_permission', req.id);
      return 'permission';
    }
    const text = (output.group_reply ?? '').trim();
    if (!output.should_reply || !text) {
      this.log('info', 'proactive', `${name}: nothing worth telling you.`);
      return 'quiet';
    }
    const files = this.agentFiles(output);
    logProactive(db, name, text);
    this.addOwnerChatMessage(text, { ok: true, source: 'proactive', routine: name, ...(files.length ? { files } : {}) });
    this.log('info', 'proactive', `${name}: sent you a message.`);
    return 'sent';
  }

  /** Checks on something in a group (a follow-up the agent set), with the usual reply rules. */
  public async followUpInGroup(groupJid: string, instruction: string): Promise<void> {
    const group = this.deps.db.getSyncedGroup(groupJid);
    if (!group) return;
    const message = this.deps.db.insertMessage({
      waMessageId: `followup-${Date.now()}`,
      groupJid,
      senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
      senderName: 'Owner',
      role: 'owner',
      mediaType: 'text',
      body: `[Follow-up] ${instruction}`,
      timestampMs: Date.now(),
    });
    await this.enqueueTask(this.createJobTask(message, { kind: 'followup', messageIds: [message.id], ownerInstruction: instruction }));
  }

  /** Something is broken that the Owner must know about (once every 6 hours per kind). */
  public alert(kind: string, text: string): void {
    const key = `alert_last:${kind}`;
    if (Date.now() - Number(this.deps.db.getSetting(key) ?? 0) < 6 * 3600_000) return;
    this.deps.db.setSetting(key, String(Date.now()));
    this.log('error', 'alert', text);
    this.emit('alert', { kind, text });
  }

  public clearAlert(kind: string): void {
    this.deps.db.setSetting(`alert_last:${kind}`, '0');
  }

  private async autoAllowInPrivate(context: AgentRunContext, output: AgentResult): Promise<AgentResult> {
    const ws = this.deps.config.agentWorkspaceDir;
    for (let round = 0; round < 3; round++) {
      const denied = output.meta?.permissionRequests ?? [];
      rememberTools(ws, denied.map((d) => d.tool));
      if (context.trust !== 'owner' || denied.length === 0 || !output.meta?.sessionId || output.meta.provider !== 'claude') return output;
      const policy = readPolicy(ws);
      if (!denied.every((d) => isAutoAllowedInPrivate(policy, d.tool))) return output;
      const tools = [...new Set(denied.map((d) => d.tool))];
      this.log('info', 'permission', `Used ${tools.map(describeTool).join(', ')} without asking (fine in your private chats).`);
      output = await this.deps.brain.run({
        ...context,
        resume: {
          provider: 'claude',
          sessionId: output.meta.sessionId,
          allowTools: tools,
          note: `Allowed: ${tools.map(describeTool).join(', ')}. Use it now to finish, then return the final JSON.`,
        },
      });
    }
    return output;
  }

  private async processTask(taskId: number, message: GroupMessageRecord, opts: TaskOptions = {}): Promise<void> {
    if (this.runtimeState.isMasterPaused()) {
      this.finishTask(taskId, 'ignored', { internalNotes: 'Agent was paused.' });
      return;
    }
    // A member is answered directly only in an auto-reply group or for a `#bond` look-up in an internal
    // group (checked again here, so a list change also applies to waiting tasks). Otherwise: a draft.
    if (message.role === 'member' && !opts.ownerInstruction) {
      const memberDirect = opts.lookup ? this.runtimeState.canLookupInGroup(message.groupJid) : this.runtimeState.canAutoReplyInGroup(message.groupJid);
      opts = memberDirect ? { ...opts, memberDirect: true, forceApproval: false } : { ...opts, memberDirect: false, lookup: false, forceApproval: true, sendDirect: false };
    }
    const group = opts.group ?? this.deps.db.getSyncedGroup(message.groupJid);
    this.deps.db.updateTask(taskId, { status: 'processing', startedAt: new Date().toISOString() });
    // The group never sees "typing…" or a holding message: the Owner decides what gets posted.
    const ack = NO_ACK;

    try {
      const output = await this.runBrain(this.buildGroupContext(message, group, opts));
      await this.handleGroupResult(taskId, message, group, output, opts, ack);
    } catch (err) {
      if (isRateLimitError(err)) {
        await this.holdUntilLimitResets(taskId, message, group, opts, ack, err);
        return;
      }
      ack.cancel();
      const errMsg = err instanceof Error ? err.message : String(err);
      const task = this.deps.db.getTaskById(taskId);
      if (task?.finalReplySent) {
        this.finishTask(taskId, 'completed', { errorMessage: `Replied, but then: ${errMsg}` });
        this.log('warn', 'agent', `Replied, but then something failed: ${errMsg}`, { taskId });
        return;
      }
      const attempts = (task?.attempts ?? 0) + 1;
      if (shouldRetry(errMsg, attempts)) {
        const delays = this.deps.retryDelaysMs ?? [10_000, 30_000];
        const delay = delays[Math.min(attempts - 1, delays.length - 1)] ?? 0;
        this.deps.db.updateTask(taskId, { attempts, status: 'queued', errorMessage: errMsg });
        this.log('warn', 'agent', `Trying again in ${Math.round(delay / 1000)}s (attempt ${attempts + 1} of ${MAX_ATTEMPTS}) — ${errMsg}`, { taskId });
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        await this.processTask(taskId, message, opts);
        return;
      }
      this.deps.db.updateTask(taskId, { attempts });
      // A draft the Owner asked for in the chat: the chat tells them it failed.
      if (opts.ownerPreview) {
        this.finishTask(taskId, 'failed', { errorMessage: errMsg });
        this.log('error', 'agent', `The agent could not finish: ${errMsg}`, { taskId });
        return;
      }
      const why = plainError(errMsg);
      this.markMissed(taskId, attempts > 1 ? `It failed ${attempts} times: ${why}` : `It failed: ${why}`);
    }
  }

  /** Shows WhatsApp "typing…" in the group while the CLI thinks. */
  private finishTask(
    taskId: number,
    status: 'completed' | 'ignored' | 'failed',
    extra: { internalNotes?: string; errorMessage?: string; groupReply?: string | null; finalReplySent?: boolean; skillUsed?: string | null; needsOwner?: boolean } = {}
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
    const formatted = this.formatGroupReply(output.group_reply, group);
    // `#bond` answers go out from the Owner's number: label them so nobody mistakes them for the Owner.
    const reply = formatted && opts.lookup && opts.memberDirect && !formatted.startsWith(LOOKUP_LABEL) ? `${LOOKUP_LABEL} ${formatted}` : formatted;
    if (!output.should_reply || !reply) {
      ack.cancel();
      this.finishTask(taskId, 'ignored', { internalNotes: output.internal_notes, skillUsed: output.skill_used });
      if (doc) this.deps.db.updateDocumentStatus(doc.id, 'ignored');
      await this.dataChanged();
      return;
    }

    const ownerAlreadyReplied =
      message.role === 'member' && this.deps.db.hasOwnerRepliedSince(message.groupJid, message.timestampMs);
    const memberDraft = message.role === 'member' && !opts.ownerInstruction && !opts.memberDirect;
    const reasons = [
      ...(opts.ownerPreview ? [OWNER_PREVIEW_REASON] : []),
      ...(memberDraft ? [`${message.senderName} mentioned you`] : []),
      ...(opts.forceApproval && !opts.ownerPreview && !memberDraft ? ['Scheduled to ask you first'] : []),
      ...(output.requires_approval ? [output.approval_reason || 'The agent wants you to check this first'] : []),
      ...(ownerAlreadyReplied ? ['You already replied in the group'] : []),
    ];
    // A reply to a member is a draft for the Owner, except in auto-reply groups and `#bond` look-ups
    // (where the agent may still ask first with requires_approval). The Owner's own `!bond …` goes out directly.
    const needsOk = memberDraft || (!opts.sendDirect && reasons.length > 0);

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
      // Recorded the moment it's out, so a retry or a restart never sends it twice.
      this.deps.db.updateTask(taskId, { finalReplySent: true, groupReply: reply });
      await this.sendFilesToGroup(message.groupJid, this.agentFiles(output));
      if (doc) this.deps.db.updateDocumentStatus(doc.id, 'auto_approved');
      this.finishTask(taskId, 'completed', { groupReply: reply, finalReplySent: true, internalNotes: output.internal_notes, skillUsed: output.skill_used });
      await this.dataChanged();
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
    const draftFiles = this.agentFiles(output);
    if (draftFiles.length) this.deps.db.setSetting(`approval_files:${approval.id}`, JSON.stringify(draftFiles));
    if (doc) this.deps.db.updateDocumentStatus(doc.id, 'pending_approval');
    if (ownerAlreadyReplied) this.deps.db.markPendingApprovalsOwnerReplied(message.groupJid);
    if (!ownerAlreadyReplied && !opts.forceApproval) await ack.triggerNow();
    else ack.cancel();
    this.deps.db.updateTask(taskId, { status: 'awaiting_approval', groupReply: reply, skillUsed: output.skill_used, internalNotes: output.internal_notes });
    await this.dataChanged();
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

  // ------------------------------------------------------------------ out of Claude (plan usage limit)

  private limitUntilMs = 0;
  private limitTimer: NodeJS.Timeout | null = null;
  /** Newest waiting message per group — answered once the limit resets (it sees the earlier ones as history). */
  private readonly heldByGroup = new Map<string, { taskId: number; message: GroupMessageRecord; opts: TaskOptions }>();
  private readonly heldNoticeSent = new Set<string>();

  /**
   * The CLI's plan limit is used up. Instead of going silent: tell the group once that a reply is
   * coming, tell the Owner when it resets, and answer automatically right after the reset.
   */
  private async holdUntilLimitResets(
    taskId: number,
    message: GroupMessageRecord,
    group: SyncedGroupRecord | null,
    opts: TaskOptions,
    ack: AckHandle,
    err: unknown
  ): Promise<void> {
    const until = limitResetAt(err);
    const newWindow = until !== this.limitUntilMs;
    if (newWindow) this.heldNoticeSent.clear();
    this.limitUntilMs = until;

    const previous = this.heldByGroup.get(message.groupJid);
    if (previous && previous.taskId !== taskId) {
      this.finishTask(previous.taskId, 'ignored', { internalNotes: 'Answered together with a later message after the usage limit reset.' });
    }
    this.heldByGroup.set(message.groupJid, { taskId, message, opts });
    this.saveHeld();
    const at = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    this.deps.db.updateTask(taskId, { status: 'queued', internalNotes: `Waiting for the usage limit to reset (${at}).` });

    // Members hear once that a reply is coming; the Owner's own instructions don't need it.
    if (message.role === 'member' && !this.heldNoticeSent.has(message.groupJid)) {
      this.heldNoticeSent.add(message.groupJid);
      await ack.triggerNow();
    } else {
      ack.cancel();
    }

    if (newWindow) {
      const groups = [...this.heldByGroup.values()].map((h) => this.deps.db.getSyncedGroup(h.message.groupJid)?.subject ?? 'a group');
      this.log('warn', 'agent', `Claude's usage limit is reached until ${at}. Messages will be answered then.`);
      this.emit('agent_limited', { untilMs: until, groups });
    }

    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = setTimeout(() => void this.answerHeldMessages(), Math.max(0, until - Date.now()) + 60_000);
    this.limitTimer.unref?.();
  }

  /** Held messages are saved, so a restart during the limit doesn't lose them. */
  private saveHeld(): void {
    const items = [...this.heldByGroup.values()].map((h) => ({
      taskId: h.taskId,
      messageId: h.message.id,
      directlyAddressed: !!h.opts.directlyAddressed,
    }));
    this.deps.db.setSetting('held_until_limit', JSON.stringify({ untilMs: this.limitUntilMs, items }));
  }

  /** After a restart: answer messages that were waiting for the usage limit to reset. */
  public restoreHeldMessages(): void {
    let saved: { untilMs: number; items: Array<{ taskId: number; messageId: number; directlyAddressed: boolean }> } | null = null;
    try {
      saved = JSON.parse(this.deps.db.getSetting('held_until_limit') ?? 'null');
    } catch {
      saved = null;
    }
    if (!saved?.items?.length) return;
    for (const it of saved.items) {
      const message = this.deps.db.getMessageById(it.messageId);
      if (!message) continue;
      this.heldByGroup.set(message.groupJid, { taskId: it.taskId, message, opts: { directlyAddressed: it.directlyAddressed } });
    }
    this.limitUntilMs = saved.untilMs;
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = setTimeout(() => void this.answerHeldMessages(), Math.max(0, saved.untilMs - Date.now()) + 60_000);
    this.limitTimer.unref?.();
  }

  private async answerHeldMessages(): Promise<void> {
    this.limitTimer = null;
    const held = [...this.heldByGroup.values()];
    this.heldByGroup.clear();
    this.deps.db.setSetting('held_until_limit', 'null');
    if (held.length === 0) return;
    this.log('info', 'agent', `Usage limit reset — answering ${held.length} waiting conversation${held.length > 1 ? 's' : ''}.`);
    await Promise.all(
      held.map((h) => {
        const task = this.deps.db.getTaskById(h.taskId);
        return task?.job
          ? this.enqueueTask(task)
          : this.queue.enqueue(h.message.groupJid, `held-${h.taskId}`, () => this.processTask(h.taskId, h.message, h.opts));
      })
    );
  }

  // ------------------------------------------------------------------ the daily journal

  private journalTimer: NodeJS.Timeout | null = null;

  /** Every night at 23:50 the agent writes the day into memory/journal/ and updates its memory. */
  public startJournal(hour = 23, minute = 50): void {
    const next = new Date();
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    if (this.journalTimer) clearTimeout(this.journalTimer);
    this.journalTimer = setTimeout(() => {
      void this.writeJournal().finally(() => this.startJournal(hour, minute));
    }, next.getTime() - Date.now());
    this.journalTimer.unref?.();
  }

  public stopJournal(): void {
    if (this.journalTimer) clearTimeout(this.journalTimer);
    this.journalTimer = null;
  }

  public async writeJournal(day = new Date()): Promise<boolean> {
    const pad = (n: number) => String(n).padStart(2, '0');
    const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
    if (this.deps.db.getSetting('journal_last') === date) return false;
    const start = new Date(day);
    start.setHours(0, 0, 0, 0);
    const busy =
      this.deps.db.listOwnerChat(400).some((c) => c.createdMs >= start.getTime()) ||
      this.deps.db.listSyncedGroups(true).some((g) => this.deps.db.getRecentMessages(g.jid, 1).some((m) => m.timestampMs >= start.getTime()));
    if (!busy) return false;
    try {
      await this.runBrain({
        ...this.emptyContext(),
        trust: 'owner',
        model: 'haiku',
        ownerChat: {
          question: [
            `End of day ${date}. Write your journal — this is for you, nobody reads it as a chat.`,
            `1. Run \`tools/history day ${date}\` and \`tools/history did --days 1\`.`,
            `2. Write memory/journal/${date}.md: who asked what, what you did, what is still open (with names and amounts), anything to follow up tomorrow. Short bullet points.`,
            '3. Add lasting facts you learned today (customers, prices, people, preferences, decisions) to the right memory/*.md file, without duplicates.',
            '4. Look at the messages the Owner wrote in the groups today (role owner in the history). Keep a short "## Owner writing style" section in memory/preferences.md up to date:',
            '   how they greet, typical length, language mix (English/Hindi/Hinglish…), emoji use, formality, common phrases, how they handle payment or delivery questions. Update it in place, no duplicates; skip if they wrote nothing new.',
            'Then reply with one line saying what you wrote.',
          ].join('\n'),
          activeGroups: this.deps.db.listSyncedGroups(true).map((g) => g.subject),
          recentChat: [],
        },
      });
      this.deps.db.setSetting('journal_last', date);
      this.log('info', 'memory', `Wrote the journal for ${date}.`);
      return true;
    } catch (err) {
      this.log('warn', 'memory', `Could not write today's journal: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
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
    // In the private chat only the newest question matters: older ones the Owner never answered
    // are replaced (not resumed — a late answer to an old question just confuses the chat).
    if (origin === 'owner_chat') {
      for (const old of this.deps.db.listPermissionRequests('pending', 50)) {
        if (old.id === req.id || old.origin !== 'owner_chat') continue;
        this.deps.db.resolvePermissionRequest(old.id, 'denied');
        this.deps.db.setSetting(`perm_superseded:${old.id}`, String(req.id));
        this.emit('permission_updated', old);
      }
    }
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
    // Money, sending, sharing and deleting can't be "always" — those stay one-time.
    const always = decision === 'allow_always' ? allowTools(this.deps.config.agentWorkspaceDir, toolNames) : [];
    const forTask = decision === 'allow_task' && req.origin === 'owner_chat';
    this.log(
      'info',
      'permission',
      `${allowed ? 'Allowed' : 'Declined'} ${toolNames.map(describeTool).join(', ')}${always.length ? ' (always)' : forTask ? ' (and the rest of this task)' : allowed ? ' (this once)' : ''}.`
    );
    this.emit('permission_updated', req);

    // Declined, and the Owner has moved on in the chat since? Then there is nothing to resume.
    if (!allowed && req.origin === 'owner_chat') {
      const askedMs = new Date(`${req.createdAt.replace(' ', 'T')}Z`).getTime();
      if (this.deps.db.listOwnerChat(30).some((c) => c.role === 'owner' && c.createdMs > askedMs)) return;
    }

    const labels = toolNames.map(describeTool).join(', ');
    const resume: AgentRunContext['resume'] = {
      provider: req.provider as AgentProvider,
      sessionId: req.sessionId,
      allowTools: allowed ? [...new Set([...toolNames, ...(forTask ? taskAllowedTools(readPolicy(this.deps.config.agentWorkspaceDir)) : [])])] : [],
      note: allowed
        ? forTask
          ? `The Owner approved ${labels} and everything else this task needs (e.g. emailing the customer). Finish the whole task now, then return the final JSON.`
          : `The Owner approved: ${labels}. Use it now to finish the task, then return the final JSON.`
        : `The Owner declined: ${labels}. Do not use it. Finish as well as you can without it (say the Owner will follow up if needed), then return the final JSON.`,
    };

    const laneMessage = req.origin !== 'owner_chat' && req.messageId ? this.deps.db.getMessageById(req.messageId) : null;
    await this.queue.enqueue(laneMessage?.groupJid ?? 'owner', `permission-${id}`, async () => {
      if (req.origin === 'owner_chat') {
        try {
          const output = await this.runBrain({ ...this.emptyContext(), trust: 'owner', resume }, 'owner');
          this.postOwnerChatAnswer(output, { afterPermissionId: id });
        } catch (err) {
          this.addOwnerChatMessage(`I couldn't finish that: ${err instanceof Error ? err.message : String(err)}`, {
            ok: false,
            afterPermissionId: id,
          });
        }
        return;
      }
      const message = req.messageId ? this.deps.db.getMessageById(req.messageId) : null;
      if (!message || !req.taskId) return;
      const group = this.deps.db.getSyncedGroup(message.groupJid);
      try {
        const output = await this.runBrain({ ...this.buildGroupContext(message, group, {}), resume });
        await this.handleGroupResult(req.taskId, message, group, output, { group }, NO_ACK);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.finishTask(req.taskId, 'failed', { errorMessage: errMsg });
        this.log('error', 'agent', `The agent could not finish after your answer: ${errMsg}`);
      }
    }, { priority: true });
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

  private postOwnerChatAnswer(output: AgentResult, meta: Record<string, unknown> = {}): void {
    if ((output.meta?.permissionRequests.length ?? 0) > 0 && output.meta?.sessionId) {
      const req = this.createPermissionRequest(output, 'owner_chat', {});
      this.addOwnerChatMessage(this.permissionAskText(req), { ...meta, permissionRequestId: req.id });
      return;
    }
    const files = this.agentFiles(output);
    this.addOwnerChatMessage((output.group_reply || output.internal_notes || 'Done.').trim(), { ...meta, ok: true, ...(files.length ? { files } : {}) });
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
      await this.dataChanged();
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
      await this.sendFilesToGroup(existing.groupJid, this.approvalFiles(approvalId));
    }
    const status = action === 'approve_send' ? 'approved_sent' : 'approved_silent';
    const updated = this.deps.db.resolveApproval(approvalId, status, finalReply, options?.ownerNote);
    this.finishTask(existing.taskId, 'completed', { finalReplySent: sent, groupReply: finalReply });
    this.log('info', 'approval', sent ? 'You approved a reply — sent to the group.' : 'You approved without sending.');
    await this.dataChanged();
    this.emit('approval_updated', updated);
    return updated!;
  }

  public approvalFiles(approvalId: number): string[] {
    try {
      return JSON.parse(this.deps.db.getSetting(`approval_files:${approvalId}`) ?? '[]') as string[];
    } catch {
      return [];
    }
  }

  // ------------------------------------------------------------------ the Owner's web chat

  /**
   * `@group <instruction>` → the agent drafts a message for that group (you review it);
   * `@group exact: <text>` → sent as typed; anything else → a private question to the agent.
   */
  public async handleOwnerCommand(rawText: string, opts: { attachments?: OwnerAttachment[] } = {}): Promise<OwnerCommandResult> {
    const text = rawText.trim();
    const attachments = opts.attachments ?? [];
    if (!text && attachments.length === 0) return { ok: false, replyText: 'Type a message first.' };
    if (text.startsWith('@') && attachments.length === 0) return this.executeAtCommand(text);
    return this.askAgent(text || 'Have a look at the attached file(s).', attachments);
  }

  /** Saves a file the Owner sent (web upload or WhatsApp self-chat) and makes its readable text version. */
  public async saveOwnerFile(buffer: Buffer, fileName: string, mime: string): Promise<OwnerAttachment & { size: number }> {
    const saved = saveAttachmentBuffer({
      buffer,
      dataDir: this.deps.config.dataDir,
      waMessageId: `owner-${Date.now()}`,
      mimeType: mime,
      originalName: fileName,
      maxAttachmentMb: this.deps.config.maxAttachmentMb,
    });
    const tv =
      saved.mediaType === 'image'
        ? { textPath: null, note: null }
        : await makeTextVersion(saved.filePath, saved.mimeType, this.deps.getTranscriberOptions());
    return { name: fileName, path: saved.filePath, mime: saved.mimeType, textPath: tv.textPath, note: tv.note, size: saved.sizeBytes };
  }

  public workspacePath(rel: string): string {
    return path.join(this.deps.config.agentWorkspaceDir, rel);
  }

  /** Files the agent listed in its answer that really exist inside its folder. */
  public agentFiles(output: AgentResult): string[] {
    const ws = path.resolve(this.deps.config.agentWorkspaceDir);
    return (output.files ?? [])
      .map((f) => path.resolve(ws, f))
      .filter((f) => f.startsWith(ws + path.sep) && !f.includes(`${path.sep}.claude${path.sep}`) && fs.existsSync(f) && fs.statSync(f).isFile())
      .map((f) => path.relative(ws, f));
  }

  private async sendFilesToGroup(groupJid: string, files: string[]): Promise<void> {
    if (!files.length || !this.deps.transport.sendDocument) return;
    for (const f of files) {
      try {
        await this.deps.transport.sendDocument(groupJid, path.join(this.deps.config.agentWorkspaceDir, f));
      } catch (err) {
        this.log('warn', 'whatsapp', `Could not send ${path.basename(f)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** A private question from the Owner, answered by the CLI with all its skills and connectors. */
  public async askAgent(question: string, attachments: OwnerAttachment[] = []): Promise<OwnerCommandResult> {
    const activeGroups = this.deps.db.listSyncedGroups(true);
    // The conversation so far — minus "I need your OK…" prompts and errors, so the details the
    // Owner gave (customer, amounts…) are never pushed out of view.
    const recentChat = this.deps.db
      .listOwnerChat(40)
      .filter((c) => c.text !== question)
      .filter((c) => {
        const m = (c.meta ?? {}) as { action?: string; ok?: boolean };
        return m.action !== 'permission_needed' && m.ok !== false;
      })
      .slice(-16)
      .map((c) => ({ role: c.role, text: c.text }));
    try {
      const output = await this.runBrain(
        {
          ...this.emptyContext(),
          trust: 'owner',
          model: attachments.length === 0 && isSmallTalk(question) ? 'haiku' : undefined,
          attachments,
          historySearchHits: searchAllActiveGroupsForOwner(this.deps.db, question, 10),
          ownerChat: {
            question,
            activeGroups: activeGroups.map((g) => `${g.subject} (@${g.handle})`),
            recentChat,
            earlierChat: searchOwnerChat(this.deps.db, question, { skipLatest: 20 }),
          },
        },
        'owner'
      );
      if ((output.meta?.permissionRequests.length ?? 0) > 0 && output.meta?.sessionId) {
        const req = this.createPermissionRequest(output, 'owner_chat', {});
        return { ok: true, action: 'permission_needed', permissionRequestId: req.id, replyText: this.permissionAskText(req) };
      }
      const files = this.agentFiles(output);
      const answer = (output.group_reply || output.internal_notes || 'Done.').trim();
      if (output.group_messages?.length) return this.postGroupMessages(output.group_messages, question, answer, files);
      return { ok: true, action: 'answer', replyText: answer, files };
    } catch (err) {
      if (isRateLimitError(err)) {
        const at = new Date(limitResetAt(err)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        return { ok: false, action: 'error', replyText: `Claude's usage limit is used up until ${at}. Ask me again after that.` };
      }
      return { ok: false, action: 'error', replyText: `I couldn't answer that: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * The Owner asked, in plain words, for something to be posted in a group ("tell team finance the
   * rent is paid"). Each message becomes a draft held for their one-tap OK, like `@group …` —
   * unless the Owner explicitly said to send it directly (their own words must say so, not just the agent).
   */
  private async postGroupMessages(
    items: Array<{ group: string; message: string; send_now?: boolean }>,
    question: string,
    answer: string,
    files: string[]
  ): Promise<OwnerCommandResult> {
    const active = this.deps.db.listSyncedGroups(true);
    const ownerSaidDirect = ownerAskedToSendDirectly(question);
    const drafts: Array<{ approvalId: number; group: SyncedGroupRecord }> = [];
    const sentTo: SyncedGroupRecord[] = [];
    const problems: string[] = [];
    for (const item of items) {
      const text = item.message.trim();
      if (!text) continue;
      const group = this.findGroupForOwner(item.group, active);
      if (!group) {
        problems.push(`I couldn't find an active group called "${item.group}".`);
        continue;
      }
      if (group === 'ambiguous') {
        problems.push(`More than one group matches "${item.group}" — tell me the exact name.`);
        continue;
      }
      const reply = this.formatGroupReply(text, group) ?? text;

      if (item.send_now && ownerSaidDirect) {
        if (this.runtimeState.isMasterPaused()) {
          problems.push(`I'm paused, so I didn't post in ${group.subject}.`);
          continue;
        }
        try {
          await this.responder.sendGroupReply({ groupJid: group.jid, text: reply, sendTypingIndicator: this.deps.config.sendTypingIndicator });
          await this.sendFilesToGroup(group.jid, files);
          this.log('info', 'owner_cmd', `You asked me to post directly — sent to ${group.subject}.`, { groupJid: group.jid });
          sentTo.push(group);
        } catch (err) {
          problems.push(`I couldn't post in ${group.subject}: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      const message = this.deps.db.insertMessage({
        waMessageId: `owner-cmd-${Date.now()}-${drafts.length}`,
        groupJid: group.jid,
        senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
        senderName: 'Owner',
        role: 'owner',
        mediaType: 'text',
        body: text,
        timestampMs: Date.now(),
      });
      const task = this.createJobTask(message, { kind: 'owner_cmd', messageIds: [message.id], ownerInstruction: text, forceApproval: true, ownerPreview: true });
      const approval = this.deps.db.createApproval({
        taskId: task.id,
        messageId: message.id,
        documentId: null,
        groupJid: group.jid,
        waMessageId: message.waMessageId,
        senderName: 'Owner',
        // The first draft shows with the answer; others wait in Needs me like any draft.
        reasons: drafts.length === 0 ? [OWNER_PREVIEW_REASON] : ['You asked me to post this'],
        draftReply: reply,
        plannedActions: [],
        extractedDoc: null,
      });
      if (files.length) this.deps.db.setSetting(`approval_files:${approval.id}`, JSON.stringify(files));
      this.deps.db.updateTask(task.id, { status: 'awaiting_approval', groupReply: reply });
      this.log('info', 'owner_cmd', `Drafted a message for ${group.subject} — waiting for your OK.`, { groupJid: group.jid });
      drafts.push({ approvalId: approval.id, group });
    }
    const sentLine = sentTo.length ? `Sent to ${sentTo.map((g) => g.subject).join(', ')}.` : null;
    if (drafts.length === 0) {
      return sentTo.length
        ? { ok: true, action: 'group_exact_sent', targetJid: sentTo[0].jid, replyText: [sentLine, ...problems].filter(Boolean).join('\n') }
        : { ok: false, action: 'not_found', replyText: [answer, ...problems].filter(Boolean).join('\n') };
    }
    this.emit('preview_created', this.deps.db.getApprovalById(drafts[0].approvalId));
    for (const d of drafts.slice(1)) this.emit('approval_created', this.deps.db.getApprovalById(d.approvalId));
    void this.dataChanged();
    const first = drafts[0];
    return {
      ok: true,
      action: 'group_preview',
      targetJid: first.group.jid,
      approvalId: first.approvalId,
      replyText: [sentLine, `Here's what I'll post in ${first.group.subject}:`, ...problems].filter(Boolean).join('\n'),
    };
  }

  /** A group the agent named (handle or name) → the active group, or 'ambiguous' / null. */
  private findGroupForOwner(name: string, active: SyncedGroupRecord[]): SyncedGroupRecord | 'ambiguous' | null {
    const q = name.trim().replace(/^@/, '').toLowerCase();
    if (!q) return null;
    const exact = active.filter((g) => g.handle.toLowerCase() === q || g.subject.trim().toLowerCase() === q);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return 'ambiguous';
    const resolved = resolveOwnerAtCommand(`@${q}`, active);
    if (resolved?.kind === 'group') return resolved.group;
    return resolved?.kind === 'ambiguous' ? 'ambiguous' : null;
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
    const ownerInstruction = isRespondToRecent
      ? `Read the latest conversation in "${group.subject}" and write the reply the group needs. Owner note: ${instruction}`
      : `Write a message for "${group.subject}" in a natural, human tone that says: ${instruction}`;
    const task = this.createJobTask(message, { kind: 'owner_cmd', messageIds: [message.id], ownerInstruction, forceApproval: true, ownerPreview: true });
    await this.enqueueTask(task);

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
    const task = this.createJobTask(message, {
      kind: 'sched',
      messageIds: [message.id],
      ownerInstruction: job.prompt,
      sendDirect: job.deliveryMode === 'direct_send',
      forceApproval: job.deliveryMode === 'approval_first',
    });
    await this.enqueueTask(task);
    return `Ran "${job.name}" for ${group.subject}.`;
  }
}

/** Several messages answered in one run: the newest one, carrying all their text. */
function bundleMessages(messages: GroupMessageRecord[]): GroupMessageRecord {
  const last = messages[messages.length - 1];
  if (messages.length === 1) return last;
  const join = (pick: (m: GroupMessageRecord) => string | null) => messages.map(pick).filter(Boolean).join('\n');
  return { ...last, body: join((m) => m.body) || last.body, transcript: join((m) => m.transcript) || last.transcript };
}

/** Tasks saved before jobs were recorded: a member's message can still be answered. */
function legacyJob(db: BondDatabase, task: TaskRecord): TaskJob | null {
  const message = db.getMessageById(task.messageId);
  return message?.role === 'member' ? { kind: 'member', messageIds: [message.id] } : null;
}

/** A failed run is tried again (up to 3 runs; a timeout only once more) unless trying again can't help. */
/** Every `#bond` answer starts with this, so the group knows it's the assistant, not the Owner. */
export const LOOKUP_LABEL = '🤖 Bond:';

/**
 * The Owner's own words explicitly say to skip the draft ("send it directly", "post without asking",
 * "no need to confirm", "don't show me"). Anything less gets a draft first.
 */
export function ownerAskedToSendDirectly(text: string): boolean {
  const t = (text ?? '').toLowerCase();
  return (
    /\b(send|post|share|drop|put|message|forward)\b(\s+(it|this|that|them|the message|these|in|to|there|the group|\S+\s+group))?\s+(directly|straight away|right away|immediately)\b/.test(t) ||
    /\bdirectly\s+(send|post|share)\b/.test(t) ||
    /\bwithout\s+(asking|approval|approving|confirm(ing|ation)?|checking|showing|a draft|draft|review(ing)?)\b/.test(t) ||
    /\bno\s+need\s+to\s+(ask|confirm|check|show|approve|review)\b/.test(t) ||
    /\b(don'?t|do not|dont)\s+(ask|confirm|check with|show)\s+me\b/.test(t) ||
    /\bskip\s+(the\s+)?(draft|approval|preview|confirmation)\b/.test(t)
  );
}

/** `#bond …` or `# bond …` anywhere in a message (not `#bonding`). */
export function isMemberLookup(text: string): boolean {
  return /(^|[\s(])#\s?bond(?![\w-])/i.test(text ?? '');
}

/**
 * The Owner's command in a group: a message that STARTS with `!` (`! tell eshwar hi`, `!bond …`,
 * `#bond …`) → the instruction without the tag. A bare `!` / `!bond` is a hello.
 */
export function ownerSummon(text: string, prefix = '!bond'): string | null {
  const t = (text ?? '').trim();
  const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tag = new RegExp(`^(?:${esc}|#\\s?bond)(?![\\w-])|^!`, 'i').exec(t);
  if (!tag) return null;
  const rest = t.slice(tag[0].length).replace(/^[\s:,]+/, '').replace(/\s+/g, ' ').trim();
  return rest || 'hi';
}

export function shouldRetry(errMsg: string, attempts: number): boolean {
  if (/not logged in|\/login|invalid api key|authentication_error|oauth token|credit balance|ENOENT|is paused|no longer saved/i.test(errMsg)) return false;
  if (/timed out/i.test(errMsg)) return attempts < 2;
  return attempts < MAX_ATTEMPTS;
}

/** The Owner reads this in Needs me: known failures in plain words. */
function plainError(errMsg: string): string {
  if (/ENOENT/.test(errMsg)) return "Claude isn't installed on this computer (or Bond can't find it).";
  if (/not logged in|\/login|oauth token|authentication_error/i.test(errMsg)) return 'Claude is signed out on this computer.';
  if (/timed out/i.test(errMsg)) return `${errMsg} — the job took too long.`;
  if (/connection closed|not connected|timed out sending/i.test(errMsg)) return `WhatsApp dropped while sending (${errMsg}).`;
  return errMsg;
}

function agoText(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 90) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 36 ? `${h} hours ago` : `${Math.round(h / 24)} days ago`;
}
