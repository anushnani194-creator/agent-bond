import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { AgentOrchestrator } from '../agent/orchestrator.js';
import { discoverWorkspaceAssets } from '../agent/claudeRunner.js';
import { exportSpreadsheets } from '../export/spreadsheet.js';
import { runPreflight } from '../preflight/detector.js';
import { buildSetupGuide } from '../preflight/setupFlow.js';
import type { BondDatabase } from '../storage/db.js';
import { searchGroupHistory } from '../storage/historySearch.js';
import type { AppConfig, PreflightReport } from '../types.js';
import type { WhatsAppTransport } from '../whatsapp/gateway.js';
import { renderControlCenterHtml } from './ui.js';

export interface LearningController {
  runReflection(): Promise<{ created: number }>;
  acceptProposal(id: number): Promise<void>;
  dismissProposal(id: number): Promise<void>;
  rollbackProposal(id: number): Promise<void>;
}

export interface WebServerDeps {
  config: AppConfig;
  db: BondDatabase;
  transport: WhatsAppTransport;
  orchestrator: AgentOrchestrator;
  getPreflight: () => PreflightReport;
  setPreflight: (report: PreflightReport) => void;
  learning?: LearningController;
}

const COOKIE_NAME = 'bond_session';

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export class ControlCenterServer {
  private server: http.Server | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private readonly sessionHash: string;

  constructor(private readonly deps: WebServerDeps) {
    this.sessionHash = crypto
      .createHash('sha256')
      .update(`agent-bond:${deps.config.webAuthToken}`)
      .digest('hex');

    const broadcast = (type: string) => {
      const line = `data: ${JSON.stringify({ type, at: Date.now() })}\n\n`;
      for (const client of this.sseClients) {
        client.write(line);
      }
    };
    deps.orchestrator.on('log', () => broadcast('log'));
    deps.orchestrator.on('approval_created', () => broadcast('approval_created'));
    deps.orchestrator.on('approval_updated', () => broadcast('approval_updated'));
    deps.orchestrator.on('message_recorded', () => broadcast('message_recorded'));
  }

  public async start(host?: string, port?: number): Promise<{ host: string; port: number }> {
    const bindHost = host ?? this.deps.config.webHost;
    const bindPort = port ?? this.deps.config.webPort;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(bindPort, bindHost, () => resolve());
    });

    const addr = this.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
    return { host: bindHost, port: actualPort };
  }

  public async stop(): Promise<void> {
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }

  private isAuthenticated(req: IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (safeEqual(token, this.deps.config.webAuthToken)) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[COOKIE_NAME] && safeEqual(cookies[COOKIE_NAME], this.sessionHash)) {
      return true;
    }
    return false;
  }

  private resolveSafeWorkspacePath(relPath: string): string {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const allowed =
      (clean.startsWith('memory/') && clean.endsWith('.md')) ||
      (clean.startsWith('.claude/skills/') && clean.endsWith('/SKILL.md')) ||
      clean === 'CLAUDE.md';
    if (!allowed) {
      throw new Error('Path outside allowed memory/skills workspace');
    }
    const resolved = path.resolve(this.deps.config.agentWorkspaceDir, clean);
    const root = path.resolve(this.deps.config.agentWorkspaceDir);
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      throw new Error('Path traversal blocked');
    }
    return resolved;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';

    // Root HTML UI (loads login screen if unauthenticated)
    if (method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderControlCenterHtml());
      return;
    }

    // Login endpoint
    if (method === 'POST' && url.pathname === '/api/login') {
      const body = await readJsonBody(req);
      const token = String(body['token'] ?? '');
      if (!safeEqual(token, this.deps.config.webAuthToken)) {
        sendJson(res, 401, { error: 'Invalid auth token' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `${COOKIE_NAME}=${this.sessionHash}; HttpOnly; SameSite=Strict; Path=/`,
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // All other /api/* routes require auth
    if (!this.isAuthenticated(req)) {
      sendJson(res, 401, { error: 'Authentication required' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('data: {"type":"connected"}\n\n');
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
      return;
    }

    if (method === 'GET' && url.pathname === '/api/status') {
      const preflight = this.deps.getPreflight();
      sendJson(res, 200, {
        preflight,
        setupSteps: buildSetupGuide(preflight),
        whatsapp: {
          status: this.deps.transport.getStatus(),
          qrDataUrl: this.deps.transport.getQrDataUrl(),
          ownJid: this.deps.transport.getOwnJid(),
          targetGroupJid: this.deps.transport.getTargetGroupJid(),
        },
        queue: {
          pending: this.deps.orchestrator.queue.size(),
          processing: this.deps.orchestrator.queue.isProcessing(),
        },
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/preflight/recheck') {
      const report = await runPreflight(this.deps.config);
      this.deps.setPreflight(report);
      sendJson(res, 200, { preflight: report, setupSteps: buildSetupGuide(report) });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/groups') {
      const groups = await this.deps.transport.listGroups();
      sendJson(res, 200, { groups });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/groups/select') {
      const body = await readJsonBody(req);
      const groupJid = String(body['groupJid'] ?? '').trim();
      if (!groupJid.endsWith('@g.us')) {
        sendJson(res, 400, { error: 'Group JID must end with @g.us' });
        return;
      }
      this.deps.config.targetGroupJid = groupJid;
      this.deps.transport.setTargetGroupJid(groupJid);
      this.deps.db.setSetting('target_group_jid', groupJid);
      this.deps.orchestrator.log('info', 'setup', `Bound Agent Bond to single WhatsApp group: ${groupJid}`);
      sendJson(res, 200, { ok: true, groupJid });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/approvals') {
      const statusParam = url.searchParams.get('status') as
        | 'pending'
        | 'approved_sent'
        | 'approved_silent'
        | 'rejected'
        | null;
      const approvals = this.deps.db.listApprovals(statusParam ?? undefined, 100);
      sendJson(res, 200, { approvals });
      return;
    }

    const resolveMatch = /^\/api\/approvals\/(\d+)\/resolve$/.exec(url.pathname);
    if (method === 'POST' && resolveMatch) {
      const id = Number(resolveMatch[1]);
      const body = await readJsonBody(req);
      const action = String(body['action'] ?? '') as 'approve_send' | 'approve_silent' | 'reject';
      if (!['approve_send', 'approve_silent', 'reject'].includes(action)) {
        sendJson(res, 400, { error: 'Invalid approval action' });
        return;
      }
      const updated = await this.deps.orchestrator.resolveApproval(id, action, {
        editedReply: body['editedReply'] !== undefined ? String(body['editedReply']) : undefined,
        ownerNote: body['ownerNote'] !== undefined ? String(body['ownerNote']) : undefined,
      });
      sendJson(res, 200, { approval: updated });
      return;
    }

    const attMatch = /^\/api\/attachments\/(\d+)$/.exec(url.pathname);
    if (method === 'GET' && attMatch) {
      const msg = this.deps.db.getMessageById(Number(attMatch[1]));
      if (!msg?.attachmentPath || !fs.existsSync(msg.attachmentPath)) {
        sendJson(res, 404, { error: 'Attachment not found' });
        return;
      }
      const allowedRoot = path.resolve(this.deps.config.dataDir, 'attachments');
      const target = path.resolve(msg.attachmentPath);
      if (!target.startsWith(allowedRoot + path.sep)) {
        sendJson(res, 403, { error: 'Forbidden attachment path' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': msg.attachmentMime || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${path.basename(target)}"`,
      });
      fs.createReadStream(target).pipe(res);
      return;
    }

    if (method === 'GET' && url.pathname === '/api/messages') {
      const q = url.searchParams.get('q')?.trim();
      const groupJid = this.deps.transport.getTargetGroupJid() || this.deps.config.targetGroupJid;
      if (q && groupJid) {
        sendJson(res, 200, { hits: searchGroupHistory(this.deps.db, groupJid, q, 25) });
        return;
      }
      const messages = groupJid ? this.deps.db.getRecentMessages(groupJid, 50) : [];
      sendJson(res, 200, { messages });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/logs') {
      sendJson(res, 200, { logs: this.deps.db.listLogs(150) });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/documents') {
      sendJson(res, 200, { documents: this.deps.db.listDocuments(undefined, 200) });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/rules') {
      sendJson(res, 200, {
        autoApproveMaxAmount: this.deps.config.autoApproveMaxAmount,
        minAutoApproveConfidence: this.deps.config.minAutoApproveConfidence,
        sensitiveActionPrefixes: this.deps.config.sensitiveActionPrefixes,
        selfChatApprovalsEnabled: this.deps.config.selfChatApprovalsEnabled,
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/rules') {
      const body = await readJsonBody(req);
      if (typeof body['autoApproveMaxAmount'] === 'number' && body['autoApproveMaxAmount'] >= 0) {
        this.deps.config.autoApproveMaxAmount = body['autoApproveMaxAmount'];
        this.deps.db.setSetting('auto_approve_max_amount', String(body['autoApproveMaxAmount']));
      }
      if (
        typeof body['minAutoApproveConfidence'] === 'number' &&
        body['minAutoApproveConfidence'] >= 0 &&
        body['minAutoApproveConfidence'] <= 1
      ) {
        this.deps.config.minAutoApproveConfidence = body['minAutoApproveConfidence'];
        this.deps.db.setSetting(
          'min_auto_approve_confidence',
          String(body['minAutoApproveConfidence'])
        );
      }
      if (typeof body['sensitiveActionPrefixes'] === 'string') {
        const list = body['sensitiveActionPrefixes']
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        this.deps.config.sensitiveActionPrefixes = list;
        this.deps.db.setSetting('sensitive_action_prefixes', list.join(','));
      }
      if (typeof body['selfChatApprovalsEnabled'] === 'boolean') {
        this.deps.config.selfChatApprovalsEnabled = body['selfChatApprovalsEnabled'];
        this.deps.transport.setSelfChatApprovalsEnabled(body['selfChatApprovalsEnabled']);
        this.deps.db.setSetting(
          'self_chat_approvals_enabled',
          String(body['selfChatApprovalsEnabled'])
        );
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/mcp') {
      const livePath = path.join(this.deps.config.agentWorkspaceDir, '.mcp.json');
      const examplePath = path.join(this.deps.config.agentWorkspaceDir, '.mcp.json.example');
      const content = fs.existsSync(livePath)
        ? fs.readFileSync(livePath, 'utf8')
        : fs.existsSync(examplePath)
          ? fs.readFileSync(examplePath, 'utf8')
          : '{\n  "mcpServers": {}\n}\n';
      sendJson(res, 200, { exists: fs.existsSync(livePath), content });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/mcp') {
      const body = await readJsonBody(req);
      const raw = String(body['content'] ?? '');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed !== 'object' || parsed === null) {
        sendJson(res, 400, { error: '.mcp.json must be a JSON object' });
        return;
      }
      const livePath = path.join(this.deps.config.agentWorkspaceDir, '.mcp.json');
      fs.writeFileSync(livePath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
      this.deps.orchestrator.log('info', 'mcp', 'Updated agent-workspace/.mcp.json');
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/workspace/file') {
      const rel = url.searchParams.get('path') ?? '';
      const full = this.resolveSafeWorkspacePath(rel);
      const content = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
      sendJson(res, 200, { path: rel, content });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/workspace/file') {
      const body = await readJsonBody(req);
      const rel = String(body['path'] ?? '');
      const content = String(body['content'] ?? '');
      const full = this.resolveSafeWorkspacePath(rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      this.deps.orchestrator.log('info', 'workspace', `Updated workspace file: ${rel}`);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/learning') {
      const assets = discoverWorkspaceAssets(this.deps.config.agentWorkspaceDir);
      sendJson(res, 200, {
        proposals: this.deps.db.listLearningProposals(undefined, 50),
        feedback: this.deps.db.listFeedback(false, 50),
        skills: assets.skills,
        memoryFiles: assets.memoryFiles,
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/learning/teach') {
      const body = await readJsonBody(req);
      const note = String(body['note'] ?? '').trim();
      if (!note) {
        sendJson(res, 400, { error: 'Teaching note cannot be empty' });
        return;
      }
      const rec = this.deps.db.addFeedback({
        source: 'manual_teach',
        afterText: note,
        note: 'Direct Owner rule taught via Private Web Control Center.',
      });
      this.deps.orchestrator.log('info', 'learning', 'Owner taught new rule via Web UI.');
      sendJson(res, 200, { feedback: rec });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/learning/reflect') {
      if (!this.deps.learning) {
        sendJson(res, 501, { error: 'Learning engine not attached' });
        return;
      }
      const out = await this.deps.learning.runReflection();
      sendJson(res, 200, out);
      return;
    }

    const propMatch = /^\/api\/learning\/proposals\/(\d+)\/(accept|dismiss|rollback)$/.exec(
      url.pathname
    );
    if (method === 'POST' && propMatch) {
      if (!this.deps.learning) {
        sendJson(res, 501, { error: 'Learning engine not attached' });
        return;
      }
      const id = Number(propMatch[1]);
      const act = propMatch[2];
      if (act === 'accept') await this.deps.learning.acceptProposal(id);
      else if (act === 'dismiss') await this.deps.learning.dismissProposal(id);
      else await this.deps.learning.rollbackProposal(id);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && (url.pathname === '/api/export/xlsx' || url.pathname === '/api/export/csv')) {
      const exported = await exportSpreadsheets(this.deps.db, this.deps.config.dataDir);
      const isXlsx = url.pathname.endsWith('/xlsx');
      const filePath = isXlsx ? exported.xlsxPath : exported.csvPath;
      res.writeHead(200, {
        'Content-Type': isXlsx
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${isXlsx ? 'invoices.xlsx' : 'invoices.csv'}"`,
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }
}
