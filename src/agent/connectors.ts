import { spawn } from 'node:child_process';
import { runCli } from './claudeRunner.js';

export interface ConnectorInfo {
  /** Name as the CLI shows it, e.g. "claude.ai Gmail" or "stripe". */
  name: string;
  /** Friendly label, e.g. "Gmail". */
  label: string;
  /** Tool-name prefix used in permissions, e.g. "mcp__claude_ai_Gmail". */
  toolPrefix: string;
  source: 'claude.ai' | 'local';
  status: 'connected' | 'needs_auth' | 'failed' | 'unknown';
}

/** Parse `claude mcp list` output ("<name>: <target> - ✔ Connected"). */
export function parseMcpList(stdout: string): ConnectorInfo[] {
  const out: ConnectorInfo[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^(.+?): (.+) - (.+)$/.exec(line.trim());
    if (!m) continue;
    const name = m[1].trim();
    const state = m[3].toLowerCase();
    const fromClaudeAi = name.startsWith('claude.ai ');
    const label = fromClaudeAi ? name.slice('claude.ai '.length) : name;
    out.push({
      name,
      label,
      toolPrefix: `mcp__${name.replace(/[^A-Za-z0-9_-]+/g, '_')}`,
      source: fromClaudeAi ? 'claude.ai' : 'local',
      status: state.includes('connected') && !state.includes('fail')
        ? 'connected'
        : state.includes('auth')
          ? 'needs_auth'
          : state.includes('fail')
            ? 'failed'
            : 'unknown',
    });
  }
  return out;
}

/** Ask the Claude CLI which connectors the agent would get (run from the agent workspace). */
export async function listClaudeConnectors(bin: string, workspaceDir: string): Promise<ConnectorInfo[]> {
  const { stdout, stderr, code } = await runCli(bin, ['mcp', 'list'], '', { cwd: workspaceDir, timeoutMs: 60_000, label: 'claude mcp list' });
  if (code !== 0 && !stdout.trim()) throw new Error(stderr.trim() || `claude mcp list exited with ${code}`);
  return parseMcpList(stdout);
}

/**
 * The exact tool names the agent would get, read from the CLI's start-up ("init") message.
 * The CLI is stopped right after it — before any model call — so the scan costs nothing.
 */
export function scanClaudeTools(bin: string, workspaceDir: string, settingsFile: string, timeoutMs = 60_000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      bin,
      ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--settings', settingsFile, '--model', 'haiku'],
      { cwd: workspaceDir, windowsHide: true, env: process.env }
    );
    let buf = '';
    let done = false;
    const finish = (err: Error | null, tools: string[] = []) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      if (err) reject(err);
      else resolve(tools);
    };
    const timer = setTimeout(() => finish(new Error('Tool scan timed out')), timeoutMs);
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as { type?: string; subtype?: string; tools?: unknown };
          if (msg.type === 'system' && msg.subtype === 'init' && Array.isArray(msg.tools)) {
            finish(null, msg.tools.filter((t): t is string => typeof t === 'string'));
            return;
          }
        } catch {
          /* not JSON yet */
        }
      }
    });
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(new Error('The CLI stopped before listing its tools')));
    child.stdin.end('ok');
  });
}
