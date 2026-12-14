import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../types.js';
import { ensureAgentSettings, ensureOwnerSettings } from './agentSettings.js';
import { privateAllowedTools, lookupAllowedTools, readPolicy } from './toolPolicy.js';
import {
  AGENT_OUTPUT_JSON_SCHEMA,
  buildAgentPrompt,
  parseAgentJsonText,
  parseAgentOutputObject,
  type AgentBrain,
  type AgentResult,
  type AgentRunContext,
  type PermissionRequest,
} from './brain.js';


export interface CliRunOutput {
  stdout: string;
  stderr: string;
  code: number;
}

/** Spawn a CLI in the agent workspace, feed the prompt on stdin, collect output. */
export function runCli(
  bin: string,
  args: string[],
  input: string,
  opts: { cwd: string; timeoutMs: number; label: string; env?: Record<string, string> }
): Promise<CliRunOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, windowsHide: true, env: { ...process.env, ...opts.env } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      // A run that ignores SIGTERM would hold its chat's line forever.
      setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), 5000).unref();
      reject(new Error(`${opts.label} timed out after ${Math.round(opts.timeoutMs / 1000)}s`));
    }, opts.timeoutMs);
    child.stdout.on('data', (c) => (out += String(c)));
    child.stderr.on('data', (c) => (err += String(c)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, stderr: err, code: code ?? 1 });
    });
    child.stdin.write(input);
    child.stdin.end();
  });
}

/** Environment for agent runs: the history database, and the agent's own Python (PDF/Excel/Word libraries) first on PATH. */
export function agentEnv(config: AppConfig): Record<string, string> {
  const venvBin = path.join(config.agentWorkspaceDir, '.venv', 'bin');
  return {
    BOND_DB: path.join(config.dataDir, 'agent-bond.db'),
    ...(fs.existsSync(venvBin) ? { PATH: `${venvBin}${path.delimiter}${process.env.PATH ?? ''}`, VIRTUAL_ENV: path.dirname(venvBin) } : {}),
  };
}

/** Parse `claude -p --output-format json` into the agent answer + session/permission info. */
export function parseClaudeCliJson(rawStdout: string): AgentResult {
  const trimmed = rawStdout.trim();
  if (!trimmed) throw new Error('Claude Code CLI returned empty stdout.');
  const start = trimmed.indexOf('{');
  const envelope = JSON.parse(start > 0 ? trimmed.slice(start) : trimmed) as Record<string, unknown>;

  const denials = Array.isArray(envelope['permission_denials']) ? (envelope['permission_denials'] as Array<Record<string, unknown>>) : [];
  const permissionRequests: PermissionRequest[] = denials.map((d) => ({
    tool: String(d['tool_name'] ?? 'unknown'),
    input: d['tool_input'] ?? null,
  }));
  const meta = {
    provider: 'claude' as const,
    sessionId: typeof envelope['session_id'] === 'string' ? envelope['session_id'] : null,
    permissionRequests,
  };

  if (envelope['is_error'] === true) {
    throw new Error(`Claude CLI reported error: ${String(envelope['result'] ?? 'unknown error')}`);
  }

  let output;
  if (envelope['structured_output'] && typeof envelope['structured_output'] === 'object') {
    output = parseAgentOutputObject(envelope['structured_output']);
  } else if (typeof envelope['result'] === 'string') {
    output = parseAgentJsonText(envelope['result']);
  } else {
    output = parseAgentOutputObject(envelope);
  }
  return { ...output, meta };
}

/**
 * Claude Code CLI (`claude -p`) on the Owner's own subscription. Uses everything the CLI already has:
 * AGENTS.md/CLAUDE.md, skills, the claude.ai connectors (Gmail, Sheets, Drive…), and the
 * permission allow-list in agent-workspace/.claude/settings.json. Anything not allowed is refused by
 * the CLI and reported back as a permission request for the Owner.
 */
/** A member's `#bond` look-up gets this long at most. */
export const LOOKUP_TIMEOUT_MS = 90_000;

export class ClaudeCodeRunner implements AgentBrain {
  constructor(
    private readonly config: AppConfig,
    private readonly getModel: () => string | null = () => null,
    private readonly getBin: () => string = () => config.claudeBin || 'claude'
  ) {}

  public buildArgs(context: AgentRunContext): string[] {
    const args = [
      '-p',
      '--output-format',
      'json',
      '--json-schema',
      AGENT_OUTPUT_JSON_SCHEMA,
      // Never prompt (there is nobody at a terminal): unlisted tools are refused and reported.
      '--permission-mode',
      'dontAsk',
      '--model',
      context.model || this.getModel() || this.config.claudeModel,
    ];
    const ws = this.config.agentWorkspaceDir;
    const owner = context.trust === 'owner';
    // Private runs: the workbench settings (sandboxed programs, memory/work writes) and the business
    // connectors without asking. Group runs: the plain settings, and no programs or file writes at all.
    args.push('--settings', owner ? ensureOwnerSettings(ws) : ensureAgentSettings(ws));
    const allow = new Set(context.resume?.allowTools ?? []);
    // A member's `#bond` look-up: read-only Gmail / Sheets / Stripe, nothing else.
    if (context.lookup && !owner) for (const t of lookupAllowedTools(readPolicy(ws))) allow.add(t);
    // The Owner, and teammates the Owner trusts, get look-ups/drafts on the business connectors.
    else if (owner || context.trustedSender) for (const t of privateAllowedTools(readPolicy(ws))) allow.add(t);
    const session = context.resume?.sessionId ?? context.continueSession;
    if (session) args.push('--resume', session);
    if (allow.size > 0) args.push('--allowedTools', ...allow);
    if (!owner) args.push('--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit');
    return args;
  }

  public async run(context: AgentRunContext): Promise<AgentResult> {
    const prompt = context.resume ? context.resume.note : buildAgentPrompt(context);
    const { stdout, stderr, code } = await runCli(this.getBin(), this.buildArgs(context), prompt, {
      cwd: this.config.agentWorkspaceDir,
      // Look-ups are small jobs: a short time limit keeps them from eating the Owner's plan.
      timeoutMs: context.lookup ? Math.min(LOOKUP_TIMEOUT_MS, this.config.claudeTimeoutMs) : this.config.claudeTimeoutMs,
      label: 'Claude CLI',
      env: agentEnv(this.config),
    });
    if (code !== 0 && !stdout.trim()) {
      throw new Error(`Claude CLI exited with code ${code}: ${stderr.trim()}`);
    }
    return parseClaudeCliJson(stdout);
  }
}
