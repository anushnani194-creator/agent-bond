import fs from 'node:fs';
import path from 'node:path';
import type { BondDatabase } from '../storage/db.js';
import { readPolicy } from './toolPolicy.js';

/**
 * The agent acting on its own, like a teammate who doesn't wait to be asked:
 *  - routines (morning brief, inbox watch, money watch, weekly memory tidy, monthly report)
 *  - follow-ups the agent sets for itself ("remind me Thursday", "Ravi said he'd pay Monday")
 *  - a nightly backup of everything it knows
 * Quiet hours are respected: nothing is sent at night unless the Owner asked for it.
 */

// ------------------------------------------------------------------ settings

export interface ProactiveSettings {
  enabled: boolean;
  /** No proactive messages from quietStart:00 until quietEnd:00 (local time). */
  quietStart: number;
  quietEnd: number;
  routines: Record<string, { enabled: boolean }>;
}

const DEFAULTS: ProactiveSettings = { enabled: true, quietStart: 22, quietEnd: 8, routines: {} };

export function readProactiveSettings(db: BondDatabase): ProactiveSettings {
  try {
    const s = JSON.parse(db.getSetting('proactive') ?? 'null') as Partial<ProactiveSettings> | null;
    return { ...DEFAULTS, ...(s ?? {}), routines: { ...(s?.routines ?? {}) } };
  } catch {
    return { ...DEFAULTS };
  }
}

export function writeProactiveSettings(db: BondDatabase, patch: Partial<ProactiveSettings>): ProactiveSettings {
  const next = { ...readProactiveSettings(db), ...patch };
  db.setSetting('proactive', JSON.stringify(next));
  return next;
}

export function isQuietHour(s: Pick<ProactiveSettings, 'quietStart' | 'quietEnd'>, now = new Date()): boolean {
  const h = now.getHours();
  return s.quietStart > s.quietEnd ? h >= s.quietStart || h < s.quietEnd : h >= s.quietStart && h < s.quietEnd;
}

/** The first moment after quiet hours end. */
export function quietEndsAt(s: Pick<ProactiveSettings, 'quietStart' | 'quietEnd'>, now = new Date()): Date {
  const end = new Date(now);
  end.setHours(s.quietEnd, 0, 0, 0);
  if (end.getTime() <= now.getTime()) end.setDate(end.getDate() + 1);
  return end;
}

// ------------------------------------------------------------------ follow-ups

export interface FollowUp {
  id: number;
  /** When to look at it again (ISO). */
  atIso: string;
  about: string;
  /** Check on it in this group (null = tell the Owner privately). */
  groupJid: string | null;
  /** Where it came from: 'owner' or 'group:<jid>'. */
  source: string;
  createdMs: number;
  status: 'open' | 'done' | 'cancelled';
  doneMs?: number;
}

const MAX_OPEN_FROM_GROUPS = 25;
const MAX_AHEAD_MS = 120 * 24 * 3600_000;

export function listFollowUps(db: BondDatabase, all = false): FollowUp[] {
  let list: FollowUp[] = [];
  try {
    list = JSON.parse(db.getSetting('follow_ups') ?? '[]') as FollowUp[];
  } catch {
    list = [];
  }
  return all ? list : list.filter((f) => f.status === 'open').sort((a, b) => a.atIso.localeCompare(b.atIso));
}

function saveFollowUps(db: BondDatabase, list: FollowUp[]): void {
  // Keep every open one and the last 100 finished ones.
  const open = list.filter((f) => f.status === 'open');
  const closed = list.filter((f) => f.status !== 'open').sort((a, b) => (b.doneMs ?? 0) - (a.doneMs ?? 0)).slice(0, 100);
  db.setSetting('follow_ups', JSON.stringify([...open, ...closed]));
}

