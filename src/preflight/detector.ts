import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppConfig, LinuxDistroInfo, PreflightReport, ToolCheckResult } from '../types.js';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
}

export type CommandRunner = (
  bin: string,
  args: string[],
  timeoutMs?: number
) => Promise<ExecResult>;

export const defaultCommandRunner: CommandRunner = async (bin, args, timeoutMs = 8000) => {
  try {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      shell: isWinCmd,
      windowsHide: true,
      env: process.env,
    });
    return { ok: true, stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim(), code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? '').trim(),
      stderr: String(e.stderr ?? e.message ?? '').trim(),
      code: typeof e.code === 'number' ? e.code : 1,
    };
  }
};

export function parseOsRelease(content: string, platform: NodeJS.Platform = 'linux'): LinuxDistroInfo {
  const kv: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    kv[key] = val;
  }

  const id = (kv['ID'] ?? 'linux').toLowerCase();
  const idLike = (kv['ID_LIKE'] ?? '').toLowerCase();
  const name = kv['PRETTY_NAME'] ?? kv['NAME'] ?? id;
  const combined = `${id} ${idLike} ${name.toLowerCase()}`;

  if (combined.includes('arch') || combined.includes('omarchy') || combined.includes('manjaro') || combined.includes('endeavour')) {
    return { platform, id, name, family: 'arch', packageManager: 'pacman' };
  }
  if (combined.includes('debian') || combined.includes('ubuntu') || combined.includes('mint') || combined.includes('pop')) {
    return { platform, id, name, family: 'debian', packageManager: 'apt' };
  }
  if (combined.includes('fedora') || combined.includes('rhel') || combined.includes('centos') || combined.includes('rocky')) {
    return { platform, id, name, family: 'fedora', packageManager: 'dnf' };
  }
  return { platform, id, name, family: 'other', packageManager: 'unknown' };
}

export function detectLinuxDistro(): LinuxDistroInfo {
  if (process.platform !== 'linux') {
    return {
      platform: process.platform,
      id: process.platform,
      name: `${os.type()} ${os.release()}`,
      family: 'other',
      packageManager: 'unknown',
    };
  }
  try {
    const content = fs.readFileSync('/etc/os-release', 'utf8');
    return parseOsRelease(content, 'linux');
  } catch {
    return {
      platform: 'linux',
      id: 'linux',
      name: 'Linux (unknown distro)',
      family: 'other',
      packageManager: 'unknown',
    };
  }
}

export async function findBinary(
  candidates: string[],
  extraDirs: string[] = [],
  runner: CommandRunner = defaultCommandRunner
): Promise<string | null> {
  const uniqueCandidates = [...new Set(candidates.filter(Boolean))];
  const lookupCmd = process.platform === 'win32' ? 'where.exe' : 'which';

  for (const candidate of uniqueCandidates) {
    if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
      return candidate;
    }
    const found = await runner(lookupCmd, [candidate], 4000);
    if (found.ok && found.stdout) {
      const firstLine = found.stdout.split(/\r?\n/)[0]?.trim();
      if (firstLine) return firstLine;
    }
    for (const dir of extraDirs) {
      const full = path.join(dir, candidate);
      if (fs.existsSync(full)) return full;
      if (process.platform === 'win32') {
        for (const ext of ['.exe', '.cmd']) {
          if (fs.existsSync(full + ext)) return full + ext;
        }
      }
    }
  }
  return null;
}

export function getDistroInstallHint(tool: 'claude' | 'ffmpeg' | 'whisper', distro: LinuxDistroInfo): string {
  if (tool === 'claude') {
    if (distro.platform === 'win32') {
      return 'irm https://claude.ai/install.ps1 | iex  (or: npm install -g @anthropic-ai/claude-code)';
    }
    return 'curl -fsSL https://claude.ai/install.sh | bash  (or: npm install -g @anthropic-ai/claude-code)';
  }
  if (tool === 'ffmpeg') {
    switch (distro.packageManager) {
      case 'pacman':
        return 'sudo pacman -S --needed ffmpeg';
      case 'apt':
        return 'sudo apt update && sudo apt install -y ffmpeg';
      case 'dnf':
        return 'sudo dnf install -y ffmpeg';
      default:
        return 'Install ffmpeg via your system package manager';
    }
  }
  // whisper
  switch (distro.packageManager) {
    case 'pacman':
      return 'yay -S whisper.cpp  (or: pipx install faster-whisper / openai-whisper)';
    case 'apt':
      return 'pipx install openai-whisper  (or build whisper.cpp and place whisper-cli in ~/.local/bin)';
    case 'dnf':
      return 'pipx install openai-whisper  (or build whisper.cpp and place whisper-cli in ~/.local/bin)';
    default:
      return 'Install whisper.cpp (whisper-cli) or pip install openai-whisper';
  }
}

