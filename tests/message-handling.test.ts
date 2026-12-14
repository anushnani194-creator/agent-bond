import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentRunContext } from '../src/agent/brain.js';
import { AgentOrchestrator, shouldRetry } from '../src/agent/orchestrator.js';
import { LaneQueue } from '../src/agent/queue.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AgentOutput } from '../src/types.js';
import type { IncomingNormalizedMessage, WhatsAppTransport } from '../src/whatsapp/gateway.js';
import { SelfChatDesk } from '../src/whatsapp/selfChat.js';

const OWN = '919999@s.whatsapp.net';
const HOUR = 60 * 60_000;
const dirs: string[] = [];
const dbs: BondDatabase[] = [];

afterEach(() => {
  for (const d of dbs.splice(0)) {
    try {
      d.close();
    } catch {
      /* closed by the test */
    }
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const reply = (text: string): AgentOutput => ({
  should_reply: true,
  group_reply: text,
  internal_notes: '',
  requires_approval: false,
  approval_reason: null,
  skill_used: null,
  confidence: 0.9,
  warnings: [],
  extracted_document: null,
  planned_actions: [],
});

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** One Bond process. Pass `dir` again to "restart" on the same data. */
function bond(opts: { dir?: string; debounceMs?: number } = {}) {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'bond-msgs-'));
  if (!opts.dir) dirs.push(dir);
  const config = {
    ...loadConfig({ DATA_DIR: path.join(dir, 'data'), AGENT_WORKSPACE_DIR: path.join(dir, 'ws'), WEB_AUTH_TOKEN: 't' }),
    ackDelayMs: 10 * 60_000,
    sendTypingIndicator: false,
  };
  ensureWorkspaceInitialized(config);
  const db = new BondDatabase(path.join(config.dataDir, 'agent-bond.db'));
  dbs.push(db);
  for (const [jid, subject] of [
    ['g-a@g.us', 'Finance Ops'],
    ['g-b@g.us', 'Sales'],
    ['g-c@g.us', 'Vendors'],
    ['g-d@g.us', 'Leadership'],
  ]) {
    db.upsertSyncedGroup({ jid, subject, participantCount: 4 });
  }
  const runtime = new RuntimeControlPlane(db);
  runtime.setDebounceMs(opts.debounceMs ?? 0);

  const sent: Array<{ jid: string; text: string }> = [];
  let failSends = 0;
  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => OWN,
    getTargetGroupJid: () => '',
    setTargetGroupJid: () => {},
    listGroups: async () => [],
    sendTyping: async () => {},
    sendTextMessage: async (jid, text) => {
      if (failSends > 0) {
        failSends--;
        throw new Error('Connection Closed');
      }
      sent.push({ jid, text });
      return `out-${sent.length}`;
    },
  };

  const calls: AgentRunContext[] = [];
  let handler: (ctx: AgentRunContext) => Promise<AgentOutput> = async (ctx) => reply(`Answer: ${ctx.ownerInstruction ?? ctx.message.body}`);
  const brain: AgentBrain = {
    run: async (ctx) => {
      calls.push(ctx);
      return handler(ctx);
    },
  };
  const orch = new AgentOrchestrator({
    config,
    db,
    transport,
    brain,
    runtimeState: runtime,
    getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
    retryDelaysMs: [0, 0],
  });
  const alerts: string[] = [];
  orch.on('alert', (a: { text: string }) => alerts.push(a.text));
  // A reply to a member is always a draft for the Owner: `sent` records each reply Bond produced
  // (drafts + the Owner's direct sends), `posted` only what really went into a group.
  const posted: Array<{ jid: string; text: string }> = [];
  const realSend = transport.sendTextMessage;
  transport.sendTextMessage = async (jid, text, o) => {
    const before = sent.length;
    const id = await realSend(jid, text, o);
    if (sent.length > before) posted.push(sent[sent.length - 1]);
    return id;
  };
  orch.on('approval_created', (a: { groupJid: string; draftReply: string }) => sent.push({ jid: a.groupJid, text: a.draftReply }));
  return {
    dir,
    db,
    orch,
    runtime,
    transport,
    sent,
    posted,
    calls,
    alerts,
    onBrain: (fn: typeof handler) => (handler = fn),
    failNextSends: (n: number) => (failSends = n),
  };
}

