import path from 'node:path';
import { ClaudeCodeRunner } from './agent/claudeRunner.js';
import { AgentOrchestrator } from './agent/orchestrator.js';
import { ensureWorkspaceInitialized, loadConfig } from './config.js';
import { exportSpreadsheets } from './export/spreadsheet.js';
import { LearningEngine } from './learning/reflector.js';
import { runPreflight } from './preflight/detector.js';
import { formatPreflightCli, runGuidedCliSetup } from './preflight/setupFlow.js';
import { BondDatabase } from './storage/db.js';
import { ControlCenterServer } from './web/server.js';
import { BaileysGateway } from './whatsapp/gateway.js';

function applyPersistedSettings(
  config: ReturnType<typeof loadConfig>,
  db: BondDatabase
): void {
  const savedGroup = db.getSetting('target_group_jid');
  if (savedGroup) config.targetGroupJid = savedGroup;

  const savedMax = db.getSetting('auto_approve_max_amount');
  if (savedMax && Number.isFinite(Number(savedMax))) {
    config.autoApproveMaxAmount = Number(savedMax);
  }

  const savedConf = db.getSetting('min_auto_approve_confidence');
  if (savedConf && Number.isFinite(Number(savedConf))) {
    config.minAutoApproveConfidence = Number(savedConf);
  }

  const savedSensitive = db.getSetting('sensitive_action_prefixes');
  if (savedSensitive !== null) {
    config.sensitiveActionPrefixes = savedSensitive
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }

  const savedSelfChat = db.getSetting('self_chat_approvals_enabled');
  if (savedSelfChat !== null) {
    config.selfChatApprovalsEnabled = savedSelfChat === 'true';
  }
}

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
  applyPersistedSettings(config, db);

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

  // Full 24/7 Linux Server Daemon Mode
  let preflight = await runPreflight(config);
  console.log(formatPreflightCli(preflight));

  const brain = new ClaudeCodeRunner(config);
  const learning = new LearningEngine(config, db);
  const orchestrator = new AgentOrchestrator({
    config,
    db,
    transport: gateway,
    brain,
    getTranscriberOptions: () => ({
      ffmpegBin: preflight.ffmpeg.binaryPath,
      whisperBin: preflight.whisper.binaryPath,
      whisperModel: config.whisperModel,
    }),
    getClaudeBin: () => preflight.claude.binaryPath ?? config.claudeBin ?? 'claude',
    onDataChanged: async () => {
      await exportSpreadsheets(db, config.dataDir).catch(() => {});
    },
  });

  gateway.on('routed_message', ({ route, message }) => {
    void orchestrator.handleRoutedMessage(route, message);
  });

  gateway.on('connected', ({ ownJids }: { ownJids: string[] }) => {
    orchestrator.log('info', 'whatsapp', `Connected to WhatsApp (${ownJids[0] ?? 'linked'}).`);
  });

  gateway.on('logged_out', () => {
    orchestrator.log(
      'error',
      'whatsapp',
      'WhatsApp session logged out. Delete data/auth and scan a fresh QR in Setup & Health.'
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
    learning,
  });

  const bound = await webServer.start();
  console.log(`\nAgent Bond Private Control Center -> http://${bound.host}:${bound.port}`);
  console.log(`Auth Token -> ${config.webAuthToken}`);
  if (!config.targetGroupJid) {
    console.log('No WhatsApp group bound yet — open Setup & Health in the Web UI to scan QR & pick your 1 group.');
  }

  await gateway.start({ printTerminalQr: true });

  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down Agent Bond cleanly...`);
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
