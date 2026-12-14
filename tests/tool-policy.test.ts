import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentSettingsPath, allowTools, listAllowedTools, syncPermissionsFromPolicy } from '../src/agent/agentSettings.js';
import type { AgentBrain, AgentResult, AgentRunContext } from '../src/agent/brain.js';
import { ClaudeCodeRunner } from '../src/agent/claudeRunner.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { adoptConnectors, classifyTool, privateAllowedTools, readPolicy, writePolicy } from '../src/agent/toolPolicy.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import type { WhatsAppTransport } from '../src/whatsapp/gateway.js';

const BIZ_GMAIL = 'mcp__claude_ai_Gmail_1bbd615a';
const BIZ_DRIVE = 'mcp__claude_ai_Google_Drive_73dad09c';
const PERSONAL_GMAIL = 'mcp__claude_ai_Gmail';
const STRIPE = 'mcp__claude_ai_Stripe';
const GROUP = '120363000000000001@g.us';
const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function workspace() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-policy-'));
  tmpDirs.push(tmp);
  const config = loadConfig({
    SEND_TYPING_INDICATOR: 'false',
    ACK_DELAY_MS: '600000',
    DATA_DIR: path.join(tmp, 'data'),
    AGENT_WORKSPACE_DIR: path.join(tmp, 'ws'),
    WEB_AUTH_TOKEN: 't',
  });
  ensureWorkspaceInitialized(config);
  const ws = config.agentWorkspaceDir;
  writePolicy(ws, {
    businessAccount: 'owner@business.example',
    privateReads: true,
    connectors: {
      [BIZ_GMAIL]: { enabled: true, account: 'owner@business.example' },
      [BIZ_DRIVE]: { enabled: true, account: 'owner@business.example' },
      [STRIPE]: { enabled: true, account: 'Business (Stripe)' },
      [PERSONAL_GMAIL]: { enabled: false, account: 'me@personal.example' },
    },
    knownTools: [
      `${BIZ_GMAIL}__search_threads`,
      `${BIZ_GMAIL}__get_thread`,
      `${BIZ_GMAIL}__send_message`,
      `${BIZ_GMAIL}__create_draft`,
      `${BIZ_DRIVE}__search_files`,
      `${BIZ_DRIVE}__share_file`,
      `${STRIPE}__stripe_api_read`,
      `${STRIPE}__stripe_api_write`,
      `${PERSONAL_GMAIL}__search_threads`,
    ],
  });
  syncPermissionsFromPolicy(ws);
  return { config, ws };
}

describe('out of Claude', () => {
  it('reads when the plan limit resets', async () => {
    const { limitResetAt } = await import('../src/agent/brain.js');
    const now = new Date(2026, 11, 11, 23, 15).getTime();
    expect(new Date(limitResetAt(new Error("You've hit your 5-hour limit · resets 1:50am (Asia/Kolkata)"), now))).toEqual(new Date(2026, 11, 12, 1, 50));
    expect(new Date(limitResetAt(new Error('resets 11pm'), new Date(2026, 11, 11, 20, 0).getTime()))).toEqual(new Date(2026, 11, 11, 23, 0));
    expect(limitResetAt(new Error('usage limit'), now)).toBe(now + 30 * 60_000);
  });
});

describe('what each tool counts as', () => {
  it('sorts the connected tools by risk', () => {
    const cases: Array<[string, string]> = [
      [`${BIZ_GMAIL}__search_threads`, 'read'],
      [`${BIZ_GMAIL}__download_gmail_attachment`, 'read'],
      [`${BIZ_GMAIL}__create_draft`, 'draft'],
      [`${BIZ_GMAIL}__list_drafts`, 'read'],
      [`${BIZ_GMAIL}__send_message`, 'send'],
      [`${BIZ_GMAIL}__reply`, 'send'],
      [`${BIZ_GMAIL}__forward`, 'send'],
      [`${BIZ_GMAIL}__trash_thread`, 'delete'],
      [`${BIZ_GMAIL}__mark_message_spam`, 'delete'],
      [`${BIZ_GMAIL}__untrash_thread`, 'change'],
      [`${BIZ_GMAIL}__label_thread`, 'change'],
      [`${BIZ_DRIVE}__share_file`, 'share'],
      [`${BIZ_DRIVE}__request_access`, 'share'],
      [`${BIZ_DRIVE}__get_file_permissions`, 'read'],
      [`${BIZ_DRIVE}__trash_file`, 'delete'],
      [`${BIZ_DRIVE}__create_file`, 'change'],
      ['mcp__claude_ai_Google_Sheets_c6ee479c__append_values', 'change'],
      ['mcp__claude_ai_Google_Sheets_c6ee479c__batch_clear_values', 'delete'],
      ['mcp__claude_ai_Google_Sheets_c6ee479c__get_values', 'read'],
      ['mcp__claude_ai_Google_Calendar__create_event', 'send'],
      ['mcp__claude_ai_Google_Calendar__respond_to_event', 'send'],
      ['mcp__claude_ai_Google_Calendar__suggest_time', 'read'],
      [`${STRIPE}__stripe_api_write`, 'money'],
      [`${STRIPE}__manage_stripe_accounts`, 'money'],
      [`${STRIPE}__stripe_api_read`, 'read'],
      [`${STRIPE}__stripe_analytics`, 'read'],
      [`${STRIPE}__send_stripe_feedback`, 'send'],
      ['Read', 'read'],
      ['Write', 'change'],
    ];
    expect(cases.map(([t]) => [t, classifyTool(t)])).toEqual(cases);
  });
});

