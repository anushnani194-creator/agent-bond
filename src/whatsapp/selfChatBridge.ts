import type { ApprovalRecord } from '../types.js';

export const SELF_CHAT_BOT_PREFIX = '[Bond]';

export type SelfChatCommand =
  | { type: 'approve_send'; approvalId: number; customReply?: string }
  | { type: 'approve_silent'; approvalId: number }
  | { type: 'reject'; approvalId: number; reason?: string }
  | { type: 'pending' }
  | { type: 'help' };

/**
 * Parses explicit short commands sent by the Owner in WhatsApp Self-Chat.
 * Returns null for ordinary personal self-chat notes so the bot stays completely silent.
 */
export function parseSelfChatCommand(rawText: string): SelfChatCommand | null {
  const text = rawText.trim();
  if (!text || text.startsWith(SELF_CHAT_BOT_PREFIX)) return null;

  const lower = text.toLowerCase();
  if (lower === 'pending' || lower === 'bond pending') {
    return { type: 'pending' };
  }
  if (lower === 'bond help') {
    return { type: 'help' };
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

function safeParseArray(json: string): string[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
