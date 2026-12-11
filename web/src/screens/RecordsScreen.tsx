import React, { useEffect, useState } from 'react';
import { Activity, Download, FileSpreadsheet, QrCode, RefreshCw, Search, Server } from 'lucide-react';
import { apiFetch } from '../api';
import type { ActivityLog, DocumentItem, StatusPayload, SyncedGroup } from '../types';

interface Props {
  status: StatusPayload;
  groups: SyncedGroup[];
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

export const RecordsScreen: React.FC<Props> = ({ status, groups, onRefresh, onToast }) => {
  const [docs, setDocs] = useState<DocumentItem[]>([]);
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [memGroup, setMemGroup] = useState(groups.find((g) => g.isActive)?.jid ?? groups[0]?.jid ?? '');
  const [memQuery, setMemQuery] = useState('');
  const [memMessages, setMemMessages] = useState<Array<{ id: number; senderName: string; role: string; body: string; transcript?: string | null; createdAt: string }>>([]);
  const [memHits, setMemHits] = useState<Array<{ id: number; source: string; sender: string; snippet: string; timestamp: string }>>([]);
  const [rechecking, setRechecking] = useState(false);

  async function loadRecords() {
    const [d, l] = await Promise.all([
      apiFetch<{ documents: DocumentItem[] }>('/api/documents'),
      apiFetch<{ logs: ActivityLog[] }>('/api/logs'),
    ]);
    setDocs(d.documents);
    setLogs(l.logs);
  }

  async function loadMemory(jid: string, q: string) {
    if (!jid) return;
    const url = `/api/messages?groupJid=${encodeURIComponent(jid)}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
    const res = await apiFetch<{
      messages?: typeof memMessages;
      hits?: typeof memHits;
    }>(url);
    setMemMessages(res.messages ?? []);
    setMemHits(res.hits ?? []);
  }

  useEffect(() => {
    void loadRecords();
  }, [status.counts.activeGroups, status.digest.documentsLogged]);

  useEffect(() => {
    if (memGroup) void loadMemory(memGroup, memQuery);
  }, [memGroup]);

  async function recheckHealth() {
    setRechecking(true);
    try {
      await apiFetch('/api/preflight/recheck', { method: 'POST' });
      onToast('System preflight rechecked');
      onRefresh();
    } finally {
      setRechecking(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* WhatsApp QR & System Health */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Server className="w-4 h-4 text-emerald-400" />
            WhatsApp Connection &amp; Linux Server Health
          </h2>
          <button
            onClick={() => void recheckHealth()}
            disabled={rechecking}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${rechecking ? 'animate-spin' : ''}`} />
            Recheck Health
          </button>
        </div>

        <div className="grid md:grid-cols-2 gap-4">
          {/* WhatsApp QR / Status */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="flex items-center justify-between text-sm">
              <span className="font-medium flex items-center gap-1.5">
                <QrCode className="w-4 h-4 text-indigo-400" /> WhatsApp Linked Device
              </span>
              <span
                className={`text-xs px-2.5 py-0.5 rounded-full font-medium ${
                  status.whatsapp.status === 'connected'
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-amber-500/15 text-amber-400'
                }`}
              >
                {status.whatsapp.status}
              </span>
            </div>
            {status.whatsapp.qrDataUrl ? (
              <div className="flex flex-col items-center gap-2 py-2">
                <img
                  src={status.whatsapp.qrDataUrl}
                  alt="Scan WhatsApp QR"
                  className="w-48 h-48 rounded-xl bg-white p-2"
                />
                <p className="text-xs text-slate-400 text-center">
                  WhatsApp → Linked Devices → Link a Device. All groups will auto-sync as Inactive once linked.
                </p>
              </div>
            ) : (
              <div className="text-xs text-slate-500 dark:text-slate-400 space-y-1">
                <div>Own JID: {status.whatsapp.ownJid || 'Waiting for connection...'}</div>
                <div>Active groups: {status.counts.activeGroups} / {status.counts.totalGroups} synced</div>
                <div>Queue: {status.queue.pending} queued · {status.queue.processing ? 'Running Claude' : 'Idle'}</div>
              </div>
            )}
          </div>

          {/* Preflight Checks */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2 text-xs">
            <div className="font-medium text-sm mb-2">
              {status.preflight.distro.name} · Node {status.preflight.nodeVersion}
            </div>
            {[
              { name: 'Claude Code CLI (Claude Pro)', item: status.preflight.claude },
              { name: 'ffmpeg (Voice conversion)', item: status.preflight.ffmpeg },
              { name: 'Local Whisper (Voice STT)', item: status.preflight.whisper },
            ].map((row) => (
              <div key={row.name} className="flex items-center justify-between py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-0">
                <div>
                  <div className="font-medium">{row.name}</div>
                  <div className="text-slate-400">{row.item.detail}</div>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full font-medium ${
                    row.item.status === 'ready'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-amber-500/15 text-amber-400'
                  }`}
                >
                  {row.item.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Invoices & Financial Documents + Excel/CSV Export */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <FileSpreadsheet className="w-4 h-4 text-emerald-400" />
            Invoices &amp; Documents ({docs.length})
          </h2>
          <div className="flex gap-2">
            <a
              href="/api/export/xlsx"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium"
            >
              <Download className="w-3.5 h-3.5" /> Excel (.xlsx)
            </a>
            <a
              href="/api/export/csv"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium"
            >
              <Download className="w-3.5 h-3.5" /> CSV
            </a>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-slate-400 border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="py-2 pr-3">Vendor</th>
                <th className="py-2 pr-3">Invoice #</th>
                <th className="py-2 pr-3">Amount</th>
                <th className="py-2 pr-3">Category</th>
                <th className="py-2">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {docs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-500">
                    No financial documents extracted yet.
                  </td>
                </tr>
              ) : (
                docs.slice(0, 30).map((d) => (
                  <tr key={d.id}>
                    <td className="py-2 pr-3 font-medium">{d.vendorName || 'Unknown'}</td>
                    <td className="py-2 pr-3 text-slate-400">{d.invoiceNumber || '—'}</td>
                    <td className="py-2 pr-3 font-medium">
                      {d.totalAmount != null ? `${d.currency} ${d.totalAmount.toLocaleString()}` : '—'}
                    </td>
                    <td className="py-2 pr-3">{d.category}</td>
                    <td className="py-2">
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800">{d.status}</span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Isolated Group Memory Explorer */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Search className="w-4 h-4 text-sky-400" />
            Isolated Group Memory (FTS5)
          </h2>
          <div className="flex flex-wrap gap-2">
            <select
              value={memGroup}
              onChange={(e) => setMemGroup(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs"
            >
              {groups.map((g) => (
                <option key={g.jid} value={g.jid}>
                  {g.subject}
                </option>
              ))}
            </select>
            <input
              value={memQuery}
              onChange={(e) => setMemQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void loadMemory(memGroup, memQuery)}
              placeholder="Search group history..."
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs"
            />
            <button
              onClick={() => void loadMemory(memGroup, memQuery)}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium"
            >
              Search
            </button>
          </div>
        </div>

        <div className="max-h-60 overflow-y-auto space-y-2 text-xs">
          {memQuery && memHits.length > 0 ? (
            memHits.map((h) => (
              <div key={`${h.source}-${h.id}`} className="rounded-lg bg-slate-50 dark:bg-slate-950 p-2.5">
                <span className="font-semibold text-indigo-400">[{h.sender}]</span> {h.snippet}
              </div>
            ))
          ) : memMessages.length > 0 ? (
            memMessages.map((m) => (
              <div key={m.id} className="rounded-lg bg-slate-50 dark:bg-slate-950 p-2.5">
                <span className="font-semibold">
                  {m.role === 'owner' ? '[Owner]' : m.role === 'agent' ? '[Agent Bond]' : `[${m.senderName}]`}
                </span>{' '}
                {m.transcript ? `(Voice: "${m.transcript}") ` : ''}
                {m.body}
              </div>
            ))
          ) : (
            <div className="text-slate-500 py-4 text-center">No messages stored for this group yet.</div>
          )}
        </div>
      </section>

      {/* Activity Logs */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-3">
        <h2 className="text-base font-semibold flex items-center gap-2">
          <Activity className="w-4 h-4 text-slate-400" />
          Live Activity Logs
        </h2>
        <div className="max-h-56 overflow-y-auto space-y-1.5 font-mono text-[11px]">
          {logs.slice(0, 60).map((log) => (
            <div key={log.id} className="flex gap-2">
              <span className="text-slate-500 shrink-0">{log.createdAt.slice(11, 19)}</span>
              <span
                className={`shrink-0 uppercase ${
                  log.level === 'error'
                    ? 'text-rose-400'
                    : log.level === 'warn'
                      ? 'text-amber-400'
                      : 'text-emerald-400'
                }`}
              >
                [{log.category}]
              </span>
              <span className="text-slate-700 dark:text-slate-300">{log.message}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
