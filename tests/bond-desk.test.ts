import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentResult, AgentRunContext } from '../src/agent/brain.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AppConfig, PreflightReport } from '../src/types.js';
import { ControlCenterServer } from '../src/web/server.js';
import { classifyIncomingMessage, type IncomingNormalizedMessage, type WhatsAppTransport } from '../src/whatsapp/gateway.js';
import { OWNER_DESK_SETTING, SelfChatDesk } from '../src/whatsapp/selfChat.js';

const GROUP = '120363000000000001@g.us';
const DESK = '120363000000000099@g.us';
const OWN = '919999999999@s.whatsapp.net';
const tmpDirs: string[] = [];
const desks: SelfChatDesk[] = [];
const servers: ControlCenterServer[] = [];
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  for (const d of desks.splice(0)) d.stop();
  for (const s of servers.splice(0)) await s.stop().catch(() => {});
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

const route = (over: Partial<Parameters<typeof classifyIncomingMessage>[0]>) =>
  classifyIncomingMessage({
    remoteJid: DESK,
    waMessageId: 'x1',
    fromMe: true,
    body: 'unpaid invoices?',
    targetGroupJid: '',
    activeGroupJids: [GROUP],
    ownJids: [OWN],
    sentMessageIds: new Set(),
    deskJid: DESK,
    ...over,
  });

describe('routing with a Bond Desk', () => {
  it('sends my own Desk messages to the agent, and nothing else', () => {
    expect(route({})).toEqual({ kind: 'owner_desk' });
    expect(route({ fromMe: false })).toEqual({ kind: 'ignored', reason: 'desk_other_member' });
    expect(route({ body: '🤖 Here is your brief' })).toEqual({ kind: 'ignored', reason: 'desk_agent_echo' });
    expect(route({ sentMessageIds: new Set(['x1']) })).toEqual({ kind: 'ignored', reason: 'bot_self_echo' });
    // The Desk wins even if it was also switched on as a team group.
    expect(route({ activeGroupJids: [GROUP, DESK] })).toEqual({ kind: 'owner_desk' });
  });

  it('makes the self-chat a plain notepad once a Desk is set', () => {
    expect(route({ remoteJid: OWN, body: '# hi' })).toEqual({ kind: 'ignored', reason: 'self_chat_notepad' });
    expect(route({ remoteJid: OWN, body: '# hi', deskJid: null })).toEqual({ kind: 'owner_self_chat' });
    expect(route({ remoteJid: GROUP, fromMe: false })).toEqual({ kind: 'member_group_message' });
  });
});

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-desk-'));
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
  runtime.setWhatsAppAskGraceMs(0);

  const group: string[] = [];
  const self: Array<{ id: string; text: string; quoted?: string }> = [];
  let deskJid: string | null = DESK;
  const polls: Array<{ id: string; name: string; options: string[] }> = [];
  /** The option the Owner taps in the next poll vote. */
  const vote: string[] = [];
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
    editSelfMessage: async () => true,
    sendSelfPoll: async (name, options) => {
      const id = `p-${polls.length + 1}`;
      polls.push({ id, name, options });
      return { id, secret: Buffer.alloc(32).toString('base64') };
    },
    readPollVote: () => (vote.length ? [vote[0]] : []),
    getOwnerDeskJid: () => deskJid,
    setOwnerDeskJid: (jid) => {
      deskJid = jid;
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
  const desk = new SelfChatDesk({ db, transport, orchestrator: orch, runtime, batchWindowMs: 0 });
  desk.start();
  desks.push(desk);

  let n = 0;
  /** The Owner typing in the Bond Desk group. */
  const inDesk = (body: string, quoted: string | null = null, extra: Partial<IncomingNormalizedMessage> = {}): IncomingNormalizedMessage => ({
    waMessageId: `d-${++n}`,
    remoteJid: DESK,
    senderJid: OWN,
    senderName: 'Owner',
    fromMe: true,
    body,
    mediaType: 'text',
    timestampMs: Date.now() + n,
    quotedWaMessageId: quoted,
    ...extra,
  });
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
  const tap = async (pollId: string, option: string) => {
    vote.splice(0, vote.length, option);
    await desk.handlePollVote({ pollId, vote: { encPayload: new Uint8Array(1), encIv: new Uint8Array(1) }, voterJid: OWN });
  };
  return { config, db, runtime, orch, desk, group, self, outputs, calls, inDesk, member, transport, polls, tap };
}

