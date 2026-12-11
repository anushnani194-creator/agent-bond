import { EventEmitter } from 'node:events';
import { isWithinWorkingHours, RuntimeControlPlane } from '../control/runtimeState.js';
import { resolveOwnerAtCommand } from '../control/targetResolver.js';
import {
  evaluateThreeTierPolicy,
  matchRestrictedTopicPreClaude,
} from '../control/threeTierPolicy.js';
import { saveAttachmentBuffer } from '../media/downloader.js';
import { transcribeVoiceNote, type TranscriberOptions } from '../media/transcriber.js';
import type { BondDatabase } from '../storage/db.js';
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
import {
  formatGroupsSummary,
  formatJobsSummary,
  formatOvernightSummary,
  formatPendingSummary,
  formatSelfChatApprovalPing,
  formatSelfChatHelp,
  parseSelfChatCommand,
  SELF_CHAT_BOT_PREFIX,
} from '../whatsapp/selfChatBridge.js';
import {
  buildCompactMemoryDigest,
  discoverWorkspaceAssets,
  type AgentBrain,
} from './claudeRunner.js';
import { SequentialQueue } from './queue.js';
import { isOwnerLearningSignal, triageGroupMessage } from './triage.js';

export interface OrchestratorDeps {
  config: AppConfig;
  db: BondDatabase;
  transport: WhatsAppTransport;
  brain: AgentBrain;
  getTranscriberOptions: () => TranscriberOptions;
  getClaudeBin: () => string;
  onDataChanged?: () => Promise<void> | void;
  // v2 optional extensions (auto-instantiated with sensible defaults if omitted)
  runtimeState?: RuntimeControlPlane;
  onRunScheduledJob?: (jobId: number) => Promise<string>;
}

export interface OwnerCommandResult {
  ok: boolean;
  replyText: string;
  action?: string;
  targetJid?: string;
  ambiguousChoices?: Array<{ index: number; label: string; kind: 'group' | 'contact' }>;
}

interface BurstBufferEntry {
  timer: NodeJS.Timeout;
  messages: GroupMessageRecord[];
  group: SyncedGroupRecord | null;
}

export class AgentOrchestrator extends EventEmitter {
  public readonly queue = new SequentialQueue();
  public readonly responder: HumanResponder;
  public readonly runtimeState: RuntimeControlPlane;
  private readonly burstBuffers = new Map<string, BurstBufferEntry>();

  constructor(private readonly deps: OrchestratorDeps) {
    super();
    this.responder = new HumanResponder(deps.transport, deps.db);
    this.runtimeState = deps.runtimeState ?? new RuntimeControlPlane(deps.db);
  }

  public log(
    level: ActivityLogRecord['level'],
    category: string,
    message: string,
    meta?: unknown
  ): ActivityLogRecord {
    const rec = this.deps.db.addLog(level, category, message, meta);
    this.emit('log', rec);
    return rec;
  }

  /**
   * Syncs WhatsApp groups & contacts into SQLite (auto on QR connect + on Live Sync Button click)
   * without overwriting existing group settings.
   */
  public async syncDirectoryFromTransport(): Promise<DirectorySyncResult> {
    if (!this.deps.transport.syncGroupsAndContacts) {
      const fallbackGroups = await this.deps.transport.listGroups();
      for (const g of fallbackGroups) {
        this.deps.db.upsertSyncedGroup({
          jid: g.jid,
          subject: g.subject,
          participantCount: g.participantCount,
        });
      }
      this.refreshTransportActiveGroups();
      return {
        groups: fallbackGroups.map((g) => ({
          jid: g.jid,
          subject: g.subject,
          participantCount: g.participantCount,
          participants: [],
        })),
        contacts: [],
        syncedAt: new Date().toISOString(),
      };
    }

    const result = await this.deps.transport.syncGroupsAndContacts();
    this.persistDirectorySyncResult(result);
    return result;
  }

