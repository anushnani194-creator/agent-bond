import type { SyncedContactRecord } from '../types.js';

/**
 * Real WhatsApp tags: `@Meena` in a message becomes `@<number>` plus a mention of that person, so
 * their phone shows a proper tag (and their name). Only people in that group are tagged, and only
 * when the name points to exactly one of them; anything else is left as plain text.
 */
export interface ResolvedMentions {
  text: string;
  mentions: string[];
}

const clean = (name: string) =>
  name
    .replace(/^~\s*/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

interface Person {
  jid: string;
  names: string[];
}

/** One entry per person: the same name seen by phone and by private id counts once (phone preferred). */
function people(members: SyncedContactRecord[], ownJids: string[]): Person[] {
  const byName = new Map<string, Person>();
  for (const m of members) {
    if (ownJids.includes(m.jid)) continue;
    const names = [...new Set([m.displayName, m.pushName].map(clean).filter((n) => n && !/^\+?\d[\d\s]*$/.test(n)))];
    if (names.length === 0) continue;
    const key = names[0];
    const existing = byName.get(key);
    if (!existing) byName.set(key, { jid: m.jid, names });
    else {
      if (existing.jid.endsWith('@lid') && !m.jid.endsWith('@lid')) existing.jid = m.jid;
      existing.names = [...new Set([...existing.names, ...names])];
    }
  }
  return [...byName.values()];
}

export function resolveMentions(text: string, members: SyncedContactRecord[], ownJids: string[] = []): ResolvedMentions {
  const list = people(members, ownJids);
  if (list.length === 0 || !text.includes('@')) return { text, mentions: [] };
  const mentions: string[] = [];
  // `@` + up to 3 words (longest that matches wins): "@Meena Sharma", "@meena", "@919810565576".
  const out = text.replace(/(^|[\s(])@([\p{L}\p{N}](?:[\p{L}\p{N}._'-]*[\p{L}\p{N}])?(?:[ \t]+[\p{L}\p{N}](?:[\p{L}\p{N}._'-]*[\p{L}\p{N}])?){0,2})/gu, (whole, lead: string, words: string) => {
    const parts = words.split(/[ \t]+/);
    for (let n = parts.length; n >= 1; n--) {
      const tried = parts.slice(0, n).join(' ');
      const q = clean(tried);
      if (!q) continue;
      const digits = tried.replace(/\D/g, '');
      let unique: Person[];
      if (/^\d{6,}$/.test(tried)) unique = list.filter((p) => p.jid.startsWith(`${digits}@`));
      else {
        unique = list.filter((p) => p.names.includes(q));
        // "@Meena" for "Meena Sharma": a first name works when nobody else shares it.
        if (unique.length === 0 && n === 1) unique = list.filter((p) => p.names.some((name) => name.split(' ')[0] === q));
      }
      if (unique.length !== 1) continue;
      const person = unique[0];
      if (!mentions.includes(person.jid)) mentions.push(person.jid);
      const rest = parts.slice(n).join(' ');
      return `${lead}@${person.jid.split('@')[0]}${rest ? ` ${rest}` : ''}`;
    }
    return whole;
  });
  return { text: out, mentions };
}
