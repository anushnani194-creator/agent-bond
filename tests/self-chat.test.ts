import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listAllowedTools } from '../src/agent/agentSettings.js';
import type { AgentBrain, AgentResult, AgentRunContext } from '../src/agent/brain.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import { classifyIncomingMessage, type IncomingNormalizedMessage, type WhatsAppTransport } from '../src/whatsapp/gateway.js';
import { SelfChatDesk, toWhatsAppText } from '../src/whatsapp/selfChat.js';

const GROUP = '120363000000000001@g.us';
const OWN = '919999999999@s.whatsapp.net';
const OWN_LID = '123456789@lid';
const tmpDirs: string[] = [];
const desks: SelfChatDesk[] = [];
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  for (const d of desks.splice(0)) d.stop();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function out(text: string | null, extra: Partial<AgentResult> = {}): AgentResult {
  return {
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
    ...extra,
  };
}

function setup(opts: { graceMs?: number; enabled?: boolean; batchWindowMs?: number } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-self-'));
  tmpDirs.push(tmp);
  const config = loadConfig({
    SEND_TYPING_INDICATOR: 'false',
    ACK_DELAY_MS: '600000',
    DATA_DIR: path.join(tmp, 'data'),
    AGENT_WORKSPACE_DIR: path.join(tmp, 'ws'),
    WEB_AUTH_TOKEN: 't',
  });
  ensureWorkspaceInitialized(config);
  const db = new BondDatabase(':memory:');
  db.upsertSyncedGroup({ jid: GROUP, subject: 'Finance Ops', participantCount: 4 });
  db.updateGroupConfig(GROUP, { isActive: true, triggerMode: 'all_work', handle: 'finance' });
  const runtime = new RuntimeControlPlane(db);
  runtime.setDebounceMs(0);
  runtime.setWhatsAppAskGraceMs(opts.graceMs ?? 0);
  if (opts.enabled === false) runtime.setWhatsAppAskEnabled(false);

  const group: string[] = [];
  const self: Array<{ id: string; text: string; quoted?: string }> = [];
  const edits: Array<{ id: string; text: string }> = [];
  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => OWN,
    getTargetGroupJid: () => '',
    setTargetGroupJid: () => {},
    listGroups: async () => [],
    sendTyping: async () => {},
    sendTextMessage: async (_jid, text) => {
      group.push(text);
      return `g-${group.length}`;
    },
    sendSelfMessage: async (text, o) => {
      const id = `s-${self.length + 1}`;
      self.push({ id, text, quoted: o?.quotedWaMessageId });
      return id;
    },
    editSelfMessage: async (id, text) => {
      edits.push({ id, text });
      return true;
    },
  };
  const outputs: AgentResult[] = [];
  const calls: AgentRunContext[] = [];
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
  const desk = new SelfChatDesk({ db, transport, orchestrator: orch, runtime, batchWindowMs: opts.batchWindowMs ?? 0 });
  desk.start();
  desks.push(desk);

  let n = 0;
  const member = (body: string): IncomingNormalizedMessage => ({
    waMessageId: `in-${++n}`,
    remoteJid: GROUP,
    senderJid: '911111111111@s.whatsapp.net',
    senderName: 'Rahul',
    fromMe: false,
    body,
    mediaType: 'text',
    timestampMs: Date.now() + n,
    quotedWaMessageId: null,
    isMentioned: true, // a member tags the Owner → a draft for the Owner
  });
  /** The Owner typing in their own "Message yourself" chat. */
  const mine = (body: string, quoted: string | null = null): IncomingNormalizedMessage => ({
    waMessageId: `me-${++n}`,
    remoteJid: OWN,
    senderJid: OWN,
    senderName: 'Owner',
    fromMe: true,
    body,
    mediaType: 'text',
    timestampMs: Date.now() + n,
    quotedWaMessageId: quoted,
  });
  const askForApproval = async () => {
    outputs.push(out('Paying ₹80,000 to Acme today.', { requires_approval: true, approval_reason: 'Payment commitment' }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, member('Can we pay the Acme invoice of 80000 today?'));
  };
  return { config, db, runtime, orch, desk, group, self, edits, outputs, calls, member, mine, askForApproval };
}

