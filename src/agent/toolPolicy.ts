import fs from 'node:fs';
import path from 'node:path';

/**
 * Agent Bond's permission policy, built on Claude Code's own permission system:
 *
 *  - **Blocked connectors** → `permissions.deny: ["mcp__<server>"]` in the agent's settings.json.
 *    The CLI removes them completely; the agent cannot see or ask for them.
 *  - **Reads in private runs** (your web chat, `@bond` on WhatsApp, schedules, @group drafts) →
 *    passed as `--allowedTools` only on those runs. Group messages never get them.
 *  - **Everything else** → refused by the CLI (`--permission-mode dontAsk`) and turned into a
 *    "Needs me" request. Risky kinds (money, sending, sharing, deleting) can be allowed once,
 *    never "always".
 */

export type ToolRisk = 'read' | 'draft' | 'change' | 'send' | 'share' | 'delete' | 'money';

/** Kinds that always come to the Owner, every time. */
export const ALWAYS_ASK: ReadonlySet<ToolRisk> = new Set(['send', 'share', 'delete', 'money']);

export const RISK_LABELS: Record<ToolRisk, string> = {
  read: 'Looks things up',
  draft: 'Prepares a draft',
  change: 'Changes something',
  send: 'Sends on your behalf',
  share: 'Gives someone access',
  delete: 'Deletes or overwrites',
  money: 'Moves money',
};

const BUILTIN_RISK: Record<string, ToolRisk> = {
  Read: 'read',
  Glob: 'read',
  Grep: 'read',
  Skill: 'read',
  WebSearch: 'read',
  WebFetch: 'read',
  TodoWrite: 'read',
};

/** `mcp__claude_ai_Gmail_1bbd615a__send_message` → `mcp__claude_ai_Gmail_1bbd615a`. */
export function connectorOf(tool: string): string | null {
  const m = /^(mcp__.+?)__[^_].*$/.exec(tool);
  return m ? m[1] : null;
}

function actionOf(tool: string): string {
  const conn = connectorOf(tool);
  return (conn ? tool.slice(conn.length + 2) : tool).toLowerCase().replace(/-/g, '_');
}

/** What a tool does, judged from its name. Unknown kinds count as "changes something". */
export function classifyTool(tool: string): ToolRisk {
  const base = tool.replace(/\(.*\)$/, '');
  if (BUILTIN_RISK[base]) return BUILTIN_RISK[base];
  if (!connectorOf(tool)) return base === 'Bash' ? 'change' : 'change';
  const a = actionOf(tool);
  const server = connectorOf(tool)!.toLowerCase();

  if (server.includes('stripe')) {
    if (/(^|_)(write|manage|atlas|formation)/.test(a)) return 'money';
    if (/feedback/.test(a)) return 'send';
    return 'read';
  }
  if (/(^|_)drafts?($|_)/.test(a)) return /^(get|list)/.test(a) ? 'read' : 'draft';
  if (/(refund|charge|payout|transfer|payment|checkout|subscription|invoice)/.test(a) && !/^(get|list|search|read)/.test(a)) return 'money';
  if (/(^|_)(share|request_access|publish|permission)/.test(a) && !/^get_/.test(a)) return 'share';
  if (/^(send|reply|forward|respond|invite)/.test(a) || /^(create|update)_event/.test(a)) return 'send';
  if (/^(trash|delete|remove|clear|batch_clear|mark_.*spam|archive|purge|cancel)/.test(a)) return 'delete';
  if (/^(get|list|search|read|query|find|resolve|suggest|download|help|guide|inspect|look|check|status|current|fetch|describe|export_formats)/.test(a)) {
    return 'read';
  }
  return 'change';
}

// ------------------------------------------------------------------ the policy file

export interface ConnectorPolicy {
  /** Which account it's signed in to (shown in the app). */
  account?: string;
  /** Off → denied in settings.json, invisible to the agent. */
  enabled: boolean;
}

export interface AgentPolicy {
  /** The business account the agent works for. */
  businessAccount: string | null;
  /** Looking things up, drafts and edits run without asking in private chats (never in groups). */
  privateReads: boolean;
  /** Private runs get a sandboxed workbench: run programs and write files inside the agent's folder. */
  workbench: boolean;
  /** Keyed by tool prefix, e.g. `mcp__claude_ai_Gmail_1bbd615a`. */
  connectors: Record<string, ConnectorPolicy>;
  /** Every tool name seen from the CLI, so private reads can be passed by name. */
  knownTools: string[];
}

export function policyPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.claude', 'bond-policy.json');
}

