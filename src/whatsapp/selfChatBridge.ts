import type { ApprovalRecord, OvernightItemRecord, ScheduledJobRecord, SyncedGroupRecord } from '../types.js';

export const SELF_CHAT_BOT_PREFIX = '[Bond]';

export type SelfChatCommand =
  | { type: 'approve_send'; approvalId: number; customReply?: string }
  | { type: 'approve_silent'; approvalId: number }
  | { type: 'reject'; approvalId: number; reason?: string }
  | { type: 'pending' }
  | { type: 'status' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'groups' }
  | { type: 'sync' }
  | { type: 'overnight' }
  | { type: 'run_overnight'; id: number }
  | { type: 'run_all_overnight' }
  | { type: 'skip_overnight'; id: number }
  | { type: 'jobs' }
  | { type: 'run_job'; id: number }
  | { type: 'ask'; question: string }
  | { type: 'teach'; rule: string }
  | { type: 'takeover' }
  | { type: 'web' }
  | { type: 'at_command'; rawText: string }
  | { type: 'help' };

/**
 * Parses explicit commands sent by the Owner in WhatsApp Self-Chat or Web Command Bar.
 * Returns null for ordinary personal self-chat notes so Agent Bond stays completely silent.
 */
export function parseSelfChatCommand(rawText: string): SelfChatCommand | null {
  const text = rawText.trim();
  if (!text || text.startsWith(SELF_CHAT_BOT_PREFIX)) return null;

  const lower = text.toLowerCase();

  // Direct @Group or @username Owner command
  if (text.startsWith('@') && text.length > 2) {
    return { type: 'at_command', rawText: text };
  }

  // Slash commands
  if (lower === '/status') return { type: 'status' };
  if (lower === '/pause') return { type: 'pause' };
  if (lower === '/resume') return { type: 'resume' };
  if (lower === '/groups') return { type: 'groups' };
  if (lower === '/sync') return { type: 'sync' };
  if (lower === '/pending' || lower === 'pending' || lower === 'bond pending') {
    return { type: 'pending' };
  }
  if (lower === '/overnight') return { type: 'overnight' };
  if (lower === '/jobs') return { type: 'jobs' };
  if (lower === '/takeover') return { type: 'takeover' };
  if (lower === '/web') return { type: 'web' };
  if (lower === '/help' || lower === 'bond help') return { type: 'help' };

  const askMatch = /^\/ask\s+([\s\S]+)$/i.exec(text);
  if (askMatch) {
    return { type: 'ask', question: askMatch[1].trim() };
  }

  const teachMatch = /^\/teach\s+([\s\S]+)$/i.exec(text);
  if (teachMatch) {
    return { type: 'teach', rule: teachMatch[1].trim() };
  }

  const runJobMatch = /^\/runjob\s+#?(\d+)$/i.exec(text);
  if (runJobMatch) {
    return { type: 'run_job', id: Number(runJobMatch[1]) };
  }

  if (/^run\s+all$/i.test(text)) {
    return { type: 'run_all_overnight' };
  }

  const runOvernightMatch = /^run\s+#?(\d+)$/i.exec(text);
  if (runOvernightMatch) {
    return { type: 'run_overnight', id: Number(runOvernightMatch[1]) };
  }

  const skipOvernightMatch = /^skip\s+#?(\d+)$/i.exec(text);
  if (skipOvernightMatch) {
    return { type: 'skip_overnight', id: Number(skipOvernightMatch[1]) };
  }

  const approveMatch = /^(?:ok|approve)\s+#?(\d+)(?:\s+([\s\S]+))?$/i.exec(text);
  if (approveMatch) {
    return {
      type: 'approve_send',
      approvalId: Number(approveMatch[1]),
      customReply: approveMatch[2]?.trim() || undefined,
    };
  }

  const silentMatch = /^silent\s+#?(\d+)$/i.exec(text);
  if (silentMatch) {
    return { type: 'approve_silent', approvalId: Number(silentMatch[1]) };
  }

  const rejectMatch = /^(?:no|reject)\s+#?(\d+)(?:\s+([\s\S]+))?$/i.exec(text);
  if (rejectMatch) {
    return {
      type: 'reject',
      approvalId: Number(rejectMatch[1]),
      reason: rejectMatch[2]?.trim() || undefined,
    };
  }

  return null;
}

