import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentBrain, AgentResult } from '../src/agent/brain.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import { BaileysGateway, type IncomingNormalizedMessage, type MessageRoute } from '../src/whatsapp/gateway.js';
import { SelfChatDesk } from '../src/whatsapp/selfChat.js';

/**
 * The real gateway (routing, sending, quoting, polls, edits) on top of a fake WhatsApp socket.
 * Only the network is faked; poll votes are encrypted the way the phone does it.
 */
type Sent = { jid: string; content: Record<string, unknown>; options?: { quoted?: { key: { id?: string } } }; id: string };
const fake = vi.hoisted(() => ({ sock: null as null | FakeSock }));
interface FakeSock {
  ev: EventEmitter;
  user: { id: string; lid: string };
  sent: Sent[];
  created: Array<{ subject: string; participants: string[] }>;
  sendMessage: (jid: string, content: Record<string, unknown>, options?: Sent['options']) => Promise<unknown>;
  groupCreate: (subject: string, participants: string[]) => Promise<unknown>;
  sendPresenceUpdate: () => Promise<void>;
  end: () => void;
}

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>();
  const { EventEmitter: Emitter } = await import('node:events');
  const make = () => {
    let n = 0;
    const sock: FakeSock = {
      ev: new Emitter(),
      user: { id: '919999999999:7@s.whatsapp.net', lid: '123456789:7@lid' },
      sent: [],
      created: [],
      sendMessage: async (jid, content, options) => {
        const id = `BOT${++n}`;
        sock.sent.push({ jid, content, options, id });
        return { key: { id, remoteJid: jid, fromMe: true }, message: {} };
      },
      groupCreate: async (subject, participants) => {
        sock.created.push({ subject, participants });
        return { id: '120363000000000555@g.us', subject, participants: [{ id: sock.user.id }] };
      },
      sendPresenceUpdate: async () => {},
      end: () => {},
    };
    fake.sock = sock;
    return sock;
  };
  return {
    ...actual,
    default: make,
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
  };
});

const DESK = '120363000000000099@g.us';
const OWN = '919999999999@s.whatsapp.net';
const LID = '123456789@lid';
const cleanups: Array<() => void | Promise<void>> = [];
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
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

/** Encrypts a poll vote the way WhatsApp does on the phone. */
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

async function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-desk-gw-'));
  const config = loadConfig({ DATA_DIR: path.join(tmp, 'data'), AGENT_WORKSPACE_DIR: path.join(tmp, 'ws'), WEB_AUTH_TOKEN: 't', SEND_TYPING_INDICATOR: 'false' });
  ensureWorkspaceInitialized(config);
  const db = new BondDatabase(':memory:');
  const runtime = new RuntimeControlPlane(db);
  runtime.setDebounceMs(0);
  runtime.setWhatsAppAskGraceMs(600_000);

  const gw = new BaileysGateway(config);
  const outputs: AgentResult[] = [];
  const brain: AgentBrain = {
    run: async () => {
      const next = outputs.shift();
      if (!next) throw new Error('no scripted output');
      return next;
    },
  };
  const orch = new AgentOrchestrator({ config, db, transport: gw, brain, runtimeState: runtime, getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }) });
  const desk = new SelfChatDesk({ db, transport: gw, orchestrator: orch, runtime, batchWindowMs: 0 });
  desk.start();

  // Same wiring as src/index.ts.
  const routed: Array<{ route: MessageRoute; message: IncomingNormalizedMessage }> = [];
  const work: Array<Promise<void>> = [];
  gw.on('routed_message', (e: { route: MessageRoute; message: IncomingNormalizedMessage }) => {
    routed.push(e);
    if (e.route.kind === 'owner_self_chat' || e.route.kind === 'owner_desk') work.push(desk.handleIncoming(e.message, { desk: e.route.kind === 'owner_desk' }));
  });
  gw.on('poll_vote', (v: Parameters<SelfChatDesk['handlePollVote']>[0]) => work.push(desk.handlePollVote(v)));
  gw.on('reaction', (r: { targetId: string; emoji: string }) => work.push(desk.handleReaction(r)));

  await gw.start();
  const sock = fake.sock!;
  sock.ev.emit('connection.update', { connection: 'open' });
  await settle(10);
  expect(gw.getStatus()).toBe('connected');

  cleanups.push(async () => {
    desk.stop();
    await gw.stop?.().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  let n = 0;
  /** WhatsApp delivering a message to the linked device. */
  const deliver = async (key: { remoteJid: string; fromMe: boolean; participant?: string; id?: string }, message: Record<string, unknown>) => {
    sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{ key: { id: key.id ?? `3A${++n}`, ...key }, message, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'Someone' }],
    });
    await settle(20);
    await Promise.all(work.splice(0));
    await settle();
    await Promise.all(work.splice(0));
  };
  return { gw, sock, db, desk, outputs, routed, deliver };
}

