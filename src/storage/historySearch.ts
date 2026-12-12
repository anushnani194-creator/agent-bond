import type { HistorySearchHit, MessageRole } from '../types.js';
import type { BondDatabase } from './db.js';

/**
 * Extracts safe alphanumeric tokens for SQLite FTS5 MATCH queries
 * so user punctuation never causes FTS5 syntax errors.
 */
export function buildSafeFtsQuery(rawQuery: string): string {
  const stopWords = new Set([
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'was', 'were',
    'are', 'you', 'your', 'please', 'can', 'could', 'what', 'when', 'where',
    'check', 'about', 'sent', 'send', 'last', 'week', 'today', 'yesterday',
  ]);
  const tokens = rawQuery
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t))
    .slice(0, 8);

  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' OR ');
}

export function searchGroupHistory(
  db: BondDatabase,
  groupJid: string,
  rawQuery: string,
  limit = 10
): HistorySearchHit[] {
  const ftsQuery = buildSafeFtsQuery(rawQuery);
  if (!ftsQuery) return [];

  const hits: HistorySearchHit[] = [];

  try {
    const msgRows = db.raw
      .prepare(
        `SELECT m.id, m.sender_name, m.role, m.body, m.transcript, m.attachment_path, m.created_at
         FROM group_messages_fts f
         JOIN group_messages m ON m.id = f.rowid
         WHERE m.group_jid = ? AND group_messages_fts MATCH ?
         ORDER BY bm25(group_messages_fts) ASC, m.timestamp_ms DESC
         LIMIT ?`
      )
      .all(groupJid, ftsQuery, limit) as Array<Record<string, unknown>>;

    for (const r of msgRows) {
      const text = [String(r['body'] ?? ''), r['transcript'] ? `[Voice] ${String(r['transcript'])}` : '']
        .filter(Boolean)
        .join(' ');
      hits.push({
        source: 'message',
        id: Number(r['id']),
        timestamp: String(r['created_at']),
        sender: String(r['sender_name']),
        role: r['role'] as MessageRole,
        snippet: text.slice(0, 260),
        attachmentPath: r['attachment_path'] != null ? String(r['attachment_path']) : null,
      });
    }
  } catch {
    // Fall back gracefully if FTS5 query cannot match
  }

  // Also search logged documents by vendor, invoice number, category, or summary
  const likeTerms = rawQuery
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 4);

  if (likeTerms.length > 0) {
    const clauses = likeTerms
      .map(
        () =>
          `(LOWER(COALESCE(vendor_name,'')) LIKE ? OR LOWER(COALESCE(invoice_number,'')) LIKE ? OR LOWER(COALESCE(summary,'')) LIKE ?)`
      )
      .join(' OR ');
    const params: Array<string | number> = [groupJid];
    for (const term of likeTerms) {
      const pattern = `%${term}%`;
      params.push(pattern, pattern, pattern);
    }
    params.push(Math.max(5, Math.floor(limit / 2)));

    const docRows = db.raw
      .prepare(
        `SELECT id, vendor_name, invoice_number, total_amount, currency, status, summary, sender_name, attachment_path, created_at
         FROM documents
         WHERE group_jid = ? AND (${clauses})
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;

    for (const d of docRows) {
      hits.push({
        source: 'document',
        id: Number(d['id']),
        timestamp: String(d['created_at']),
        sender: String(d['sender_name']),
        snippet: `[Doc #${String(d['id'])} | ${String(d['status'])}] ${String(d['vendor_name'] ?? 'Unknown vendor')} #${String(d['invoice_number'] ?? 'N/A')} — ${String(d['currency'])} ${String(d['total_amount'] ?? '?')} (${String(d['summary'] ?? '')})`.slice(0, 260),
        attachmentPath: d['attachment_path'] != null ? String(d['attachment_path']) : null,
      });
    }
  }

  return hits.slice(0, limit);
}

/**
 * Owner-only cross-group search across all activated groups (used exclusively for private
 * the Owner's private web chat — NEVER passed into group-facing replies).
 */
export function searchAllActiveGroupsForOwner(
  db: BondDatabase,
  rawQuery: string,
  limit = 15
): HistorySearchHit[] {
  const activeGroups = db.listSyncedGroups(true);
  const allHits: HistorySearchHit[] = [];
  const perGroup = Math.max(4, Math.ceil(limit / Math.max(1, activeGroups.length)));
  for (const g of activeGroups) {
    const groupHits = searchGroupHistory(db, g.jid, rawQuery, perGroup).map((h) => ({
      ...h,
      groupJid: g.jid,
      snippet: `[${g.subject}] ${h.snippet}`,
    }));
    allHits.push(...groupHits);
  }
  return allHits.slice(0, limit);
}

const STOP = new Set(
  'the and for that this with what when where have from your you are was were did does about there their them they then than into just like make made need want please could would should will shall can how why who which also some more most much many any all our out its it\'s i\'m dont don\'t yes okay ok last night yesterday today earlier before again'.split(' ')
);

/**
 * Earlier messages in the Owner's private chat that share words with a new question — so details
 * given hours or days ago (a customer, an amount) are in front of the agent, not forgotten.
 */
export function searchOwnerChat(db: BondDatabase, rawQuery: string, opts: { skipLatest?: number; limit?: number } = {}): HistorySearchHit[] {
  const terms = [...new Set(rawQuery.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((t) => !STOP.has(t));
  if (terms.length === 0) return [];
  const all = db.listOwnerChat(2000);
  const older = all.slice(0, Math.max(0, all.length - (opts.skipLatest ?? 0)));
  const scored = older
    .map((c) => {
      const text = c.text.toLowerCase();
      const score = terms.reduce((n, t) => n + (text.includes(t) ? 1 : 0), 0);
      return { c, score };
    })
    .filter((x) => x.score > 0 && !/^I need your OK/.test(x.c.text))
    .sort((a, b) => b.score - a.score || b.c.createdMs - a.c.createdMs)
    .slice(0, opts.limit ?? 8)
    .sort((a, b) => a.c.createdMs - b.c.createdMs);
  return scored.map(({ c }) => ({
    source: 'private_chat',
    id: c.id,
    timestamp: new Date(c.createdMs).toISOString(),
    sender: c.role === 'owner' ? 'Owner' : 'You',
    snippet: c.text.length > 500 ? `${c.text.slice(0, 500)}…` : c.text,
  })) as unknown as HistorySearchHit[];
}