describe('defaults', () => {
  it('asks on WhatsApp right away and bundles 6 s of rapid messages when nothing is saved', () => {
    const rt = new RuntimeControlPlane(new BondDatabase(':memory:'));
    expect([rt.isWhatsAppAskEnabled(), rt.getWhatsAppAskGraceMs(), rt.getDebounceMs()]).toEqual([true, 0, 6000]);
    rt.setWhatsAppAskGraceMs(60_000);
    expect(rt.getWhatsAppAskGraceMs()).toBe(60_000);
  });
});

describe('WhatsApp formatting', () => {
  it('turns the CLI’s Markdown into WhatsApp style', () => {
    expect(toWhatsAppText('## Unpaid\n- **Acme** ₹80,000\n- [Invoice](https://x.y/1)')).toBe('*Unpaid*\n• *Acme* ₹80,000\n• Invoice (https://x.y/1)');
  });
});

describe('routing the self-chat', () => {
  it('treats only my own self-chat as a control chat, never other DMs or the agent’s own notices', () => {
    const base = { waMessageId: 'x', targetGroupJid: '', ownJids: [OWN, OWN_LID], sentMessageIds: new Set<string>() };
    expect(classifyIncomingMessage({ ...base, remoteJid: OWN, fromMe: true, body: '@bond hi' }).kind).toBe('owner_self_chat');
    expect(classifyIncomingMessage({ ...base, remoteJid: OWN_LID, fromMe: true, body: 'note' }).kind).toBe('owner_self_chat');
    expect(classifyIncomingMessage({ ...base, remoteJid: OWN, fromMe: true, body: '🤖 #3 · Finance Ops' }).kind).toBe('ignored');
    expect(classifyIncomingMessage({ ...base, remoteJid: '918888888888@s.whatsapp.net', fromMe: false, body: '@bond hi' }).kind).toBe('ignored');
    expect(classifyIncomingMessage({ ...base, remoteJid: '918888888888@s.whatsapp.net', fromMe: true, body: '@bond hi' }).kind).toBe('ignored');
  });
});