let seq = 0;
const member = (group: string, sender: string, body: string, extra: Partial<IncomingNormalizedMessage> = {}): IncomingNormalizedMessage => ({
  waMessageId: `in-${++seq}`,
  remoteJid: group,
  senderJid: `91${sender.length}${seq}@s.whatsapp.net`,
  senderName: sender,
  fromMe: false,
  mediaType: 'text',
  body,
  quotedWaMessageId: null,
  timestampMs: Date.now(),
  isMentioned: true,
  ...extra,
});
const fromSender = (jid: string) => ({ senderJid: jid });
const send = (b: ReturnType<typeof bond>, m: IncomingNormalizedMessage) => b.orch.handleRoutedMessage({ kind: 'member_group_message' }, m);
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const pause = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe('the work line', () => {
  it('runs one job per lane in order, two lanes at once, and lets priority jobs go first', async () => {
    const q = new LaneQueue(2);
    const log: string[] = [];
    const gates = new Map<string, ReturnType<typeof gate>>();
    const job = (name: string) => async () => {
      log.push(`start ${name}`);
      const g = gate();
      gates.set(name, g);
      await g.promise;
      log.push(`end ${name}`);
    };
    const all = [q.enqueue('a', 'a1', job('a1')), q.enqueue('a', 'a2', job('a2')), q.enqueue('b', 'b1', job('b1')), q.enqueue('c', 'c1', job('c1'))];
    await pause(5);
    expect(log).toEqual(['start a1', 'start b1']); // a2 waits for a1; c1 waits for a free slot
    all.push(q.enqueue('d', 'owner', job('owner'), { priority: true }));
    await pause(5);
    expect(log).toContain('start owner'); // the Owner doesn't wait behind the two running chats
    gates.get('a1')!.open();
    await pause(5);
    expect(log.indexOf('start a2')).toBeGreaterThan(log.indexOf('end a1'));
    expect(log).not.toContain('start c1'); // a2 took the free slot first (it was waiting longer)
    for (const name of ['b1', 'owner', 'a2']) gates.get(name)?.open();
    await pause(5);
    gates.get('c1')!.open();
    await Promise.all(all);
    expect(log.filter((l) => l.startsWith('end'))).toHaveLength(5);
  });
});

