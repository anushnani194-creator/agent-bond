import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  FileText,
  Loader2,
  Lock,
  Paperclip,
  Pause,
  Play,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import { apiFetch, fileUrl, uploadFile, type UploadedFile } from '../api';
import { PermissionCard } from '../PermissionCard';
import type { ApprovalView, FeedMessage, FeedPayload, OwnerChatEntry, PermissionRequestView, SyncedGroup } from '../types';
import { Avatar, Button, GroupChip, GroupDot, dayLabel, formatTime, groupColor, initials, toMs } from '../ui';

type Filter = 'all' | 'asked' | 'agent' | 'docs';

interface Props {
  groups: SyncedGroup[];
  groupFilter: string | null;
  onGroupFilter: (jid: string | null) => void;
  onManageGroup: (jid: string | null) => void;
  refreshKey: number;
  prefill: string | null;
  onPrefillUsed: () => void;
  onToast: (msg: string) => void;
  onChanged: () => void;
}

type TimelineItem =
  | { kind: 'msg'; key: string; at: number; msg: FeedMessage }
  | { kind: 'quiet'; key: string; at: number; groupJid: string; msgs: FeedMessage[] }
  | { kind: 'owner'; key: string; at: number; entry: OwnerChatEntry; pending?: boolean }
  | { kind: 'agentchat'; key: string; at: number; entry: OwnerChatEntry }
  | { kind: 'approval'; key: string; at: number; approval: ApprovalView }
  | { kind: 'permission'; key: string; at: number; request: PermissionRequestView };

const isQuiet = (m: FeedMessage) => m.role === 'member' && (m.taskStatus === null || m.taskStatus === 'ignored');
const isOutgoing = (m: FeedMessage) => m.role === 'agent' || m.role === 'owner';

/** Per-sender name color inside group bubbles (like a group chat), readable on white. */
const SENDER_COLORS = ['#0F766E', '#1D4ED8', '#7C3AED', '#B45309', '#BE123C', '#0E7490', '#4D7C0F', '#9333EA'];
function senderColor(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 33 + name.charCodeAt(i)) >>> 0;
  return SENDER_COLORS[h % SENDER_COLORS.length];
}

/** Bare long-number @mentions (WhatsApp internal ids) read badly; show them as a neutral tag. */
function prettyBody(text: string): string {
  return text.replace(/@\d{10,}/g, '@mention').trim();
}

