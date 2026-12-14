import fs from 'node:fs';
import path from 'node:path';
import { ClaudeCodeRunner } from './agent/claudeRunner.js';
import { CodexRunner } from './agent/codexRunner.js';
import { AgentOrchestrator } from './agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from './config.js';
import { syncPermissionsFromPolicy } from './agent/agentSettings.js';
import { ProviderBrain } from './control/providerAdapter.js';
import { RuntimeControlPlane } from './control/runtimeState.js';
import { OWNER_DESK_SETTING, SelfChatDesk } from './whatsapp/selfChat.js';
import { ProactiveEngine } from './agent/proactiveEngine.js';
import { spawn } from 'node:child_process';
import { KeepAwake } from './system/keepAwake.js';
import { installCrashGuards, setCrashReporter } from './system/crashGuard.js';
import { exportSpreadsheets } from './export/spreadsheet.js';
import { runPreflight } from './preflight/detector.js';
import { formatPreflightCli, runGuidedCliSetup } from './preflight/setupFlow.js';
import { BondScheduler } from './scheduler/scheduler.js';
import { BondDatabase } from './storage/db.js';
import { ControlCenterServer } from './web/server.js';
import { BaileysGateway, type DirectorySyncResult, type SyncedContactDirectoryItem } from './whatsapp/gateway.js';

installCrashGuards();

/** Writes data/agent-bond.pid; false when another live Agent Bond already holds it. */
function takeInstanceLock(dataDir: string): boolean {
  const file = path.join(dataDir, 'agent-bond.pid');
  try {
    const other = Number(fs.readFileSync(file, 'utf8').trim());
    if (other && other !== process.pid) {
      try {
        process.kill(other, 0); // still alive?
        return false;
      } catch {
        /* stale pid file */
      }
    }
  } catch {
    /* no pid file */
  }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, String(process.pid));
  process.on('exit', () => {
    try {
      if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.unlinkSync(file);
    } catch {
      /* gone */
    }
  });
  return true;
}

/**
 * WhatsApp can't be trusted to tell you WhatsApp is broken: when the link stops working (not
 * receiving, can't read your messages, logged out, down for 3+ min) a desktop notification pops up,
 * and again when it works again. The web app shows the same state with Reconnect / Re-link buttons.
 */
function watchWhatsAppHealth(gateway: BaileysGateway, log: (level: 'info' | 'warn', text: string) => void): void {
  const words: Record<string, string> = {
    not_receiving: 'WhatsApp is connected but nothing is arriving. Open Agent Bond → Agent → Reconnect.',
    broken_link: "WhatsApp can't read your messages. Open Agent Bond → Agent → Re-link and scan the QR code.",
    logged_out: 'WhatsApp was logged out. Open Agent Bond → Agent → Re-link and scan the QR code.',
    qr_ready: 'WhatsApp needs a QR scan. Open Agent Bond → Agent.',
    down: 'WhatsApp has been disconnected for 3 minutes. It keeps retrying; Agent Bond → Agent → Reconnect to try now.',
  };
  let reported: string | null = null;
  let badSince = 0;
  const timer = setInterval(() => {
    const { health } = gateway.getConnectionInfo();
    const down = health === 'reconnecting' || health === 'disconnected' || health === 'connecting';
    if (health === 'working') {
      badSince = 0;
      if (reported) notify('Agent Bond', 'WhatsApp is working again.');
      if (reported) log('info', 'WhatsApp is working again.');
      reported = null;
      return;
    }
    badSince ||= Date.now();
    const key = down ? (Date.now() - badSince >= 3 * 60_000 ? 'down' : null) : health;
    if (!key || key === reported || !words[key]) return;
    reported = key;
    notify('Agent Bond', words[key]);
    log('warn', words[key]);
  }, 30_000);
  timer.unref();
}

