import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentOrchestrator } from '../agent/orchestrator.js';
import { discoverWorkspaceAssets } from '../agent/claudeRunner.js';
import { importWhatsAppChatExport } from '../control/chatImport.js';
import { exportSpreadsheets } from '../export/spreadsheet.js';
import { runPreflight } from '../preflight/detector.js';
import { buildSetupGuide } from '../preflight/setupFlow.js';
import { computeNextRunAt, type BondScheduler } from '../scheduler/scheduler.js';
import type { BondDatabase } from '../storage/db.js';
import { searchGroupHistory } from '../storage/historySearch.js';
import type {
  AppConfig,
  ControlSurfaceMode,
  GroupTriggerMode,
  PermissionRuleType,
  PermissionTier,
  PreflightReport,
  ScheduleCadence,
  ScheduleDeliveryMode,
  WorkingHoursSchedule,
} from '../types.js';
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
    path.resolve(process.cwd(), 'dist', 'web'),
    path.resolve(__dirname, '..', 'web'),
    path.resolve(__dirname, '..', '..', 'dist', 'web'),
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
      'overnight_created',
      'overnight_updated',
      'restricted_alert',
      'one_time_dm_sent',
      'task_completed',
    ];
    for (const ev of events) {
      deps.orchestrator.on(ev, () => broadcast(ev));
    }
    deps.scheduler?.on('job_executed', () => broadcast('job_executed'));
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
        res.end(renderControlCenterHtml());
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
      res.write('data: {"type":"connected"}\n\n');
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
      return;
    }

    // Web App Visibility Heartbeat for Web <-> Self-Chat Smart Hand-Off
    if (method === 'POST' && url.pathname === '/api/heartbeat') {
      const body = await readJsonBody(req);
      const clientId = String(body['clientId'] ?? 'default').slice(0, 64);
      const visible = body['visible'] !== false;
      this.deps.orchestrator.runtimeState.recordWebHeartbeat(clientId, visible);
      sendJson(res, 200, {
        ok: true,
        control: this.deps.orchestrator.runtimeState.getSnapshot(),
      });
      return;
    }

    // Status & Overview
    if (method === 'GET' && url.pathname === '/api/status') {
      const preflight = this.deps.getPreflight();
      const syncedGroups = this.deps.db.listSyncedGroups();
      const contacts = this.deps.db.listSyncedContacts();
      const digest = this.deps.db.getDailyDigestStats();
      sendJson(res, 200, {
        preflight,
        setupSteps: buildSetupGuide(preflight),
        whatsapp: {
          status: this.deps.transport.getStatus(),
          qrDataUrl: this.deps.transport.getQrDataUrl(),
          ownJid: this.deps.transport.getOwnJid(),
          targetGroupJid: this.deps.transport.getTargetGroupJid(),
          activeGroupJids: this.deps.transport.getActiveGroupJids?.() ?? [],
        },
        queue: {
          pending: this.deps.orchestrator.queue.size(),
          processing: this.deps.orchestrator.queue.isProcessing(),
        },
        control: this.deps.orchestrator.runtimeState.getSnapshot(),
        digest,
        counts: {
          activeGroups: syncedGroups.filter((g) => g.isActive).length,
          totalGroups: syncedGroups.length,
          totalContacts: contacts.length,
          pendingApprovals: this.deps.db.listApprovals('pending', 200).length,
          overnightPending: this.deps.db.listOvernightItems('pending', 200).length,
          restrictedUnacked: this.deps.db.listRestrictedAlerts(true, 200).length,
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

    // Control Plane (Master Kill Switch, Blackout, Full Auto, Hand-Off, Working Hours, Digest)
    if (method === 'GET' && url.pathname === '/api/control') {
      sendJson(res, 200, { control: this.deps.orchestrator.runtimeState.getSnapshot() });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/control') {
      const body = await readJsonBody(req);
      const rt = this.deps.orchestrator.runtimeState;
      if (typeof body['masterPaused'] === 'boolean') rt.setMasterPaused(body['masterPaused']);
      if (typeof body['strictBlackoutPause'] === 'boolean') rt.setStrictBlackoutPause(body['strictBlackoutPause']);
      if (typeof body['fullAutoMode'] === 'boolean') rt.setFullAutoMode(body['fullAutoMode']);
      if (typeof body['debounceMs'] === 'number') rt.setDebounceMs(body['debounceMs']);
      if (typeof body['ownerTriggerPrefix'] === 'string') rt.setOwnerTriggerPrefix(body['ownerTriggerPrefix']);
      if (
        body['controlSurfaceMode'] === 'auto' ||
        body['controlSurfaceMode'] === 'force_self_chat' ||
        body['controlSurfaceMode'] === 'web_only'
      ) {
        rt.setControlSurfaceMode(body['controlSurfaceMode'] as ControlSurfaceMode);
      }
      if (body['workingHours'] && typeof body['workingHours'] === 'object') {
        const wh = body['workingHours'] as Partial<WorkingHoursSchedule>;
        const current = rt.getGlobalWorkingHours();
        rt.setGlobalWorkingHours({
          enabled: typeof wh.enabled === 'boolean' ? wh.enabled : current.enabled,
          timezone: typeof wh.timezone === 'string' && wh.timezone.trim() ? wh.timezone.trim() : current.timezone,
          days: Array.isArray(wh.days) ? wh.days.map(Number) : current.days,
          startTime: typeof wh.startTime === 'string' ? wh.startTime : current.startTime,
          endTime: typeof wh.endTime === 'string' ? wh.endTime : current.endTime,
        });
      }
      if (typeof body['dailyDigestEnabled'] === 'boolean' || typeof body['dailyDigestTime'] === 'string') {
        const cur = rt.getDailyDigestConfig();
        rt.setDailyDigestConfig(
          typeof body['dailyDigestEnabled'] === 'boolean' ? body['dailyDigestEnabled'] : cur.enabled,
          typeof body['dailyDigestTime'] === 'string' ? body['dailyDigestTime'] : cur.time
        );
      }
      const snap = rt.getSnapshot();
      this.deps.orchestrator.emit('control_updated', snap);
      sendJson(res, 200, { ok: true, control: snap });
      return;
    }

    // Owner Command Chat (@Group, @username 1-time DM, /ask, /status, /pause, /sync...)
    if (method === 'POST' && url.pathname === '/api/command') {
      const body = await readJsonBody(req);
      const text = String(body['text'] ?? '').trim();
      if (!text) {
        sendJson(res, 400, { error: 'Command text cannot be empty' });
        return;
      }
      const result = await this.deps.orchestrator.handleOwnerCommand(text, 'web');
      sendJson(res, 200, result);
      return;
    }

    // Groups Directory & Per-Group Config + Chat Export Import
    if (method === 'GET' && url.pathname === '/api/groups') {
      const synced = this.deps.db.listSyncedGroups();
      const liveGroups = await this.deps.transport.listGroups().catch(() => []);
      sendJson(res, 200, { groups: liveGroups, syncedGroups: synced });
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
      if (!this.deps.db.getSyncedGroup(groupJid)) {
        this.deps.db.upsertSyncedGroup({ jid: groupJid, subject: groupJid, participantCount: 0, defaultActive: true });
      } else {
        this.deps.db.updateGroupConfig(groupJid, { isActive: true });
      }
      this.deps.orchestrator.refreshTransportActiveGroups();
      this.deps.orchestrator.log('info', 'setup', `Bound Agent Bond to WhatsApp group: ${groupJid}`);
      sendJson(res, 200, { ok: true, groupJid });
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
        enabledSkills: Array.isArray(body['enabledSkills']) ? body['enabledSkills'].map(String) : undefined,
        workingHoursJson:
          body['workingHoursJson'] === null || typeof body['workingHoursJson'] === 'string'
            ? (body['workingHoursJson'] as string | null)
            : undefined,
        retentionDays: typeof body['retentionDays'] === 'number' ? body['retentionDays'] : undefined,
      });
      if (!updated) {
        sendJson(res, 404, { error: 'Group not found' });
        return;
      }
      this.deps.orchestrator.refreshTransportActiveGroups();
      sendJson(res, 200, { ok: true, group: updated });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/groups/import') {
      const body = await readJsonBody(req);
      const groupJid = String(body['groupJid'] ?? '').trim();
      const rawText = String(body['content'] ?? '');
      const ownerDisplayName =
        typeof body['ownerDisplayName'] === 'string' ? body['ownerDisplayName'].trim() : undefined;
      if (!groupJid.endsWith('@g.us') || !rawText.trim()) {
        sendJson(res, 400, { error: 'groupJid and chat export .txt content are required' });
        return;
      }
      const stats = importWhatsAppChatExport(
        this.deps.db,
        groupJid,
        rawText,
        ownerDisplayName ? ['You', 'Owner', ownerDisplayName] : ['You', 'Owner']
      );
      this.deps.orchestrator.log(
        'info',
        'import',
        `Imported ${stats.imported} WhatsApp chat export messages into ${groupJid}.`
      );
      sendJson(res, 200, { ok: true, importedCount: stats.imported, ...stats });
      return;
    }

    // Contacts / People Directory (for @username 1-time Outbound DM)
    if (method === 'GET' && url.pathname === '/api/contacts') {
      sendJson(res, 200, { contacts: this.deps.db.listSyncedContacts(500) });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/contacts/update') {
      const body = await readJsonBody(req);
      const jid = String(body['jid'] ?? '').trim();
      if (!jid) {
        sendJson(res, 400, { error: 'Contact jid is required' });
        return;
      }
      const updated = this.deps.db.updateContactMeta(jid, {
        handle: typeof body['handle'] === 'string' ? body['handle'] : undefined,
        displayName: typeof body['displayName'] === 'string' ? body['displayName'] : undefined,
      });
      if (!updated) {
        sendJson(res, 404, { error: 'Contact not found' });
        return;
      }
      sendJson(res, 200, { ok: true, contact: updated });
      return;
    }

    // 3-Tier Permission Matrix CRUD
    if (method === 'GET' && url.pathname === '/api/permissions') {
      const groupParam = url.searchParams.get('groupJid');
      const rules = groupParam ? this.deps.db.listPermissionRules(groupParam) : this.deps.db.listPermissionRules();
      sendJson(res, 200, { rules });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/permissions') {
      const body = await readJsonBody(req);
      const tier = String(body['tier'] ?? '') as PermissionTier;
      const ruleType = String(body['ruleType'] ?? '') as PermissionRuleType;
      const pattern = String(body['pattern'] ?? '').trim();
      if (!['auto', 'ask_me', 'restricted'].includes(tier) || !['tool', 'skill', 'topic'].includes(ruleType) || !pattern) {
        sendJson(res, 400, { error: 'Valid tier, ruleType, and pattern are required' });
        return;
      }
      const rule = this.deps.db.addPermissionRule({
        tier,
        scopeGroupJid: typeof body['scopeGroupJid'] === 'string' && body['scopeGroupJid'].trim() ? body['scopeGroupJid'].trim() : null,
        ruleType,
        pattern,
        description: typeof body['description'] === 'string' ? body['description'] : '',
      });
      sendJson(res, 200, { ok: true, rule });
      return;
    }

    const permMatch = /^\/api\/permissions\/(\d+)$/.exec(url.pathname);
    if (permMatch && method === 'PATCH') {
      const id = Number(permMatch[1]);
      const body = await readJsonBody(req);
      this.deps.db.updatePermissionRule(id, {
        tier: ['auto', 'ask_me', 'restricted'].includes(String(body['tier']))
          ? (body['tier'] as PermissionTier)
          : undefined,
        pattern: typeof body['pattern'] === 'string' ? body['pattern'] : undefined,
        description: typeof body['description'] === 'string' ? body['description'] : undefined,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (permMatch && method === 'DELETE') {
      this.deps.db.deletePermissionRule(Number(permMatch[1]));
      sendJson(res, 200, { ok: true });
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

    // While You Slept (Overnight Inbox)
    if (method === 'GET' && url.pathname === '/api/overnight') {
      const status = url.searchParams.get('status') as 'pending' | 'ran' | 'dismissed' | null;
      sendJson(res, 200, { items: this.deps.db.listOvernightItems(status ?? undefined, 100) });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/overnight/run-all') {
      const ranCount = await this.deps.orchestrator.runAllOvernightItems();
      sendJson(res, 200, { ok: true, ranCount });
      return;
    }

    const overnightActMatch = /^\/api\/overnight\/(\d+)\/(run|dismiss)$/.exec(url.pathname);
    if (method === 'POST' && overnightActMatch) {
      const id = Number(overnightActMatch[1]);
      if (overnightActMatch[2] === 'run') {
        await this.deps.orchestrator.runOvernightItem(id);
      } else {
        this.deps.orchestrator.dismissOvernightItem(id);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Restricted Alerts, Daily Digest, and 1-Time Outbound DM Audit Log
    if (method === 'GET' && url.pathname === '/api/restricted') {
      const onlyUnacked = url.searchParams.get('unacked') === 'true';
      sendJson(res, 200, { alerts: this.deps.db.listRestrictedAlerts(onlyUnacked, 100) });
      return;
    }

    const restrictedAckMatch = /^\/api\/restricted\/(\d+)\/ack$/.exec(url.pathname);
    if (method === 'POST' && restrictedAckMatch) {
      this.deps.db.acknowledgeRestrictedAlert(Number(restrictedAckMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/digest') {
      sendJson(res, 200, { digest: this.deps.db.getDailyDigestStats() });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/dms') {
      sendJson(res, 200, { dms: this.deps.db.listOneTimeDmLogs(100) });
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

    // Messages (per-group or default group)
    if (method === 'GET' && url.pathname === '/api/messages') {
      const q = url.searchParams.get('q')?.trim();
      const groupJid =
        url.searchParams.get('groupJid')?.trim() ||
        this.deps.transport.getTargetGroupJid() ||
        this.deps.config.targetGroupJid ||
        this.deps.db.listSyncedGroups(true)[0]?.jid ||
        '';
      if (q && groupJid) {
        sendJson(res, 200, { hits: searchGroupHistory(this.deps.db, groupJid, q, 25), groupJid });
        return;
      }
      const messages = groupJid ? this.deps.db.getRecentMessages(groupJid, 60) : [];
      sendJson(res, 200, { messages, groupJid });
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

    // Threshold & legacy rules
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
        this.deps.db.setSetting('min_auto_approve_confidence', String(body['minAutoApproveConfidence']));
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
        this.deps.db.setSetting('self_chat_approvals_enabled', String(body['selfChatApprovalsEnabled']));
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // MCP & Workspace Memory/Skills Editor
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

    // Learning Loop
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

    const propMatch = /^\/api\/learning\/proposals\/(\d+)\/(accept|dismiss|rollback)$/.exec(url.pathname);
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
