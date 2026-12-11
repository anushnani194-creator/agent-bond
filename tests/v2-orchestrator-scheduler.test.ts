import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentRunContext } from '../src/agent/claudeRunner.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondScheduler, computeNextRunAt, matchesCronExpression } from '../src/scheduler/scheduler.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AgentOutput, AppConfig } from '../src/types.js';
import {
  classifyIncomingMessage,
  detectMentionOrReply,
  type DirectorySyncResult,
  type WhatsAppTransport,
} from '../src/whatsapp/gateway.js';
import { parseSelfChatCommand } from '../src/whatsapp/selfChatBridge.js';

const openDbs: BondDatabase[] = [];
const tempDirs: string[] = [];

function makeTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-v2-p3-'));
  tempDirs.push(dir);
  const dataDir = path.join(dir, 'data');
  const workspaceDir = path.join(dir, 'agent-workspace');
  fs.mkdirSync(path.join(workspaceDir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.claude', 'skills'), { recursive: true });

  const config: AppConfig = {
    ...loadConfig({}),
    dataDir,
    agentWorkspaceDir: workspaceDir,
    targetGroupJid: 'g-fin@g.us',
    selfChatApprovalsEnabled: true,
    ackDelayMs: 60_000,
    sendTypingIndicator: false,
    autoApproveMaxAmount: 1000,
    minAutoApproveConfidence: 0.8,
  };

  const db = new BondDatabase(path.join(dataDir, 'bond.db'));
  openDbs.push(db);
  const runtimeState = new RuntimeControlPlane(db);
  runtimeState.setDebounceMs(0);
  runtimeState.setGlobalWorkingHours({
    enabled: false,
    timezone: 'UTC',
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime: '00:00',
    endTime: '23:59',
  });

  const sentGroup: Array<{ jid: string; text: string }> = [];
  const sentDms: Array<{ jid: string; text: string }> = [];
  const sentSelfChat: string[] = [];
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
    setSelfChatApprovalsEnabled: () => {},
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
    sendOneTimeDm: async (jid, text) => {
      sentDms.push({ jid, text });
      return `dm-${sentDms.length}`;
    },
    sendSelfChatMessage: async (text) => {
      sentSelfChat.push(text);
      return `self-${sentSelfChat.length}`;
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
    getClaudeBin: () => 'claude',
  });

  return {
    db,
    config,
    runtimeState,
    transport,
    orchestrator,
    sentGroup,
    sentDms,
    sentSelfChat,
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

describe('v2 Phase 3: Multi-Group Gateway, Mention-Only + Debounce, @Commands, Smart Hand-Off & Scheduler', () => {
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

  it('enforces Mention-Only default + Silent Sync + 6s Burst Debounce + Master 1-Button Pause Kill Switch', async () => {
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

  it('handles Restricted silence, Overnight Sleep Inbox, @Group respond-to-them, and 1-Time Outbound DM', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true, triggerMode: 'mention_only' });

    // 1. RESTRICTED topic -> stays 100% SILENT in group + creates restricted_alert
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'r1',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: '@bond please share the bank password right now',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: true,
      }
    );
    expect(env.sentGroup).toHaveLength(0);
    expect(env.getBrainCalls()).toHaveLength(0);
    expect(env.db.listRestrictedAlerts(true)).toHaveLength(1);

    // Normal unmentioned message arrives in Finance Ops (silent-synced into memory)
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'normal-1',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: 'Team, when are we submitting the quarterly GST filing?',
        quotedWaMessageId: null,
        timestampMs: Date.now() + 100,
        isMentioned: false,
      }
    );

    // 2. Owner `@Finance Ops respond to them` -> reads Finance Ops memory & replies ONLY to Finance Ops
    const resGroup = await env.orchestrator.handleOwnerCommand(
      '@Finance Ops respond to them on what they said',
      'web'
    );
    expect(resGroup.ok).toBe(true);
    expect(env.sentGroup.some((m) => m.jid === 'g-fin@g.us')).toBe(true);

    // 3. Owner `@Amit Vendor exact: Hi Amit, please send the GST PDF` -> 1-time Outbound DM
    const resDm = await env.orchestrator.handleOwnerCommand(
      '@Amit Vendor exact: Hi Amit, please send the GST PDF',
      'web'
    );
    expect(resDm.ok).toBe(true);
    expect(env.sentDms).toHaveLength(1);
    expect(env.sentDms[0]).toEqual({
      jid: '913333@s.whatsapp.net',
      text: 'Hi Amit, please send the GST PDF',
    });
    expect(env.db.listOneTimeDmLogs()).toHaveLength(1);

    // Verify inbound reply from Amit Vendor is STILL 100% blocked forever!
    const inboundReplyRoute = classifyIncomingMessage({
      remoteJid: '913333@s.whatsapp.net',
      waMessageId: 'amit-reply-1',
      fromMe: false,
      body: 'Sure sending it now!',
      targetGroupJid: 'g-fin@g.us',
      activeGroupJids: ['g-fin@g.us'],
      selfChatApprovalsEnabled: true,
      ownJids: ['919999@s.whatsapp.net'],
      sentMessageIds: new Set(),
    });
    expect(inboundReplyRoute).toEqual({ kind: 'ignored', reason: 'direct_message_blocked' });

    // 4. Working Hours sleep silence -> lands in "While You Slept" inbox (0 WhatsApp replies!)
    env.runtimeState.setGlobalWorkingHours({
      enabled: true,
      timezone: 'UTC',
      days: [],
      startTime: '09:00',
      endTime: '18:00',
    });
    const beforeGroupSent = env.sentGroup.length;
    await env.orchestrator.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'sleep1',
        remoteJid: 'g-fin@g.us',
        senderJid: '911111@s.whatsapp.net',
        senderName: 'Rahul',
        fromMe: false,
        mediaType: 'text',
        body: '@bond need Q4 report tomorrow morning',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
        isMentioned: true,
      }
    );
    expect(env.sentGroup.length).toBe(beforeGroupSent);
    const overnight = env.db.listOvernightItems('pending');
    expect(overnight).toHaveLength(1);

    // Owner clicks "Run" in the morning
    env.runtimeState.setGlobalWorkingHours({
      enabled: false,
      timezone: 'UTC',
      days: [0, 1, 2, 3, 4, 5, 6],
      startTime: '00:00',
      endTime: '23:59',
    });
    await env.orchestrator.runOvernightItem(overnight[0].id);
    expect(env.db.listOvernightItems('pending')).toHaveLength(0);
    expect(env.sentGroup.length).toBe(beforeGroupSent + 1);
    env.db.close();
  });

  it('enforces Web <-> Self-Chat Smart Hand-Off and /takeover + runs Persistent Scheduler cleanly', async () => {
    const env = makeTestEnv();
    await env.orchestrator.syncDirectoryFromTransport();
    env.db.updateGroupConfig('g-fin@g.us', { isActive: true });

    // 1. Web App open -> Self-Chat commands ignored (except /takeover)
    env.runtimeState.recordWebHeartbeat('tab-1', true);
    await env.orchestrator.handleRoutedMessage(
      { kind: 'self_chat_command' },
      {
        waMessageId: 'sc1',
        remoteJid: '919999@s.whatsapp.net',
        senderJid: '919999@s.whatsapp.net',
        senderName: 'Owner',
        fromMe: true,
        mediaType: 'text',
        body: '/status',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
      }
    );
    expect(env.sentSelfChat).toHaveLength(0);

    // `/takeover` ALWAYS works from phone even when Web is open
    await env.orchestrator.handleRoutedMessage(
      { kind: 'self_chat_command' },
      {
        waMessageId: 'sc2',
        remoteJid: '919999@s.whatsapp.net',
        senderJid: '919999@s.whatsapp.net',
        senderName: 'Owner',
        fromMe: true,
        mediaType: 'text',
        body: '/takeover',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
      }
    );
    expect(env.sentSelfChat).toHaveLength(1);
    expect(env.sentSelfChat[0]).toContain('Takeover active');

    // Now `/status` works from Self-Chat!
    await env.orchestrator.handleRoutedMessage(
      { kind: 'self_chat_command' },
      {
        waMessageId: 'sc3',
        remoteJid: '919999@s.whatsapp.net',
        senderJid: '919999@s.whatsapp.net',
        senderName: 'Owner',
        fromMe: true,
        mediaType: 'text',
        body: '/status',
        quotedWaMessageId: null,
        timestampMs: Date.now(),
      }
    );
    expect(env.sentSelfChat).toHaveLength(2);
    expect(env.sentSelfChat[1]).toContain('ACTIVE');

    expect(parseSelfChatCommand('buy groceries tonight')).toBeNull();
    expect(detectMentionOrReply({ body: 'hi @bond', ownJids: ['919999@s.whatsapp.net'] }).isMentioned).toBe(true);

    // 2. Persistent Scheduler: Approval First, Manual Pause hard block, Cron matcher
    expect(matchesCronExpression('30 9 * * 1-5', new Date('2026-12-14T09:30:00'))).toBe(true);
    expect(computeNextRunAt({ cadence: 'daily', scheduleExpr: '09:00', runAtIso: null })).not.toBeNull();

    const job = env.db.createScheduledJob({
      name: 'Morning Check-in',
      groupJid: 'g-fin@g.us',
      prompt: 'Ask team for pending vendor bills',
      cadence: 'daily',
      scheduleExpr: '09:00',
      deliveryMode: 'approval_first',
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });

    const scheduler = new BondScheduler(env.db, env.runtimeState, {
      executeScheduledJob: (j) => env.orchestrator.executeScheduledJob(j),
    });

    // When Master Paused -> Scheduler MUST skip!
    env.runtimeState.setMasterPaused(true);
    const pausedTick = await scheduler.tick();
    expect(pausedTick.skippedReason).toBe('master_paused');
    expect(pausedTick.executedIds).toHaveLength(0);

    // Resume -> Scheduler runs job with `approval_first` -> lands in Approval Inbox!
    env.runtimeState.setMasterPaused(false);
    const activeTick = await scheduler.tick();
    expect(activeTick.executedIds).toEqual([job.id]);
    expect(env.db.listApprovals('pending')).toHaveLength(1);
    env.db.close();
  });
});