export async function checkClaudeCli(
  configuredBin: string,
  distro: LinuxDistroInfo,
  runner: CommandRunner = defaultCommandRunner
): Promise<ToolCheckResult> {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.claude', 'local'),
    '/usr/local/bin',
  ];

  const binPath = await findBinary(
    [configuredBin, 'claude'],
    extraDirs,
    runner
  );

  if (!binPath) {
    return {
      name: 'claude',
      status: 'not_installed',
      binaryPath: null,
      version: null,
      detail: 'Claude Code CLI was not found in PATH or ~/.local/bin.',
      installHint: getDistroInstallHint('claude', distro),
      authHint: 'After installing, run: claude login (sign in with your Claude Pro account)',
    };
  }

  const ver = await runner(binPath, ['--version'], 6000);
  const versionStr = ver.ok ? ver.stdout.split(/\r?\n/)[0] ?? ver.stdout : null;

  // Check authentication status non-destructively.
  // Claude Code v2+ exposes `claude auth status`. If an older build does not support it,
  // check for ~/.claude credentials as fallback.
  const authCheck = await runner(binPath, ['auth', 'status'], 6000);
  const combinedAuth = `${authCheck.stdout}\n${authCheck.stderr}`.toLowerCase();

  let authenticated = false;
  if (authCheck.ok && (combinedAuth.includes('logged in') || combinedAuth.includes('authenticated') || combinedAuth.includes('true') || combinedAuth.includes('pro') || combinedAuth.includes('max'))) {
    authenticated = !combinedAuth.includes('not logged in') && !combinedAuth.includes('"loggedin":false') && !combinedAuth.includes('"loggedin": false');
  } else if (combinedAuth.includes('not logged in') || combinedAuth.includes('unauthenticated')) {
    authenticated = false;
  } else {
    // Fallback check for credential files created by `claude login`
    const credPaths = [
      path.join(home, '.claude', '.credentials.json'),
      path.join(home, '.claude', 'credentials.json'),
      path.join(home, '.config', 'claude', 'credentials.json'),
    ];
    authenticated = credPaths.some((p) => fs.existsSync(p));
  }

  if (!authenticated) {
    return {
      name: 'claude',
      status: 'needs_auth',
      binaryPath: binPath,
      version: versionStr,
      detail: 'Claude Code CLI is installed, but not signed into your Claude Pro account yet.',
      installHint: null,
      authHint: `Run "${binPath} login" in your terminal and complete the Claude Pro browser sign-in.`,
    };
  }

  return {
    name: 'claude',
    status: 'ready',
    binaryPath: binPath,
    version: versionStr,
    detail: 'Claude Code CLI detected and authenticated.',
    installHint: null,
    authHint: null,
  };
}

