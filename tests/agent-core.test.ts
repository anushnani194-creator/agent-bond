import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeTool, listAllowedTools } from '../src/agent/agentSettings.js';
import { buildAgentPrompt, toStrictSchema, AGENT_OUTPUT_SCHEMA, type AgentBrain, type AgentResult, type AgentRunContext } from '../src/agent/brain.js';
import { ClaudeCodeRunner, parseClaudeCliJson } from '../src/agent/claudeRunner.js';
import { CodexRunner, threadIdFrom } from '../src/agent/codexRunner.js';
import { parseMcpList } from '../src/agent/connectors.js';
import { AgentOrchestrator, ownerAskedToSendDirectly } from '../src/agent/orchestrator.js';
import { triageGroupMessage } from '../src/agent/triage.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { ProviderBrain } from '../src/control/providerAdapter.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondScheduler, computeNextRunAt, matchesCronExpression } from '../src/scheduler/scheduler.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AppConfig } from '../src/types.js';
import type { IncomingNormalizedMessage, WhatsAppTransport } from '../src/whatsapp/gateway.js';

const GROUP = '120363000000000001@g.us';
const OWN = '919999999999@s.whatsapp.net';
const tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function reply(text: string | null, extra: Partial<AgentResult> = {}): AgentResult {
  return {
    should_reply: text !== null,
    group_reply: text,
    internal_notes: 'notes',
    requires_approval: false,
    approval_reason: null,
    skill_used: null,
    confidence: 0.9,
    warnings: [],
    extracted_document: null,
    planned_actions: [],
    ...extra,
  };
}