describe('messages while Bond is busy', () => {
  it('answers two groups at the same time, makes a third wait, and never makes the Owner wait', async () => {
    const b = bond();
    const gates = new Map<string, ReturnType<typeof gate>>();
    b.onBrain(async (ctx) => {
      const g = gate();
      gates.set(ctx.ownerInstruction ?? ctx.message.body, g);
      await g.promise;
      return reply(`Answer: ${ctx.ownerInstruction ?? ctx.message.body}`);
    });
    const runs = [
      send(b, member('g-a@g.us', 'Rahul', 'send the Acme invoice')),
      send(b, member('g-b@g.us', 'Priya', 'what is the Q3 target')),
      send(b, member('g-c@g.us', 'Amit', 'when do you pay us')),
    ];
    await until(() => b.calls.length === 2);
    await pause();
    expect(b.calls.map((c) => c.message.body)).toEqual(['send the Acme invoice', 'what is the Q3 target']);

    runs.push(
      b.orch.handleRoutedMessage(
        { kind: 'owner_group_message' },
        { ...member('g-d@g.us', 'Owner', '!bond tell the team we pay on Friday'), fromMe: true, senderJid: OWN, isMentioned: false }
      )
    );
    await until(() => b.calls.length === 3);
    expect(b.calls[2].ownerInstruction).toBe('tell the team we pay on Friday');

    for (const g of gates.values()) g.open();
    await until(() => gates.size === 4);
    for (const g of gates.values()) g.open();
    await Promise.all(runs);
    expect(b.sent.map((s) => s.text).sort()).toEqual([
      'Answer: send the Acme invoice',
      'Answer: tell the team we pay on Friday',
      'Answer: what is the Q3 target',
      'Answer: when do you pay us',
    ]);
  });

  it('answers a chat in order, and tells the second run what it already said so it only adds what is new', async () => {
    const b = bond();
    const first = gate();
    b.onBrain(async (ctx) => {
      if (ctx.message.body === 'send me the March invoice') await first.promise;
      return reply(`Answer: ${ctx.message.body}`);
    });
    const one = send(b, member('g-a@g.us', 'Rahul', 'send me the March invoice'));
    await until(() => b.calls.length === 1);
    const two = send(b, member('g-a@g.us', 'Priya', 'and the February one?'));
    await pause();
    expect(b.calls).toHaveLength(1); // the same chat waits for the first answer
    first.open();
    await Promise.all([one, two]);
    expect(b.calls[1].message.body).toBe('and the February one?');
    expect(b.calls[1].answeredJustBefore).toBe('Answer: send me the March invoice');
    expect(b.sent.map((s) => s.text)).toEqual(['Answer: send me the March invoice', 'Answer: and the February one?']);
  });

  it("joins a sender's next message to their task that hasn't started yet — one run, one reply", async () => {
    const b = bond();
    const busy = gate();
    b.onBrain(async (ctx) => {
      if (ctx.message.body === 'check the bank balance') await busy.promise;
      return reply(`Answer: ${ctx.message.body}`);
    });
    const running = send(b, member('g-a@g.us', 'Rahul', 'check the bank balance'));
    await until(() => b.calls.length === 1);
    const sai = '91777@s.whatsapp.net';
    const a = send(b, member('g-a@g.us', 'Sai', 'send me the March invoice', fromSender(sai)));
    const c = send(b, member('g-a@g.us', 'Sai', 'and February too', { ...fromSender(sai), isMentioned: false }));
    await pause();
    busy.open();
    await Promise.all([running, a, c]);
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1].message.body).toBe('send me the March invoice\nand February too');
    expect(b.sent).toHaveLength(2);
    expect(b.db.listTasks().filter((t) => t.job?.kind === 'member')).toHaveLength(2);
  });

  it('acts once on a message WhatsApp hands over twice', async () => {
    const b = bond();
    const m = member('g-a@g.us', 'Rahul', 'send the Acme invoice');
    await send(b, m);
    await send(b, { ...m });
    expect(b.calls).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
  });
});