/** OpenAI Codex CLI on the Owner's ChatGPT plan (optional second brain). */
export async function checkCodexCli(configuredBin: string, runner: CommandRunner = defaultCommandRunner): Promise<ToolCheckResult> {
  const home = os.homedir();
  const binPath = await findBinary([configuredBin, 'codex'], [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), '/usr/local/bin'], runner);
  if (!binPath) {
    return {
      name: 'codex',
      status: 'not_installed',
      binaryPath: null,
      version: null,
      detail: 'Codex CLI is not installed (optional).',
      installHint: 'npm install -g @openai/codex',
      authHint: 'After installing, run: codex login (sign in with your ChatGPT account)',
    };
  }
  const ver = await runner(binPath, ['--version'], 6000);
  const version = ver.ok ? ver.stdout.split(/\r?\n/)[0] ?? null : null;
  const status = await runner(binPath, ['login', 'status'], 6000);
  const text = `${status.stdout}\n${status.stderr}`.toLowerCase();
  const codexHome = process.env['CODEX_HOME'] || path.join(home, '.codex');
  const authenticated = status.ok ? !text.includes('not logged in') : fs.existsSync(path.join(codexHome, 'auth.json'));
  return authenticated
    ? { name: 'codex', status: 'ready', binaryPath: binPath, version, detail: 'Codex CLI detected and signed in.', installHint: null, authHint: null }
    : {
        name: 'codex',
        status: 'needs_auth',
        binaryPath: binPath,
        version,
        detail: 'Codex CLI is installed but not signed in.',
        installHint: null,
        authHint: `Run "${binPath} login" in a terminal and sign in with ChatGPT.`,
      };
}

export async function checkFfmpeg(
  configuredBin: string,
  distro: LinuxDistroInfo,
  runner: CommandRunner = defaultCommandRunner
): Promise<ToolCheckResult> {
  const binPath = await findBinary([configuredBin, 'ffmpeg'], ['/usr/bin', '/usr/local/bin'], runner);
  if (!binPath) {
    return {
      name: 'ffmpeg',
      status: 'not_installed',
      binaryPath: null,
      version: null,
      detail: 'ffmpeg is required to convert WhatsApp .ogg voice notes for local Whisper.',
      installHint: getDistroInstallHint('ffmpeg', distro),
      authHint: null,
    };
  }
  const ver = await runner(binPath, ['-version'], 5000);
  const firstLine = ver.stdout.split(/\r?\n/)[0] ?? null;
  return {
    name: 'ffmpeg',
    status: 'ready',
    binaryPath: binPath,
    version: firstLine,
    detail: 'ffmpeg available for voice-note audio conversion.',
    installHint: null,
    authHint: null,
  };
}

export async function checkWhisper(
  configuredBin: string,
  distro: LinuxDistroInfo,
  runner: CommandRunner = defaultCommandRunner
): Promise<ToolCheckResult> {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.local', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
  ];
  const binPath = await findBinary(
    [configuredBin, 'whisper-cli', 'whisper-cpp', 'faster-whisper', 'whisper'],
    extraDirs,
    runner
  );

  if (!binPath) {
    return {
      name: 'whisper',
      status: 'not_installed',
      binaryPath: null,
      version: null,
      detail: 'Local Whisper CLI not found. Text/PDF/Image work normally; install Whisper to transcribe voice notes locally.',
      installHint: getDistroInstallHint('whisper', distro),
      authHint: null,
    };
  }

  return {
    name: 'whisper',
    status: 'ready',
    binaryPath: binPath,
    version: path.basename(binPath),
    detail: `Local Whisper detected (${path.basename(binPath)}).`,
    installHint: null,
    authHint: null,
  };
}

export async function runPreflight(
  config: AppConfig,
  options?: {
    distro?: LinuxDistroInfo;
    runner?: CommandRunner;
  }
): Promise<PreflightReport> {
  const distro = options?.distro ?? detectLinuxDistro();
  const runner = options?.runner ?? defaultCommandRunner;
  const nodeVersion = process.version;
  const major = Number(nodeVersion.replace(/^v/, '').split('.')[0] ?? 0);
  const nodeSupported = major >= 22;

  const [claude, codex, ffmpeg, whisper] = await Promise.all([
    checkClaudeCli(config.claudeBin, distro, runner),
    checkCodexCli(config.codexBin, runner),
    checkFfmpeg(config.ffmpegBin, distro, runner),
    checkWhisper(config.whisperBin, distro, runner),
  ]);

  return {
    checkedAt: new Date().toISOString(),
    distro,
    nodeVersion,
    nodeSupported,
    claude,
    codex,
    ffmpeg,
    whisper,
    allCoreReady: nodeSupported && claude.status === 'ready',
    voiceReady: ffmpeg.status === 'ready' && whisper.status === 'ready',
  };
}