export function readPolicy(workspaceDir: string): AgentPolicy {
  const empty: AgentPolicy = { businessAccount: null, privateReads: true, workbench: true, connectors: {}, knownTools: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(policyPath(workspaceDir), 'utf8')) as Partial<AgentPolicy>;
    return {
      businessAccount: raw.businessAccount ?? null,
      privateReads: raw.privateReads !== false,
      workbench: raw.workbench !== false,
      connectors: raw.connectors ?? {},
      knownTools: Array.isArray(raw.knownTools) ? raw.knownTools : [],
    };
  } catch {
    return empty;
  }
}

export function hasPolicy(workspaceDir: string): boolean {
  return fs.existsSync(policyPath(workspaceDir));
}

export function writePolicy(workspaceDir: string, policy: AgentPolicy): void {
  const file = policyPath(workspaceDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(policy, null, 2) + '\n', 'utf8');
}

export function isConnectorEnabled(policy: AgentPolicy, prefix: string): boolean {
  return policy.connectors[prefix]?.enabled !== false;
}

/** A permission the agent may grant itself in a private run: anything but money, sending, sharing, deleting. */
export function isAutoAllowedInPrivate(policy: AgentPolicy, tool: string): boolean {
  const conn = connectorOf(tool);
  return policy.privateReads && conn !== null && isConnectorEnabled(policy, conn) && !ALWAYS_ASK.has(classifyTool(tool));
}

/** Tools that run without asking in the Owner's private runs. */
/**
 * "Yes, finish this task": every tool of the enabled business connectors — including sending and
 * money — for ONE resumed run, so a job like "finalize the invoice and email it" needs one tap.
 * Never saved.
 */
export function taskAllowedTools(policy: AgentPolicy): string[] {
  return policy.knownTools.filter((t) => {
    const prefix = connectorOf(t);
    return prefix !== null && isConnectorEnabled(policy, prefix);
  });
}

/** Connectors members may read from with `#bond` (business accounts only, when switched on). */
export const LOOKUP_CONNECTORS = ['Gmail', 'Google_Sheets', 'Stripe'];

/**
 * Tools for a member's `#bond` look-up: only the read-only tools of the enabled business Gmail,
 * Sheets and Stripe connectors. Everything else is refused by the CLI.
 */
export function lookupAllowedTools(policy: AgentPolicy): string[] {
  return policy.knownTools.filter((t) => {
    const conn = connectorOf(t);
    if (!conn || !isConnectorEnabled(policy, conn)) return false;
    const name = conn.replace(/^mcp__claude_ai_/, '').replace(/_[0-9a-f]{8}$/, '');
    return LOOKUP_CONNECTORS.includes(name) && classifyTool(t) === 'read';
  });
}

export function privateAllowedTools(policy: AgentPolicy): string[] {
  return policy.knownTools.filter((t) => isAutoAllowedInPrivate(policy, t));
}

export function rememberTools(workspaceDir: string, tools: string[]): void {
  const policy = readPolicy(workspaceDir);
  const known = new Set(policy.knownTools);
  const before = known.size;
  for (const t of tools) if (t.startsWith('mcp__')) known.add(t);
  if (known.size !== before) writePolicy(workspaceDir, { ...policy, knownTools: [...known].sort() });
}

/**
 * New connectors seen in the CLI. Once a policy exists (a business account was chosen), a new
 * connector starts switched off — it might be signed in to another account.
 */
export function adoptConnectors(workspaceDir: string, prefixes: string[]): string[] {
  if (!hasPolicy(workspaceDir)) return [];
  const policy = readPolicy(workspaceDir);
  const added = prefixes.filter((p) => !policy.connectors[p]);
  if (added.length === 0) return [];
  for (const p of added) policy.connectors[p] = { enabled: false };
  writePolicy(workspaceDir, policy);
  return added;
}

export interface ToolSummary {
  /** Run without asking in private chats. */
  autoInPrivate: number;
  /** Asked once, can be "always allowed". */
  ask: number;
  /** Asked every single time. */
  alwaysAsk: number;
  /** Examples of always-ask actions, for the UI. */
  alwaysAskExamples: string[];
}

export function summarizeConnectorTools(policy: AgentPolicy, prefix: string): ToolSummary {
  const tools = policy.knownTools.filter((t) => connectorOf(t) === prefix);
  const sum: ToolSummary = { autoInPrivate: 0, ask: 0, alwaysAsk: 0, alwaysAskExamples: [] };
  for (const t of tools) {
    const risk = classifyTool(t);
    if (ALWAYS_ASK.has(risk)) {
      sum.alwaysAsk++;
      if (sum.alwaysAskExamples.length < 4) sum.alwaysAskExamples.push(t.slice(prefix.length + 2).replace(/[_-]/g, ' '));
    } else if (policy.privateReads) sum.autoInPrivate++;
    else sum.ask++;
  }
  return sum;
}