  public persistDirectorySyncResult(result: DirectorySyncResult): void {
    for (const g of result.groups) {
      this.deps.db.upsertSyncedGroup({
        jid: g.jid,
        subject: g.subject,
        participantCount: g.participantCount,
      });
      for (const p of g.participants) {
        if (!p.jid) continue;
        this.deps.db.upsertSyncedContact({
          jid: p.jid,
          phone: p.phone ?? undefined,
          displayName: p.displayName || p.phone || p.jid.split('@')[0],
          groupJid: g.jid,
        });
      }
    }

    for (const c of result.contacts) {
      if (!c.jid) continue;
      this.deps.db.upsertSyncedContact({
        jid: c.jid,
        phone: c.phone ?? undefined,
        displayName: c.displayName,
        groupJid: c.groupJid ?? undefined,
      });
    }

    this.refreshTransportActiveGroups();
    this.log(
      'info',
      'sync',
      `Synced ${result.groups.length} WhatsApp group(s) and ${result.contacts.length} contact(s).`
    );
    this.emit('directory_synced', result);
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

  public async handleRoutedMessage(
    route: MessageRoute,
    msg: IncomingNormalizedMessage
  ): Promise<void> {
    if (route.kind === 'ignored') return;

    if (route.kind === 'self_chat_command') {
      await this.handleSelfChatIncoming(msg.body);
      return;
    }

    // Strict Blackout Pause check: ignore incoming messages completely if Owner enabled Strict Blackout
    const control = this.runtimeState.getSnapshot();
    if (control.masterPaused && control.strictBlackoutPause) {
      this.log('debug', 'control', 'Strict Blackout Pause active — dropped incoming group message.', {
        groupJid: msg.remoteJid,
        waMessageId: msg.waMessageId,
      });
      return;
    }

    if (route.kind === 'owner_group_message') {
      await this.handleOwnerGroupMessage(msg);
      return;
    }

    await this.handleMemberGroupMessage(msg);
  }

  /**
   * Owner manual messages in any active WhatsApp group:
   * - Always stored in that group's isolated memory (`role: 'owner'`)
   * - Flags pending approvals to prevent double-reply
   * - Captures standing rules/corrections into feedback_log
   * - Only summons Agent Bond if explicitly prefixed with ownerTriggerPrefix (default `!bond `)
   */
  private async handleOwnerGroupMessage(msg: IncomingNormalizedMessage): Promise<void> {
    const saved = await this.persistMessageWithMedia(msg, 'owner');
    const flagged = this.deps.db.markPendingApprovalsOwnerReplied(msg.remoteJid);

    if (flagged > 0) {
      this.log(
        'info',
        'owner',
        `Owner replied manually in group; flagged ${flagged} pending approval(s) to prevent double-reply.`,
        { messageId: saved.id }
      );
      this.emit('approval_updated');
    }

    const effectiveText = (saved.transcript || saved.body).trim();
    this.emit('message_recorded', saved);

    const prefix = this.runtimeState.getOwnerTriggerPrefix();
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const summonMatch = new RegExp(`^${escapedPrefix}\\s+([\\s\\S]+)$`, 'i').exec(effectiveText);
    if (summonMatch) {
      const instruction = summonMatch[1].trim();
      const group = this.deps.db.getSyncedGroup(saved.groupJid);
      if (this.runtimeState.isMasterPaused()) {
        this.log('warn', 'control', `Ignored ${prefix} summon because Master Pause is ON.`, {
          groupJid: saved.groupJid,
        });
        return;
      }
      const task = this.deps.db.createTask({
        messageId: saved.id,
        waMessageId: saved.waMessageId,
        groupJid: saved.groupJid,
        status: 'queued',
      });
      this.log('info', 'owner', `Owner summoned Agent Bond via ${prefix} in ${group?.subject ?? saved.groupJid}.`);
      await this.queue.enqueue(`task-${task.id}`, async () => {
        await this.processTask(task.id, saved, {
          group,
          ownerInstruction: instruction,
          forceAutoIfNotRestricted: true,
        });
      });
      return;
    }

    if (isOwnerLearningSignal(effectiveText)) {
      this.deps.db.addFeedback({
        source: 'owner_group_message',
        messageId: saved.id,
        afterText: effectiveText,
        note: 'Captured authoritative Owner instruction/decision from group chat.',
      });
      this.log('info', 'learning', 'Captured Owner standing rule from group message.', {
        messageId: saved.id,
      });
    } else {
      this.log('debug', 'memory', 'Recorded Owner group message into memory (no reply triggered).', {
        messageId: saved.id,
      });
    }
  }

  private async handleMemberGroupMessage(msg: IncomingNormalizedMessage): Promise<void> {
    // 1. ALWAYS Silent-Sync & pre-transcribe voice notes into that group's isolated memory!
    const saved = await this.persistMessageWithMedia(msg, 'member');
    this.emit('message_recorded', saved);

    const group = this.deps.db.getSyncedGroup(saved.groupJid);
    const control = this.runtimeState.getSnapshot();

    // 2. If Master Pause OR per-group Pause is ON -> Silent Sync only (0 Claude calls, 0 replies)
    if (control.masterPaused || group?.isPaused) {
      this.log('debug', 'control', 'Silent-synced message while paused (0 Claude calls, 0 replies).', {
        groupJid: saved.groupJid,
        messageId: saved.id,
      });
      return;
    }

    // 3. Mention-Only default trigger check (if group exists in synced_groups and is mention_only)
    const effectiveTriggerMode = group ? group.triggerMode : 'all_work';
    const ownJid = this.deps.transport.getOwnJid();
    const aliases = group ? [group.handle, 'bond', 'agentbond'] : ['bond', 'agentbond'];
    const detected = detectMentionOrReply({
      body: saved.body,
      mentionedJids: msg.mentionedJids,
      quotedParticipantJid: msg.quotedParticipantJid,
      ownJids: ownJid ? [ownJid] : [],
      aliases,
    });
    const isMentioned = Boolean(msg.isMentioned || detected.isMentioned);
    const isReplyToOwner = Boolean(
      (group ? group.replyToOwnerTriggers : true) && (msg.isReplyToOwner || detected.isReplyToOwner)
    );

    if (effectiveTriggerMode === 'mention_only' && !isMentioned && !isReplyToOwner) {
      this.log('debug', 'triage', 'Silent-synced unmentioned group message (Mention-Only mode).', {
        groupJid: saved.groupJid,
        messageId: saved.id,
      });
      return;
    }

    // 4. Lightweight zero-token pre-filter (bypassed when explicitly mentioned or replied to Owner)
    const triage = triageGroupMessage({
      mediaType: saved.mediaType,
      body: saved.body,
      transcript: saved.transcript,
    });

    if (!isMentioned && !isReplyToOwner && !triage.invokeClaude) {
      this.log('debug', 'triage', `Skipped casual group message (${triage.reason}).`, {
        messageId: saved.id,
        sender: saved.senderName,
      });
      return;
    }

    // 5. Working Hours / Sleep Silence check -> Queue into "While You Slept" Inbox (100% silent in WhatsApp)
    const effectiveSchedule = this.runtimeState.getEffectiveWorkingHours(group);
    if (!isWithinWorkingHours(effectiveSchedule)) {
      const preview = (saved.transcript || saved.body || `[${saved.mediaType}]`).slice(0, 280);
      const item = this.deps.db.addOvernightItem({
        messageId: saved.id,
        groupJid: saved.groupJid,
        waMessageId: saved.waMessageId,
        senderName: saved.senderName,
        preview,
      });
      this.log('info', 'sleep', `Queued overnight message #${item.id} from ${saved.senderName} (silent during sleep).`, {
        overnightId: item.id,
        groupJid: saved.groupJid,
      });
      this.emit('overnight_created', item);
      return;
    }

    // 6. Message-Burst Debounce (~6s default; 0ms when disabled or in fast unit tests)
    const debounceMs = Math.max(0, control.debounceMs);
    if (debounceMs === 0) {
      await this.enqueueMemberTask(saved, group);
      return;
    }

    const burstKey = `${saved.groupJid}::${saved.senderJid}`;
    const existing = this.burstBuffers.get(burstKey);
    if (existing) {
      clearTimeout(existing.timer);
      existing.messages.push(saved);
      existing.timer = setTimeout(() => {
        void this.flushBurst(burstKey);
      }, debounceMs);
    } else {
      const timer = setTimeout(() => {
        void this.flushBurst(burstKey);
      }, debounceMs);
      this.burstBuffers.set(burstKey, { timer, messages: [saved], group });
    }
  }

  public async flushAllBursts(): Promise<void> {
    const keys = Array.from(this.burstBuffers.keys());
    for (const key of keys) {
      await this.flushBurst(key);
    }
  }

  private async flushBurst(burstKey: string): Promise<void> {
    const entry = this.burstBuffers.get(burstKey);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.burstBuffers.delete(burstKey);

    const last = entry.messages[entry.messages.length - 1];
    const combinedBody = entry.messages
      .map((m) => m.body)
      .filter(Boolean)
      .join('\n');
    const combinedTranscript = entry.messages
      .map((m) => m.transcript)
      .filter(Boolean)
      .join('\n');

    const bundled: GroupMessageRecord = {
      ...last,
      body: combinedBody || last.body,
      transcript: combinedTranscript || last.transcript,
    };

    if (entry.messages.length > 1) {
      this.log(
        'info',
        'debounce',
        `Bundled ${entry.messages.length} rapid burst messages from ${last.senderName} into 1 Claude call.`
      );
    }

    await this.enqueueMemberTask(bundled, entry.group);
  }

  private async enqueueMemberTask(
    saved: GroupMessageRecord,
    group: SyncedGroupRecord | null
  ): Promise<void> {
    const task = this.deps.db.createTask({
      messageId: saved.id,
      waMessageId: saved.waMessageId,
      groupJid: saved.groupJid,
      status: 'queued',
    });

    this.log('info', 'queue', `Queued task #${task.id} from ${saved.senderName}.`, {
      taskId: task.id,
      groupJid: saved.groupJid,
      mediaType: saved.mediaType,
    });

    await this.queue.enqueue(`task-${task.id}`, async () => {
      await this.processTask(task.id, saved, { group });
    });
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

  private async processTask(
    taskId: number,
    message: GroupMessageRecord,
    opts?: {
      group?: SyncedGroupRecord | null;
      ownerInstruction?: string;
      forceAutoIfNotRestricted?: boolean;
      forceApprovalFirst?: boolean;
    }
  ): Promise<void> {
    if (this.runtimeState.isMasterPaused()) {
      this.deps.db.updateTask(taskId, {
        status: 'ignored',
        internalNotes: 'Cancelled before start because Master Pause is active.',
        finishedAt: new Date().toISOString(),
      });
      return;
    }

    const group = opts?.group ?? this.deps.db.getSyncedGroup(message.groupJid);
    const rules = this.deps.db.listPermissionRules(message.groupJid);
    const combinedText = [message.body, message.transcript, opts?.ownerInstruction]
      .filter(Boolean)
      .join(' ');

    // Pre-Claude Restricted Topic Gate: stay 100% SILENT in group + alert Owner privately!
    const preRestricted = matchRestrictedTopicPreClaude(combinedText, rules);
    if (preRestricted) {
      const alert = this.deps.db.addRestrictedAlert({
        messageId: message.id,
        groupJid: message.groupJid,
        senderName: message.senderName,
        matchedRule: `topic:${preRestricted.pattern}`,
        excerpt: combinedText,
      });
      this.deps.db.updateTask(taskId, {
        status: 'ignored',
        internalNotes: `Blocked by RESTRICTED rule: topic:${preRestricted.pattern}`,
        finishedAt: new Date().toISOString(),
      });
      this.log(
        'warn',
        'restricted',
        `Blocked restricted topic (${preRestricted.pattern}) in ${group?.subject ?? message.groupJid}; stayed silent in group.`,
        { alertId: alert.id }
      );
      this.emit('restricted_alert', alert);
      await this.notifyOwner(
        `${SELF_CHAT_BOT_PREFIX} RESTRICTED Alert #${alert.id} in ${group?.subject ?? message.groupJid} (from ${alert.senderName})\nRule: ${alert.matchedRule}\nMessage: "${alert.excerpt.slice(0, 140)}"\nStayed 100% silent in the group.`
      );
      return;
    }

    this.deps.db.updateTask(taskId, {
      status: 'processing',
      startedAt: new Date().toISOString(),
    });

    const delayedAck = this.responder.startDelayedAck({
      groupJid: message.groupJid,
      quotedWaMessageId: message.waMessageId,
      delayMs: this.deps.config.ackDelayMs,
      ackMessage: this.deps.config.ackMessage,
      sendTypingIndicator: this.deps.config.sendTypingIndicator,
      onAckSent: () => {
        this.deps.db.updateTask(taskId, { ackSent: true });
        this.log('info', 'responder', `Sent human "working on it" ack for task #${taskId}.`);
      },
    });

    try {
      // Smart Compact Context: strictly isolated to THIS group only
      const recentHistory = this.deps.db.getRecentMessages(message.groupJid, 20);
      const searchQuery = [message.body, message.transcript, opts?.ownerInstruction]
        .filter(Boolean)
        .join(' ');
      const historySearchHits = searchQuery
        ? searchGroupHistory(this.deps.db, message.groupJid, searchQuery, 6)
        : [];
      const assets = discoverWorkspaceAssets(this.deps.config.agentWorkspaceDir);
      const memoryDigest = buildCompactMemoryDigest(this.deps.config.agentWorkspaceDir);

      let availableSkills = assets.skills;
      if (group?.enabledSkillsJson) {
        try {
          const parsed = JSON.parse(group.enabledSkillsJson);
          if (Array.isArray(parsed) && parsed.length > 0) {
            availableSkills = assets.skills.filter((s) => parsed.includes(s));
          }
        } catch {
          // ignore malformed JSON
        }
      }

      const output = await this.deps.brain.run({
        message,
        recentHistory,
        historySearchHits,
        availableSkills,
        memoryFiles: assets.memoryFiles,
        claudeBin: this.deps.getClaudeBin(),
        groupName: group?.subject,
        groupTone: group?.toneInstructions || undefined,
        memoryDigest: memoryDigest || undefined,
        ownerInstruction: opts?.ownerInstruction,
      });

      this.log('info', 'agent', `Claude finished task #${taskId}.`, {
        skill: output.skill_used,
        confidence: output.confidence,
        shouldReply: output.should_reply,
        requiresApproval: output.requires_approval,
        internalNotes: output.internal_notes,
      });

      let duplicateDoc: DocumentRecord | null = null;
      if (message.attachmentHash) {
        duplicateDoc = this.deps.db.findDuplicateByHash(message.attachmentHash);
      }
      if (
        !duplicateDoc &&
        output.extracted_document?.vendor_name &&
        output.extracted_document?.invoice_number
      ) {
        duplicateDoc = this.deps.db.findDuplicateByVendorInvoice(
          output.extracted_document.vendor_name,
          output.extracted_document.invoice_number
        );
      }

      const ownerRepliedSince =
        message.role === 'owner'
          ? false
          : this.deps.db.hasOwnerRepliedSince(message.groupJid, message.timestampMs);

      const control = this.runtimeState.getSnapshot();
      const threeTier = evaluateThreeTierPolicy(output, {
        config: this.deps.config,
        rules,
        rawText: combinedText,
        duplicateDoc,
        ownerRepliedSince,
        fullAutoMode: control.fullAutoMode || Boolean(opts?.forceAutoIfNotRestricted),
      });

      // 1. RESTRICTED tier -> hard block (even in Full Auto!), stay 100% silent in group + alert Owner
      if (threeTier.decision === 'restricted') {
        delayedAck.cancel();
        const alert = this.deps.db.addRestrictedAlert({
          messageId: message.id,
          groupJid: message.groupJid,
          senderName: message.senderName,
          matchedRule: threeTier.matchedRestrictedRule || 'restricted_policy',
          excerpt: combinedText,
        });
        this.deps.db.updateTask(taskId, {
          status: 'ignored',
          skillUsed: output.skill_used,
          internalNotes: `Blocked by RESTRICTED policy: ${threeTier.reasons.join('; ')}`,
          finishedAt: new Date().toISOString(),
        });
        this.emit('restricted_alert', alert);
        await this.notifyOwner(
          `${SELF_CHAT_BOT_PREFIX} RESTRICTED Alert #${alert.id} in ${group?.subject ?? message.groupJid}\nReasons: ${threeTier.reasons.join('; ')}\nStayed 100% silent in group.`
        );
        return;
      }

      // 2. Silent ignore
      if (threeTier.decision === 'silent_ignore' && !opts?.ownerInstruction) {
        delayedAck.cancel();
        if (output.extracted_document) {
          this.deps.db.insertDocument({
            messageId: message.id,
            waMessageId: message.waMessageId,
            groupJid: message.groupJid,
            senderName: message.senderName,
            attachmentPath: message.attachmentPath,
            attachmentHash: message.attachmentHash,
            status: 'ignored',
            extracted: output.extracted_document,
            confidence: output.confidence,
            warnings: output.warnings,
          });
        }
        this.deps.db.updateTask(taskId, {
          status: 'ignored',
          skillUsed: output.skill_used,
          internalNotes: output.internal_notes,
          finishedAt: new Date().toISOString(),
        });
        return;
      }

      // 3. AUTO tier (unless scheduled job explicitly demands approval_first)
      if (threeTier.decision === 'auto' && !opts?.forceApprovalFirst) {
        delayedAck.cancel();

        // INSTANT MASTER PAUSE KILL SWITCH CHECK RIGHT BEFORE SENDING TO WHATSAPP!
        if (this.runtimeState.isMasterPaused()) {
          this.deps.db.updateTask(taskId, {
            status: 'ignored',
            skillUsed: output.skill_used,
            internalNotes: 'Blocked in-flight WhatsApp reply because Master Pause was activated.',
            finishedAt: new Date().toISOString(),
          });
          this.log('warn', 'control', `Master Pause blocked in-flight reply for task #${taskId}.`);
          return;
        }

        if (output.extracted_document && output.extracted_document.is_financial_document) {
          this.deps.db.insertDocument({
            messageId: message.id,
            waMessageId: message.waMessageId,
            groupJid: message.groupJid,
            senderName: message.senderName,
            attachmentPath: message.attachmentPath,
            attachmentHash: message.attachmentHash,
            status: 'auto_approved',
            extracted: output.extracted_document,
            confidence: output.confidence,
            warnings: output.warnings,
          });
        }

        let sentReply = false;
        const formattedReply = this.formatGroupReply(output.group_reply, group);
        if (output.should_reply && formattedReply) {
          await this.responder.sendGroupReply({
            groupJid: message.groupJid,
            text: formattedReply,
            quotedWaMessageId: message.role === 'member' ? message.waMessageId : undefined,
            sendTypingIndicator: this.deps.config.sendTypingIndicator,
          });
          sentReply = true;
        }

        this.deps.db.updateTask(taskId, {
          status: 'completed',
          skillUsed: output.skill_used,
          finalReplySent: sentReply,
          groupReply: formattedReply,
          internalNotes: output.internal_notes,
          finishedAt: new Date().toISOString(),
        });
        await this.deps.onDataChanged?.();
        this.emit('task_completed', { taskId, decision: 'auto_approve' });
        return;
      }

      // 4. ASK ME tier: hold for Owner review in Approval Inbox (+ Smart Hand-Off ping)
      const combinedReasons = Array.from(
        new Set([
          ...threeTier.reasons,
          ...(opts?.forceApprovalFirst ? ['Scheduled job configured for Approval First'] : []),
        ])
      );

      let docId: number | null = null;
      if (output.extracted_document && output.extracted_document.is_financial_document) {
        const doc = this.deps.db.insertDocument({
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
        docId = doc.id;
      }

      const approval = this.deps.db.createApproval({
        taskId,
        messageId: message.id,
        documentId: docId,
        groupJid: message.groupJid,
        waMessageId: message.waMessageId,
        senderName: message.senderName,
        reasons: combinedReasons,
        draftReply: this.formatGroupReply(output.group_reply, group) ?? '',
        plannedActions: output.planned_actions,
        extractedDoc: output.extracted_document,
      });

      if (ownerRepliedSince) {
        this.deps.db.markPendingApprovalsOwnerReplied(message.groupJid);
      }

      if (!ownerRepliedSince && !this.runtimeState.isMasterPaused() && !opts?.forceApprovalFirst) {
        await delayedAck.triggerNow();
      } else {
        delayedAck.cancel();
      }

      this.deps.db.updateTask(taskId, {
        status: 'awaiting_approval',
        skillUsed: output.skill_used,
        groupReply: output.group_reply,
        internalNotes: `${output.internal_notes}\nApproval reasons: ${combinedReasons.join('; ')}`.trim(),
      });

      this.log('warn', 'approval', `Task #${taskId} paused for Owner approval (#${approval.id}).`, {
        approvalId: approval.id,
        reasons: combinedReasons,
      });

      const ping = formatSelfChatApprovalPing(
        approval,
        `http://localhost:${this.deps.config.webPort}/#approvals`
      );
      await this.notifyOwner(ping);

      await this.deps.onDataChanged?.();
      this.emit('approval_created', approval);
    } catch (err) {
      delayedAck.cancel();
      const errMsg = err instanceof Error ? err.message : String(err);
      this.deps.db.updateTask(taskId, {
        status: 'failed',
        errorMessage: errMsg,
        finishedAt: new Date().toISOString(),
      });
      this.log('error', 'agent', `Task #${taskId} failed: ${errMsg}`, { taskId });
    }
  }

  private formatGroupReply(reply: string | null | undefined, group: SyncedGroupRecord | null): string | null {
    const clean = (reply ?? '').trim();
    if (!clean) return null;
    const sig = group?.replySignature?.trim();
    if (sig && !clean.endsWith(sig)) {
      return `${clean}\n${sig}`;
    }
    return clean;
  }

  /**
   * Smart Hand-Off Owner notification router:
   * - Always emits SSE event for the Web App
   * - Sends WhatsApp Self-Chat message ONLY when Self-Chat is active (Web closed/idle > 45s OR /takeover)
   */
  public async notifyOwner(text: string): Promise<boolean> {
    this.emit('owner_notification', { text, timestamp: new Date().toISOString() });
    if (!this.deps.config.selfChatApprovalsEnabled) return false;
    if (!this.runtimeState.isSelfChatNotificationActive()) {
      return false;
    }
    await this.deps.transport.sendSelfChatMessage(text).catch(() => {});
    return true;
  }

  /**
   * Runs a queued "While You Slept" overnight inbox item on Owner's command.
   */
  public async runOvernightItem(id: number): Promise<void> {
    const item = this.deps.db.getOvernightItemById(id);
    if (!item || item.status !== 'pending') {
      throw new Error(`Overnight item #${id} not found or already handled.`);
    }
    const msg = this.deps.db.getMessageById(item.messageId);
    if (!msg) {
      this.deps.db.resolveOvernightItem(id, 'dismissed');
      throw new Error(`Original message for overnight item #${id} no longer exists.`);
    }
    this.deps.db.resolveOvernightItem(id, 'ran');
    const group = this.deps.db.getSyncedGroup(msg.groupJid);
    await this.enqueueMemberTask(msg, group);
    this.emit('overnight_updated');
  }

  public async runAllOvernightItems(): Promise<number> {
    const pending = this.deps.db.listOvernightItems('pending', 50);
    let ran = 0;
    for (const item of pending) {
      try {
        await this.runOvernightItem(item.id);
        ran++;
      } catch {
        // continue with remaining items
      }
    }
    return ran;
  }

  public dismissOvernightItem(id: number): void {
    this.deps.db.resolveOvernightItem(id, 'dismissed');
    this.emit('overnight_updated');
  }

  /**
   * Executes a Scheduled Job (called by BondScheduler).
   */
  public async executeScheduledJob(job: ScheduledJobRecord): Promise<string> {
    if (this.runtimeState.isMasterPaused()) {
      throw new Error('Blocked by Master Pause');
    }

    const group = job.groupJid ? this.deps.db.getSyncedGroup(job.groupJid) : null;
    if (!group) {
      const summary = `Scheduled job "${job.name}" completed: ${job.prompt}`;
      await this.notifyOwner(`${SELF_CHAT_BOT_PREFIX} ${summary}`);
      return summary;
    }

    const syntheticMsg = this.deps.db.insertMessage({
      waMessageId: `sched-${job.id}-${Date.now()}`,
      groupJid: group.jid,
      senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
      senderName: 'Owner',
      role: 'owner',
      mediaType: 'text',
      body: `[Scheduled Job: ${job.name}] ${job.prompt}`,
      timestampMs: Date.now(),
    });

    const task = this.deps.db.createTask({
      messageId: syntheticMsg.id,
      waMessageId: syntheticMsg.waMessageId,
      groupJid: group.jid,
      status: 'queued',
    });

    await this.queue.enqueue(`sched-task-${task.id}`, async () => {
      await this.processTask(task.id, syntheticMsg, {
        group,
        ownerInstruction: job.prompt,
        forceAutoIfNotRestricted: job.deliveryMode === 'direct_send',
        forceApprovalFirst: job.deliveryMode === 'approval_first',
      });
    });

    return `Ran scheduled job "${job.name}" for ${group.subject} (${job.deliveryMode}).`;
  }

  public async resolveApproval(
    approvalId: number,
    action: 'approve_send' | 'approve_silent' | 'reject',
    options?: {
      editedReply?: string;
      ownerNote?: string;
    }
  ): Promise<ApprovalRecord> {
    const existing = this.deps.db.getApprovalById(approvalId);
    if (!existing) {
      throw new Error(`Approval #${approvalId} not found.`);
    }
    if (existing.status !== 'pending') {
      throw new Error(`Approval #${approvalId} is already ${existing.status}.`);
    }

    const finalReply = (options?.editedReply ?? existing.draftReply).trim();
    const wasEdited =
      options?.editedReply !== undefined &&
      options.editedReply.trim() !== existing.draftReply.trim();

    if (action === 'reject') {
      const updated = this.deps.db.resolveApproval(approvalId, 'rejected', null, options?.ownerNote);
      if (existing.documentId) {
        this.deps.db.updateDocumentStatus(existing.documentId, 'rejected');
      }
      this.deps.db.updateTask(existing.taskId, {
        status: 'completed',
        finalReplySent: false,
        finishedAt: new Date().toISOString(),
      });
      this.deps.db.addFeedback({
        source: 'approval_reject',
        approvalId,
        messageId: existing.messageId,
        beforeText: existing.draftReply,
        afterText: null,
        note: options?.ownerNote || 'Owner rejected proposed action/reply.',
      });
      this.log('info', 'approval', `Owner rejected approval #${approvalId}.`);
      await this.deps.onDataChanged?.();
      this.emit('approval_updated', updated);
      return updated!;
    }

    if (existing.documentId) {
      this.deps.db.updateDocumentStatus(existing.documentId, 'approved');
    }

    let sent = false;
    if (action === 'approve_send' && finalReply) {
      await this.responder.sendGroupReply({
        groupJid: existing.groupJid,
        text: finalReply,
        quotedWaMessageId: existing.waMessageId,
        sendTypingIndicator: this.deps.config.sendTypingIndicator,
      });
      sent = true;
    }

    const status = action === 'approve_send' ? 'approved_sent' : 'approved_silent';
    const updated = this.deps.db.resolveApproval(approvalId, status, finalReply, options?.ownerNote);
    this.deps.db.updateTask(existing.taskId, {
      status: 'completed',
      finalReplySent: sent,
      groupReply: finalReply,
      finishedAt: new Date().toISOString(),
    });

    if (wasEdited || options?.ownerNote) {
      this.deps.db.addFeedback({
        source: 'approval_edit',
        approvalId,
        messageId: existing.messageId,
        beforeText: existing.draftReply,
        afterText: finalReply,
        note: options?.ownerNote || 'Owner edited drafted group reply before approving.',
      });
      this.log('info', 'learning', `Captured Owner edit diff on approval #${approvalId}.`);
    }

    this.log('info', 'approval', `Owner resolved approval #${approvalId} (${status}).`);
    await this.deps.onDataChanged?.();
    this.emit('approval_updated', updated);
    return updated!;
  }

  /**
   * Handles incoming Owner messages from WhatsApp Self-Chat, enforcing Smart Hand-Off:
   * - `/takeover` ALWAYS works from phone even when Web App is open!
   * - If Web App is active and mode is `auto` (or `web_only`), Self-Chat stays silent for other commands.
   */
  private async handleSelfChatIncoming(rawText: string): Promise<void> {
    const cmd = parseSelfChatCommand(rawText);
    if (!cmd) return;

    if (cmd.type === 'takeover') {
      const res = await this.handleOwnerCommand(rawText, 'self_chat');
      await this.deps.transport.sendSelfChatMessage(res.replyText);
      return;
    }

    if (!this.runtimeState.isSelfChatNotificationActive()) {
      this.log(
        'debug',
        'handoff',
        'Ignored Self-Chat command because Web App is currently active (use /takeover from phone).'
      );
      return;
    }

    const res = await this.handleOwnerCommand(rawText, 'self_chat');
    if (res.replyText) {
      await this.deps.transport.sendSelfChatMessage(res.replyText);
    }
  }

  /**
   * Unified Owner Command Engine shared by BOTH the Web App Command Chat and WhatsApp Self-Chat!
   */
  public async handleOwnerCommand(
    rawText: string,
    source: 'web' | 'self_chat' = 'web'
  ): Promise<OwnerCommandResult> {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return { ok: false, replyText: `${SELF_CHAT_BOT_PREFIX} Empty command.` };
    }

    const cmd = parseSelfChatCommand(trimmed);

    if (!cmd) {
      if (source === 'web') {
        return this.executeCrossGroupAsk(trimmed);
      }
      return { ok: false, replyText: '' };
    }

    switch (cmd.type) {
      case 'help':
        return { ok: true, replyText: formatSelfChatHelp(), action: 'help' };

      case 'status': {
        const snap = this.runtimeState.getSnapshot();
        const activeGroups = this.deps.db.listSyncedGroups(true).length;
        const pending = this.deps.db.listApprovals('pending', 100).length;
        const overnight = this.deps.db.listOvernightItems('pending', 100).length;
        return {
          ok: true,
          action: 'status',
          replyText: [
            `${SELF_CHAT_BOT_PREFIX} Status: ${snap.masterPaused ? 'PAUSED (Live, not working)' : 'ACTIVE'}`,
            `• Active groups: ${activeGroups}`,
            `• Pending approvals: ${pending}`,
            `• While You Slept: ${overnight}`,
            `• Full Auto Mode: ${snap.fullAutoMode ? 'ON (Restricted still blocked)' : 'OFF'}`,
            `• Active surface: ${snap.activeControlSurface} (${snap.controlSurfaceMode})`,
          ].join('\n'),
        };
      }

      case 'pause': {
        this.runtimeState.setMasterPaused(true);
        this.emit('control_updated', this.runtimeState.getSnapshot());
        return {
          ok: true,
          action: 'pause',
          replyText: `${SELF_CHAT_BOT_PREFIX} Master Pause ON. Server & WhatsApp stay live, silent-syncing only — 0 replies, 0 jobs.`,
        };
      }

      case 'resume': {
        this.runtimeState.setMasterPaused(false);
        this.emit('control_updated', this.runtimeState.getSnapshot());
        return {
          ok: true,
          action: 'resume',
          replyText: `${SELF_CHAT_BOT_PREFIX} Resumed! Agent Bond is Active again.`,
        };
      }

      case 'takeover': {
        this.runtimeState.triggerPhoneTakeover();
        this.emit('control_updated', this.runtimeState.getSnapshot());
        return {
          ok: true,
          action: 'takeover',
          replyText: `${SELF_CHAT_BOT_PREFIX} Self-Chat Takeover active. You have full control from WhatsApp now (send /web to return to Auto).`,
        };
      }

      case 'web': {
        this.runtimeState.clearPhoneTakeover();
        this.runtimeState.setControlSurfaceMode('auto');
        this.emit('control_updated', this.runtimeState.getSnapshot());
        return {
          ok: true,
          action: 'web',
          replyText: `${SELF_CHAT_BOT_PREFIX} Hand-Off returned to Auto (Web App takes priority when open).`,
        };
      }

      case 'groups':
        return {
          ok: true,
          action: 'groups',
          replyText: formatGroupsSummary(this.deps.db.listSyncedGroups()),
        };

      case 'sync': {
        const res = await this.syncDirectoryFromTransport();
        return {
          ok: true,
          action: 'sync',
          replyText: `${SELF_CHAT_BOT_PREFIX} Synced ${res.groups.length} group(s) and ${res.contacts.length} contact(s).`,
        };
      }

      case 'pending':
        return {
          ok: true,
          action: 'pending',
          replyText: formatPendingSummary(this.deps.db.listApprovals('pending', 20)),
        };

      case 'overnight':
        return {
          ok: true,
          action: 'overnight',
          replyText: formatOvernightSummary(this.deps.db.listOvernightItems('pending', 20)),
        };

      case 'run_overnight': {
        try {
          await this.runOvernightItem(cmd.id);
          return {
            ok: true,
            action: 'run_overnight',
            replyText: `${SELF_CHAT_BOT_PREFIX} Queued overnight item #${cmd.id}.`,
          };
        } catch (err) {
          return {
            ok: false,
            replyText: `${SELF_CHAT_BOT_PREFIX} Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'run_all_overnight': {
        const count = await this.runAllOvernightItems();
        return {
          ok: true,
          action: 'run_all_overnight',
          replyText: `${SELF_CHAT_BOT_PREFIX} Queued ${count} overnight item(s).`,
        };
      }

      case 'skip_overnight': {
        this.dismissOvernightItem(cmd.id);
        return {
          ok: true,
          action: 'skip_overnight',
          replyText: `${SELF_CHAT_BOT_PREFIX} Dismissed overnight item #${cmd.id}.`,
        };
      }

      case 'jobs':
        return {
          ok: true,
          action: 'jobs',
          replyText: formatJobsSummary(this.deps.db.listScheduledJobs()),
        };

      case 'run_job': {
        if (!this.deps.onRunScheduledJob) {
          return { ok: false, replyText: `${SELF_CHAT_BOT_PREFIX} Scheduler is not attached.` };
        }
        try {
          const summary = await this.deps.onRunScheduledJob(cmd.id);
          return { ok: true, action: 'run_job', replyText: `${SELF_CHAT_BOT_PREFIX} ${summary}` };
        } catch (err) {
          return {
            ok: false,
            replyText: `${SELF_CHAT_BOT_PREFIX} Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'teach': {
        this.deps.db.addFeedback({
          source: 'manual_teach',
          afterText: cmd.rule,
          note: `Owner standing rule taught via ${source}.`,
        });
        return {
          ok: true,
          action: 'teach',
          replyText: `${SELF_CHAT_BOT_PREFIX} Recorded your rule for learning reflection: "${cmd.rule}"`,
        };
      }

      case 'ask':
        return this.executeCrossGroupAsk(cmd.question);

      case 'at_command':
        return this.executeAtCommand(cmd.rawText);

      case 'approve_send': {
        try {
          await this.resolveApproval(cmd.approvalId, 'approve_send', {
            editedReply: cmd.customReply,
          });
          return {
            ok: true,
            action: 'approve_send',
            replyText: `${SELF_CHAT_BOT_PREFIX} Approved #${cmd.approvalId} and sent reply to group.`,
          };
        } catch (err) {
          return {
            ok: false,
            replyText: `${SELF_CHAT_BOT_PREFIX} Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'approve_silent': {
        try {
          await this.resolveApproval(cmd.approvalId, 'approve_silent');
          return {
            ok: true,
            action: 'approve_silent',
            replyText: `${SELF_CHAT_BOT_PREFIX} Approved #${cmd.approvalId} silently (logged, no group reply).`,
          };
        } catch (err) {
          return {
            ok: false,
            replyText: `${SELF_CHAT_BOT_PREFIX} Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'reject': {
        try {
          await this.resolveApproval(cmd.approvalId, 'reject', { ownerNote: cmd.reason });
          return {
            ok: true,
            action: 'reject',
            replyText: `${SELF_CHAT_BOT_PREFIX} Rejected #${cmd.approvalId}.`,
          };
        } catch (err) {
          return {
            ok: false,
            replyText: `${SELF_CHAT_BOT_PREFIX} Error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }
  }

  private async executeCrossGroupAsk(question: string): Promise<OwnerCommandResult> {
    const activeGroups = this.deps.db.listSyncedGroups(true);
    const hits = searchAllActiveGroupsForOwner(this.deps.db, question, 10);

    if (hits.length === 0) {
      return {
        ok: true,
        action: 'ask',
        replyText: `${SELF_CHAT_BOT_PREFIX} No matching messages or documents found across ${activeGroups.length} active group(s) for: "${question}"`,
      };
    }

    const lines = [`${SELF_CHAT_BOT_PREFIX} Cross-group findings for "${question}":`];
    for (const h of hits.slice(0, 8)) {
      const groupName = activeGroups.find((g) => g.jid === h.groupJid)?.subject ?? h.groupJid ?? 'Group';
      lines.push(`• [${groupName}] ${h.sender} (${h.source} #${h.id}): ${h.snippet}`);
    }
    return { ok: true, action: 'ask', replyText: lines.join('\n') };
  }

  private async executeAtCommand(rawText: string): Promise<OwnerCommandResult> {
    // Only ACTIVATED groups are eligible targets for `@Group` commands!
    const activeGroups = this.deps.db.listSyncedGroups(true);
    const contacts = this.deps.db.listSyncedContacts();
    const resolved = resolveOwnerAtCommand(rawText, activeGroups, contacts);

    if (!resolved) {
      return {
        ok: false,
        replyText: `${SELF_CHAT_BOT_PREFIX} Couldn't parse that @command. Try "@Finance Ops respond to them" or "@rahul ask for the PDF".`,
      };
    }

    if (resolved.kind === 'not_found') {
      // Check if user targeted an INACTIVE group to give a helpful hint
      const inactiveMatch = this.deps.db
        .listSyncedGroups(false)
        .find(
          (g) =>
            !g.isActive &&
            (g.handle.toLowerCase() === resolved.query.toLowerCase() ||
              g.subject.toLowerCase().includes(resolved.query.toLowerCase()))
        );
      if (inactiveMatch) {
        return {
          ok: false,
          action: 'inactive_group',
          replyText: `${SELF_CHAT_BOT_PREFIX} Group "${inactiveMatch.subject}" is Inactive. Activate it in Groups & People first.`,
        };
      }
      return {
        ok: false,
        action: 'not_found',
        replyText: `${SELF_CHAT_BOT_PREFIX} No active group or contact matched "@${resolved.query}". Try clicking Sync Groups & Contacts first.`,
      };
    }

    if (resolved.kind === 'ambiguous') {
      const choices = resolved.candidates.map((c, idx) => ({
        index: idx + 1,
        kind: c.kind,
        label: `${c.label} (@${c.handle})`,
      }));
      const lines = [
        `${SELF_CHAT_BOT_PREFIX} Multiple matches for "@${resolved.query}" — I won't guess! Please re-send with the exact @handle:`,
        ...choices.map((c) => `${c.index}. ${c.label}`),
      ];
      return {
        ok: false,
        action: 'ambiguous',
        replyText: lines.join('\n'),
        ambiguousChoices: choices,
      };
    }

    if (this.runtimeState.isMasterPaused()) {
      return {
        ok: false,
        action: 'blocked_paused',
        replyText: `${SELF_CHAT_BOT_PREFIX} Master Pause is ON — resume Agent Bond before sending messages.`,
      };
    }

    // 1. Matched Activated Group: `@Finance Ops respond to them` / `tell them ...` / `exact: ...`
    if (resolved.kind === 'group') {
      const { group, instruction, exactText, isRespondToRecent } = resolved;

      const rules = this.deps.db.listPermissionRules(group.jid);
      const restricted = matchRestrictedTopicPreClaude(instruction, rules);
      if (restricted) {
        return {
          ok: false,
          action: 'blocked_restricted',
          replyText: `${SELF_CHAT_BOT_PREFIX} Blocked by RESTRICTED rule (topic:${restricted.pattern}). Nothing was sent to ${group.subject}.`,
        };
      }

      if (exactText) {
        const textToSend = this.formatGroupReply(exactText, group) ?? exactText;
        await this.responder.sendGroupReply({
          groupJid: group.jid,
          text: textToSend,
          sendTypingIndicator: this.deps.config.sendTypingIndicator,
        });
        this.log('info', 'owner_cmd', `Sent exact message to ${group.subject}.`, { groupJid: group.jid });
        return {
          ok: true,
          action: 'group_exact_sent',
          targetJid: group.jid,
          replyText: `${SELF_CHAT_BOT_PREFIX} Sent to ${group.subject}: "${textToSend}"`,
        };
      }

      const latestMsg = this.deps.db.getRecentMessages(group.jid, 1)[0];
      const syntheticMsg: GroupMessageRecord =
        latestMsg ??
        this.deps.db.insertMessage({
          waMessageId: `owner-cmd-${Date.now()}`,
          groupJid: group.jid,
          senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
          senderName: 'Owner',
          role: 'owner',
          mediaType: 'text',
          body: instruction,
          timestampMs: Date.now(),
        });

      const task = this.deps.db.createTask({
        messageId: syntheticMsg.id,
        waMessageId: syntheticMsg.waMessageId,
        groupJid: group.jid,
        status: 'queued',
      });

      const fullInstruction = isRespondToRecent
        ? `Owner wants you to read the latest conversation in "${group.subject}" and send a clean, helpful human reply directly to the group. Owner note: ${instruction}`
        : `Owner wants you to tell "${group.subject}" the following in a natural, human tone: ${instruction}`;

      await this.queue.enqueue(`owner-cmd-${task.id}`, async () => {
        await this.processTask(task.id, syntheticMsg, {
          group,
          ownerInstruction: fullInstruction,
          forceAutoIfNotRestricted: true,
        });
      });

      const done = this.deps.db.getTaskById(task.id);
      return {
        ok: true,
        action: isRespondToRecent ? 'group_responded' : 'group_told',
        targetJid: group.jid,
        replyText: done?.groupReply
          ? `${SELF_CHAT_BOT_PREFIX} Replied to ${group.subject}: "${done.groupReply}"`
          : `${SELF_CHAT_BOT_PREFIX} Processed command for ${group.subject} (status: ${done?.status ?? 'done'}).`,
      };
    }

    // 2. Matched Person: `@username <task>` -> One-Time Outbound DM (single-use grant, inbound DMs stay 100% blocked!)
    const { contact, handleUsed, instruction, exactText } = resolved;
    const recipientName = contact.displayName || contact.pushName || contact.phone;
    const globalRules = this.deps.db.listPermissionRules(null);
    const restricted = matchRestrictedTopicPreClaude(instruction, globalRules);
    if (restricted) {
      this.deps.db.addOneTimeDmLog({
        recipientJid: contact.jid,
        recipientName,
        handleUsed,
        prompt: instruction,
        messageSent: '',
        status: 'blocked',
      });
      return {
        ok: false,
        action: 'dm_blocked_restricted',
        replyText: `${SELF_CHAT_BOT_PREFIX} Blocked 1-time DM to ${recipientName} by RESTRICTED rule (topic:${restricted.pattern}).`,
      };
    }

    let dmText = exactText ?? instruction;
    if (!exactText) {
      const tempMsg: GroupMessageRecord = {
        id: 0,
        waMessageId: `dm-${Date.now()}`,
        groupJid: contact.jid,
        senderJid: this.deps.transport.getOwnJid() ?? 'owner@s.whatsapp.net',
        senderName: 'Owner',
        role: 'owner',
        mediaType: 'text',
        body: instruction,
        transcript: null,
        attachmentPath: null,
        attachmentMime: null,
        attachmentHash: null,
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        createdAt: new Date().toISOString(),
      };
      try {
        const composed = await this.deps.brain.run({
          message: tempMsg,
          recentHistory: [],
          historySearchHits: [],
          availableSkills: [],
          memoryFiles: [],
          claudeBin: this.deps.getClaudeBin(),
          groupName: `Direct message to ${recipientName}`,
          ownerInstruction: `Compose a concise, warm, natural WhatsApp message to ${recipientName} for: ${instruction}. Put the message text in group_reply.`,
        });
        if (composed.group_reply?.trim()) {
          dmText = composed.group_reply.trim();
        }
      } catch {
        dmText = instruction;
      }
    }

    const sendFn = this.deps.transport.sendOneTimeDm
      ? (jid: string, text: string) => this.deps.transport.sendOneTimeDm!(jid, text)
      : (jid: string, text: string) => this.deps.transport.sendTextMessage(jid, text);

    await sendFn(contact.jid, dmText);
    const dmLog = this.deps.db.addOneTimeDmLog({
      recipientJid: contact.jid,
      recipientName,
      handleUsed,
      prompt: instruction,
      messageSent: dmText,
      status: 'sent',
    });

    this.log(
      'info',
      'one_time_dm',
      `Sent 1-time outbound DM #${dmLog.id} to ${recipientName} (grant immediately revoked; inbound DMs remain blocked).`,
      { contactJid: contact.jid, dmLogId: dmLog.id }
    );
    this.emit('one_time_dm_sent', dmLog);

    return {
      ok: true,
      action: 'one_time_dm_sent',
      targetJid: contact.jid,
      replyText: `${SELF_CHAT_BOT_PREFIX} Sent 1-time DM to ${recipientName}: "${dmText}"\n(Grant revoked — any reply stays privately on your phone.)`,
    };
  }
}