describe('Bond Desk on the real gateway', () => {
  it('routes my Desk messages, answers in the Desk quoting me, and ignores everything else', async () => {
    const { gw, sock, outputs, routed, deliver } = await setup();
    gw.setOwnerDeskJid(DESK);

    outputs.push(out('2 unpaid: Acme and Figma.'));
    await deliver({ remoteJid: DESK, fromMe: true, participant: LID, id: '3AQ1' }, { conversation: 'unpaid invoices?' });
    expect(routed.map((r) => r.route.kind)).toEqual(['owner_desk']);
    const reply = sock.sent.find((s) => s.content['text'] === '🤖 2 unpaid: Acme and Figma.');
    expect(reply?.jid).toBe(DESK);
    expect(reply?.options?.quoted?.key.id).toBe('3AQ1');

    // Our own reply echoing back, someone else in the Desk, and my notepad: none reach the agent.
    await deliver({ remoteJid: DESK, fromMe: true, participant: LID, id: reply!.id }, { conversation: '🤖 2 unpaid: Acme and Figma.' });
    await deliver({ remoteJid: DESK, fromMe: false, participant: '918888888888@s.whatsapp.net' }, { conversation: 'pay me now' });
    await deliver({ remoteJid: OWN, fromMe: true }, { conversation: '# buy milk' });
    expect(routed).toHaveLength(1);
    expect(outputs).toHaveLength(0);
  });

  it('asks permission with a poll in the Desk, and a real encrypted tap from my phone continues the job', async () => {
    const { gw, sock, db, outputs, deliver } = await setup();
    gw.setOwnerDeskJid(DESK);

    outputs.push(out(null, { meta: { provider: 'claude', sessionId: 'sess-1', permissionRequests: [{ tool: 'Write', input: { title: 'Q3 report' } }] } }));
    await deliver({ remoteJid: DESK, fromMe: true, participant: LID }, { conversation: 'make the Q3 report' });

    const pollMsg = sock.sent.find((s) => s.content['poll']);
    expect(pollMsg?.jid).toBe(DESK);
    const poll = pollMsg!.content['poll'] as { values: string[]; messageSecret: Buffer };
    expect(poll.values).toEqual(['✅ Yes, this once', '⏩ Yes, finish the whole job', '♾️ Always allow', '❌ No']);
    expect(sock.sent.find((s) => String(s.content['text'] ?? '').includes('Permission'))?.jid).toBe(DESK);

    // In a group the phone signs the vote with my LID.
    outputs.push(out('Q3 report is ready.'));
    const vote = encryptVote(Buffer.from(poll.messageSecret), pollMsg!.id, LID, LID, '✅ Yes, this once');
    await deliver({ remoteJid: DESK, fromMe: true, participant: LID }, { pollUpdateMessage: { pollCreationMessageKey: { id: pollMsg!.id }, vote } });

    expect(db.listPermissionRequests('pending')).toHaveLength(0);
    expect(outputs).toHaveLength(0);
    await settle(100);
    const answer = sock.sent.at(-1)!;
    expect(answer.jid).toBe(DESK);
    expect(answer.content['text']).toBe('🤖 Q3 report is ready.');
  });

  it('sends the test poll to the Desk and confirms a tap; a 👍 reaction is heard from the Desk', async () => {
    const { gw, sock, desk, deliver } = await setup();
    gw.setOwnerDeskJid(DESK);
    await desk.sendTest();
    const pollMsg = sock.sent.find((s) => s.content['poll'])!;
    expect(pollMsg.jid).toBe(DESK);
    const poll = pollMsg.content['poll'] as { messageSecret: Buffer };
    const vote = encryptVote(Buffer.from(poll.messageSecret), pollMsg.id, OWN, OWN, '👍 Yes, I can tap it');
    await deliver({ remoteJid: DESK, fromMe: true, participant: OWN }, { pollUpdateMessage: { pollCreationMessageKey: { id: pollMsg.id }, vote } });
    expect(String(sock.sent.at(-1)!.content['text'])).toContain('The buttons work');
    expect(sock.sent.at(-1)!.jid).toBe(DESK);

    const heard: string[] = [];
    gw.on('reaction', (r: { emoji: string }) => heard.push(r.emoji));
    await deliver({ remoteJid: DESK, fromMe: true, participant: LID }, { reactionMessage: { key: { id: pollMsg.id }, text: '👍' } });
    await deliver({ remoteJid: '120363000000000777@g.us', fromMe: true, participant: LID }, { reactionMessage: { key: { id: pollMsg.id }, text: '👍' } });
    expect(heard).toEqual(['👍']);
  });

  it('creates the Desk group with only me in it, and edits messages in the chat they were sent to', async () => {
    const { gw, sock } = await setup();
    const made = await gw.createOwnerDesk('Bond Desk');
    expect(sock.created).toEqual([{ subject: 'Bond Desk', participants: [] }]);
    expect(made).toEqual({ jid: '120363000000000555@g.us', subject: 'Bond Desk', participantCount: 1 });

    gw.setOwnerDeskJid(made.jid);
    const id = await gw.sendSelfMessage('🤖 #3 · Send this reply?');
    expect(sock.sent.at(-1)!.jid).toBe(made.jid);
    await gw.editSelfMessage(id!, '🤖 #3 ✓ Sent');
    const edit = sock.sent.at(-1)!;
    expect(edit.jid).toBe(made.jid);
    expect(edit.content['edit']).toMatchObject({ remoteJid: made.jid, id });

    // No Desk: back to the self-chat.
    gw.setOwnerDeskJid(null);
    await gw.sendSelfMessage('🤖 hello');
    expect(sock.sent.at(-1)!.jid).toBe(OWN);
  });
});
