import fs from 'node:fs';
import path from 'node:path';
import { ALWAYS_ASK, classifyTool, connectorOf, readPolicy } from './toolPolicy.js';

/**
 * The agent's tool permissions, stored in Claude Code's own settings format
 * (`agent-workspace/.claude/settings.json` → `permissions.allow`). Anything not listed here is
 * refused by the CLI and becomes a "Needs me" permission request. "Always allow" adds to this list.
 */
export const DEFAULT_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'Skill', 'WebSearch', 'WebFetch'];

export function agentSettingsPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.claude', 'settings.json');
}

interface SettingsFile {
  permissions?: { allow?: string[]; deny?: string[] };
  [key: string]: unknown;
}

function readSettings(workspaceDir: string): SettingsFile {
  if (!fs.existsSync(agentSettingsPath(workspaceDir))) return { permissions: { allow: [...DEFAULT_ALLOWED_TOOLS] } };
  try {
    return JSON.parse(fs.readFileSync(agentSettingsPath(workspaceDir), 'utf8')) as SettingsFile;
  } catch {
    return {};
  }
}

function writeSettings(workspaceDir: string, settings: SettingsFile): void {
  const file = agentSettingsPath(workspaceDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}

/** Creates the settings file with safe defaults if missing; returns its path. */
export function ensureAgentSettings(workspaceDir: string): string {
  const file = agentSettingsPath(workspaceDir);
  if (!fs.existsSync(file)) writeSettings(workspaceDir, { permissions: { allow: [...DEFAULT_ALLOWED_TOOLS] } });
  return file;
}

export function listAllowedTools(workspaceDir: string): string[] {
  return readSettings(workspaceDir).permissions?.allow ?? [];
}

/** Folders the agent may write to in private runs (its memory, its workbench, its skills). */
export const OWNER_WRITE_RULES = ['Edit(./memory/**)', 'Edit(./work/**)', 'Edit(./.agents/skills/**)'];

/**
 * Settings for the Owner's private runs: everything in settings.json, plus writing to memory/,
 * work/ and skills, plus Claude Code's sandbox — Bash runs freely but can only write inside the
 * agent's folder and has no internet. Regenerated before every private run.
 */
export function ensureOwnerSettings(workspaceDir: string): string {
  const base = readSettings(workspaceDir);
  const policy = readPolicy(workspaceDir);
  // With the sandbox on, any command may run: the sandbox (not the command text) keeps it inside
  // the agent's folder and off the internet.
  const allow = [...new Set([...(base.permissions?.allow ?? DEFAULT_ALLOWED_TOOLS), ...OWNER_WRITE_RULES, ...(policy.workbench ? ['Bash'] : [])])];
  const settings: SettingsFile = {
    permissions: { allow, deny: base.permissions?.deny ?? [] },
    sandbox: policy.workbench
      ? { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false }
      : { enabled: false },
  };
  const file = path.join(workspaceDir, '.claude', 'owner-settings.json');
  const text = JSON.stringify(settings, null, 2) + '\n';
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
  return file;
}

/** Adds tools to the "always allowed" list. Money, sending, sharing and deleting are never added. */
export function allowTools(workspaceDir: string, tools: string[]): string[] {
  const settings = readSettings(workspaceDir);
  const allow = new Set(settings.permissions?.allow ?? []);
  const added = tools.filter((t) => !ALWAYS_ASK.has(classifyTool(t)));
  for (const t of added) allow.add(t);
  writeSettings(workspaceDir, { ...settings, permissions: { ...settings.permissions, allow: [...allow] } });
  return added;
}

/**
 * Writes the policy into Claude Code's own settings: switched-off connectors become
 * `deny: ["mcp__<server>"]` (the CLI hides them from the agent entirely), and any risky tool
 * that slipped into the allow list is taken out again.
 */
export function syncPermissionsFromPolicy(workspaceDir: string): void {
  const settings = readSettings(workspaceDir);
  const policy = readPolicy(workspaceDir);
  const blocked = Object.entries(policy.connectors)
    .filter(([, c]) => !c.enabled)
    .map(([prefix]) => prefix)
    .sort();
  // Keep the Owner's own deny rules; whole-connector rules are owned by the policy.
  const otherDeny = (settings.permissions?.deny ?? []).filter((d) => !(d.startsWith('mcp__') && connectorOf(d) === null));
  const allow = (settings.permissions?.allow ?? DEFAULT_ALLOWED_TOOLS).filter((t) => !ALWAYS_ASK.has(classifyTool(t)));
  writeSettings(workspaceDir, {
    ...settings,
    permissions: { ...settings.permissions, allow, deny: [...new Set([...otherDeny, ...blocked])] },
  });
}

export function disallowTool(workspaceDir: string, tool: string): void {
  const settings = readSettings(workspaceDir);
  const allow = (settings.permissions?.allow ?? []).filter((t) => t !== tool);
  writeSettings(workspaceDir, { ...settings, permissions: { ...settings.permissions, allow } });
}

/** Human label for a tool id: `mcp__claude_ai_Gmail__send_message` → `Gmail · send message`. */
const BUILTIN_LABELS: Record<string, string> = {
  Read: 'Read files',
  Glob: 'Find files',
  Grep: 'Search in files',
  Skill: 'Use skills',
  WebSearch: 'Search the web',
  WebFetch: 'Open web pages',
  Write: 'Create files',
  Edit: 'Edit files',
  MultiEdit: 'Edit files',
  NotebookEdit: 'Edit notebooks',
  Bash: 'Run commands',
  Task: 'Start helper agents',
  Agent: 'Start helper agents',
};

export function describeTool(tool: string): string {
  if (BUILTIN_LABELS[tool]) return BUILTIN_LABELS[tool];
  const bash = /^Bash\((.+)\)$/.exec(tool);
  if (bash) return `Run "${bash[1]}"`;
  // mcp__claude_ai_Google_Drive_73dad09c__create_file → "Google Drive · create file"
  const mcp = /^mcp__(?:claude_ai_)?(.+?)__(.+)$/.exec(tool);
  if (mcp) {
    const app = mcp[1].replace(/_[0-9a-f]{8}$/, '').replace(/_/g, ' ');
    return `${app} · ${mcp[2].replace(/[_-]/g, ' ')}`;
  }
  return tool;
}
