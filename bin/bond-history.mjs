#!/usr/bin/env node
// bond-history — the agent's look-back tool. Read-only over Agent Bond's database.
//   history search <words> [--group <name>] [--days N]   messages, your private chat and the agent's own replies
//   history day [YYYY-MM-DD|today|yesterday]               everything that happened that day, in order
//   history group <name> [--last N]                       the latest messages in one group
//   history chat [--last N]                               the latest private chat with the Owner
//   history did [--days N]                                what the agent did: replies sent, drafts, invoices/documents
//   history groups                                        the groups and their @handles
import { DatabaseSync } from 'node:sqlite';

const DB = process.env.BOND_DB;
if (!DB) {
  console.error('BOND_DB is not set');
  process.exit(2);
}
let db;
try {
  db = new DatabaseSync(DB, { readOnly: true });
} catch (err) {
  console.error(`Cannot open the history: ${err.message}`);
  process.exit(2);
}

const [cmd = 'help', ...rest] = process.argv.slice(2);
const flags = {};
const words = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[++i];
  else words.push(rest[i]);
}
const clip = (s, n = 400) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const when = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const groupName = new Map(db.prepare('SELECT jid, subject, handle FROM synced_groups').all().map((g) => [g.jid, g.subject]));
const findGroups = (name) => {
  const q = String(name ?? '').toLowerCase().replace(/^@/, '');
  return db
    .prepare('SELECT jid, subject, handle FROM synced_groups')
    .all()
    .filter((g) => g.subject.toLowerCase().includes(q) || String(g.handle ?? '').toLowerCase() === q)
    .map((g) => g.jid);
};
const sinceMs = (days) => Date.now() - Number(days) * 86_400_000;
const who = (m) => (m.role === 'owner' ? 'Owner' : m.role === 'agent' ? 'You (agent)' : m.sender_name);
const msgLine = (m) =>
  `${when(m.timestamp_ms)} · ${groupName.get(m.group_jid) ?? 'group'} · ${who(m)}: ${clip(
    [m.body, m.transcript && `(voice: ${m.transcript})`, m.attachment_path && `(file: ${m.attachment_path})`].filter(Boolean).join(' ') || `[${m.media_type}]`
  )}`;
const chatLine = (c) => `${when(c.created_ms)} · private chat · ${c.role === 'owner' ? 'Owner' : 'You (agent)'}: ${clip(c.text)}`;

function search() {
  if (words.length === 0) return console.log('Usage: history search <words> [--group <name>] [--days N]');
  const terms = words.map((w) => w.toLowerCase());
  const since = flags.days ? sinceMs(flags.days) : 0;
  const groups = flags.group ? new Set(findGroups(flags.group)) : null;
  const like = (text) => terms.every((t) => String(text ?? '').toLowerCase().includes(t));
  const hits = [];
  for (const m of db.prepare('SELECT * FROM group_messages WHERE timestamp_ms >= ? ORDER BY timestamp_ms DESC LIMIT 20000').all(since)) {
    if (groups && !groups.has(m.group_jid)) continue;
    if (like(`${m.body} ${m.transcript ?? ''} ${m.sender_name} ${m.attachment_path ?? ''}`)) hits.push([m.timestamp_ms, msgLine(m)]);
  }
  if (!groups) {
    for (const c of db.prepare('SELECT * FROM owner_chat WHERE created_ms >= ? ORDER BY id DESC LIMIT 5000').all(since)) {
      if (like(c.text)) hits.push([c.created_ms, chatLine(c)]);
    }
    for (const d of db.prepare('SELECT * FROM documents ORDER BY id DESC LIMIT 2000').all()) {
      if (like(`${d.vendor_name} ${d.invoice_number} ${d.summary} ${d.document_type}`)) {
        hits.push([Date.parse(`${d.created_at}Z`) || 0, `${d.created_at} · document · ${d.document_type ?? ''} ${d.vendor_name ?? ''} ${d.invoice_number ?? ''} ${d.currency ?? ''} ${d.total_amount ?? ''} (${d.status}) ${clip(d.summary, 160)}`]);
      }
    }
  }
  hits.sort((a, b) => a[0] - b[0]);
  const shown = hits.slice(-Number(flags.limit ?? 40));
  console.log(shown.length ? shown.map((h) => h[1]).join('\n') : 'No matches.');
  if (hits.length > shown.length) console.log(`(${hits.length - shown.length} older matches not shown — narrow with --days or more words)`);
}