/** Parses "2026-12-15T10:00", "2026-12-15 10:00" or a full ISO time (local time when no zone is given). */
export function parseWhen(at: string, now = new Date()): Date | null {
  const t = at.trim().replace(' ', 'T');
  const d = /^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T10:00`) : new Date(t);
  if (Number.isNaN(d.getTime())) return null;
  if (d.getTime() < now.getTime() - 60_000 || d.getTime() > now.getTime() + MAX_AHEAD_MS) return null;
  return d;
}

export function addFollowUps(
  db: BondDatabase,
  items: Array<{ at: string; about: string; groupJid: string | null }>,
  source: string,
  now = new Date()
): FollowUp[] {
  if (items.length === 0) return [];
  const list = listFollowUps(db, true);
  const fromGroups = list.filter((f) => f.status === 'open' && f.source !== 'owner').length;
  let nextId = list.reduce((m, f) => Math.max(m, f.id), 0) + 1;
  const added: FollowUp[] = [];
  for (const item of items.slice(0, 5)) {
    const when = parseWhen(item.at, now);
    const about = item.about.trim().slice(0, 400);
    if (!when || !about) continue;
    if (source !== 'owner' && fromGroups + added.length >= MAX_OPEN_FROM_GROUPS) break;
    // The same reminder twice (e.g. the agent repeats itself) is kept once.
    const dupe = list.some(
      (f) => f.status === 'open' && f.groupJid === item.groupJid && f.about.toLowerCase() === about.toLowerCase() && Math.abs(new Date(f.atIso).getTime() - when.getTime()) < 3600_000
    );
    if (dupe) continue;
    const f: FollowUp = { id: nextId++, atIso: when.toISOString(), about, groupJid: item.groupJid, source, createdMs: now.getTime(), status: 'open' };
    list.push(f);
    added.push(f);
  }
  saveFollowUps(db, list);
  return added;
}

export function closeFollowUps(db: BondDatabase, ids: number[], status: 'done' | 'cancelled' = 'cancelled'): number {
  const list = listFollowUps(db, true);
  let n = 0;
  for (const f of list) {
    if (ids.includes(f.id) && f.status === 'open') {
      f.status = status;
      f.doneMs = Date.now();
      n++;
    }
  }
  if (n) saveFollowUps(db, list);
  return n;
}

export function rescheduleFollowUp(db: BondDatabase, id: number, at: Date): void {
  const list = listFollowUps(db, true);
  const f = list.find((x) => x.id === id);
  if (!f) return;
  f.atIso = at.toISOString();
  saveFollowUps(db, list);
}

// ------------------------------------------------------------------ what the agent already told the Owner

export function recentProactive(db: BondDatabase): Array<{ atMs: number; routine: string; text: string }> {
  try {
    return JSON.parse(db.getSetting('proactive_log') ?? '[]') as Array<{ atMs: number; routine: string; text: string }>;
  } catch {
    return [];
  }
}

export function logProactive(db: BondDatabase, routine: string, text: string): void {
  const log = [...recentProactive(db), { atMs: Date.now(), routine, text: text.slice(0, 300) }].slice(-20);
  db.setSetting('proactive_log', JSON.stringify(log));
}

// ------------------------------------------------------------------ trusted teammates

export interface TrustedPerson {
  jid: string;
  phone: string;
  name: string;
  addedMs: number;
}

const digits = (jid: string) => jid.split('@')[0]?.split(':')[0]?.replace(/\D/g, '') ?? '';

export function listTrusted(db: BondDatabase): TrustedPerson[] {
  try {
    return JSON.parse(db.getSetting('trusted_people') ?? '[]') as TrustedPerson[];
  } catch {
    return [];
  }
}

export function setTrusted(db: BondDatabase, person: { jid: string; name: string; phone?: string }, trusted: boolean): TrustedPerson[] {
  const phone = person.phone || digits(person.jid);
  const rest = listTrusted(db).filter((p) => p.jid !== person.jid && (!phone || p.phone !== phone));
  const next = trusted ? [...rest, { jid: person.jid, phone, name: person.name, addedMs: Date.now() }] : rest;
  db.setSetting('trusted_people', JSON.stringify(next));
  return next;
}

/** The trusted teammate who sent this (matched by WhatsApp id or phone number), if any. */
export function trustedSender(db: BondDatabase, senderJid: string): TrustedPerson | null {
  const d = digits(senderJid);
  return listTrusted(db).find((p) => p.jid === senderJid || (d.length >= 6 && p.phone === d)) ?? null;
}

// ------------------------------------------------------------------ routines

export interface RoutineDef {
  id: string;
  name: string;
  description: string;
  /** Human words for when it runs. */
  when: string;
  defaultOn: boolean;
  /** Connector it needs (prefix fragment); skipped when that connector is off. */
  needs?: string;
  model?: string;
  /** Is it due at `now`, given when it last ran? */
  due(now: Date, lastMs: number): boolean;
  /** Instructions for the agent. */
  prompt(now: Date, lastMs: number): string;
}

const at = (now: Date, h: number, m = 0) => {
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  return d.getTime();
};
/** Daily at h:m, caught up for `graceH` hours if the computer was off at that time. */
const dailyDue = (h: number, m: number, graceH: number) => (now: Date, last: number) => {
  const t = at(now, h, m);
  return now.getTime() >= t && now.getTime() < t + graceH * 3600_000 && last < t;
};
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const sinceText = (lastMs: number, fallbackH: number) => new Date(lastMs || Date.now() - fallbackH * 3600_000).toLocaleString();

export const ROUTINES: RoutineDef[] = [
  {
    id: 'morning_brief',
    name: 'Morning brief',
    description: 'What needs you today: waiting approvals, overdue invoices, unanswered questions, promises due.',
    when: 'Every day at 9:00',
    defaultOn: true,
    due: dailyDue(9, 0, 4),
    prompt: (now) => {
      const y = new Date(now.getTime() - 86_400_000);
      return [
        `Write the Owner's good-morning brief for ${now.toDateString()}.`,
        `Look at: \`tools/history did --days 1\`, \`tools/history day ${ymd(y)}\`, memory/journal/${ymd(y)}.md if it exists, the follow-ups and waiting items listed below,`,
        'questions in the groups nobody answered yet, and (if Stripe is connected) unpaid invoices that are overdue or due this week and payments received since yesterday.',
        'Write it as one WhatsApp message: start with "Good morning ☀️", then at most 8 short bullets, most important first, with names and amounts.',
        'End with one concrete offer of what you can do today (e.g. "Want me to chase Acme for the ₹80,000?").',
        'If there is truly nothing, say so in one friendly line. Always reply (should_reply: true).',
      ].join('\n');
    },
  },
  {
    id: 'inbox_watch',
    name: 'Inbox watch',
    description: 'Checks the business Gmail for bills, payments and customers waiting on a reply; drafts replies. Tells you only when it matters.',
    when: 'Every 2 hours, 10:00–20:00',
    defaultOn: true,
    needs: 'Gmail',
    model: 'sonnet',
    due: (now, last) => now.getHours() >= 10 && now.getHours() < 20 && now.getTime() - last >= 2 * 3600_000 - 60_000,
    prompt: (_now, last) =>
      [
        `Check the business Gmail inbox for new mail since ${sinceText(last, 24)}.`,
        'Look for: bills or invoices to pay (note vendor, amount, due date), payment confirmations, customers or partners waiting on a reply, anything urgent.',
        'Save new bills and payments to memory (vendors.md / customers.md) if they are lasting facts. Where a reply is clearly needed, write a Gmail draft (never send).',
        'Tell the Owner only about things that need them, in 1–4 short lines (say which drafts are ready). Newsletters, promotions and routine notifications: ignore.',
        'If nothing needs the Owner, set should_reply: false.',
      ].join('\n'),
  },
  {
    id: 'money_watch',
    name: 'Money watch',
    description: 'Checks Stripe for overdue invoices, failed payments and money received; offers to chase.',
    when: 'Every day at 11:30',
    defaultOn: true,
    needs: 'Stripe',
    model: 'sonnet',
    due: dailyDue(11, 30, 6),
    prompt: (_now, last) =>
      [
        `Check Stripe (read only) for: invoices that are overdue or due in the next 3 days, failed or disputed payments, and payments received since ${sinceText(last, 24)}.`,
        'For each overdue invoice, prepare a short, friendly payment reminder the Owner could send (customer, invoice number, amount, days overdue) — do not send anything.',
        'Tell the Owner what is overdue and what came in, in a few short lines, and offer to send the reminders. Remember what you find in memory/customers.md (e.g. "usually pays late").',
        'If nothing is overdue, failed, or newly paid, set should_reply: false.',
      ].join('\n'),
  },
  {
    id: 'memory_tidy',
    name: 'Memory tidy-up',
    description: 'Merges duplicates, fixes contradictions and archives stale facts in its memory.',
    when: 'Sundays at 21:00',
    defaultOn: true,
    model: 'sonnet',
    due: (now, last) => now.getDay() === 0 && dailyDue(21, 0, 3)(now, last),
    prompt: () =>
      [
        'Weekly tidy-up of your memory. Read every file in memory/ (not memory/journal/).',
        'Merge duplicate facts, keep the newest when two facts contradict, move facts that are clearly out of date to a short "Old" section at the bottom, keep every line short and dated.',
        'Also write memory/journal/week-' + ymd(new Date()) + '.md: a 5–10 bullet summary of this week from the daily journal pages.',
        'If you found a contradiction you could not resolve (e.g. two different GST numbers for one customer), tell the Owner in one or two lines; otherwise should_reply: false.',
      ].join('\n'),
  },
  {
    id: 'monthly_report',
    name: 'Monthly report',
    description: 'Excel report for last month: invoices, payments, bills, GST collected vs paid — ready for the accountant.',
    when: '1st of every month at 10:00',
    defaultOn: true,
    model: 'sonnet',
    due: (now, last) => now.getDate() === 1 && dailyDue(10, 0, 8)(now, last),
    prompt: (now) => {
      const m = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const label = `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`;
      return [
        `Make the report for ${m.toLocaleString('en', { month: 'long', year: 'numeric' })}.`,
        `Gather: invoices raised and payments received (Stripe, if connected), bills and receipts logged (\`tools/history did --days 35\`), and what you know from memory/journal/.`,
        `Write work/report-${label}.xlsx with python/openpyxl: sheets "Summary" (totals, GST collected vs GST paid, outstanding), "Invoices", "Payments", "Bills". Numbers as numbers, with totals.`,
        'Reply with a 3–4 line summary for the Owner and list the file in `files`.',
      ].join('\n');
    },
  },
];