describe('asking the Owner on WhatsApp', () => {
  it('sends a numbered reply draft, and "12 ok" sends it to the group', async () => {
    const { db, desk, group, self, mine, askForApproval } = setup();
    await askForApproval();
    await settle();
    expect(self).toHaveLength(1);
    const [notice] = db.listOpenSelfChatNotices();
    expect(self[0].text).toContain(`#${notice.id} · Finance Ops`);
    expect(self[0].text).toContain('Rahul: “Can we pay the Acme invoice');
    expect(self[0].text).toContain('Paying ₹80,000 to Acme today.');
    expect(self[0].text).toContain('Payment commitment');

    await desk.handleIncoming(mine(`${notice.id} ok`));
    expect(group.at(-1)).toBe('Paying ₹80,000 to Acme today.');
    expect(self.at(-1)?.text).toBe(`🤖 #${notice.id} ✓ Sent to Finance Ops`);
    await desk.handleIncoming(mine(`${notice.id} ok`));
    expect(self.at(-1)?.text).toMatch(/already handled/);
  });

  it('✏️ Edit: shows the draft to copy, then posts my next message instead (or keeps it on "cancel")', async () => {
    const { db, desk, group, self, mine, askForApproval } = setup();
    await askForApproval();
    await settle();
    const [notice] = db.listOpenSelfChatNotices();
    await desk.handleIncoming(mine('edit', self[0].id)); // same as tapping ✏️ Edit in the poll
    expect(self.at(-2)?.text).toMatch(new RegExp(`Send me the new text for #${notice.id}.*Finance Ops`));
    expect(self.at(-1)?.text).toBe('Paying ₹80,000 to Acme today.'); // the draft alone, easy to copy
    expect(group).toHaveLength(0);

    await desk.handleIncoming(mine('Paying Acme ₹80,000 on Monday.'));
    expect(group.at(-1)).toBe('Paying Acme ₹80,000 on Monday.');
    expect(db.getApprovalById(notice.refId)?.status).toBe('approved_sent');

    await askForApproval();
    await settle();
    await desk.handleIncoming(mine('edit', self.at(-1)!.id));
    await desk.handleIncoming(mine('cancel'));
    expect(self.at(-1)?.text).toMatch(/unchanged and still waiting/);
    expect(db.listApprovals('pending')).toHaveLength(1);
  });

  it('understands swipe-replies: "no" skips, "edit …" sends my own text', async () => {
    const { db, desk, group, self, mine, askForApproval } = setup();
    await askForApproval();
    await settle();
    await desk.handleIncoming(mine('no', self[0].id));
    expect(db.listApprovals('rejected')).toHaveLength(1);

    await askForApproval();
    await settle();
    const before = group.length;
    await desk.handleIncoming(mine('edit Paying Acme tomorrow after the GST check.', self.at(-1)!.id));
    expect(group.slice(before)).toEqual(['Paying Acme tomorrow after the GST check.']);

    await askForApproval();
    await settle();
    await desk.handleIncoming(mine('maybe later?', self.at(-1)!.id));
    expect(self.at(-1)?.text).toMatch(/reply \*ok\* to send/);
  });

  it('does not ping WhatsApp when I handle it in the app during the grace time', async () => {
    const { db, orch, self, askForApproval } = setup({ graceMs: 150 });
    await askForApproval();
    const [a] = db.listApprovals('pending');
    await orch.resolveApproval(a.id, 'approve_send');
    await settle(250);
    expect(self).toHaveLength(0);
  });

  it('edits the WhatsApp message when I handle the item in the app afterwards', async () => {
    const { db, orch, self, edits, askForApproval } = setup();
    await askForApproval();
    await settle();
    const [a] = db.listApprovals('pending');
    await orch.resolveApproval(a.id, 'reject');
    await settle();
    expect(edits).toHaveLength(1);
    expect(edits[0].id).toBe(self[0].id);
    expect(edits[0].text).toContain('✕ Not sent — handled in the app');
    expect(edits[0].text).not.toContain('↩️');
  });

  it('bundles a burst of items into one message', async () => {
    const { db, desk, self, askForApproval, mine: mineMsg } = setup({ graceMs: 100, batchWindowMs: 80 });
    for (let i = 0; i < 4; i++) await askForApproval();
    await settle(300);
    expect(self).toHaveLength(1);
    expect(self[0].text).toContain('4 things need you');
    const ids = db.listOpenSelfChatNotices().map((n) => n.id);
    expect(ids).toHaveLength(4);
    // "12" alone shows that item in full so it can be answered by swipe-reply.
    await desk.handleIncoming({ ...mineMsg(`${ids[2]}`) });
    expect(self.at(-1)?.text).toContain(`#${ids[2]} · Finance Ops`);
    await desk.handleIncoming(mineMsg('ok', self.at(-1)!.id));
    expect(db.listApprovals('pending')).toHaveLength(3);
  });

  it('stays silent when switched off', async () => {
    const { self, askForApproval } = setup({ enabled: false });
    await askForApproval();
    await settle();
    expect(self).toHaveLength(0);
  });
});

