import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, MessageSquare, RefreshCw, Search } from 'lucide-react';
import { apiFetch } from '../api';
import type { StatusPayload, SyncedGroup } from '../types';
import { replyRuleText } from '../types';
import { Button, Switch, groupColor, initials, timeAgo, toMs } from '../ui';

interface Props {
  groups: SyncedGroup[];
  /** The Bond Desk group, if one is chosen. */
  deskJid: string | null;
  status: StatusPayload | null;
  focusJid: string | null;
  onOpenChat: (jid: string) => void;
  onToast: (msg: string) => void;
  onChanged: () => void;
}

type Show = 'active' | 'all';

export const GroupsPage: React.FC<Props> = ({ groups, deskJid, status, focusJid, onOpenChat, onToast, onChanged }) => {
  const [q, setQ] = useState('');
  const [show, setShow] = useState<Show>(() => (groups.some((g) => g.isActive) ? 'active' : 'all'));
  const [open, setOpen] = useState<string | null>(focusJid);
  const [syncing, setSyncing] = useState(false);
  const [deskHelp, setDeskHelp] = useState<string | null>(null);
  const focusRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (focusJid) {
      setOpen(focusJid);
      requestAnimationFrame(() => focusRef.current?.scrollIntoView({ block: 'center' }));
    }
  }, [focusJid]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return groups
      .filter((g) => (needle ? true : show === 'all' || g.isActive || g.jid === focusJid || g.jid === deskJid))
      .filter((g) => !needle || g.subject.toLowerCase().includes(needle) || g.handle.toLowerCase().includes(needle))
      .sort(
        (a, b) =>
          Number(b.jid === deskJid) - Number(a.jid === deskJid) || Number(b.isActive) - Number(a.isActive) || a.subject.localeCompare(b.subject)
      );
  }, [groups, q, show, focusJid, deskJid]);

  async function setDesk(g: SyncedGroup | null) {
    if (g && g.participantCount > 1) {
      setDeskHelp(g.jid);
      return;
    }
    if (g?.isActive && !window.confirm(`Use “${g.subject}” as your Bond Desk? Bond will stop treating it as a team group.`)) return;
    setDeskHelp(null);
    try {
      await apiFetch('/api/whatsapp/desk', { method: 'POST', body: { jid: g?.jid ?? null } });
      onToast(g ? `“${g.subject}” is your Bond Desk — just type there, no # needed` : 'Bond Desk off — use # in your self-chat again');
      onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not change the Bond Desk');
    }
  }

  const activeCount = groups.filter((g) => g.isActive).length;

  async function update(g: SyncedGroup, patch: Partial<SyncedGroup>, msg?: string) {
    try {
      await apiFetch('/api/groups/config', { method: 'POST', body: { jid: g.jid, ...patch } });
      if (msg) onToast(msg);
      onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update the group');
    }
  }

  async function sync() {
    setSyncing(true);
    try {
      const r = await apiFetch<{ groupsSynced: number }>('/api/sync', { method: 'POST' });
      onToast(`Found ${r.groupsSynced} groups on WhatsApp`);
      onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Refresh failed');
    }
    setSyncing(false);
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[860px] flex-col gap-5 px-4 pb-16 pt-8 sm:px-8">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="m-0 text-[26px] font-bold tracking-tight">Groups</h1>
            <p className="m-0 mt-1 text-[15px] text-zinc-600">
              Switch a group on and Agent Bond starts reading it. {activeCount} of {groups.length} on.
            </p>
            {!deskJid && (
              <p className="m-0 mt-1 text-[13px] text-zinc-500">
                Tip: search for a group with only you in it and tap <b>Use as Bond Desk</b> — then you can talk to Bond there without
                typing #.
              </p>
            )}
          </div>
          <Button onClick={() => void sync()} disabled={syncing || status?.whatsapp.status !== 'connected'}>
            <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            {syncing ? 'Refreshing…' : 'Refresh from WhatsApp'}
          </Button>
        </div>

        <div className="sticky top-0 z-10 -mx-1 flex flex-wrap items-center gap-2 bg-[#F7F7F5] px-1 py-2">
          <div className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full border border-stone-300 bg-white px-4 focus-within:border-zinc-400">
            <Search className="h-4 w-4 flex-none text-zinc-500" aria-hidden="true" />
            <label htmlFor="group-search" className="sr-only">
              Search groups
            </label>
            <input
              id="group-search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`Search ${groups.length} groups`}
              className="min-w-0 flex-1 bg-transparent text-[15px] outline-none"
            />
          </div>
          {!q && (
            <div role="radiogroup" aria-label="Show" className="inline-flex rounded-full bg-stone-200/70 p-0.5 text-[13px]">
              {(
                [
                  ['active', `On (${activeCount})`],
                  ['all', 'All'],
                ] as Array<[Show, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={show === id}
                  onClick={() => setShow(id)}
                  className={`h-9 rounded-full px-4 ${show === id ? 'bg-white font-semibold shadow-sm' : 'text-zinc-600'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {list.length === 0 ? (
          <div className="rounded-xl border border-dashed border-stone-300 px-4 py-10 text-center text-sm text-zinc-500">
            {q ? `No group matches “${q}”.` : 'No groups are on yet — choose “All” and switch one on.'}
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-stone-100 overflow-hidden rounded-2xl border border-stone-200 bg-white p-0">
            {list.slice(0, 200).map((g) => {
              const c = groupColor(g.jid);
              const isDesk = g.jid === deskJid;
              const expanded = open === g.jid && !isDesk;
              if (isDesk) {
                return (
                  <li key={g.jid} ref={g.jid === focusJid ? focusRef : undefined}>
                    <div className="flex items-center gap-3 bg-teal-50/60 px-4 py-3">
                      <div
                        aria-hidden="true"
                        className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-teal-700 text-[13px] font-semibold text-white"
                      >
                        {initials(g.subject)}
                      </div>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-semibold">{g.subject}</span>
                        <span className="block truncate text-[13px] text-teal-800">
                          Your Bond Desk · everything you send here goes to Bond
                          {g.participantCount > 1 && ` · ⚠️ ${g.participantCount} members — remove the others`}
                        </span>
                      </span>
                      <Button variant="ghost" onClick={() => void setDesk(null)}>
                        Stop using
                      </Button>
                    </div>
                  </li>
                );
              }
              return (
                <li key={g.jid} ref={g.jid === focusJid ? focusRef : undefined}>
                  <div className="flex items-center gap-3 px-4 py-3">
                    <div
                      aria-hidden="true"
                      className="flex h-10 w-10 flex-none items-center justify-center rounded-full text-[13px] font-semibold"
                      style={{ background: g.isActive ? c.bg : '#F4F4F5', color: g.isActive ? c.fg : '#71717A' }}
                    >
                      {initials(g.subject)}
                    </div>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : g.jid)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className="min-w-0 flex-1">
                        <span className={`block truncate text-[15px] ${g.isActive ? 'font-semibold' : 'text-zinc-800'}`}>{g.subject}</span>
                        <span className="block truncate text-[13px] text-zinc-500">
                          @{g.handle} · {g.participantCount} members
                          {g.isActive && ` · ${replyRuleText(g)}`}
                        </span>
                      </span>
                      {g.isActive && (
                        <ChevronDown className={`h-4 w-4 flex-none text-zinc-400 transition ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
                      )}
                    </button>
                    <Button variant="ghost" onClick={() => void setDesk(g)}>
                      Use as Bond Desk
                    </Button>
                    <Switch
                      label={`Agent in ${g.subject}`}
                      checked={g.isActive}
                      onChange={(on) => {
                        if (on) setOpen(g.jid);
                        void update(g, { isActive: on }, on ? `Agent is now reading ${g.subject}` : `Agent stopped reading ${g.subject}`);
                      }}
                    />
                  </div>
                  {deskHelp === g.jid && (
                    <div role="alert" className="flex items-start gap-3 border-t border-amber-100 bg-amber-50 px-4 py-3 text-[13px] text-amber-900 sm:pl-[68px]">
                      <p className="m-0 flex-1">
                        “{g.subject}” has {g.participantCount} members, and they would all see Bond’s private replies to you (invoices,
                        emails, the allow / decline buttons). To use it as your Bond Desk, remove the other members on your phone (Group info
                        → tap a member → Remove), click <b>Refresh from WhatsApp</b>, then tap <b>Use as Bond Desk</b> again. Or make a new
                        one from the Agent page with <b>Create “Bond Desk” for me</b>.
                      </p>
                      <Button variant="ghost" onClick={() => setDeskHelp(null)}>
                        OK
                      </Button>
                    </div>
                  )}
                  {g.isActive && expanded && <GroupDetails group={g} onUpdate={update} onOpenChat={onOpenChat} />}
                </li>
              );
            })}
          </ul>
        )}
        {list.length > 200 && <p className="m-0 text-center text-[13px] text-zinc-500">Showing 200 of {list.length} — search to narrow it down.</p>}
        {status?.whatsapp.lastDirectorySyncAt && (
          <p className="m-0 text-center text-xs text-zinc-500">Group list refreshed {timeAgo(toMs(status.whatsapp.lastDirectorySyncAt))}</p>
        )}
      </div>
    </div>
  );
};

