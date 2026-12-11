import fs from 'node:fs';
import path from 'node:path';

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

export function allowTools(workspaceDir: string, tools: string[]): void {
  const settings = readSettings(workspaceDir);
  const allow = new Set(settings.permissions?.allow ?? []);
  for (const t of tools) allow.add(t);
  writeSettings(workspaceDir, { ...settings, permissions: { ...settings.permissions, allow: [...allow] } });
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
  const mcp = /^mcp__(?:claude_ai_)?([^_]+(?:_[A-Z][^_]*)*)__(.+)$/.exec(tool);
  if (mcp) return `${mcp[1].replace(/_/g, ' ')} · ${mcp[2].replace(/_/g, ' ')}`;
  return tool;
}