describe('tap-to-answer buttons in the Desk', () => {
  it('sends a test poll and confirms when I tap it', async () => {
    const { desk, self, polls, tap } = setup();
    await desk.sendTest();
    expect(self.at(-1)?.text).toContain('send *hi*');
    expect(polls.at(-1)?.options).toEqual(['👍 Yes, I can tap it', '👎 No']);
    await tap(polls.at(-1)!.id, '👍 Yes, I can tap it');
    expect(self.at(-1)?.text).toContain('The buttons work');
  });

  it('asks permission with Allow / Always / No buttons, and a tap continues the job', async () => {
    const { db, desk, self, outputs, calls, inDesk, polls, tap } = setup();
    outputs.push(out(null, { meta: { provider: 'claude', sessionId: 's1', permissionRequests: [{ tool: 'Write', input: { title: 'Q3 report' } }] } }));
    await desk.handleIncoming(inDesk('make the Q3 report'), { desk: true });
    expect(self.at(-1)?.text).toContain('Permission');
    const poll = polls.at(-1)!;
    expect(poll.options).toEqual(['✅ Yes, this once', '⏩ Yes, finish the whole job', '♾️ Always allow', '❌ No']);

    outputs.push(out('Q3 report is ready.'));
    await tap(poll.id, '✅ Yes, this once');
    await settle();
    expect(calls[1].resume?.sessionId).toBe('s1');
    expect(db.listPermissionRequests('pending')).toHaveLength(0);
    expect(self.at(-1)?.text).toBe('🤖 Q3 report is ready.');
  });
});

