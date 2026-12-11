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
