import { spawn } from 'node:child_process';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { AppConfig, PreflightReport } from '../types.js';
import { runPreflight } from './detector.js';

export interface SetupGuideStep {
  id: string;
  title: string;
  status: 'done' | 'action_required' | 'optional';
  description: string;
  command: string | null;
}

export function buildSetupGuide(report: PreflightReport): SetupGuideStep[] {
  const steps: SetupGuideStep[] = [];

  steps.push({
    id: 'node',
    title: 'Node.js 22+ Runtime',
    status: report.nodeSupported ? 'done' : 'action_required',
    description: report.nodeSupported
      ? `Detected ${report.nodeVersion} (native SQLite supported).`
      : `Detected ${report.nodeVersion}. Please upgrade to Node.js 22.13+ or 24+.`,
    command: report.nodeSupported ? null : 'Install Node.js 24 LTS via your Linux package manager or fnm/nvm',
  });

  if (report.claude.status === 'ready') {
    steps.push({
      id: 'claude_cli',
      title: 'Claude Code CLI & Claude Pro Auth',
      status: 'done',
      description: `Auto-selected ${report.claude.binaryPath} (${report.claude.version ?? 'ready'}).`,
      command: null,
    });
  } else if (report.claude.status === 'not_installed') {
    steps.push({
      id: 'claude_cli',
      title: 'Install Claude Code CLI',
      status: 'action_required',
      description: 'Claude Code CLI is not installed yet. Install it first, then sign in with your Claude Pro account.',
      command: report.claude.installHint,
    });
    steps.push({
      id: 'claude_auth',
      title: 'Authenticate with Claude Pro',
      status: 'action_required',
      description: 'Sign into your Claude Pro subscription via Anthropic OAuth.',
      command: 'claude login',
    });
  } else {
    steps.push({
      id: 'claude_auth',
      title: 'Authenticate with Claude Pro',
      status: 'action_required',
      description: `Claude Code CLI found at ${report.claude.binaryPath}, but login is required.`,
      command: `${report.claude.binaryPath} login`,
    });
  }

  steps.push({
    id: 'ffmpeg',
    title: 'ffmpeg (Voice Note Audio Conversion)',
    status: report.ffmpeg.status === 'ready' ? 'done' : 'optional',
    description: report.ffmpeg.detail,
    command: report.ffmpeg.installHint,
  });

  steps.push({
    id: 'whisper',
    title: 'Local Whisper (Voice Note Transcription)',
    status: report.whisper.status === 'ready' ? 'done' : 'optional',
    description: report.whisper.detail,
    command: report.whisper.installHint,
  });

  return steps;
}

export function formatPreflightCli(report: PreflightReport): string {
  const lines: string[] = [
    '=== Agent Bond — System Preflight ===',
    `OS / Distro : ${report.distro.name} (${report.distro.family}, pkg: ${report.distro.packageManager})`,
    `Node.js     : ${report.nodeVersion} [${report.nodeSupported ? 'OK' : 'UPGRADE REQUIRED'}]`,
    `Claude CLI  : ${report.claude.status.toUpperCase()}${report.claude.binaryPath ? ` (${report.claude.binaryPath})` : ''}`,
    `ffmpeg      : ${report.ffmpeg.status.toUpperCase()}${report.ffmpeg.binaryPath ? ` (${report.ffmpeg.binaryPath})` : ''}`,
    `Whisper STT : ${report.whisper.status.toUpperCase()}${report.whisper.binaryPath ? ` (${report.whisper.binaryPath})` : ''}`,
    '',
  ];

  const steps = buildSetupGuide(report).filter((s) => s.status !== 'done');
  if (steps.length === 0) {
    lines.push('All core and voice-note dependencies are ready!');
  } else {
    lines.push('Recommended next steps:');
    for (const step of steps) {
      const tag = step.status === 'action_required' ? '[REQUIRED]' : '[OPTIONAL]';
      lines.push(`  ${tag} ${step.title}: ${step.description}`);
      if (step.command) {
        lines.push(`      -> ${step.command}`);
      }
    }
  }
  return lines.join('\n');
}

function runInteractiveShellCommand(command: string): Promise<number> {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'bash';
    const args = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-lc', command];
    const child = spawn(shell, args, { stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

/**
 * Guided CLI onboarding flow: if Claude CLI is installed and authenticated,
 * it auto-selects it with zero prompts. Otherwise it guides install + `claude login`.
 */
export async function runGuidedCliSetup(config: AppConfig): Promise<PreflightReport> {
  let report = await runPreflight(config);
  console.log(formatPreflightCli(report));

  if (report.claude.status === 'ready') {
    return report;
  }

  const rl = readline.createInterface({ input, output });
  try {
    if (report.claude.status === 'not_installed' && report.claude.installHint) {
      const ans = await rl.question(
        `\nClaude Code CLI is missing. Install it now via official installer? (y/N): `
      );
      if (ans.trim().toLowerCase() === 'y') {
        const cmd =
          process.platform === 'win32'
            ? 'irm https://claude.ai/install.ps1 | iex'
            : 'curl -fsSL https://claude.ai/install.sh | bash';
        await runInteractiveShellCommand(cmd);
        report = await runPreflight(config);
      }
    }

    if (report.claude.status === 'needs_auth' && report.claude.binaryPath) {
      const ans = await rl.question(
        `\nRun "${report.claude.binaryPath} login" now to sign in with your Claude Pro subscription? (Y/n): `
      );
      if (ans.trim().toLowerCase() !== 'n') {
        await runInteractiveShellCommand(`"${report.claude.binaryPath}" login`);
        report = await runPreflight(config);
      }
    }
  } finally {
    rl.close();
  }

  console.log('\nUpdated preflight status:\n' + formatPreflightCli(report));
  return report;
}
