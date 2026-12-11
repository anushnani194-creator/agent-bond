import type { SyncedContactRecord, SyncedGroupRecord } from '../types.js';

export type ResolvedOwnerTarget =
  | {
      kind: 'group';
      group: SyncedGroupRecord;
      instruction: string;
      exactText: string | null;
      isRespondToRecent: boolean;
    }
  | {
      kind: 'contact';
      contact: SyncedContactRecord;
      handleUsed: string;
      instruction: string;
      exactText: string | null;
    }
  | {
      kind: 'ambiguous';
      query: string;
      candidates: Array<{ kind: 'group' | 'contact'; label: string; handle: string; jid: string }>;
    }
  | {
      kind: 'not_found';
      query: string;
    };

function extractExactPrefix(instruction: string): { instruction: string; exactText: string | null } {
  const m = /^(?:exact|say\s+exactly)\s*:\s*([\s\S]+)$/i.exec(instruction.trim());
  if (m) {
    return { instruction: m[1].trim(), exactText: m[1].trim() };
  }
  return { instruction: instruction.trim(), exactText: null };
}

function isRespondToRecentInstruction(text: string): boolean {
  return /\b(respond\s+to\s+them|reply\s+to\s+them|answer\s+them|what\s+they\s+said|reply\s+to\s+.*last|handle\s+what\s+they|catch\s+up)\b/i.test(
    text
  );
}

/**
 * Safely resolves an Owner command starting with `@<target> <instruction>` against:
 * 1) ACTIVATED groups only (never inactive/personal groups!)
 * 2) Synced contacts & group members (for 1-time outbound DM)
 *
 * Supports both single-token handles (`@finance tell them...`) and multi-word names
 * (`@Finance Ops respond to them on what they said`, `@Rahul Sharma send him...`).
 * NEVER guesses when ambiguous!
 */
export function resolveOwnerAtCommand(
  rawInput: string,
  activeGroups: SyncedGroupRecord[],
  contacts: SyncedContactRecord[]
): ResolvedOwnerTarget | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith('@')) return null;

  const afterAt = trimmed.slice(1).trim();
  if (!afterAt) return null;

  // Build candidate dictionary (exact handles + multi-word display/subject names)
  interface Entry {
    kind: 'group' | 'contact';
    label: string;
    handle: string;
    jid: string;
    matchKeys: string[];
    group?: SyncedGroupRecord;
    contact?: SyncedContactRecord;
  }

  const entries: Entry[] = [];
  for (const g of activeGroups) {
    entries.push({
      kind: 'group',
      label: `Group: ${g.subject}`,
      handle: g.handle,
      jid: g.jid,
      matchKeys: [g.handle.toLowerCase(), g.subject.toLowerCase()].filter(Boolean),
      group: g,
    });
  }
  for (const c of contacts) {
    const bestName = c.displayName || c.pushName || c.phone;
    entries.push({
      kind: 'contact',
      label: `Person (1-time DM): ${bestName}`,
      handle: c.handle,
      jid: c.jid,
      matchKeys: [
        c.handle.toLowerCase(),
        c.displayName.toLowerCase(),
        c.pushName.toLowerCase(),
        c.phone.toLowerCase(),
      ].filter(Boolean),
      contact: c,
    });
  }

  // 1. Try longest exact name/handle prefix match at the start of `afterAt` (handles multi-word "@Finance Ops ...")
  const lowerAfter = afterAt.toLowerCase();
  const exactPrefixMatches: Array<{ entry: Entry; matchedLen: number }> = [];

  for (const entry of entries) {
    let bestLen = 0;
    for (const key of entry.matchKeys) {
      if (
        lowerAfter.startsWith(key) &&
        (lowerAfter.length === key.length || /[\s,:;-]/.test(lowerAfter[key.length]))
      ) {
        if (key.length > bestLen) bestLen = key.length;
      }
    }
    if (bestLen > 0) {
      exactPrefixMatches.push({ entry, matchedLen: bestLen });
    }
  }

  if (exactPrefixMatches.length > 0) {
    const maxLen = Math.max(...exactPrefixMatches.map((m) => m.matchedLen));
    const top = exactPrefixMatches.filter((m) => m.matchedLen === maxLen);
    if (top.length > 1) {
      return {
        kind: 'ambiguous',
        query: afterAt.slice(0, maxLen),
        candidates: top.map((t) => ({
          kind: t.entry.kind,
          label: t.entry.label,
          handle: t.entry.handle,
          jid: t.entry.jid,
        })),
      };
    }

    const winner = top[0].entry;
    const rest = afterAt.slice(maxLen).replace(/^[\s,:;-]+/, '').trim();
    const { instruction, exactText } = extractExactPrefix(rest);
    if (winner.kind === 'group') {
      return {
        kind: 'group',
        group: winner.group!,
        instruction,
        exactText,
        isRespondToRecent: !exactText && isRespondToRecentInstruction(instruction),
      };
    }
    return {
      kind: 'contact',
      contact: winner.contact!,
      handleUsed: `@${winner.handle}`,
      instruction,
      exactText,
    };
  }

  // 2. Fallback: first token partial match (strictly checks for ambiguity — NEVER guesses!)
  const spaceIdx = afterAt.search(/\s/);
  const firstToken = (spaceIdx === -1 ? afterAt : afterAt.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : afterAt.slice(spaceIdx + 1).trim();

  const partialMatches = entries.filter((e) =>
    e.matchKeys.some((k) => k.startsWith(firstToken) || k.includes(firstToken))
  );

  if (partialMatches.length === 0) {
    return { kind: 'not_found', query: firstToken };
  }
  if (partialMatches.length > 1) {
    return {
      kind: 'ambiguous',
      query: firstToken,
      candidates: partialMatches.map((m) => ({
        kind: m.kind,
        label: m.label,
        handle: m.handle,
        jid: m.jid,
      })),
    };
  }

  const winner = partialMatches[0];
  const { instruction, exactText } = extractExactPrefix(rest);
  if (winner.kind === 'group') {
    return {
      kind: 'group',
      group: winner.group!,
      instruction,
      exactText,
      isRespondToRecent: !exactText && isRespondToRecentInstruction(instruction),
    };
  }
  return {
    kind: 'contact',
    contact: winner.contact!,
    handleUsed: `@${winner.handle}`,
    instruction,
    exactText,
  };
}