export const ChatScreen: React.FC<Props> = ({
  groups,
  groupFilter,
  onGroupFilter,
  onManageGroup,
  refreshKey,
  prefill,
  onPrefillUsed,
  onToast,
  onChanged,
}) => {
  const [feed, setFeed] = useState<FeedPayload | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [pendingOwner, setPendingOwner] = useState<OwnerChatEntry | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const groupMap = useMemo(() => new Map(groups.map((g) => [g.jid, g])), [groups]);
  const activeGroup = groupFilter ? groupMap.get(groupFilter) ?? null : null;
  const showGroupTags = !groupFilter;

  const load = useCallback(async () => {
    const qs = groupFilter ? `?groupJid=${encodeURIComponent(groupFilter)}` : '';
    try {
      setFeed(await apiFetch<FeedPayload>(`/api/feed${qs}`));
    } catch {
      // keep the last good feed on transient errors
    }
  }, [groupFilter]);

  useEffect(() => {
    setFeed(null);
    setSearch('');
    setSearchOpen(false);
  }, [groupFilter]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    stickToBottom.current = true;
  }, [groupFilter, filter]);

  const approvalsById = useMemo(() => new Map((feed?.approvals ?? []).map((a) => [a.id, a])), [feed]);
  const permissionsById = useMemo(() => new Map((feed?.permissions ?? []).map((p) => [p.id, p])), [feed]);

  const items = useMemo<TimelineItem[]>(() => {
    if (!feed) return [];
    const q = search.trim().toLowerCase();
    const searching = q.length > 0;
    const raw: TimelineItem[] = [];
    for (const m of feed.messages) {
      if (filter === 'asked' && !(m.role === 'agent' || (m.role === 'member' && m.taskStatus && m.taskStatus !== 'ignored'))) continue;
      if (filter === 'agent' && m.role !== 'agent') continue;
      if (filter === 'docs' && !m.hasAttachment) continue;
      if (searching && !`${m.body} ${m.transcript ?? ''} ${m.senderName} ${m.attachmentName ?? ''}`.toLowerCase().includes(q)) continue;
      raw.push({ kind: 'msg', key: `m${m.id}`, at: m.timestampMs, msg: m });
    }
    if ((filter === 'all' || filter === 'agent') && !searching) {
      for (const e of feed.ownerChat) {
        if (filter === 'agent' && e.role !== 'agent') continue;
        raw.push(
          e.role === 'owner'
            ? { kind: 'owner', key: `o${e.id}`, at: e.createdMs, entry: e }
            : { kind: 'agentchat', key: `a${e.id}`, at: e.createdMs, entry: e }
        );
      }
    }
    if (filter === 'all' && !searching) {
      for (const a of feed.approvals) {
        if (a.isPreview || a.status !== 'pending') continue;
        raw.push({ kind: 'approval', key: `p${a.id}`, at: toMs(a.createdAt), approval: a });
      }
      // Group work the agent paused to ask permission for (owner-chat ones sit under their message).
      for (const p of feed.permissions ?? []) {
        if (p.origin !== 'group' || p.status !== 'pending') continue;
        raw.push({ kind: 'permission', key: `r${p.id}`, at: toMs(p.createdAt), request: p });
      }
    }
    if (pendingOwner) raw.push({ kind: 'owner', key: 'pending', at: pendingOwner.createdMs, entry: pendingOwner, pending: true });
    raw.sort((x, y) => x.at - y.at);

    if (filter !== 'all' || searching) return raw;
    const out: TimelineItem[] = [];
    let run: FeedMessage[] = [];
    const flush = () => {
      if (run.length >= 2) out.push({ kind: 'quiet', key: `q${run[0].id}`, at: run[0].timestampMs, groupJid: run[0].groupJid, msgs: run });
      else if (run.length === 1) out.push({ kind: 'msg', key: `m${run[0].id}`, at: run[0].timestampMs, msg: run[0] });
      run = [];
    };
    for (const it of raw) {
      if (it.kind === 'msg' && isQuiet(it.msg) && (run.length === 0 || run[0].groupJid === it.msg.groupJid)) {
        run.push(it.msg);
        continue;
      }
      flush();
      if (it.kind === 'msg' && isQuiet(it.msg)) {
        run.push(it.msg);
        continue;
      }
      out.push(it);
    }
    flush();
    return out;
  }, [feed, filter, pendingOwner, search]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [items, feed?.processingGroups]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  async function send(text: string, files: UploadedFile[] = []) {
    setPendingOwner({
      id: -1,
      role: 'owner',
      text: text || 'Have a look at this file.',
      meta: files.length ? { attachments: files.map((f) => ({ name: f.name, mime: f.mime, size: f.size })) } : null,
      createdMs: Date.now(),
    });
    stickToBottom.current = true;
    try {
      await apiFetch('/api/command', { method: 'POST', body: { text, attachments: files.map((f) => f.token) } });
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not send');
    } finally {
      setPendingOwner(null);
      await load();
      onChanged();
    }
  }

  async function resolveApproval(id: number, action: 'approve_send' | 'reject', editedReply?: string) {
    try {
      await apiFetch(`/api/approvals/${id}/resolve`, { method: 'POST', body: { action, editedReply } });
      onToast(action === 'approve_send' ? 'Sent to the group' : 'Discarded');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    await load();
    onChanged();
  }

  async function toggleGroupPause() {
    if (!activeGroup) return;
    await apiFetch('/api/groups/config', { method: 'POST', body: { jid: activeGroup.jid, isPaused: !activeGroup.isPaused } });
    onToast(activeGroup.isPaused ? `Agent is replying in ${activeGroup.subject} again` : `Agent paused in ${activeGroup.subject}`);
    onChanged();
  }

  const activeGroups = groups.filter((g) => g.isActive);
  const busyHere = (feed?.processingGroups ?? []).filter((jid) => !groupFilter || jid === groupFilter);

  // Bubble grouping: the first message of a run from the same sender shows the name + tail.
  const continuation = new Set<string>();
  {
    let prev: { who: string; at: number; group: string } | null = null;
    for (const it of items) {
      if (it.kind === 'msg') {
        const who = isOutgoing(it.msg) ? `out:${it.msg.role}` : `in:${it.msg.senderName}`;
        if (prev && prev.who === who && prev.group === it.msg.groupJid && it.at - prev.at < 5 * 60_000) continuation.add(it.key);
        prev = { who, at: it.at, group: it.msg.groupJid };
      } else {
        prev = null;
      }
    }
  }

  let lastDay = '';

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ---------- Header ---------- */}
      <header className="flex h-16 flex-none items-center gap-3 border-b border-stone-200 bg-white px-3 sm:px-5">
        {activeGroup ? (
          <>
            <button
              type="button"
              aria-label="Back to all chats"
              onClick={() => onGroupFilter(null)}
              className="flex h-9 w-9 flex-none items-center justify-center rounded-full text-zinc-600 hover:bg-stone-100"
            >
              <ArrowLeft className="h-5 w-5" aria-hidden="true" />
            </button>
            <div
              aria-hidden="true"
              className="flex h-10 w-10 flex-none items-center justify-center rounded-full text-sm font-semibold"
              style={{ background: groupColor(activeGroup.jid).bg, color: groupColor(activeGroup.jid).fg }}
            >
              {initials(activeGroup.subject)}
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="m-0 truncate text-[16px] font-semibold leading-tight">{activeGroup.subject}</h1>
              <p className="m-0 truncate text-[13px] text-zinc-500">
                {busyHere.length > 0 ? (
                  <span className="font-medium text-teal-700">Agent Bond is typing…</span>
                ) : (
                  <>
                    {activeGroup.participantCount} members ·{' '}
                    {!activeGroup.isActive
                      ? 'agent not watching'
                      : activeGroup.isPaused
                        ? 'agent paused here'
                        : activeGroup.triggerMode === 'mention_only'
                          ? 'agent answers when @mentioned'
                          : 'agent answers work messages'}
                  </>
                )}
              </p>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-none -space-x-2" aria-hidden="true">
              {activeGroups.slice(0, 3).map((g) => (
                <div
                  key={g.jid}
                  className="flex h-9 w-9 items-center justify-center rounded-full border-2 border-white text-[11px] font-semibold"
                  style={{ background: groupColor(g.jid).bg, color: groupColor(g.jid).fg }}
                >
                  {initials(g.subject)}
                </div>
              ))}
              {activeGroups.length === 0 && (
                <div className="flex h-9 w-9 items-center justify-center rounded-full bg-zinc-900 text-sm font-bold text-white">B</div>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="m-0 truncate text-[16px] font-semibold leading-tight">All chats</h1>
              <p className="m-0 truncate text-[13px] text-zinc-500">
                {busyHere.length > 0 ? (
                  <span className="font-medium text-teal-700">Agent Bond is replying…</span>
                ) : (
                  `${activeGroups.length} active group${activeGroups.length === 1 ? '' : 's'} · everything in one place`
                )}
              </p>
            </div>
          </>
        )}

        {searchOpen ? (
          <div className="flex h-9 min-w-0 flex-[0_1_260px] items-center gap-2 rounded-full border border-stone-300 bg-white pl-3 pr-1">
            <Search className="h-4 w-4 flex-none text-zinc-500" aria-hidden="true" />
            <label htmlFor="chat-search" className="sr-only">
              Search messages
            </label>
            <input
              id="chat-search"
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearch('');
                  setSearchOpen(false);
                }
              }}
              placeholder="Search messages"
              className="min-w-0 flex-1 bg-transparent text-sm outline-none"
            />
            <button
              type="button"
              aria-label="Close search"
              onClick={() => {
                setSearch('');
                setSearchOpen(false);
              }}
              className="flex h-7 w-7 items-center justify-center rounded-full hover:bg-stone-100"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <IconButton label="Search messages" onClick={() => setSearchOpen(true)}>
            <Search className="h-[18px] w-[18px]" aria-hidden="true" />
          </IconButton>
        )}
        {activeGroup?.isActive && (
          <button
            type="button"
            onClick={() => void toggleGroupPause()}
            className={`hidden h-9 flex-none items-center gap-1.5 rounded-full px-3 text-[13px] font-medium sm:inline-flex ${
              activeGroup.isPaused ? 'bg-amber-50 text-amber-800 hover:bg-amber-100' : 'bg-stone-100 text-zinc-700 hover:bg-stone-200'
            }`}
          >
            {activeGroup.isPaused ? <Play className="h-3.5 w-3.5" aria-hidden="true" /> : <Pause className="h-3.5 w-3.5" aria-hidden="true" />}
            {activeGroup.isPaused ? 'Resume agent here' : 'Pause agent here'}
          </button>
        )}
        <IconButton label={activeGroup ? 'Group settings' : 'Manage groups'} onClick={() => onManageGroup(activeGroup?.jid ?? null)}>
          <Settings2 className="h-[18px] w-[18px]" aria-hidden="true" />
        </IconButton>
      </header>

      {/* Filter strip */}
      <div className="flex flex-none items-center gap-1.5 overflow-x-auto border-b border-stone-200 bg-white px-3 py-2 [scrollbar-width:none] sm:px-5">
        {(
          [
            ['all', 'All'],
            ['asked', 'Asked the agent'],
            ['agent', 'Agent replies'],
            ['docs', 'Files'],
          ] as Array<[Filter, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
            className={`h-7 flex-none rounded-full px-3 text-[13px] transition ${
              filter === id ? 'bg-teal-50 font-semibold text-teal-800' : 'text-zinc-600 hover:bg-stone-100'
            }`}
          >
            {label}
          </button>
        ))}
        {search && <span className="ml-auto flex-none text-xs text-zinc-500">{items.length} match{items.length === 1 ? '' : 'es'}</span>}
      </div>

      {/* ---------- Conversation ---------- */}
      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto bg-[#EFEBE4] px-3 pt-4 sm:px-6">
        <div className="mx-auto flex w-full max-w-[860px] flex-col pb-4">
          {!feed && <div className="py-20 text-center text-sm text-zinc-500">Loading conversation…</div>}
          {feed && items.length === 0 && (
            <div className="mx-auto mt-16 max-w-sm rounded-xl bg-white/80 px-5 py-4 text-center text-sm text-zinc-600 shadow-sm">
              {search ? (
                'No messages match your search.'
              ) : (
                <>
                  <b className="text-zinc-900">No messages yet.</b>
                  <br />
                  Group messages and everything Agent Bond does will appear here. Type <b>@</b> below to talk to a group.
                </>
              )}
            </div>
          )}
          {items.map((it) => {
            const d = dayLabel(it.at);
            const divider =
              d !== lastDay ? (
                <div key={`d-${it.key}`} className="my-3 flex justify-center">
                  <span className="rounded-lg bg-white px-3 py-1 text-xs font-medium text-zinc-600 shadow-sm">{d}</span>
                </div>
              ) : null;
            lastDay = d;
            const cont = continuation.has(it.key) && !divider;
            return (
              <React.Fragment key={it.key}>
                {divider}
                <div className={cont ? 'mt-0.5' : 'mt-2.5'}>{renderItem(it, cont)}</div>
              </React.Fragment>
            );
          })}
          {busyHere.map((jid) => (
            <div key={`busy-${jid}`} className="mt-2.5 flex justify-end">
              <div className="flex items-center gap-2 rounded-xl rounded-tr-sm bg-[#DCF3EC] px-3 py-2 text-[13px] text-teal-900 shadow-sm">
                <TypingDots />
                {showGroupTags ? `Agent Bond is typing in @${groupMap.get(jid)?.handle ?? 'group'}` : 'Agent Bond is typing…'}
              </div>
            </div>
          ))}
          {pendingOwner && (
            <div className="mt-2.5 flex items-center gap-2 text-[13px] text-zinc-600">
              <Avatar name="Agent Bond" kind="agent" />
              <span className="flex items-center gap-2 rounded-xl bg-white px-3 py-2 shadow-sm">
                <TypingDots /> Thinking…
              </span>
            </div>
          )}
        </div>
      </div>

      <Composer
        groups={groups}
        activeGroup={activeGroup}
        prefill={prefill}
        onPrefillUsed={onPrefillUsed}
        busy={pendingOwner !== null}
        onSend={send}
      />
    </div>
  );

  function renderItem(it: TimelineItem, cont: boolean): React.ReactNode {
    switch (it.kind) {
      case 'msg':
        return <Bubble msg={it.msg} groupMap={groupMap} showGroup={showGroupTags} cont={cont} onGroup={onGroupFilter} />;
      case 'quiet': {
        const open = expanded.has(it.key);
        return (
          <div className="flex flex-col">
            <div className="my-1 flex justify-center">
              <button
                type="button"
                aria-expanded={open}
                onClick={() =>
                  setExpanded((prev) => {
                    const next = new Set(prev);
                    if (open) next.delete(it.key);
                    else next.add(it.key);
                    return next;
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-white/85 px-3 py-1.5 text-xs text-zinc-600 shadow-sm hover:bg-white"
              >
                {open ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
                {it.msgs.length} messages{showGroupTags ? ` in @${groupMap.get(it.groupJid)?.handle ?? 'group'}` : ''} — read, no reply needed
              </button>
            </div>
            {open &&
              it.msgs.map((m, i) => (
                <div key={m.id} className={i === 0 ? 'mt-1' : 'mt-0.5'}>
                  <Bubble
                    msg={m}
                    groupMap={groupMap}
                    showGroup={showGroupTags}
                    cont={i > 0 && it.msgs[i - 1].senderName === m.senderName}
                    onGroup={onGroupFilter}
                  />
                </div>
              ))}
          </div>
        );
      }
      case 'owner':
        return (
          <div className="flex justify-end">
            <div className={`max-w-[80%] rounded-xl rounded-tr-sm bg-zinc-900 px-3 pb-1.5 pt-2 text-white shadow-sm ${it.pending ? 'opacity-70' : ''}`}>
              <div className="mb-0.5 flex items-center gap-1 text-[11px] font-medium text-zinc-400">
                <Lock className="h-3 w-3" aria-hidden="true" /> To Agent Bond · {it.entry.meta?.source === 'whatsapp' ? 'from WhatsApp' : 'only you see this'}
              </div>
              {it.entry.meta?.attachments?.length ? <FileChips dark files={it.entry.meta.attachments} /> : null}
              <div className="whitespace-pre-wrap break-words text-[15px] leading-snug">
                <OwnerText text={it.entry.text} />
              </div>
              <div className="mt-0.5 text-right text-[11px] text-zinc-400">{formatTime(it.at)}</div>
            </div>
          </div>
        );
      case 'agentchat': {
        const approval = it.entry.meta?.approvalId ? approvalsById.get(it.entry.meta.approvalId) : undefined;
        const permission = it.entry.meta?.permissionRequestId ? permissionsById.get(it.entry.meta.permissionRequestId) : undefined;
        return (
          <div className="flex max-w-[88%] gap-2">
            <Avatar name="Agent Bond" kind="agent" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div
                className={`self-start rounded-xl rounded-tl-sm px-3 pb-1.5 pt-2 shadow-sm ${
                  it.entry.meta?.ok === false ? 'bg-amber-50 text-amber-900' : 'bg-white'
                }`}
              >
                <div className="mb-0.5 flex items-center gap-1 text-[11px] font-medium text-zinc-500">
                  <Lock className="h-3 w-3" aria-hidden="true" /> Agent Bond · {it.entry.meta?.source === 'whatsapp' ? 'answered on WhatsApp' : 'private'}
                </div>
                <div className="whitespace-pre-wrap break-words text-[15px] leading-snug">{it.entry.text}</div>
                {it.entry.meta?.files?.length ? (
                  <FileChips files={it.entry.meta.files.map((f) => ({ name: f.split('/').pop() ?? f, mime: '', size: 0, ref: `ws:${f}` }))} />
                ) : null}
                <div className="mt-0.5 text-right text-[11px] text-zinc-500">{formatTime(it.at)}</div>
              </div>
              {approval && <DraftCard approval={approval} groupMap={groupMap} onResolve={resolveApproval} />}
              {permission && (
                <div className="max-w-[560px]">
                  <PermissionCard
                    request={permission}
                    compact
                    onDone={(msg) => {
                      onToast(msg);
                      void load();
                      onChanged();
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        );
      }
      case 'approval':
        return <NeedsOkCard approval={it.approval} groupMap={groupMap} onResolve={resolveApproval} />;
      case 'permission':
        return (
          <div className="mx-auto w-full max-w-[600px]">
            <PermissionCard
              request={it.request}
              onDone={(msg) => {
                onToast(msg);
                void load();
                onChanged();
              }}
            />
          </div>
        );
    }
  }
};

const IconButton: React.FC<{ label: string; onClick: () => void; children: React.ReactNode }> = ({ label, onClick, children }) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    onClick={onClick}
    className="flex h-10 w-10 flex-none items-center justify-center rounded-full text-zinc-600 hover:bg-stone-100"
  >
    {children}
  </button>
);

const TypingDots: React.FC = () => (
  <span className="inline-flex gap-0.5" aria-hidden="true">
    {[0, 150, 300].map((d) => (
      <span key={d} className="h-1.5 w-1.5 animate-bounce rounded-full bg-current opacity-60" style={{ animationDelay: `${d}ms` }} />
    ))}
  </span>
);

const OwnerText: React.FC<{ text: string }> = ({ text }) => {
  const parts = text.split(/(@[\w.-]+)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('@') ? (
          <span key={i} className="font-semibold text-teal-300">
            {p}
          </span>
        ) : (
          <React.Fragment key={i}>{p}</React.Fragment>
        )
      )}
    </>
  );
};

/** One group-chat bubble: others on the left (white), your number (you + agent) on the right (green). */
const Bubble: React.FC<{
  msg: FeedMessage;
  groupMap: Map<string, SyncedGroup>;
  showGroup: boolean;
  cont: boolean;
  onGroup: (jid: string) => void;
}> = ({ msg, groupMap, showGroup, cont, onGroup }) => {
  const out = isOutgoing(msg);
  const text = prettyBody(msg.body || (msg.transcript ? `🎙 ${msg.transcript}` : msg.hasAttachment ? '' : `[${msg.mediaType}]`));
  const name = msg.role === 'agent' ? 'Agent Bond' : msg.role === 'owner' ? 'You' : msg.senderName;
  const tail = cont ? '' : out ? 'rounded-tr-sm' : 'rounded-tl-sm';
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[80%] rounded-xl px-3 pb-1.5 pt-1.5 shadow-[0_1px_0.5px_rgba(0,0,0,0.13)] sm:max-w-[65%] ${tail} ${
          out ? 'bg-[#DCF3EC]' : 'bg-white'
        }`}
      >
        {(!cont || showGroup) && (
          <div className="mb-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {!cont && (
              <span className="text-[13px] font-semibold" style={{ color: out ? '#0F5F57' : senderColor(msg.senderName) }}>
                {name}
              </span>
            )}
            {showGroup && (
              <button
                type="button"
                onClick={() => onGroup(msg.groupJid)}
                className="text-[12px] font-medium hover:underline"
                style={{ color: groupColor(msg.groupJid).fg }}
                title={`Open ${groupMap.get(msg.groupJid)?.subject ?? 'group'}`}
              >
                @{groupMap.get(msg.groupJid)?.handle ?? 'group'}
              </button>
            )}
          </div>
        )}
        {msg.hasAttachment && (
          <a
            href={`/api/attachments/${msg.id}`}
            target="_blank"
            rel="noreferrer"
            className={`mb-1 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-zinc-800 no-underline ${
              out ? 'bg-teal-100/60' : 'bg-stone-100'
            }`}
          >
            <FileText className="h-6 w-6 flex-none text-red-700" aria-hidden="true" />
            <span className="min-w-0 truncate font-medium">{msg.attachmentName ?? 'Attachment'}</span>
          </a>
        )}
        <div className="flex flex-wrap items-end justify-end gap-x-2">
          {text && <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[15px] leading-snug text-zinc-900">{text}</div>}
          <span className="ml-auto flex flex-none translate-y-0.5 items-center gap-1 text-[11px] text-zinc-500">
            {msg.role === 'member' && msg.taskStatus === 'awaiting_approval' && (
              <span className="rounded bg-orange-100 px-1 font-medium text-orange-800">waiting for you</span>
            )}
            {formatTime(msg.timestampMs)}
            {out && <CheckCheck className="h-3.5 w-3.5 text-sky-600" aria-label="Delivered" />}
          </span>
        </div>
      </div>
    </div>
  );
};

/** The agent's proposed message for an @group command: Send / Edit / Discard. */
const DraftCard: React.FC<{
  approval: ApprovalView;
  groupMap: Map<string, SyncedGroup>;
  onResolve: (id: number, action: 'approve_send' | 'reject', edited?: string) => Promise<void>;
}> = ({ approval, groupMap, onResolve }) => {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(approval.draftReply);
  const [busy, setBusy] = useState(false);
  const g = groupMap.get(approval.groupJid);
  const pending = approval.status === 'pending';

  const act = async (action: 'approve_send' | 'reject') => {
    setBusy(true);
    await onResolve(approval.id, action, action === 'approve_send' && text !== approval.draftReply ? text : undefined);
    setBusy(false);
    setEditing(false);
  };

  return (
    <div className="overflow-hidden rounded-xl border border-stone-200 bg-white shadow-sm">
      <div className="flex items-center gap-2 border-b border-stone-100 px-3.5 py-2 text-xs text-zinc-600">
        <GroupDot jid={approval.groupJid} />
        Draft for <b className="font-semibold text-zinc-800">{g?.subject ?? approval.groupSubject}</b>
      </div>
      {editing ? (
        <div className="p-3">
          <label htmlFor={`draft-${approval.id}`} className="sr-only">
            Edit message
          </label>
          <textarea
            id={`draft-${approval.id}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={Math.min(10, Math.max(3, text.split('\n').length + 1))}
            className="w-full resize-y rounded-[10px] border border-stone-300 px-3 py-2 text-[15px] leading-relaxed outline-none focus:border-teal-700"
          />
        </div>
      ) : (
        <div className="whitespace-pre-wrap px-3.5 py-3 text-[15px] leading-relaxed">
          {(pending ? text : approval.finalReply ?? text) || <span className="text-zinc-500">(empty draft)</span>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-stone-100 bg-stone-50 px-3.5 py-2.5">
        {pending ? (
          <>
            <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void act('approve_send')}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              Send to group
            </Button>
            <Button onClick={() => setEditing((v) => !v)} disabled={busy}>
              {editing ? 'Done editing' : 'Edit'}
            </Button>
            <Button variant="ghost" onClick={() => void act('reject')} disabled={busy}>
              Discard
            </Button>
          </>
        ) : approval.status === 'approved_sent' ? (
          <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-teal-800">
            <Check className="h-4 w-4" aria-hidden="true" /> Sent to the group
          </span>
        ) : (
          <span className="text-[13px] text-zinc-500">Discarded — nothing was sent</span>
        )}
      </div>
    </div>
  );
};

/** A reply the agent held for approval, shown inline where it happened. */
const NeedsOkCard: React.FC<{
  approval: ApprovalView;
  groupMap: Map<string, SyncedGroup>;
  onResolve: (id: number, action: 'approve_send' | 'reject', edited?: string) => Promise<void>;
}> = ({ approval, groupMap, onResolve }) => {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(approval.draftReply);
  const [busy, setBusy] = useState(false);
  const reasons = parseReasons(approval.reasonsJson);
  const act = async (action: 'approve_send' | 'reject') => {
    setBusy(true);
    await onResolve(approval.id, action, action === 'approve_send' && text !== approval.draftReply ? text : undefined);
    setBusy(false);
  };
  return (
    <div className="mx-auto flex w-full max-w-[600px] flex-col gap-2 rounded-xl border border-orange-200 bg-orange-50 px-3.5 py-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <AlertCircle className="h-4 w-4 text-orange-700" aria-hidden="true" />
        <b className="font-semibold text-orange-900">Needs your OK</b>
        <span className="text-zinc-600">{approval.senderName} in</span>
        <GroupChip jid={approval.groupJid} groups={groupMap} />
      </div>
      {approval.messageBody && (
        <div className="border-l-[3px] border-orange-300 pl-3 text-sm text-zinc-700">{prettyBody(approval.messageBody)}</div>
      )}
      {editing ? (
        <>
          <label htmlFor={`nok-${approval.id}`} className="text-xs font-semibold text-zinc-600">
            Agent's draft
          </label>
          <textarea
            id={`nok-${approval.id}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            className="w-full resize-y rounded-[10px] border border-stone-300 bg-white px-3 py-2 text-[15px] leading-relaxed outline-none focus:border-teal-700"
          />
        </>
      ) : (
        <div className="text-sm leading-relaxed text-zinc-800">
          <span className="text-zinc-500">Draft: </span>“{text || '(no reply)'}”
        </div>
      )}
      {reasons && <div className="text-[13px] text-orange-900">Held because: {reasons}</div>}
      <div className="flex flex-wrap gap-2">
        <Button variant="dark" disabled={busy || !text.trim()} onClick={() => void act('approve_send')}>
          Approve &amp; send
        </Button>
        <Button onClick={() => setEditing((v) => !v)} disabled={busy}>
          {editing ? 'Done editing' : 'Edit draft'}
        </Button>
        <Button variant="ghost" onClick={() => void act('reject')} disabled={busy}>
          Don't reply
        </Button>
      </div>
    </div>
  );
};

export function parseReasons(json: string): string {
  try {
    const list = JSON.parse(json) as string[];
    return list
      .filter((r) => !/^Warnings:/i.test(r))
      .map((r) => r.replace(/^Low confidence \((\d+)% < (\d+)%\)$/, "I'm only $1% sure (you asked for $2%)"))
      .join(' · ');
  } catch {
    return '';
  }
}

interface PickItem {
  key: string;
  insert: string;
  label: string;
  hint: string;
  jid?: string;
  kind: 'group' | 'person';
  muted?: boolean;
}

type SendMode = 'agent' | 'me';

interface PendingFile {
  id: string;
  name: string;
  size: number;
  status: 'uploading' | 'ready' | 'error';
  uploaded?: UploadedFile;
  error?: string;
}

const formatSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Files on a chat message: photos as thumbnails, everything else as a chip to open/download. */
const FileChips: React.FC<{ files: Array<{ name: string; mime: string; size: number; ref?: string }>; dark?: boolean }> = ({ files, dark }) => (
  <div className="my-1 flex flex-wrap gap-1.5">
    {files.map((f, i) =>
      f.ref && /^image\//.test(f.mime) ? (
        <a key={i} href={fileUrl(f.ref)} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg">
          <img src={fileUrl(f.ref)} alt={f.name} className="max-h-48 max-w-[240px] object-cover" />
        </a>
      ) : (
        <a
          key={i}
          href={f.ref ? fileUrl(f.ref, true) : undefined}
          className={`inline-flex max-w-[280px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] ${
            dark ? 'bg-white/10 text-white hover:bg-white/20' : 'border border-stone-200 bg-stone-50 text-zinc-800 hover:bg-stone-100'
          }`}
        >
          <Paperclip className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
          <span className="truncate">{f.name}</span>
          {f.size > 0 && <span className={`flex-none text-[11px] ${dark ? 'text-zinc-400' : 'text-zinc-500'}`}>{formatSize(f.size)}</span>}
        </a>
      )
    )}
  </div>
);

const Composer: React.FC<{
  groups: SyncedGroup[];
  activeGroup: SyncedGroup | null;
  prefill: string | null;
  onPrefillUsed: () => void;
  busy: boolean;
  onSend: (text: string, files?: UploadedFile[]) => Promise<void>;
}> = ({ groups, activeGroup, prefill, onPrefillUsed, busy, onSend }) => {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploading = files.some((f) => f.status === 'uploading');
  const ready = files.filter((f) => f.status === 'ready' && f.uploaded).map((f) => f.uploaded!);

  const addFiles = (list: FileList | File[] | null) => {
    if (!list || activeGroup) return;
    for (const file of Array.from(list)) {
      const id = `${file.name}-${file.size}-${Date.now()}-${Math.random()}`;
      setFiles((prev) => [...prev, { id, name: file.name, size: file.size, status: 'uploading' }]);
      uploadFile(file)
        .then((uploaded) => setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'ready', uploaded } : f))))
        .catch((err) =>
          setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'error', error: err instanceof Error ? err.message : 'Upload failed' } : f)))
        );
    }
  };
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [mode, setMode] = useState<SendMode>('agent');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (prefill !== null) {
      setText(prefill);
      onPrefillUsed();
      requestAnimationFrame(() => {
        const el = ref.current;
        if (el) {
          el.focus();
          el.setSelectionRange(prefill.length, prefill.length);
          setCaret(prefill.length);
        }
      });
    }
  }, [prefill, onPrefillUsed]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [text]);

  const mention = useMemo(() => {
    const before = text.slice(0, caret);
    const m = /(^|\s)@([\w.-]*)$/.exec(before);
    return m ? { query: m[2].toLowerCase(), start: before.length - m[2].length - 1 } : null;
  }, [text, caret]);

  useEffect(() => {
    setDismissed(false);
    setHighlight(0);
  }, [mention?.query]);

  const options = useMemo<PickItem[]>(() => {
    if (!mention) return [];
    const q = mention.query;
    const groupItems = groups
      .filter((g) => !q || g.handle.toLowerCase().includes(q) || g.subject.toLowerCase().includes(q))
      .sort((a, b) => Number(b.isActive) - Number(a.isActive))
      .slice(0, 6)
      .map<PickItem>((g) => ({
        key: `g-${g.jid}`,
        insert: `@${g.handle}`,
        label: `@${g.handle}`,
        hint: g.isActive ? `${g.subject} · ${g.participantCount}` : `${g.subject} · inactive`,
        jid: g.jid,
        kind: 'group',
        muted: !g.isActive,
      }));
    return groupItems;
  }, [mention, groups]);

  const pickerOpen = !!mention && !dismissed && options.length > 0;

  const pick = (item: PickItem) => {
    if (!mention) return;
    const next = `${text.slice(0, mention.start)}${item.insert} ${text.slice(caret)}`;
    const pos = mention.start + item.insert.length + 1;
    setText(next);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
        setCaret(pos);
      }
    });
  };

  const submit = async () => {
    let value = text.trim();
    if ((!value && ready.length === 0) || busy || uploading) return;
    if (ready.length > 0 && !activeGroup) {
      const sent = ready;
      setText('');
      setCaret(0);
      setFiles([]);
      await onSend(value, sent);
      return;
    }
    if (!value) return;
    // Inside a group: plain text is about THIS group. "Agent drafts it" -> agent writes it; "Send as me" -> exact text.
    if (activeGroup && !value.startsWith('@')) {
      value = mode === 'me' ? `@${activeGroup.handle} exact: ${value}` : `@${activeGroup.handle} ${value}`;
    }
    setText('');
    setCaret(0);
    await onSend(value);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (pickerOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlight((h) => (h + 1) % options.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlight((h) => (h - 1 + options.length) % options.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(options[highlight]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const groupOpts = options.filter((o) => o.kind === 'group');
  const placeholder = activeGroup
    ? mode === 'me'
      ? `Message ${activeGroup.subject} as yourself`
      : `Tell the agent what to say in ${activeGroup.subject}`
    : 'Ask the agent anything, or type @ to talk to a group';

  return (
    <div className="flex-none border-t border-stone-200 bg-[#F6F4F0] px-3 pb-3 pt-2 sm:px-6">
      <div className="relative mx-auto w-full max-w-[860px]">
        {pickerOpen && (
          <div
            id="mention-list"
            role="listbox"
            aria-label="Pick a group"
            className="absolute bottom-full left-0 z-20 mb-2 flex max-h-80 w-[min(380px,100%)] flex-col gap-0.5 overflow-y-auto rounded-[14px] border border-stone-200 bg-white p-1.5 shadow-[0_12px_32px_rgba(24,24,27,0.12)]"
          >
            {groupOpts.length > 0 && <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold text-zinc-500">GROUPS</div>}
            {groupOpts.map((o) => renderOption(o, options.indexOf(o)))}
          </div>
        )}
        {activeGroup && (
          <div role="radiogroup" aria-label="How to send" className="mb-2 inline-flex rounded-full bg-stone-200/70 p-0.5 text-[12px]">
            {(
              [
                ['agent', 'Agent drafts it'],
                ['me', 'Send as me'],
              ] as Array<[SendMode, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={mode === id}
                onClick={() => setMode(id)}
                className={`h-7 rounded-full px-3 transition ${mode === id ? 'bg-white font-semibold text-zinc-900 shadow-sm' : 'text-zinc-600'}`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {files.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {files.map((f) => (
              <span
                key={f.id}
                title={f.error ?? f.uploaded?.note ?? undefined}
                className={`inline-flex max-w-[260px] items-center gap-1.5 rounded-full border py-1 pl-2.5 pr-1 text-[13px] ${
                  f.status === 'error' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-stone-200 bg-white'
                }`}
              >
                {f.status === 'uploading' ? (
                  <Loader2 className="h-3.5 w-3.5 flex-none animate-spin text-zinc-500" aria-hidden="true" />
                ) : (
                  <Paperclip className="h-3.5 w-3.5 flex-none text-zinc-500" aria-hidden="true" />
                )}
                <span className="truncate">{f.name}</span>
                <span className="flex-none text-[11px] text-zinc-500">{f.status === 'error' ? 'failed' : formatSize(f.size)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${f.name}`}
                  onClick={() => setFiles((prev) => prev.filter((x) => x.id !== f.id))}
                  className="flex h-5 w-5 flex-none items-center justify-center rounded-full text-zinc-500 hover:bg-stone-200"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
        <div
          className="flex items-end gap-2"
          onDragOver={(e) => {
            if (activeGroup || !e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            if (activeGroup) return;
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
        >
          {!activeGroup && (
            <>
              <input
                ref={fileInput}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  addFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                aria-label="Attach files"
                title="Attach files — PDF, Excel, Word, photos, voice notes, videos…"
                onClick={() => fileInput.current?.click()}
                className="flex h-11 w-11 flex-none items-center justify-center rounded-full text-zinc-600 transition hover:bg-stone-200"
              >
                <Paperclip className="h-5 w-5" aria-hidden="true" />
              </button>
            </>
          )}
          <div
            className={`flex min-w-0 flex-1 items-end rounded-[22px] border bg-white px-4 py-2.5 focus-within:border-zinc-400 ${
              dragging ? 'border-teal-500 ring-2 ring-teal-200' : 'border-stone-300'
            }`}
          >
            <label htmlFor="composer" className="sr-only">
              Message
            </label>
            <textarea
              id="composer"
              ref={ref}
              rows={1}
              value={text}
              placeholder={placeholder}
              onChange={(e) => {
                setText(e.target.value);
                setCaret(e.target.selectionStart ?? e.target.value.length);
              }}
              onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
              onClick={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
              onKeyDown={onKeyDown}
              onPaste={(e) => {
                if (e.clipboardData.files.length > 0 && !activeGroup) {
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }
              }}
              role="combobox"
              aria-expanded={pickerOpen}
              aria-controls="mention-list"
              aria-autocomplete="list"
              className="max-h-[200px] w-full resize-none bg-transparent text-[15px] leading-normal text-zinc-900 outline-none placeholder:text-zinc-500"
            />
          </div>
          <button
            type="button"
            aria-label="Send"
            disabled={(!text.trim() && ready.length === 0) || busy || uploading}
            onClick={() => void submit()}
            className="flex h-11 w-11 flex-none items-center justify-center rounded-full bg-teal-700 text-white transition hover:bg-teal-800 disabled:bg-stone-300"
          >
            {busy ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> : <ArrowUp className="h-5 w-5" aria-hidden="true" />}
          </button>
        </div>
        <p className="m-0 mt-1.5 hidden text-[11px] text-zinc-500 sm:block">
          {activeGroup
            ? mode === 'me'
              ? 'Sent to the group exactly as typed.'
              : 'The agent writes the message — you review it before it goes out.'
            : '@group to talk to a group · no @ = a private question to the agent · 📎 or drop files to send them · Shift+Enter for a new line'}
        </p>
      </div>
    </div>
  );

  function renderOption(o: PickItem, idx: number) {
    return (
      <div
        key={o.key}
        role="option"
        aria-selected={idx === highlight}
        onMouseDown={(e) => {
          e.preventDefault();
          pick(o);
        }}
        onMouseEnter={() => setHighlight(idx)}
        className={`flex cursor-pointer items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-sm ${idx === highlight ? 'bg-teal-50' : ''}`}
      >
        <GroupDot jid={o.jid ?? o.key} muted={o.kind === 'group' ? o.muted : true} />
        <b className="max-w-[60%] flex-none truncate font-semibold">{o.label}</b>
        <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-500">{o.hint}</span>
      </div>
    );
  }
};