describe('small talk goes to the light model', () => {
  it('spots greetings and thanks, not real questions', async () => {
    const { isSmallTalk } = await import('../src/agent/orchestrator.js');
    expect(['hi', 'Hii', '@bond hello!', 'thanks 🙏', 'good morning', 'how r u?'].map(isSmallTalk)).toEqual([true, true, true, true, true, true]);
    expect(['hi, can you make the Acme invoice?', 'create invoice', 'what did acme pay'].map(isSmallTalk)).toEqual([false, false, false]);
  });
});

describe('the policy in Claude Code’s own settings', () => {
  it('denies switched-off connectors, keeps the Owner’s own deny rules, and never saves risky tools as allowed', () => {
    const { ws } = workspace();
    const file = agentSettingsPath(ws);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(s.permissions.deny).toEqual([PERSONAL_GMAIL]);

    s.permissions.deny.push(`${BIZ_GMAIL}__send_message`);
    s.permissions.allow.push(`${STRIPE}__stripe_api_write`);
    fs.writeFileSync(file, JSON.stringify(s));
    const pol = readPolicy(ws);
    pol.connectors[PERSONAL_GMAIL].enabled = true;
    writePolicy(ws, pol);
    syncPermissionsFromPolicy(ws);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(after.permissions.deny).toEqual([`${BIZ_GMAIL}__send_message`]);
    expect(after.permissions.allow).not.toContain(`${STRIPE}__stripe_api_write`);

    expect(allowTools(ws, [`${BIZ_GMAIL}__send_message`, `${BIZ_GMAIL}__create_draft`])).toEqual([`${BIZ_GMAIL}__create_draft`]);
    expect(listAllowedTools(ws)).not.toContain(`${BIZ_GMAIL}__send_message`);
  });

  it('starts new connectors switched off once a business account is chosen', () => {
    const { ws } = workspace();
    expect(adoptConnectors(ws, [BIZ_GMAIL, 'mcp__claude_ai_Canva'])).toEqual(['mcp__claude_ai_Canva']);
    syncPermissionsFromPolicy(ws);
    expect(JSON.parse(fs.readFileSync(agentSettingsPath(ws), 'utf8')).permissions.deny).toContain('mcp__claude_ai_Canva');
  });

  it('passes business look-ups only on private runs', () => {
    const { config, ws } = workspace();
    expect(privateAllowedTools(readPolicy(ws)).sort()).toEqual(
      [`${BIZ_DRIVE}__search_files`, `${BIZ_GMAIL}__get_thread`, `${BIZ_GMAIL}__search_threads`, `${BIZ_GMAIL}__create_draft`, `${STRIPE}__stripe_api_read`].sort()
    );
    const runner = new ClaudeCodeRunner(config);
    const base = { message: {} as never, recentHistory: [], historySearchHits: [] };
    const owner = runner.buildArgs({ ...base, trust: 'owner' });
    const group = runner.buildArgs({ ...base, trust: 'group' });
    expect(owner.slice(owner.indexOf('--allowedTools') + 1)).toContain(`${BIZ_GMAIL}__search_threads`);
    expect(owner.join(' ')).not.toContain('send_message');
    expect(owner.join(' ')).not.toContain(`${PERSONAL_GMAIL}__`);
    expect(group).not.toContain('--allowedTools');
  });
});

