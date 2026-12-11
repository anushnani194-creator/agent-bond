import type {
  AgentOutput,
  AppConfig,
  DocumentRecord,
  PermissionRuleRecord,
  PermissionTier,
} from '../types.js';

export type ThreeTierDecision = 'auto' | 'ask_me' | 'restricted' | 'silent_ignore';

export interface ThreeTierEvaluation {
  decision: ThreeTierDecision;
  reasons: string[];
  matchedRestrictedRule: string | null;
}

export interface ThreeTierContext {
  config: AppConfig;
  rules: PermissionRuleRecord[];
  rawText: string;
  duplicateDoc: DocumentRecord | null;
  ownerRepliedSince: boolean;
  fullAutoMode?: boolean;
}

/**
 * Resolves effective rules for a group: per-group rules override global rules
 * sharing the same (ruleType, pattern).
 */
export function resolveEffectiveRules(rules: PermissionRuleRecord[]): PermissionRuleRecord[] {
  const map = new Map<string, PermissionRuleRecord>();
  // Apply global rules first, then group-specific overrides on top
  const sorted = [...rules].sort((a, b) => {
    if (a.scopeGroupJid === null && b.scopeGroupJid !== null) return -1;
    if (a.scopeGroupJid !== null && b.scopeGroupJid === null) return 1;
    return a.id - b.id;
  });
  for (const r of sorted) {
    if (!r.enabled) continue;
    map.set(`${r.ruleType}:${r.pattern.toLowerCase()}`, r);
  }
  return [...map.values()];
}

/**
 * Fast pre-Claude check for Tier-3 RESTRICTED topics so forbidden subjects
 * (e.g. "salary", "bank password") stay 100% silent without burning Claude Pro quota.
 */
export function matchRestrictedTopicPreClaude(
  rawText: string,
  rules: PermissionRuleRecord[]
): PermissionRuleRecord | null {
  const lower = rawText.toLowerCase();
  if (!lower.trim()) return null;

  const effective = resolveEffectiveRules(rules);
  for (const r of effective) {
    if (r.tier === 'restricted' && r.ruleType === 'topic' && r.pattern) {
      if (lower.includes(r.pattern.toLowerCase())) {
        return r;
      }
    }
  }
  return null;
}

function matchTierForToolOrSkill(
  type: 'tool' | 'skill',
  value: string,
  effectiveRules: PermissionRuleRecord[]
): PermissionRuleRecord | null {
  const lower = value.toLowerCase();
  const matches = effectiveRules.filter(
    (r) =>
      r.ruleType === type &&
      (lower === r.pattern.toLowerCase() || lower.startsWith(r.pattern.toLowerCase()))
  );
  if (matches.length === 0) return null;
  // Most restrictive wins if multiple match: restricted > ask_me > auto
  const rank: Record<PermissionTier, number> = { restricted: 3, ask_me: 2, auto: 1 };
  matches.sort((a, b) => rank[b.tier] - rank[a.tier]);
  return matches[0];
}

/**
 * Full 3-Tier Task Permission Matrix Evaluation:
 * 1) RESTRICTED always wins (hard-blocked, 100% silent in group, private Owner alert)
 * 2) ASK_ME pauses in Approval Inbox (unless overridden by Full Auto Mode on non-restricted tasks)
 * 3) AUTO handles and replies cleanly without asking
 */