function day() {
  const arg = words[0] ?? 'today';
  const base = new Date();
  if (arg === 'yesterday') base.setDate(base.getDate() - 1);
  else if (arg !== 'today') {
    const [y, m, d] = arg.split('-').map(Number);
    base.setFullYear(y, m - 1, d);
  }
  base.setHours(0, 0, 0, 0);
  const from = base.getTime();
  const to = from + 86_400_000;
  const rows = [
    ...db.prepare('SELECT * FROM group_messages WHERE timestamp_ms >= ? AND timestamp_ms < ?').all(from, to).map((m) => [m.timestamp_ms, msgLine(m)]),
    ...db.prepare('SELECT * FROM owner_chat WHERE created_ms >= ? AND created_ms < ?').all(from, to).map((c) => [c.created_ms, chatLine(c)]),
  ].sort((a, b) => a[0] - b[0]);
  console.log(rows.length ? rows.map((r) => r[1]).join('\n') : 'Nothing happened that day.');
}

function group() {
  const jids = findGroups(words.join(' '));
  if (jids.length === 0) return console.log('No group with that name. Try: history groups');
  const last = Number(flags.last ?? 40);
  const rows = db
    .prepare(`SELECT * FROM group_messages WHERE group_jid IN (${jids.map(() => '?').join(',')}) ORDER BY timestamp_ms DESC LIMIT ?`)
    .all(...jids, last)
    .reverse();
  console.log(rows.map(msgLine).join('\n') || 'No messages yet.');
}

function chat() {
  const rows = db.prepare('SELECT * FROM owner_chat ORDER BY id DESC LIMIT ?').all(Number(flags.last ?? 40)).reverse();
  console.log(rows.map(chatLine).join('\n') || 'No private chat yet.');
}

function did() {
  const since = new Date(sinceMs(flags.days ?? 7)).toISOString().replace('T', ' ').slice(0, 19);
  const tasks = db
    .prepare("SELECT * FROM tasks WHERE created_at >= ? AND (final_reply_sent = 1 OR status IN ('awaiting_approval','failed')) ORDER BY id")
    .all(since);
  for (const t of tasks) {
    const m = db.prepare('SELECT * FROM group_messages WHERE id = ?').get(t.message_id);
    const g = m ? groupName.get(m.group_jid) : '';
    const what = t.final_reply_sent ? `replied: ${clip(t.group_reply, 200)}` : t.status === 'awaiting_approval' ? 'waiting for the Owner' : `failed: ${clip(t.error_message, 120)}`;
    console.log(`${t.created_at} · ${g ?? ''} · to ${m?.sender_name ?? '?'} “${clip(m?.body, 80)}” → ${what}`);
  }
  for (const a of db.prepare('SELECT * FROM approvals WHERE created_at >= ? ORDER BY id').all(since)) {
    console.log(`${a.created_at} · draft for ${groupName.get(a.group_jid) ?? 'a group'} (${a.status}): ${clip(a.final_reply ?? a.draft_reply, 160)}`);
  }
  for (const d of db.prepare('SELECT * FROM documents WHERE created_at >= ? ORDER BY id').all(since)) {
    console.log(`${d.created_at} · saved ${d.document_type ?? 'document'} ${d.vendor_name ?? ''} ${d.invoice_number ?? ''} ${d.currency ?? ''} ${d.total_amount ?? ''} (${d.status})`);
  }
  if (!tasks.length) console.log('(no group replies in this period)');
}

function groups() {
  for (const g of db.prepare('SELECT subject, handle, is_active FROM synced_groups WHERE is_active = 1').all()) {
    console.log(`${g.subject} (@${g.handle})`);
  }
}

const commands = { search, day, group, chat, did, groups };
if (!commands[cmd]) {
  console.log(`history — look back through everything Agent Bond has seen and done
  history search <words> [--group <name>] [--days N]
  history day [today|yesterday|YYYY-MM-DD]
  history group <name> [--last N]
  history chat [--last N]
  history did [--days N]
  history groups`);
} else {
  commands[cmd]();
}
