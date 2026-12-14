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
    expect(env.sentGroup).toHaveLength(0); // a draft for the Owner, never posted on its own
    expect(env.db.listApprovals('pending')).toHaveLength(1);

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
  it('tells Claude the Owner was mentioned, and leaves other messages alone', async () => {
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

    // Only the mention is processed; the unaddressed message is just saved.
    const calls = env.getBrainCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].directlyAddressed).toBe(true);
    expect(env.db.getRecentMessages('g-fin@g.us', 10)).toHaveLength(2);
  });
});

describe('Never post for a member without the Owner', () => {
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

  it('drafts mentions in every group, ignores members’ #bond / @bond outside internal groups, and posts only the Owner\'s own !bond / #bond', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true });
    env.db.updateGroupConfig('g-sales@g.us', { isActive: true });

    // A tag of the Owner in any activated group → a draft, nothing posted.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('r1', 'g-fin@g.us', '@Owner what is the Acme invoice status?'));
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('r2', 'g-sales@g.us', 'Can you send the price list?', { isMentioned: false, isReplyToOwner: true }));
    expect(env.getBrainCalls()).toHaveLength(2);
    expect(env.db.listApprovals('pending').map((a) => a.groupJid).sort()).toEqual(['g-fin@g.us', 'g-sales@g.us']);
    expect(env.sentGroup).toHaveLength(0);

    // #bond / @bond / !bond typed by a member is not a tag of the Owner: saved, nothing else.
    for (const [id, body] of [['r3', '#bond what does Acme owe?'], ['r4', '@bond status?'], ['r5', '!bond refund Acme']]) {
      await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg(id, 'g-fin@g.us', body, { isMentioned: false, senderJid: `9${id}@s.whatsapp.net` }));
    }
    expect(env.getBrainCalls()).toHaveLength(2);

    // The Owner's own !bond and #bond are the Owner's permission: posted directly.
    for (const [id, body] of [['r6', '!bond tell them the invoice is paid'], ['r7', '#bond say thanks']]) {
      await env.orchestrator.handleRoutedMessage(
        { kind: 'owner_group_message' },
        msg(id, 'g-sales@g.us', body, { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false })
      );
    }
    expect(env.sentGroup).toEqual([
      { jid: 'g-sales@g.us', text: 'Handled: tell them the invoice is paid' },
      { jid: 'g-sales@g.us', text: 'Handled: say thanks' },
    ]);
  });

  it('answers everyone directly in an auto-reply group, #bond look-ups in internal groups, and my ! commands at the start of a message', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    for (const jid of ['g-fin@g.us', 'g-sales@g.us', 'g-ops@g.us']) env.db.updateGroupConfig(jid, { isActive: true });
    env.runtimeState.setAutoReplyGroupJids(['g-ops@g.us']); // "Bond-Testing"
    env.runtimeState.setLookupGroupJids(['g-fin@g.us']); // an internal group

    // Auto-reply group: a member's question is answered directly, chatter is not.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('a1', 'g-ops@g.us', 'What is the status of the Acme invoice?', { isMentioned: false }));
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('a2', 'g-ops@g.us', 'ok 👍', { isMentioned: false, senderJid: '9a2@s.whatsapp.net' }));
    expect(env.sentGroup).toEqual([{ jid: 'g-ops@g.us', text: 'Handled: What is the status of the Acme invoice?' }]);

    // Internal group: #bond → a direct, labelled, read-only look-up. Other chatter: stored only.
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('l1', 'g-fin@g.us', '#bond what does Acme owe?', { isMentioned: false, senderJid: '9l1@s.whatsapp.net' }));
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('l2', 'g-fin@g.us', 'lunch?', { isMentioned: false, senderJid: '9l2@s.whatsapp.net' }));
    expect(env.sentGroup.at(-1)).toEqual({ jid: 'g-fin@g.us', text: '🤖 Bond: Handled: #bond what does Acme owe?' });
    expect(env.getBrainCalls().at(-1)).toMatchObject({ lookup: true, trust: 'group' });

    // An auto-reply group can also be internal: "# bond …" there is a labelled read-only look-up.
    env.runtimeState.setLookupGroupJids(['g-fin@g.us', 'g-ops@g.us']);
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('l4', 'g-ops@g.us', '# bond hi', { isMentioned: false, senderJid: '9l4@s.whatsapp.net' }));
    expect(env.sentGroup.at(-1)).toEqual({ jid: 'g-ops@g.us', text: '🤖 Bond: Handled: # bond hi' });
    expect(env.getBrainCalls().at(-1)).toMatchObject({ lookup: true });

    // #bond in a group that is not internal: nothing.
    const calls = env.getBrainCalls().length;
    await env.orchestrator.handleRoutedMessage({ kind: 'member_group_message' }, msg('l3', 'g-sales@g.us', '#bond what does Acme owe?', { isMentioned: false, senderJid: '9l3@s.whatsapp.net' }));
    expect(env.getBrainCalls()).toHaveLength(calls);

    // My own command: a message starting with "!", in any active group.
    await env.orchestrator.handleRoutedMessage(
      { kind: 'owner_group_message' },
      msg('o1', 'g-sales@g.us', '! can you check the Acme invoice', { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false })
    );
    expect(env.sentGroup.at(-1)).toEqual({ jid: 'g-sales@g.us', text: 'Handled: can you check the Acme invoice' });
    // Only at the start: a "!" or "!bond" at the end is just my message.
    const before = env.getBrainCalls().length;
    for (const [id, body] of [['o3', 'great news!'], ['o4', 'check the invoice !bond']]) {
      await env.orchestrator.handleRoutedMessage({ kind: 'owner_group_message' }, msg(id, 'g-sales@g.us', body, { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false }));
    }
    expect(env.getBrainCalls()).toHaveLength(before);
    await env.orchestrator.handleRoutedMessage(
      { kind: 'owner_group_message' },
      msg('o2', 'g-sales@g.us', '!bond', { fromMe: true, senderJid: '919999@s.whatsapp.net', senderName: 'Owner', isMentioned: false })
    );
    expect(env.sentGroup.at(-1)).toEqual({ jid: 'g-sales@g.us', text: 'Handled: hi' });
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
