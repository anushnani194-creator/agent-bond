import React, { useState } from 'react';
import { CalendarClock, Play, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../api';
import type { ScheduleCadence, ScheduleDeliveryMode, ScheduledJob, SyncedGroup } from '../types';

interface Props {
  jobs: ScheduledJob[];
  groups: SyncedGroup[];
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

export const SchedulesScreen: React.FC<Props> = ({ jobs, groups, onRefresh, onToast }) => {
  const activeGroups = groups.filter((g) => g.isActive);
  const [name, setName] = useState('');
  const [groupJid, setGroupJid] = useState(activeGroups[0]?.jid ?? '');
  const [cadence, setCadence] = useState<ScheduleCadence>('daily');
  const [scheduleExpr, setScheduleExpr] = useState('09:00');
  const [prompt, setPrompt] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<ScheduleDeliveryMode>('approval_first');
  const [runDuringSleep, setRunDuringSleep] = useState(false);

  async function createJob(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    await apiFetch('/api/schedules', {
      method: 'POST',
      body: {
        name: name.trim(),
        groupJid,
        cadence,
        scheduleExpr: scheduleExpr.trim(),
        prompt: prompt.trim(),
        deliveryMode,
        runDuringSleep,
      },
    });
    setName('');
    setPrompt('');
    onToast(`Created scheduled job "${name.trim()}"`);
    onRefresh();
  }

  async function runNow(id: number) {
    try {
      const res = await apiFetch<{ summary: string }>(`/api/schedules/${id}/run`, { method: 'POST' });
      onToast(res.summary || `Ran job #${id}`);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Run failed');
    }
  }

  async function toggleJob(job: ScheduledJob) {
    await apiFetch(`/api/schedules/${job.id}`, {
      method: 'PATCH',
      body: { enabled: !job.enabled },
    });
    onRefresh();
  }

  async function deleteJob(id: number) {
    await apiFetch(`/api/schedules/${id}`, { method: 'DELETE' });
    onToast(`Deleted job #${id}`);
    onRefresh();
  }

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold flex items-center gap-2">
            <CalendarClock className="w-4 h-4 text-indigo-400" />
            Create Scheduled Task
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Jobs persist across restarts in SQLite. Manual Master Pause always stops scheduled jobs immediately.
          </p>
        </div>

        <form onSubmit={createJob} className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          <div>
            <label className="text-slate-400 block mb-1">Job Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Friday Unpaid Bills Follow-up"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2"
            />
          </div>
          <div>
            <label className="text-slate-400 block mb-1">Target Group</label>
            <select
              value={groupJid}
              onChange={(e) => setGroupJid(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2"
            >
              <option value="">Owner Private Digest Only</option>
              {activeGroups.map((g) => (
                <option key={g.jid} value={g.jid}>
                  {g.subject} (@{g.handle})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-slate-400 block mb-1">Cadence</label>
              <select
                value={cadence}
                onChange={(e) => setCadence(e.target.value as ScheduleCadence)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2"
              >
                <option value="daily">Daily (HH:MM)</option>
                <option value="weekly">Weekly (mon HH:MM)</option>
                <option value="monthly">Monthly (1 HH:MM)</option>
                <option value="once">Once (ISO date)</option>
                <option value="cron">Cron (5-field)</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Schedule Expr</label>
              <input
                value={scheduleExpr}
                onChange={(e) => setScheduleExpr(e.target.value)}
                placeholder="09:00 or 0 9 * * 1-5"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2"
              />
            </div>
          </div>

          <div className="sm:col-span-2 lg:col-span-3">
            <label className="text-slate-400 block mb-1">What should Agent Bond do?</label>
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="e.g. Check for any pending invoices mentioned this week and ask the team politely for missing GST PDFs."
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-2.5"
            />
          </div>

          <div className="flex items-center gap-3">
            <select
              value={deliveryMode}
              onChange={(e) => setDeliveryMode(e.target.value as ScheduleDeliveryMode)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2"
            >
              <option value="approval_first">Approval First (Safe)</option>
              <option value="direct_send">Direct Send</option>
            </select>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={runDuringSleep}
                onChange={(e) => setRunDuringSleep(e.target.checked)}
                className="accent-indigo-600"
              />
              Run during sleep
            </label>
          </div>

          <div className="sm:col-span-1 lg:col-span-2 flex justify-end">
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-4 py-2"
            >
              <Plus className="w-4 h-4" /> Save Scheduled Job
            </button>
          </div>
        </form>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-wider">
          Configured Jobs ({jobs.length})
        </h3>
        {jobs.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-800 p-8 text-center text-sm text-slate-500">
            No scheduled jobs yet. Create one above to automate recurring follow-ups or summaries.
          </div>
        ) : (
          jobs.map((job) => {
            const gName = groups.find((g) => g.jid === job.groupJid)?.subject ?? (job.groupJid || 'Owner Private');
            return (
              <div
                key={job.id}
                className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-4 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-1 text-sm">
                  <div className="flex items-center gap-2 font-medium">
                    <span>{job.name}</span>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400">
                      {job.cadence}: {job.scheduleExpr}
                    </span>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-400">
                      {job.deliveryMode === 'direct_send' ? 'Direct Send' : 'Approval First'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Target: <b>{gName}</b> · Next run: {job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : '—'}
                    {job.lastStatus ? ` · Last: ${job.lastStatus}` : ''}
                  </div>
                  <p className="text-xs text-slate-500">{job.prompt}</p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => void runNow(job.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium"
                  >
                    <Play className="w-3.5 h-3.5" /> Run Now
                  </button>
                  <button
                    onClick={() => void toggleJob(job)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium ${
                      job.enabled
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : 'bg-slate-200 dark:bg-slate-800 text-slate-400'
                    }`}
                  >
                    {job.enabled ? 'ON' : 'OFF'}
                  </button>
                  <button
                    onClick={() => void deleteJob(job.id)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
};