describe('after a restart', () => {
  it('answers a message whose run was cut off by the restart — exactly once', async () => {
    const before = bond();
    before.onBrain(() => new Promise(() => {})); // the process "dies" mid-run
    void send(before, member('g-a@g.us', 'Rahul', 'send the Acme invoice'));
    await until(() => before.calls.length === 1);
    expect(before.db.listTasks()[0].status).toBe('processing');
    before.orch.shutdown();
    before.db.close();

    const after = bond({ dir: before.dir });
    expect(after.orch.recoverUnfinishedTasks()).toEqual({ resumed: 1, missed: 0 });
    await until(() => after.sent.length === 1);
    expect(after.sent[0]).toEqual({ jid: 'g-a@g.us', text: 'Answer: send the Acme invoice' });
    expect(after.posted).toHaveLength(0); // a draft for the Owner, never posted on its own
    const task = after.db.listTasks()[0];
    expect(task.status).toBe('awaiting_approval');
    expect(task.attempts).toBe(1);
    expect(after.orch.recoverUnfinishedTasks()).toEqual({ resumed: 0, missed: 0 });
    await pause();
    expect(after.sent).toHaveLength(1);
  });

  it('answers a message that was still waiting for more from its sender', async () => {
    const before = bond({ debounceMs: 6000 });
    await send(before, member('g-a@g.us', 'Rahul', 'send the Acme invoice'));
    expect(before.calls).toHaveLength(0);
    before.orch.shutdown();
    before.db.close();

    const after = bond({ dir: before.dir, debounceMs: 6000 });
    expect(after.orch.recoverUnfinishedTasks(Date.now() + 7000).resumed).toBe(1);
    await until(() => after.sent.length === 1);
  });

  it('never sends the reply again when Bond restarted while still uploading its file', async () => {
    const before = bond();
    fs.mkdirSync(path.join(before.dir, 'ws', 'work'), { recursive: true });
    fs.writeFileSync(path.join(before.dir, 'ws', 'work', 'invoice.pdf'), 'pdf');
    before.onBrain(async (ctx) => ({ ...reply(`Answer: ${ctx.message.body}`), files: ['work/invoice.pdf'] }));
    before.transport.sendDocument = () => new Promise(() => {}); // the process dies mid-upload
    await send(before, member('g-a@g.us', 'Rahul', 'send the Acme invoice'));
    expect(before.posted).toHaveLength(0);
    // The Owner approves the draft; the text goes out, then the process dies uploading the file.
    void before.orch.resolveApproval(before.db.listApprovals('pending', 10)[0].id, 'approve_send');
    await until(() => before.posted.length === 1);
    before.orch.shutdown();
    before.db.close();

    const after = bond({ dir: before.dir });
    after.orch.recoverUnfinishedTasks();
    await pause();
    expect(after.calls).toHaveLength(0);
    expect(after.posted).toHaveLength(0);
    expect(after.sent).toHaveLength(0);
  });

  it('never sends a reply twice when it went out just before the restart', async () => {
    const b = bond();
    const m = b.db.insertMessage({ waMessageId: 'w1', groupJid: 'g-a@g.us', senderJid: 's', senderName: 'Rahul', role: 'member', mediaType: 'text', body: 'hi', timestampMs: Date.now() });
    const t = b.db.createTask({ messageId: m.id, waMessageId: 'w1', groupJid: 'g-a@g.us', status: 'processing', job: { kind: 'member', messageIds: [m.id] } });
    b.db.updateTask(t.id, { finalReplySent: true });
    b.orch.recoverUnfinishedTasks();
    await pause();
    expect(b.calls).toHaveLength(0);
    expect(b.sent).toHaveLength(0);
    expect(b.db.getTaskById(t.id)!.status).toBe('completed');
  });

  it('puts messages older than 2 hours in Needs me instead of answering late, and answers when I tap Answer now', async () => {
    const before = bond();
    before.onBrain(() => new Promise(() => {}));
    void send(before, member('g-a@g.us', 'Rahul', 'send the Acme invoice'));
    void send(before, member('g-b@g.us', 'Priya', 'what is the Q3 target'));
    await until(() => before.calls.length === 2);
    before.orch.shutdown();
    before.db.close();

    const after = bond({ dir: before.dir });
    expect(after.orch.recoverUnfinishedTasks(Date.now() + 3 * HOUR)).toEqual({ resumed: 0, missed: 2 });
    await pause();
    expect(after.sent).toHaveLength(0);
    const missed = after.db.listTasksNeedingOwner();
    expect(missed).toHaveLength(2);
    expect(missed[0].errorMessage).toMatch(/while I was offline/);
    expect(after.alerts.join('\n')).toMatch(/Needs me/);

    const rahul = missed.find((t) => t.groupJid === 'g-a@g.us')!;
    const priya = missed.find((t) => t.groupJid === 'g-b@g.us')!;
    expect(after.orch.answerMissed(rahul.id)).toBe(true);
    await until(() => after.sent.length === 1);
    expect(after.sent[0].text).toBe('Answer: send the Acme invoice');
    expect(after.orch.dismissMissed(priya.id)).toBe(true);
    expect(after.db.countTasksNeedingOwner()).toBe(0);
    expect(after.db.getTaskById(priya.id)!.status).toBe('ignored');
  });

  it('drafts old mentions WhatsApp delivers after being offline — never posts them on its own', async () => {
    const b = bond();
    const sai = fromSender('91777@s.whatsapp.net');
    await send(b, member('g-a@g.us', 'Sai', 'send me the March invoice', { ...sai, timestampMs: Date.now() - 3 * HOUR }));
    expect(b.calls).toHaveLength(1);
    expect(b.sent).toEqual([{ jid: 'g-a@g.us', text: 'Answer: send me the March invoice' }]);
    expect(b.posted).toHaveLength(0);
    expect(b.db.listApprovals('pending', 10)).toHaveLength(1);
  });

  it('upgrades a database from before this change and still answers its waiting message', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-old-'));
    dirs.push(dir);
    const file = path.join(dir, 'data', 'agent-bond.db');
    const fresh = new BondDatabase(file);
    fresh.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP INDEX idx_tasks_status');
    for (const col of ['lane', 'job_json', 'not_before_ms', 'attempts', 'needs_owner']) raw.exec(`ALTER TABLE tasks DROP COLUMN ${col}`);
    raw.exec('PRAGMA user_version = 0');
    raw.exec(`INSERT INTO group_messages (wa_message_id, group_jid, sender_jid, sender_name, role, media_type, body, timestamp_ms)
              VALUES ('old1', 'g-a@g.us', 's', 'Rahul', 'member', 'text', 'old question', ${Date.now()})`);
    raw.exec(`INSERT INTO tasks (message_id, wa_message_id, group_jid, status) VALUES (1, 'old1', 'g-a@g.us', 'queued')`);
    raw.close();

    const b = bond({ dir });
    expect(b.db.schemaVersion()).toBe(1);
    expect(b.db.listTasks()[0]).toMatchObject({ job: null, attempts: 0, needsOwner: false });
    b.orch.recoverUnfinishedTasks();
    await until(() => b.sent.length === 1);
    expect(b.sent[0].text).toBe('Answer: old question');
  });
});

