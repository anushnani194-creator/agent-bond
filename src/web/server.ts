import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWNER_PREVIEW_REASON, type AgentOrchestrator } from '../agent/orchestrator.js';
import { describeTool, disallowTool, listAllowedTools } from '../agent/agentSettings.js';
import { listWorkspaceSkills } from '../agent/brain.js';
import { listClaudeConnectors, type ConnectorInfo } from '../agent/connectors.js';
import { exportSpreadsheets } from '../export/spreadsheet.js';
import { runPreflight } from '../preflight/detector.js';
import { buildSetupGuide } from '../preflight/setupFlow.js';
import { computeNextRunAt, type BondScheduler } from '../scheduler/scheduler.js';
import type { BondDatabase, PermissionRequestRecord } from '../storage/db.js';
import type { AppConfig, GroupTriggerMode, PreflightReport, ScheduleCadence, ScheduleDeliveryMode } from '../types.js';
import type { WhatsAppTransport } from '../whatsapp/gateway.js';

export interface WebServerDeps {
  config: AppConfig;
  db: BondDatabase;
  transport: WhatsAppTransport;
  orchestrator: AgentOrchestrator;
  getPreflight: () => PreflightReport;
  setPreflight: (report: PreflightReport) => void;
  scheduler?: BondScheduler;
}

const COOKIE_NAME = 'bond_session';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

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

async function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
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

function resolveWebDistDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'dist', 'ui'),
    path.resolve(__dirname, '..', 'ui'),
    path.resolve(__dirname, '..', '..', 'dist', 'ui'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

export class ControlCenterServer {
  private server: http.Server | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private ssePingTimer: NodeJS.Timeout | null = null;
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

    const events = [
      'log',
      'approval_created',
      'approval_updated',
      'message_recorded',
      'directory_synced',
      'control_updated',
      'task_completed',
      'permission_created',
      'permission_updated',
      'preview_created',
      'owner_chat',
    ];
    for (const ev of events) {
      deps.orchestrator.on(ev, () => broadcast(ev));
    }
    deps.scheduler?.on('job_executed', () => broadcast('job_executed'));

    // Push WhatsApp connection changes straight to the browser so the badge is never stale.
    const transportEvents = deps.transport as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    };
    if (typeof transportEvents.on === 'function') {
      transportEvents.on.call(deps.transport, 'status', () => broadcast('wa_status'));
    }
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

  /** SSE comment pings keep idle streams from being dropped by proxies/browsers. */
  private ensureSsePing(): void {
    if (this.ssePingTimer) return;
    this.ssePingTimer = setInterval(() => {
      for (const client of this.sseClients) client.write(': ping\n\n');
    }, 25_000);
    this.ssePingTimer.unref();
  }

  public async stop(): Promise<void> {
    if (this.ssePingTimer) clearInterval(this.ssePingTimer);
    this.ssePingTimer = null;
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    if (!this.server) return;
    const server = this.server;
    const closed = new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    // Open browser tabs hold keep-alive sockets; without this, close() never resolves.
    server.closeAllConnections();
    await closed;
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

  /** Permission request + human labels for the UI. */
  private describePermission(p: PermissionRequestRecord) {
    const group = p.groupJid ? this.deps.db.getSyncedGroup(p.groupJid) : null;
    const message = p.messageId ? this.deps.db.getMessageById(p.messageId) : null;
    return {
      ...p,
      groupSubject: group?.subject ?? null,
      messageBody: message?.role === 'member' ? message.body : null,
      senderName: message?.role === 'member' ? message.senderName : null,
      tools: p.tools.map((t) => ({ ...t, label: describeTool(t.tool) })),
    };
  }

  private connectorsCache: { at: number; items: ConnectorInfo[]; error: string | null } | null = null;
  private connectorsInFlight: Promise<void> | null = null;

  /** `claude mcp list` health-checks every connector (~10s), so it is cached and refreshed in the background. */
  private async getConnectors(
    refresh: boolean
  ): Promise<{ checking: boolean; checkedAt: string | null; items: ConnectorInfo[]; error: string | null }> {
    const stale = !this.connectorsCache || Date.now() - this.connectorsCache.at > 10 * 60_000;
    if ((refresh || stale) && !this.connectorsInFlight) {
      const bin = this.deps.getPreflight().claude.binaryPath ?? (this.deps.config.claudeBin || 'claude');
      this.connectorsInFlight = listClaudeConnectors(bin, this.deps.config.agentWorkspaceDir)
        .then((items) => {
          this.connectorsCache = { at: Date.now(), items, error: null };
        })
        .catch((err) => {
          this.connectorsCache = {
            at: Date.now(),
            items: this.connectorsCache?.items ?? [],
            error: err instanceof Error ? err.message : String(err),
          };
        })
        .finally(() => {
          this.connectorsInFlight = null;
        });
    }
    return {
      checking: this.connectorsInFlight !== null,
      checkedAt: this.connectorsCache ? new Date(this.connectorsCache.at).toISOString() : null,
      items: this.connectorsCache?.items ?? [],
      error: this.connectorsCache?.error ?? null,
    };
  }

  private resolveSafeWorkspacePath(relPath: string): string {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const allowed = clean === 'AGENTS.md' || (clean.startsWith('memory/') && clean.endsWith('.md') && !clean.includes('..'));
    if (!allowed) {
      throw new Error('Only AGENTS.md and memory notes can be edited here');
    }
    const resolved = path.resolve(this.deps.config.agentWorkspaceDir, clean);
    const root = path.resolve(this.deps.config.agentWorkspaceDir);
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      throw new Error('Path traversal blocked');
    }
    return resolved;
  }

  private tryServeStaticAsset(pathname: string, res: ServerResponse): boolean {
    const webDist = resolveWebDistDir();
    if (!webDist) return false;

    if (pathname === '/' || pathname === '/index.html') {
      const indexPath = path.join(webDist, 'index.html');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      fs.createReadStream(indexPath).pipe(res);
      return true;
    }

    if (pathname.startsWith('/assets/') || /\.(js|css|svg|png|ico|woff2|json)$/.test(pathname)) {
      const clean = pathname.replace(/^\/+/, '');
      const full = path.resolve(webDist, clean);
      if (full.startsWith(webDist + path.sep) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full).toLowerCase();
        res.writeHead(200, {
          'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
          'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        });
        fs.createReadStream(full).pipe(res);
        return true;
      }
    }

    return false;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';

    // Serve React SPA or static assets
    if (method === 'GET' && !url.pathname.startsWith('/api/')) {
      if (this.tryServeStaticAsset(url.pathname, res)) {
        return;
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Agent Bond</title><p style="font-family:sans-serif">The web app is not built yet. Run <code>npm run build</code>.</p>');
        return;
      }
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

    if (method === 'POST' && url.pathname === '/api/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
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
      res.write('retry: 3000\n');
      res.write('data: {"type":"connected"}\n\n');
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
      this.ensureSsePing();
      return;
    }

    // Status & Overview
    if (method === 'GET' && url.pathname === '/api/status') {
      const preflight = this.deps.getPreflight();
      const syncedGroups = this.deps.db.listSyncedGroups();
      sendJson(res, 200, {
        preflight,
        setupSteps: buildSetupGuide(preflight),
        whatsapp: {
          status: this.deps.transport.getStatus(),
          qrDataUrl: this.deps.transport.getQrDataUrl(),
          ownJid: this.deps.transport.getOwnJid(),
          connection: this.deps.transport.getConnectionInfo?.() ?? null,
          enabled: this.deps.db.getSetting('whatsapp_enabled') !== 'false',
          lastDirectorySyncAt: this.deps.orchestrator.getLastFullDirectorySyncAt(),
        },
        queue: {
          pending: this.deps.orchestrator.queue.size(),
          processing: this.deps.orchestrator.queue.isProcessing(),
        },
        control: this.deps.orchestrator.runtimeState.getSnapshot(),
        counts: {
          activeGroups: syncedGroups.filter((g) => g.isActive).length,
          totalGroups: syncedGroups.length,
          totalContacts: this.deps.db.countSyncedContacts(),
          // Chat drafts (@group previews) live inline in Chat, not in Needs me.
          pendingApprovals: this.deps.db
            .listApprovals('pending', 200)
            .filter((a) => !a.reasonsJson.includes(OWNER_PREVIEW_REASON)).length,
          pendingPermissions: this.deps.db.listPermissionRequests('pending', 200).length,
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

    // Live Sync Groups & Contacts Button!
    if (method === 'POST' && url.pathname === '/api/sync') {
      const waStatus = this.deps.transport.getStatus();
      if (waStatus !== 'connected') {
        sendJson(res, 409, {
          error: `WhatsApp is ${waStatus.replace('_', ' ')} — sync will run automatically once it reconnects.`,
        });
        return;
      }
      const result = await this.deps.orchestrator.syncDirectoryFromTransport();
      sendJson(res, 200, {
        ok: true,
        syncedAt: result.syncedAt,
        groupsSynced: result.groups.length,
        contactsSynced: result.contacts.length,
        groups: this.deps.db.listSyncedGroups(),
        contacts: this.deps.db.listSyncedContacts(),
      });
      return;
    }

    // Pause / resume the agent everywhere
    if (method === 'GET' && url.pathname === '/api/control') {
      sendJson(res, 200, { control: this.deps.orchestrator.runtimeState.getSnapshot() });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/control') {
      const body = await readJsonBody(req);
      const rt = this.deps.orchestrator.runtimeState;
      if (typeof body['masterPaused'] === 'boolean') rt.setMasterPaused(body['masterPaused']);
      if (typeof body['debounceMs'] === 'number') rt.setDebounceMs(body['debounceMs']);
      const snap = rt.getSnapshot();
      this.deps.orchestrator.emit('control_updated', snap);
      sendJson(res, 200, { ok: true, control: snap });
      return;
    }

    // The Owner's chat with the agent: `@group …` drafts for a group, anything else is a private question.
    if (method === 'POST' && url.pathname === '/api/command') {
      const body = await readJsonBody(req);
      const text = String(body['text'] ?? '').trim();
      if (!text) {
        sendJson(res, 400, { error: 'Command text cannot be empty' });
        return;
      }
      // The web Chat page is one persistent thread: store both sides.
      const ownerEntry = this.deps.db.addOwnerChat('owner', text);
      this.deps.orchestrator.emit('owner_chat', ownerEntry);
      let result;
      try {
        result = await this.deps.orchestrator.handleOwnerCommand(text);
      } catch (err) {
        result = { ok: false, replyText: `Something went wrong: ${err instanceof Error ? err.message : String(err)}` };
      }
      const replyText = String(result.replyText ?? '')
        .replace(/^\[Bond\]\s*/, '')
        .trim();
      const agentEntry = this.deps.db.addOwnerChat('agent', replyText || 'Done.', {
        ok: result.ok,
        action: 'action' in result ? result.action : undefined,
        targetJid: 'targetJid' in result ? result.targetJid : undefined,
        approvalId: 'approvalId' in result ? result.approvalId : undefined,
        permissionRequestId: 'permissionRequestId' in result ? result.permissionRequestId : undefined,
      });
      this.deps.orchestrator.emit('owner_chat', agentEntry);
      sendJson(res, 200, { ...result, chat: { owner: ownerEntry, agent: agentEntry } });
      return;
    }

    // Unified Chat feed: every group's messages + agent replies + the Owner thread + approvals
    if (method === 'GET' && url.pathname === '/api/feed') {
      const groupJid = url.searchParams.get('groupJid')?.trim() || undefined;
      const limit = Math.min(500, Math.max(20, Number(url.searchParams.get('limit') ?? 200) || 200));
      const groupsByJid = new Map(this.deps.db.listSyncedGroups().map((g) => [g.jid, g]));
      const messages = this.deps.db.listFeedMessages({ groupJid, limit });
      const ownerChat = this.deps.db
        .listOwnerChat(limit)
        .filter((c) => !groupJid || (c.meta as { targetJid?: string } | null)?.targetJid === groupJid);
      const approvals = this.deps.db.listApprovals(undefined, 200).filter((a) => !groupJid || a.groupJid === groupJid);
      const enrich = (a: (typeof approvals)[number]) => ({
        ...a,
        isPreview: a.reasonsJson.includes(OWNER_PREVIEW_REASON),
        groupSubject: groupsByJid.get(a.groupJid)?.subject ?? a.groupJid,
        messageBody: this.deps.db.getMessageById(a.messageId)?.body ?? '',
      });
      sendJson(res, 200, {
        messages: messages.map((m) => ({
          id: m.id,
          groupJid: m.groupJid,
          role: m.role,
          senderName: m.senderName,
          mediaType: m.mediaType,
          body: m.body,
          transcript: m.transcript,
          hasAttachment: Boolean(m.attachmentPath),
          attachmentName: m.attachmentPath ? path.basename(m.attachmentPath) : null,
          timestampMs: m.timestampMs,
          taskStatus: m.taskStatus,
        })),
        ownerChat,
        approvals: approvals.map(enrich),
        permissions: this.deps.db
          .listPermissionRequests('all', 100)
          .filter((p) => !groupJid || p.groupJid === groupJid)
          .map((p) => this.describePermission(p)),
        processingGroups: this.deps.db.listProcessingTaskGroups(),
      });
      return;
    }

    // Groups: list and per-group settings
    if (method === 'GET' && url.pathname === '/api/groups') {
      const synced = this.deps.db.listSyncedGroups();
      // `?synced=1` skips the live WhatsApp query (slow with hundreds of groups); the UI uses it on every refresh.
      const liveGroups =
        url.searchParams.get('synced') === '1' ? [] : await this.deps.transport.listGroups().catch(() => []);
      sendJson(res, 200, { groups: liveGroups, syncedGroups: synced });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/groups/config') {
      const body = await readJsonBody(req);
      const jid = String(body['jid'] ?? '').trim();
      if (!jid.endsWith('@g.us')) {
        sendJson(res, 400, { error: 'Valid group JID is required' });
        return;
      }
      const updated = this.deps.db.updateGroupConfig(jid, {
        handle: typeof body['handle'] === 'string' ? body['handle'] : undefined,
        isActive: typeof body['isActive'] === 'boolean' ? body['isActive'] : undefined,
        isPaused: typeof body['isPaused'] === 'boolean' ? body['isPaused'] : undefined,
        triggerMode:
          body['triggerMode'] === 'mention_only' || body['triggerMode'] === 'all_work'
            ? (body['triggerMode'] as GroupTriggerMode)
            : undefined,
        replyToOwnerTriggers:
          typeof body['replyToOwnerTriggers'] === 'boolean' ? body['replyToOwnerTriggers'] : undefined,
        toneInstructions: typeof body['toneInstructions'] === 'string' ? body['toneInstructions'] : undefined,
        replySignature: typeof body['replySignature'] === 'string' ? body['replySignature'] : undefined,
      });
      if (!updated) {
        sendJson(res, 404, { error: 'Group not found' });
        return;
      }
      this.deps.orchestrator.refreshTransportActiveGroups();
      sendJson(res, 200, { ok: true, group: updated });
      return;
    }

    // Persistent Scheduled Jobs CRUD + Run Now
    if (method === 'GET' && url.pathname === '/api/schedules') {
      sendJson(res, 200, { jobs: this.deps.db.listScheduledJobs() });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/schedules') {
      const body = await readJsonBody(req);
      const name = String(body['name'] ?? '').trim();
      const groupJid = String(body['groupJid'] ?? '').trim();
      const cadence = String(body['cadence'] ?? 'daily') as ScheduleCadence;
      const scheduleExpr = String(body['scheduleExpr'] ?? '09:00').trim();
      const prompt = String(body['prompt'] ?? '').trim();
      if (!name || !prompt || !['once', 'daily', 'weekly', 'monthly', 'cron'].includes(cadence)) {
        sendJson(res, 400, { error: 'name, prompt, and valid cadence are required' });
        return;
      }
      const runAtIso = typeof body['runAtIso'] === 'string' && body['runAtIso'].trim() ? body['runAtIso'].trim() : null;
      const nextRunAt = computeNextRunAt({ cadence, scheduleExpr, runAtIso });
      const job = this.deps.db.createScheduledJob({
        name,
        groupJid,
        cadence,
        scheduleExpr,
        runAtIso,
        timezone: typeof body['timezone'] === 'string' ? body['timezone'] : 'Asia/Kolkata',
        prompt,
        skillName: typeof body['skillName'] === 'string' && body['skillName'] ? body['skillName'] : null,
        deliveryMode: body['deliveryMode'] === 'approval_first' ? 'approval_first' : 'direct_send',
        runDuringSleep: Boolean(body['runDuringSleep']),
        enabled: body['enabled'] !== false,
        nextRunAt,
      });
      sendJson(res, 200, { ok: true, job });
      return;
    }

    const schedRunMatch = /^\/api\/schedules\/(\d+)\/run$/.exec(url.pathname);
    if (method === 'POST' && schedRunMatch) {
      const id = Number(schedRunMatch[1]);
      if (this.deps.scheduler) {
        const summary = await this.deps.scheduler.runJobNow(id);
        sendJson(res, 200, { ok: true, summary });
      } else {
        const job = this.deps.db.getScheduledJobById(id);
        if (!job) {
          sendJson(res, 404, { error: 'Scheduled job not found' });
          return;
        }
        const summary = await this.deps.orchestrator.executeScheduledJob(job);
        sendJson(res, 200, { ok: true, summary });
      }
      return;
    }

    const schedMatch = /^\/api\/schedules\/(\d+)$/.exec(url.pathname);
    if (schedMatch && method === 'PATCH') {
      const id = Number(schedMatch[1]);
      const body = await readJsonBody(req);
      const updated = this.deps.db.updateScheduledJob(id, {
        name: typeof body['name'] === 'string' ? body['name'] : undefined,
        groupJid: typeof body['groupJid'] === 'string' ? body['groupJid'] : undefined,
        cadence: ['once', 'daily', 'weekly', 'monthly', 'cron'].includes(String(body['cadence']))
          ? (body['cadence'] as ScheduleCadence)
          : undefined,
        scheduleExpr: typeof body['scheduleExpr'] === 'string' ? body['scheduleExpr'] : undefined,
        prompt: typeof body['prompt'] === 'string' ? body['prompt'] : undefined,
        deliveryMode:
          body['deliveryMode'] === 'direct_send' || body['deliveryMode'] === 'approval_first'
            ? (body['deliveryMode'] as ScheduleDeliveryMode)
            : undefined,
        runDuringSleep: typeof body['runDuringSleep'] === 'boolean' ? body['runDuringSleep'] : undefined,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
      });
      sendJson(res, 200, { ok: true, job: updated });
      return;
    }

    if (schedMatch && method === 'DELETE') {
      this.deps.db.deleteScheduledJob(Number(schedMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }

    // Approvals
    if (method === 'GET' && url.pathname === '/api/approvals') {
      const statusParam = url.searchParams.get('status') as
        | 'pending'
        | 'approved_sent'
        | 'approved_silent'
        | 'rejected'
        | null;
      const groupsByJid = new Map(this.deps.db.listSyncedGroups().map((g) => [g.jid, g]));
      const approvals = this.deps.db.listApprovals(statusParam ?? undefined, 100).map((a) => ({
        ...a,
        isPreview: a.reasonsJson.includes(OWNER_PREVIEW_REASON),
        groupSubject: groupsByJid.get(a.groupJid)?.subject ?? a.groupJid,
        groupHandle: groupsByJid.get(a.groupJid)?.handle ?? '',
        messageBody: this.deps.db.getMessageById(a.messageId)?.body ?? '',
      }));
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

    // Attachments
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

    if (method === 'GET' && url.pathname === '/api/logs') {
      sendJson(res, 200, { logs: this.deps.db.listLogs(150) });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/documents') {
      const groupJid = url.searchParams.get('groupJid')?.trim();
      const docs = groupJid
        ? this.deps.db.listDocumentsByGroup(groupJid, 200)
        : this.deps.db.listDocuments(undefined, 200);
      sendJson(res, 200, { documents: docs });
      return;
    }

    // -------- Agent page: brain (Claude / Codex), connectors, permissions, skills --------
    if (method === 'GET' && url.pathname === '/api/agent') {
      const ws = this.deps.config.agentWorkspaceDir;
      const preflight = this.deps.getPreflight();
      const rt = this.deps.orchestrator.runtimeState;
      sendJson(res, 200, {
        provider: rt.getProvider(),
        fallbackEnabled: rt.isFallbackEnabled(),
        rateLimitedUntil: rt.getRateLimitedUntilIso(),
        providers: {
          claude: {
            cli: preflight.claude,
            model: rt.getModel('claude') || this.deps.config.claudeModel,
            models: [
              { id: 'sonnet', label: 'Sonnet', hint: 'Balanced — best for most groups' },
              { id: 'opus', label: 'Opus', hint: 'Smartest — slower, uses more of your plan' },
              { id: 'haiku', label: 'Haiku', hint: 'Fastest and lightest' },
            ],
          },
          codex: {
            cli: preflight.codex ?? null,
            model: rt.getModel('codex') || '',
            models: [{ id: '', label: 'Default', hint: 'The model set in your Codex config' }],
          },
        },
        whatsapp: {
          enabled: this.deps.db.getSetting('whatsapp_enabled') !== 'false',
          status: this.deps.transport.getStatus(),
          ownJid: this.deps.transport.getOwnJid(),
          qrDataUrl: this.deps.transport.getQrDataUrl(),
          connection: this.deps.transport.getConnectionInfo?.() ?? null,
        },
        allowedTools: listAllowedTools(ws).map((t) => ({ id: t, label: describeTool(t) })),
        skills: listWorkspaceSkills(ws),
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/settings') {
      const body = await readJsonBody(req);
      const rt = this.deps.orchestrator.runtimeState;
      if (body['provider'] === 'claude' || body['provider'] === 'codex') rt.setProvider(body['provider']);
      if (typeof body['fallbackEnabled'] === 'boolean') rt.setFallbackEnabled(body['fallbackEnabled']);
      if (typeof body['claudeModel'] === 'string') {
        if (!['sonnet', 'opus', 'haiku'].includes(body['claudeModel'])) {
          sendJson(res, 400, { error: 'Claude model must be sonnet, opus or haiku' });
          return;
        }
        rt.setModel('claude', body['claudeModel']);
      }
      if (typeof body['codexModel'] === 'string') rt.setModel('codex', body['codexModel'].trim() || null);
      this.deps.orchestrator.log('info', 'agent', 'Agent brain settings changed.', rt.getSnapshot());
      sendJson(res, 200, { ok: true, control: rt.getSnapshot() });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/disallow') {
      const body = await readJsonBody(req);
      const tool = String(body['tool'] ?? '').trim();
      if (!tool) {
        sendJson(res, 400, { error: 'tool is required' });
        return;
      }
      disallowTool(this.deps.config.agentWorkspaceDir, tool);
      this.deps.orchestrator.log('info', 'permission', `${describeTool(tool)} will ask you again before use.`);
      sendJson(res, 200, { ok: true });
      return;
    }

    // Connectors come from the Claude CLI itself (claude.ai integrations + `claude mcp add`).
    if (method === 'GET' && url.pathname === '/api/agent/connectors') {
      sendJson(res, 200, await this.getConnectors(url.searchParams.get('refresh') === '1'));
      return;
    }

    // -------- Permission requests: tool calls the agent's CLI refused, waiting for the Owner --------
    if (method === 'GET' && url.pathname === '/api/permission-requests') {
      sendJson(res, 200, {
        requests: this.deps.db.listPermissionRequests('pending', 100).map((p) => this.describePermission(p)),
      });
      return;
    }

    const permResolve = /^\/api\/permission-requests\/(\d+)\/resolve$/.exec(url.pathname);
    if (method === 'POST' && permResolve) {
      const body = await readJsonBody(req);
      const decision = String(body['decision'] ?? '');
      if (decision !== 'allow_once' && decision !== 'allow_always' && decision !== 'deny') {
        sendJson(res, 400, { error: 'decision must be allow_once, allow_always or deny' });
        return;
      }
      const id = Number(permResolve[1]);
      const reqRec = this.deps.db.getPermissionRequest(id);
      if (!reqRec || reqRec.status !== 'pending') {
        sendJson(res, 409, { error: 'This request was already answered.' });
        return;
      }
      // The agent continues in the background (it can take a while); the UI updates via events.
      void this.deps.orchestrator
        .resolvePermission(id, decision)
        .catch((err) => this.deps.orchestrator.log('error', 'permission', `Could not continue: ${String(err)}`));
      sendJson(res, 200, { ok: true });
      return;
    }

    const waMatch = /^\/api\/whatsapp\/(connect|disconnect|relink)$/.exec(url.pathname);
    if (method === 'POST' && waMatch) {
      const t = this.deps.transport;
      if (!t.start || !t.stop) {
        sendJson(res, 400, { error: 'This WhatsApp transport cannot be switched on or off.' });
        return;
      }
      const action = waMatch[1];
      if (action === 'disconnect') {
        this.deps.db.setSetting('whatsapp_enabled', 'false');
        await t.stop();
        this.deps.orchestrator.log('warn', 'whatsapp', 'WhatsApp switched OFF from the web app.');
      } else {
        if (action === 'relink') {
          // Forget this linked device so a fresh QR code is shown.
          await t.stop();
          fs.rmSync(path.join(this.deps.config.dataDir, 'auth'), { recursive: true, force: true });
          this.deps.orchestrator.log('warn', 'whatsapp', 'WhatsApp link reset — scan the new QR code.');
        }
        this.deps.db.setSetting('whatsapp_enabled', 'true');
        void t.start().catch((err) =>
          this.deps.orchestrator.log('error', 'whatsapp', `Could not start WhatsApp: ${String(err)}`)
        );
        if (action === 'connect') this.deps.orchestrator.log('info', 'whatsapp', 'WhatsApp switched ON from the web app.');
      }
      sendJson(res, 200, { ok: true, status: t.getStatus() });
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

    // Excel / CSV Exports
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