function notify(title: string, body: string): void {
  try {
    spawn('notify-send', ['-a', 'Agent Bond', '-u', 'critical', title, body], { stdio: 'ignore' }).on('error', () => {}).unref();
  } catch {
    /* no desktop */
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = loadConfig();
  ensureWorkspaceInitialized(config);
  // Blocked connectors → deny rules in the agent's Claude settings, before anything runs.
  syncPermissionsFromPolicy(config.agentWorkspaceDir);

  if (args.includes('--doctor')) {
    const report = await runPreflight(config);
    console.log(formatPreflightCli(report));
    process.exit(report.allCoreReady ? 0 : 1);
  }

  if (args.includes('--setup')) {
    const report = await runGuidedCliSetup(config);
    process.exit(report.allCoreReady ? 0 : 1);
  }

  const dbPath = path.join(config.dataDir, 'agent-bond.db');
  const db = new BondDatabase(dbPath);

  if (args.includes('--export')) {
    const res = await exportSpreadsheets(db, config.dataDir);
    console.log(`Exported ${res.approvedCount} approved and ${res.pendingCount} pending document(s):`);
    console.log(`  Excel : ${res.xlsxPath}`);
    console.log(`  CSV   : ${res.csvPath}`);
    db.close();
    return;
  }

  const gateway = new BaileysGateway(config);

  if (args.includes('--list-groups')) {
    console.log('Connecting to WhatsApp to list groups (scan QR if prompted)...');
    gateway.once('connected', async () => {
      const groups = await gateway.listGroups();
      console.log('\n=== Your WhatsApp Groups ===');
      for (const g of groups) {
        console.log(`  ${g.subject} (${g.participantCount} members) -> ${g.jid}`);
      }
      await gateway.stop();
      db.close();
      process.exit(0);
    });
    await gateway.start({ printTerminalQr: true });
    return;
  }

  // Only one Agent Bond may use this WhatsApp login: two copies fight over it ("replaced by another session").
  if (!takeInstanceLock(config.dataDir)) {
    console.error('Agent Bond is already running (see data/agent-bond.pid). Stop it first: `bond stop` or `systemctl --user stop agent-bond`.');
    process.exit(1);
  }

  // Full 24/7 Linux Server Daemon Mode (Agent Bond v2)
  let preflight = await runPreflight(config);
  console.log(formatPreflightCli(preflight));

  const runtimeState = new RuntimeControlPlane(db);
  // The brain is a signed-in CLI. Which one (and its model) is chosen on the Agent page.
  const brain = new ProviderBrain(
    {
      claude: new ClaudeCodeRunner(
        config,
        () => runtimeState.getModel('claude'),
        () => preflight.claude.binaryPath ?? (config.claudeBin || 'claude')
      ),
      codex: new CodexRunner(
        config,
        () => runtimeState.getModel('codex'),
        () => preflight.codex?.binaryPath ?? (config.codexBin || 'codex')
      ),
    },
    runtimeState,
    ({ from, to }) => orchestrator.log('warn', 'agent', `${from} hit its usage limit — ${to} is answering for now.`)
  );

  const orchestrator = new AgentOrchestrator({
    config,
    db,
    transport: gateway,
    brain,
    runtimeState,
    getTranscriberOptions: () => ({
      ffmpegBin: preflight.ffmpeg.binaryPath,
      whisperBin: preflight.whisper.binaryPath,
      whisperModel: config.whisperModel,
    }),
    onDataChanged: async () => {
      await exportSpreadsheets(db, config.dataDir).catch(() => {});
    },
  });

  const scheduler = new BondScheduler(db, runtimeState, {
    executeScheduledJob: (job) => orchestrator.executeScheduledJob(job),
  });

  // Load any previously activated groups into gateway allowlist on startup
  orchestrator.refreshTransportActiveGroups();
  // One private channel: the Owner's "Message yourself" chat. (A Bond Desk group from older versions is retired.)
  if (db.getSetting(OWNER_DESK_SETTING)) db.setSetting(OWNER_DESK_SETTING, '');
  gateway.setOwnerDeskJid(null);
  watchWhatsAppHealth(gateway, (level, text) => orchestrator.log(level, 'whatsapp', text));

  // The Owner's WhatsApp "Message yourself" chat: asks for OKs when away, `@bond …` to talk to the agent.
  // The agent acting on its own: briefs, inbox/money watch, its follow-ups, nightly backups.
  const proactive = new ProactiveEngine({
    db,
    config,
    orchestrator,
    isPaused: () => runtimeState.isMasterPaused(),
    isRateLimited: () => runtimeState.isRateLimited(),
  });
  const selfChat = new SelfChatDesk({ db, transport: gateway, orchestrator, runtime: runtimeState, proactive });
  selfChat.start();
  // Messages that were waiting for Claude's usage limit before a restart; and the nightly journal.
  orchestrator.restoreHeldMessages();
  orchestrator.startJournal();
  proactive.start();

  // Background errors go to the activity log (rate-limited) instead of crashing the process.
  let recentProblems = 0;
  setInterval(() => (recentProblems = 0), 60_000).unref();
  setCrashReporter((text) => {
    console.error(text);
    if (++recentProblems <= 5) orchestrator.log('warn', 'system', text);
  });

  // The laptop stays awake while the agent runs (lid closed or idle), except on low battery.
  const keepAwake = new KeepAwake({ isEnabled: () => db.getSetting('keep_awake') !== 'false' });
  keepAwake.on('holding', () => orchestrator.log('info', 'system', `Keeping the laptop awake (${keepAwake.status().reason}).`));
  keepAwake.on('low_battery', (b: { percent: number }) =>
    orchestrator.alert('low_battery', `Battery at ${b.percent}% and not charging — I'm letting the laptop sleep so it doesn't die. Plug it in and I'll stay awake again.`)
  );
  keepAwake.on('failed', (err: Error) => orchestrator.log('warn', 'system', `Couldn't keep the laptop awake: ${err.message}`));
  keepAwake.start();

  // Alerts also pop up on this computer (WhatsApp may be the thing that's down).
  const desktopNotify = (text: string) => {
    try {
      spawn('notify-send', ['-u', 'critical', '-a', 'Agent Bond', 'Agent Bond', text], { stdio: 'ignore' }).on('error', () => {}).unref();
    } catch {
      /* no desktop */
    }
  };
  orchestrator.on('alert', (a: { text: string }) => desktopNotify(a.text));

  // WhatsApp down for more than 3 minutes → tell the Owner here; when it's back, on WhatsApp too.
  let offlineSince: number | null = null;
  let offlineAlerted = false;
  const waWatch = setInterval(() => {
    if (db.getSetting('whatsapp_enabled') === 'false') return;
    const up = gateway.getStatus() === 'connected';
    if (!up) {
      offlineSince ??= Date.now();
      if (!offlineAlerted && Date.now() - offlineSince > 3 * 60_000) {
        offlineAlerted = true;
        orchestrator.log('error', 'alert', 'WhatsApp has been disconnected for more than 3 minutes.');
        desktopNotify('WhatsApp has been disconnected for 3+ minutes — the agent can’t see your groups. Run `bond status`, or `bond phone` if it needs a new QR scan.');
      }
    } else if (offlineSince) {
      const mins = Math.round((Date.now() - offlineSince) / 60_000);
      if (offlineAlerted) {
        orchestrator.emit('alert', { kind: 'whatsapp_back', text: `WhatsApp was down for ${mins} min and is back now. I'm catching up on what I missed.` });
      }
      offlineSince = null;
      offlineAlerted = false;
    }
  }, 30_000);
  waWatch.unref();

  gateway.on('routed_message', ({ route, message }) => {
    if (route.kind === 'owner_self_chat' || route.kind === 'owner_desk') {
      void selfChat.handleIncoming(message, { desk: route.kind === 'owner_desk' }).catch((err) => orchestrator.log('error', 'whatsapp', `Self-chat: ${String(err)}`));
      return;
    }
    void orchestrator.handleRoutedMessage(route, message);
  });

  // Live single-group refreshes and newly joined groups pushed by the gateway.
  gateway.on('directory_synced', (result: DirectorySyncResult) => {
    void orchestrator.persistDirectorySyncResult(result).catch((err) => {
      orchestrator.log('error', 'sync', `Saving directory update failed: ${String(err)}`);
    });
  });

  // WhatsApp can push thousands of contacts right after connecting: save them in
  // chunked transactions (quietly) instead of one blocking write per contact.
  gateway.on('contacts_updated', (contacts: SyncedContactDirectoryItem[]) => {
    void orchestrator
      .persistDirectorySyncResult({ groups: [], contacts, syncedAt: new Date().toISOString() }, { quiet: true })
      .catch((err) => {
        orchestrator.log('error', 'sync', `Saving contacts failed: ${String(err)}`);
      });
  });

  // Once WhatsApp is back after a restart, answer what was left unanswered (replies need the connection).
  let recovered = false;
  gateway.on('connected', ({ ownJids }: { ownJids: string[] }) => {
    orchestrator.log('info', 'whatsapp', `Connected to WhatsApp (${ownJids[0] ?? 'linked'}).`);
    if (!recovered) {
      recovered = true;
      try {
        orchestrator.recoverUnfinishedTasks();
      } catch (err) {
        orchestrator.log('error', 'queue', `Picking up unanswered messages failed: ${String(err)}`);
      }
      void selfChat.recoverPendingAsks().catch((err) => orchestrator.log('error', 'whatsapp', `Picking up your questions failed: ${String(err)}`));
    }
    // Full sync only when the directory is empty or older than 6h — never on every reconnect.
    void orchestrator
      .autoSyncDirectoryIfStale()
      .catch((err) => orchestrator.log('warn', 'sync', `Auto-sync failed: ${String(err)}`));
  });

  gateway.on(
    'disconnected',
    (info: { code: number | null; reason: string; willRetry: boolean; attempt?: number; delayMs?: number }) => {
      const retry = info.willRetry
        ? ` Retrying in ${Math.round((info.delayMs ?? 0) / 1000)}s (attempt ${info.attempt ?? 1}).`
        : ' Not retrying automatically.';
      orchestrator.log(
        info.willRetry ? 'warn' : 'error',
        'whatsapp',
        `WhatsApp disconnected: ${info.reason}${info.code ? ` [${info.code}]` : ''}.${retry}`,
        info
      );
    }
  );

  // Event-loop watchdog: a blocked loop silently kills the WhatsApp keep-alive, so surface it.
  let lastTick = Date.now();
  const loopWatchdog = setInterval(() => {
    const now = Date.now();
    const lag = now - lastTick - 1000;
    lastTick = now;
    if (lag > 5000) {
      orchestrator.log('warn', 'system', `Event loop was blocked for ${(lag / 1000).toFixed(1)}s (WhatsApp keep-alive at risk).`);
    }
  }, 1000);
  loopWatchdog.unref();

  // Taps on the answer polls, and 👍 / 👎 reactions, in your WhatsApp self-chat.
  gateway.on('poll_vote', (v: Parameters<SelfChatDesk['handlePollVote']>[0]) => {
    void selfChat.handlePollVote(v).catch((err) => orchestrator.log('error', 'whatsapp', `Poll answer: ${String(err)}`));
  });
  gateway.on('reaction', (r: { targetId: string; emoji: string }) => {
    void selfChat.handleReaction(r).catch((err) => orchestrator.log('error', 'whatsapp', `Reaction: ${String(err)}`));
  });

  gateway.on('caught_up', ({ count }: { count: number }) => {
    orchestrator.log('info', 'whatsapp', `Picked up ${count} message${count === 1 ? '' : 's'} WhatsApp held while I was offline.`);
  });
  gateway.on('receive_stalled', ({ silentForMs }: { silentForMs: number }) => {
    orchestrator.log('warn', 'whatsapp', `WhatsApp stopped delivering messages (nothing for ${Math.round(silentForMs / 60_000)} min) — reconnecting to collect them.`);
  });

  gateway.on('logged_out', () => {
    orchestrator.log(
      'error',
      'whatsapp',
      'WhatsApp logged out. Open the Agent page and choose "Link a different phone" to scan a new QR code.'
    );
  });

  const webServer = new ControlCenterServer({
    config,
    db,
    transport: gateway,
    orchestrator,
    getPreflight: () => preflight,
    setPreflight: (r) => {
      preflight = r;
    },
    scheduler,
    selfChat,
    proactive,
    keepAwake,
  });

  const bound = await webServer.start();
  scheduler.start();
  console.log(`\nAgent Bond v2 Control Center -> http://${bound.host}:${bound.port}`);
  console.log('Sign in: run `bond open` (or `bond phone` for your phone).');
  if (db.listSyncedGroups(true).length === 0 && !config.targetGroupJid) {
    console.log('No WhatsApp groups activated yet — open the Web UI, scan QR, and click Activate on your work groups.');
  }

  // The Owner can switch the WhatsApp connection off from the Agent page; respect that across restarts.
  if (db.getSetting('whatsapp_enabled') === 'false') {
    console.log('WhatsApp is switched off in the Agent page — not connecting.');
  } else {
    await gateway.start({ printTerminalQr: true });
  }

  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down Agent Bond cleanly...`);
    // Never hang on shutdown (a stuck socket must not keep a zombie WhatsApp session alive).
    setTimeout(() => {
      console.error('Shutdown took too long, forcing exit.');
      process.exit(1);
    }, 8000).unref();
    clearInterval(loopWatchdog);
    scheduler.stop();
    proactive.stop();
    keepAwake.stop();
    clearInterval(waWatch);
    orchestrator.shutdown();
    await gateway.stop();
    await webServer.stop();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal error starting Agent Bond:', err);
  process.exit(1);
});
