import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Bot, CalendarClock, Lock, MessageSquare, Users } from 'lucide-react';
import { apiFetch } from './api';
import { AgentScreen } from './screens/AgentScreen';
import { ChatScreen } from './screens/ChatScreen';
import { GroupsPage } from './screens/GroupsPage';
import { NeedsMeScreen } from './screens/NeedsMeScreen';
import { SchedulesPage } from './screens/SchedulesPage';
import type { StatusPayload, SyncedGroup } from './types';
import { Button, GroupDot } from './ui';

type Route =
  | { screen: 'chat'; group: string | null }
  | { screen: 'needs' }
  | { screen: 'groups'; focus: string | null }
  | { screen: 'schedules' }
  | { screen: 'agent' };

function parseHash(hash: string): Route {
  const [screen, arg] = hash.replace(/^#\/?/, '').split('/');
  if (screen === 'needs') return { screen: 'needs' };
  if (screen === 'groups') return { screen: 'groups', focus: arg ? decodeURIComponent(arg) : null };
  if (screen === 'schedules') return { screen: 'schedules' };
  // Old #/settings/* links land on their new homes.
  if (screen === 'agent' || screen === 'settings') {
    if (arg === 'groups') return { screen: 'groups', focus: null };
    if (arg === 'schedules') return { screen: 'schedules' };
    return { screen: 'agent' };
  }
  return { screen: 'chat', group: arg ? decodeURIComponent(arg) : null };
}

function routeToHash(r: Route): string {
  if (r.screen === 'needs') return '#/needs';
  if (r.screen === 'groups') return r.focus ? `#/groups/${encodeURIComponent(r.focus)}` : '#/groups';
  if (r.screen === 'schedules') return '#/schedules';
  if (r.screen === 'agent') return '#/agent';
  return r.group ? `#/chat/${encodeURIComponent(r.group)}` : '#/chat';
}

/** One plain sentence for "is the agent working right now?" */
function agentState(status: StatusPayload | null): { tone: string; label: string } {
  const wa = status?.whatsapp.status ?? 'connecting';
  const paused = status?.control.masterPaused ?? false;
  const conn = status?.whatsapp.connection;
  if (status?.whatsapp.enabled === false) return { tone: 'bg-zinc-400', label: 'WhatsApp switched off' };
  if (wa === 'connected') {
    if (conn?.health === 'broken_link') return { tone: 'bg-rose-600', label: "WhatsApp can't read your messages — re-link on the Agent page" };
    if (conn?.health === 'not_receiving') return { tone: 'bg-amber-500', label: 'WhatsApp connected but nothing is arriving — reconnect on the Agent page' };
    return paused
      ? { tone: 'bg-zinc-400', label: 'Paused · WhatsApp working' }
      : { tone: 'bg-green-600', label: 'Working · WhatsApp receiving' };
  }
  if (wa === 'reconnecting')
    return {
      tone: 'bg-amber-500 animate-pulse',
      label: `Reconnecting to WhatsApp${conn?.reconnectAttempts ? ` (try ${conn.reconnectAttempts})` : ''}…`,
    };
  if (wa === 'connecting') return { tone: 'bg-amber-500 animate-pulse', label: 'Connecting to WhatsApp…' };
  if (wa === 'qr_ready') return { tone: 'bg-orange-600', label: 'Scan the QR code on the Agent page' };
  if (wa === 'logged_out') return { tone: 'bg-rose-600', label: 'WhatsApp logged out — relink' };
  return { tone: 'bg-rose-600', label: 'WhatsApp offline' };
}

export const App: React.FC = () => {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [loginError, setLoginError] = useState(() =>
    new URLSearchParams(window.location.search).get('login') === 'expired'
      ? 'That sign-in link was already used or expired. Run “bond open” again.'
      : ''
  );
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [groups, setGroups] = useState<SyncedGroup[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [prefill, setPrefill] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3500);
  }, []);

  const navigate = useCallback((r: Route) => {
    const hash = routeToHash(r);
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute(r);
  }, []);

  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const loadCore = useCallback(async () => {
    try {
      const [st, g] = await Promise.all([
        apiFetch<StatusPayload>('/api/status'),
        apiFetch<{ syncedGroups: SyncedGroup[] }>('/api/groups?synced=1'),
      ]);
      setStatus(st);
      setGroups(g.syncedGroups ?? []);
      setAuthed(true);
    } catch (err) {
      if (err instanceof Error && err.message === 'UNAUTHORIZED') setAuthed(false);
    }
  }, []);

  const refreshAll = useCallback(() => {
    void loadCore();
    setRefreshKey((k) => k + 1);
  }, [loadCore]);

  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  // Live updates: server events -> one coalesced refresh; 30s poll as a safety net.
  useEffect(() => {
    if (!authed) return;
    let timer: number | null = null;
    const schedule = () => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        refreshAll();
      }, 300);
    };
    const es = new EventSource('/api/events');
    es.onopen = schedule;
    es.onmessage = (ev: MessageEvent<string>) => {
      let type = '';
      try {
        type = (JSON.parse(ev.data) as { type?: string }).type ?? '';
      } catch {
        // ignore
      }
      const notify = (title: string, body: string) => {
        showToast(body);
        if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
          new Notification(title, { body });
        }
      };
      if (type === 'approval_created') notify('Agent Bond: approval needed', 'A reply is waiting for your OK — see Needs me');
      if (type === 'permission_created') notify('Agent Bond: permission needed', 'The agent wants to use a tool — see Needs me');
      schedule();
    };
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {});
    }
    const poll = window.setInterval(() => {
      if (!document.hidden) refreshAll();
    }, 30_000);
    const onVis = () => {
      if (!document.hidden) refreshAll();
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      es.close();
      if (timer !== null) window.clearTimeout(timer);
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [authed, refreshAll, showToast]);

  const needsCount =
    (status?.counts.pendingApprovals ?? 0) +
    (status?.counts.pendingPermissions ?? 0) +
    (status?.counts.missedMessages ?? 0) +
    (status?.whatsapp.status === 'qr_ready' || status?.whatsapp.status === 'logged_out' ? 1 : 0);

  useEffect(() => {
    document.title = needsCount > 0 ? `(${needsCount}) Agent Bond` : 'Agent Bond';
  }, [needsCount]);

  async function togglePause() {
    if (!status) return;
    const next = !status.control.masterPaused;
    await apiFetch('/api/control', { method: 'POST', body: { masterPaused: next } });
    showToast(next ? 'Agent paused — it will read but not reply' : 'Agent is working again');
    refreshAll();
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError('');
    try {
      await apiFetch('/api/login', { method: 'POST', body: { token: tokenInput.trim() } });
      setTokenInput('');
      if (window.location.search) window.history.replaceState(null, '', `/${window.location.hash}`);
      await loadCore();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Login failed');
    }
  }

  if (authed === null) {
    return <div className="flex min-h-screen items-center justify-center text-sm text-zinc-500">Loading Agent Bond…</div>;
  }

  if (!authed) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <form onSubmit={handleLogin} className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-[10px] bg-zinc-900 text-white">
              <Lock className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h1 className="m-0 text-base font-semibold">Agent Bond</h1>
              <p className="m-0 text-xs text-zinc-500">Enter your access token</p>
            </div>
          </div>
          <label htmlFor="token" className="sr-only">
            Access token
          </label>
          <input
            id="token"
            type="password"
            autoFocus
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Access token"
            className="h-11 rounded-[10px] border border-stone-300 px-3 text-[15px] outline-none focus:border-teal-700"
          />
          {loginError && <p className="m-0 text-sm text-rose-700">{loginError}</p>}
          <Button type="submit" variant="dark" className="h-11">
            Sign in
          </Button>
          <p className="m-0 border-t border-stone-100 pt-3 text-[13px] leading-relaxed text-zinc-600">
            Easier: on the computer running Agent Bond, run <code className="rounded bg-stone-100 px-1.5 py-0.5 text-[12px]">bond open</code>
            . For your phone, run <code className="rounded bg-stone-100 px-1.5 py-0.5 text-[12px]">bond phone</code> and scan the code.
          </p>
        </form>
      </div>
    );
  }

  const state = agentState(status);
  const activeGroups = groups.filter((g) => g.isActive);
  const chatGroup = route.screen === 'chat' ? route.group : null;

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* Sidebar (desktop) */}
      <nav
        aria-label="Main"
        className="hidden w-[264px] flex-none flex-col gap-6 overflow-y-auto border-r border-stone-200 bg-white px-3.5 py-5 md:flex"
      >
        <div className="flex items-center gap-2.5 px-2">
          <div className="flex h-[30px] w-[30px] items-center justify-center rounded-[9px] bg-zinc-900 text-sm font-bold text-white">B</div>
          <div className="text-base font-semibold">Agent Bond</div>
        </div>

        <div className="flex flex-col gap-0.5">
          <NavItem
            active={route.screen === 'chat'}
            onClick={() => navigate({ screen: 'chat', group: null })}
            icon={<MessageSquare className="h-[18px] w-[18px] text-teal-700" aria-hidden="true" />}
            label="Chat"
          />
          <NavItem
            active={route.screen === 'needs'}
            activeClass="bg-orange-50"
            onClick={() => navigate({ screen: 'needs' })}
            icon={<Bell className="h-[18px] w-[18px] text-orange-700" aria-hidden="true" />}
            label="Needs me"
            badge={needsCount}
          />
          <NavItem
            active={route.screen === 'groups'}
            onClick={() => navigate({ screen: 'groups', focus: null })}
            icon={<Users className="h-[18px] w-[18px] text-zinc-600" aria-hidden="true" />}
            label="Groups"
          />
          <NavItem
            active={route.screen === 'schedules'}
            onClick={() => navigate({ screen: 'schedules' })}
            icon={<CalendarClock className="h-[18px] w-[18px] text-zinc-600" aria-hidden="true" />}
            label="Schedules"
          />
          <NavItem
            active={route.screen === 'agent'}
            onClick={() => navigate({ screen: 'agent' })}
            icon={<Bot className="h-[18px] w-[18px] text-zinc-600" aria-hidden="true" />}
            label="Agent"
          />
        </div>

        <div className="flex flex-col gap-0.5">
          <div className="px-2.5 pb-1.5 text-xs font-semibold tracking-wide text-zinc-500">CHATS</div>
          {activeGroups.length === 0 && (
            <button
              type="button"
              onClick={() => navigate({ screen: 'groups', focus: null })}
              className="rounded-[10px] px-2.5 py-2 text-left text-[13px] text-teal-700 hover:bg-stone-100"
            >
              Switch on your first group →
            </button>
          )}
          {activeGroups.map((g) => (
            <button
              key={g.jid}
              type="button"
              onClick={() => navigate({ screen: 'chat', group: chatGroup === g.jid ? null : g.jid })}
              aria-pressed={chatGroup === g.jid}
              className={`flex items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left text-sm transition hover:bg-stone-100 ${
                chatGroup === g.jid ? 'bg-stone-100 font-semibold' : ''
              }`}
            >
              <GroupDot jid={g.jid} muted={g.isPaused} />
              <span className="flex-1 truncate">{g.subject}</span>
              {g.isPaused && <span className="text-xs text-zinc-500">paused</span>}
            </button>
          ))}
        </div>

        <div className="mt-auto flex flex-col gap-2.5">
          <div className="flex flex-col gap-2 rounded-xl border border-stone-200 p-3">
            <div className="flex items-center gap-2 text-[13px] font-semibold">
              <span aria-hidden="true" className={`h-2 w-2 flex-none rounded-full ${state.tone}`} />
              {state.label}
            </div>
            <Button onClick={() => void togglePause()} className="h-9 w-full">
              {status?.control.masterPaused ? 'Resume the agent' : 'Pause the agent'}
            </Button>
          </div>
        </div>
      </nav>

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile status bar */}
        <div className="flex items-center justify-between gap-2 border-b border-stone-200 bg-white px-4 py-2.5 md:hidden">
          <div className="flex items-center gap-2 text-[13px] font-semibold">
            <span aria-hidden="true" className={`h-2 w-2 rounded-full ${state.tone}`} />
            {state.label}
          </div>
          <Button className="h-8 px-3 text-[13px]" onClick={() => void togglePause()}>
            {status?.control.masterPaused ? 'Resume' : 'Pause'}
          </Button>
        </div>

        <main className="min-h-0 flex-1">
          {route.screen === 'chat' && (
            <ChatScreen
              groups={groups}
              groupFilter={route.group}
              onGroupFilter={(jid) => navigate({ screen: 'chat', group: jid })}
              onManageGroup={(jid) => navigate({ screen: 'groups', focus: jid })}
              refreshKey={refreshKey}
              prefill={prefill}
              onPrefillUsed={() => setPrefill(null)}
              onToast={showToast}
              onChanged={refreshAll}
            />
          )}
          {route.screen === 'needs' && (
            <NeedsMeScreen
              status={status}
              groups={groups}
              refreshKey={refreshKey}
              onToast={showToast}
              onChanged={refreshAll}
              onOpenAgent={() => navigate({ screen: 'agent' })}
            />
          )}
          {route.screen === 'groups' && (
            <GroupsPage
              groups={groups}
              status={status}
              focusJid={route.focus}
              onOpenChat={(jid) => navigate({ screen: 'chat', group: jid })}
              onToast={showToast}
              onChanged={refreshAll}
            />
          )}
          {route.screen === 'schedules' && (
            <SchedulesPage groups={groups} refreshKey={refreshKey} onToast={showToast} onChanged={refreshAll} />
          )}
          {route.screen === 'agent' && (
            <AgentScreen refreshKey={refreshKey} onToast={showToast} onChanged={refreshAll} />
          )}
        </main>

        {/* Mobile bottom nav */}
        <nav aria-label="Main" className="grid grid-cols-5 border-t border-stone-200 bg-white md:hidden">
          <MobileTab active={route.screen === 'chat'} onClick={() => navigate({ screen: 'chat', group: null })} label="Chat">
            <MessageSquare className="h-5 w-5" aria-hidden="true" />
          </MobileTab>
          <MobileTab active={route.screen === 'needs'} onClick={() => navigate({ screen: 'needs' })} label="Needs me" badge={needsCount}>
            <Bell className="h-5 w-5" aria-hidden="true" />
          </MobileTab>
          <MobileTab active={route.screen === 'groups'} onClick={() => navigate({ screen: 'groups', focus: null })} label="Groups">
            <Users className="h-5 w-5" aria-hidden="true" />
          </MobileTab>
          <MobileTab active={route.screen === 'schedules'} onClick={() => navigate({ screen: 'schedules' })} label="Schedules">
            <CalendarClock className="h-5 w-5" aria-hidden="true" />
          </MobileTab>
          <MobileTab
            active={route.screen === 'agent'}
            onClick={() => navigate({ screen: 'agent' })}
            label="Agent"
          >
            <Bot className="h-5 w-5" aria-hidden="true" />
          </MobileTab>
        </nav>
      </div>

      {toast && (
        <div
          role="status"
          className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-xl bg-zinc-900 px-4 py-2.5 text-sm text-white shadow-lg md:bottom-6"
        >
          {toast}
        </div>
      )}
    </div>
  );
};

