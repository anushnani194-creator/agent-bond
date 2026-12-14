import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain, AgentResult, AgentRunContext } from '../src/agent/brain.js';
import { ClaudeCodeRunner } from '../src/agent/claudeRunner.js';
import { writePolicy } from '../src/agent/toolPolicy.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { makeTextVersion } from '../src/media/convert.js';
import type { PreflightReport } from '../src/preflight/detector.js';
import { BondScheduler } from '../src/scheduler/scheduler.js';
import { BondDatabase } from '../src/storage/db.js';
import { ControlCenterServer } from '../src/web/server.js';
import type { WhatsAppTransport } from '../src/whatsapp/gateway.js';

const GROUP = '120363000000000009@g.us';
const tmpDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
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

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-v3-'));
  tmpDirs.push(tmp);
  const config = loadConfig({
    SEND_TYPING_INDICATOR: 'false',
    ACK_DELAY_MS: '600000',
    DATA_DIR: path.join(tmp, 'data'),
    AGENT_WORKSPACE_DIR: path.join(tmp, 'ws'),
    WEB_AUTH_TOKEN: 'test-token',
  });
  ensureWorkspaceInitialized(config);
  const db = new BondDatabase(path.join(config.dataDir, 'agent-bond.db'));
  db.upsertSyncedGroup({ jid: GROUP, subject: 'Finance Ops', participantCount: 4 });
  db.updateGroupConfig(GROUP, { isActive: true, triggerMode: 'all_work', handle: 'finance' });
  const runtime = new RuntimeControlPlane(db);
  runtime.setDebounceMs(0);
  const sent: Array<{ jid: string; text?: string; file?: string }> = [];
  const transport: WhatsAppTransport = {
    getStatus: () => 'connected',
    getQrDataUrl: () => null,
    getOwnJid: () => '919999@s.whatsapp.net',
    getTargetGroupJid: () => '',
    setTargetGroupJid: () => {},
    listGroups: async () => [],
    sendTyping: async () => {},
    sendTextMessage: async (jid, text) => {
      sent.push({ jid, text });
      return `w${sent.length}`;
    },
    sendDocument: async (jid, file) => {
      sent.push({ jid, file });
      return `d${sent.length}`;
    },
  };
  const outputs: Array<AgentResult | Error> = [];
  const calls: AgentRunContext[] = [];
  const brain: AgentBrain = {
    run: async (ctx) => {
      calls.push(ctx);
      const o = outputs.shift();
      if (!o) throw new Error('no scripted output');
      if (o instanceof Error) throw o;
      return o;
    },
  };
  const orch = new AgentOrchestrator({
    config,
    db,
    transport,
    brain,
    runtimeState: runtime,
    getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
  });
  closers.push(() => db.close?.());
  return { config, db, runtime, orch, transport, outputs, calls, sent };
}

const claude = (sessionId: string) => ({ meta: { provider: 'claude' as const, sessionId, permissionRequests: [] } });

describe('the agent remembers the conversation', () => {
  it('continues the same CLI session for the next private message, and starts over if it is gone', async () => {
    const { orch, outputs, calls } = setup();
    outputs.push(out('Got it — Serri admin company, ₹2,500 + GST.', claude('s-1')));
    await orch.askAgent('invoice for Serri admin company, 2500 + 18% GST');
    expect(calls[0].continueSession).toBeUndefined();

    outputs.push(out('Draft INV-001 is ready.', claude('s-1')));
    await orch.askAgent('go ahead');
    expect(calls[1].continueSession).toBe('s-1');

    // The session can't be resumed any more → a fresh one, no error for the Owner.
    outputs.push(new Error('No conversation found with session ID: s-1'), out('Here you go.', claude('s-2')));
    const res = await orch.askAgent('and the total?');
    expect(calls[2].continueSession).toBe('s-1');
    expect(calls[3].continueSession).toBeUndefined();
    expect(res.replyText).toBe('Here you go.');

    outputs.push(out('ok', claude('s-2')));
    await orch.askAgent('thanks');
    expect(calls[4].continueSession).toBe('s-2');
    expect(calls[4].model).toBe('haiku');
  });
});

