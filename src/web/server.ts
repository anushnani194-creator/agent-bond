import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWNER_PREVIEW_REASON, type AgentOrchestrator } from '../agent/orchestrator.js';
import { describeTool, disallowTool, ensureAgentSettings, listAllowedTools, syncPermissionsFromPolicy } from '../agent/agentSettings.js';
import {
  adoptConnectors,
  ALWAYS_ASK,
  classifyTool,
  connectorOf,
  readPolicy,
  rememberTools,
  RISK_LABELS,
  summarizeConnectorTools,
  writePolicy,
} from '../agent/toolPolicy.js';
import { listWorkspaceSkills } from '../agent/brain.js';
import type { OwnerAttachment } from '../agent/orchestrator.js';
import { listClaudeConnectors, scanClaudeTools, type ConnectorInfo } from '../agent/connectors.js';
import { exportSpreadsheets } from '../export/spreadsheet.js';
import { runPreflight } from '../preflight/detector.js';
import { buildSetupGuide } from '../preflight/setupFlow.js';
import { computeNextRunAt, type BondScheduler } from '../scheduler/scheduler.js';
import type { BondDatabase, PermissionRequestRecord } from '../storage/db.js';
import type { AppConfig, GroupTriggerMode, PreflightReport, ScheduleCadence, ScheduleDeliveryMode } from '../types.js';
import type { WhatsAppTransport } from '../whatsapp/gateway.js';
import { OWNER_DESK_SETTING, type SelfChatDesk } from '../whatsapp/selfChat.js';
import type { ProactiveEngine } from '../agent/proactiveEngine.js';
import type { KeepAwake } from '../system/keepAwake.js';
import {
  addFollowUps,
  closeFollowUps,
  lastRun,
  listFollowUps,
  listTrusted,
  readProactiveSettings,
  recentProactive,
  routineEnabled,
  ROUTINES,
  setTrusted,
  writeProactiveSettings,
} from '../agent/proactive.js';

export interface WebServerDeps {
  config: AppConfig;
  db: BondDatabase;
  transport: WhatsAppTransport;
  orchestrator: AgentOrchestrator;
  getPreflight: () => PreflightReport;
  setPreflight: (report: PreflightReport) => void;
  scheduler?: BondScheduler;
  selfChat?: SelfChatDesk;
  proactive?: ProactiveEngine;
  keepAwake?: KeepAwake;
}

const COOKIE_NAME = 'bond_session';
/** Stay signed in for 30 days on a browser (the cookie is HttpOnly and tied to the token). */
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
/** One-time sign-in links (`bond open`, `bond phone`) work once, for 5 minutes. */
const LOGIN_LINK_TTL_MS = 5 * 60_000;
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

