import path from 'node:path';
import { ClaudeCodeRunner } from './agent/claudeRunner.js';
import { CodexRunner } from './agent/codexRunner.js';
import { AgentOrchestrator } from './agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from './config.js';
import { ProviderBrain } from './control/providerAdapter.js';
import { RuntimeControlPlane } from './control/runtimeState.js';
import { exportSpreadsheets } from './export/spreadsheet.js';
import { runPreflight } from './preflight/detector.js';
import { formatPreflightCli, runGuidedCliSetup } from './preflight/setupFlow.js';
import { BondScheduler } from './scheduler/scheduler.js';
import { BondDatabase } from './storage/db.js';
import { ControlCenterServer } from './web/server.js';
import { BaileysGateway, type DirectorySyncResult, type SyncedContactDirectoryItem } from './whatsapp/gateway.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = loadConfig();
  ensureWorkspaceInitialized(config);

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

  gateway.on('routed_message', ({ route, message }) => {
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

  gateway.on('connected', ({ ownJids }: { ownJids: string[] }) => {
    orchestrator.log('info', 'whatsapp', `Connected to WhatsApp (${ownJids[0] ?? 'linked'}).`);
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
  });

  const bound = await webServer.start();
  scheduler.start();
  console.log(`\nAgent Bond v2 Control Center -> http://${bound.host}:${bound.port}`);
  console.log(`Auth Token -> ${config.webAuthToken}`);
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