describe('asking only when it matters', () => {
  function setup() {
    const { config } = workspace();
    const db = new BondDatabase(':memory:');
    db.upsertSyncedGroup({ jid: GROUP, subject: 'Finance Ops', participantCount: 4 });
    db.updateGroupConfig(GROUP, { isActive: true, triggerMode: 'all_work', handle: 'finance' });
    const runtime = new RuntimeControlPlane(db);
    runtime.setDebounceMs(0);
    const sent: string[] = [];
    const transport: WhatsAppTransport = {
      getStatus: () => 'connected',
      getQrDataUrl: () => null,
      getOwnJid: () => '1@s.whatsapp.net',
      getTargetGroupJid: () => '',
      setTargetGroupJid: () => {},
      listGroups: async () => [],
      sendTyping: async () => {},
      sendTextMessage: async (_j, t) => {
        sent.push(t);
        return `w${sent.length}`;
      },
    };
    const outputs: AgentResult[] = [];
    const calls: AgentRunContext[] = [];
    const brain: AgentBrain = {
      run: async (ctx) => {
        calls.push(ctx);
        const o = outputs.shift();
        if (!o) throw new Error('no scripted output');
        return o;
      },
    };
    const orch = new AgentOrchestrator({
      config,
      db,
      transport,
      brain,
      runtimeState: runtime,
      getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
    });
    const out = (text: string | null, denied: string[] = []): AgentResult => ({
      should_reply: text !== null,
      group_reply: text,
      internal_notes: '',
      requires_approval: false,
      approval_reason: null,
      skill_used: null,
      confidence: 0.9,
      warnings: [],
      extracted_document: null,
      planned_actions: [],
      meta: { provider: 'claude', sessionId: 'sess', permissionRequests: denied.map((tool) => ({ tool, input: {} })) },
    });
    return { db, orch, outputs, calls, out, sent };
  }

  it('looks things up in a private chat without asking, but asks before sending', async () => {
    const { db, orch, outputs, calls, out } = setup();
    outputs.push(out(null, [`${BIZ_GMAIL}__list_labels`]), out('You have 3 unread invoices from Acme.'));
    const res = await orch.askAgent('Any invoices from Acme?');
    expect(res.replyText).toBe('You have 3 unread invoices from Acme.');
    expect(calls[1].resume?.allowTools).toEqual([`${BIZ_GMAIL}__list_labels`]);
    expect(db.listPermissionRequests('pending')).toHaveLength(0);
    // Learned: next time it is passed up front.
    expect(privateAllowedTools(readPolicy(orchWs(orch)))).toContain(`${BIZ_GMAIL}__list_labels`);

    outputs.push(out(null, [`${BIZ_GMAIL}__send_message`]));
    const send = await orch.askAgent('Email Acme that we paid');
    expect(send.action).toBe('permission_needed');
    expect(db.listPermissionRequests('pending')[0].tools[0].tool).toBe(`${BIZ_GMAIL}__send_message`);
  });

  it('asks before any look-up that a group member triggered', async () => {
    const { db, orch, outputs, out } = setup();
    outputs.push(out(null, [`${BIZ_GMAIL}__search_threads`]));
    await orch.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm1',
        remoteJid: GROUP,
        senderJid: '2@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        body: 'What did the bank email about the loan?',
        mediaType: 'text',
        timestampMs: Date.now(),
        quotedWaMessageId: null,
        isMentioned: true,
      }
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(db.listPermissionRequests('pending')).toHaveLength(1);
  });

  it('holds mentions while Claude is out, posts nothing, and drafts the answer after the reset', async () => {
    const { db, orch, outputs, out, sent } = setup();
    const limited: unknown[] = [];
    orch.on('agent_limited', (i) => limited.push(i));
    const brainErr = new Error("Claude CLI reported error: You've hit your 5-hour limit · resets 1:50am (Asia/Kolkata)");
    const deps = (orch as unknown as { deps: { brain: AgentBrain } }).deps;
    const realRun = deps.brain.run;
    deps.brain.run = async () => {
      throw brainErr;
    };
    const msg = (id: string, body: string) => ({
      waMessageId: id,
      remoteJid: GROUP,
      senderJid: '2@s.whatsapp.net',
      senderName: 'Sai',
      fromMe: false,
      body,
      mediaType: 'text' as const,
      timestampMs: Date.now(),
      quotedWaMessageId: null,
      isMentioned: true,
    });
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, msg('a', '@bond create an invoice for me'));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, msg('b', '@bond hello?'));
    await new Promise((r) => setTimeout(r, 40));
    expect(sent).toEqual([]); // nothing is posted in the group, not even a holding note
    expect(limited).toHaveLength(1);

    deps.brain.run = realRun;
    outputs.push(out('Sure — what amount and for which customer?'));
    await (orch as unknown as { answerHeldMessages: () => Promise<void> }).answerHeldMessages();
    await new Promise((r) => setTimeout(r, 40));
    expect(sent).toEqual([]);
    expect(db.listApprovals('pending').map((a) => a.draftReply)).toContain('Sure — what amount and for which customer?');
  });

  it('turns "always" into "once" for money', async () => {
    const { db, orch, outputs, out } = setup();
    outputs.push(out(null, [`${STRIPE}__stripe_api_write`]));
    await orch.askAgent('Refund Acme ₹5,000');
    const [req] = db.listPermissionRequests('pending');
    outputs.push(out('Refunded ₹5,000 to Acme.'));
    await orch.resolvePermission(req.id, 'allow_always');
    await new Promise((r) => setTimeout(r, 30));
    expect(listAllowedTools(orchWs(orch))).not.toContain(`${STRIPE}__stripe_api_write`);
  });
});

function orchWs(orch: AgentOrchestrator): string {
  return (orch as unknown as { deps: { config: { agentWorkspaceDir: string } } }).deps.config.agentWorkspaceDir;
}
