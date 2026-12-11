import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Brain,
  CalendarClock,
  FolderKanban,
  Home,
  Lock,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Shield,
  Smartphone,
  Sun,
  Users,
} from 'lucide-react';
import { apiFetch } from './api';
import { BrainScreen } from './screens/BrainScreen';
import { GroupsScreen } from './screens/GroupsScreen';
import { HomeScreen } from './screens/HomeScreen';
import { RecordsScreen } from './screens/RecordsScreen';
import { RulesScreen } from './screens/RulesScreen';
import { SchedulesScreen } from './screens/SchedulesScreen';
import type {
  ApprovalItem,
  ControlSurfaceMode,
  OneTimeDmLog,
  OvernightItem,
  PermissionRule,
  RestrictedAlert,
  ScheduledJob,
  StatusPayload,
  SyncedContact,
  SyncedGroup,
} from './types';

type ScreenId = 'home' | 'groups' | 'rules' | 'schedules' | 'brain' | 'records';

const CLIENT_ID = `web-${Math.random().toString(36).slice(2, 10)}`;

export const App: React.FC = () => {
  const [dark, setDark] = useState(true);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [loginError, setLoginError] = useState('');
  const [screen, setScreen] = useState<ScreenId>('home');
  const [toast, setToast] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [groups, setGroups] = useState<SyncedGroup[]>([]);
  const [contacts, setContacts] = useState<SyncedContact[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [overnight, setOvernight] = useState<OvernightItem[]>([]);
  const [restricted, setRestricted] = useState<RestrictedAlert[]>([]);
  const [permissions, setPermissions] = useState<PermissionRule[]>([]);
  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [dms, setDms] = useState<OneTimeDmLog[]>([]);
  const [legacyRules, setLegacyRules] = useState({
    autoApproveMaxAmount: 1000,
    minAutoApproveConfidence: 0.85,
    selfChatApprovalsEnabled: true,
  });

  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3500);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  const loadAll = useCallback(async () => {
    try {
      const [st, g, c, a, ov, rest, perm, sc, dm, leg] = await Promise.all([
        apiFetch<StatusPayload>('/api/status'),
        apiFetch<{ syncedGroups: SyncedGroup[] }>('/api/groups'),
        apiFetch<{ contacts: SyncedContact[] }>('/api/contacts'),
        apiFetch<{ approvals: ApprovalItem[] }>('/api/approvals?status=pending'),
        apiFetch<{ items: OvernightItem[] }>('/api/overnight?status=pending'),
        apiFetch<{ alerts: RestrictedAlert[] }>('/api/restricted?unacked=true'),
        apiFetch<{ rules: PermissionRule[] }>('/api/permissions'),
        apiFetch<{ jobs: ScheduledJob[] }>('/api/schedules'),
        apiFetch<{ dms: OneTimeDmLog[] }>('/api/dms'),
        apiFetch<{
          autoApproveMaxAmount: number;
          minAutoApproveConfidence: number;
          selfChatApprovalsEnabled: boolean;
        }>('/api/rules'),
      ]);
      setStatus(st);
      setGroups(g.syncedGroups ?? []);
      setContacts(c.contacts ?? []);
      setApprovals(a.approvals ?? []);
      setOvernight(ov.items ?? []);
      setRestricted(rest.alerts ?? []);
      setPermissions(perm.rules ?? []);
      setJobs(sc.jobs ?? []);
      setDms(dm.dms ?? []);
      setLegacyRules(leg);
      setAuthed(true);
    } catch (err) {
      if (err instanceof Error && err.message === 'UNAUTHORIZED') {
        setAuthed(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Live SSE refresh + Web App Visibility Heartbeat (Smart Hand-Off!)
  useEffect(() => {
    if (!authed) return;
    const es = new EventSource('/api/events');
    es.onmessage = () => {
      void loadAll();
    };

    const sendBeat = (visible: boolean) => {
      void apiFetch('/api/heartbeat', {
        method: 'POST',
        body: { clientId: CLIENT_ID, visible },
      }).catch(() => {});
    };

    sendBeat(!document.hidden);
    const beatTimer = window.setInterval(() => sendBeat(!document.hidden), 15_000);
    const onVis = () => sendBeat(!document.hidden);
    document.addEventListener('visibilitychange', onVis);

    return () => {
      es.close();
      window.clearInterval(beatTimer);
      document.removeEventListener('visibilitychange', onVis);
      sendBeat(false);
    };
  }, [authed, loadAll]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError('');
    try {
      await apiFetch('/api/login', { method: 'POST', body: { token: tokenInput.trim() } });
      setTokenInput('');
      await loadAll();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Login failed');
    }
  }

  async function toggleMasterPause() {
    if (!status) return;
    const next = !status.control.masterPaused;
    await apiFetch('/api/control', { method: 'POST', body: { masterPaused: next } });
    showToast(next ? 'Master Pause ON — Live, not working (Silent Sync active)' : 'Agent Bond Resumed!');
    await loadAll();
  }

  async function cycleHandOff(mode: ControlSurfaceMode) {
    await apiFetch('/api/control', { method: 'POST', body: { controlSurfaceMode: mode } });
    showToast(`Hand-Off mode: ${mode}`);
    await loadAll();
  }

  async function handleSync() {
    setSyncing(true);
    try {
      const res = await apiFetch<{ groupsSynced: number; contactsSynced: number }>('/api/sync', {
        method: 'POST',
      });
      showToast(`Synced ${res.groupsSynced} group(s) & ${res.contactsSynced} contact(s)`);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Sync failed');
    } finally {
      setSyncing(false);
    }
  }

  if (authed === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-400 text-sm">
        Loading Agent Bond Control Center...
      </div>
    );
  }

  if (!authed) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 p-4">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900/90 p-6 space-y-4 shadow-2xl"
        >
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 flex items-center justify-center text-white">
              <Lock className="w-4 h-4" />
            </div>
            <div>
              <h1 className="font-semibold text-white">Agent Bond</h1>
              <p className="text-xs text-slate-400">Private Control Center</p>
            </div>
          </div>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Enter Web Auth Token / PIN"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
            autoFocus
          />
          {loginError && <div className="text-xs text-rose-400">{loginError}</div>}
          <button
            type="submit"
            className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 py-2.5 text-sm font-medium text-white transition"
          >
            Unlock Control Center
          </button>
        </form>
      </div>
    );
  }

  const navItems: Array<{ id: ScreenId; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number }> = [
    {
      id: 'home',
      label: 'Home',
      icon: Home,
      badge: (status?.counts.pendingApprovals ?? 0) + (status?.counts.overnightPending ?? 0),
    },
    { id: 'groups', label: 'Groups', icon: Users, badge: status?.counts.activeGroups },
    { id: 'rules', label: 'Rules', icon: Shield },
    { id: 'schedules', label: 'Schedules', icon: CalendarClock },
    { id: 'brain', label: 'Brain', icon: Brain },
    { id: 'records', label: 'System', icon: FolderKanban },
  ];

  const isPaused = status?.control.masterPaused ?? false;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex">
      {/* Desktop Left Sidebar */}
      <aside className="hidden md:flex md:flex-col w-60 shrink-0 border-r border-slate-200 dark:border-slate-800/80 bg-white dark:bg-slate-900/50 p-4 justify-between">
        <div className="space-y-6">
          <div className="px-2">
            <div className="text-base font-bold tracking-tight flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-indigo-500" />
              Agent Bond
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-400 font-semibold">
                v2
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">Personal AI Ops Desk</p>
          </div>

          <nav className="space-y-1">
            {navItems.map((item) => (
              <button
                key={item.id}
                onClick={() => setScreen(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-medium transition ${
                  screen === item.id
                    ? 'bg-indigo-600/15 text-indigo-500 dark:text-indigo-400'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <item.icon className="w-4 h-4" />
                  {item.label}
                </span>
                {item.badge ? (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400">
                    {item.badge}
                  </span>
                ) : null}
              </button>
            ))}
          </nav>
        </div>

        <div className="space-y-2.5 pt-4 border-t border-slate-200 dark:border-slate-800 text-xs">
          <div className="flex items-center justify-between px-2 text-slate-400">
            <span className="flex items-center gap-1.5">
              <Smartphone className="w-3.5 h-3.5" /> Hand-Off
            </span>
            <select
              value={status?.control.controlSurfaceMode ?? 'auto'}
              onChange={(e) => void cycleHandOff(e.target.value as ControlSurfaceMode)}
              className="rounded-lg bg-slate-100 dark:bg-slate-800 px-2 py-1 text-[11px] text-slate-700 dark:text-slate-200"
            >
              <option value="auto">Auto</option>
              <option value="force_self_chat">Self-Chat</option>
              <option value="web_only">Web Only</option>
            </select>
          </div>
          <div className="px-2 text-[11px] text-slate-400">
            Active surface:{' '}
            <b className="text-slate-600 dark:text-slate-200">
              {status?.control.activeControlSurface === 'web' ? 'Web App' : 'WhatsApp Self-Chat'}
            </b>
          </div>
        </div>
      </aside>

      {/* Main Content Column */}
      <div className="flex-1 flex flex-col min-w-0 pb-16 md:pb-0">
        {/* Top Calm Control Bar */}
        <header className="sticky top-0 z-10 backdrop-blur-md bg-white/80 dark:bg-slate-950/80 border-b border-slate-200 dark:border-slate-800/80 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {/* 1-Button Master Kill Switch */}
            <button
              onClick={() => void toggleMasterPause()}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition shadow-xs ${
                isPaused
                  ? 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white'
              }`}
            >
              {isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              {isPaused ? 'PAUSED (Live, Not Working) — Click to Resume' : 'ACTIVE — Pause All'}
            </button>

            <span className="hidden sm:inline-flex items-center gap-1.5 text-xs text-slate-400">
              <span
                className={`w-2 h-2 rounded-full ${
                  status?.whatsapp.status === 'connected' ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              WA: {status?.whatsapp.status ?? 'connecting'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleSync()}
              disabled={syncing}
              title="Sync newly joined or created WhatsApp groups & contacts"
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 px-3 py-1.5 text-xs font-medium transition"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-indigo-400 ${syncing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Sync</span>
            </button>

            <button
              onClick={() => setDark((d) => !d)}
              className="p-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Toggle Dark / Light Theme"
            >
              {dark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
            </button>
          </div>
        </header>

        {/* Active Screen */}
        <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6">
          {status && screen === 'home' && (
            <HomeScreen
              status={status}
              groups={groups}
              contacts={contacts}
              approvals={approvals}
              overnight={overnight}
              restricted={restricted}
              onRefresh={() => void loadAll()}
              onToast={showToast}
            />
          )}
          {screen === 'groups' && (
            <GroupsScreen
              groups={groups}
              contacts={contacts}
              dms={dms}
              onRefresh={() => void loadAll()}
              onSync={handleSync}
              syncing={syncing}
              onToast={showToast}
            />
          )}
          {status && screen === 'rules' && (
            <RulesScreen
              control={status.control}
              rules={permissions}
              groups={groups}
              legacyRules={legacyRules}
              onRefresh={() => void loadAll()}
              onToast={showToast}
            />
          )}
          {screen === 'schedules' && (
            <SchedulesScreen
              jobs={jobs}
              groups={groups}
              onRefresh={() => void loadAll()}
              onToast={showToast}
            />
          )}
          {screen === 'brain' && <BrainScreen onToast={showToast} />}
          {status && screen === 'records' && (
            <RecordsScreen
              status={status}
              groups={groups}
              onRefresh={() => void loadAll()}
              onToast={showToast}
            />
          )}
        </main>
      </div>

      {/* Mobile Bottom Tab Bar */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-20 border-t border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-md grid grid-cols-6">
        {navItems.map((item) => (
          <button
            key={item.id}
            onClick={() => setScreen(item.id)}
            className={`py-2.5 flex flex-col items-center gap-0.5 text-[10px] font-medium ${
              screen === item.id ? 'text-indigo-400' : 'text-slate-500'
            }`}
          >
            <item.icon className="w-4 h-4" />
            {item.label}
          </button>
        ))}
      </nav>

      {/* Calm Toast Notification */}
      {toast && (
        <div className="fixed bottom-20 md:bottom-6 right-4 z-50 rounded-xl bg-slate-900 dark:bg-indigo-600 text-white px-4 py-2.5 text-xs font-medium shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
};