const NavItem: React.FC<{
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badge?: number;
  activeClass?: string;
}> = ({ active, onClick, icon, label, badge, activeClass = 'bg-teal-50/70' }) => (
  <button
    type="button"
    onClick={onClick}
    aria-current={active ? 'page' : undefined}
    className={`flex items-center gap-2.5 rounded-[10px] px-2.5 py-2.5 text-left text-sm transition ${
      active ? `${activeClass} font-semibold text-zinc-900` : 'font-medium text-zinc-700 hover:bg-stone-100'
    }`}
  >
    {icon}
    <span className="flex-1">{label}</span>
    {badge ? (
      <span className="rounded-full bg-orange-700 px-2 py-0.5 text-xs font-semibold text-white">{badge}</span>
    ) : null}
  </button>
);

const MobileTab: React.FC<{
  active: boolean;
  onClick: () => void;
  label: string;
  badge?: number;
  children: React.ReactNode;
}> = ({ active, onClick, label, badge, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-current={active ? 'page' : undefined}
    className={`relative flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${
      active ? 'font-semibold text-zinc-900' : 'text-zinc-500'
    }`}
  >
    {children}
    {label}
    {badge ? (
      <span className="absolute right-[calc(50%-22px)] top-1.5 rounded-full bg-orange-700 px-1.5 text-[10px] font-semibold text-white">
        {badge}
      </span>
    ) : null}
  </button>
);
