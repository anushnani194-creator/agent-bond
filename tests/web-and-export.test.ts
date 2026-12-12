import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain } from '../src/agent/brain.js';
import { RuntimeControlPlane } from '../src/control/runtimeState.js';
import { AgentOrchestrator } from '../src/agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { exportSpreadsheets } from '../src/export/spreadsheet.js';
import { BondDatabase } from '../src/storage/db.js';
import type { PreflightReport } from '../src/types.js';
import { ControlCenterServer } from '../src/web/server.js';
import type { WhatsAppTransport } from '../src/whatsapp/gateway.js';

describe('Phase 4: Private Web Control Center & Excel/CSV Exports', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('exports styled Excel (.xlsx) and CSV (.csv) with Approved and Pending Review sheets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-export-'));
    tmpDirs.push(tmp);
    const db = new BondDatabase(':memory:');

    db.insertDocument({
      messageId: null,
      waMessageId: 'm1',
      groupJid: '120363011@g.us',
      senderName: 'Rahul',
      attachmentPath: '/tmp/acme.pdf',
      attachmentHash: 'h1',
      status: 'auto_approved',
      extracted: {
        is_financial_document: true,
        document_type: 'invoice',
        vendor_name: 'Acme Cloud',
        invoice_number: 'INV-100',
        invoice_date: '2026-12-01',
        due_date: '2026-12-15',
        currency: 'INR',
        subtotal: 3000,
        tax_amount: 540,
        tax_id: '29ABCDE1234F1Z5',
        total_amount: 3540,
        payment_status: 'paid',
        category: 'Software',
        summary: 'Cloud bill',
        line_items: [],
      },
      confidence: 0.97,
      warnings: [],
    });

    db.insertDocument({
      messageId: null,
      waMessageId: 'm2',
      groupJid: '120363011@g.us',
      senderName: 'Priya',
      attachmentPath: '/tmp/aws.pdf',
      attachmentHash: 'h2',
      status: 'pending_approval',
      extracted: {
        is_financial_document: true,
        document_type: 'invoice',
        vendor_name: 'AWS India',
        invoice_number: 'AWS-55',
        invoice_date: '2026-12-02',
        due_date: null,
        currency: 'INR',
        subtotal: 40000,
        tax_amount: 7200,
        tax_id: null,
        total_amount: 47200,
        payment_status: 'unpaid',
        category: 'Software',
        summary: 'AWS monthly',
        line_items: [],
      },
      confidence: 0.92,
      warnings: [],
    });

    const res = await exportSpreadsheets(db, tmp);
    expect(res.approvedCount).toBe(1);
    expect(res.pendingCount).toBe(1);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(res.xlsxPath);
    expect(wb.getWorksheet('Invoices')?.rowCount).toBe(2);
    expect(wb.getWorksheet('Pending Review')?.rowCount).toBe(2);

    const csv = fs.readFileSync(res.csvPath, 'utf8');
    expect(csv).toContain('Acme Cloud');
    expect(csv).toContain('INV-100');
    expect(csv).not.toContain('AWS-55'); // Pending items stay out of approved CSV

    db.close();
  });

  it('enforces token auth and serves status, the instructions file, and exports over HTTP', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-web-'));
    tmpDirs.push(tmp);
    const groupJid = '120363099999@g.us';

    const config = loadConfig({
      WEB_AUTH_TOKEN: 'super-secret-pin',
      TARGET_GROUP_JID: '',
      SEND_TYPING_INDICATOR: 'false',
      DATA_DIR: path.join(tmp, 'data'),
      AGENT_WORKSPACE_DIR: path.join(tmp, 'workspace'),
    });
    ensureWorkspaceInitialized(config);

    const db = new BondDatabase(':memory:');
    let boundGroup = '';
    const transport: WhatsAppTransport = {
      getStatus: () => 'connected',
      getQrDataUrl: () => null,
      getOwnJid: () => '919999999999@s.whatsapp.net',
      getTargetGroupJid: () => boundGroup,
      setTargetGroupJid: (jid) => {
        boundGroup = jid;
      },
      listGroups: async () => [{ jid: groupJid, subject: 'Finance Ops', participantCount: 6 }],
      sendTyping: async () => {},
      sendTextMessage: async () => 'out-1',
    };

    const brain: AgentBrain = {
      run: async () => ({
        should_reply: false,
        group_reply: null,
        internal_notes: '',
        requires_approval: false,
        approval_reason: null,
        skill_used: null,
        confidence: 1,
        warnings: [],
        extracted_document: null,
        planned_actions: [],
      }),
    };

    const orch = new AgentOrchestrator({
      config,
      db,
      transport,
      brain,
      runtimeState: new RuntimeControlPlane(db),
      getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null }),
    });

    let preflight: PreflightReport = {
      checkedAt: new Date().toISOString(),
      distro: { platform: 'linux', id: 'arch', name: 'Omarchy', family: 'arch', packageManager: 'pacman' },
      nodeVersion: 'v24.14.0',
      nodeSupported: true,
      claude: {
        name: 'claude',
        status: 'ready',
        binaryPath: '/usr/local/bin/claude',
        version: '2.1.350',
        detail: 'ok',
        installHint: null,
        authHint: null,
      },
      ffmpeg: {
        name: 'ffmpeg',
        status: 'ready',
        binaryPath: '/usr/bin/ffmpeg',
        version: '7.1',
        detail: 'ok',
        installHint: null,
        authHint: null,
      },
      whisper: {
        name: 'whisper',
        status: 'ready',
        binaryPath: '/usr/local/bin/whisper-cli',
        version: 'whisper-cli',
        detail: 'ok',
        installHint: null,
        authHint: null,
      },
      allCoreReady: true,
      voiceReady: true,
    };

    const server = new ControlCenterServer({
      config,
      db,
      transport,
      orchestrator: orch,
      getPreflight: () => preflight,
      setPreflight: (r) => {
        preflight = r;
      },
    });

    const { port } = await server.start('127.0.0.1', 0);
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: 'Bearer super-secret-pin', 'Content-Type': 'application/json' };

    try {
      // Unauthenticated request blocked
      const unauth = await fetch(`${base}/api/status`);
      expect(unauth.status).toBe(401);

      // Authenticated status works
      const statusRes = await fetch(`${base}/api/status`, { headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { preflight: PreflightReport };
      expect(statusJson.preflight.claude.status).toBe('ready');

      // The agent's instructions (AGENTS.md) are editable; nothing outside the workspace is.
      const save = await fetch(`${base}/api/workspace/file`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ path: 'AGENTS.md', content: '# Agent Bond\nBe brief.\n' }),
      });
      expect(save.status).toBe(200);
      expect(fs.readFileSync(path.join(config.agentWorkspaceDir, 'AGENTS.md'), 'utf8')).toContain('Be brief.');
      const blocked = await fetch(`${base}/api/workspace/file`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ path: '.claude/settings.json', content: '{}' }),
      });
      expect(blocked.status).toBe(500);

      // One-time sign-in link (`bond open`): needs the token to mint, works once, gives a 30-day session.
      expect((await fetch(`${base}/api/login-link`, { method: 'POST' })).status).toBe(401);
      const link = (await (await fetch(`${base}/api/login-link`, { method: 'POST', headers: authHeaders })).json()) as { path: string };
      expect(link.path).toMatch(/^\/login\/[A-Za-z0-9_-]{20,}$/);
      const first = await fetch(`${base}${link.path}`, { redirect: 'manual' });
      expect(first.status).toBe(302);
      expect(first.headers.get('location')).toBe('/');
      const cookie = first.headers.get('set-cookie') ?? '';
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/Max-Age=2592000/);
      const viaCookie = await fetch(`${base}/api/status`, { headers: { Cookie: cookie.split(';')[0] } });
      expect(viaCookie.status).toBe(200);
      const again = await fetch(`${base}${link.path}`, { redirect: 'manual' });
      expect(again.headers.get('location')).toBe('/?login=expired');
      expect(again.headers.get('set-cookie')).toBeNull();

      // Export CSV works
      const csvRes = await fetch(`${base}/api/export/csv`, { headers: authHeaders });
      expect(csvRes.status).toBe(200);
      expect(await csvRes.text()).toContain('Invoice #');
    } finally {
      await server.stop();
      db.close();
    }
  });
});