function setup(opts: { debounce?: number } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-core-'));
  tmpDirs.push(tmp);
  const config: AppConfig = loadConfig({
    SEND_TYPING_INDICATOR: 'false',
    ACK_DELAY_MS: '60000',
    DATA_DIR: path.join(tmp, 'data'),
    AGENT_WORKSPACE_DIR: path.join(tmp, 'workspace'),
    WEB_AUTH_TOKEN: 'test-token',
  });
  ensureWorkspaceInitialized(config);
  const db = new BondDatabase(':memory:');
  db.upsertSyncedGroup({ jid: GROUP, subject: 'Finance Ops', participantCount: 4 });
  db.updateGroupConfig(GROUP, { isActive: true, triggerMode: 'all_work', handle: 'finance' });
  const runtime = new RuntimeControlPlane(db);
  runtime.setDebounceMs(opts.debounce ?? 0);

  const sent: Array<{ jid: string; text: string }> = [];
  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => OWN,
    getTargetGroupJid: () => '',
    setTargetGroupJid: () => {},
    listGroups: async () => [],
    sendTyping: async () => {},
    sendTextMessage: async (jid, text) => {
      sent.push({ jid, text });
      return `out-${sent.length}`;
    },
  };

  const calls: AgentRunContext[] = [];
  const outputs: AgentResult[] = [];
  const brain: AgentBrain = {
    run: async (ctx) => {
      calls.push(ctx);
      const next = outputs.shift();
      if (!next) throw new Error('no scripted output');
      return next;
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
  let n = 0;
  const memberMsg = (body: string, extra: Partial<IncomingNormalizedMessage> = {}): IncomingNormalizedMessage => ({
    waMessageId: `in-${++n}`,
    remoteJid: GROUP,
    senderJid: '911111111111@s.whatsapp.net',
    senderName: 'Rahul',
    fromMe: false,
    body,
    mediaType: 'text',
    timestampMs: Date.now() + n,
    mentionedJids: [],
    quotedWaMessageId: null,
    quotedParticipantJid: null,
    isMentioned: false,
    isReplyToOwner: false,
    attachment: null,
    ...extra,
  });
  return { config, db, runtime, orch, sent, calls, outputs, memberMsg };
}

describe('triage, prompt and CLI parsing', () => {
  it('skips casual chatter but passes work messages and media through', () => {
    expect(triageGroupMessage({ mediaType: 'text', body: 'ok thanks', transcript: null }).invokeClaude).toBe(false);
    expect(triageGroupMessage({ mediaType: 'text', body: 'Can you send the GST invoice for March?', transcript: null }).invokeClaude).toBe(true);
    expect(triageGroupMessage({ mediaType: 'pdf', body: '', transcript: null }).invokeClaude).toBe(true);
  });

  it('reads the answer, session id and refused tools from `claude -p` JSON', () => {
    const out = parseClaudeCliJson(
      JSON.stringify({
        type: 'result',
        is_error: false,
        session_id: 'sess-1',
        permission_denials: [{ tool_name: 'mcp__claude_ai_Gmail__send_message', tool_use_id: 't1', tool_input: { to: 'a@b.c' } }],
        structured_output: { should_reply: true, group_reply: 'Hi', internal_notes: '', requires_approval: false, confidence: 0.9, warnings: [] },
      })
    );
    expect(out.group_reply).toBe('Hi');
    expect(out.meta).toEqual({
      provider: 'claude',
      sessionId: 'sess-1',
      permissionRequests: [{ tool: 'mcp__claude_ai_Gmail__send_message', input: { to: 'a@b.c' } }],
    });
  });

  it('runs Claude with its own settings file and resumes a session with the approved tool', () => {
    const { config } = setup();
    const runner = new ClaudeCodeRunner(config, () => 'opus');
    const base = { message: {} as never, recentHistory: [], historySearchHits: [] };
    const args = runner.buildArgs(base);
    expect(args).toContain('dontAsk');
    expect(args).not.toContain('--strict-mcp-config');
    expect(args[args.indexOf('--settings') + 1]).toBe(path.join(config.agentWorkspaceDir, '.claude', 'settings.json'));
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
    const resumed = runner.buildArgs({ ...base, resume: { provider: 'claude', sessionId: 's9', allowTools: ['Write'], note: 'go' } });
    expect(resumed.slice(resumed.indexOf('--resume'))).toEqual(['--resume', 's9', '--allowedTools', 'Write', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit']);
  });

  it('runs Codex read-only with a strict output schema and reads its thread id', () => {
    const { config } = setup();
    const args = new CodexRunner(config, () => 'gpt-5').buildArgs('/s.json', '/o.json');
    expect(args.slice(0, 5)).toEqual(['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only']);
    expect(args).toEqual(expect.arrayContaining(['--output-schema', '/s.json', '-o', '/o.json', '-m', 'gpt-5', '-C', config.agentWorkspaceDir]));
    expect(args[args.length - 1]).toBe('-');
    const strict = toStrictSchema(AGENT_OUTPUT_SCHEMA) as { required: string[]; additionalProperties: boolean; properties: Record<string, { type: unknown }> };
    expect(strict.additionalProperties).toBe(false);
    expect(strict.required).toContain('group_reply');
    expect(strict.properties['skill_used'].type).toEqual(['string', 'null']);
    expect(threadIdFrom('{"type":"thread.started","thread_id":"th-1"}\n{"type":"turn.started"}')).toBe('th-1');
  });

  it('tells the agent to always answer when directly addressed', () => {
    const msg = { senderName: 'Eshwar', mediaType: 'text', body: 'hi', transcript: null, attachmentPath: null, groupJid: GROUP } as never;
    expect(buildAgentPrompt({ message: msg, recentHistory: [], historySearchHits: [], directlyAddressed: true })).toContain('YOU WERE DIRECTLY ADDRESSED');
    expect(buildAgentPrompt({ message: msg, recentHistory: [], historySearchHits: [] })).not.toContain('YOU WERE DIRECTLY ADDRESSED');
  });

  it('parses `claude mcp list` into connectors and labels tool ids', () => {
    const items = parseMcpList(
      [
        'Checking MCP server health…',
        '',
        'claude.ai Gmail: https://gmail.mcp.example - ✔ Connected',
        'claude.ai Google Calendar: https://cal.mcp.example - ✔ Connected',
        'stripe: npx -y @stripe/mcp - ✗ Failed to connect',
      ].join('\n')
    );
    expect(items.map((i) => [i.label, i.toolPrefix, i.status])).toEqual([
      ['Gmail', 'mcp__claude_ai_Gmail', 'connected'],
      ['Google Calendar', 'mcp__claude_ai_Google_Calendar', 'connected'],
      ['stripe', 'mcp__stripe', 'failed'],
    ]);
    expect(describeTool('mcp__claude_ai_Google_Calendar__create_event')).toBe('Google Calendar · create event');
    expect(describeTool('Write')).toBe('Create files');
    expect(describeTool('Bash(npm test:*)')).toBe('Run "npm test:*"');
  });
});

describe('workspace shared by both CLIs', () => {
  it('makes AGENTS.md the instructions, links skills for Claude, and writes default permissions', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-ws-'));
    tmpDirs.push(tmp);
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(ws, '.claude', 'skills', 'quotes'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.claude', 'skills', 'quotes', 'SKILL.md'), '---\nname: quotes\ndescription: Make quotes\n---\n');
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), '# My rules\nBe kind.\n');
    const config = loadConfig({ DATA_DIR: path.join(tmp, 'data'), AGENT_WORKSPACE_DIR: ws, WEB_AUTH_TOKEN: 't' });
    ensureWorkspaceInitialized(config);
    ensureWorkspaceInitialized(config); // idempotent

    expect(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8')).toContain('Be kind.');
    expect(fs.readFileSync(path.join(ws, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
    expect(fs.existsSync(path.join(ws, '.agents', 'skills', 'quotes', 'SKILL.md'))).toBe(true);
    expect(fs.lstatSync(path.join(ws, '.claude', 'skills')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(ws, '.claude', 'skills', 'quotes', 'SKILL.md'))).toBe(true);
    expect(listAllowedTools(ws)).toEqual(expect.arrayContaining(['Read', 'Skill']));
  });
});

describe('group replies', () => {
  it('turns a mention of the Owner into a draft, posts nothing on its own, and posts it once approved (with edits)', async () => {
    const { db, orch, sent, outputs, memberMsg } = setup();

    outputs.push(reply('Invoice logged ✅'));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@Owner please log the Figma invoice for March', { isMentioned: true }));
    expect(sent).toEqual([]); // never posted without the Owner
    const [first] = db.listApprovals('pending');
    expect(first.draftReply).toBe('Invoice logged ✅');
    expect(JSON.parse(first.reasonsJson)).toEqual(['Rahul mentioned you']);

    outputs.push(reply('Paying ₹80,000 to Acme today.', { requires_approval: true, approval_reason: 'Payment commitment' }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('Can we pay the Acme invoice of 80000 today?', { isReplyToOwner: true }));
    expect(sent).toEqual([]);
    const second = db.listApprovals('pending').find((a) => a.id !== first.id)!;
    expect(JSON.parse(second.reasonsJson)).toEqual(['Rahul mentioned you', 'Payment commitment']);

    await orch.resolveApproval(second.id, 'approve_send', { editedReply: 'Paying Acme tomorrow.' });
    expect(sent).toEqual([{ jid: GROUP, text: 'Paying Acme tomorrow.' }]);
  });

  it('saves every message but only drafts when the Owner is tagged or replied to — and not while paused', async () => {
    const { db, runtime, orch, sent, calls, outputs, memberMsg } = setup();
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('ok 👍'));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('Who has the March bank statement?'));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@bond hi')); // typing "@bond" is not a tag of the Owner
    expect(calls).toHaveLength(0);

    outputs.push(reply('Hey! 👋'));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@Owner hi', { isMentioned: true }));
    expect(calls[0].directlyAddressed).toBe(true);
    expect(db.listApprovals('pending')[0].draftReply).toBe('Hey! 👋');
    expect(sent).toEqual([]);

    runtime.setMasterPaused(true);
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@Owner are you there?', { isMentioned: true }));
    expect(calls).toHaveLength(1);
    expect(db.getRecentMessages(GROUP, 10).length).toBeGreaterThanOrEqual(5); // all still saved
  });

  it('bundles a mention and the same sender\'s quick follow-up into one draft', async () => {
    const { orch, calls, outputs, memberMsg } = setup({ debounce: 5000 });
    outputs.push(reply('On it'));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@Owner need the invoice', { isMentioned: true }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('for March please'));
    await orch.flushAllBursts();
    expect(calls).toHaveLength(1);
    expect(calls[0].message.body).toBe('@Owner need the invoice\nfor March please');
  });
});

describe('CLI permission requests → Needs me → resume', () => {
  it('asks the Owner when the CLI refuses a tool, then resumes the same session with it allowed', async () => {
    const { config, db, orch, sent, calls, outputs, memberMsg } = setup();
    outputs.push(
      reply("I couldn't check Gmail.", {
        meta: { provider: 'claude', sessionId: 'sess-42', permissionRequests: [{ tool: 'mcp__claude_ai_Gmail__create_draft', input: { q: 'Acme' } }] },
      })
    );
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@Owner did Acme email the contract yet?', { isMentioned: true }));

    // The "couldn't" answer is never sent — and nothing else is posted while the Owner decides.
    expect(sent).toEqual([]);
    const [req] = db.listPermissionRequests('pending');
    expect(req).toMatchObject({ provider: 'claude', sessionId: 'sess-42', origin: 'group', groupJid: GROUP });

    outputs.push(reply('Yes — Acme sent it this morning.', { meta: { provider: 'claude', sessionId: 'sess-42', permissionRequests: [] } }));
    await orch.resolvePermission(req.id, 'allow_always');

    expect(calls[1].resume).toMatchObject({ provider: 'claude', sessionId: 'sess-42', allowTools: ['mcp__claude_ai_Gmail__create_draft'] });
    expect(sent).toEqual([]); // the finished answer is a draft for the Owner
    expect(db.listApprovals('pending')[0].draftReply).toBe('Yes — Acme sent it this morning.');
    expect(listAllowedTools(config.agentWorkspaceDir)).toContain('mcp__claude_ai_Gmail__create_draft');
    expect(db.getPermissionRequest(req.id)?.status).toBe('allowed');
    await expect(orch.resolvePermission(req.id, 'deny')).rejects.toThrow(/already answered/);
  });

  it('continues without the tool when the Owner declines', async () => {
    const { config, db, orch, calls, outputs, memberMsg } = setup();
    outputs.push(reply(null, { meta: { provider: 'claude', sessionId: 's1', permissionRequests: [{ tool: 'Write', input: { file_path: 'x' } }] } }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, memberMsg('@Owner please save this vendor in memory', { isMentioned: true }));
    const [req] = db.listPermissionRequests('pending');
    outputs.push(reply('The Owner will update that.'));
    await orch.resolvePermission(req.id, 'deny');
    expect(calls[1].resume).toMatchObject({ allowTools: [] });
    expect(calls[1].resume?.note).toMatch(/declined/);
    expect(listAllowedTools(config.agentWorkspaceDir)).not.toContain('Write');
  });
});

describe("the Owner's web chat", () => {
  it('answers private questions with the CLI and asks for permission in the chat when needed', async () => {
    const { db, orch, calls, outputs } = setup();
    outputs.push(reply('You have 2 unpaid invoices.'));
    const res = await orch.handleOwnerCommand('How many unpaid invoices do we have?');
    expect(res).toMatchObject({ ok: true, action: 'answer', replyText: 'You have 2 unpaid invoices.' });
    expect(calls[0].ownerChat?.question).toBe('How many unpaid invoices do we have?');
    expect(calls[0].ownerChat?.activeGroups).toEqual(['Finance Ops (@finance)']);

    outputs.push(reply(null, { meta: { provider: 'claude', sessionId: 's7', permissionRequests: [{ tool: 'Write', input: {} }] } }));
    const ask = await orch.handleOwnerCommand('Check my Gmail for the Acme contract');
    expect(ask.action).toBe('permission_needed');
    expect(ask.replyText).toMatch(/Create files/);

    outputs.push(reply('Found it: "Acme MSA v3", received today.'));
    await orch.resolvePermission(ask.permissionRequestId!, 'allow_once');
    expect(db.listOwnerChat(10).at(-1)?.text).toBe('Found it: "Acme MSA v3", received today.');
  });

  it('drafts @group messages for review and sends `exact:` text as typed', async () => {
    const { db, orch, sent, outputs } = setup();
    outputs.push(reply('Hi team, please send March invoices by Friday 🙏'));
    const draft = await orch.handleOwnerCommand('@finance ask them for March invoices by Friday');
    expect(draft.action).toBe('group_preview');
    expect(sent).toHaveLength(0);
    await orch.resolveApproval(draft.approvalId!, 'approve_send');
    expect(sent[0].text).toBe('Hi team, please send March invoices by Friday 🙏');

    const exact = await orch.handleOwnerCommand('@finance exact: Office closed tomorrow');
    expect(exact.action).toBe('group_exact_sent');
    expect(sent[1].text).toBe('Office closed tomorrow');

    db.upsertSyncedGroup({ jid: '1203@g.us', subject: 'Family', participantCount: 5 });
    expect((await orch.handleOwnerCommand('@family hello')).action).toBe('inactive_group');
  });

  it('drafts a group message from plain words (no @) for a one-tap OK', async () => {
    const { db, orch, sent, outputs } = setup();
    outputs.push(reply('Ready for Finance Ops.', { group_messages: [{ group: 'finance', message: 'Rent for December is paid ✅' }] }));
    const res = await orch.handleOwnerCommand('tell the finance ops group that rent is paid');
    expect(res).toMatchObject({ ok: true, action: 'group_preview', targetJid: GROUP });
    expect(sent).toHaveLength(0); // never posted before the Owner says ok
    expect(db.getApprovalById(res.approvalId!)?.draftReply).toBe('Rent for December is paid ✅');
    await orch.resolveApproval(res.approvalId!, 'approve_send');
    expect(sent[0]).toMatchObject({ jid: GROUP, text: 'Rent for December is paid ✅' });

    // A group it can't find: nothing is drafted and the Owner is told.
    outputs.push(reply('Sure.', { group_messages: [{ group: 'nonexistent', message: 'hi' }] }));
    const missing = await orch.handleOwnerCommand('message the nonexistent group hi');
    expect(missing.ok).toBe(false);
    expect(missing.replyText).toMatch(/couldn't find an active group called "nonexistent"/);
    expect(db.listApprovals('pending')).toHaveLength(0);
  });

  it('posts straight away only when the Owner explicitly says so', async () => {
    const { db, orch, sent, outputs } = setup();
    // The agent wants to send now, but the Owner never said so: still a draft.
    outputs.push(reply('Ready.', { group_messages: [{ group: 'finance', message: 'Pay the vendor directly please', send_now: true }] }));
    const held = await orch.handleOwnerCommand('tell finance to pay the vendor directly');
    expect(held.action).toBe('group_preview');
    expect(sent).toHaveLength(0);

    outputs.push(reply('Sent.', { group_messages: [{ group: 'finance', message: 'Office is closed tomorrow', send_now: true }] }));
    const direct = await orch.handleOwnerCommand('send it directly to finance: office is closed tomorrow');
    expect(direct).toMatchObject({ ok: true, action: 'group_exact_sent', replyText: 'Sent to Finance Ops.' });
    expect(sent[0]).toMatchObject({ jid: GROUP, text: 'Office is closed tomorrow' });
    expect(db.listApprovals('pending')).toHaveLength(1); // only the first, held one
  });

  it('recognises explicit "send directly" wording, not the word inside the message', () => {
    for (const t of ['send it directly to finance', 'post in team finance without asking me', 'message them right away, no need to confirm', "don't show me, just post it", 'skip the draft and tell them'])
      expect(ownerAskedToSendDirectly(t)).toBe(true);
    for (const t of ['tell finance to pay the vendor directly', 'ask them to pay immediately', 'message team finance that rent is paid', 'just send them the invoice'])
      expect(ownerAskedToSendDirectly(t)).toBe(false);
  });
});

describe('schedules', () => {
  it('computes next runs and runs due jobs for a group', async () => {
    expect(matchesCronExpression('*/15 9-18 * * 1-5', new Date(2026, 11, 14, 9, 30))).toBe(true);
    const next = new Date(computeNextRunAt({ cadence: 'daily', scheduleExpr: '09:00', runAtIso: null }, new Date(2026, 11, 14, 10, 0))!);
    expect([next.getDate(), next.getHours()]).toEqual([15, 9]);

    const { db, runtime, orch, sent, outputs } = setup();
    const job = db.createScheduledJob({
      name: 'Morning nudge',
      groupJid: GROUP,
      cadence: 'daily',
      scheduleExpr: '09:00',
      runAtIso: null,
      timezone: 'Asia/Kolkata',
      prompt: 'Remind everyone to upload receipts',
      skillName: null,
      deliveryMode: 'direct_send',
      runDuringSleep: false,
      enabled: true,
      nextRunAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const scheduler = new BondScheduler(db, runtime, { executeScheduledJob: (j) => orch.executeScheduledJob(j) });
    outputs.push(reply('Morning! Please upload your receipts 🧾'));
    const res = await scheduler.tick();
    expect(res.executedIds).toEqual([job.id]);
    expect(sent[0].text).toBe('Morning! Please upload your receipts 🧾');

    runtime.setMasterPaused(true);
    expect((await scheduler.tick()).skippedReason).toBe('master_paused');
  });

  it('posts group-less schedules to the Owner chat', async () => {
    const { db, orch, outputs } = setup();
    outputs.push(reply('Today: 3 new invoices, 1 waiting for you.'));
    const job = db.createScheduledJob({
      name: 'Daily summary',
      groupJid: '',
      cadence: 'daily',
      scheduleExpr: '20:00',
      runAtIso: null,
      timezone: 'Asia/Kolkata',
      prompt: 'Summarise today across my groups',
      skillName: null,
      deliveryMode: 'direct_send',
      runDuringSleep: false,
      enabled: true,
      nextRunAt: null,
    });
    await orch.executeScheduledJob(job);
    expect(db.listOwnerChat(5).map((c) => c.role)).toEqual(['owner', 'agent']);
    expect(db.listOwnerChat(5)[1].text).toBe('Today: 3 new invoices, 1 waiting for you.');
  });
});

describe('Claude or Codex', () => {
  it('uses the chosen CLI, falls back on a usage limit when allowed, and resumes with the same CLI', async () => {
    const db = new BondDatabase(':memory:');
    const runtime = new RuntimeControlPlane(db);
    const used: string[] = [];
    const make = (name: 'claude' | 'codex', fail = false): AgentBrain => ({
      run: async () => {
        used.push(name);
        if (fail) throw new Error('Claude usage limit reached (5-hour)');
        return reply(name);
      },
    });
    const ctx = { message: {} as never, recentHistory: [], historySearchHits: [] };

    const brain = new ProviderBrain({ claude: make('claude', true), codex: make('codex') }, runtime);
    await expect(brain.run(ctx)).rejects.toThrow(/usage limit/);

    runtime.setFallbackEnabled(true);
    const brain2 = new ProviderBrain({ claude: make('claude', true), codex: make('codex') }, new RuntimeControlPlane(db));
    expect((await brain2.run(ctx)).group_reply).toBe('codex');

    const fresh = new RuntimeControlPlane(new BondDatabase(':memory:'));
    fresh.setProvider('codex');
    expect((await new ProviderBrain({ claude: make('claude'), codex: make('codex') }, fresh).run(ctx)).group_reply).toBe('codex');
    const resumed = await new ProviderBrain({ claude: make('claude'), codex: make('codex') }, fresh).run({
      ...ctx,
      resume: { provider: 'claude', sessionId: 's', allowTools: [], note: '' },
    });
    expect(resumed.group_reply).toBe('claude');
  });
});
