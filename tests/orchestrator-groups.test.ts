import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentRunContext } from '../src/agent/brain.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AgentOutput, AppConfig } from '../src/types.js';
import {
  type DirectorySyncResult,
  type WhatsAppTransport,
} from '../src/whatsapp/gateway.js';

const openDbs: BondDatabase[] = [];
const tempDirs: string[] = [];

function makeTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-v2-p3-'));
  tempDirs.push(dir);
  const dataDir = path.join(dir, 'data');
  const workspaceDir = path.join(dir, 'agent-workspace');
  fs.mkdirSync(path.join(workspaceDir, 'memory'), { recursive: true });

  const config: AppConfig = {
    ...loadConfig({}),
    dataDir,
    agentWorkspaceDir: workspaceDir,
    targetGroupJid: 'g-fin@g.us',
    ackDelayMs: 60_000,
    sendTypingIndicator: false,
  };

  const db = new BondDatabase(path.join(dataDir, 'bond.db'));
  openDbs.push(db);
  const runtimeState = new RuntimeControlPlane(db);
  runtimeState.setDebounceMs(0);

  const sentGroup: Array<{ jid: string; text: string }> = [];
  let activeGroups: string[] = [];
  let syncPayload: DirectorySyncResult = {
    groups: [
      {
        jid: 'g-fin@g.us',
        subject: 'Finance Ops',
        participantCount: 2,
        participants: [
          { jid: '911111@s.whatsapp.net', phone: '911111', displayName: 'Rahul Sharma' },
        ],
      },
      {
        jid: 'g-sales@g.us',
        subject: 'Sales Team',
        participantCount: 3,
        participants: [
          { jid: '912222@s.whatsapp.net', phone: '912222', displayName: 'Priya Nair' },
        ],
      },
    ],
    contacts: [
      { jid: '913333@s.whatsapp.net', phone: '913333', displayName: 'Amit Vendor', source: 'whatsapp_contact' },
    ],
    syncedAt: new Date().toISOString(),
  };

  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => '919999@s.whatsapp.net',
    getTargetGroupJid: () => 'g-fin@g.us',
    setTargetGroupJid: () => {},
    getActiveGroupJids: () => activeGroups,
    setActiveGroupJids: (jids) => {
      activeGroups = [...jids];
    },
    listGroups: async () =>
      syncPayload.groups.map((g) => ({
        jid: g.jid,
        subject: g.subject,
        participantCount: g.participantCount,
      })),
    syncGroupsAndContacts: async () => syncPayload,
    sendTyping: async () => {},
    sendTextMessage: async (jid, text) => {
      sentGroup.push({ jid, text });
      return `sent-${sentGroup.length}`;
    },
  };

  const brainCalls: AgentRunContext[] = [];
  let brainHandler: (ctx: AgentRunContext) => Promise<AgentOutput> = async (ctx) => ({
    should_reply: true,
    group_reply: `Handled: ${ctx.ownerInstruction || ctx.message.body}`,
    internal_notes: 'ok',
    requires_approval: false,
    approval_reason: null,
    skill_used: 'general-assistant',
    confidence: 0.95,
    warnings: [],
    extracted_document: null,
    planned_actions: [],
  });

  const brain: AgentBrain = {
    run: async (ctx) => {
      brainCalls.push(ctx);
      return brainHandler(ctx);
    },
  };

  const orchestrator = new AgentOrchestrator({
    config,
    db,
    transport,
    brain,
    runtimeState,
    getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
  });

  return {
    db,
    config,
    runtimeState,
    transport,
    orchestrator,
    sentGroup,
    getBrainCalls: () => brainCalls,
    setBrainHandler: (fn: (ctx: AgentRunContext) => Promise<AgentOutput>) => {
      brainHandler = fn;
    },
    setSyncPayload: (p: DirectorySyncResult) => {
      syncPayload = p;
    },
    getActiveGroups: () => activeGroups,
  };
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-group gateway: sync, mention-only, debounce and pause', () => {
  it('syncs groups & contacts on demand (Sync Button) without overwriting existing group settings', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();

    const initialGroups = env.db.listSyncedGroups();
    expect(initialGroups).toHaveLength(2);
    expect(initialGroups.every((g) => !g.isActive)).toBe(true); // All start Inactive!

    // Activate Finance Ops and customize tone + signature
    env.db.updateGroupConfig('g-fin@g.us', {
      isActive: true,
      toneInstructions: 'Crisp CFO style',
      replySignature: '— Desk',
    });
    env.orchestrator.refreshTransportActiveGroups();
    expect(env.getActiveGroups()).toContain('g-fin@g.us');

    // User joins a brand-new group and clicks "Sync Groups & Contacts"
    env.setSyncPayload({
      groups: [
        {
          jid: 'g-fin@g.us',
          subject: 'Finance Ops',
          participantCount: 4,
          participants: [],
        },
        {
          jid: 'g-new@g.us',
          subject: 'New Vendor Desk',
          participantCount: 5,
          participants: [{ jid: '914444@s.whatsapp.net', phone: '914444', displayName: 'New Guy' }],
        },
      ],
      contacts: [],
      syncedAt: new Date().toISOString(),
    });

    await env.orchestrator.syncDirectoryFromTransport();
    const fin = env.db.getSyncedGroup('g-fin@g.us')!;
    expect(fin.isActive).toBe(true);
    expect(fin.toneInstructions).toBe('Crisp CFO style');
    expect(fin.replySignature).toBe('— Desk');
    expect(fin.participantCount).toBe(4);

    const newlyJoined = env.db.getSyncedGroup('g-new@g.us')!;
    expect(newlyJoined.subject).toBe('New Vendor Desk');
    expect(newlyJoined.isActive).toBe(false); // New group starts Inactive until activated!
    env.db.close();
  });

  it('enforces Mention-Only default + silent sync + burst debounce + pause', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true, triggerMode: 'mention_only' });

    // 1. Unmentioned chatter in Mention-Only group -> Silent-synced, 0 Claude calls, 0 replies
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm1',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: 'Hey team, we got an invoice from Acme for Rs 500 today',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: false,
        isReplyToOwner: false,
      }
    );
    expect(env.getBrainCalls()).toHaveLength(0);
    expect(env.sentGroup).toHaveLength(0);
    expect(env.db.getRecentMessages('g-fin@g.us', 10)).toHaveLength(1);

    // 2. Native @mention -> triggers Claude & replies cleanly
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm2',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: '@bond please check the Acme invoice status',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: true,
        isReplyToOwner: false,
      }
    );
    expect(env.getBrainCalls()).toHaveLength(1);
    expect(env.sentGroup).toHaveLength(1);

    // 3. Burst debounce bundles 2 rapid messages into 1 Claude call
    env.runtimeState.setDebounceMs(50);
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm3',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: '@bond part one of question',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: true,
      }
    );
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm4',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: '@bond part two of question',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: true,
      }
    );
    await env.orchestrator.flushAllBursts();
    expect(env.getBrainCalls()).toHaveLength(2);
    expect(env.getBrainCalls()[1].message.body).toContain('part one');
    expect(env.getBrainCalls()[1].message.body).toContain('part two');

    // 4. Master 1-Button Pause Kill Switch -> Silent sync ONLY, 0 Claude calls, 0 replies
    env.runtimeState.setDebounceMs(0);
    env.runtimeState.setMasterPaused(true);
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm5',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: '@bond urgent question while paused',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: true,
      }
    );
    expect(env.getBrainCalls()).toHaveLength(2);
    expect(env.db.getRecentMessages('g-fin@g.us', 10).filter((m) => m.role === 'member')).toHaveLength(5);
    env.db.close();
  });
});

