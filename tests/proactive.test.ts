import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentResult, AgentRunContext } from '../src/agent/brain.js';
import { ClaudeCodeRunner } from '../src/agent/claudeRunner.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import {
  addFollowUps,
  backupNow,
  isQuietHour,
  listFollowUps,
  listTrusted,
  readProactiveSettings,
  ROUTINES,
  setTrusted,
  trustedSender,
} from '../src/agent/proactive.js';
import { ProactiveEngine } from '../src/agent/proactiveEngine.js';
import { writePolicy } from '../src/agent/toolPolicy.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import type { WhatsAppTransport } from '../src/whatsapp/gateway.js';
import { SelfChatDesk } from '../src/whatsapp/selfChat.js';

const GROUP = '120363000000000011@g.us';
const OWN = '919999@s.whatsapp.net';
const tmp: string[] = [];
const dbs: BondDatabase[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const out = (text: string | null, extra: Partial<AgentResult> = {}): AgentResult => ({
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
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-pro-'));
  tmp.push(dir);
  const config = loadConfig({
    SEND_TYPING_INDICATOR: 'false',
    ACK_DELAY_MS: '600000',
    DATA_DIR: path.join(dir, 'data'),
    AGENT_WORKSPACE_DIR: path.join(dir, 'ws'),
    WEB_AUTH_TOKEN: 't',
  });
  ensureWorkspaceInitialized(config);
  const db = new BondDatabase(path.join(config.dataDir, 'agent-bond.db'));
  dbs.push(db);
  db.upsertSyncedGroup({ jid: GROUP, subject: 'Finance Ops', participantCount: 4 });
  db.updateGroupConfig(GROUP, { isActive: true, triggerMode: 'all_work', handle: 'finance' });
  const runtime = new RuntimeControlPlane(db);
  runtime.setDebounceMs(0);
  const sent: Array<{ jid: string; text: string }> = [];
  const self: string[] = [];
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
      return `w${sent.length}`;
    },
    sendSelfMessage: async (text) => {
      self.push(text);
      return `s${self.length}`;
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
  const orch = new AgentOrchestrator({ config, db, transport, brain, runtimeState: runtime, getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }) });
  const engine = new ProactiveEngine({ db, config, orchestrator: orch, isPaused: () => runtime.isMasterPaused(), isRateLimited: () => false });
  const desk = new SelfChatDesk({ db, transport, orchestrator: orch, runtime, proactive: engine, batchWindowMs: 0, onItAfterMs: 60_000 });
  desk.start();
  return { config, db, runtime, orch, engine, desk, outputs, calls, sent, self };
}

