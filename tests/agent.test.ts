import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseClaudeCliJson, type AgentBrain } from '../src/agent/claudeRunner.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { evaluateHybridPolicy } from '../src/agent/policy.js';
import { isOwnerLearningSignal, triageGroupMessage } from '../src/agent/triage.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AgentOutput } from '../src/types.js';
import type { WhatsAppTransport } from '../src/whatsapp/gateway.js';

describe('Phase 3: Triage, Hybrid Policy, Claude Runner & Orchestrator', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('filters casual chatter without invoking Claude and passes media/work messages through', () => {
    expect(triageGroupMessage({ mediaType: 'text', body: 'ok' }).invokeClaude).toBe(false);
    expect(triageGroupMessage({ mediaType: 'text', body: 'Thanks 👍' }).invokeClaude).toBe(false);
    expect(triageGroupMessage({ mediaType: 'text', body: 'Good morning!' }).invokeClaude).toBe(false);

    expect(triageGroupMessage({ mediaType: 'pdf', body: '' }).invokeClaude).toBe(true);
    expect(triageGroupMessage({ mediaType: 'audio', body: '' }).invokeClaude).toBe(true);
    expect(
      triageGroupMessage({ mediaType: 'text', body: 'Did we pay the AWS invoice?' }).invokeClaude
    ).toBe(true);

    expect(isOwnerLearningSignal('Always categorize Acme Cloud under Software with 18% GST')).toBe(true);
    expect(isOwnerLearningSignal('ok')).toBe(false);
  });

  it('enforces Hybrid Autonomy policy rules deterministically', () => {
    const config = loadConfig({
      AUTO_APPROVE_MAX_AMOUNT: '5000',
      MIN_AUTO_APPROVE_CONFIDENCE: '0.85',
    });

    const cleanOutput: AgentOutput = {
      should_reply: true,
      group_reply: 'Logged invoice #INV-10 from Acme Cloud (INR 4,200, paid).',
      internal_notes: 'Clean extraction',
      requires_approval: false,
      approval_reason: null,
      skill_used: 'invoice-processing',
      confidence: 0.96,
      warnings: [],
      extracted_document: {
        is_financial_document: true,
        document_type: 'invoice',
        vendor_name: 'Acme Cloud',
        invoice_number: 'INV-10',
        invoice_date: '2026-12-01',
        due_date: null,
        currency: 'INR',
        subtotal: 3559.32,
        tax_amount: 640.68,
        tax_id: null,
        total_amount: 4200,
        payment_status: 'paid',
        category: 'Software',
        summary: 'Monthly hosting',
        line_items: [],
      },
      planned_actions: [],
    };

    expect(
      evaluateHybridPolicy(cleanOutput, { config, duplicateDoc: null, ownerRepliedSince: false })
        .decision
    ).toBe('auto_approve');

    // High amount triggers approval
    const bigAmount: AgentOutput = {
      ...cleanOutput,
      extracted_document: { ...cleanOutput.extracted_document!, total_amount: 25000, subtotal: 21186, tax_amount: 3814 },
    };
    const bigEval = evaluateHybridPolicy(bigAmount, {
      config,
      duplicateDoc: null,
      ownerRepliedSince: false,
    });
    expect(bigEval.decision).toBe('require_approval');
    expect(bigEval.reasons.some((r) => r.includes('exceeds auto-approve limit'))).toBe(true);

    // Sensitive Stripe action triggers approval even for small amounts
    const stripeAction: AgentOutput = {
      ...cleanOutput,
      planned_actions: [
        { tool: 'stripe.refund_create', description: 'Issue refund', params: {}, sensitive: false },
      ],
    };
    const stripeEval = evaluateHybridPolicy(stripeAction, {
      config,
      duplicateDoc: null,
      ownerRepliedSince: false,
    });
    expect(stripeEval.decision).toBe('require_approval');
    expect(stripeEval.reasons.some((r) => r.includes('stripe.refund_create'))).toBe(true);

    // Owner already replied triggers approval hold
    const ownerEval = evaluateHybridPolicy(cleanOutput, {
      config,
      duplicateDoc: null,
      ownerRepliedSince: true,
    });
    expect(ownerEval.decision).toBe('require_approval');
  });

  it('parses Claude CLI JSON envelopes cleanly', () => {
    const out = parseClaudeCliJson(
      JSON.stringify({
        type: 'result',
        is_error: false,
        structured_output: {
          should_reply: true,
          group_reply: 'Got it, logged!',
          internal_notes: 'ok',
          requires_approval: false,
          approval_reason: null,
          skill_used: 'invoice-processing',
          confidence: 0.94,
          warnings: [],
          extracted_document: null,
          planned_actions: [],
        },
      })
    );
    expect(out.group_reply).toBe('Got it, logged!');
    expect(out.confidence).toBe(0.94);
  });

  it('orchestrates routine auto-approve, sensitive approval + edit diff, and silent owner memory end-to-end', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-orch-'));
    tmpDirs.push(tmp);

    const groupJid = '120363011111111111@g.us';
    const config = loadConfig({
      TARGET_GROUP_JID: groupJid,
      SELF_CHAT_APPROVALS_ENABLED: 'true',
      AUTO_APPROVE_MAX_AMOUNT: '5000',
      SEND_TYPING_INDICATOR: 'false',
      ACK_DELAY_MS: '60000',
      DATA_DIR: path.join(tmp, 'data'),
      AGENT_WORKSPACE_DIR: path.join(tmp, 'workspace'),
    });
    ensureWorkspaceInitialized(config);

    const db = new BondDatabase(':memory:');
    const groupSent: string[] = [];
    const selfSent: string[] = [];

    const transport: WhatsAppTransport = {
      getStatus: () => 'connected',
      getQrDataUrl: () => null,
      getOwnJid: () => '919999999999@s.whatsapp.net',
      getTargetGroupJid: () => groupJid,
      setTargetGroupJid: () => {},
      setSelfChatApprovalsEnabled: () => {},
      listGroups: async () => [],
      sendTyping: async () => {},
      sendTextMessage: async (_jid, text) => {
        groupSent.push(text);
        return `wa-out-${groupSent.length}`;
      },
      sendSelfChatMessage: async (text) => {
        selfSent.push(text);
        return `self-out-${selfSent.length}`;
      },
    };

    let nextOutput: AgentOutput;
    const mockBrain: AgentBrain = {
      run: async () => nextOutput,
    };

    const orch = new AgentOrchestrator({
      config,
      db,
      transport,
      brain: mockBrain,
      getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null, whisperModel: 'base' }),
      getClaudeBin: () => 'claude',
    });

    // 1) Routine invoice <= 5000 -> auto-logged + single clean group reply
    nextOutput = {
      should_reply: true,
      group_reply: 'Logged Figma invoice #FG-22 (INR 2,400, paid).',
      internal_notes: 'DEBUG: internal trace that must never leak',
      requires_approval: false,
      approval_reason: null,
      skill_used: 'invoice-processing',
      confidence: 0.95,
      warnings: [],
      extracted_document: {
        is_financial_document: true,
        document_type: 'invoice',
        vendor_name: 'Figma',
        invoice_number: 'FG-22',
        invoice_date: '2026-12-09',
        due_date: null,
        currency: 'INR',
        subtotal: 2400,
        tax_amount: 0,
        tax_id: null,
        total_amount: 2400,
        payment_status: 'paid',
        category: 'Software',
        summary: 'Design tool subscription',
        line_items: [],
      },
      planned_actions: [],
    };

    await orch.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'wa-in-1',
        remoteJid: groupJid,
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'pdf',
        body: 'Figma bill attached',
        quotedWaMessageId: null,
        timestampMs: 1000,
        attachment: {
          mimeType: 'application/pdf',
          fileName: 'figma.pdf',
          download: async () => Buffer.from('%PDF-1.4 figma'),
        },
      }
    );

    expect(groupSent).toEqual(['Logged Figma invoice #FG-22 (INR 2,400, paid).']);
    expect(groupSent[0]).not.toContain('DEBUG');
    expect(db.listDocuments('auto_approved')).toHaveLength(1);

    // 2) High-value invoice > 5000 -> ack sent in group, approval card created, self-chat pinged
    nextOutput = {
      ...nextOutput,
      group_reply: 'Logged AWS invoice #AWS-99 (INR 48,000, unpaid). Will pay Friday.',
      extracted_document: {
        ...nextOutput.extracted_document!,
        vendor_name: 'AWS',
        invoice_number: 'AWS-99',
        subtotal: 40678,
        tax_amount: 7322,
        total_amount: 48000,
        payment_status: 'unpaid',
      },
    };

    await orch.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'wa-in-2',
        remoteJid: groupJid,
        senderJid: '912222@s.whatsapp.net',
        senderName: 'Priya',
        fromMe: false,
        mediaType: 'pdf',
        body: 'AWS bill for December',
        quotedWaMessageId: null,
        timestampMs: 2000,
      }
    );

    expect(groupSent[1]).toBe(config.ackMessage);
    expect(selfSent.length).toBe(1);
    const pending = db.listApprovals('pending');
    expect(pending).toHaveLength(1);

    // 3) Owner manual message in group -> recorded in memory, flags pending approval, captures standing rule, NEVER replies!
    const sentBeforeOwner = groupSent.length;
    await orch.handleRoutedMessage(
      { kind: 'owner_group_message' },
      {
        waMessageId: 'wa-owner-1',
        remoteJid: groupJid,
        senderJid: '919999999999@s.whatsapp.net',
        senderName: 'Owner',
        fromMe: true,
        mediaType: 'text',
        body: 'Never promise Friday payout dates in the group, just confirm it is queued for review.',
        quotedWaMessageId: null,
        timestampMs: 3000,
      }
    );
    expect(groupSent.length).toBe(sentBeforeOwner);
    expect(db.getApprovalById(pending[0].id)?.ownerRepliedInGroup).toBe(true);
    expect(db.listFeedback().some((f) => f.source === 'owner_group_message')).toBe(true);

    // 4) Owner edits reply & approves -> posts edited reply + captures edit diff in feedback_log
    await orch.resolveApproval(pending[0].id, 'approve_send', {
      editedReply: 'Got AWS invoice #AWS-99 (INR 48,000) — queued for review.',
      ownerNote: 'Removed payout date promise',
    });

    expect(groupSent[2]).toBe('Got AWS invoice #AWS-99 (INR 48,000) — queued for review.');
    expect(db.listDocuments('approved')).toHaveLength(1);
    expect(db.listFeedback().some((f) => f.source === 'approval_edit')).toBe(true);

    db.close();
  });
});