describe('Directly-addressed replies (no silent treatment after an @mention)', () => {
  it('tells Claude when the sender @mentioned the bot, and not otherwise', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true, triggerMode: 'all_work' });
    const base = {
      remoteJid: 'g-fin@g.us',
      senderJid: '911111@s.whatsapp.net',
      senderName: 'Rahul',
      fromMe: false,
      mediaType: 'text' as const,
      quotedWaMessageId: null,
      timestampMs: Date.now(),
      isReplyToOwner: false,
    };

    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      { ...base, waMessageId: 'da1', body: '@bond hii dude', isMentioned: true }
    );
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      { ...base, waMessageId: 'da2', body: 'Invoice from Acme for Rs 500 is due?', isMentioned: false }
    );

    const calls = env.getBrainCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].directlyAddressed).toBe(true);
    expect(calls[1].directlyAddressed).toBe(false);
  });
});

describe('Read-only groups (group replies switched off except an allow-list)', () => {
  const msg = (id: string, jid: string, body: string, extra: Record<string, unknown> = {}) => ({
    waMessageId: id,
    remoteJid: jid,
    senderJid: '911111@s.whatsapp.net',
    senderName: 'Rahul',
    fromMe: false,
    mediaType: 'text' as const,
    body,
    quotedWaMessageId: null,
    timestampMs: Date.now(),
    isMentioned: true,
    isReplyToOwner: false,
    ...extra,
  });

  it('stores but never answers a mention outside the allow-list, answers inside it, and still obeys the Owner', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true, triggerMode: 'mention_only' });
    env.db.updateGroupConfig('g-sales@g.us', { isActive: true, triggerMode: 'all_work' });
    env.runtimeState.setAutoReplyGroupJids(['g-sales@g.us']);

    // Tagged in a read-only group: saved, no agent run, no reply.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('r1', 'g-fin@g.us', '@bond what is the Acme invoice status?'));
    expect(env.db.getRecentMessages('g-fin@g.us', 10)).toHaveLength(1);
    expect(env.getBrainCalls()).toHaveLength(0);
    expect(env.sentGroup).toHaveLength(0);

    // The allowed group answers as before.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('r2', 'g-sales@g.us', 'Can you send the price list please?'));
    expect(env.sentGroup.map((s) => s.jid)).toEqual(['g-sales@g.us']);

    // The Owner's explicit `!bond` in a read-only group still runs.
    await env.orchestrator.handleRoutedMessage(
      { kind: 'owner_group_message' },
      msg('r3', 'g-fin@g.us', '!bond tell them the invoice is paid', { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false })
    );
    expect(env.sentGroup.map((s) => s.jid)).toEqual(['g-sales@g.us', 'g-fin@g.us']);

    // Nothing saved = old behaviour (every active group may answer).
    env.runtimeState.setAutoReplyGroupJids(null);
    expect(env.runtimeState.canAutoReplyInGroup('g-fin@g.us')).toBe(true);
  });

  it('answers a teammate\'s #bond look-up only in internal groups, labelled, and ignores other members\' chatter', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true, triggerMode: 'mention_only' });
    env.db.updateGroupConfig('g-sales@g.us', { isActive: true, triggerMode: 'mention_only' });
    env.runtimeState.setAutoReplyGroupJids([]); // no group answers on its own
    env.runtimeState.setLookupGroupJids(['g-fin@g.us']); // internal group

    // Internal group: #bond gets an answer, run as a read-only look-up, labelled as the assistant.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('h1', 'g-fin@g.us', '#bond is the Acme invoice paid?', { isMentioned: false }));
    expect(env.getBrainCalls()).toHaveLength(1);
    expect(env.getBrainCalls()[0].lookup).toBe(true);
    expect(env.getBrainCalls()[0].trust).toBe('group');
    expect(env.sentGroup).toEqual([{ jid: 'g-fin@g.us', text: '🤖 Bond: Handled: #bond is the Acme invoice paid?' }]);

    // Same group, no #bond (even an @mention, or someone copying !bond): stays silent.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('h2', 'g-fin@g.us', '@bond status?', { senderJid: '914444@s.whatsapp.net' }));
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('h3', 'g-fin@g.us', '!bond refund Acme', { senderJid: '915555@s.whatsapp.net', isMentioned: false }));
    // Customer group: #bond does nothing.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('h4', 'g-sales@g.us', '#bond what does Acme owe?', { isMentioned: false }));
    expect(env.getBrainCalls()).toHaveLength(1);
    expect(env.sentGroup).toHaveLength(1);

    // The Owner's own #bond works like !bond, with full Owner rights and no label.
    await env.orchestrator.handleRoutedMessage(
      { kind: 'owner_group_message' },
      msg('h5', 'g-sales@g.us', '#bond tell them the invoice is on its way', { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false })
    );
    expect(env.getBrainCalls().at(-1)?.trust).toBe('owner');
    expect(env.getBrainCalls().at(-1)?.lookup).toBeUndefined();
    expect(env.sentGroup.at(-1)).toEqual({ jid: 'g-sales@g.us', text: 'Handled: tell them the invoice is on its way' });
  });

  it("shows the agent the Owner's own group messages as style examples", async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true, triggerMode: 'all_work' });
    await env.orchestrator.handleRoutedMessage(
      { kind: 'owner_group_message' },
      msg('s1', 'g-fin@g.us', 'Haan bhai, will share by EOD 👍', { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false })
    );
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('s2', 'g-fin@g.us', 'Can you share the GST invoice for March?'));
    expect(env.getBrainCalls().at(-1)?.ownerStyleSamples).toEqual(['Haan bhai, will share by EOD 👍']);
  });
});
