import React, { useEffect, useState } from 'react';
import { BookOpen, Brain, Plug, RotateCcw, Save, Sparkles } from 'lucide-react';
import { apiFetch } from '../api';
import type { LearningProposal } from '../types';

interface Props {
  onToast: (msg: string) => void;
}

export const BrainScreen: React.FC<Props> = ({ onToast }) => {
  const [proposals, setProposals] = useState<LearningProposal[]>([]);
  const [skills, setSkills] = useState<string[]>([]);
  const [memoryFiles, setMemoryFiles] = useState<string[]>([]);
  const [teachNote, setTeachNote] = useState('');
  const [selectedFile, setSelectedFile] = useState('CLAUDE.md');
  const [fileContent, setFileContent] = useState('');
  const [mcpContent, setMcpContent] = useState('');
  const [reflecting, setReflecting] = useState(false);

  async function loadBrain() {
    const [learn, mcp] = await Promise.all([
      apiFetch<{ proposals: LearningProposal[]; skills: string[]; memoryFiles: string[] }>('/api/learning'),
      apiFetch<{ content: string }>('/api/mcp'),
    ]);
    setProposals(learn.proposals);
    setSkills(learn.skills);
    setMemoryFiles(learn.memoryFiles);
    setMcpContent(mcp.content);
  }

  async function loadWorkspaceFile(relPath: string) {
    setSelectedFile(relPath);
    const res = await apiFetch<{ content: string }>(
      `/api/workspace/file?path=${encodeURIComponent(relPath)}`
    );
    setFileContent(res.content);
  }

  useEffect(() => {
    void loadBrain();
    void loadWorkspaceFile('CLAUDE.md');
  }, []);

  async function handleTeach(e: React.FormEvent) {
    e.preventDefault();
    if (!teachNote.trim()) return;
    await apiFetch('/api/learning/teach', { method: 'POST', body: { note: teachNote.trim() } });
    setTeachNote('');
    onToast('Saved rule to learning feedback log');
    await loadBrain();
  }

  async function handleReflect() {
    setReflecting(true);
    try {
      const res = await apiFetch<{ created: number }>('/api/learning/reflect', { method: 'POST' });
      onToast(`Reflection complete — ${res.created} new proposal(s)`);
      await loadBrain();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Reflection failed');
    } finally {
      setReflecting(false);
    }
  }

  async function handleProposal(id: number, action: 'accept' | 'dismiss' | 'rollback') {
    await apiFetch(`/api/learning/proposals/${id}/${action}`, { method: 'POST' });
    onToast(`Proposal #${id}: ${action}`);
    await loadBrain();
    await loadWorkspaceFile(selectedFile);
  }

  async function saveWorkspaceFile() {
    await apiFetch('/api/workspace/file', {
      method: 'POST',
      body: { path: selectedFile, content: fileContent },
    });
    onToast(`Saved ${selectedFile}`);
  }

  async function saveMcp() {
    try {
      JSON.parse(mcpContent);
      await apiFetch('/api/mcp', { method: 'POST', body: { content: mcpContent } });
      onToast('Saved agent-workspace/.mcp.json');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Invalid JSON');
    }
  }

  const allEditableFiles = [
    'CLAUDE.md',
    ...memoryFiles,
    ...skills.map((s) => `.claude/skills/${s}/SKILL.md`),
  ];

  return (
    <div className="space-y-6">
      {/* Teach & Self-Improvement Loop */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold flex items-center gap-2">
              <Brain className="w-4 h-4 text-indigo-400" />
              Owner-Grounded Learning Loop
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Only your edits, rejections, and explicit rules teach Agent Bond — never untrusted group members.
            </p>
          </div>
          <button
            onClick={() => void handleReflect()}
            disabled={reflecting}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {reflecting ? 'Reflecting...' : 'Run Reflection'}
          </button>
        </div>

        <form onSubmit={handleTeach} className="flex gap-2">
          <input
            value={teachNote}
            onChange={(e) => setTeachNote(e.target.value)}
            placeholder='Teach a standing rule, e.g. "Always categorize AWS bills under Cloud Infrastructure"'
            className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-xs"
          />
          <button
            type="submit"
            className="px-4 py-2 rounded-xl bg-slate-800 dark:bg-slate-700 hover:bg-slate-700 text-white text-xs font-medium"
          >
            Teach Rule
          </button>
        </form>

        {proposals.length > 0 && (
          <div className="space-y-2.5 pt-2">
            {proposals.map((p) => (
              <div
                key={p.id}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3.5 space-y-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold">
                    #{p.id} · {p.title}{' '}
                    <span className="text-slate-400 font-normal">({p.targetPath})</span>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400">
                    {p.status}
                  </span>
                </div>
                <p className="text-slate-500 dark:text-slate-400">{p.rationale}</p>
                <div className="flex gap-2">
                  {p.status === 'pending' && (
                    <>
                      <button
                        onClick={() => void handleProposal(p.id, 'accept')}
                        className="px-3 py-1 rounded-lg bg-emerald-600 text-white font-medium"
                      >
                        Accept Update
                      </button>
                      <button
                        onClick={() => void handleProposal(p.id, 'dismiss')}
                        className="px-3 py-1 rounded-lg bg-slate-200 dark:bg-slate-800"
                      >
                        Dismiss
                      </button>
                    </>
                  )}
                  {p.status === 'accepted' && (
                    <button
                      onClick={() => void handleProposal(p.id, 'rollback')}
                      className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-amber-500/15 text-amber-400"
                    >
                      <RotateCcw className="w-3 h-3" /> Rollback
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Memory & Skills Markdown Editor */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-emerald-400" />
            Skills &amp; Memory Files
          </h2>
          <div className="flex items-center gap-2">
            <select
              value={selectedFile}
              onChange={(e) => void loadWorkspaceFile(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs"
            >
              {allEditableFiles.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
            <button
              onClick={() => void saveWorkspaceFile()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium"
            >
              <Save className="w-3.5 h-3.5" /> Save File
            </button>
          </div>
        </div>
        <textarea
          rows={10}
          value={fileContent}
          onChange={(e) => setFileContent(e.target.value)}
          className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-3 font-mono text-xs"
        />
      </section>

      {/* MCP Connectors */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Plug className="w-4 h-4 text-violet-400" />
            MCP Connectors (.mcp.json)
          </h2>
          <button
            onClick={() => void saveMcp()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium"
          >
            <Save className="w-3.5 h-3.5" /> Save MCP Config
          </button>
        </div>
        <textarea
          rows={7}
          value={mcpContent}
          onChange={(e) => setMcpContent(e.target.value)}
          className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-3 font-mono text-xs"
        />
      </section>
    </div>
  );
};