export function routineEnabled(db: BondDatabase, settings: ProactiveSettings, r: RoutineDef, workspaceDir: string): boolean {
  if (!(settings.routines[r.id]?.enabled ?? r.defaultOn)) return false;
  if (!r.needs) return true;
  const policy = readPolicy(workspaceDir);
  // Needs an enabled connector of that kind (business account).
  return Object.entries(policy.connectors).some(([prefix, c]) => c.enabled && prefix.toLowerCase().includes(r.needs!.toLowerCase()));
}

export function lastRun(db: BondDatabase, id: string): number {
  return Number(db.getSetting(`routine_last:${id}`) ?? 0) || 0;
}

export function markRun(db: BondDatabase, id: string, ms = Date.now()): void {
  db.setSetting(`routine_last:${id}`, String(ms));
}

// ------------------------------------------------------------------ backups

/** A copy of the database and memory/ for each day, kept for `keepDays`. */
export function backupNow(db: BondDatabase, dataDir: string, workspaceDir: string, keepDays = 30, now = new Date()): string {
  const dir = path.join(dataDir, 'backups', ymd(now));
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'agent-bond.db');
  fs.rmSync(dbFile, { force: true });
  db.raw.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);
  const mem = path.join(workspaceDir, 'memory');
  if (fs.existsSync(mem)) fs.cpSync(mem, path.join(dir, 'memory'), { recursive: true });
  const policy = path.join(workspaceDir, '.claude', 'bond-policy.json');
  if (fs.existsSync(policy)) fs.copyFileSync(policy, path.join(dir, 'bond-policy.json'));
  const root = path.join(dataDir, 'backups');
  const cutoff = ymd(new Date(now.getTime() - keepDays * 86_400_000));
  for (const d of fs.readdirSync(root)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  }
  return dir;
}
