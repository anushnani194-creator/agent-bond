import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain } from '../src/agent/claudeRunner.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { BondScheduler } from '../src/scheduler/scheduler.js';
import { BondDatabase } from '../src/storage/db.js';
import type { AppConfig, PreflightReport } from '../src/types.js';
import { ControlCenterServer } from '../src/web/server.js';
import type { DirectorySyncResult, WhatsAppTransport } from '../src/whatsapp/gateway.js';

const openServers: ControlCenterServer[] = [];
const openDbs: BondDatabase[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.stop().catch(() => {});
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v2 Phase 4: Control Center REST APIs & React SPA Serving', () => {
  it('serves /api/sync, /api/control, /api/heartbeat, /api/groups/config, /api/permissions, /api/schedules, and /api/command', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-v2-web-'));
    tempDirs.push(dir);
    const dataDir = path.join(dir, 'data');
    const workspaceDir = path.join(dir, 'agent-workspace');
    fs.mkdirSync(path.join(workspaceDir, 'memory'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.claude', 'skills'), { recursive: true });

    const config: AppConfig = {
      ...loadConfig({}),
      dataDir,
      agentWorkspaceDir: workspaceDir,
      webAuthToken: 'test-secret-token',
      sendTypingIndicator: false,
    };

    const db = new BondDatabase(path.join(dataDir, 'bond.db'));
    openDbs.push(db);
    const runtimeState = new RuntimeControlPlane(db);
    runtimeState.setDebounceMs(0);

    const sent: Array<{ jid: string; text: string }> = [];
    const syncData: DirectorySyncResult = {
      groups: [
        {
          jid: 'g-ops@g.us',
          subject: 'Finance Ops',
          participantCount: 3,
          participants: [{ jid: '911111@s.whatsapp.net', phone: '911111', displayName: 'Rahul' }],
        },
      ],
      contacts: [{ jid: '912222@s.whatsapp.net', phone: '912222', displayName: 'Priya Vendor' }],
      syncedAt: new Date().toISOString(),
    };

    const transport: WhatsAppTransport = {
      getStatus: () => 'connected',
      getQrDataUrl: () => null,
      getOwnJid: () => '919999@s.whatsapp.net',
      getTargetGroupJid: () => '',
      setTargetGroupJid: () => {},
      setSelfChatApprovalsEnabled: () => {},
      listGroups: async () => [{ jid: 'g-ops@g.us', subject: 'Finance Ops', participantCount: 3 }],
      syncGroupsAndContacts: async () => syncData,
      sendTyping: async () => {},
      sendTextMessage: async (jid, text) => {
        sent.push({ jid, text });
        return `m-${sent.length}`;
      },
      sendOneTimeDm: async (jid, text) => {
        sent.push({ jid, text });
        return `dm-${sent.length}`;
      },
      sendSelfChatMessage: async () => 'sc-1',
    };

    const brain: AgentBrain = {
      run: async () => ({
        should_reply: true,
        group_reply: 'Handled cleanly!',
        internal_notes: 'ok',
        requires_approval: false,
        approval_reason: null,
        skill_used: 'group-qa',
        confidence: 0.95,
        warnings: [],
        extracted_document: null,
        planned_actions: [],
      }),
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

    const scheduler = new BondScheduler(db, runtimeState, {
      executeScheduledJob: (job) => orchestrator.executeScheduledJob(job),
    });

    const fakePreflight: PreflightReport = {
      checkedAt: new Date().toISOString(),
      distro: { platform: 'linux', id: 'arch', name: 'Arch Linux', family: 'arch', packageManager: 'pacman' },
      nodeVersion: process.version,
      nodeSupported: true,
      claude: { name: 'claude', status: 'ready', binaryPath: '/usr/bin/claude', version: '2.0', detail: 'ok', installHint: null, authHint: null },
      ffmpeg: { name: 'ffmpeg', status: 'ready', binaryPath: '/usr/bin/ffmpeg', version: '7.0', detail: 'ok', installHint: null, authHint: null },
      whisper: { name: 'whisper', status: 'ready', binaryPath: '/usr/bin/whisper', version: '1.0', detail: 'ok', installHint: null, authHint: null },
      allCoreReady: true,
      voiceReady: true,
    };

    const server = new ControlCenterServer({
      config,
      db,
      transport,
      orchestrator,
      scheduler,
      getPreflight: () => fakePreflight,
      setPreflight: () => {},
    });
    openServers.push(server);

    const { port } = await server.start('127.0.0.1', 0);
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer test-secret-token',
      'Content-Type': 'application/json',
    };

    // 1. Root serves HTML
    const rootRes = await fetch(`${base}/`);
    expect(rootRes.status).toBe(200);
    expect((await rootRes.text()).toLowerCase()).toContain('<!doctype html>');

    // 2. Live Sync Button (`POST /api/sync`)
    const syncRes = await fetch(`${base}/api/sync`, { method: 'POST', headers });
    const syncJson = (await syncRes.json()) as { groupsSynced: number; groups: Array<{ jid: string; isActive: boolean }> };
    expect(syncRes.status).toBe(200);
    expect(syncJson.groupsSynced).toBe(1);
    expect(syncJson.groups[0].isActive).toBe(false);

    // 3. Activate group (`POST /api/groups/config`)
    const actRes = await fetch(`${base}/api/groups/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jid: 'g-ops@g.us', isActive: true, handle: 'finance' }),
    });
    expect(actRes.status).toBe(200);

    // 4. Heartbeat switches Smart Hand-Off surface to `web`
    const hbRes = await fetch(`${base}/api/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientId: 'test-browser', visible: true }),
    });
    const hbJson = (await hbRes.json()) as { control: { activeControlSurface: string } };
    expect(hbJson.control.activeControlSurface).toBe('web');

    // 5. Master Pause toggle via `/api/control`
    const pauseRes = await fetch(`${base}/api/control`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ masterPaused: true }),
    });
    const pauseJson = (await pauseRes.json()) as { control: { masterPaused: boolean } };
    expect(pauseJson.control.masterPaused).toBe(true);

    // Resume before sending command
    await fetch(`${base}/api/control`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ masterPaused: false }),
    });

    // 6. Owner Command Chat (`POST /api/command`) -> exact message to Finance Ops
    const cmdRes = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '@finance exact: Monthly reconciliation is done!' }),
    });
    const cmdJson = (await cmdRes.json()) as { ok: boolean; action: string };
    expect(cmdJson.ok).toBe(true);
    expect(cmdJson.action).toBe('group_exact_sent');
    expect(sent[0]).toEqual({ jid: 'g-ops@g.us', text: 'Monthly reconciliation is done!' });

    // 7. 3-Tier Permissions CRUD
    const permAdd = await fetch(`${base}/api/permissions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tier: 'restricted', ruleType: 'topic', pattern: 'confidential merger' }),
    });
    expect(permAdd.status).toBe(200);

    // 8. Schedules CRUD + Run Now
    const jobAdd = await fetch(`${base}/api/schedules`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Daily Check',
        groupJid: 'g-ops@g.us',
        cadence: 'daily',
        scheduleExpr: '09:00',
        prompt: 'Check daily bills',
        deliveryMode: 'approval_first',
      }),
    });
    const jobJson = (await jobAdd.json()) as { job: { id: number } };
    expect(jobAdd.status).toBe(200);

    const runRes = await fetch(`${base}/api/schedules/${jobJson.job.id}/run`, {
      method: 'POST',
      headers,
    });
    expect(runRes.status).toBe(200);

    // 9. Status returns complete v2 payload
    const statusRes = await fetch(`${base}/api/status`, { headers });
    const statusJson = (await statusRes.json()) as { counts: { activeGroups: number; pendingApprovals: number } };
    expect(statusJson.counts.activeGroups).toBe(1);
    expect(statusJson.counts.pendingApprovals).toBe(1);
  });
});