describe('talking to Bond in the Desk', () => {
  it('answers plain messages without a #, and still accepts an old-habit # or @bond', async () => {
    const { desk, self, outputs, calls, inDesk } = setup();
    outputs.push(out('2 unpaid: Acme and Figma.'));
    await desk.handleIncoming(inDesk('unpaid invoices this week?'), { desk: true });
    expect(calls[0].ownerChat?.question).toBe('unpaid invoices this week?');
    expect(self.at(-1)?.text).toBe('🤖 2 unpaid: Acme and Figma.');

    outputs.push(out('Acme: ₹80,000.'));
    await desk.handleIncoming(inDesk('# how much is acme?'), { desk: true });
    expect(calls[1].ownerChat?.question).toBe('how much is acme?');
    outputs.push(out('Figma: ₹12,000.'));
    await desk.handleIncoming(inDesk('@bond and figma?'), { desk: true });
    expect(calls[2].ownerChat?.question).toBe('and figma?');
  });

  it('runs quick commands as plain words and shows help without #', async () => {
    const { desk, self, runtime, calls, inDesk } = setup();
    await desk.handleIncoming(inDesk('stop'), { desk: true });
    expect(runtime.isMasterPaused()).toBe(true);
    expect(self.at(-1)?.text).toContain('*resume*');
    expect(self.at(-1)?.text).not.toContain('#resume');
    await desk.handleIncoming(inDesk('resume'), { desk: true });
    expect(runtime.isMasterPaused()).toBe(false);

    await desk.handleIncoming(inDesk('help'), { desk: true });
    const help = self.at(-1)!.text;
    expect(help).toContain('Just type');
    expect(help).toContain('*brief*');
    expect(help).not.toMatch(/\*#\w/);
    expect(calls).toHaveLength(0);
  });

  it('answers approvals with "ok", a number, or a swipe-reply — right in the Desk', async () => {
    const { db, orch, desk, group, self, outputs, inDesk, member } = setup();
    outputs.push(out('Paying ₹80,000 to Acme today.', { requires_approval: true, approval_reason: 'Payment commitment' }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, member('Can we pay the Acme invoice of 80000 today?'));
    await desk.flush();
    await settle();
    expect(self.at(-1)?.text).toContain('Finance Ops');
    await desk.handleIncoming(inDesk('ok'), { desk: true });
    expect(group.at(-1)).toBe('Paying ₹80,000 to Acme today.');

    outputs.push(out('Sending Figma ₹12,000 now.', { requires_approval: true, approval_reason: 'Payment commitment' }));
    await orch.handleRoutedMessage({ kind: 'member_group_message' }, member('Can we pay Figma too?'));
    await desk.flush();
    await settle();
    const [n] = db.listOpenSelfChatNotices().filter((x) => x.waMessageId);
    await desk.handleIncoming(inDesk(`${n.id} no`), { desk: true });
    expect(db.getApprovalById(n.refId)?.status).toBe('rejected');
  });

  it('ignores an empty message but takes a file without a caption', async () => {
    const { desk, calls, outputs, inDesk, orch } = setup();
    await desk.handleIncoming(inDesk('   '), { desk: true });
    expect(calls).toHaveLength(0);

    orch.saveOwnerFile = async (_b, name, mime) => ({ name, mime, path: `/tmp/${name}` }) as never;
    outputs.push(out('That is Acme invoice INV-004 for ₹80,000.'));
    await desk.handleIncoming(
      inDesk('', null, {
        mediaType: 'document',
        attachment: { download: async () => Buffer.from('%PDF'), fileName: 'inv.pdf', mimeType: 'application/pdf' },
      } as Partial<IncomingNormalizedMessage>),
      { desk: true }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].attachments?.[0]?.name).toBe('inv.pdf');
  });
});

describe('choosing the Desk in the app', () => {
  it('accepts only a group with just me in it, and keeps it out of the team groups', async () => {
    const { db, orch, transport } = setup();
    transport.setOwnerDeskJid!(null);
    db.upsertSyncedGroup({ jid: DESK, subject: 'Bond Desk', participantCount: 1 });
    db.updateGroupConfig(DESK, { isActive: true });

    const config: AppConfig = { ...loadConfig({}), webAuthToken: 'secret', dataDir: path.join(tmpDirs[0], 'data'), agentWorkspaceDir: path.join(tmpDirs[0], 'ws') };
    const preflight = { claude: { status: 'ready' }, codex: null } as unknown as PreflightReport;
    const server = new ControlCenterServer({ config, db, transport, orchestrator: orch, getPreflight: () => preflight, setPreflight: () => {} });
    servers.push(server);
    const { port } = await server.start('127.0.0.1', 0);
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
    const post = (url: string, body: unknown) => fetch(`${base}${url}`, { method: 'POST', headers, body: JSON.stringify(body) });

    expect((await post('/api/whatsapp/desk', { jid: GROUP })).status).toBe(409);
    expect((await post('/api/whatsapp/desk', { jid: '120363000000000777@g.us' })).status).toBe(404);

    const ok = await post('/api/whatsapp/desk', { jid: DESK });
    expect(ok.status).toBe(200);
    expect(db.getSetting(OWNER_DESK_SETTING)).toBe(DESK);
    expect(transport.getOwnerDeskJid!()).toBe(DESK);
    expect(db.getSyncedGroup(DESK)?.isActive).toBe(false);
    expect((await post('/api/groups/config', { jid: DESK, isActive: true })).status).toBe(409);

    const groups = (await (await fetch(`${base}/api/groups?synced=1`, { headers })).json()) as { deskJid: string | null };
    expect(groups.deskJid).toBe(DESK);

    const agent = (await (await fetch(`${base}/api/agent`, { headers })).json()) as { desk: { subject: string }; deskCandidates: Array<{ jid: string }> };
    expect(agent.desk.subject).toBe('Bond Desk');
    expect(agent.deskCandidates.map((c) => c.jid)).toEqual([DESK]);

    expect((await post('/api/whatsapp/desk', { jid: null })).status).toBe(200);
    expect(transport.getOwnerDeskJid!()).toBeNull();
    expect(db.getSetting(OWNER_DESK_SETTING)).toBe('');

    // "Create Bond Desk for me": WhatsApp makes the group, Bond remembers it as the Desk.
    const NEW = '120363000000000555@g.us';
    transport.createOwnerDesk = async (subject) => ({ jid: NEW, subject, participantCount: 1 });
    const made = await post('/api/whatsapp/desk/create', {});
    expect(made.status).toBe(200);
    expect(db.getSyncedGroup(NEW)?.subject).toBe('Bond Desk');
    expect(db.getSetting(OWNER_DESK_SETTING)).toBe(NEW);
    expect(transport.getOwnerDeskJid!()).toBe(NEW);

    // If WhatsApp refuses, the Desk stays as it was and the error explains the manual way.
    transport.createOwnerDesk = async () => {
      throw new Error('bad-request');
    };
    const refused = await post('/api/whatsapp/desk/create', {});
    expect(refused.status).toBe(502);
    expect(((await refused.json()) as { error: string }).error).toContain('New group');
    expect(transport.getOwnerDeskJid!()).toBe(NEW);
  });
});
