import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Moon,
  Paperclip,
  Send,
  ShieldAlert,
  Sparkles,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import type {
  ApprovalItem,
  OvernightItem,
  RestrictedAlert,
  StatusPayload,
  SyncedContact,
  SyncedGroup,
} from '../types';

interface Props {
  status: StatusPayload;
  groups: SyncedGroup[];
  contacts: SyncedContact[];
  approvals: ApprovalItem[];
  overnight: OvernightItem[];
  restricted: RestrictedAlert[];
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

interface ChatEntry {
  id: string;
  role: 'owner' | 'bond';
  text: string;
  at: string;
}

export const HomeScreen: React.FC<Props> = ({
  status,
  groups,
  contacts,
  approvals,
  overnight,
  restricted,
  onRefresh,
  onToast,
}) => {
  const [cmdText, setCmdText] = useState('');
  const [cmdBusy, setCmdBusy] = useState(false);
  const [chatLog, setChatLog] = useState<ChatEntry[]>([]);
  const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});

  const activeGroups = useMemo(() => groups.filter((g) => g.isActive), [groups]);

  // Live @ autocomplete matching active groups + synced people
  const mentionSuggestions = useMemo(() => {
    const match = /(?:^|\s)@([^\s]*)$/.exec(cmdText);
    if (!match) return null;
    const q = match[1].toLowerCase();
    const matchedGroups = activeGroups
      .filter((g) => g.subject.toLowerCase().includes(q) || g.handle.toLowerCase().includes(q))
      .slice(0, 5);
    const matchedContacts = contacts
      .filter(
        (c) =>
          c.displayName.toLowerCase().includes(q) ||
          c.handle.toLowerCase().includes(q) ||
          c.phone.includes(q)
      )
      .slice(0, 5);
    if (matchedGroups.length === 0 && matchedContacts.length === 0) return null;
    return { groups: matchedGroups, contacts: matchedContacts };
  }, [cmdText, activeGroups, contacts]);

  function insertMention(handleOrName: string) {
    setCmdText((prev) => prev.replace(/(?:^|\s)@([^\s]*)$/, (m) => `${m.startsWith(' ') ? ' ' : ''}@${handleOrName} `));
  }

  async function submitCommand(e: React.FormEvent) {
    e.preventDefault();
    const text = cmdText.trim();
    if (!text || cmdBusy) return;
    setCmdBusy(true);
    setChatLog((prev) => [
      ...prev,
      { id: `o-${Date.now()}`, role: 'owner', text, at: new Date().toLocaleTimeString() },
    ]);
    setCmdText('');
    try {
      const res = await apiFetch<{ ok: boolean; replyText: string }>('/api/command', {
        method: 'POST',
        body: { text },
      });
      setChatLog((prev) => [
        ...prev,
        {
          id: `b-${Date.now()}`,
          role: 'bond',
          text: res.replyText || 'Done.',
          at: new Date().toLocaleTimeString(),
        },
      ]);
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatLog((prev) => [
        ...prev,
        { id: `e-${Date.now()}`, role: 'bond', text: `Error: ${msg}`, at: new Date().toLocaleTimeString() },
      ]);
    } finally {
      setCmdBusy(false);
    }
  }

  async function handleApproval(id: number, action: 'approve_send' | 'approve_silent' | 'reject') {
    try {
      const editedReply = replyDrafts[id];
      await apiFetch(`/api/approvals/${id}/resolve`, {
        method: 'POST',
        body: { action, editedReply },
      });
      onToast(
        action === 'approve_send'
          ? `Approved #${id} and sent reply`
          : action === 'approve_silent'
            ? `Approved #${id} silently`
            : `Rejected #${id}`
      );
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Action failed');
    }
  }

  async function handleOvernight(id: number, action: 'run' | 'dismiss') {
    await apiFetch(`/api/overnight/${id}/${action}`, { method: 'POST' });
    onToast(action === 'run' ? `Queued overnight item #${id}` : `Dismissed #${id}`);
    onRefresh();
  }

  async function handleRunAllOvernight() {
    const res = await apiFetch<{ ranCount: number }>('/api/overnight/run-all', { method: 'POST' });
    onToast(`Queued ${res.ranCount} overnight message(s)`);
    onRefresh();
  }

  async function handleAckRestricted(id: number) {
    await apiFetch(`/api/restricted/${id}/ack`, { method: 'POST' });
    onRefresh();
  }

  const groupNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of groups) m.set(g.jid, g.subject);
    return m;
  }, [groups]);

  return (
    <div className="space-y-6">
      {/* Daily Digest Calm KPI Row */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'Active Groups', value: status.counts.activeGroups, accent: 'text-emerald-400' },
          { label: 'Completed (24h)', value: status.digest.tasksCompleted, accent: 'text-indigo-400' },
          { label: 'Needs Review', value: status.counts.pendingApprovals, accent: 'text-amber-400' },
          { label: 'While You Slept', value: status.counts.overnightPending, accent: 'text-sky-400' },
          { label: 'Restricted Held', value: status.counts.restrictedUnacked, accent: 'text-rose-400' },
          { label: '1-Time DMs (24h)', value: status.digest.oneTimeDmsSent, accent: 'text-violet-400' },
        ].map((kpi) => (
          <div
            key={kpi.label}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-3.5"
          >
            <div className="text-xs text-slate-500 dark:text-slate-400">{kpi.label}</div>
            <div className={`text-2xl font-semibold mt-1 ${kpi.accent}`}>{kpi.value}</div>
          </div>
        ))}
      </div>

      {/* Owner Command Chat with Live @ Autocomplete */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-indigo-400" />
              Command Agent Bond
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Type <code className="text-indigo-400">@Group</code> to reply or post to an activated group,{' '}
              <code className="text-violet-400">@username</code> for a 1-time outbound DM, or ask across all active groups.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5 text-xs">
            {activeGroups.slice(0, 3).map((g) => (
              <button
                key={g.jid}
                type="button"
                onClick={() => setCmdText(`@${g.handle} respond to them on what they said`)}
                className="px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 hover:bg-indigo-500/20 text-slate-700 dark:text-slate-300 transition"
              >
                @{g.handle} respond
              </button>
            ))}
          </div>
        </div>

        {chatLog.length > 0 && (
          <div className="max-h-56 overflow-y-auto space-y-2.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 p-3 border border-slate-200 dark:border-slate-800">
            {chatLog.map((entry) => (
              <div
                key={entry.id}
                className={`flex flex-col ${entry.role === 'owner' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-xl px-3.5 py-2 text-sm whitespace-pre-wrap ${
                    entry.role === 'owner'
                      ? 'bg-indigo-600 text-white'
                      : 'bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {entry.text}
                </div>
                <span className="text-[10px] text-slate-400 mt-0.5">{entry.at}</span>
              </div>
            ))}
          </div>
        )}

        <div className="relative">
          {mentionSuggestions && (
            <div className="absolute bottom-full mb-2 left-0 right-0 z-20 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-2 grid sm:grid-cols-2 gap-2">
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-emerald-500 px-2 py-1 flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5" /> Activated Groups
                </div>
                {mentionSuggestions.groups.length === 0 ? (
                  <div className="text-xs text-slate-400 px-2 py-1">No matching active groups</div>
                ) : (
                  mentionSuggestions.groups.map((g) => (
                    <button
                      key={g.jid}
                      type="button"
                      onClick={() => insertMention(g.handle)}
                      className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-sm flex items-center justify-between"
                    >
                      <span className="truncate font-medium">{g.subject}</span>
                      <span className="text-xs text-slate-400 ml-2">@{g.handle}</span>
                    </button>
                  ))
                )}
              </div>
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-violet-400 px-2 py-1 flex items-center gap-1.5">
                  <UserCheck className="w-3.5 h-3.5" /> People (1-Time DM)
                </div>
                {mentionSuggestions.contacts.length === 0 ? (
                  <div className="text-xs text-slate-400 px-2 py-1">No matching people</div>
                ) : (
                  mentionSuggestions.contacts.map((c) => (
                    <button
                      key={c.jid}
                      type="button"
                      onClick={() => insertMention(c.handle)}
                      className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-sm flex items-center justify-between"
                    >
                      <span className="truncate font-medium">{c.displayName || c.phone}</span>
                      <span className="text-xs text-slate-400 ml-2">@{c.handle}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          <form onSubmit={submitCommand} className="flex gap-2">
            <input
              type="text"
              value={cmdText}
              onChange={(e) => setCmdText(e.target.value)}
              placeholder='Try "@Finance Ops respond to them" or "@rahul ask for the invoice PDF" or "/ask pending bills"'
              className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <button
              type="submit"
              disabled={cmdBusy || !cmdText.trim()}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-white transition"
            >
              <Send className="w-4 h-4" />
              {cmdBusy ? 'Running...' : 'Send'}
            </button>
          </form>
        </div>
      </section>

      {/* Restricted Alerts (Stayed 100% Silent in Group) */}
      {restricted.length > 0 && (
        <section className="rounded-2xl border border-rose-500/40 bg-rose-500/5 p-5 space-y-3">
          <div className="flex items-center gap-2 text-rose-400 font-semibold text-sm">
            <ShieldAlert className="w-4 h-4" />
            Restricted Topics Blocked Silently ({restricted.length})
          </div>
          <div className="space-y-2">
            {restricted.map((alert) => (
              <div
                key={alert.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white dark:bg-slate-900 border border-rose-500/20 p-3.5"
              >
                <div className="space-y-0.5 text-sm">
                  <div className="font-medium">
                    {groupNameMap.get(alert.groupJid) ?? alert.groupJid} ·{' '}
                    <span className="text-slate-400">{alert.senderName}</span>
                    <span className="ml-2 text-xs px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-400">
                      {alert.matchedRule}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">"{alert.excerpt}"</p>
                </div>
                <button
                  onClick={() => handleAckRestricted(alert.id)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700"
                >
                  Acknowledge
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* While You Slept (Overnight Inbox) */}
      {overnight.length > 0 && (
        <section className="rounded-2xl border border-sky-500/30 bg-sky-500/5 p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sky-400 font-semibold text-sm">
              <Moon className="w-4 h-4" />
              While You Slept ({overnight.length})
            </div>
            <button
              onClick={handleRunAllOvernight}
              className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium transition"
            >
              Run All
            </button>
          </div>
          <div className="space-y-2">
            {overnight.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5"
              >
                <div className="text-sm">
                  <div className="font-medium">
                    {groupNameMap.get(item.groupJid) ?? item.groupJid} ·{' '}
                    <span className="text-slate-400">{item.senderName}</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{item.preview}</p>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => handleOvernight(item.id, 'run')}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium"
                  >
                    Run
                  </button>
                  <button
                    onClick={() => handleOvernight(item.id, 'dismiss')}
                    className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Approval Inbox */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-400" />
            Approval Inbox ({approvals.length})
          </h2>
        </div>

        {approvals.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-800 p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            All clear — nothing waiting for your approval right now.
          </div>
        ) : (
          <div className="space-y-3">
            {approvals.map((a) => {
              let reasons: string[] = [];
              try {
                reasons = JSON.parse(a.reasonsJson) as string[];
              } catch {
                // ignore
              }
              const draftVal = replyDrafts[a.id] ?? a.draftReply;
              return (
                <div
                  key={a.id}
                  className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span className="text-amber-400">#{a.id}</span>
                      <span>{groupNameMap.get(a.groupJid) ?? a.groupJid}</span>
                      <span className="text-slate-400">from {a.senderName}</span>
                      {a.ownerRepliedInGroup && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-amber-500/15 text-amber-400">
                          <AlertTriangle className="w-3 h-3" /> You already replied in group
                        </span>
                      )}
                    </div>
                    <a
                      href={`/api/attachments/${a.messageId}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-indigo-400 hover:underline"
                    >
                      <Paperclip className="w-3.5 h-3.5" /> View attachment
                    </a>
                  </div>

                  {reasons.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {reasons.map((r, i) => (
                        <span
                          key={i}
                          className="text-xs px-2.5 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20"
                        >
                          {r}
                        </span>
                      ))}
                    </div>
                  )}

                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Draft WhatsApp reply (editable)</label>
                    <textarea
                      rows={3}
                      value={draftVal}
                      onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [a.id]: e.target.value }))}
                      className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-3 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={() => handleApproval(a.id, 'approve_send')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium"
                    >
                      <Check className="w-3.5 h-3.5" /> Approve &amp; Send
                    </button>
                    <button
                      onClick={() => handleApproval(a.id, 'approve_silent')}
                      className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium"
                    >
                      Approve Silently (No Reply)
                    </button>
                    <button
                      onClick={() => handleApproval(a.id, 'reject')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 text-xs font-medium"
                    >
                      <X className="w-3.5 h-3.5" /> Reject
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
