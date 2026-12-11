import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarClock, Loader2, Play, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../api';
import type { ScheduleCadence, ScheduledJob, SyncedGroup } from '../types';
import { Button, Card, GroupChip, Switch, toMs } from '../ui';

interface Props {
  groups: SyncedGroup[];
  refreshKey: number;
  onToast: (msg: string) => void;
  onChanged: () => void;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_TOKENS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** "daily 09:00" → "Every day at 9:00 AM" */
function describeWhen(job: ScheduledJob): string {
  const time = (hm: string | undefined) => {
    const [h, m] = (hm ?? '09:00').split(':').map(Number);
    const d = new Date();
    d.setHours(h || 0, m || 0, 0, 0);
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };
  const [a, b] = job.scheduleExpr.split(/\s+/);
  if (job.cadence === 'daily') return `Every day at ${time(a)}`;
  if (job.cadence === 'weekly') {
    const idx = /^\d$/.test(a) ? Number(a) : DAY_TOKENS.indexOf(a.slice(0, 3).toLowerCase());
    return `Every ${DAYS[idx] ?? a} at ${time(b)}`;
  }
  if (job.cadence === 'monthly') return `Monthly on day ${a} at ${time(b)}`;
  if (job.cadence === 'once') {
    const ms = toMs(job.runAtIso ?? job.scheduleExpr);
    return ms ? `Once · ${new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : 'Once';
  }
  return `Custom · ${job.scheduleExpr}`;
}

export const SchedulesPage: React.FC<Props> = ({ groups, refreshKey, onToast, onChanged }) => {
  const [jobs, setJobs] = useState<ScheduledJob[] | null>(null);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const groupMap = useMemo(() => new Map(groups.map((g) => [g.jid, g])), [groups]);

  const load = useCallback(async () => {
    try {
      setJobs((await apiFetch<{ jobs: ScheduledJob[] }>('/api/schedules')).jobs ?? []);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load');
      setJobs((j) => j ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const refresh = () => {
    void load();
    onChanged();
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[860px] flex-col gap-6 px-4 pb-16 pt-8 sm:px-8">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="m-0 text-[26px] font-bold tracking-tight">Schedules</h1>
            <p className="m-0 mt-1 text-[15px] text-zinc-600">Things the agent does on its own, on a timetable.</p>
          </div>
          {!showForm && (
            <Button variant="dark" onClick={() => setShowForm(true)}>
              <Plus className="h-4 w-4" aria-hidden="true" /> New schedule
            </Button>
          )}
        </div>

        {error && <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">Couldn't refresh: {error}</div>}

        {showForm && (
          <NewSchedule
            groups={groups.filter((g) => g.isActive)}
            onCancel={() => setShowForm(false)}
            onCreated={(name) => {
              setShowForm(false);
              onToast(`Scheduled “${name}”`);
              refresh();
            }}
          />
        )}

        {jobs === null ? (
          <div className="flex items-center gap-2 text-sm text-zinc-500">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
          </div>
        ) : jobs.length === 0 && !showForm ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center">
            <CalendarClock className="h-8 w-8 text-zinc-400" aria-hidden="true" />
            <div className="text-[17px] font-semibold">No schedules yet</div>
            <p className="m-0 max-w-sm text-sm text-zinc-600">
              For example: every Friday at 6 PM, ask the finance group for missing invoices — or send yourself a daily summary.
            </p>
            <Button variant="dark" className="mt-2" onClick={() => setShowForm(true)}>
              <Plus className="h-4 w-4" aria-hidden="true" /> New schedule
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} groupMap={groupMap} onToast={onToast} onChanged={refresh} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const JobRow: React.FC<{
  job: ScheduledJob;
  groupMap: Map<string, SyncedGroup>;
  onToast: (msg: string) => void;
  onChanged: () => void;
}> = ({ job, groupMap, onToast, onChanged }) => {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
    onChanged();
  };
  const next = job.nextRunAt ? new Date(toMs(job.nextRunAt)) : null;
  return (
    <article className={`flex flex-col gap-2.5 rounded-2xl border border-stone-200 bg-white px-4 py-4 sm:px-5 ${job.enabled ? '' : 'opacity-70'}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">{job.name}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-zinc-600">
            <span>{describeWhen(job)}</span>
            <span aria-hidden="true">·</span>
            {job.groupJid ? <GroupChip jid={job.groupJid} groups={groupMap} /> : <span>to you, in Chat</span>}
            {job.groupJid && (
              <>
                <span aria-hidden="true">·</span>
                <span>{job.deliveryMode === 'approval_first' ? 'asks you first' : 'sends directly'}</span>
              </>
            )}
          </div>
        </div>
        <Switch
          label={job.enabled ? 'Schedule on' : 'Schedule off'}
          checked={job.enabled}
          disabled={busy !== null}
          onChange={(v) => void act('toggle', async () => void (await apiFetch(`/api/schedules/${job.id}`, { method: 'PATCH', body: { enabled: v } })))}
        />
      </div>
      <p className="m-0 whitespace-pre-wrap rounded-xl bg-stone-50 px-3 py-2.5 text-sm text-zinc-700">{job.prompt}</p>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-zinc-500">
        <span className="flex-1">
          {job.enabled && next ? `Next: ${next.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : job.enabled ? 'No upcoming run' : 'Off'}
          {job.lastStatus ? ` · Last run: ${job.lastStatus}` : ''}
        </span>
        <Button
          variant="soft"
          className="h-8 px-3 text-[13px]"
          disabled={busy !== null}
          onClick={() =>
            void act('run', async () => {
              const r = await apiFetch<{ summary: string }>(`/api/schedules/${job.id}/run`, { method: 'POST' });
              onToast(r.summary || 'Done');
            })
          }
        >
          {busy === 'run' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
          Run now
        </Button>
        <Button
          variant="ghost"
          className="h-8 px-2.5"
          aria-label={`Delete ${job.name}`}
          disabled={busy !== null}
          onClick={() => {
            if (!window.confirm(`Delete the schedule “${job.name}”?`)) return;
            void act('delete', async () => {
              await apiFetch(`/api/schedules/${job.id}`, { method: 'DELETE' });
              onToast('Schedule deleted');
            });
          }}
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </article>
  );
};

const field = 'h-10 rounded-[10px] border border-stone-300 bg-white px-3 text-sm outline-none focus:border-teal-700';

const NewSchedule: React.FC<{ groups: SyncedGroup[]; onCancel: () => void; onCreated: (name: string) => void }> = ({
  groups,
  onCancel,
  onCreated,
}) => {
  const [name, setName] = useState('');
  const [groupJid, setGroupJid] = useState(groups[0]?.jid ?? '');
  const [cadence, setCadence] = useState<ScheduleCadence>('weekly');
  const [time, setTime] = useState('09:00');
  const [day, setDay] = useState(5);
  const [dom, setDom] = useState(1);
  const [onceAt, setOnceAt] = useState('');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [prompt, setPrompt] = useState('');
  const [askFirst, setAskFirst] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    const scheduleExpr =
      cadence === 'daily'
        ? time
        : cadence === 'weekly'
          ? `${DAY_TOKENS[day]} ${time}`
          : cadence === 'monthly'
            ? `${dom} ${time}`
            : cadence === 'once'
              ? onceAt
                ? new Date(onceAt).toISOString()
                : ''
              : cron.trim();
    if (!scheduleExpr) return setError('Pick when it should run.');
    setBusy(true);
    try {
      await apiFetch('/api/schedules', {
        method: 'POST',
        body: {
          name: name.trim() || prompt.trim().slice(0, 40),
          groupJid,
          cadence,
          scheduleExpr,
          runAtIso: cadence === 'once' ? scheduleExpr : null,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          prompt: prompt.trim(),
          deliveryMode: groupJid && askFirst ? 'approval_first' : 'direct_send',
        },
      });
      onCreated(name.trim() || prompt.trim().slice(0, 40));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
    }
    setBusy(false);
  }

  return (
    <Card title="New schedule">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-zinc-700">What should the agent do?</span>
          <textarea
            required
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="e.g. Ask the team politely for any invoices from this week that haven't been shared yet."
            className="w-full resize-y rounded-[10px] border border-stone-300 px-3 py-2.5 text-[15px] leading-relaxed outline-none focus:border-teal-700"
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold text-zinc-700">Where</span>
            <select value={groupJid} onChange={(e) => setGroupJid(e.target.value)} className={field}>
              {groups.map((g) => (
                <option key={g.jid} value={g.jid}>
                  {g.subject}
                </option>
              ))}
              <option value="">Just me — answer in Chat</option>
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold text-zinc-700">Name (optional)</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Friday invoice nudge" className={field} />
          </label>
        </div>

        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
          <legend className="mb-1.5 text-[13px] font-semibold text-zinc-700">When</legend>
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="How often" value={cadence} onChange={(e) => setCadence(e.target.value as ScheduleCadence)} className={field}>
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
              <option value="monthly">Every month</option>
              <option value="once">Once</option>
              <option value="cron">Custom (cron)</option>
            </select>
            {cadence === 'weekly' && (
              <select aria-label="Day of the week" value={day} onChange={(e) => setDay(Number(e.target.value))} className={field}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>
                    on {d}
                  </option>
                ))}
              </select>
            )}
            {cadence === 'monthly' && (
              <select aria-label="Day of the month" value={dom} onChange={(e) => setDom(Number(e.target.value))} className={field}>
                {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    on day {d}
                  </option>
                ))}
              </select>
            )}
            {(cadence === 'daily' || cadence === 'weekly' || cadence === 'monthly') && (
              <input aria-label="Time" type="time" value={time} onChange={(e) => setTime(e.target.value)} className={field} />
            )}
            {cadence === 'once' && (
              <input aria-label="Date and time" type="datetime-local" value={onceAt} onChange={(e) => setOnceAt(e.target.value)} className={field} />
            )}
            {cadence === 'cron' && (
              <input aria-label="Cron expression" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * 1-5" className={`${field} font-mono`} />
            )}
          </div>
        </fieldset>

        {groupJid && (
          <label className="flex items-center gap-3">
            <Switch label="Ask me before sending" checked={askFirst} onChange={setAskFirst} />
            <span className="text-sm">
              Ask me before sending <span className="text-zinc-500">— the draft appears in Needs me</span>
            </span>
          </label>
        )}

        {error && <div className="text-[13px] text-rose-700">{error}</div>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="dark" disabled={busy || !prompt.trim()}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Save schedule
          </Button>
        </div>
      </form>
    </Card>
  );
};
