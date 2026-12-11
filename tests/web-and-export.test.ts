import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBrain } from '../src/agent/claudeRunner.js';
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

  it('enforces token auth and serves status, group binding, MCP editor, and exports over HTTP', async () => {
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
      setSelfChatApprovalsEnabled: () => {},
      listGroups: async () => [{ jid: groupJid, subject: 'Finance Ops', participantCount: 6 }],
      sendTyping: async () => {},
      sendTextMessage: async () => 'out-1',
      sendSelfChatMessage: async () => 'self-1',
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
      getTranscriberOptions: () => ({ ffmpegBin: null, whisperBin: null, whisperModel: 'base' }),
      getClaudeBin: () => 'claude',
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

      // List and bind single WhatsApp group
      const grpRes = await fetch(`${base}/api/groups/select`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ groupJid }),
      });
      expect(grpRes.status).toBe(200);
      expect(boundGroup).toBe(groupJid);

      // Save .mcp.json for Stripe
      const mcpRes = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          content: JSON.stringify({ mcpServers: { stripe: { command: 'npx', args: ['-y', '@stripe/mcp'] } } }),
        }),
      });
      expect(mcpRes.status).toBe(200);
      expect(fs.existsSync(path.join(config.agentWorkspaceDir, '.mcp.json'))).toBe(true);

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
