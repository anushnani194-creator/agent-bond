import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentResult, AgentRunContext } from '../src/agent/brain.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { writePolicy } from '../src/agent/toolPolicy.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import { BaileysGateway, type WhatsAppTransport } from '../src/whatsapp/gateway.js';
import { SelfChatDesk } from '../src/whatsapp/selfChat.js';

const OWN = '919999@s.whatsapp.net';
const OWN_LID = '195412438864045@lid';
const STRIPE_WRITE = 'mcp__claude_ai_Stripe__stripe_api_write';
const GMAIL_SEND = 'mcp__claude_ai_Gmail_1bbd615a__send_message';
const GMAIL_READ = 'mcp__claude_ai_Gmail_1bbd615a__search_threads';

const tmp: string[] = [];
const dbs: BondDatabase[] = [];
const desks: SelfChatDesk[] = [];
afterEach(() => {
  for (const d of desks.splice(0)) d.stop();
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
const needs = (session: string, tool = STRIPE_WRITE) => out(null, { meta: { provider: 'claude', sessionId: session, permissionRequests: [{ tool, input: { stripe_api_operation_id: 'PostInvoicesInvoiceFinalize' } }] } });

function setup(opts: { mergeWindowMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-ans-'));
  tmp.push(dir);
  const config = loadConfig({ SEND_TYPING_INDICATOR: 'false', DATA_DIR: path.join(dir, 'data'), AGENT_WORKSPACE_DIR: path.join(dir, 'ws'), WEB_AUTH_TOKEN: 't' });
  ensureWorkspaceInitialized(config);
  writePolicy(config.agentWorkspaceDir, {
    businessAccount: 'x',
    privateReads: true,
    workbench: true,
    connectors: { mcp__claude_ai_Stripe: { enabled: true }, mcp__claude_ai_Gmail_1bbd615a: { enabled: true } },
    knownTools: [STRIPE_WRITE, GMAIL_SEND, GMAIL_READ],
  });
  const db = new BondDatabase(path.join(config.dataDir, 'agent-bond.db'));
  dbs.push(db);
  const runtime = new RuntimeControlPlane(db);
  const self: string[] = [];
  const polls: Array<{ name: string; options: string[] }> = [];
  let chosen: string[] = [];
  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => OWN,
    getTargetGroupJid: () => '',
    setTargetGroupJid: () => {},
    listGroups: async () => [],
    sendTyping: async () => {},
    sendTextMessage: async () => 'x',
    sendSelfMessage: async (text) => {
      self.push(text);
      return `s${self.length}`;
    },
    sendSelfPoll: async (name, options) => {
      polls.push({ name, options });
      return { id: `poll${polls.length}`, secret: 'c2VjcmV0' };
    },
    readPollVote: () => chosen,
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
  const desk = new SelfChatDesk({ db, transport, orchestrator: orch, runtime, batchWindowMs: 0, onItAfterMs: 60_000, mergeWindowMs: opts.mergeWindowMs ?? 0 });
  desks.push(desk);
  desk.start();
  return { db, orch, desk, outputs, calls, self, polls, choose: (c: string[]) => (chosen = c) };
}

const msg = (body: string, extra: Record<string, unknown> = {}) => ({
  waMessageId: `in-${Math.random()}`,
  remoteJid: OWN,
  senderJid: OWN,
  senderName: 'Owner',
  fromMe: true,
  body,
  mediaType: 'text' as const,
  timestampMs: Date.now(),
  quotedWaMessageId: null,
  ...extra,
});
const settle = () => new Promise((r) => setTimeout(r, 40));

describe('answering from WhatsApp with one tap', () => {
  it('puts a poll under every question, and a tap on "finish the whole job" allows the rest of the job', async () => {
    const { db, desk, outputs, calls, polls, choose, self } = setup();
    outputs.push(needs('s1'));
    await desk.handleIncoming(msg('# finalize and send the Acme invoice'));
    await settle();
    expect(polls[0].name).toMatch(/^#\d+ · Allow Stripe · stripe api write\?$/);
    expect(polls[0].options).toEqual(['✅ Yes, this once', '⏩ Yes, finish the whole job', '❌ No']); // money: no "always"

    outputs.push(out('Sent SERRI2612-0101 to accounts@acme.example ✅'));
    choose(['⏩ Yes, finish the whole job']);
    await desk.handlePollVote({ pollId: 'poll1', vote: { encPayload: new Uint8Array(), encIv: new Uint8Array() }, voterJid: OWN });
    await settle();
    expect(db.listPermissionRequests('all')[0].status).toBe('allowed');
    expect(calls[1].resume?.allowTools.sort()).toEqual([GMAIL_READ, GMAIL_SEND, STRIPE_WRITE].sort());
    expect(self.some((t) => /Sent SERRI2612-0101/.test(t))).toBe(true);
  });

  it('👍 on the question allows it once; 👎 declines', async () => {
    const { db, desk, outputs, calls } = setup();
    outputs.push(needs('s1'));
    await desk.handleIncoming(msg('# make the invoice'));
    await settle();
    const notice = db.listOpenSelfChatNotices()[0];
    outputs.push(out('Draft ready.'));
    await desk.handleReaction({ targetId: notice.waMessageId!, emoji: '👍' });
    await settle();
    expect(db.listPermissionRequests('all')[0].status).toBe('allowed');
    expect(calls[1].resume?.allowTools).toEqual([STRIPE_WRITE]);
  });

  it('"# 12 yes" is an answer, not a new question', async () => {
    const { db, desk, outputs, calls } = setup();
    outputs.push(needs('s1'));
    await desk.handleIncoming(msg('# make the invoice'));
    await settle();
    const notice = db.listOpenSelfChatNotices()[0];
    outputs.push(out('Done.'));
    await desk.handleIncoming(msg(`# ${notice.id} yes`));
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1].resume?.allowTools).toEqual([STRIPE_WRITE]);
    expect(db.listOwnerChat(50).some((c) => c.role === 'owner' && /yes$/.test(c.text))).toBe(false);
  });
});

describe('no more piles of the same question', () => {
  it('messages that arrive together become one question, and duplicates are dropped', async () => {
    const { desk, outputs, calls, db } = setup({ mergeWindowMs: 30 });
    outputs.push(out('Here you go.'));
    await Promise.all([
      desk.handleIncoming(msg('# hi')),
      desk.handleIncoming(msg('# can u create a invoice for me now')),
      desk.handleIncoming(msg('# can u create a invoice for me now')),
      desk.handleIncoming(msg('# r u there r not?')),
    ]);
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0].ownerChat?.question).toBe('hi\ncan u create a invoice for me now\nr u there r not?');
    expect(db.listOwnerChat(50).filter((c) => c.role === 'owner')).toHaveLength(1);
  });

  it('a newer question replaces an unanswered one, which is then never resumed', async () => {
    const { db, orch, outputs, calls } = setup();
    outputs.push(needs('s1'), needs('s2'));
    await orch.askAgent('draft the invoice');
    await orch.askAgent('draft the invoice in stripe');
    const [newer, older] = db.listPermissionRequests('all');
    expect(older.status).toBe('denied');
    expect(newer.status).toBe('pending');
    expect(db.getSetting(`perm_superseded:${older.id}`)).toBe(String(newer.id));
    expect(calls).toHaveLength(2);
  });

  it('declining an old question after the chat moved on posts nothing', async () => {
    const { db, orch, outputs, calls } = setup();
    outputs.push(needs('s1'));
    await orch.askAgent('draft the invoice');
    const req = db.listPermissionRequests('pending')[0];
    db.raw.prepare("UPDATE permission_requests SET created_at = datetime('now','-5 minutes') WHERE id = ?").run(req.id);
    db.addOwnerChat('owner', 'actually never mind');
    const before = db.listOwnerChat(50).length;
    await orch.resolvePermission(req.id, 'deny');
    await settle();
    expect(calls).toHaveLength(1);
    expect(db.listOwnerChat(50).length).toBe(before);
  });
});