describe('files', () => {
  it('passes attached files to the agent and sends back the files it made', async () => {
    const { config, orch, outputs, calls } = setup();
    const csv = await orch.saveOwnerFile(Buffer.from('customer,amount\nAcme,80000\n'), 'dues.csv', 'text/csv');
    fs.writeFileSync(path.join(config.agentWorkspaceDir, 'work', 'summary.xlsx'), 'x');
    outputs.push(out('Acme owes ₹80,000. Summary attached.', { ...claude('s-9'), files: ['work/summary.xlsx', '../secret.txt', '.claude/settings.json', 'work/missing.pdf'] }));
    const res = await orch.handleOwnerCommand('who owes us?', { attachments: [csv] });
    expect(calls[0].attachments?.[0]).toMatchObject({ name: 'dues.csv', mime: 'text/csv' });
    expect(calls[0].trust).toBe('owner');
    expect(res.files).toEqual(['work/summary.xlsx']);
  });

  it('sends files with a group reply', async () => {
    const { config, orch, outputs, sent } = setup();
    fs.writeFileSync(path.join(config.agentWorkspaceDir, 'work', 'INV-001.pdf'), '%PDF');
    outputs.push(out('Here’s the invoice 👇', { files: ['work/INV-001.pdf'] }));
    await orch.handleRoutedMessage(
      { kind: 'owner_group_message' },
      {
        waMessageId: 'o1',
        remoteJid: GROUP,
        senderJid: '919999@s.whatsapp.net',
        senderName: 'Owner',
        fromMe: true,
        body: '!bond send them the invoice',
        mediaType: 'text',
        timestampMs: Date.now(),
        quotedWaMessageId: null,
      }
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(sent.map((s) => s.text ?? path.basename(s.file!))).toEqual(['Here’s the invoice 👇', 'INV-001.pdf']);
  });

  it('turns spreadsheets and zips into readable text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-conv-'));
    tmpDirs.push(dir);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Dues');
    ws.addRow(['Customer', 'Amount', 'Due']);
    ws.addRow(['Figma, Inc', 1200, new Date('2026-12-28T00:00:00Z')]);
    const file = path.join(dir, 'dues.xlsx');
    await wb.xlsx.writeFile(file);
    const tv = await makeTextVersion(file, '', { ffmpegBin: null, whisperBin: null, whisperModel: 'base' });
    expect(fs.readFileSync(tv.textPath!, 'utf8')).toBe('## Sheet: Dues (2 rows)\nCustomer,Amount,Due\n"Figma, Inc",1200,2026-12-28');
    const voice = await makeTextVersion(path.join(dir, 'v.ogg'), 'audio/ogg', { ffmpegBin: '/usr/bin/ffmpeg', whisperBin: null, whisperModel: 'base' });
    expect(voice.note).toMatch(/Whisper isn’t installed/);
  });
});

