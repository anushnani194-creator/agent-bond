import type { AgentOutput, AppConfig, DocumentRecord } from '../types.js';

export type PolicyOutcome = 'auto_approve' | 'require_approval' | 'silent_ignore';

export interface PolicyEvaluation {
  decision: PolicyOutcome;
  reasons: string[];
}

export interface PolicyContext {
  config: AppConfig;
  duplicateDoc: DocumentRecord | null;
  ownerRepliedSince: boolean;
}

/**
 * Deterministic Hybrid Autonomy Policy Engine:
 * - Auto-handles clean, routine, low-risk tasks & invoices.
 * - Pauses for Owner approval on high amounts, low confidence, duplicates,
 *   arithmetic mismatches, sensitive MCP/CLI actions (Stripe/email/payments),
 *   warnings, or if the Owner already replied in the group.
 */
export function evaluateHybridPolicy(
  output: AgentOutput,
  ctx: PolicyContext
): PolicyEvaluation {
  const doc = output.extracted_document;
  const hasActions = output.planned_actions.length > 0;

  if (!output.should_reply && !doc && !hasActions) {
    return { decision: 'silent_ignore', reasons: ['No reply, document, or action needed'] };
  }

  if (doc && !doc.is_financial_document && !output.should_reply && !hasActions && output.confidence >= 0.8) {
    return { decision: 'silent_ignore', reasons: ['Non-financial attachment ignored cleanly'] };
  }

  const reasons: string[] = [];

  if (ctx.ownerRepliedSince) {
    reasons.push('Owner already replied manually in the group — holding to avoid double-reply');
  }

  if (output.requires_approval) {
    reasons.push(output.approval_reason || 'Agent flagged task for Owner approval');
  }

  if (output.confidence < ctx.config.minAutoApproveConfidence) {
    reasons.push(
      `Confidence ${(output.confidence * 100).toFixed(0)}% is below auto-approve threshold (${(ctx.config.minAutoApproveConfidence * 100).toFixed(0)}%)`
    );
  }

  if (output.warnings.length > 0) {
    reasons.push(`Warnings: ${output.warnings.join('; ')}`);
  }

  for (const action of output.planned_actions) {
    const toolLower = action.tool.toLowerCase();
    const matchesPrefix = ctx.config.sensitiveActionPrefixes.some((p) =>
      toolLower.startsWith(p)
    );
    if (action.sensitive || matchesPrefix) {
      reasons.push(`Sensitive tool action requires approval: ${action.tool}`);
    }
  }

  if (doc && doc.is_financial_document) {
    if (!doc.vendor_name || !doc.vendor_name.trim()) {
      reasons.push('Missing vendor name on financial document');
    }
    if (doc.total_amount === null || doc.total_amount <= 0) {
      reasons.push('Missing or invalid total amount on financial document');
    } else if (doc.total_amount > ctx.config.autoApproveMaxAmount) {
      reasons.push(
        `Amount ${doc.currency} ${doc.total_amount.toLocaleString()} exceeds auto-approve limit (${doc.currency} ${ctx.config.autoApproveMaxAmount.toLocaleString()})`
      );
    }

    if (
      doc.subtotal !== null &&
      doc.tax_amount !== null &&
      doc.total_amount !== null &&
      Math.abs(doc.subtotal + doc.tax_amount - doc.total_amount) > 1.0
    ) {
      reasons.push(
        `Math mismatch: subtotal (${doc.subtotal}) + tax (${doc.tax_amount}) != total (${doc.total_amount})`
      );
    }

    if (ctx.duplicateDoc) {
      reasons.push(
        `Possible duplicate of logged document #${ctx.duplicateDoc.id} (${ctx.duplicateDoc.vendorName ?? 'unknown'} #${ctx.duplicateDoc.invoiceNumber ?? 'N/A'})`
      );
    }
  }

  if (reasons.length > 0) {
    return { decision: 'require_approval', reasons };
  }

  return { decision: 'auto_approve', reasons: ['Clean routine task within auto-approve policy'] };
}
