import React, { useState } from 'react';
import {
  CheckCircle2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Send,
  Upload,
  UserCheck,
  Users,
} from 'lucide-react';
import { apiFetch } from '../api';
import type { OneTimeDmLog, SyncedContact, SyncedGroup } from '../types';

interface Props {
  groups: SyncedGroup[];
  contacts: SyncedContact[];
  dms: OneTimeDmLog[];
  onRefresh: () => void;
  onSync: () => Promise<void>;
  syncing: boolean;
  onToast: (msg: string) => void;
}

export const GroupsScreen: React.FC<Props> = ({
  groups,
  contacts,
  dms,
  onRefresh,
  onSync,
  syncing,
  onToast,
}) => {
  const [tab, setTab] = useState<'groups' | 'people' | 'dms'>('groups');
  const [search, setSearch] = useState('');
  const [editingGroup, setEditingGroup] = useState<string | null>(null);
  const [importingGroup, setImportingGroup] = useState<string | null>(null);
  const [importText, setImportText] = useState('');
  const [importOwner, setImportOwner] = useState('');
  const [groupEdits, setGroupEdits] = useState<
    Record<
      string,
      {
        handle: string;
        toneInstructions: string;
        replySignature: string;
        retentionDays: number;
      }
    >
  >({});

  const filteredGroups = groups.filter(
    (g) =>
      g.subject.toLowerCase().includes(search.toLowerCase()) ||
      g.handle.toLowerCase().includes(search.toLowerCase())
  );
  const filteredContacts = contacts.filter(
    (c) =>
      c.displayName.toLowerCase().includes(search.toLowerCase()) ||
      c.handle.toLowerCase().includes(search.toLowerCase()) ||
      c.phone.includes(search)
  );

  async function updateGroup(jid: string, patch: Record<string, unknown>, toastMsg: string) {
    try {
      await apiFetch('/api/groups/config', { method: 'POST', body: { jid, ...patch } });
      onToast(toastMsg);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update failed');
    }
  }

  function startEdit(g: SyncedGroup) {
    setEditingGroup(editingGroup === g.jid ? null : g.jid);
    setGroupEdits((prev) => ({
      ...prev,
      [g.jid]: {
        handle: g.handle,
        toneInstructions: g.toneInstructions,
        replySignature: g.replySignature,
        retentionDays: g.retentionDays,
      },
    }));
  }

  async function handleImport(groupJid: string) {
    if (!importText.trim()) return;
    try {
      const res = await apiFetch<{ importedCount: number }>('/api/groups/import', {
        method: 'POST',
        body: { groupJid, content: importText, ownerDisplayName: importOwner || undefined },
      });
      onToast(`Imported ${res.importedCount} messages into isolated group memory!`);
      setImportText('');
      setImportingGroup(null);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Import failed');
    }
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setImportText(text);
  }

  async function updateContactHandle(c: SyncedContact, newHandle: string) {
    if (!newHandle.trim() || newHandle === c.handle) return;
    await apiFetch('/api/contacts/update', {
      method: 'POST',
      body: { jid: c.jid, handle: newHandle.trim() },
    });
    onToast(`Updated @${newHandle.trim()} for ${c.displayName || c.phone}`);
    onRefresh();
  }

  return (
    <div className="space-y-5">
      {/* Header + Prominent Live Sync Groups & Contacts Button */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Groups &amp; People Directory</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            All WhatsApp groups start Inactive. Activate the groups Agent Bond should work in — click Sync anytime you join or create a new group.
          </p>
        </div>
        <button
          onClick={() => void onSync()}
          disabled={syncing}
          className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition"
        >
          <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
          {syncing ? 'Syncing WhatsApp...' : 'Sync Groups & Contacts'}
        </button>
      </div>

      {/* Sub-tabs + Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-900 p-1 border border-slate-200 dark:border-slate-800">
          {[
            { id: 'groups', label: `Groups (${groups.length})`, icon: Users },
            { id: 'people', label: `People (${contacts.length})`, icon: UserCheck },
            { id: 'dms', label: `1-Time DM Log (${dms.length})`, icon: Send },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id as 'groups' | 'people' | 'dms')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                tab === t.id
                  ? 'bg-white dark:bg-slate-800 text-indigo-500 dark:text-indigo-400 shadow-xs'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
              }`}
            >
              <t.icon className="w-3.5 h-3.5" /> {t.label}
            </button>
          ))}
        </div>

        <div className="relative flex-1 max-w-xs">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by name or @handle..."
            className="w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-9 pr-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>
      </div>

      {/* GROUPS TAB */}
      {tab === 'groups' && (
        <div className="space-y-3">
          {filteredGroups.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-800 p-8 text-center text-sm text-slate-500">
              No groups synced yet. Connect WhatsApp in <b>Records &amp; System</b> and click{' '}
              <b>Sync Groups &amp; Contacts</b>.
            </div>
          ) : (
            filteredGroups.map((g) => {
              const edit = groupEdits[g.jid];
              return (
                <div
                  key={g.jid}
                  className={`rounded-2xl border p-4 space-y-3 transition ${
                    g.isActive
                      ? 'border-emerald-500/30 bg-white dark:bg-slate-900/80'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm">{g.subject}</span>
                        <span className="text-xs px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                          @{g.handle}
                        </span>
                        <span className="text-xs text-slate-400">{g.participantCount} members</span>
                        {g.isActive && !g.isPaused && (
                          <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 font-medium">
                            <CheckCircle2 className="w-3 h-3" /> Active
                          </span>
                        )}
                        {g.isActive && g.isPaused && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 font-medium">
                            Paused (Silent Sync)
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        Trigger: {g.triggerMode === 'mention_only' ? 'Mention-Only (Default)' : 'All Work Messages'}
                        {g.replySignature ? ` · Signature: "${g.replySignature}"` : ' · Pure human reply'}
                        {g.retentionDays > 0 ? ` · Auto-prune: ${g.retentionDays}d` : ''}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {g.isActive && (
                        <>
                          <button
                            onClick={() =>
                              updateGroup(
                                g.jid,
                                { triggerMode: g.triggerMode === 'mention_only' ? 'all_work' : 'mention_only' },
                                `Switched ${g.subject} trigger mode`
                              )
                            }
                            className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700"
                          >
                            {g.triggerMode === 'mention_only' ? 'Mention-Only' : 'All Work'}
                          </button>
                          <button
                            onClick={() =>
                              updateGroup(
                                g.jid,
                                { isPaused: !g.isPaused },
                                g.isPaused ? `Resumed ${g.subject}` : `Paused ${g.subject}`
                              )
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700"
                          >
                            {g.isPaused ? <PlayCircle className="w-3.5 h-3.5 text-emerald-400" /> : <PauseCircle className="w-3.5 h-3.5 text-amber-400" />}
                            {g.isPaused ? 'Resume' : 'Pause'}
                          </button>
                          <button
                            onClick={() => setImportingGroup(importingGroup === g.jid ? null : g.jid)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700"
                          >
                            <Upload className="w-3.5 h-3.5" /> Import .txt
                          </button>
                          <button
                            onClick={() => startEdit(g)}
                            className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700"
                          >
                            Settings
                          </button>
                        </>
                      )}

                      <button
                        onClick={() =>
                          updateGroup(
                            g.jid,
                            { isActive: !g.isActive },
                            !g.isActive ? `Activated ${g.subject}!` : `Deactivated ${g.subject}`
                          )
                        }
                        className={`px-3.5 py-1.5 rounded-xl text-xs font-medium transition ${
                          g.isActive
                            ? 'bg-rose-500/15 text-rose-400 hover:bg-rose-500/25'
                            : 'bg-emerald-600 text-white hover:bg-emerald-500'
                        }`}
                      >
                        {g.isActive ? 'Deactivate' : 'Activate'}
                      </button>
                    </div>
                  </div>

                  {/* Per-Group Override Drawer */}
                  {editingGroup === g.jid && edit && (
                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800 grid sm:grid-cols-2 gap-3 text-xs">
                      <div>
                        <label className="text-slate-400 block mb-1">Custom @handle</label>
                        <input
                          value={edit.handle}
                          onChange={(e) =>
                            setGroupEdits((p) => ({ ...p, [g.jid]: { ...edit, handle: e.target.value } }))
                          }
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
                        />
                      </div>
                      <div>
                        <label className="text-slate-400 block mb-1">Optional reply signature (blank = none)</label>
                        <input
                          value={edit.replySignature}
                          onChange={(e) =>
                            setGroupEdits((p) => ({
                              ...p,
                              [g.jid]: { ...edit, replySignature: e.target.value },
                            }))
                          }
                          placeholder="e.g. — Finance Desk"
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="text-slate-400 block mb-1">Tone &amp; Style Instructions</label>
                        <input
                          value={edit.toneInstructions}
                          onChange={(e) =>
                            setGroupEdits((p) => ({
                              ...p,
                              [g.jid]: { ...edit, toneInstructions: e.target.value },
                            }))
                          }
                          placeholder="e.g. Crisp, friendly, never commit payout dates without approval"
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
                        />
                      </div>
                      <div>
                        <label className="text-slate-400 block mb-1">Message retention days (0 = keep forever)</label>
                        <input
                          type="number"
                          min={0}
                          value={edit.retentionDays}
                          onChange={(e) =>
                            setGroupEdits((p) => ({
                              ...p,
                              [g.jid]: { ...edit, retentionDays: Number(e.target.value) || 0 },
                            }))
                          }
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
                        />
                      </div>
                      <div className="flex items-end justify-end">
                        <button
                          onClick={async () => {
                            await updateGroup(g.jid, edit, `Saved settings for ${g.subject}`);
                            setEditingGroup(null);
                          }}
                          className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium"
                        >
                          Save Group Settings
                        </button>
                      </div>
                    </div>
                  )}

                  {/* WhatsApp .txt Chat Export Importer */}
                  {importingGroup === g.jid && (
                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                      <div className="font-medium text-indigo-400">
                        Import WhatsApp Chat Export (.txt) into {g.subject}'s isolated memory
                      </div>
                      <div className="flex flex-wrap gap-2 items-center">
                        <input type="file" accept=".txt" onChange={handleFileUpload} className="text-xs" />
                        <input
                          type="text"
                          value={importOwner}
                          onChange={(e) => setImportOwner(e.target.value)}
                          placeholder="Your display name in export (optional)"
                          className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
                        />
                      </div>
                      <textarea
                        rows={4}
                        value={importText}
                        onChange={(e) => setImportText(e.target.value)}
                        placeholder="Or paste WhatsApp exported .txt chat lines here..."
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-2 font-mono text-[11px]"
                      />
                      <button
                        onClick={() => handleImport(g.jid)}
                        disabled={!importText.trim()}
                        className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-medium"
                      >
                        Import into FTS5 Memory
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* PEOPLE DIRECTORY TAB */}
      {tab === 'people' && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
            Use <code className="text-violet-400">@handle &lt;task&gt;</code> in Command Chat or Self-Chat to send a single 1-time outbound DM. All inbound DMs remain 100% blocked forever.
          </div>
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filteredContacts.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500">No contacts synced yet. Click Sync Groups &amp; Contacts.</div>
            ) : (
              filteredContacts.map((c) => (
                <div key={c.jid} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <div>
                    <div className="font-medium">{c.displayName || c.pushName || c.phone}</div>
                    <div className="text-xs text-slate-400">{c.phone}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-400">@</span>
                    <input
                      defaultValue={c.handle}
                      onBlur={(e) => void updateContactHandle(c, e.target.value)}
                      className="w-36 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1 text-xs"
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 1-TIME DM AUDIT LOG */}
      {tab === 'dms' && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 divide-y divide-slate-200 dark:divide-slate-800">
          {dms.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">No 1-time outbound DMs sent yet.</div>
          ) : (
            dms.map((d) => (
              <div key={d.id} className="p-4 text-sm space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    To {d.recipientName} <span className="text-xs text-violet-400">({d.handleUsed})</span>
                  </span>
                  <span
                    className={`text-[11px] px-2 py-0.5 rounded-full ${
                      d.status === 'sent'
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : 'bg-rose-500/15 text-rose-400'
                    }`}
                  >
                    {d.status} · grant revoked
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Sent: "{d.messageSent || d.prompt}"</p>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