export function formatSelfChatApprovalPing(approval: ApprovalRecord, webUrl?: string): string {
  const reasons = safeParseArray(approval.reasonsJson);
  const lines = [
    `${SELF_CHAT_BOT_PREFIX} Approval #${approval.id} (from ${approval.senderName})`,
    reasons.length > 0 ? `Why: ${reasons.join('; ')}` : 'Why: Needs your review',
    `Draft reply: "${approval.draftReply || '(no group reply)'}"`,
    `Reply: "ok ${approval.id}", "silent ${approval.id}", or "no ${approval.id}"`,
  ];
  if (webUrl) {
    lines.push(`Review & edit: ${webUrl}`);
  }
  return lines.join('\n');
}

export function formatPendingSummary(approvals: ApprovalRecord[]): string {
  if (approvals.length === 0) {
    return `${SELF_CHAT_BOT_PREFIX} No pending approvals right now.`;
  }
  const lines = [`${SELF_CHAT_BOT_PREFIX} ${approvals.length} pending approval(s):`];
  for (const a of approvals.slice(0, 10)) {
    const flag = a.ownerRepliedInGroup ? ' [You replied in group]' : '';
    lines.push(`• #${a.id} (${a.senderName})${flag}: ${a.draftReply.slice(0, 90)}`);
  }
  lines.push('Commands: "ok <id>", "silent <id>", "no <id>"');
  return lines.join('\n');
}

export function formatGroupsSummary(groups: SyncedGroupRecord[]): string {
  if (groups.length === 0) {
    return `${SELF_CHAT_BOT_PREFIX} No WhatsApp groups synced yet. Send /sync or open the Web App.`;
  }
  const lines = [`${SELF_CHAT_BOT_PREFIX} Synced Groups (${groups.length}):`];
  for (const g of groups.slice(0, 20)) {
    const state = !g.isActive ? 'Inactive' : g.isPaused ? 'Paused' : 'Active';
    lines.push(`• ${g.subject} (@${g.handle}) — ${state} [${g.triggerMode === 'mention_only' ? 'Mention-Only' : 'All Work'}]`);
  }
  return lines.join('\n');
}

export function formatOvernightSummary(items: OvernightItemRecord[]): string {
  if (items.length === 0) {
    return `${SELF_CHAT_BOT_PREFIX} "While You Slept" inbox is empty.`;
  }
  const lines = [`${SELF_CHAT_BOT_PREFIX} ${items.length} message(s) arrived while you slept:`];
  for (const item of items.slice(0, 10)) {
    lines.push(`• #${item.id} (${item.senderName}): ${item.preview.slice(0, 90)}`);
  }
  lines.push('Reply "run <id>", "run all", or "skip <id>".');
  return lines.join('\n');
}

export function formatJobsSummary(jobs: ScheduledJobRecord[]): string {
  if (jobs.length === 0) {
    return `${SELF_CHAT_BOT_PREFIX} No scheduled jobs configured.`;
  }
  const lines = [`${SELF_CHAT_BOT_PREFIX} Scheduled Jobs (${jobs.length}):`];
  for (const j of jobs.slice(0, 15)) {
    const state = j.enabled ? 'ON' : 'OFF';
    lines.push(`• #${j.id} [${state}] ${j.name} (${j.cadence}) → ${j.deliveryMode === 'direct_send' ? 'Direct' : 'Approval'}`);
  }
  lines.push('Run immediately with "/runjob <id>".');
  return lines.join('\n');
}

export function formatSelfChatHelp(): string {
  return [
    `${SELF_CHAT_BOT_PREFIX} Commands:`,
    '• @Group respond to them / tell them <msg> / exact: <msg>',
    '• @username <task> (1-time outbound DM)',
    '• /ask <question> (search all active groups)',
    '• /status | /pause | /resume | /groups | /sync',
    '• /pending | ok <id> [edit] | silent <id> | no <id>',
    '• /overnight | run <id> | run all | skip <id>',
    '• /jobs | /runjob <id> | /teach <rule>',
    '• /takeover (control from phone) | /web (back to auto)',
  ].join('\n');
}

function safeParseArray(json: string): string[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
