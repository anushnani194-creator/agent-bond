import { EventEmitter } from 'node:events';
import { saveAttachmentBuffer } from '../media/downloader.js';
import { transcribeVoiceNote, type TranscriberOptions } from '../media/transcriber.js';
import type { BondDatabase } from '../storage/db.js';
import { searchGroupHistory } from '../storage/historySearch.js';
import type {
  ActivityLogRecord,
  AppConfig,
  ApprovalRecord,
  DocumentRecord,
  GroupMessageRecord,
} from '../types.js';
import type {
  IncomingNormalizedMessage,
  MessageRoute,
  WhatsAppTransport,
} from '../whatsapp/gateway.js';
import { HumanResponder } from '../whatsapp/responder.js';
import {
  formatPendingSummary,
  formatSelfChatApprovalPing,
  parseSelfChatCommand,
  SELF_CHAT_BOT_PREFIX,
} from '../whatsapp/selfChatBridge.js';
import { discoverWorkspaceAssets, type AgentBrain } from './claudeRunner.js';
import { evaluateHybridPolicy } from './policy.js';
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
}

export class AgentOrchestrator extends EventEmitter {
  public readonly queue = new SequentialQueue();
  public readonly responder: HumanResponder;

  constructor(private readonly deps: OrchestratorDeps) {
    super();
    this.responder = new HumanResponder(deps.transport, deps.db);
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

  public async handleRoutedMessage(
    route: MessageRoute,
    msg: IncomingNormalizedMessage
  ): Promise<void> {
    if (route.kind === 'ignored') return;

    if (route.kind === 'self_chat_command') {
      await this.handleSelfChatCommand(msg.body);
      return;
    }

    if (route.kind === 'owner_group_message') {
      await this.handleOwnerGroupMessage(msg);
      return;
    }

    // member_group_message
    await this.handleMemberGroupMessage(msg);
  }

  /**
   * Owner manual messages in the watched group:
   * - Always stored in full group memory (`role: 'owner'`)
   * - Flags any pending approval cards so Owner doesn't double-reply
   * - Captures standing rules/corrections into feedback_log for self-improvement
   * - NEVER triggers an automated reply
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

    const effectiveText = saved.transcript || saved.body;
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
    this.emit('message_recorded', saved);
  }

  private async handleMemberGroupMessage(msg: IncomingNormalizedMessage): Promise<void> {
    const saved = await this.persistMessageWithMedia(msg, 'member');
    this.emit('message_recorded', saved);

    const triage = triageGroupMessage({
      mediaType: saved.mediaType,
      body: saved.body,
      transcript: saved.transcript,
    });

    if (!triage.invokeClaude) {
      this.log('debug', 'triage', `Skipped casual group message (${triage.reason}).`, {
        messageId: saved.id,
        sender: saved.senderName,
      });
      return;
    }

    const task = this.deps.db.createTask({
      messageId: saved.id,
      waMessageId: saved.waMessageId,
      groupJid: saved.groupJid,
      status: 'queued',
    });

    this.log('info', 'queue', `Queued task #${task.id} from ${saved.senderName} (${triage.reason}).`, {
      taskId: task.id,
      mediaType: saved.mediaType,
    });

    await this.queue.enqueue(`task-${task.id}`, async () => {
      await this.processTask(task.id, saved);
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

  private async processTask(taskId: number, message: GroupMessageRecord): Promise<void> {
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
      const recentHistory = this.deps.db.getRecentMessages(message.groupJid, 25);
      const searchQuery = [message.body, message.transcript].filter(Boolean).join(' ');
      const historySearchHits = searchQuery
        ? searchGroupHistory(this.deps.db, message.groupJid, searchQuery, 8)
        : [];
      const assets = discoverWorkspaceAssets(this.deps.config.agentWorkspaceDir);

      const output = await this.deps.brain.run({
        message,
        recentHistory,
        historySearchHits,
        availableSkills: assets.skills,
        memoryFiles: assets.memoryFiles,
        claudeBin: this.deps.getClaudeBin(),
      });

      this.log('info', 'agent', `Claude finished task #${taskId}.`, {
        skill: output.skill_used,
        confidence: output.confidence,
        shouldReply: output.should_reply,
        requiresApproval: output.requires_approval,
        internalNotes: output.internal_notes,
      });

      // Duplicate check against previously logged documents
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

      const ownerRepliedSince = this.deps.db.hasOwnerRepliedSince(
        message.groupJid,
        message.timestampMs
      );

      const policy = evaluateHybridPolicy(output, {
        config: this.deps.config,
        duplicateDoc,
        ownerRepliedSince,
      });

      if (policy.decision === 'silent_ignore') {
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

      if (policy.decision === 'auto_approve') {
        delayedAck.cancel();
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
        if (output.should_reply && output.group_reply) {
          await this.responder.sendGroupReply({
            groupJid: message.groupJid,
            text: output.group_reply,
            quotedWaMessageId: message.waMessageId,
            sendTypingIndicator: this.deps.config.sendTypingIndicator,
          });
          sentReply = true;
        }

        this.deps.db.updateTask(taskId, {
          status: 'completed',
          skillUsed: output.skill_used,
          finalReplySent: sentReply,
          groupReply: output.group_reply,
          internalNotes: output.internal_notes,
          finishedAt: new Date().toISOString(),
        });
        await this.deps.onDataChanged?.();
        this.emit('task_completed', { taskId, decision: 'auto_approve' });
        return;
      }

      // require_approval: hold for Owner review in Private Web UI (+ optional self-chat ping)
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
        reasons: policy.reasons,
        draftReply: output.group_reply ?? '',
        plannedActions: output.planned_actions,
        extractedDoc: output.extracted_document,
      });

      if (ownerRepliedSince) {
        this.deps.db.markPendingApprovalsOwnerReplied(message.groupJid);
      }

      // Send a single human-like "checking on this" ack in the group ONLY if Owner hasn't already replied
      if (!ownerRepliedSince) {
        await delayedAck.triggerNow();
      } else {
        delayedAck.cancel();
      }

      this.deps.db.updateTask(taskId, {
        status: 'awaiting_approval',
        skillUsed: output.skill_used,
        groupReply: output.group_reply,
        internalNotes: `${output.internal_notes}\nApproval reasons: ${policy.reasons.join('; ')}`.trim(),
      });

      this.log('warn', 'approval', `Task #${taskId} paused for Owner approval (#${approval.id}).`, {
        approvalId: approval.id,
        reasons: policy.reasons,
      });

      if (this.deps.config.selfChatApprovalsEnabled) {
        const ping = formatSelfChatApprovalPing(
          approval,
          `http://localhost:${this.deps.config.webPort}/#approvals`
        );
        await this.deps.transport.sendSelfChatMessage(ping).catch(() => {});
      }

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
      // Never dump internal errors into the WhatsApp group! Log privately only.
      this.log('error', 'agent', `Task #${taskId} failed: ${errMsg}`, { taskId });
    }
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

  private async handleSelfChatCommand(rawText: string): Promise<void> {
    const cmd = parseSelfChatCommand(rawText);
    if (!cmd) return;

    if (cmd.type === 'help') {
      await this.deps.transport.sendSelfChatMessage(
        `${SELF_CHAT_BOT_PREFIX} Commands:\n• pending\n• ok <id> [optional edited reply]\n• silent <id>\n• no <id> [optional reason]`
      );
      return;
    }

    if (cmd.type === 'pending') {
      const pending = this.deps.db.listApprovals('pending', 20);
      await this.deps.transport.sendSelfChatMessage(formatPendingSummary(pending));
      return;
    }

    try {
      if (cmd.type === 'approve_send') {
        await this.resolveApproval(cmd.approvalId, 'approve_send', {
          editedReply: cmd.customReply,
        });
        await this.deps.transport.sendSelfChatMessage(
          `${SELF_CHAT_BOT_PREFIX} Approved #${cmd.approvalId} and sent reply to group.`
        );
      } else if (cmd.type === 'approve_silent') {
        await this.resolveApproval(cmd.approvalId, 'approve_silent');
        await this.deps.transport.sendSelfChatMessage(
          `${SELF_CHAT_BOT_PREFIX} Approved #${cmd.approvalId} silently (logged, no group reply).`
        );
      } else if (cmd.type === 'reject') {
        await this.resolveApproval(cmd.approvalId, 'reject', { ownerNote: cmd.reason });
        await this.deps.transport.sendSelfChatMessage(
          `${SELF_CHAT_BOT_PREFIX} Rejected #${cmd.approvalId}.`
        );
      }
    } catch (err) {
      await this.deps.transport.sendSelfChatMessage(
        `${SELF_CHAT_BOT_PREFIX} Error: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