const FILE_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
};

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error(`The file is bigger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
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
  private readonly loginCodes = new Map<string, number>();
  /** Files uploaded in the web chat, waiting to be sent with a message (token → file). */
  private readonly uploads = new Map<string, OwnerAttachment & { size: number; at: number }>();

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
      'missed_changed',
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

  /** `att:2026-12/x.pdf` (uploads) or `ws:work/x.pdf` (files the agent made). */
  private chatFileRef(absPath: string): string {
    const att = path.resolve(this.deps.config.dataDir, 'attachments');
    const rel = path.relative(att, absPath);
    return rel.startsWith('..') ? `ws:${path.relative(this.deps.config.agentWorkspaceDir, absPath)}` : `att:${rel}`;
  }

  private resolveChatFile(ref: string): string | null {
    const m = /^(att|ws):(.+)$/.exec(ref);
    if (!m || m[2].includes('\0')) return null;
    const root = path.resolve(m[1] === 'att' ? path.join(this.deps.config.dataDir, 'attachments') : this.deps.config.agentWorkspaceDir);
    const full = path.resolve(root, m[2]);
    if (!full.startsWith(root + path.sep)) return null;
    if (m[1] === 'ws' && !/^(work|memory)\//.test(path.relative(root, full))) return null;
    return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
  }

  private sessionCookie(): string {
    return `${COOKIE_NAME}=${this.sessionHash}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_S}`;
  }

  private useLoginCode(code: string): boolean {
    const exp = this.loginCodes.get(code);
    this.loginCodes.delete(code);
    return exp !== undefined && exp >= Date.now();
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
  /** Makes a synced single-member group the Bond Desk. It stays until the Owner changes it. */
  private useAsDesk(jid: string): { status: number; body: Record<string, unknown> } {
    const group = jid.endsWith('@g.us') ? this.deps.db.getSyncedGroup(jid) : null;
    if (!group) return { status: 404, body: { error: 'Group not found — refresh the group list from WhatsApp first.' } };
    if (group.participantCount > 1) {
      return { status: 409, body: { error: `“${group.subject}” has ${group.participantCount} members. The Bond Desk must be a group with only you in it.` } };
    }
    if (group.isActive) this.deps.db.updateGroupConfig(jid, { isActive: false });
    this.deps.orchestrator.refreshTransportActiveGroups();
    this.deps.db.setSetting(OWNER_DESK_SETTING, jid);
    this.deps.transport.setOwnerDeskJid?.(jid);
    this.deps.orchestrator.log('info', 'whatsapp', `“${group.subject}” is now your Bond Desk — everything you send there goes to the agent.`);
    return { status: 200, body: { ok: true, desk: { jid, subject: group.subject } } };
  }

  /** The Bond Desk group, with a warning when someone else has joined it. */
  /** A group plus who the agent answers there (the reply switch and `#bond` look-ups live in settings). */
  private withReplyRules<T extends { jid: string }>(g: T): T & { autoReply: boolean; lookup: boolean } {
    const rt = this.deps.orchestrator.runtimeState;
    return { ...g, autoReply: rt.canAutoReplyInGroup(g.jid), lookup: rt.canLookupInGroup(g.jid) };
  }

  private deskInfo(): { jid: string; subject: string; participantCount: number; warning: string | null } | null {
    const jid = this.deps.transport.getOwnerDeskJid?.() ?? null;
    if (!jid) return null;
    const group = this.deps.db.getSyncedGroup(jid);
    const count = group?.participantCount ?? 0;
    return {
      jid,
      subject: group?.subject ?? 'Bond Desk',
      participantCount: count,
      warning: count > 1 ? `Someone else is in your Bond Desk (${count} members). I ignore their messages, but they can read my answers — remove them.` : null,
    };
  }

  private describePermission(p: PermissionRequestRecord) {
    const group = p.groupJid ? this.deps.db.getSyncedGroup(p.groupJid) : null;
    const message = p.messageId ? this.deps.db.getMessageById(p.messageId) : null;
    return {
      ...p,
      groupSubject: group?.subject ?? null,
      messageBody: message?.role === 'member' ? message.body : null,
      senderName: message?.role === 'member' ? message.senderName : null,
      tools: p.tools.map((t) => {
        const risk = classifyTool(t.tool);
        const account = readPolicy(this.deps.config.agentWorkspaceDir).connectors[connectorOf(t.tool) ?? '']?.account ?? null;
        return { ...t, label: describeTool(t.tool), risk, riskLabel: RISK_LABELS[risk], account };
      }),
      /** Money, sending, sharing and deleting are asked every time — no "Always allow". */
      canAlways: p.tools.every((t) => !ALWAYS_ASK.has(classifyTool(t.tool))),
      /** Your own requests can be allowed for the whole job ("finalize and email the invoice"). */
      canTask: p.origin === 'owner_chat',
      /** Replaced by a newer question before you answered it. */
      superseded: this.deps.db.getSetting(`perm_superseded:${p.id}`) ? true : false,
    };
  }

  private connectorsCache: { at: number; items: ConnectorInfo[]; error: string | null } | null = null;
  private connectorsInFlight: Promise<void> | null = null;

  /** `claude mcp list` health-checks every connector (~10s), so it is cached and refreshed in the background. */
  private async getConnectors(refresh: boolean) {
    const stale = !this.connectorsCache || Date.now() - this.connectorsCache.at > 10 * 60_000;
    if ((refresh || stale) && !this.connectorsInFlight) {
      const bin = this.deps.getPreflight().claude.binaryPath ?? (this.deps.config.claudeBin || 'claude');
      const ws = this.deps.config.agentWorkspaceDir;
      this.connectorsInFlight = listClaudeConnectors(bin, ws)
        .then(async (items) => {
          const added = adoptConnectors(ws, items.map((i) => i.toolPrefix));
          if (added.length) {
            this.deps.orchestrator.log('warn', 'permission', `New connector${added.length > 1 ? 's' : ''} found — switched off until you turn ${added.length > 1 ? 'them' : 'it'} on in Agent.`);
          }
          syncPermissionsFromPolicy(ws);
          // Learn exact tool names (free: the CLI is stopped before any model call).
          await scanClaudeTools(bin, ws, ensureAgentSettings(ws))
            .then((tools) => rememberTools(ws, tools))
            .catch(() => {});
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
    const policy = readPolicy(this.deps.config.agentWorkspaceDir);
    return {
      checking: this.connectorsInFlight !== null,
      checkedAt: this.connectorsCache ? new Date(this.connectorsCache.at).toISOString() : null,
      items: (this.connectorsCache?.items ?? []).map((c) => {
        const p = policy.connectors[c.toolPrefix];
        return {
          ...c,
          enabled: p?.enabled !== false,
          account: p?.account ?? null,
          business: !!policy.businessAccount && p?.account === policy.businessAccount,
          tools: summarizeConnectorTools(policy, c.toolPrefix),
        };
      }),
      error: this.connectorsCache?.error ?? null,
      policy: { businessAccount: policy.businessAccount, privateReads: policy.privateReads, workbench: policy.workbench },
    };
  }

  private proactivePayload() {
    const db = this.deps.db;
    const settings = readProactiveSettings(db);
    const ws = this.deps.config.agentWorkspaceDir;
    return {
      settings: { enabled: settings.enabled, quietStart: settings.quietStart, quietEnd: settings.quietEnd },
      routines: ROUTINES.map((r) => {
        const last = lastRun(db, r.id);
        const on = settings.routines[r.id]?.enabled ?? r.defaultOn;
        return {
          id: r.id,
          name: r.name,
          description: r.description,
          when: r.when,
          enabled: on,
          // On, but its connector is switched off (e.g. Stripe) → it won't run.
          blocked: on && !routineEnabled(db, settings, r, ws) ? `Needs ${r.needs} switched on in Connectors` : null,
          lastRunAt: last ? new Date(last).toISOString() : null,
        };
      }),
      followUps: listFollowUps(db).map((f) => ({ ...f, groupName: f.groupJid ? db.getSyncedGroup(f.groupJid)?.subject ?? null : null })),
      recent: recentProactive(db).slice(-10).reverse(),
      backupLast: db.getSetting('backup_last'),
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

    // One-time sign-in link: sets the 30-day session and opens the app.
    const loginLink = /^\/login\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
    if (method === 'GET' && loginLink) {
      const ok = this.useLoginCode(loginLink[1]);
      res.writeHead(302, {
        Location: ok ? '/' : '/?login=expired',
        'Cache-Control': 'no-store',
        ...(ok ? { 'Set-Cookie': this.sessionCookie() } : {}),
      });
      res.end();
      return;
    }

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
        'Set-Cookie': this.sessionCookie(),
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

    // Mint a one-time sign-in link (used by the `bond open` / `bond phone` commands with the token).
    if (method === 'POST' && url.pathname === '/api/login-link') {
      const now = Date.now();
      for (const [c, exp] of this.loginCodes) if (exp < now) this.loginCodes.delete(c);
      const code = crypto.randomBytes(18).toString('base64url');
      this.loginCodes.set(code, now + LOGIN_LINK_TTL_MS);
      sendJson(res, 200, { path: `/login/${code}`, expiresInSeconds: LOGIN_LINK_TTL_MS / 1000 });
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
          missedMessages: this.deps.db.countTasksNeedingOwner(),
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
        groups: this.deps.db.listSyncedGroups().map((g) => this.withReplyRules(g)),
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
    // A file for the web chat: raw bytes, name in X-File-Name. It's converted right away so the
    // agent can read it (Excel → text, Word → text, voice/video → transcript).
    if (method === 'POST' && url.pathname === '/api/uploads') {
      const name = decodeURIComponent(String(req.headers['x-file-name'] ?? 'file')).replace(/[\\/]/g, '_').slice(0, 160) || 'file';
      const mime = String(req.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim();
      try {
        const buffer = await readRawBody(req, this.deps.config.maxAttachmentMb * 1024 * 1024);
        if (buffer.length === 0) throw new Error('The file is empty');
        const saved = await this.deps.orchestrator.saveOwnerFile(buffer, name, mime);
        const token = crypto.randomBytes(12).toString('base64url');
        const now = Date.now();
        for (const [k, v] of this.uploads) if (now - v.at > 6 * 60 * 60_000) this.uploads.delete(k);
        this.uploads.set(token, { ...saved, at: now });
        sendJson(res, 200, { token, name: saved.name, mime: saved.mime, size: saved.size, readable: !!saved.textPath || saved.mime.startsWith('image/') || saved.mime === 'application/pdf', note: saved.note });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // Download a file from the chat: an upload (att:…) or something the agent made (ws:work/…).
    if (method === 'GET' && url.pathname === '/api/files') {
      const ref = url.searchParams.get('ref') ?? '';
      const file = this.resolveChatFile(ref);
      if (!file) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] ?? FILE_MIME[ext] ?? 'application/octet-stream',
        'Content-Disposition': `${url.searchParams.get('download') ? 'attachment' : 'inline'}; filename="${path.basename(file).replace(/"/g, '')}"`,
        'Cache-Control': 'private, max-age=300',
      });
      fs.createReadStream(file).pipe(res);
      return;
    }

    if (method === 'POST' && url.pathname === '/api/command') {
      const body = await readJsonBody(req);
      const text = String(body['text'] ?? '').trim();
      const tokens = Array.isArray(body['attachments']) ? (body['attachments'] as unknown[]).map(String) : [];
      const attachments = tokens.map((t) => this.uploads.get(t)).filter((a): a is NonNullable<typeof a> => !!a);
      if (!text && attachments.length === 0) {
        sendJson(res, 400, { error: 'Command text cannot be empty' });
        return;
      }
      // The web Chat page is one persistent thread: store both sides.
      const ownerEntry = this.deps.db.addOwnerChat('owner', text || 'Have a look at this file.', {
        ...(attachments.length
          ? { attachments: attachments.map((a) => ({ name: a.name, mime: a.mime, size: a.size, ref: this.chatFileRef(a.path) })) }
          : {}),
      });
      this.deps.orchestrator.emit('owner_chat', ownerEntry);
      let result;
      try {
        result = await this.deps.orchestrator.handleOwnerCommand(text, { attachments });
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
        ...('files' in result && result.files?.length ? { files: result.files } : {}),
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
      sendJson(res, 200, { groups: liveGroups, syncedGroups: synced.map((g) => this.withReplyRules(g)), deskJid: this.deskInfo()?.jid ?? null });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/groups/config') {
      const body = await readJsonBody(req);
      const jid = String(body['jid'] ?? '').trim();
      if (!jid.endsWith('@g.us')) {
        sendJson(res, 400, { error: 'Valid group JID is required' });
        return;
      }
      if (body['isActive'] === true && this.deps.transport.getOwnerDeskJid?.() === jid) {
        sendJson(res, 409, { error: 'This group is your Bond Desk. Stop using it as the Desk first.' });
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
      // Who the agent answers here: everyone on its own (autoReply) and/or teammates' `#bond` look-ups.
      const rt = this.deps.orchestrator.runtimeState;
      if (typeof body['autoReply'] === 'boolean') {
        const current = rt.getAutoReplyGroupJids() ?? this.deps.db.listSyncedGroups(true).map((g) => g.jid);
        const next = new Set(current);
        if (body['autoReply']) next.add(jid);
        else next.delete(jid);
        rt.setAutoReplyGroupJids([...next]);
      }
      if (typeof body['lookup'] === 'boolean') {
        const next = new Set(rt.getLookupGroupJids());
        if (body['lookup']) next.add(jid);
        else next.delete(jid);
        rt.setLookupGroupJids([...next]);
      }
      this.deps.orchestrator.refreshTransportActiveGroups();
      sendJson(res, 200, { ok: true, group: this.withReplyRules(updated) });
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
        whatsappAsk: { enabled: rt.isWhatsAppAskEnabled(), graceMs: rt.getWhatsAppAskGraceMs(), available: Boolean(this.deps.selfChat) },
        desk: this.deskInfo(),
        deskCandidates: this.deps.db
          .listSyncedGroups()
          .filter((g) => g.participantCount <= 1)
          .map((g) => ({ jid: g.jid, subject: g.subject })),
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
      if (typeof body['whatsappAskEnabled'] === 'boolean') rt.setWhatsAppAskEnabled(body['whatsappAskEnabled']);
      if (typeof body['whatsappAskGraceMs'] === 'number') rt.setWhatsAppAskGraceMs(body['whatsappAskGraceMs']);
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

    // The Bond Desk: a WhatsApp group with only the Owner in it, used instead of the self-chat.
    if (method === 'POST' && url.pathname === '/api/whatsapp/desk') {
      const body = await readJsonBody(req);
      const jid = typeof body['jid'] === 'string' ? body['jid'].trim() : '';
      if (!this.deps.transport.setOwnerDeskJid) {
        sendJson(res, 501, { error: 'This WhatsApp connection cannot use a Bond Desk.' });
        return;
      }
      if (!jid) {
        this.deps.db.setSetting(OWNER_DESK_SETTING, '');
        this.deps.transport.setOwnerDeskJid(null);
        this.deps.orchestrator.log('info', 'whatsapp', 'Bond Desk switched off — talk to the agent with # in your self-chat again.');
        sendJson(res, 200, { ok: true, desk: null });
        return;
      }
      const result = this.useAsDesk(jid);
      sendJson(res, result.status, result.body);
      return;
    }

    // "Create it for me": Bond makes a group with only the Owner in it and uses it as the Desk.
    if (method === 'POST' && url.pathname === '/api/whatsapp/desk/create') {
      const body = await readJsonBody(req);
      const subject = (typeof body['subject'] === 'string' && body['subject'].trim()) || 'Bond Desk';
      if (!this.deps.transport.createOwnerDesk) {
        sendJson(res, 501, { error: 'This WhatsApp connection cannot create groups.' });
        return;
      }
      if (this.deps.transport.getStatus() !== 'connected') {
        sendJson(res, 409, { error: 'Connect WhatsApp first.' });
        return;
      }
      let created: { jid: string; subject: string; participantCount: number };
      try {
        created = await this.deps.transport.createOwnerDesk(subject.slice(0, 100));
      } catch (err) {
        sendJson(res, 502, {
          error: `WhatsApp didn’t let me create the group (${err instanceof Error ? err.message : String(err)}). Make it on your phone instead: New group → add one contact → create → remove that contact. Then refresh and choose it here.`,
        });
        return;
      }
      this.deps.db.upsertSyncedGroup({ jid: created.jid, subject: created.subject, participantCount: created.participantCount });
      const result = this.useAsDesk(created.jid);
      if (result.status === 200) await this.deps.selfChat?.sendTest().catch(() => {});
      sendJson(res, result.status, result.body);
      return;
    }

    // "Send a test" for WhatsApp asks: a message in the Owner's own self-chat.
    if (method === 'POST' && url.pathname === '/api/whatsapp/test-ask') {
      if (!this.deps.selfChat) {
        sendJson(res, 501, { error: 'WhatsApp asks are not available.' });
        return;
      }
      if (this.deps.transport.getStatus() !== 'connected') {
        sendJson(res, 409, { error: 'Connect WhatsApp first.' });
        return;
      }
      await this.deps.selfChat.sendTest();
      sendJson(res, 200, { ok: true });
      return;
    }

    // Connectors come from the Claude CLI itself (claude.ai integrations + `claude mcp add`).
    if (method === 'GET' && url.pathname === '/api/agent/connectors') {
      sendJson(res, 200, await this.getConnectors(url.searchParams.get('refresh') === '1'));
      return;
    }

    // Switch a connector on/off for the agent (off = denied in the CLI's settings) or name its account.
    if (method === 'POST' && url.pathname === '/api/agent/connectors/policy') {
      const body = await readJsonBody(req);
      const prefix = String(body['toolPrefix'] ?? '');
      if (!/^mcp__[A-Za-z0-9_-]+$/.test(prefix)) {
        sendJson(res, 400, { error: 'toolPrefix is required' });
        return;
      }
      const ws = this.deps.config.agentWorkspaceDir;
      const policy = readPolicy(ws);
      const cur = policy.connectors[prefix] ?? { enabled: true };
      if (typeof body['enabled'] === 'boolean') cur.enabled = body['enabled'];
      if (typeof body['account'] === 'string') cur.account = body['account'].trim() || undefined;
      policy.connectors[prefix] = cur;
      writePolicy(ws, policy);
      syncPermissionsFromPolicy(ws);
      const label = prefix.replace(/^mcp__(claude_ai_)?/, '').replace(/_/g, ' ');
      if (typeof body['enabled'] === 'boolean') {
        this.deps.orchestrator.log('info', 'permission', `${label} ${cur.enabled ? 'switched on' : 'switched off'} for the agent.`);
      }
      sendJson(res, 200, await this.getConnectors(false));
      return;
    }

    // What the agent remembers: memory/*.md and its daily journal.
    if (method === 'GET' && url.pathname === '/api/agent/memory') {
      const root = path.join(this.deps.config.agentWorkspaceDir, 'memory');
      const files: Array<{ path: string; size: number; updatedAt: string; journal: boolean }> = [];
      const walk = (dir: string) => {
        for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full);
          else if (e.name.endsWith('.md') && !e.name.endsWith('.example.md')) {
            const st = fs.statSync(full);
            const rel = path.relative(this.deps.config.agentWorkspaceDir, full);
            files.push({ path: rel, size: st.size, updatedAt: st.mtime.toISOString(), journal: rel.startsWith('memory/journal/') });
          }
        }
      };
      walk(root);
      files.sort((a, b) => Number(a.journal) - Number(b.journal) || (a.journal ? b.path.localeCompare(a.path) : a.path.localeCompare(b.path)));
      sendJson(res, 200, { files });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/journal') {
      void this.deps.orchestrator.writeJournal(new Date()).then((wrote) => {
        if (!wrote) this.deps.orchestrator.log('info', 'memory', 'Nothing new to write in today’s journal.');
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    // ---- Keep the laptop awake while the agent runs
    if (method === 'GET' && url.pathname === '/api/system/awake') {
      sendJson(res, 200, this.deps.keepAwake?.status() ?? { enabled: false, holding: false, reason: 'not available', battery: null });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/system/awake') {
      const body = await readJsonBody(req);
      this.deps.db.setSetting('keep_awake', body['enabled'] === false ? 'false' : 'true');
      this.deps.keepAwake?.check();
      this.deps.orchestrator.log('info', 'system', body['enabled'] === false ? 'The laptop may sleep again.' : 'Keeping the laptop awake.');
      sendJson(res, 200, this.deps.keepAwake?.status() ?? { enabled: body['enabled'] !== false, holding: false, reason: 'not available', battery: null });
      return;
    }

    // ---- On its own: routines, follow-ups, trusted teammates
    if (method === 'GET' && url.pathname === '/api/agent/proactive') {
      sendJson(res, 200, this.proactivePayload());
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/proactive') {
      const body = await readJsonBody(req);
      const s = readProactiveSettings(this.deps.db);
      const patch: Partial<typeof s> = {};
      if (typeof body['enabled'] === 'boolean') patch.enabled = body['enabled'];
      for (const k of ['quietStart', 'quietEnd'] as const) {
        const v = Number(body[k]);
        if (body[k] !== undefined && Number.isInteger(v) && v >= 0 && v <= 23) patch[k] = v;
      }
      const r = body['routine'] as { id?: string; enabled?: boolean } | undefined;
      if (r?.id && ROUTINES.some((x) => x.id === r.id) && typeof r.enabled === 'boolean') {
        patch.routines = { ...s.routines, [r.id]: { enabled: r.enabled } };
      }
      writeProactiveSettings(this.deps.db, patch);
      sendJson(res, 200, this.proactivePayload());
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/proactive/run') {
      const body = await readJsonBody(req);
      const id = String(body['id'] ?? '');
      if (!this.deps.proactive || !ROUTINES.some((r) => r.id === id)) {
        sendJson(res, 400, { error: 'Unknown routine' });
        return;
      }
      void this.deps.proactive.runRoutine(id);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/followups') {
      const body = await readJsonBody(req);
      const added = addFollowUps(
        this.deps.db,
        [{ at: String(body['at'] ?? ''), about: String(body['about'] ?? ''), groupJid: body['groupJid'] ? String(body['groupJid']) : null }],
        'owner'
      );
      if (added.length === 0) {
        sendJson(res, 400, { error: 'Give a time in the future and what to check.' });
        return;
      }
      sendJson(res, 200, this.proactivePayload());
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/followups/cancel') {
      const body = await readJsonBody(req);
      closeFollowUps(this.deps.db, [Number(body['id'])], 'cancelled');
      sendJson(res, 200, this.proactivePayload());
      return;
    }

    if (method === 'GET' && url.pathname === '/api/agent/trusted') {
      const trusted = listTrusted(this.deps.db);
      const contacts = this.deps.db
        .listSyncedContacts(2000)
        .filter((c) => c.displayName || c.pushName)
        .map((c) => ({ jid: c.jid, phone: c.phone, name: c.displayName || c.pushName || c.phone }));
      sendJson(res, 200, { trusted, contacts });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/trusted') {
      const body = await readJsonBody(req);
      const jid = String(body['jid'] ?? '');
      const known = this.deps.db.listSyncedContacts(5000).find((c) => c.jid === jid);
      const existing = listTrusted(this.deps.db).find((p) => p.jid === jid);
      if (!known && !existing) {
        sendJson(res, 404, { error: 'Unknown contact' });
        return;
      }
      const name = known ? known.displayName || known.pushName || known.phone : existing!.name;
      setTrusted(this.deps.db, { jid, name, phone: known?.phone ?? existing?.phone }, Boolean(body['trusted']));
      this.deps.orchestrator.log('info', 'control', body['trusted'] ? `${name} is now a trusted teammate.` : `${name} is no longer trusted.`);
      sendJson(res, 200, { trusted: listTrusted(this.deps.db) });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/agent/policy') {
      const body = await readJsonBody(req);
      const ws = this.deps.config.agentWorkspaceDir;
      const policy = readPolicy(ws);
      if (typeof body['workbench'] === 'boolean') policy.workbench = body['workbench'];
      if (typeof body['privateReads'] === 'boolean') policy.privateReads = body['privateReads'];
      if (typeof body['businessAccount'] === 'string') policy.businessAccount = body['businessAccount'].trim() || null;
      writePolicy(ws, policy);
      syncPermissionsFromPolicy(ws);
      sendJson(res, 200, await this.getConnectors(false));
      return;
    }

    // -------- Permission requests: tool calls the agent's CLI refused, waiting for the Owner --------
    // Messages Bond couldn't answer (kept failing, or came in while it was offline too long).
    if (method === 'GET' && url.pathname === '/api/missed') {
      const db = this.deps.db;
      const items = db.listTasksNeedingOwner(50).map((t) => {
        const ids = t.job?.messageIds ?? [t.messageId];
        const messages = ids.map((id) => db.getMessageById(id)).filter((m) => m !== null);
        const last = messages[messages.length - 1];
        return {
          taskId: t.id,
          groupJid: t.groupJid,
          groupSubject: db.getSyncedGroup(t.groupJid)?.subject ?? t.groupJid,
          senderName: last?.senderName ?? 'Someone',
          text: messages.map((m) => m.transcript || m.body || `(${m.mediaType})`).join('\n'),
          sentAtMs: last?.timestampMs ?? null,
          reason: t.errorMessage ?? '',
        };
      });
      sendJson(res, 200, { items });
      return;
    }

    const missedAction = /^\/api\/missed\/(\d+)\/(answer|dismiss)$/.exec(url.pathname);
    if (method === 'POST' && missedAction) {
      const id = Number(missedAction[1]);
      const ok = missedAction[2] === 'answer' ? this.deps.orchestrator.answerMissed(id) : this.deps.orchestrator.dismissMissed(id);
      if (!ok) {
        sendJson(res, 404, { error: 'That message is no longer waiting.' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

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
      if (decision !== 'allow_once' && decision !== 'allow_task' && decision !== 'allow_always' && decision !== 'deny') {
        sendJson(res, 400, { error: 'decision must be allow_once, allow_task, allow_always or deny' });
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