describe('permissions on WhatsApp', () => {
  it('"always" allows the tool for good and the agent finishes the group reply', async () => {
    const { config, db, desk, group, self, outputs, calls, member, mine, orch } = setup();
    outputs.push(out(null, { meta: { provider: 'claude', sessionId: 'sess-1', permissionRequests: [{ tool: 'mcp__claude_ai_Gmail__search_threads', input: { query: 'Acme' } }] } }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, member('Did Acme email the contract yet?'));
    await settle();
    const notice = self.find((m) => m.text.includes('Permission'))!;
    expect(notice.text).toContain('I want to use *Gmail · search threads*');
    expect(notice.text).toContain('_query:_ Acme');

    outputs.push(out('Yes — Acme sent it this morning.'));
    await desk.handleIncoming(mine('always', notice.id));
    await settle();
    expect(calls[1].resume?.allowTools).toEqual(['mcp__claude_ai_Gmail__search_threads']);
    expect(group).toEqual([]); // the finished answer is a draft for the Owner, not posted
    expect(db.listApprovals('pending')[0].draftReply).toBe('Yes — Acme sent it this morning.');
    expect(listAllowedTools(config.agentWorkspaceDir)).toContain('mcp__claude_ai_Gmail__search_threads');
    expect(db.listPermissionRequests('pending')).toHaveLength(0);
  });
});

describe('@bond in my self-chat', () => {
  it('sends everything I type there to the agent — no # needed — and keeps it in the app chat', async () => {
    const { db, desk, self, outputs, calls, mine } = setup();
    outputs.push(out('You have 2 unpaid invoices: Acme and Figma.'));
    const q = mine('how many unpaid invoices do we have?');
    await desk.handleIncoming(q);
    expect(calls[0].ownerChat?.question).toBe('how many unpaid invoices do we have?');
    expect(self.at(-1)).toMatchObject({ text: '🤖 You have 2 unpaid invoices: Acme and Figma.', quoted: q.waMessageId });
    expect(db.listOwnerChat(10).map((c) => [c.role, (c.meta as { source?: string }).source])).toEqual([
      ['owner', 'whatsapp'],
      ['agent', 'whatsapp'],
    ]);

    outputs.push(out('Noted.'));
    await desk.handleIncoming(mine('@bond remember Acme pays late')); // an old-habit @bond still works
    expect(calls[1].ownerChat?.question).toBe('remember Acme pays late');
  });

  it('asks permission right away and brings the answer back to WhatsApp', async () => {
    const { desk, self, outputs, mine } = setup({ graceMs: 600_000 });
    outputs.push(out(null, { meta: { provider: 'claude', sessionId: 's7', permissionRequests: [{ tool: 'Write', input: {} }] } }));
    await desk.handleIncoming(mine('@bond what did Acme email me today?'));
    expect(self.at(-1)?.text).toContain('Permission');

    outputs.push(out('Acme sent “MSA v3” at 9:12.'));
    await desk.handleIncoming(mine('yes', self.at(-1)!.id));
    await settle();
    expect(self.at(-1)?.text).toBe('🤖 Acme sent “MSA v3” at 9:12.');
  });

  it('treats "@bond yes" (or a bare "yes") as the answer to the waiting question, not a new question', async () => {
    const { db, desk, self, outputs, calls, mine } = setup({ graceMs: 600_000 });
    outputs.push(out(null, { meta: { provider: 'claude', sessionId: 's8', permissionRequests: [{ tool: 'Write', input: { title: 'Invoice INV-001' } }] } }));
    await desk.handleIncoming(mine('@bond confirm'));
    expect(self.at(-1)?.text).toContain('I want to use *Create files*');

    outputs.push(out('Saved “Invoice INV-001” in Drive.'));
    await desk.handleIncoming(mine('@bond yes'));
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1].resume?.sessionId).toBe('s8');
    expect(db.listPermissionRequests('pending')).toHaveLength(0);
    expect(self.at(-1)?.text).toBe('🤖 Saved “Invoice INV-001” in Drive.');
    // Nothing waiting any more: "yes" is just a message to the agent again.
    outputs.push(out('👍'));
    await desk.handleIncoming(mine('yes'));
    expect(calls).toHaveLength(3);
  });

  it('"# question" talks to the agent, "#12 ok" stays a code, and swipe-replying to an answer asks a follow-up', async () => {
    const { desk, self, outputs, calls, mine, askForApproval, db, group } = setup();
    outputs.push(out('2 unpaid: Acme and Figma.'));
    await desk.handleIncoming(mine('# unpaid invoices?'));
    expect(calls[0].ownerChat?.question).toBe('unpaid invoices?');
    const answer = self.at(-1)!;

    outputs.push(out('Acme: ₹80,000, due Friday.'));
    await desk.handleIncoming(mine('how much is acme?', answer.id));
    expect(calls[1].ownerChat?.question).toBe('how much is acme?');
    expect(self.at(-1)?.text).toBe('🤖 Acme: ₹80,000, due Friday.');

    await askForApproval();
    await settle();
    const [n] = db.listOpenSelfChatNotices();
    await desk.handleIncoming(mine(`#${n.id} ok`));
    expect(group.at(-1)).toBe('Paying ₹80,000 to Acme today.');
  });

  it('drafts @group messages for my OK, then sends on "ok"', async () => {
    const { desk, group, self, outputs, mine } = setup({ graceMs: 600_000 });
    outputs.push(out('Hi team, please share March invoices by Friday 🙏'));
    await desk.handleIncoming(mine('@bond @finance ask for March invoices by Friday'));
    expect(self.at(-1)?.text).toContain('Draft for the group:');
    expect(group).toHaveLength(0);
    await desk.handleIncoming(mine('ok', self.at(-1)!.id));
    expect(group).toEqual(['Hi team, please share March invoices by Friday 🙏']);
  });
});
