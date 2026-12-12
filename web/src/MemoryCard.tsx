import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Loader2, NotebookPen } from 'lucide-react';
import { apiFetch } from './api';
import { Button, Card, timeAgo, toMs } from './ui';

interface MemoryFile {
  path: string;
  size: number;
  updatedAt: string;
  journal: boolean;
}

const label = (p: string) =>
  p
    .replace(/^memory\/(journal\/)?/, '')
    .replace(/\.md$/, '')
    .replace(/[-_]/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase());

/**
 * What the agent remembers: memory/*.md (facts it saves as it learns) and memory/journal/
 * (one page per day, written every night). The Owner can read and correct any of it.
 */
export const MemoryCard: React.FC<{ onToast: (msg: string) => void }> = ({ onToast }) => {
  const [files, setFiles] = useState<MemoryFile[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ files: MemoryFile[] }>('/api/agent/memory');
      setFiles(r.files);
    } catch {
      setFiles([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function openFile(p: string) {
    if (open === p) {
      setOpen(null);
      return;
    }
    const r = await apiFetch<{ content: string }>(`/api/workspace/file?path=${encodeURIComponent(p)}`);
    setOpen(p);
    setContent(r.content);
    setSaved(r.content);
  }

  async function save() {
    if (!open) return;
    setBusy(true);
    try {
      await apiFetch('/api/workspace/file', { method: 'POST', body: { path: open, content } });
      setSaved(content);
      onToast('Saved — the agent uses this from its next message');
      void load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save');
    }
    setBusy(false);
  }

  async function journalNow() {
    setBusy(true);
    try {
      await apiFetch('/api/agent/journal', { method: 'POST' });
      onToast('Writing today’s journal — it shows up here in a minute');
      window.setTimeout(() => void load(), 60_000);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(false);
  }

  const facts = (files ?? []).filter((f) => !f.journal);
  const journal = (files ?? []).filter((f) => f.journal).slice(0, 14);

  const row = (f: MemoryFile) => (
    <li key={f.path}>
      <button
        type="button"
        onClick={() => void openFile(f.path)}
        aria-expanded={open === f.path}
        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-stone-50 ${open === f.path ? 'bg-stone-50' : ''}`}
      >
        <span className="flex-1 font-medium">{label(f.path)}</span>
        <span className="text-[12px] text-zinc-500">updated {timeAgo(toMs(f.updatedAt))}</span>
      </button>
      {open === f.path && (
        <div className="flex flex-col gap-2 px-2.5 pb-3">
          <label htmlFor="memory-editor" className="sr-only">
            {label(f.path)}
          </label>
          <textarea
            id="memory-editor"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={Math.min(18, Math.max(6, content.split('\n').length + 1))}
            className="w-full rounded-xl border border-stone-300 bg-white p-3 font-mono text-[13px] leading-relaxed outline-none focus:border-zinc-400"
          />
          <div className="flex justify-end">
            <Button variant="primary" className="h-9" disabled={busy || content === saved} onClick={() => void save()}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {content === saved ? 'Saved' : 'Save'}
            </Button>
          </div>
        </div>
      )}
    </li>
  );

  return (
    <Card
      title={
        <span className="flex items-center gap-2 text-[15px] font-semibold">
          <BookOpen className="h-4 w-4" aria-hidden="true" /> Memory
        </span>
      }
      action={
        <Button variant="ghost" className="h-8 px-2.5 text-[13px]" disabled={busy} onClick={() => void journalNow()}>
          <NotebookPen className="h-4 w-4" aria-hidden="true" /> Write today’s journal
        </Button>
      }
    >
      <p className="m-0 -mt-1 text-[13px] text-zinc-600">
        What the agent has learned. It adds facts as it goes (customers, prices, who does what) and writes a journal every
        night at 23:50. It also looks back through every past conversation when it needs to. Fix anything that’s wrong.
      </p>
      {files === null ? (
        <div className="flex items-center gap-2 text-[13px] text-zinc-500">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <div className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-zinc-500">What it knows</div>
            <ul className="m-0 list-none p-0">{facts.map(row)}</ul>
          </div>
          <div>
            <div className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-zinc-500">Journal</div>
            {journal.length === 0 ? (
              <p className="m-0 px-2.5 py-2 text-[13px] text-zinc-500">The first page is written tonight.</p>
            ) : (
              <ul className="m-0 list-none p-0">{journal.map(row)}</ul>
            )}
          </div>
        </div>
      )}
    </Card>
  );
};
