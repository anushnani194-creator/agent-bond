import React, { useState } from 'react';
import { Clock, Plus, Shield, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { apiFetch } from '../api';
import type {
  PermissionRule,
  PermissionRuleType,
  PermissionTier,
  RuntimeControlSnapshot,
  SyncedGroup,
} from '../types';

interface Props {
  control: RuntimeControlSnapshot;
  rules: PermissionRule[];
  groups: SyncedGroup[];
  legacyRules: {
    autoApproveMaxAmount: number;
    minAutoApproveConfidence: number;
    selfChatApprovalsEnabled: boolean;
  };
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const RulesScreen: React.FC<Props> = ({
  control,
  rules,
  groups,
  legacyRules,
  onRefresh,
  onToast,
}) => {
  const [tierFilter, setTierFilter] = useState<'all' | PermissionTier>('all');
  const [newTier, setNewTier] = useState<PermissionTier>('ask_me');
  const [newType, setNewType] = useState<PermissionRuleType>('topic');
  const [newPattern, setNewPattern] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newScope, setNewScope] = useState('');

  const [whEnabled, setWhEnabled] = useState(control.workingHours.enabled);
  const [whTz, setWhTz] = useState(control.workingHours.timezone);
  const [whDays, setWhDays] = useState<number[]>(control.workingHours.days);
  const [whStart, setWhStart] = useState(control.workingHours.startTime);
  const [whEnd, setWhEnd] = useState(control.workingHours.endTime);
  const [digestEnabled, setDigestEnabled] = useState(control.dailyDigestEnabled);
  const [digestTime, setDigestTime] = useState(control.dailyDigestTime);
  const [maxAmt, setMaxAmt] = useState(legacyRules.autoApproveMaxAmount);
  const [minConf, setMinConf] = useState(legacyRules.minAutoApproveConfidence);
  const [debounceSec, setDebounceSec] = useState(Math.round(control.debounceMs / 1000));

  async function patchControl(patch: Record<string, unknown>, msg: string) {
    await apiFetch('/api/control', { method: 'POST', body: patch });
    onToast(msg);
    onRefresh();
  }

  async function saveWorkingHours() {
    await patchControl(
      {
        workingHours: {
          enabled: whEnabled,
          timezone: whTz,
          days: whDays,
          startTime: whStart,
          endTime: whEnd,
        },
        dailyDigestEnabled: digestEnabled,
        dailyDigestTime: digestTime,
        debounceMs: debounceSec * 1000,
      },
      'Saved Working Hours, Digest & Debounce settings'
    );
    await apiFetch('/api/rules', {
      method: 'POST',
      body: {
        autoApproveMaxAmount: Number(maxAmt),
        minAutoApproveConfidence: Number(minConf),
      },
    });
    onRefresh();
  }

  function toggleDay(day: number) {
    setWhDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort()));
  }

  async function addRule(e: React.FormEvent) {
    e.preventDefault();
    if (!newPattern.trim()) return;
    await apiFetch('/api/permissions', {
      method: 'POST',
      body: {
        tier: newTier,
        ruleType: newType,
        pattern: newPattern.trim(),
        description: newDesc.trim(),
        scopeGroupJid: newScope || null,
      },
    });
    setNewPattern('');
    setNewDesc('');
    onToast(`Added ${newTier.toUpperCase()} rule`);
    onRefresh();
  }

  async function deleteRule(id: number) {
    await apiFetch(`/api/permissions/${id}`, { method: 'DELETE' });
    onToast('Deleted permission rule');
    onRefresh();
  }

  async function toggleRule(rule: PermissionRule) {
    await apiFetch(`/api/permissions/${rule.id}`, {
      method: 'PATCH',
      body: { enabled: !rule.enabled },
    });
    onRefresh();
  }

  const filteredRules = tierFilter === 'all' ? rules : rules.filter((r) => r.tier === tierFilter);

  return (
    <div className="space-y-6">
      {/* Global Autonomy & Safety Controls */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <h2 className="text-base font-semibold">Global Autonomy &amp; Safety</h2>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 cursor-pointer">
            <div>
              <div className="text-sm font-medium">Full Auto Mode</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Auto-handles routine &amp; Ask-Me tasks without waiting. <b>RESTRICTED rules remain hard-blocked!</b>
              </div>
            </div>
            <input
              type="checkbox"
              checked={control.fullAutoMode}
              onChange={(e) =>
                void patchControl(
                  { fullAutoMode: e.target.checked },
                  e.target.checked ? 'Full Auto Mode enabled (Restricted still blocked)' : 'Full Auto Mode disabled'
                )
              }
              className="mt-1 h-4 w-4 accent-indigo-600"
            />
          </label>

          <label className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 cursor-pointer">
            <div>
              <div className="text-sm font-medium">Strict Blackout during Pause</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                When OFF (default), Pause still Silent-Syncs messages into memory with 0 Claude calls. When ON, drops messages completely.
              </div>
            </div>
            <input
              type="checkbox"
              checked={control.strictBlackoutPause}
              onChange={(e) =>
                void patchControl(
                  { strictBlackoutPause: e.target.checked },
                  e.target.checked ? 'Strict Blackout Pause ON' : 'Silent Sync during Pause ON'
                )
              }
              className="mt-1 h-4 w-4 accent-indigo-600"
            />
          </label>
        </div>
      </section>

      {/* Working Hours, Sleep Silence & Thresholds */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Clock className="w-4 h-4 text-sky-400" />
            Working Hours &amp; Sleep Silence
          </h2>
          <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={whEnabled}
              onChange={(e) => setWhEnabled(e.target.checked)}
              className="h-4 w-4 accent-indigo-600"
            />
            Enable Sleep Window
          </label>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {DAY_LABELS.map((lbl, idx) => (
            <button
              key={lbl}
              type="button"
              onClick={() => toggleDay(idx)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                whDays.includes(idx)
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>

        <div className="grid sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          <div>
            <label className="text-slate-400 block mb-1">Start Time</label>
            <input
              type="time"
              value={whStart}
              onChange={(e) => setWhStart(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
            />
          </div>
          <div>
            <label className="text-slate-400 block mb-1">End Time</label>
            <input
              type="time"
              value={whEnd}
              onChange={(e) => setWhEnd(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
            />
          </div>
          <div>
            <label className="text-slate-400 block mb-1">Timezone</label>
            <input
              value={whTz}
              onChange={(e) => setWhTz(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
            />
          </div>
          <div>
            <label className="text-slate-400 block mb-1">Burst Debounce (sec)</label>
            <input
              type="number"
              min={0}
              max={30}
              value={debounceSec}
              onChange={(e) => setDebounceSec(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
            />
          </div>
          <div>
            <label className="text-slate-400 block mb-1">Auto-Approve Max Amt</label>
            <input
              type="number"
              min={0}
              value={maxAmt}
              onChange={(e) => setMaxAmt(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
            />
          </div>
          <div>
            <label className="text-slate-400 block mb-1">Min Confidence (0-1)</label>
            <input
              type="number"
              step="0.05"
              min={0}
              max={1}
              value={minConf}
              onChange={(e) => setMinConf(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-3 text-xs">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={digestEnabled}
                onChange={(e) => setDigestEnabled(e.target.checked)}
                className="h-4 w-4 accent-indigo-600"
              />
              Daily Owner Digest at
            </label>
            <input
              type="time"
              value={digestTime}
              onChange={(e) => setDigestTime(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1"
            />
          </div>
          <button
            onClick={() => void saveWorkingHours()}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium"
          >
            Save Schedule &amp; Thresholds
          </button>
        </div>
      </section>

      {/* 3-Tier Permission Matrix */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">3-Tier Task Permission Matrix</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Define what Agent Bond handles automatically (AUTO), holds for review (ASK ME), or hard-blocks silently (RESTRICTED).
            </p>
          </div>
          <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-950 p-1 text-xs">
            {(['all', 'auto', 'ask_me', 'restricted'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTierFilter(t)}
                className={`px-3 py-1 rounded-lg font-medium ${
                  tierFilter === t
                    ? 'bg-white dark:bg-slate-800 text-indigo-400'
                    : 'text-slate-500'
                }`}
              >
                {t === 'all' ? 'All' : t === 'auto' ? 'AUTO' : t === 'ask_me' ? 'ASK ME' : 'RESTRICTED'}
              </button>
            ))}
          </div>
        </div>

        {/* Add New Rule Form */}
        <form onSubmit={addRule} className="grid sm:grid-cols-6 gap-2 text-xs">
          <select
            value={newTier}
            onChange={(e) => setNewTier(e.target.value as PermissionTier)}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2"
          >
            <option value="auto">AUTO</option>
            <option value="ask_me">ASK ME</option>
            <option value="restricted">RESTRICTED</option>
          </select>
          <select
            value={newType}
            onChange={(e) => setNewType(e.target.value as PermissionRuleType)}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2"
          >
            <option value="topic">Topic / Keyword</option>
            <option value="tool">Tool Prefix</option>
            <option value="skill">Skill Name</option>
          </select>
          <input
            value={newPattern}
            onChange={(e) => setNewPattern(e.target.value)}
            placeholder="e.g. bank otp, stripe.refund"
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2"
          />
          <select
            value={newScope}
            onChange={(e) => setNewScope(e.target.value)}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2"
          >
            <option value="">Global (All Groups)</option>
            {groups.map((g) => (
              <option key={g.jid} value={g.jid}>
                Only: {g.subject}
              </option>
            ))}
          </select>
          <input
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="Short description..."
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2"
          />
          <button
            type="submit"
            className="inline-flex items-center justify-center gap-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-3 py-2"
          >
            <Plus className="w-3.5 h-3.5" /> Add Rule
          </button>
        </form>

        {/* Rule List */}
        <div className="divide-y divide-slate-200 dark:divide-slate-800">
          {filteredRules.map((r) => {
            const badge =
              r.tier === 'restricted'
                ? { cls: 'bg-rose-500/15 text-rose-400', icon: ShieldAlert, label: 'RESTRICTED' }
                : r.tier === 'ask_me'
                  ? { cls: 'bg-amber-500/15 text-amber-400', icon: Shield, label: 'ASK ME' }
                  : { cls: 'bg-emerald-500/15 text-emerald-400', icon: ShieldCheck, label: 'AUTO' };
            const scopeName = r.scopeGroupJid
              ? groups.find((g) => g.jid === r.scopeGroupJid)?.subject ?? r.scopeGroupJid
              : 'Global';
            return (
              <div key={r.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full ${badge.cls}`}>
                    <badge.icon className="w-3 h-3" /> {badge.label}
                  </span>
                  <span className="text-xs px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-400">
                    {r.ruleType}
                  </span>
                  <code className="text-xs font-semibold">{r.pattern}</code>
                  <span className="text-xs text-slate-400">({scopeName})</span>
                  {r.description && <span className="text-xs text-slate-500">— {r.description}</span>}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => void toggleRule(r)}
                    className={`px-2.5 py-1 rounded-lg text-xs ${
                      r.enabled ? 'bg-emerald-500/10 text-emerald-400' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'
                    }`}
                  >
                    {r.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  <button
                    onClick={() => void deleteRule(r.id)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
};
