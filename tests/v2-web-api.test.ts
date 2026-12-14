import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentResult } from '../src/agent/brain.js';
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
  it('serves sync, control, groups, agent, permission requests, schedules and the owner chat', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-v2-web-'));
    tempDirs.push(dir);
    const dataDir = path.join(dir, 'data');
    const workspaceDir = path.join(dir, 'agent-workspace');
    fs.mkdirSync(path.join(workspaceDir, 'memory'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.agents', 'skills', 'quotes'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.agents', 'skills', 'quotes', 'SKILL.md'), '---\nname: quotes\ndescription: Make price quotes\n---\n');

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

    const waCalls: string[] = [];
    const transport: WhatsAppTransport = {
      getStatus: () => 'connected',
      getQrDataUrl: () => null,
      getOwnJid: () => '919999@s.whatsapp.net',
      getTargetGroupJid: () => '',
      setTargetGroupJid: () => {},
      listGroups: async () => [{ jid: 'g-ops@g.us', subject: 'Finance Ops', participantCount: 3 }],
      syncGroupsAndContacts: async () => syncData,
      sendTyping: async () => {},
      sendTextMessage: async (jid, text) => {
        sent.push({ jid, text });
        return `m-${sent.length}`;
      },
      start: async () => {
        waCalls.push('start');
      },
      stop: async () => {
        waCalls.push('stop');
      },
    };

    const scripted: AgentResult[] = [];
    const brain: AgentBrain = {
      run: async () => scripted.shift() ?? ({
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
      codex: { name: 'codex', status: 'missing', binaryPath: null, version: null, detail: 'not installed', installHint: 'npm i -g @openai/codex', authHint: null },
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

    // 4. Reply rules show up in the group list, and the switches change them.
    const listGroups = async () =>
      ((await (await fetch(`${base}/api/groups?synced=1`, { headers })).json()) as { syncedGroups: Array<{ jid: string; autoReply: boolean; lookup: boolean }> }).syncedGroups.find((g) => g.jid === 'g-ops@g.us')!;
    expect(await listGroups()).toMatchObject({ autoReply: true, lookup: false });
    const setRule = (patch: Record<string, unknown>) =>
      fetch(`${base}/api/groups/config`, { method: 'POST', headers, body: JSON.stringify({ jid: 'g-ops@g.us', ...patch }) });
    expect((await (await setRule({ autoReply: false, lookup: true })).json()).group).toMatchObject({ autoReply: false, lookup: true });
    expect(await listGroups()).toMatchObject({ autoReply: false, lookup: true });
    await setRule({ autoReply: true, lookup: false });
    expect(await listGroups()).toMatchObject({ autoReply: true, lookup: false });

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

    // 6b. The Chat page is one persistent thread: both sides are stored and returned by /api/feed
    const feedRes = await fetch(`${base}/api/feed`, { headers });
    const feed = (await feedRes.json()) as {
      ownerChat: Array<{ role: string; text: string; meta: { targetJid?: string } | null }>;
      messages: unknown[];
      approvals: unknown[];
      processingGroups: string[];
    };
    expect(feed.ownerChat.map((c) => c.role)).toEqual(['owner', 'agent']);
    expect(feed.ownerChat[0].text).toContain('@finance exact:');
    expect(feed.ownerChat[1].text.startsWith('[Bond]')).toBe(false);
    expect(feed.ownerChat[1].meta?.targetJid).toBe('g-ops@g.us');
    expect(Array.isArray(feed.processingGroups)).toBe(true);
    const filtered = (await (await fetch(`${base}/api/feed?groupJid=g-other@g.us`, { headers })).json()) as {
      ownerChat: unknown[];
    };
    expect(filtered.ownerChat).toHaveLength(0);

    // 6c. Agent page: Claude/Codex choice, models, allowed tools, skills, WhatsApp on/off
    const agent = (await (await fetch(`${base}/api/agent`, { headers })).json()) as {
      provider: string;
      providers: { claude: { cli: { status: string }; model: string }; codex: { cli: { status: string } } };
      whatsapp: { enabled: boolean; status: string };
      allowedTools: Array<{ id: string }>;
      skills: Array<{ name: string }>;
    };
    expect(agent.provider).toBe('claude');
    expect(agent.providers.claude.cli.status).toBe('ready');
    expect(agent.providers.codex.cli.status).toBe('missing');
    expect(agent.whatsapp).toMatchObject({ enabled: true, status: 'connected' });
    expect(agent.skills.map((x) => x.name)).toEqual(['quotes']);
    expect(agent.allowedTools.map((t) => t.id)).toContain('Read');
    const badModel = await fetch(`${base}/api/agent/settings`, { method: 'POST', headers, body: JSON.stringify({ claudeModel: 'gpt-9' }) });
    expect(badModel.status).toBe(400);
    await fetch(`${base}/api/agent/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'codex', claudeModel: 'opus', fallbackEnabled: true }),
    });
    expect([runtimeState.getProvider(), runtimeState.getModel('claude'), runtimeState.isFallbackEnabled()]).toEqual(['codex', 'opus', true]);
    runtimeState.setProvider('claude');
    await fetch(`${base}/api/whatsapp/disconnect`, { method: 'POST', headers });
    expect(db.getSetting('whatsapp_enabled')).toBe('false');
    await fetch(`${base}/api/whatsapp/connect`, { method: 'POST', headers });
    expect(db.getSetting('whatsapp_enabled')).toBe('true');
    expect(waCalls).toEqual(['stop', 'start']);
    const agentsMd = await fetch(`${base}/api/workspace/file`, { method: 'POST', headers, body: JSON.stringify({ path: 'AGENTS.md', content: '# Rules\n' }) });
    expect(agentsMd.status).toBe(200);
    const sneaky = await fetch(`${base}/api/workspace/file?path=../.env`, { headers });
    expect(sneaky.status).toBe(500);

    // 7. A tool the CLI refused shows up in Needs me; "Always allow" resumes the run and remembers it.
    scripted.push({
      should_reply: false, group_reply: null, internal_notes: '', requires_approval: false, approval_reason: null,
      skill_used: null, confidence: 0.5, warnings: [], extracted_document: null, planned_actions: [],
      meta: { provider: 'claude', sessionId: 'sess-9', permissionRequests: [{ tool: 'Write', input: { query: 'Acme' } }] },
    });
    const ask = (await (await fetch(`${base}/api/command`, { method: 'POST', headers, body: JSON.stringify({ text: 'Did Acme email us?' }) })).json()) as {
      action: string;
      permissionRequestId: number;
    };
    expect(ask.action).toBe('permission_needed');
    const pending = (await (await fetch(`${base}/api/permission-requests`, { headers })).json()) as {
      requests: Array<{ id: number; tools: Array<{ label: string }> }>;
    };
    expect(pending.requests[0].tools[0].label).toBe('Create files');
    expect(((await (await fetch(`${base}/api/status`, { headers })).json()) as { counts: { pendingPermissions: number } }).counts.pendingPermissions).toBe(1);
    const resolveRes = await fetch(`${base}/api/permission-requests/${ask.permissionRequestId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'allow_always' }),
    });
    expect(resolveRes.status).toBe(200);
    await expect.poll(() => orchestrator.queue.isProcessing() || orchestrator.queue.size() > 0).toBe(false);
    const again = await fetch(`${base}/api/permission-requests/${ask.permissionRequestId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'deny' }),
    });
    expect(again.status).toBe(409);
    const afterAllow = (await (await fetch(`${base}/api/agent`, { headers })).json()) as { allowedTools: Array<{ id: string }> };
    expect(afterAllow.allowedTools.map((t) => t.id)).toContain('Write');
    await fetch(`${base}/api/agent/disallow`, { method: 'POST', headers, body: JSON.stringify({ tool: 'Write' }) });
    const afterRemove = (await (await fetch(`${base}/api/agent`, { headers })).json()) as { allowedTools: Array<{ id: string }> };
    expect(afterRemove.allowedTools.map((t) => t.id)).not.toContain('Write');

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
