import type { MediaType } from '../types.js';

const CASUAL_PATTERNS = [
  /^(ok|okay|kk|k|yep|yup|yes|no|nope|sure|cool|nice|great|awesome|done|noted|got it|thanks|thank you|thx|ty|np|welcome|gm|gn|good morning|good night|good evening|hi|hello|hey|haha|lol|lmao|hmm|hmmm|fine|alright|roger|ack|👍+|👌+|🙏+|❤️+|😂+|✅+)[!.?\s]*$/i,
];

const WORK_KEYWORDS =
  /\b(invoice|bill|receipt|payment|pay|paid|unpaid|due|gst|gstin|tax|tds|vat|vendor|client|stripe|sheet|sheets|excel|drive|email|gmail|refund|amount|total|rs|inr|usd|rupees|pending|status|summary|report|expense|ledger|po|purchase order|credit note|reimbursement|utr|neft|upi|bank|transfer|account|quote|quotation|renewal|subscription|audit)\b/i;

export interface TriageDecision {
  invokeClaude: boolean;
  reason: string;
}

/**
 * Lightweight zero-token pre-filter protecting your Claude Pro 5-hour quota
 * from casual WhatsApp group chatter.
 */
export function triageGroupMessage(input: {
  mediaType: MediaType;
  body: string;
  transcript?: string | null;
}): TriageDecision {
  if (input.mediaType !== 'text') {
    return { invokeClaude: true, reason: `media:${input.mediaType}` };
  }

  const text = (input.transcript ?? input.body).trim();
  if (!text) {
    return { invokeClaude: false, reason: 'empty_text' };
  }

  for (const rx of CASUAL_PATTERNS) {
    if (rx.test(text)) {
      return { invokeClaude: false, reason: 'casual_chatter' };
    }
  }

  // Strip pure emoji / tiny reactions
  const strippedAlphaNum = text.replace(/[^a-zA-Z0-9]/g, '');
  if (strippedAlphaNum.length < 3) {
    return { invokeClaude: false, reason: 'too_short_or_emoji' };
  }

  if (text.includes('?') || WORK_KEYWORDS.test(text)) {
    return { invokeClaude: true, reason: 'work_or_question' };
  }

  if (text.length >= 25) {
    return { invokeClaude: true, reason: 'substantive_message' };
  }

  return { invokeClaude: false, reason: 'short_non_work_chatter' };
}

const OWNER_RULE_PATTERNS = [
  /\b(always|never|from now on|make sure|remember to|don'?t|do not|categorize|category|gst|tax rate|already paid|mark .* paid|ignore this|hold payment|use .* for)\b/i,
];

/**
 * Detects whether a manual [Owner] message in the watched WhatsApp group
 * contains an authoritative rule, correction, or decision worth capturing
 * for the Owner-grounded self-improvement loop.
 */
export function isOwnerLearningSignal(text: string): boolean {
  const clean = text.trim();
  if (clean.length < 15) return false;
  return OWNER_RULE_PATTERNS.some((rx) => rx.test(clean));
}
