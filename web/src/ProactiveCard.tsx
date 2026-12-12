import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BellRing, Loader2, Play, ShieldCheck, Trash2, UserPlus, X } from 'lucide-react';
import { apiFetch } from './api';
import { Button, Card, Switch, timeAgo, toMs } from './ui';

interface Routine {
  id: string;
  name: string;
  description: string;
  when: string;
  enabled: boolean;
  blocked: string | null;
  lastRunAt: string | null;
}
interface FollowUp {
  id: number;
  atIso: string;
  about: string;
  groupJid: string | null;
  groupName: string | null;
  source: string;
}
interface ProactivePayload {
  settings: { enabled: boolean; quietStart: number; quietEnd: number };
  routines: Routine[];
  followUps: FollowUp[];
  recent: Array<{ atMs: number; routine: string; text: string }>;
  backupLast: string | null;
}
interface TrustedPayload {
  trusted: Array<{ jid: string; phone: string; name: string }>;
  contacts: Array<{ jid: string; phone: string; name: string }>;
}

const hours = Array.from({ length: 24 }, (_, h) => h);
const when = (iso: string) => new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/**
 * "On its own": the routines the agent runs without being asked, the follow-ups it set for itself,
 * quiet hours, and the teammates it may help without asking the Owner.
 */
export const ProactiveCard: React.FC<{ onToast: (msg: string) => void }> = ({ onToast }) => {
  const [data, setData] = useState<ProactivePayload | null>(null);
  const [trust, setTrust] = useState<TrustedPayload | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [awake, setAwake] = useState<{ enabled: boolean; holding: boolean; reason: string; battery: { percent: number; charging: boolean } | null } | null>(null);
  const [newAbout, setNewAbout] = useState('');
  const [newAt, setNewAt] = useState('');

  const load = useCallback(async () => {
    const [p, t] = await Promise.all([
      apiFetch<ProactivePayload>('/api/agent/proactive').catch(() => null),
      apiFetch<TrustedPayload>('/api/agent/trusted').catch(() => null),
    ]);
    if (p) setData(p);
    apiFetch<NonNullable<typeof awake>>('/api/system/awake')
      .then(setAwake)
      .catch(() => {});
    if (t) setTrust(t);
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  async function post(pathname: string, body: unknown, key: string, toast?: string) {
    setBusy(key);
    try {
      const r = await apiFetch<ProactivePayload>(pathname, { method: 'POST', body });
      if (r && 'routines' in r) setData(r);
      if (toast) onToast(toast);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
  }

  async function setTrusted(jid: string, trusted: boolean, name: string) {
    setBusy(`trust:${jid}`);
    try {
      const r = await apiFetch<{ trusted: TrustedPayload['trusted'] }>('/api/agent/trusted', { method: 'POST', body: { jid, trusted } });
      setTrust((t) => (t ? { ...t, trusted: r.trusted } : t));
      setQuery('');
      onToast(trusted ? `${name} can now get look-ups and drafts without asking you` : `${name} is no longer trusted`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
  }

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!trust || q.length < 2) return [];
    const taken = new Set(trust.trusted.map((p) => p.jid));
    return trust.contacts.filter((c) => !taken.has(c.jid) && (c.name.toLowerCase().includes(q) || c.phone.includes(q))).slice(0, 6);
  }, [query, trust]);

  if (!data) {
    return (
      <Card title={<span className="text-[15px] font-semibold">On its own</span>}>
        <div className="flex items-center gap-2 text-[13px] text-zinc-500">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
        </div>
      </Card>
    );
  }

  const s = data.settings;
  return (
    <Card
      title={
        <span className="flex items-center gap-2 text-[15px] font-semibold">
          <BellRing className="h-4 w-4" aria-hidden="true" /> On its own
        </span>
      }
      action={
        <Switch
          label="Let the agent reach out on its own"
          checked={s.enabled}
          disabled={busy === 'enabled'}
          onChange={(v) => void post('/api/agent/proactive', { enabled: v }, 'enabled', v ? 'The agent will keep you posted' : 'The agent won’t message you on its own')}
        />
      }
    >
      <p className="m-0 -mt-1 text-[13px] text-zinc-600">
        Like a teammate who doesn’t wait to be asked: it checks things on a schedule and follows up on promises. It messages you
        (here and on WhatsApp — your Bond Desk, or your self-chat if you have none) only when something needs you. Questions that need your OK always come through.
      </p>

      <div className="flex flex-wrap items-center gap-2 rounded-xl bg-stone-50 px-3 py-2.5 text-[13px]">
        <span className="font-medium">Quiet hours</span>
        <label className="sr-only" htmlFor="quiet-start">
          Quiet from
        </label>
        <select
          id="quiet-start"
          value={s.quietStart}
          onChange={(e) => void post('/api/agent/proactive', { quietStart: Number(e.target.value) }, 'quiet')}
          className="h-8 rounded-lg border border-stone-300 bg-white px-2"
        >
          {hours.map((h) => (
            <option key={h} value={h}>
              {h}:00
            </option>
          ))}
        </select>
        <span>to</span>
        <label className="sr-only" htmlFor="quiet-end">
          Quiet until
        </label>
        <select
          id="quiet-end"
          value={s.quietEnd}
          onChange={(e) => void post('/api/agent/proactive', { quietEnd: Number(e.target.value) }, 'quiet')}
          className="h-8 rounded-lg border border-stone-300 bg-white px-2"
        >
          {hours.map((h) => (
            <option key={h} value={h}>
              {h}:00
            </option>
          ))}
        </select>
        <span className="text-zinc-500">— nothing is sent; reminders wait until morning.</span>
      </div>

      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {data.routines.map((r) => (
          <li key={r.id} className="flex items-start gap-3 rounded-xl px-2.5 py-2 hover:bg-stone-50">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-sm font-medium">{r.name}</span>
                <span className="text-[12px] text-zinc-500">{r.when}</span>
              </div>
              <div className="text-[12px] text-zinc-600">{r.description}</div>
              <div className="text-[12px] text-zinc-500">
                {r.blocked ? <span className="text-amber-700">{r.blocked}</span> : r.lastRunAt ? `Last ran ${timeAgo(toMs(r.lastRunAt))}` : 'Hasn’t run yet'}
              </div>
            </div>
            <Button
              variant="ghost"
              className="h-8 px-2 text-[12px]"
              disabled={busy === `run:${r.id}`}
              onClick={() => void post('/api/agent/proactive/run', { id: r.id }, `run:${r.id}`, `${r.name} is running — you’ll get a message if there’s something`)}
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" /> Run now
            </Button>
            <Switch
              label={r.name}
              checked={r.enabled}
              disabled={busy === `r:${r.id}`}
              onChange={(v) => void post('/api/agent/proactive', { routine: { id: r.id, enabled: v } }, `r:${r.id}`)}
            />
          </li>
        ))}
      </ul>

      <div>
        <div className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-zinc-500">Follow-ups it’s keeping an eye on</div>
        {data.followUps.length === 0 ? (
          <p className="m-0 px-2.5 py-1 text-[13px] text-zinc-500">
            Nothing yet. It adds these itself (“Ravi will pay Monday”), or tell it “remind me…”.
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0">
            {data.followUps.map((f) => (
              <li key={f.id} className="flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-[13px] hover:bg-stone-50">
                <span className="w-36 flex-none text-zinc-500">{when(f.atIso)}</span>
                <span className="min-w-0 flex-1">
                  {f.about}
                  <span className="ml-1 text-zinc-500">· {f.groupName ? `in ${f.groupName}` : 'tell you'}</span>
                </span>
                <button
                  type="button"
                  aria-label={`Drop follow-up: ${f.about}`}
                  onClick={() => void post('/api/agent/followups/cancel', { id: f.id }, `fu:${f.id}`, 'Dropped')}
                  className="flex h-6 w-6 flex-none items-center justify-center rounded-full text-zinc-500 hover:bg-stone-200"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="mt-1.5 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newAbout.trim() || !newAt) return;
            void post('/api/agent/followups', { about: newAbout.trim(), at: newAt }, 'add', 'Added — it’ll check then').then(() => {
              setNewAbout('');
              setNewAt('');
            });
          }}
        >
          <label className="sr-only" htmlFor="fu-about">
            What to check
          </label>
          <input
            id="fu-about"
            value={newAbout}
            onChange={(e) => setNewAbout(e.target.value)}
            placeholder="Add one: e.g. check Acme paid INV-004"
            className="h-9 min-w-[200px] flex-1 rounded-lg border border-stone-300 bg-white px-3 text-[13px] outline-none focus:border-zinc-400"
          />
          <label className="sr-only" htmlFor="fu-at">
            When
          </label>
          <input
            id="fu-at"
            type="datetime-local"
            value={newAt}
            onChange={(e) => setNewAt(e.target.value)}
            className="h-9 rounded-lg border border-stone-300 bg-white px-2 text-[13px]"
          />
          <Button type="submit" variant="primary" className="h-9" disabled={!newAbout.trim() || !newAt || busy === 'add'}>
            Add
          </Button>
        </form>
      </div>

      <div>
        <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-zinc-500">
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> Trusted teammates
        </div>
        <p className="m-0 mb-1.5 px-0.5 text-[12px] text-zinc-600">
          In groups, it looks things up and makes drafts for these people without asking you. Money, sending email, sharing and
          deleting still come to you. On WhatsApp: <code>trust Sai</code> in your Bond Desk (<code>#trust Sai</code> in the self-chat).
        </p>
        <div className="flex flex-wrap gap-1.5">
          {(trust?.trusted ?? []).map((p) => (
            <span key={p.jid} className="inline-flex items-center gap-1 rounded-full border border-teal-200 bg-teal-50 py-1 pl-2.5 pr-1 text-[13px] text-teal-900">
              {p.name}
              <button
                type="button"
                aria-label={`Stop trusting ${p.name}`}
                onClick={() => void setTrusted(p.jid, false, p.name)}
                className="flex h-5 w-5 items-center justify-center rounded-full hover:bg-teal-100"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </span>
          ))}
          {trust && trust.trusted.length === 0 && <span className="text-[13px] text-zinc-500">Nobody yet.</span>}
        </div>
        <div className="relative mt-2 max-w-sm">
          <label className="sr-only" htmlFor="trust-search">
            Add a trusted teammate
          </label>
          <UserPlus className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-400" aria-hidden="true" />
          <input
            id="trust-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Add someone — type a name or number"
            className="h-9 w-full rounded-lg border border-stone-300 bg-white pl-9 pr-3 text-[13px] outline-none focus:border-zinc-400"
          />
          {matches.length > 0 && (
            <ul className="absolute z-10 m-0 mt-1 w-full list-none rounded-lg border border-stone-200 bg-white p-1 shadow-lg">
              {matches.map((c) => (
                <li key={c.jid}>
                  <button
                    type="button"
                    onClick={() => void setTrusted(c.jid, true, c.name)}
                    className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] hover:bg-stone-100"
                  >
                    <span>{c.name}</span>
                    <span className="text-[12px] text-zinc-500">+{c.phone}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {data.recent.length > 0 && (
        <div>
          <div className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-zinc-500">What it told you lately</div>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {data.recent.slice(0, 5).map((r, i) => (
              <li key={i} className="rounded-lg bg-stone-50 px-2.5 py-1.5 text-[13px]">
                <span className="text-zinc-500">
                  {r.routine} · {timeAgo(r.atMs)}:
                </span>{' '}
                {r.text}
              </li>
            ))}
          </ul>
        </div>
      )}
      {awake && (
        <div className="flex items-start justify-between gap-3 rounded-xl bg-stone-50 px-3 py-2.5">
          <span className="text-[13px]">
            <span className="font-medium">Keep this laptop awake</span>
            <span className="block text-[12px] text-zinc-600">
              Closing the lid or leaving it idle won’t put it to sleep, so the agent keeps answering (the screen still locks).
              On battery it lets go at 15%.{' '}
              <span className={awake.holding ? 'text-teal-700' : 'text-amber-700'}>
                {awake.holding ? 'Awake now' : `May sleep — ${awake.reason}`}
                {awake.battery ? ` · battery ${awake.battery.percent}%${awake.battery.charging ? ' charging' : ''}` : ''}
              </span>
            </span>
          </span>
          <Switch
            label="Keep this laptop awake"
            checked={awake.enabled}
            disabled={busy === 'awake'}
            onChange={(v) => {
              setBusy('awake');
              apiFetch<NonNullable<typeof awake>>('/api/system/awake', { method: 'POST', body: { enabled: v } })
                .then((s) => {
                  setAwake(s);
                  onToast(v ? 'The laptop stays awake while the agent runs' : 'The laptop may sleep again');
                })
                .catch(() => onToast('Could not change it'))
                .finally(() => setBusy(null));
            }}
          />
        </div>
      )}
      <p className="m-0 text-[12px] text-zinc-500">
        Backups of its memory and database are made every night and kept for 30 days{data.backupLast ? ` · last: ${data.backupLast}` : ''}.
      </p>
    </Card>
  );
};