export function evaluateThreeTierPolicy(
  output: AgentOutput,
  ctx: ThreeTierContext
): ThreeTierEvaluation {
  const effective = resolveEffectiveRules(ctx.rules);
  const combinedText = `${ctx.rawText}\n${output.group_reply ?? ''}\n${output.internal_notes}`.toLowerCase();

  // 1. Check RESTRICTED across topics, skills, and planned tool actions (NEVER bypassed, even in Full Auto Mode!)
  for (const r of effective) {
    if (r.tier === 'restricted' && r.ruleType === 'topic' && combinedText.includes(r.pattern)) {
      return {
        decision: 'restricted',
        reasons: [`Matched RESTRICTED topic rule "${r.pattern}"`],
        matchedRestrictedRule: `topic:${r.pattern}`,
      };
    }
  }

  if (output.skill_used) {
    const skillRule = matchTierForToolOrSkill('skill', output.skill_used, effective);
    if (skillRule?.tier === 'restricted') {
      return {
        decision: 'restricted',
        reasons: [`Skill "${output.skill_used}" is RESTRICTED`],
        matchedRestrictedRule: `skill:${skillRule.pattern}`,
      };
    }
  }

  for (const action of output.planned_actions) {
    const toolRule = matchTierForToolOrSkill('tool', action.tool, effective);
    if (toolRule?.tier === 'restricted') {
      return {
        decision: 'restricted',
        reasons: [`Tool action "${action.tool}" is RESTRICTED (${toolRule.description || toolRule.pattern})`],
        matchedRestrictedRule: `tool:${toolRule.pattern}`,
      };
    }
  }

  // 2. Check silent ignore
  const doc = output.extracted_document;
  const hasActions = output.planned_actions.length > 0;
  if (!output.should_reply && !doc && !hasActions) {
    return {
      decision: 'silent_ignore',
      reasons: ['No reply, document, or action required'],
      matchedRestrictedRule: null,
    };
  }
  if (doc && !doc.is_financial_document && !output.should_reply && !hasActions && output.confidence >= 0.8) {
    return {
      decision: 'silent_ignore',
      reasons: ['Non-financial attachment ignored cleanly'],
      matchedRestrictedRule: null,
    };
  }

  // 3. Collect ASK_ME reasons
  const askReasons: string[] = [];

  if (ctx.ownerRepliedSince) {
    askReasons.push('Owner already replied manually in the group — holding to avoid double-reply');
  }

  // Explicit ASK_ME rules from the 3-tier matrix
  for (const r of effective) {
    if (r.tier === 'ask_me' && r.ruleType === 'topic' && combinedText.includes(r.pattern)) {
      askReasons.push(`Matched ASK ME topic rule "${r.pattern}"`);
    }
  }
  if (output.skill_used) {
    const skillRule = matchTierForToolOrSkill('skill', output.skill_used, effective);
    if (skillRule?.tier === 'ask_me') {
      askReasons.push(`Skill "${output.skill_used}" requires Owner approval`);
    }
  }
  for (const action of output.planned_actions) {
    const toolRule = matchTierForToolOrSkill('tool', action.tool, effective);
    const prefixMatch = ctx.config.sensitiveActionPrefixes.some((p) =>
      action.tool.toLowerCase().startsWith(p)
    );
    if (toolRule?.tier === 'ask_me' || action.sensitive || prefixMatch) {
      askReasons.push(`Tool action "${action.tool}" requires Owner approval`);
    }
  }

  if (output.requires_approval) {
    askReasons.push(output.approval_reason || 'Agent flagged request for Owner approval');
  }
  if (output.confidence < ctx.config.minAutoApproveConfidence) {
    askReasons.push(
      `Low confidence (${Math.round(output.confidence * 100)}% < ${Math.round(ctx.config.minAutoApproveConfidence * 100)}%)`
    );
  }
  if (output.warnings.length > 0) {
    askReasons.push(`Warnings: ${output.warnings.join('; ')}`);
  }

  if (doc && doc.is_financial_document) {
    if (!doc.vendor_name?.trim()) askReasons.push('Missing vendor name');
    if (doc.total_amount === null || doc.total_amount <= 0) {
      askReasons.push('Missing or invalid total amount');
    } else if (doc.total_amount > ctx.config.autoApproveMaxAmount) {
      askReasons.push(
        `Amount ${doc.currency} ${doc.total_amount.toLocaleString()} exceeds auto-approve limit (${doc.currency} ${ctx.config.autoApproveMaxAmount.toLocaleString()})`
      );
    }
    if (
      doc.subtotal !== null &&
      doc.tax_amount !== null &&
      doc.total_amount !== null &&
      Math.abs(doc.subtotal + doc.tax_amount - doc.total_amount) > 1.0
    ) {
      askReasons.push('Subtotal + tax does not match total amount');
    }
    if (ctx.duplicateDoc) {
      askReasons.push(`Possible duplicate of document #${ctx.duplicateDoc.id}`);
    }
  }

  if (askReasons.length > 0 && !ctx.fullAutoMode) {
    return { decision: 'ask_me', reasons: askReasons, matchedRestrictedRule: null };
  }

  return {
    decision: 'auto',
    reasons: ctx.fullAutoMode && askReasons.length > 0
      ? ['Approved via Full Auto Mode (non-restricted)']
      : ['Routine task within AUTO tier'],
    matchedRestrictedRule: null,
  };
}
