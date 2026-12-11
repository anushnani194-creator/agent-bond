import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';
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
  SELF_CHAT_APPROVALS_ENABLED: boolString(false),
  APPROVER_JID: z.string().optional().default(''),
  WEB_HOST: z.string().optional().default('0.0.0.0'),
  WEB_PORT: numString(3100, 1),
  WEB_AUTH_TOKEN: z.string().optional().default(''),
  ACK_DELAY_MS: numString(8000, 500),
  ACK_MESSAGE: z
    .string()
    .optional()
    .default('Got it, checking on this now — will update shortly.'),
  SEND_TYPING_INDICATOR: boolString(true),
  AUTO_APPROVE_MAX_AMOUNT: numString(5000, 0),
  MIN_AUTO_APPROVE_CONFIDENCE: numString(0.85, 0),
  DEFAULT_CURRENCY: z.string().optional().default('INR'),
  SENSITIVE_ACTION_PREFIXES: z
    .string()
    .optional()
    .default('stripe.,email.send,payment.,refund.,delete.'),
  MAX_ATTACHMENT_MB: numString(15, 1),
  WHISPER_BIN: z.string().optional().default(''),
  WHISPER_MODEL: z.string().optional().default('base'),
  FFMPEG_BIN: z.string().optional().default(''),
  CLAUDE_BIN: z.string().optional().default(''),
  CLAUDE_MODEL: z.string().optional().default('sonnet'),
  CLAUDE_TIMEOUT_MS: numString(120000, 5000),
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

  const sensitiveActionPrefixes = parsed.SENSITIVE_ACTION_PREFIXES.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    targetGroupJid: parsed.TARGET_GROUP_JID.trim(),
    selfChatApprovalsEnabled: parsed.SELF_CHAT_APPROVALS_ENABLED,
    approverJid: parsed.APPROVER_JID.trim(),
    webHost: parsed.WEB_HOST.trim() || '0.0.0.0',
    webPort: parsed.WEB_PORT,
    webAuthToken,
    ackDelayMs: parsed.ACK_DELAY_MS,
    ackMessage: parsed.ACK_MESSAGE.trim() || 'Got it, checking on this now — will update shortly.',
    sendTypingIndicator: parsed.SEND_TYPING_INDICATOR,
    autoApproveMaxAmount: parsed.AUTO_APPROVE_MAX_AMOUNT,
    minAutoApproveConfidence: Math.min(1, Math.max(0, parsed.MIN_AUTO_APPROVE_CONFIDENCE)),
    defaultCurrency: parsed.DEFAULT_CURRENCY.trim() || 'INR',
    sensitiveActionPrefixes,
    maxAttachmentMb: parsed.MAX_ATTACHMENT_MB,
    whisperBin: parsed.WHISPER_BIN.trim(),
    whisperModel: parsed.WHISPER_MODEL.trim() || 'base',
    ffmpegBin: parsed.FFMPEG_BIN.trim(),
    claudeBin: parsed.CLAUDE_BIN.trim(),
    claudeModel: parsed.CLAUDE_MODEL.trim() || 'sonnet',
    claudeTimeoutMs: parsed.CLAUDE_TIMEOUT_MS,
    dataDir: path.resolve(parsed.DATA_DIR),
    agentWorkspaceDir: path.resolve(parsed.AGENT_WORKSPACE_DIR),
  };
}

/**
 * Ensures runtime data folders exist and bootstraps live memory/*.md files
 * from committed *.example.md templates on first run.
 */
export function ensureWorkspaceInitialized(config: AppConfig): void {
  const dirs = [
    config.dataDir,
    path.join(config.dataDir, 'auth'),
    path.join(config.dataDir, 'attachments'),
    path.join(config.dataDir, 'exports'),
    config.agentWorkspaceDir,
    path.join(config.agentWorkspaceDir, 'memory'),
    path.join(config.agentWorkspaceDir, '.claude', 'skills'),
    path.join(config.agentWorkspaceDir, '.history'),
  ];

  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const memoryDir = path.join(config.agentWorkspaceDir, 'memory');
  const entries = fs.readdirSync(memoryDir);
  for (const file of entries) {
    if (file.endsWith('.example.md')) {
      const liveName = file.replace(/\.example\.md$/, '.md');
      const livePath = path.join(memoryDir, liveName);
      if (!fs.existsSync(livePath)) {
        fs.copyFileSync(path.join(memoryDir, file), livePath);
      }
    }
  }
}
