import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { loadConfig } from '../src/config.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AppConfig } from '../src/types.js';
import {
  computeReconnectDelayMs,
  describeDisconnectCode,
  type DirectorySyncResult,
  type WhatsAppTransport,
} from '../src/whatsapp/gateway.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeEnv(syncPayload: DirectorySyncResult) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-wa-stab-'));
  const config: AppConfig = { ...loadConfig({}), dataDir: path.join(dir, 'data'), agentWorkspaceDir: dir };
  // A real file-backed DB: the bug only shows with on-disk commits (fsync per row).
  const db = new BondDatabase(path.join(dir, 'data', 'bond.db'));
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let syncCalls = 0;
  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => null,
    getTargetGroupJid: () => '',
    setTargetGroupJid: () => {},
    setSelfChatApprovalsEnabled: () => {},
    listGroups: async () => [],
    syncGroupsAndContacts: async () => {
      syncCalls++;
      return syncPayload;
    },
    sendTyping: async () => {},
    sendTextMessage: async () => null,
    sendSelfChatMessage: async () => null,
  };
  const orchestrator = new AgentOrchestrator({
    config,
    db,
    transport,
    brain: { run: async () => { throw new Error('unused'); } },
    getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
    getClaudeBin: () => 'claude',
  });
  return { db, orchestrator, getSyncCalls: () => syncCalls };
}

function bigDirectory(groupCount: number, membersPerGroup: number): DirectorySyncResult {
  const groups = Array.from({ length: groupCount }, (_, gi) => ({
    jid: `g${gi}@g.us`,
    subject: `Group ${gi}`,
    participantCount: membersPerGroup,
    participants: Array.from({ length: membersPerGroup }, (_, pi) => {
      // overlapping membership: many people are in several groups
      const phone = String(910000000000 + ((gi * 37 + pi) % (groupCount * membersPerGroup * 0.7)));
      return { jid: `${phone}@s.whatsapp.net`, phone, displayName: phone };
    }),
  }));
  return { groups, contacts: [], syncedAt: new Date().toISOString() };
}

describe('WhatsApp connection stability', () => {
  it('maps disconnect codes to readable reasons', () => {
    expect(describeDisconnectCode(DisconnectReason.connectionReplaced)).toMatch(/another session/i);
    expect(describeDisconnectCode(DisconnectReason.connectionLost)).toMatch(/keep-alive/i);
    expect(describeDisconnectCode(null)).toMatch(/network/i);
  });

  it('backs off exponentially, never retries a logout, and restarts fast on 515', () => {
    const noJitter = () => 0;
    expect(computeReconnectDelayMs(DisconnectReason.loggedOut, 1, noJitter)).toBeNull();
    expect(computeReconnectDelayMs(DisconnectReason.forbidden, 1, noJitter)).toBeNull();
    expect(computeReconnectDelayMs(DisconnectReason.restartRequired, 5, noJitter)).toBe(500);
    expect(computeReconnectDelayMs(DisconnectReason.connectionLost, 1, noJitter)).toBe(2_000);
    expect(computeReconnectDelayMs(DisconnectReason.connectionLost, 2, noJitter)).toBe(4_000);
    expect(computeReconnectDelayMs(DisconnectReason.connectionLost, 4, noJitter)).toBe(16_000);
    expect(computeReconnectDelayMs(DisconnectReason.connectionLost, 20, noJitter)).toBe(60_000);
    // a competing session must not be fought in a tight loop
    expect(computeReconnectDelayMs(DisconnectReason.connectionReplaced, 1, noJitter)).toBe(60_000);
    expect(computeReconnectDelayMs(DisconnectReason.connectionReplaced, 50, noJitter)).toBe(600_000);
  });

  it('persists a large directory quickly without long event-loop stalls', async () => {
    const payload = bigDirectory(300, 100); // 30k memberships, ~11k unique people
    const env = makeEnv(payload);

    let maxGapMs = 0;
    let last = Date.now();
    const ticker = setInterval(() => {
      const now = Date.now();
      maxGapMs = Math.max(maxGapMs, now - last);
      last = now;
    }, 10);

    const started = Date.now();
    await env.orchestrator.syncDirectoryFromTransport();
    const firstMs = Date.now() - started;
    clearInterval(ticker);

    expect(env.db.listSyncedGroups()).toHaveLength(300);
    expect(env.db.countSyncedContacts()).toBeGreaterThan(10_000);
    expect(firstMs).toBeLessThan(20_000);
    // Keep-alive needs the loop to breathe; chunks must stay well below a second.
    expect(maxGapMs).toBeLessThan(2_000);

    // A second identical sync writes nothing new.
    const again = await env.orchestrator.persistDirectorySyncResult(payload, { quiet: true });
    expect(again.inserted).toBe(0);
    expect(again.updated).toBe(0);
  }, 60_000);

  it('never overwrites a real contact name with a phone-number fallback', async () => {
    const env = makeEnv({ groups: [], contacts: [], syncedAt: new Date().toISOString() });
    const jid = '919000000001@s.whatsapp.net';
    await env.orchestrator.persistDirectorySyncResult(
      { groups: [], contacts: [{ jid, phone: '919000000001', displayName: 'Rahul Sharma' }], syncedAt: '' },
      { quiet: true }
    );
    await env.orchestrator.persistDirectorySyncResult(
      {
        groups: [
          {
            jid: 'g1@g.us',
            subject: 'G1',
            participantCount: 1,
            participants: [{ jid, phone: '919000000001', displayName: '919000000001' }],
          },
        ],
        contacts: [],
        syncedAt: '',
      },
      { quiet: true }
    );
    const c = env.db.getSyncedContact(jid)!;
    expect(c.displayName).toBe('Rahul Sharma');
    expect(JSON.parse(c.groupJidsJson)).toContain('g1@g.us');
  });

  it('only auto-syncs on (re)connect when the directory is empty or stale', async () => {
    const env = makeEnv(bigDirectory(3, 3));
    const now = Date.now();
    expect(await env.orchestrator.autoSyncDirectoryIfStale(now)).toBe(true); // empty DB
    expect(env.getSyncCalls()).toBe(1);

    // Flapping reconnects within the freshness window must not resync.
    expect(await env.orchestrator.autoSyncDirectoryIfStale(now + 60_000)).toBe(false);
    expect(await env.orchestrator.autoSyncDirectoryIfStale(now + 2 * 60_000)).toBe(false);
    expect(env.getSyncCalls()).toBe(1);

    expect(
      await env.orchestrator.autoSyncDirectoryIfStale(now + AgentOrchestrator.FULL_SYNC_MAX_AGE_MS + 1000)
    ).toBe(true);
    expect(env.getSyncCalls()).toBe(2);
  });

  it('shares one in-flight sync between concurrent callers', async () => {
    const env = makeEnv(bigDirectory(2, 2));
    await Promise.all([
      env.orchestrator.syncDirectoryFromTransport(),
      env.orchestrator.syncDirectoryFromTransport(),
      env.orchestrator.syncDirectoryFromTransport(),
    ]);
    expect(env.getSyncCalls()).toBe(1);
  });
});