const GroupDetails: React.FC<{
  group: SyncedGroup;
  onUpdate: (g: SyncedGroup, patch: Partial<SyncedGroup>, msg?: string) => Promise<void>;
  onOpenChat: (jid: string) => void;
}> = ({ group: g, onUpdate, onOpenChat }) => {
  const [handle, setHandle] = useState(g.handle);
  const [tone, setTone] = useState(g.toneInstructions);
  const [signature, setSignature] = useState(g.replySignature);
  const dirty = handle !== g.handle || tone !== g.toneInstructions || signature !== g.replySignature;

  const field = 'h-10 w-full rounded-[10px] border border-stone-300 bg-white px-3 text-sm outline-none focus:border-teal-700';
  return (
    <div className="flex flex-col gap-4 border-t border-stone-100 bg-stone-50/70 px-4 py-4 sm:pl-[68px]">
      <div className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <span className="text-sm">
            <span className="font-semibold text-zinc-700">Agent replies to members here</span>
            <span className="block text-[12px] text-zinc-500">
              {g.autoReply === false
                ? 'Read only: messages are saved and searchable, but nobody gets an answer, even when they tag you. Your own !bond and @group commands still work.'
                : 'Members get answers on their own, as set below.'}
            </span>
          </span>
          <Switch
            label={`Agent replies in ${g.subject}`}
            checked={g.autoReply !== false}
            onChange={(on) => void onUpdate(g, { autoReply: on }, on ? `The agent will reply in ${g.subject}` : `${g.subject} is now read only`)}
          />
        </div>
        <div className="flex items-start justify-between gap-3">
          <span className="text-sm">
            <span className="font-semibold text-zinc-700">Team can ask with #bond</span>
            <span className="block text-[12px] text-zinc-500">
              Internal groups only. Anyone here who writes “#bond …” gets a quick, read-only answer from the business Gmail, Sheets and
              Stripe, labelled “🤖 Bond:”. They can read everything in those accounts.
            </span>
          </span>
          <Switch
            label={`#bond look-ups in ${g.subject}`}
            checked={Boolean(g.lookup)}
            onChange={(on) => void onUpdate(g, { lookup: on }, on ? `#bond is on in ${g.subject}` : `#bond is off in ${g.subject}`)}
          />
        </div>
      </div>

      {g.autoReply !== false && (
      <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1.5 text-[13px] font-semibold text-zinc-700">When should the agent reply?</legend>
        {(
          [
            ['mention_only', 'Only when someone @mentions or replies to it', 'Quiet — best for busy groups'],
            ['all_work', 'Whenever a message looks like work for it', 'Proactive — best for small team groups'],
          ] as const
        ).map(([id, label, hint]) => (
          <label key={id} className="flex cursor-pointer items-start gap-2.5 text-sm">
            <input
              type="radio"
              name={`mode-${g.jid}`}
              checked={g.triggerMode === id}
              onChange={() => void onUpdate(g, { triggerMode: id }, 'Saved')}
              className="mt-1 accent-teal-700"
            />
            <span>
              {label}
              <span className="block text-[12px] text-zinc-500">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-[13px] font-semibold text-zinc-700">
          Short name (for @ in chat)
          <input value={handle} onChange={(e) => setHandle(e.target.value.replace(/\s+/g, '-'))} className={field} />
        </label>
        <label className="flex flex-col gap-1 text-[13px] font-semibold text-zinc-700">
          Sign replies with <span className="font-normal text-zinc-500">(optional)</span>
          <input value={signature} onChange={(e) => setSignature(e.target.value)} placeholder="— Bond" className={field} />
        </label>
      </div>
      <label className="flex flex-col gap-1 text-[13px] font-semibold text-zinc-700">
        Anything special about this group? <span className="font-normal text-zinc-500">(tone, language, who's who)</span>
        <textarea
          value={tone}
          onChange={(e) => setTone(e.target.value)}
          rows={2}
          placeholder="e.g. Reply in Telugu-English mix. Ravi is the accountant."
          className="w-full rounded-[10px] border border-stone-300 bg-white px-3 py-2 text-sm outline-none focus:border-teal-700"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={!dirty || !handle.trim()}
          onClick={() => void onUpdate(g, { handle: handle.trim(), toneInstructions: tone, replySignature: signature }, 'Saved')}
        >
          Save
        </Button>
        <Button onClick={() => void onUpdate(g, { isPaused: !g.isPaused }, g.isPaused ? 'Resumed' : 'Paused — reads but does not reply')}>
          {g.isPaused ? 'Resume replies' : 'Pause replies'}
        </Button>
        <Button variant="ghost" onClick={() => onOpenChat(g.jid)}>
          <MessageSquare className="h-4 w-4" aria-hidden="true" /> Open chat
        </Button>
      </div>
    </div>
  );
};