describe('when a run fails', () => {
  it('tries again and answers once', async () => {
    const b = bond();
    let n = 0;
    b.onBrain(async (ctx) => {
      if (++n === 1) throw new Error('Claude CLI exited with code 1: socket hang up');
      return reply(`Answer: ${ctx.message.body}`);
    });
    await send(b, member('g-a@g.us', 'Rahul', 'send the Acme invoice'));
    expect(b.calls).toHaveLength(2);
    expect(b.sent).toHaveLength(1);
    expect(b.posted).toHaveLength(0);
    expect(b.db.listTasks()[0]).toMatchObject({ status: 'awaiting_approval', attempts: 1, needsOwner: false });
  });

  it('tries again when WhatsApp dropped while sending (the Owner\'s own !bond is sent directly)', async () => {
    const b = bond();
    b.failNextSends(1);
    await b.orch.handleRoutedMessage(
      { kind: 'owner_group_message' },
      { ...member('g-a@g.us', 'Owner', '!bond tell them the invoice is paid'), fromMe: true, senderJid: OWN, isMentioned: false }
    );
    await until(() => b.posted.length === 1);
    expect(b.db.listTasks()[0].status).toBe('completed');
  });

  it('after 3 failed runs tells only me (Needs me + WhatsApp), never the group', async () => {
    const b = bond();
    b.onBrain(async () => {
      throw new Error('Claude CLI exited with code 1: socket hang up');
    });
    await send(b, member('g-a@g.us', 'Rahul', 'send the Acme invoice'));
    expect(b.calls).toHaveLength(3);
    expect(b.sent).toHaveLength(0);
    const [task] = b.db.listTasksNeedingOwner();
    expect(task.errorMessage).toMatch(/failed 3 times/);
    expect(b.alerts).toHaveLength(1);
    expect(b.alerts[0]).toMatch(/I didn't answer Rahul in Finance Ops/);
  });

  it('tries a timeout only once more, and a signed-out Claude not at all', () => {
    expect(shouldRetry('Claude CLI timed out after 180s', 1)).toBe(true);
    expect(shouldRetry('Claude CLI timed out after 180s', 2)).toBe(false);
    expect(shouldRetry('Not logged in · Please run /login', 1)).toBe(false);
    expect(shouldRetry('Claude CLI exited with code 1', 2)).toBe(true);
    expect(shouldRetry('Claude CLI exited with code 1', 3)).toBe(false);
  });
});

describe('my questions on WhatsApp', () => {
  function desk(dir?: string) {
    const b = bond({ dir });
    const self: string[] = [];
    b.transport.sendSelfMessage = async (text) => {
      self.push(text);
      return `self-${self.length}`;
    };
    const d = new SelfChatDesk({ db: b.db, transport: b.transport, orchestrator: b.orch, runtime: b.runtime, batchWindowMs: 0, onItAfterMs: 60_000, mergeWindowMs: 0 });
    d.start();
    return { ...b, d, self };
  }
  const mine = (body: string, extra: Partial<IncomingNormalizedMessage> = {}): IncomingNormalizedMessage => ({
    waMessageId: `me-${++seq}`,
    remoteJid: OWN,
    senderJid: OWN,
    senderName: 'Owner',
    fromMe: true,
    mediaType: 'text',
    body,
    quotedWaMessageId: null,
    timestampMs: Date.now(),
    ...extra,
  });

  it('says "you\'re next" when I ask while it is still answering', async () => {
    const o = desk();
    const first = gate();
    o.onBrain(async (ctx) => {
      if (ctx.ownerChat?.question === 'what did Sai pay') await first.promise;
      return reply(`Answer: ${ctx.ownerChat?.question}`);
    });
    const a = o.d.handleIncoming(mine('# what did Sai pay'));
    await until(() => o.calls.length === 1);
    const b = o.d.handleIncoming(mine('# and Ravi?'));
    await pause();
    expect(o.self.some((t) => t.includes('right after the one I’m working on'))).toBe(true);
    first.open();
    await Promise.all([a, b]);
    expect(o.self.filter((t) => t.includes('Answer:'))).toHaveLength(2);
  });

  it('answers a question I asked just before a restart, and asks me to resend old ones', async () => {
    const before = desk();
    before.onBrain(() => new Promise(() => {}));
    void before.d.handleIncoming(mine('# what did Sai pay'));
    await until(() => before.calls.length === 1);
    before.db.setSetting(
      'owner_pending_asks',
      JSON.stringify([
        ...JSON.parse(before.db.getSetting('owner_pending_asks')!),
        { id: 'old-q', question: 'summarise last week', atMs: Date.now() - 3 * HOUR, file: false },
      ])
    );
    before.orch.shutdown();
    before.db.close();

    const after = desk(before.dir);
    after.onBrain(async (ctx) => reply(`Answer: ${ctx.ownerChat?.question}`));
    expect(await after.d.recoverPendingAsks()).toBe(1);
    const said = after.self.join('\n');
    expect(said).toContain('I restarted before I answered “what did Sai pay” — answering it now');
    expect(said).toContain('Answer: what did Sai pay');
    expect(said).toContain('“summarise last week” (3 hours ago). Send it again');
    expect(JSON.parse(after.db.getSetting('owner_pending_asks')!)).toEqual([]);
    expect(await after.d.recoverPendingAsks()).toBe(0);
  });

  it('acts once on a question WhatsApp hands over twice', async () => {
    const o = desk();
    const m = mine('# what did Sai pay');
    await o.d.handleIncoming(m);
    await o.d.handleIncoming({ ...m });
    expect(o.calls).toHaveLength(1);
  });
});
