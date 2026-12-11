import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  checkClaudeCli,
  getDistroInstallHint,
  parseOsRelease,
  runPreflight,
  type CommandRunner,
} from '../src/preflight/detector.js';
import { buildSetupGuide } from '../src/preflight/setupFlow.js';

describe('Preflight OS/Distro & Claude CLI Detection', () => {
  it('parses Arch / Omarchy / Ubuntu / Fedora os-release accurately', () => {
    const omarchy = parseOsRelease('ID=arch\nPRETTY_NAME="Omarchy Linux (Arch)"\n');
    expect(omarchy.family).toBe('arch');
    expect(omarchy.packageManager).toBe('pacman');

    const ubuntu = parseOsRelease('ID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 24.04 LTS"\n');
    expect(ubuntu.family).toBe('debian');
    expect(ubuntu.packageManager).toBe('apt');

    const fedora = parseOsRelease('ID=fedora\nPRETTY_NAME="Fedora Linux 41"\n');
    expect(fedora.family).toBe('fedora');
    expect(fedora.packageManager).toBe('dnf');
  });

  it('auto-selects Claude CLI when installed and authenticated', async () => {
    const distro = parseOsRelease('ID=arch\nPRETTY_NAME="Omarchy"\n');
    const mockRunner: CommandRunner = async (bin, args) => {
      if ((bin === 'which' || bin === 'where.exe') && args[0] === 'claude') {
        return { ok: true, stdout: '/home/user/.local/bin/claude', stderr: '', code: 0 };
      }
      if (bin === '/home/user/.local/bin/claude' && args[0] === '--version') {
        return { ok: true, stdout: '2.1.350 (Claude Code)', stderr: '', code: 0 };
      }
      if (bin === '/home/user/.local/bin/claude' && args[0] === 'auth') {
        return { ok: true, stdout: '{"loggedIn": true, "plan": "pro"}', stderr: '', code: 0 };
      }
      return { ok: false, stdout: '', stderr: 'not found', code: 1 };
    };

    const result = await checkClaudeCli('', distro, mockRunner);
    expect(result.status).toBe('ready');
    expect(result.binaryPath).toBe('/home/user/.local/bin/claude');
    expect(result.version).toContain('2.1.350');
  });

  it('returns needs_auth and login guidance when Claude CLI is installed but not signed in', async () => {
    const distro = parseOsRelease('ID=ubuntu\nID_LIKE=debian\n');
    const mockRunner: CommandRunner = async (bin, args) => {
      if ((bin === 'which' || bin === 'where.exe') && args[0] === 'claude') {
        return { ok: true, stdout: '/usr/local/bin/claude', stderr: '', code: 0 };
      }
      if (bin === '/usr/local/bin/claude' && args[0] === '--version') {
        return { ok: true, stdout: '2.1.350', stderr: '', code: 0 };
      }
      if (bin === '/usr/local/bin/claude' && args[0] === 'auth') {
        return { ok: false, stdout: 'Not logged in', stderr: '', code: 1 };
      }
      return { ok: false, stdout: '', stderr: '', code: 1 };
    };

    const result = await checkClaudeCli('', distro, mockRunner);
    expect(result.status).toBe('needs_auth');
    expect(result.authHint).toContain('login');
  });

  it('returns not_installed with distro-appropriate setup steps when Claude CLI is absent', async () => {
    const distro = parseOsRelease('ID=arch\nPRETTY_NAME="Omarchy"\n');
    const mockRunner: CommandRunner = async () => ({ ok: false, stdout: '', stderr: 'not found', code: 1 });
    const cfg = loadConfig({ CLAUDE_BIN: '' });
    const report = await runPreflight(cfg, { distro, runner: mockRunner });

    expect(report.claude.status).toBe('not_installed');
    expect(report.allCoreReady).toBe(false);
    expect(report.voiceReady).toBe(false);
    expect(getDistroInstallHint('ffmpeg', distro)).toContain('pacman');

    const guide = buildSetupGuide(report);
    expect(guide.some((s) => s.id === 'claude_cli' && s.status === 'action_required')).toBe(true);
    expect(guide.some((s) => s.id === 'claude_auth' && s.status === 'action_required')).toBe(true);
  });
});