const selfMsg = (body: string) => ({
  waMessageId: `in-${Math.random()}`,
  remoteJid: OWN,
  senderJid: OWN,
  senderName: 'Owner',
  fromMe: true,
  body,
  mediaType: 'text' as const,
  timestampMs: Date.now(),
  quotedWaMessageId: null,
});
const tick = () => new Promise((r) => setTimeout(r, 30));
/** A local "YYYY-MM-DDTHH:MM" some days from now. */
const soon = (days: number, h = 10) => {
  const d = new Date(Date.now() + days * 86_400_000);
  d.setHours(h, 0, 0, 0);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(h)}:00`;
};

describe('follow-ups the agent sets for itself', () => {
  it('saves the follow-ups it asks for, shows them next time, and closes the ones it says are done', async () => {
    const { orch, outputs, calls, db } = setup();
    outputs.push(out('Sure — I’ll remind you Monday morning.', { follow_ups: [{ at: soon(3), about: 'Remind the Owner to file GST', group: null }] }));
    await orch.askAgent('remind me on monday to file GST');
    const [f] = listFollowUps(db);
    expect(f).toMatchObject({ about: 'Remind the Owner to file GST', groupJid: null, source: 'owner' });
    expect(calls[0].followUps).toEqual([]);

    outputs.push(out('Done ✅', { cancel_follow_ups: [f.id] }));
    await orch.askAgent('I filed GST already');
    expect(calls[1].followUps?.[0]).toMatchObject({ id: f.id, about: 'Remind the Owner to file GST', where: 'tell the Owner' });
    expect(listFollowUps(db)).toEqual([]);
  });

  it('a promise in a group becomes a follow-up in that group; members only see and close that group’s', async () => {
    const { orch, outputs, calls, db } = setup();
    addFollowUps(db, [{ at: soon(2), about: 'Owner-only private reminder', groupJid: null }], 'owner');
    outputs.push(out(null, { follow_ups: [{ at: soon(5), about: 'Ravi said he will pay INV-004 by Monday', group: 'here' }], cancel_follow_ups: [1] }));
    await orch.handleRoutedMessage(
      { kind: 'member_group_message' },
      { waMessageId: 'm1', remoteJid: GROUP, senderJid: '2@s.whatsapp.net', senderName: 'Ravi', fromMe: false, body: 'I will pay the Acme invoice by Monday', mediaType: 'text', timestampMs: Date.now(), quotedWaMessageId: null }
    );
    await tick();
    expect(calls[0].followUps).toEqual([]); // the private reminder isn't shown to a group run
    const open = listFollowUps(db);
    expect(open.map((f) => [f.about, f.groupJid])).toEqual([
      ['Owner-only private reminder', null], // a member's run can't close it
      ['Ravi said he will pay INV-004 by Monday', GROUP],
    ]);
  });

  it('rejects times in the past, far away, duplicates, and floods from groups', () => {
    const { db } = setup();
    const now = new Date('2030-01-01T09:00');
    expect(addFollowUps(db, [{ at: '2029-12-01T10:00', about: 'past', groupJid: null }], 'owner', now)).toEqual([]);
    expect(addFollowUps(db, [{ at: '2031-06-01T10:00', about: 'too far', groupJid: null }], 'owner', now)).toEqual([]);
    expect(addFollowUps(db, [{ at: '2030-01-02', about: 'pay rent', groupJid: null }], 'owner', now)[0].atIso).toBe(new Date('2030-01-02T10:00').toISOString());
    expect(addFollowUps(db, [{ at: '2030-01-02T10:20', about: 'Pay rent', groupJid: null }], 'owner', now)).toEqual([]);
    for (let i = 0; i < 8; i++) addFollowUps(db, Array.from({ length: 5 }, (_, j) => ({ at: '2030-01-03T10:00', about: `spam ${i}-${j}`, groupJid: GROUP })), `group:${GROUP}`, now);
    expect(listFollowUps(db).filter((f) => f.source !== 'owner')).toHaveLength(25);
  });
});

describe('the proactive engine', () => {
  it('runs a due follow-up and messages the Owner on WhatsApp', async () => {
    const { db, engine, outputs, self, calls } = setup();
    addFollowUps(db, [{ at: new Date(Date.now() + 120_000).toISOString(), about: 'Check if Acme paid INV-004', groupJid: null }], 'owner');
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    outputs.push(out('Acme still hasn’t paid INV-004 (₹80,000, 5 days late). Want me to send a reminder?'));
    const did = await engine.tick(new Date(Date.now() + 5 * 60_000 > noon.getTime() ? Date.now() + 5 * 60_000 : noon.getTime()));
    await tick();
    if (did.some((d) => d.startsWith('follow_up'))) {
      expect(calls[0].ownerChat?.question).toMatch(/Check if Acme paid INV-004/);
      expect(self.at(-1)).toMatch(/Acme still hasn’t paid/);
      expect(listFollowUps(db)).toEqual([]);
    } else {
      // Quiet hours right now → it waits for the morning instead.
      expect(new Date(listFollowUps(db)[0].atIso).getHours()).toBe(8);
    }
  });

  it('waits for the morning in quiet hours', async () => {
    const { db, engine, calls } = setup();
    const night = new Date('2030-01-01T23:30');
    addFollowUps(db, [{ at: '2030-01-01T23:00', about: 'late thing', groupJid: null }], 'owner', new Date('2030-01-01T22:00'));
    await engine.tick(night);
    expect(calls).toHaveLength(0);
    expect(listFollowUps(db)[0].atIso).toBe(new Date('2030-01-02T08:00').toISOString());
    expect(isQuietHour(readProactiveSettings(db), new Date('2030-01-02T07:59'))).toBe(true);
  });

  it('sends the morning brief once, and stays quiet when a watch finds nothing', async () => {
    const { config, db, engine, outputs, self, calls } = setup();
    const ten = new Date('2030-01-02T10:05');
    outputs.push(out('Good morning ☀️\n• Nothing urgent.'));
    expect(await engine.tick(new Date('2030-01-02T09:05'))).not.toContain('morning_brief');
    expect(await engine.tick(ten)).toContain('morning_brief');
    await tick();
    expect(calls[0].ownerChat?.question).toMatch(/good-morning brief/);
    expect(self.at(-1)).toMatch(/Good morning/);
    expect(await engine.tick(new Date('2030-01-02T10:30'))).not.toContain('morning_brief');

    // Inbox watch only runs with the business Gmail on, once a day from 10:00, and silence is fine.
    expect(await engine.tick(new Date('2030-01-02T10:35'))).toEqual([]);
    writePolicy(config.agentWorkspaceDir, { businessAccount: 'x', privateReads: true, workbench: true, connectors: { mcp__claude_ai_Gmail_1bbd615a: { enabled: true } }, knownTools: [] });
    const before = self.length;
    outputs.push(out(null));
    expect(await engine.tick(new Date('2030-01-02T10:36'))).toEqual(['inbox_watch']);
    expect(await engine.tick(new Date('2030-01-02T14:36'))).toEqual([]);
    expect(self.length).toBe(before);
  });

  it('does nothing while stopped or muted (backups still run)', async () => {
    const { db, engine, runtime, calls, config } = setup();
    runtime.setMasterPaused(true);
    expect(await engine.tick(new Date('2030-01-01T09:05'))).toEqual(['backup']);
    expect(fs.existsSync(path.join(config.dataDir, 'backups', '2030-01-01', 'agent-bond.db'))).toBe(true);
    expect(fs.existsSync(path.join(config.dataDir, 'backups', '2030-01-01', 'memory'))).toBe(true);
    runtime.setMasterPaused(false);
    db.setSetting('proactive', JSON.stringify({ enabled: false }));
    expect(await engine.tick(new Date('2030-01-01T09:06'))).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('keeps 30 days of backups', () => {
    const { db, config } = setup();
    for (const d of ['2029-11-01', '2029-12-20']) fs.mkdirSync(path.join(config.dataDir, 'backups', d), { recursive: true });
    backupNow(db, config.dataDir, config.agentWorkspaceDir, 30, new Date('2030-01-01T03:00'));
    expect(fs.readdirSync(path.join(config.dataDir, 'backups')).sort()).toEqual(['2029-12-20', '2030-01-01']);
  });

  it('every routine has a time, words, and instructions', () => {
    for (const r of ROUTINES) {
      expect(r.prompt(new Date('2030-02-01T10:00'), 0).length).toBeGreaterThan(50);
      expect(r.when).toBeTruthy();
    }
    const monthly = ROUTINES.find((r) => r.id === 'monthly_report')!;
    expect(monthly.prompt(new Date('2030-02-01T10:00'), 0)).toMatch(/work\/report-2030-01\.xlsx/);
  });
});

describe('trusted teammates', () => {
  it('lets a trusted teammate get look-ups and drafts in groups, still never money', async () => {
    const { config, db, orch, outputs, calls } = setup();
    writePolicy(config.agentWorkspaceDir, {
      businessAccount: 'x',
      privateReads: true,
      workbench: true,
      connectors: { mcp__claude_ai_Gmail_1bbd615a: { enabled: true } },
      knownTools: ['mcp__claude_ai_Gmail_1bbd615a__search_threads', 'mcp__claude_ai_Gmail_1bbd615a__send_message'],
    });
    setTrusted(db, { jid: '919888777@s.whatsapp.net', name: 'Sai' }, true);
    expect(trustedSender(db, '919888777:12@s.whatsapp.net')?.name).toBe('Sai');
    outputs.push(out('Found it, Sai — Acme’s last mail was on Monday.'));
    await orch.handleRoutedMessage(
      { kind: 'member_group_message' },
      { waMessageId: 'm2', remoteJid: GROUP, senderJid: '919888777@s.whatsapp.net', senderName: 'Sai', fromMe: false, body: '@bond when did acme last email us?', mediaType: 'text', timestampMs: Date.now(), quotedWaMessageId: null }
    );
    await tick();
    expect(calls[0]).toMatchObject({ trust: 'group', trustedSender: 'Sai' });
    const args = new ClaudeCodeRunner(config).buildArgs(calls[0]);
    const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
    expect(allowed).toContain('mcp__claude_ai_Gmail_1bbd615a__search_threads');
    expect(allowed).not.toContain('mcp__claude_ai_Gmail_1bbd615a__send_message');
    expect(args).toContain('--disallowedTools'); // still no programs in groups
    setTrusted(db, { jid: '919888777@s.whatsapp.net', name: 'Sai' }, false);
    expect(listTrusted(db)).toEqual([]);
  });
});

describe('WhatsApp controls', () => {
  it('#stop, #resume, #status, #reminders, #forget, #mute, #trust', async () => {
    const { db, desk, runtime, self } = setup();
    db.upsertSyncedContact({ jid: '91777@s.whatsapp.net', phone: '91777', displayName: 'Priya Kumar' });
    await desk.handleIncoming(selfMsg('#stop'));
    expect(runtime.isMasterPaused()).toBe(true);
    expect(self.at(-1)).toMatch(/Stopped/);
    await desk.handleIncoming(selfMsg('# status'));
    expect(self.at(-1)).toMatch(/Stopped.*#resume/s);
    await desk.handleIncoming(selfMsg('#resume'));
    expect(runtime.isMasterPaused()).toBe(false);

    addFollowUps(db, [{ at: soon(4), about: 'File GST', groupJid: null }], 'owner');
    await desk.handleIncoming(selfMsg('#reminders'));
    expect(self.at(-1)).toMatch(/#1 .*File GST/);
    await desk.handleIncoming(selfMsg('#forget 1'));
    expect(listFollowUps(db)).toEqual([]);

    await desk.handleIncoming(selfMsg('#mute'));
    expect(readProactiveSettings(db).enabled).toBe(false);
    await desk.handleIncoming(selfMsg('#unmute'));
    expect(readProactiveSettings(db).enabled).toBe(true);

    await desk.handleIncoming(selfMsg('#trust priya'));
    expect(listTrusted(db).map((p) => p.name)).toEqual(['Priya Kumar']);
    expect(self.at(-1)).toMatch(/Priya Kumar is now trusted/);
    await desk.handleIncoming(selfMsg('#untrust priya'));
    expect(listTrusted(db)).toEqual([]);
  });

  it('says "On it" when an answer takes a while', async () => {
    const { db, runtime, orch, self } = setup();
    const slow = new SelfChatDesk({ db, transport: (orch as unknown as { deps: { transport: WhatsAppTransport } }).deps.transport, orchestrator: orch, runtime, onItAfterMs: 5 });
    (orch as unknown as { deps: { brain: AgentBrain } }).deps.brain = { run: () => new Promise((r) => setTimeout(() => r(out('Here it is.')), 60)) };
    await slow.handleIncoming(selfMsg('# make the report'));
    expect(self.slice(-2)).toEqual([expect.stringMatching(/On it/), expect.stringMatching(/Here it is/)]);
  });

  it('alerts the Owner once when Claude is signed out', async () => {
    const { orch, self } = setup();
    (orch as unknown as { deps: { brain: AgentBrain } }).deps.brain = { run: async () => { throw new Error('Invalid API key · Please run /login'); } };
    await orch.askAgent('hi there, what is due?');
    await orch.askAgent('and now?');
    await tick();
    expect(self.filter((t) => /signed out/.test(t))).toHaveLength(1);
  });
});
