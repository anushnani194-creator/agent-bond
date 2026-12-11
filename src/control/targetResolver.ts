import type { SyncedGroupRecord } from '../types.js';

export type ResolvedOwnerTarget =
  | {
      kind: 'group';
      group: SyncedGroupRecord;
      instruction: string;
      exactText: string | null;
      isRespondToRecent: boolean;
    }
  | { kind: 'ambiguous'; query: string; candidates: Array<{ label: string; handle: string; jid: string }> }
  | { kind: 'not_found'; query: string };

function extractExactPrefix(instruction: string): { instruction: string; exactText: string | null } {
  const m = /^(?:exact|say\s+exactly)\s*:\s*([\s\S]+)$/i.exec(instruction.trim());
  return m ? { instruction: m[1].trim(), exactText: m[1].trim() } : { instruction: instruction.trim(), exactText: null };
}

function isRespondToRecentInstruction(text: string): boolean {
  return /\b(respond\s+to\s+them|reply\s+to\s+them|answer\s+them|what\s+they\s+said|reply\s+to\s+.*last|handle\s+what\s+they|catch\s+up)\b/i.test(
    text
  );
}

function toGroupTarget(group: SyncedGroupRecord, rest: string): ResolvedOwnerTarget {
  const { instruction, exactText } = extractExactPrefix(rest);
  return { kind: 'group', group, instruction, exactText, isRespondToRecent: !exactText && isRespondToRecentInstruction(instruction) };
}

/**
 * Resolves an Owner command `@<group> <instruction>` against ACTIVE groups only.
 * Matches handles and multi-word names (`@Finance Ops reply to them`). Never guesses when ambiguous.
 */
export function resolveOwnerAtCommand(rawInput: string, activeGroups: SyncedGroupRecord[]): ResolvedOwnerTarget | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith('@')) return null;
  const afterAt = trimmed.slice(1).trim();
  if (!afterAt) return null;

  const lowerAfter = afterAt.toLowerCase();
  const keysOf = (g: SyncedGroupRecord) => [g.handle.toLowerCase(), g.subject.toLowerCase()].filter(Boolean);
  const candidate = (g: SyncedGroupRecord) => ({ label: g.subject, handle: g.handle, jid: g.jid });

  // 1. Longest exact handle/name at the start ("@Finance Ops ...").
  const prefix: Array<{ group: SyncedGroupRecord; len: number }> = [];
  for (const g of activeGroups) {
    const len = Math.max(
      0,
      ...keysOf(g)
        .filter((k) => lowerAfter.startsWith(k) && (lowerAfter.length === k.length || /[\s,:;-]/.test(lowerAfter[k.length])))
        .map((k) => k.length)
    );
    if (len > 0) prefix.push({ group: g, len });
  }
  if (prefix.length > 0) {
    const maxLen = Math.max(...prefix.map((p) => p.len));
    const top = prefix.filter((p) => p.len === maxLen);
    if (top.length > 1) return { kind: 'ambiguous', query: afterAt.slice(0, maxLen), candidates: top.map((t) => candidate(t.group)) };
    return toGroupTarget(top[0].group, afterAt.slice(maxLen).replace(/^[\s,:;-]+/, ''));
  }

  // 2. Partial first-token match — only when exactly one group fits.
  const spaceIdx = afterAt.search(/\s/);
  const firstToken = (spaceIdx === -1 ? afterAt : afterAt.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : afterAt.slice(spaceIdx + 1);
  const partial = activeGroups.filter((g) => keysOf(g).some((k) => k.includes(firstToken)));
  if (partial.length === 0) return { kind: 'not_found', query: firstToken };
  if (partial.length > 1) return { kind: 'ambiguous', query: firstToken, candidates: partial.map(candidate) };
  return toGroupTarget(partial[0], rest);
}
