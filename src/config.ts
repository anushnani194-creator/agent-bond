import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';
import { ensureAgentSettings } from './agent/agentSettings.js';
import type { AppConfig } from './types.js';

const boolString = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return fallback;
      return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
    });

const numString = (fallback: number, min = 0) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) && n >= min ? n : fallback;
    });

const EnvSchema = z.object({
  TARGET_GROUP_JID: z.string().optional().default(''),
  WEB_HOST: z.string().optional().default('0.0.0.0'),
  WEB_PORT: numString(3100, 1),
  WEB_AUTH_TOKEN: z.string().optional().default(''),
  ACK_DELAY_MS: numString(30000, 500),
  ACK_MESSAGE: z
    .string()
    .optional()
    .default('Got it, checking on this now — will update shortly.'),
  SEND_TYPING_INDICATOR: boolString(true),
  DEFAULT_CURRENCY: z.string().optional().default('INR'),
  MAX_ATTACHMENT_MB: numString(15, 1),
  WHISPER_BIN: z.string().optional().default(''),
  WHISPER_MODEL: z.string().optional().default('base'),
  FFMPEG_BIN: z.string().optional().default(''),
  CLAUDE_BIN: z.string().optional().default(''),
  CLAUDE_MODEL: z.string().optional().default('sonnet'),
  CODEX_BIN: z.string().optional().default(''),
  CLAUDE_TIMEOUT_MS: numString(180000, 5000),
  DATA_DIR: z.string().optional().default('./data'),
  AGENT_WORKSPACE_DIR: z.string().optional().default('./agent-workspace'),
});

export function loadConfig(envOverride?: Record<string, string | undefined>): AppConfig {
  if (!envOverride) {
    dotenv.config();
  }
  const parsed = EnvSchema.parse(envOverride ?? process.env);

  const webAuthToken =
    parsed.WEB_AUTH_TOKEN.trim() ||
    `bond_${crypto.randomBytes(12).toString('hex')}`;


  return {
    targetGroupJid: parsed.TARGET_GROUP_JID.trim(),
    webHost: parsed.WEB_HOST.trim() || '0.0.0.0',
    webPort: parsed.WEB_PORT,
    webAuthToken,
    ackDelayMs: parsed.ACK_DELAY_MS,
    ackMessage: parsed.ACK_MESSAGE.trim() || 'Got it, checking on this now — will update shortly.',
    sendTypingIndicator: parsed.SEND_TYPING_INDICATOR,
    defaultCurrency: parsed.DEFAULT_CURRENCY.trim() || 'INR',
    maxAttachmentMb: parsed.MAX_ATTACHMENT_MB,
    whisperBin: parsed.WHISPER_BIN.trim(),
    whisperModel: parsed.WHISPER_MODEL.trim() || 'base',
    ffmpegBin: parsed.FFMPEG_BIN.trim(),
    claudeBin: parsed.CLAUDE_BIN.trim(),
    claudeModel: parsed.CLAUDE_MODEL.trim() || 'sonnet',
    codexBin: parsed.CODEX_BIN.trim(),
    claudeTimeoutMs: parsed.CLAUDE_TIMEOUT_MS,
    dataDir: path.resolve(parsed.DATA_DIR),
    agentWorkspaceDir: path.resolve(parsed.AGENT_WORKSPACE_DIR),
  };
}

/**
 * Prepares data folders and the agent workspace both CLIs run in:
 * - AGENTS.md is the one instructions file (Codex reads it; CLAUDE.md just imports it for Claude).
 * - .agents/skills holds skills for both CLIs (.claude/skills links to it).
 * - .claude/settings.json holds the agent's tool permissions.
 * - memory/*.md are business notes, created from the committed *.example.md templates.
 */
export function ensureWorkspaceInitialized(config: AppConfig): void {
  const ws = config.agentWorkspaceDir;
  for (const dir of [
    config.dataDir,
    path.join(config.dataDir, 'auth'),
    path.join(config.dataDir, 'attachments'),
    path.join(config.dataDir, 'exports'),
    ws,
    path.join(ws, 'memory'),
    path.join(ws, 'memory', 'journal'),
    path.join(ws, 'work'),
    path.join(ws, 'tools'),
    path.join(ws, '.claude'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // `tools/history` — the agent's look-back tool over everything Agent Bond has seen and done.
  const historyTool = path.join(ws, 'tools', 'history');
  const historyScript = `#!/bin/sh\nexec "${process.execPath}" "${path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'bond-history.mjs')}" "$@"\n`;
  if (!fs.existsSync(historyTool) || fs.readFileSync(historyTool, 'utf8') !== historyScript) {
    fs.writeFileSync(historyTool, historyScript, { mode: 0o755 });
  }

  // One instructions file for both CLIs.
  const agentsMd = path.join(ws, 'AGENTS.md');
  const claudeMd = path.join(ws, 'CLAUDE.md');
  const claudeStub = '@AGENTS.md\n';
  if (!fs.existsSync(agentsMd)) {
    const existing = fs.existsSync(claudeMd) ? fs.readFileSync(claudeMd, 'utf8') : '';
    fs.writeFileSync(agentsMd, existing.trim() && existing.trim() !== '@AGENTS.md' ? existing : '# Agent Bond\n\nYou help the Owner run their WhatsApp work groups.\n', 'utf8');
  }
  if (!fs.existsSync(claudeMd) || fs.readFileSync(claudeMd, 'utf8') !== claudeStub) {
    fs.writeFileSync(claudeMd, claudeStub, 'utf8');
  }

  // One skills folder for both CLIs.
  const sharedSkills = path.join(ws, '.agents', 'skills');
  const claudeSkills = path.join(ws, '.claude', 'skills');
  fs.mkdirSync(sharedSkills, { recursive: true });
  const claudeSkillsStat = fs.lstatSync(claudeSkills, { throwIfNoEntry: false });
  if (claudeSkillsStat?.isDirectory() && !claudeSkillsStat.isSymbolicLink()) {
    for (const entry of fs.readdirSync(claudeSkills)) {
      const target = path.join(sharedSkills, entry);
      if (!fs.existsSync(target)) fs.renameSync(path.join(claudeSkills, entry), target);
    }
    fs.rmSync(claudeSkills, { recursive: true, force: true });
  }
  if (!fs.lstatSync(claudeSkills, { throwIfNoEntry: false })) {
    fs.symlinkSync(path.join('..', '.agents', 'skills'), claudeSkills, 'dir');
  }

  ensureAgentSettings(ws);

  const memoryDir = path.join(ws, 'memory');
  for (const file of fs.readdirSync(memoryDir)) {
    if (file.endsWith('.example.md')) {
      const livePath = path.join(memoryDir, file.replace(/\.example\.md$/, '.md'));
      if (!fs.existsSync(livePath)) fs.copyFileSync(path.join(memoryDir, file), livePath);
    }
  }
}