describe('using the computer', () => {
  it('gives private runs the sandboxed workbench and keeps group runs away from programs', () => {
    const { config } = setup();
    const runner = new ClaudeCodeRunner(config);
    const base = { message: {} as never, recentHistory: [], historySearchHits: [] };
    const owner = runner.buildArgs({ ...base, trust: 'owner', model: 'haiku', continueSession: 's-5' });
    const settingsFile = owner[owner.indexOf('--settings') + 1];
    expect(settingsFile).toBe(path.join(config.agentWorkspaceDir, '.claude', 'owner-settings.json'));
    const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(s.sandbox).toMatchObject({ enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
    expect(s.permissions.allow).toEqual(expect.arrayContaining(['Edit(./memory/**)', 'Edit(./work/**)']));
    expect(owner).not.toContain('--disallowedTools');
    expect(owner.slice(owner.indexOf('--resume'), owner.indexOf('--resume') + 2)).toEqual(['--resume', 's-5']);
    expect(owner[owner.indexOf('--model') + 1]).toBe('haiku');

    const group = runner.buildArgs({ ...base, trust: 'group' });
    expect(group[group.indexOf('--settings') + 1]).toBe(path.join(config.agentWorkspaceDir, '.claude', 'settings.json'));
    expect(group.slice(group.indexOf('--disallowedTools'))).toEqual(['--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit']);
  });

  it('gives a #bond look-up only the read tools of business Gmail, Sheets and Stripe', () => {
    const { config } = setup();
    const G = 'mcp__claude_ai_Gmail_1bbd615a', S = 'mcp__claude_ai_Google_Sheets_c6ee479c', ST = 'mcp__claude_ai_Stripe', D = 'mcp__claude_ai_Google_Drive_73dad09c', PG = 'mcp__claude_ai_Gmail';
    writePolicy(config.agentWorkspaceDir, {
      businessAccount: 'x', privateReads: true, workbench: true,
      connectors: { [G]: { enabled: true }, [S]: { enabled: true }, [ST]: { enabled: true }, [D]: { enabled: true }, [PG]: { enabled: false } },
      knownTools: [`${G}__search_threads`, `${G}__send_message`, `${G}__trash_thread`, `${S}__get_values`, `${S}__update_values`,
        `${ST}__stripe_api_read`, `${ST}__stripe_api_write`, `${D}__search_files`, `${PG}__search_threads`],
    } as never);
    const runner = new ClaudeCodeRunner(config);
    const args = runner.buildArgs({ message: {} as never, recentHistory: [], historySearchHits: [], trust: 'group', lookup: true });
    const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
    expect(allowed.sort()).toEqual([`${G}__search_threads`, `${S}__get_values`, `${ST}__stripe_api_read`].sort());
    expect(args.slice(args.indexOf('--disallowedTools'))).toEqual(['--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit']);
  });

  it('looks back through history with tools/history', () => {
    const { config, db } = setup();
    db.addOwnerChat('owner', 'Invoice Serri admin company ₹2,500 + GST');
    const tool = path.join(config.agentWorkspaceDir, 'tools', 'history');
    const env = { ...process.env, BOND_DB: path.join(config.dataDir, 'agent-bond.db') };
    expect(execFileSync(tool, ['groups'], { env }).toString()).toBe('Finance Ops (@finance)\n');
    expect(execFileSync(tool, ['search', 'serri', 'admin'], { env }).toString()).toMatch(/private chat · Owner: Invoice Serri admin company/);
  });
});

describe('journal and limits', () => {
  it('writes the journal once a day with the light model, only when something happened', async () => {
    const { db, orch, outputs, calls } = setup();
    expect(await orch.writeJournal()).toBe(false);
    db.addOwnerChat('owner', 'hi');
    outputs.push(out('Wrote memory/journal.', claude('j-1')));
    expect(await orch.writeJournal()).toBe(true);
    expect(calls[0]).toMatchObject({ trust: 'owner', model: 'haiku' });
    expect(calls[0].ownerChat?.question).toMatch(/tools\/history day/);
    expect(await orch.writeJournal()).toBe(false);
  });

  it('keeps messages waiting for the usage limit across a restart', async () => {
    const { config, db, orch, outputs, sent, transport, runtime } = setup();
    outputs.push(new Error("You've hit your 5-hour limit · resets 1:50am"));
    await orch.handleRoutedMessage(
      { kind: 'member_group_message' },
      {
        waMessageId: 'm1',
        remoteJid: GROUP,
        senderJid: '2@s.whatsapp.net',
        senderName: 'Sai',
        fromMe: false,
        body: '@bond make an invoice for me',
        mediaType: 'text',
        timestampMs: Date.now(),
        quotedWaMessageId: null,
      }
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(JSON.parse(db.getSetting('held_until_limit')!).items).toHaveLength(1);

    // "Restart": a new orchestrator on the same database picks it up.
    const outputs2 = [out('Sure Sai — for which customer and amount?')];
    const orch2 = new AgentOrchestrator({
      config,
      db,
      transport,
      brain: { run: async () => outputs2.shift()! },
      runtimeState: runtime,
      getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
    });
    orch2.restoreHeldMessages();
    await (orch2 as unknown as { answerHeldMessages: () => Promise<void> }).answerHeldMessages();
    await new Promise((r) => setTimeout(r, 40));
    expect(sent.at(-1)?.text).toBe('Sure Sai — for which customer and amount?');
    expect(db.getSetting('held_until_limit')).toBe('null');
    void orch;
    void outputs;
  });
});

describe('web chat uploads', () => {
  it('uploads a file, sends it with a question, and serves the agent’s file back', async () => {
    const { config, db, orch, outputs, calls, transport, runtime } = setup();
    const scheduler = new BondScheduler(db, runtime, { executeScheduledJob: (job) => orch.executeScheduledJob(job) });
    const tool = { status: 'ready', binaryPath: null, version: null, detail: '', installHint: null, authHint: null };
    const preflight = {
      checkedAt: new Date().toISOString(),
      distro: { platform: 'linux', id: 'arch', name: 'Arch', family: 'arch', packageManager: 'pacman' },
      nodeVersion: process.version,
      nodeSupported: true,
      claude: { name: 'claude', ...tool },
      codex: { name: 'codex', ...tool },
      ffmpeg: { name: 'ffmpeg', ...tool },
      whisper: { name: 'whisper', ...tool },
      allCoreReady: true,
      voiceReady: false,
    } as unknown as PreflightReport;
    const server = new ControlCenterServer({ config, db, transport, orchestrator: orch, scheduler, getPreflight: () => preflight, setPreflight: () => {} });
    closers.push(() => server.stop?.());
    const { port } = await server.start('127.0.0.1', 0);
    const base = `http://127.0.0.1:${port}`;
    const auth = { Authorization: 'Bearer test-token' };

    const up = await fetch(`${base}/api/uploads`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'text/csv', 'X-File-Name': encodeURIComponent('dues list.csv') },
      body: 'customer,amount\nAcme,80000\n',
    });
    const file = (await up.json()) as { token: string; name: string; readable: boolean };
    expect(up.status).toBe(200);
    expect(file.name).toBe('dues list.csv');

    fs.writeFileSync(path.join(config.agentWorkspaceDir, 'work', 'report.csv'), 'a,b\n');
    outputs.push(out('Acme owes ₹80,000 — report attached.', { ...claude('w-1'), files: ['work/report.csv'] }));
    const cmd = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'who owes us?', attachments: [file.token] }),
    });
    const res = (await cmd.json()) as { chat: { owner: { meta: { attachments: Array<{ ref: string }> } }; agent: { meta: { files: string[] } } } };
    expect(calls[0].attachments?.[0].name).toBe('dues list.csv');
    expect(res.chat.agent.meta.files).toEqual(['work/report.csv']);

    const dl = await fetch(`${base}/api/files?ref=${encodeURIComponent('ws:work/report.csv')}&download=1`, { headers: auth });
    expect(await dl.text()).toBe('a,b\n');
    const back = await fetch(`${base}/api/files?ref=${encodeURIComponent(res.chat.owner.meta.attachments[0].ref)}`, { headers: auth });
    expect(await back.text()).toBe('customer,amount\nAcme,80000\n');
    for (const bad of ['ws:.claude/settings.json', 'ws:../data/agent-bond.db', 'att:../../etc/passwd', 'ws:AGENTS.md']) {
      expect((await fetch(`${base}/api/files?ref=${encodeURIComponent(bad)}`, { headers: auth })).status).toBe(404);
    }
    expect((await fetch(`${base}/api/files?ref=ws:work/report.csv`)).status).toBe(401);

    const mem = (await (await fetch(`${base}/api/agent/memory`, { headers: auth })).json()) as { files: Array<{ path: string }> };
    expect(mem.files.every((f) => f.path.startsWith('memory/') && !f.path.endsWith('.example.md'))).toBe(true);
  });
});