describe('reading a real poll vote', () => {
  /** Encrypts a vote the way WhatsApp does, so the decoding is tested end to end. */
  function encryptVote(secret: Buffer, pollId: string, creator: string, voter: string, option: string) {
    const sign = Buffer.concat([Buffer.from(pollId), Buffer.from(creator), Buffer.from(voter), Buffer.from('Poll Vote'), Buffer.from([1])]);
    const key0 = createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
    const key = createHmac('sha256', key0).update(sign).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`${pollId}\u0000${voter}`));
    const body = proto.Message.PollVoteMessage.encode({ selectedOptions: [createHash('sha256').update(option).digest()] }).finish();
    return { encPayload: Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]), encIv: iv };
  }

  it('decodes the chosen option whichever of our ids (phone or LID) the phone used', () => {
    const gw = new BaileysGateway(loadConfig({}));
    (gw as unknown as { ownJids: string[] }).ownJids = [OWN, OWN_LID];
    const secret = randomBytes(32);
    const poll = { id: '3EB0POLL', secret: secret.toString('base64'), options: ['✅ Yes, this once', '⏩ Yes, finish the whole job', '❌ No'] };
    const vote = encryptVote(secret, poll.id, OWN_LID, OWN_LID, '⏩ Yes, finish the whole job');
    expect(gw.readPollVote(poll, vote, OWN)).toEqual(['⏩ Yes, finish the whole job']);
    const wrongKey = { ...poll, secret: randomBytes(32).toString('base64') };
    expect(gw.readPollVote(wrongKey, vote, OWN)).toBeNull();
  });
});
