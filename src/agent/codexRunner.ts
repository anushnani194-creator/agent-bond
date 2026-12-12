import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../types.js';
import { AGENT_OUTPUT_SCHEMA, buildAgentPrompt, parseAgentJsonText, toStrictSchema, type AgentBrain, type AgentResult, type AgentRunContext } from './brain.js';
import { agentEnv, runCli } from './claudeRunner.js';

/**
 * OpenAI Codex CLI (`codex exec`) on the Owner's ChatGPT plan. Reads AGENTS.md and
 * `.agents/skills` from the workspace natively. Runs in Codex's read-only sandbox, so it can
 * read files and answer but never change anything — there is nothing for the Owner to approve.
 */
export class CodexRunner implements AgentBrain {
  constructor(
    private readonly config: AppConfig,
    private readonly getModel: () => string | null = () => null,
    private readonly getBin: () => string = () => 'codex'
  ) {}

  public buildArgs(schemaFile: string, outFile: string, trust: AgentRunContext['trust'] = 'group'): string[] {
    const args = [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      // Private runs may work in the agent's own folder; group runs stay read-only.
      trust === 'owner' ? 'workspace-write' : 'read-only',
      '-C',
      this.config.agentWorkspaceDir,
      '--output-schema',
      schemaFile,
      '-o',
      outFile,
    ];
    const model = this.getModel();
    if (model) args.push('-m', model);
    args.push('-'); // prompt on stdin
    return args;
  }

  public async run(context: AgentRunContext): Promise<AgentResult> {
    if (context.resume) {
      throw new Error('Codex sessions run read-only and never need to be resumed for a permission.');
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-codex-'));
    const schemaFile = path.join(dir, 'schema.json');
    const outFile = path.join(dir, 'answer.json');
    fs.writeFileSync(schemaFile, JSON.stringify(toStrictSchema(AGENT_OUTPUT_SCHEMA)));
    try {
      const { stdout, stderr, code } = await runCli(this.getBin(), this.buildArgs(schemaFile, outFile, context.trust), buildAgentPrompt(context), {
        cwd: this.config.agentWorkspaceDir,
        timeoutMs: this.config.claudeTimeoutMs,
        label: 'Codex CLI',
        env: agentEnv(this.config),
      });
      const finalText = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      if (!finalText.trim()) {
        throw new Error(`Codex CLI exited with code ${code}: ${(stderr || lastErrorEvent(stdout)).trim().slice(0, 400)}`);
      }
      return { ...parseAgentJsonText(finalText), meta: { provider: 'codex', sessionId: threadIdFrom(stdout), permissionRequests: [] } };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** `codex exec --json` prints one JSON event per line; `thread.started` carries the session id. */
export function threadIdFrom(jsonl: string): string | null {
  for (const line of jsonl.split('\n')) {
    try {
      const ev = JSON.parse(line) as { type?: string; thread_id?: string };
      if (ev.type === 'thread.started' && ev.thread_id) return ev.thread_id;
    } catch {
      // not a JSON line
    }
  }
  return null;
}

function lastErrorEvent(jsonl: string): string {
  let msg = '';
  for (const line of jsonl.split('\n')) {
    try {
      const ev = JSON.parse(line) as { type?: string; message?: string; error?: { message?: string } };
      if (ev.type === 'error' || ev.type === 'turn.failed') msg = ev.message ?? ev.error?.message ?? msg;
    } catch {
      // ignore
    }
  }
  return msg;
}
