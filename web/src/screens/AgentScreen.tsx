import React, { useCallback, useEffect, useState } from 'react';
import { Brain, ExternalLink, FileText, Loader2, Plug, RefreshCw, Send, ShieldCheck, Smartphone, Sparkles, X } from 'lucide-react';
import { apiFetch } from '../api';
import { MemoryCard } from '../MemoryCard';
import { ProactiveCard } from '../ProactiveCard';
import type { ActivityLog, AgentOverview, AgentProvider, ConnectorsPayload, ToolCheck } from '../types';
import { Button, Card, Dot, Switch, formatTime, timeAgo, toMs } from '../ui';

interface Props {
  refreshKey: number;
  onToast: (msg: string) => void;
  onChanged: () => void;
}

const PROVIDER_NAME: Record<AgentProvider, string> = { claude: 'Claude', codex: 'Codex' };

/**
 * The agent is the Claude Code (or Codex) CLI running in `agent-workspace/`. This page shows what the
 * CLI already has — its sign-in, connectors, skills and allowed tools — and only lets you change the
 * few things that matter: which CLI and model, the instructions, and which tools never need asking.
 */
export const AgentScreen: React.FC<Props> = ({ refreshKey, onToast, onChanged }) => {
  const [data, setData] = useState<AgentOverview | null>(null);
  const [loadError, setLoadError] = useState('');
  const [connectors, setConnectors] = useState<ConnectorsPayload | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [savedInstructions, setSavedInstructions] = useState('');
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<AgentOverview>('/api/agent'));
      setLoadError('');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load the agent');
    }
    apiFetch<{ logs: ActivityLog[] }>('/api/logs')
      .then((r) => setLogs(r.logs.slice(0, 12)))
      .catch(() => {});
  }, []);

  const loadConnectors = useCallback(async (refresh = false) => {
    try {
      const c = await apiFetch<ConnectorsPayload>(`/api/agent/connectors${refresh ? '?refresh=1' : ''}`);
      setConnectors(c);
      return c;
    } catch (err) {
      setConnectors({
        checking: false,
        checkedAt: null,
        items: [],
        error: err instanceof Error ? err.message : 'Failed',
        policy: { businessAccount: null, privateReads: true, workbench: true },
      });
      return null;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Connectors are checked by the CLI in the background (~10 s); poll until the check finishes.
  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const tick = async (refresh: boolean) => {
      const c = await loadConnectors(refresh);
      if (!cancelled && c?.checking) timer = window.setTimeout(() => void tick(false), 2500);
    };
    void tick(false);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [loadConnectors]);

  useEffect(() => {
    apiFetch<{ content: string }>('/api/workspace/file?path=AGENTS.md')
      .then((r) => {
        setInstructions(r.content);
        setSavedInstructions(r.content);
      })
      .catch(() => setInstructions(''));
  }, []);

  async function saveSettings(body: Record<string, unknown>, msg: string) {
    setBusy('brain');
    try {
      await apiFetch('/api/agent/settings', { method: 'POST', body });
      onToast(msg);
      await load();
      onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save');
    }
    setBusy(null);
  }

  async function whatsapp(action: 'connect' | 'disconnect' | 'relink') {
    if (action === 'relink' && !window.confirm('Unlink this WhatsApp number and show a new QR code? You will need your phone to scan it.')) return;
    if (action === 'disconnect' && !window.confirm('Switch WhatsApp off? The agent will stop reading and replying until you switch it back on.')) return;
    setBusy('wa');
    try {
      await apiFetch(`/api/whatsapp/${action}`, { method: 'POST' });
      onToast(action === 'disconnect' ? 'WhatsApp switched off' : action === 'relink' ? 'Scan the new QR code' : 'Connecting to WhatsApp…');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
    await load();
    onChanged();
  }

  async function sendTest() {
    setBusy('wa');
    try {
      await apiFetch('/api/whatsapp/test-ask', { method: 'POST' });
      onToast(`Sent — check ${data?.desk ? `your “${data.desk.subject}” group` : 'your WhatsApp “Message yourself” chat'}. Did your phone ping?`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not send');
    }
    setBusy(null);
  }

  async function setDesk(jid: string | null) {
    if (jid === null && !window.confirm('Stop using the Bond Desk? You will talk to Bond with # in your “Message yourself” chat again.')) return;
    setBusy('desk');
    try {
      await apiFetch('/api/whatsapp/desk', { method: 'POST', body: { jid } });
      onToast(jid ? 'Bond Desk set — just type there, no # needed' : 'Bond Desk off');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not change the Bond Desk');
    }
    setBusy(null);
    await load();
    onChanged();
  }

  async function createDesk() {
    setBusy('desk');
    try {
      await apiFetch('/api/whatsapp/desk/create', { method: 'POST', body: { subject: 'Bond Desk' } });
      onToast('Created “Bond Desk” on WhatsApp — open it on your phone and tap 👍 in the test poll');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create the group');
    }
    setBusy(null);
    await load();
    onChanged();
  }

  async function saveInstructions() {
    if (instructions === null) return;
    setBusy('instr');
    try {
      await apiFetch('/api/workspace/file', { method: 'POST', body: { path: 'AGENTS.md', content: instructions } });
      setSavedInstructions(instructions);
      onToast('Instructions saved — used from the next message');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Save failed');
    }
    setBusy(null);
  }

  async function setConnector(c: ConnectorsPayload['items'][number], enabled: boolean) {
    setBusy(`conn:${c.toolPrefix}`);
    try {
      setConnectors(await apiFetch<ConnectorsPayload>('/api/agent/connectors/policy', { method: 'POST', body: { toolPrefix: c.toolPrefix, enabled } }));
      onToast(enabled ? `${c.label} is on for the agent` : `${c.label} is off — the agent can't see it`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
  }

  async function setPolicy(patch: { privateReads?: boolean; workbench?: boolean }) {
    setBusy('policy');
    try {
      setConnectors(await apiFetch<ConnectorsPayload>('/api/agent/policy', { method: 'POST', body: patch }));
      onToast(
        patch.workbench !== undefined
          ? patch.workbench
            ? 'The agent can use this computer in your private chats'
            : 'The agent no longer runs programs'
          : patch.privateReads
            ? 'Look-ups, drafts and edits no longer ask in your private chats'
            : 'The agent asks before every connector action'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
  }

  async function disallow(tool: { id: string; label: string }) {
    setBusy(`tool:${tool.id}`);
    try {
      await apiFetch('/api/agent/disallow', { method: 'POST', body: { tool: tool.id } });
      onToast(`${tool.label} will ask you first again`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed');
    }
    setBusy(null);
  }

  if (!data) {
    return (
      <div className="flex flex-col items-center gap-3 py-20 text-center text-sm text-zinc-500">
        {loadError ? (
          <>
            <div className="text-rose-700">Couldn't load the agent: {loadError}</div>
            <Button onClick={() => void load()}>Try again</Button>
          </>
        ) : (
          <>
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> Loading the agent…
          </>
        )}
      </div>
    );
  }

  const wa = data.whatsapp;
  const waTone: { tone: 'ok' | 'warn' | 'bad' | 'off'; label: string } = !wa.enabled
    ? { tone: 'off', label: 'Switched off' }
    : wa.status === 'connected'
      ? { tone: 'ok', label: 'Connected' }
      : wa.status === 'qr_ready'
        ? { tone: 'warn', label: 'Waiting for QR scan' }
        : wa.status === 'logged_out'
          ? { tone: 'bad', label: 'Logged out' }
          : { tone: 'warn', label: wa.status === 'reconnecting' ? 'Reconnecting…' : 'Connecting…' };
  const phone = wa.ownJid ? `+${wa.ownJid.split(/[:@]/)[0]}` : null;
  const active = data.providers[data.provider];
  const other: AgentProvider = data.provider === 'claude' ? 'codex' : 'claude';
  const otherReady = data.providers[other].cli?.status === 'ready';
  const dirty = instructions !== null && instructions !== savedInstructions;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[980px] flex-col gap-6 px-4 pb-16 pt-8 sm:px-8">
        <div>
          <h1 className="m-0 text-[26px] font-bold tracking-tight">Agent</h1>
          <p className="m-0 mt-1 max-w-[640px] text-[15px] text-zinc-600">
            Agent Bond runs your own {PROVIDER_NAME[data.provider]} CLI. Its sign-in, connectors and skills come straight from
            the CLI — nothing to set up twice.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {/* ---- Brain ---- */}
          <Card title={<CardTitle icon={<Brain className="h-4 w-4" aria-hidden="true" />}>Brain</CardTitle>}>
            <div role="radiogroup" aria-label="Which AI runs the agent" className="grid grid-cols-2 gap-2">
              {(['claude', 'codex'] as AgentProvider[]).map((p) => {
                const cli = data.providers[p].cli;
                const selected = data.provider === p;
                return (
                  <button
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy === 'brain'}
                    onClick={() => !selected && void saveSettings({ provider: p }, `${PROVIDER_NAME[p]} now answers new messages`)}
                    className={`flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition ${
                      selected ? 'border-teal-700 bg-teal-50/60' : 'border-stone-200 hover:bg-stone-50'
                    }`}
                  >
                    <span className="text-sm font-semibold">{PROVIDER_NAME[p]}</span>
                    <span className="flex items-center gap-1.5 text-[12px] text-zinc-600">
                      <Dot tone={cli?.status === 'ready' ? 'ok' : cli?.status === 'needs_auth' ? 'warn' : 'bad'} />
                      {cliStatusLabel(cli)}
                    </span>
                  </button>
                );
              })}
            </div>
            <CliHelp name={PROVIDER_NAME[data.provider]} cli={active.cli} />

            {data.provider === 'claude' ? (
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] font-semibold text-zinc-700">Model</span>
                <select
                  value={active.model}
                  disabled={busy === 'brain'}
                  onChange={(e) => void saveSettings({ claudeModel: e.target.value }, `Now using ${e.target.value} for new replies`)}
                  className="h-10 rounded-[10px] border border-stone-300 bg-white px-3 text-sm outline-none focus:border-teal-700"
                >
                  {active.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} — {m.hint}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <CodexModel value={active.model} disabled={busy === 'brain'} onSave={(m) => void saveSettings({ codexModel: m }, m ? `Codex will use ${m}` : 'Codex will use its default model')} />
            )}

            <div className="flex items-start gap-3 border-t border-stone-100 pt-3">
              <div className="flex-1">
                <div className="text-sm font-medium">Use {PROVIDER_NAME[other]} when {PROVIDER_NAME[data.provider]} hits its usage limit</div>
                <div className="text-[12px] text-zinc-500">
                  {otherReady ? 'Keeps groups answered while your plan resets.' : `${PROVIDER_NAME[other]} isn't set up on this computer yet.`}
                </div>
              </div>
              <Switch
                label="Fallback to the other CLI"
                checked={data.fallbackEnabled}
                disabled={busy === 'brain' || (!otherReady && !data.fallbackEnabled)}
                onChange={(v) => void saveSettings({ fallbackEnabled: v }, v ? 'Fallback on' : 'Fallback off')}
              />
            </div>
            {data.rateLimitedUntil && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-[13px] text-amber-900">
                Usage limit reached — resting until {formatTime(toMs(data.rateLimitedUntil))}.
              </div>
            )}
          </Card>

          {/* ---- WhatsApp ---- */}
          <Card
            title={<CardTitle icon={<Smartphone className="h-4 w-4" aria-hidden="true" />}>WhatsApp</CardTitle>}
            action={
              <Switch label="WhatsApp on" checked={wa.enabled} disabled={busy === 'wa'} onChange={(on) => void whatsapp(on ? 'connect' : 'disconnect')} />
            }
          >
            <div className="flex items-center gap-2 text-[15px] font-semibold">
              <Dot tone={waTone.tone} />
              {waTone.label}
            </div>
            <p className="m-0 text-[13px] text-zinc-600">
              {phone ? `Linked to ${phone}` : 'No phone linked yet'}
              {wa.enabled && wa.connection?.connectedSince && wa.status === 'connected'
                ? ` · connected ${timeAgo(toMs(wa.connection.connectedSince))}`
                : ''}
              {wa.connection?.lastDisconnect && wa.status !== 'connected' ? ` · last drop: ${wa.connection.lastDisconnect.reason}` : ''}
            </p>
            {wa.enabled && wa.qrDataUrl && wa.status === 'qr_ready' && (
              <div className="flex items-center gap-4 rounded-xl bg-stone-50 p-3">
                <img src={wa.qrDataUrl} alt="WhatsApp link QR code" className="h-36 w-36 rounded-lg bg-white p-1" />
                <p className="m-0 text-[13px] text-zinc-600">
                  On your phone: WhatsApp → Settings → <b>Linked devices</b> → <b>Link a device</b>, then scan.
                </p>
              </div>
            )}
            {data.whatsappAsk.available && (
              <DeskPicker
                desk={data.desk}
                candidates={data.deskCandidates ?? []}
                connected={wa.status === 'connected'}
                busy={busy === 'desk' || busy === 'wa'}
                onUse={(jid) => void setDesk(jid)}
                onCreate={() => void createDesk()}
                onTest={() => void sendTest()}
              />
            )}
            {data.whatsappAsk.available && (
              <div className="flex flex-col gap-2.5 border-t border-stone-100 pt-3">
                <div className="flex items-start gap-3">
                  <div className="flex-1">
                    <div className="text-sm font-medium">Ask me on WhatsApp when I'm away</div>
                    <div className="text-[12px] text-zinc-500">
                      {data.desk ? (
                        <>
                          Replies and permissions that need you go to your Bond Desk group <b>“{data.desk.subject}”</b>. Just type there —
                          no # needed. Your “Message yourself” chat stays a private notepad I never read.
                        </>
                      ) : (
                        <>
                          Replies and permissions that need you go to your “Message yourself” chat. Answer there with <b>ok</b> /{' '}
                          <b>no</b>, or start a message with <b>#</b> to ask me something. Prefer no #? Pick a Bond Desk group on the
                          Groups page.
                        </>
                      )}
                    </div>
                    {data.desk?.warning && <div className="mt-1 text-[12px] font-medium text-amber-700">⚠️ {data.desk.warning}</div>}
                  </div>
                  <Switch
                    label="Ask me on WhatsApp"
                    checked={data.whatsappAsk.enabled}
                    disabled={busy === 'brain'}
                    onChange={(v) =>
                      void saveSettings({ whatsappAskEnabled: v }, v ? 'You will be asked on WhatsApp when away' : 'WhatsApp asks off')
                    }
                  />
                </div>
                {data.whatsappAsk.enabled && (
                  <div className="flex flex-wrap items-center gap-2 text-[13px]">
                    <label htmlFor="wa-grace" className="text-zinc-600">
                      Wait before asking
                    </label>
                    <select
                      id="wa-grace"
                      value={data.whatsappAsk.graceMs}
                      disabled={busy === 'brain'}
                      onChange={(e) => void saveSettings({ whatsappAskGraceMs: Number(e.target.value) }, 'Saved')}
                      className="h-8 rounded-lg border border-stone-300 bg-white px-2 text-[13px] outline-none focus:border-teal-700"
                    >
                      {[
                        [0, 'No wait'],
                        [60_000, '1 minute'],
                        [5 * 60_000, '5 minutes'],
                        [15 * 60_000, '15 minutes'],
                      ].map(([ms, label]) => (
                        <option key={ms} value={ms}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <span className="text-[12px] text-zinc-500">— handled in the app meanwhile means no WhatsApp message.</span>
                  </div>
                )}
              </div>
            )}
            <div className="mt-auto flex flex-wrap gap-2">
              {data.whatsappAsk.available && data.whatsappAsk.enabled && (
                <Button disabled={busy === 'wa' || wa.status !== 'connected'} onClick={() => void sendTest()}>
                  <Send className="h-4 w-4" aria-hidden="true" /> Send a test
                </Button>
              )}
              <Button disabled={busy === 'wa'} onClick={() => void whatsapp('relink')}>
                <RefreshCw className="h-4 w-4" aria-hidden="true" /> Link a different phone
              </Button>
            </div>
          </Card>
        </div>

        {/* ---- Instructions ---- */}
        <Card
          title={<CardTitle icon={<FileText className="h-4 w-4" aria-hidden="true" />}>Instructions</CardTitle>}
          action={
            <Button variant="primary" disabled={!dirty || busy === 'instr'} onClick={() => void saveInstructions()}>
              {dirty ? 'Save changes' : 'Saved'}
            </Button>
          }
        >
          <p className="m-0 -mt-1 text-[13px] text-zinc-600">
            The agent's job description — who it is, how it talks, what it must never do. Saved as <code>AGENTS.md</code>, read by
            both Claude and Codex before every reply.
          </p>
          <label htmlFor="instructions" className="sr-only">
            Instructions
          </label>
          <textarea
            id="instructions"
            value={instructions ?? 'Loading…'}
            disabled={instructions === null}
            onChange={(e) => setInstructions(e.target.value)}
            spellCheck={false}
            className="h-[340px] w-full resize-y rounded-xl border border-stone-300 bg-white p-4 font-mono text-[13px] leading-relaxed text-zinc-800 outline-none focus:border-teal-700"
          />
        </Card>

        <div className="grid gap-4 md:grid-cols-2">
          {/* ---- Connectors ---- */}
          <Card
            title={<CardTitle icon={<Plug className="h-4 w-4" aria-hidden="true" />}>Connectors</CardTitle>}
            action={
              <Button variant="ghost" className="h-8 px-2.5" disabled={connectors?.checking} onClick={() => void loadConnectors(true).then(() => window.setTimeout(() => void loadConnectors(), 3000))}>
                <RefreshCw className={`h-4 w-4 ${connectors?.checking ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span className="sr-only">Check again</span>
              </Button>
            }
          >
            <p className="m-0 -mt-1 text-[13px] text-zinc-600">
              Apps from your Claude account. Switched off means the CLI hides it from the agent completely.
              {connectors?.policy.businessAccount && (
                <>
                  {' '}The agent works for <b className="font-semibold text-zinc-800">{connectors.policy.businessAccount}</b>.
                </>
              )}
            </p>
            {connectors === null || (connectors.checking && connectors.items.length === 0) ? (
              <div className="flex items-center gap-2 text-[13px] text-zinc-500">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Asking the Claude CLI…
              </div>
            ) : connectors.items.length === 0 ? (
              <div className="rounded-xl bg-stone-50 px-3 py-3 text-[13px] text-zinc-600">
                {connectors.error ? `Couldn't check: ${connectors.error}` : 'No connectors yet.'}
              </div>
            ) : (
              <ul className="m-0 flex list-none flex-col divide-y divide-stone-100 p-0">
                {[...connectors.items]
                  .sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.business) - Number(a.business) || a.label.localeCompare(b.label))
                  .map((c) => (
                  <li key={c.name} className={`flex items-start gap-3 py-2.5 text-sm ${c.enabled ? '' : 'opacity-60'}`}>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Dot tone={c.status === 'connected' ? 'ok' : c.status === 'needs_auth' ? 'warn' : 'bad'} />
                        <span className="font-medium">{c.label.replace(/\s+[0-9a-f]{8}$/, '')}</span>
                        {c.business ? (
                          <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-semibold text-teal-800">Business</span>
                        ) : c.account ? (
                          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] text-zinc-600">{c.account}</span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 text-[12px] text-zinc-500">
                        {!c.enabled
                          ? 'Off — the agent can’t see it'
                          : c.status === 'needs_auth'
                            ? 'Sign-in needed on claude.ai'
                            : c.tools.autoInPrivate + c.tools.ask + c.tools.alwaysAsk === 0
                              ? 'Tools load on first use'
                              : [
                                  c.tools.autoInPrivate ? `${c.tools.autoInPrivate} look-ups free in private` : null,
                                  c.tools.ask ? `${c.tools.ask} ask first` : null,
                                  c.tools.alwaysAsk ? `${c.tools.alwaysAsk} ask every time` : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                      </div>
                    </div>
                    <Switch
                      label={`${c.label} for the agent`}
                      checked={c.enabled}
                      disabled={busy === `conn:${c.toolPrefix}`}
                      onChange={(v) => void setConnector(c, v)}
                    />
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
              <a
                href="https://claude.ai/settings/connectors"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-medium text-teal-700 hover:text-teal-800"
              >
                Add connectors on claude.ai <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
              {connectors?.checkedAt && <span className="text-zinc-500">checked {timeAgo(toMs(connectors.checkedAt))}</span>}
            </div>
            {data.provider === 'codex' && (
              <p className="m-0 text-[12px] text-zinc-500">Codex uses the MCP servers set in its own config (~/.codex/config.toml).</p>
            )}
          </Card>

          {/* ---- Permissions ---- */}
          <Card title={<CardTitle icon={<ShieldCheck className="h-4 w-4" aria-hidden="true" />}>Allowed without asking</CardTitle>}>
            <ul className="m-0 -mt-1 flex list-none flex-col gap-2 p-0 text-[13px] text-zinc-700">
              <li>
                <b className="font-semibold">Looking things up, drafts and edits</b> — just done in your private chats (here,{' '}
                <code>#</code> on WhatsApp, schedules). In groups everything asks you, so members can’t pull your inbox into the chat.
              </li>
              <li className="text-rose-800">
                <b className="font-semibold">Money, sending, sharing, deleting</b> — asked every single time. Stripe changes, sending
                email, invites, sharing files, trash.
              </li>
            </ul>
            <div className="flex items-center justify-between gap-3 rounded-xl bg-stone-50 px-3 py-2.5">
              <span className="text-[13px] font-medium">Don’t ask for look-ups, drafts and edits in private chats</span>
              <Switch
                label="Don’t ask for look-ups, drafts and edits in private chats"
                checked={connectors?.policy.privateReads ?? true}
                disabled={busy === 'policy' || !connectors}
                onChange={(v) => void setPolicy({ privateReads: v })}
              />
            </div>
            <div className="flex items-start justify-between gap-3 rounded-xl bg-stone-50 px-3 py-2.5">
              <span className="text-[13px]">
                <span className="font-medium">Use this computer</span>
                <span className="block text-[12px] text-zinc-600">
                  In private chats it runs programs (Python, PDF and Office tools, ffmpeg) and makes files in its own folder.
                  Sandboxed: it can’t change anything outside agent-workspace, and programs get no internet.
                </span>
              </span>
              <Switch
                label="Use this computer"
                checked={connectors?.policy.workbench ?? true}
                disabled={busy === 'policy' || !connectors}
                onChange={(v) => void setPolicy({ workbench: v })}
              />
            </div>
            <div className="text-[12px] font-semibold uppercase tracking-wide text-zinc-500">Always allowed everywhere</div>
            <div className="flex flex-wrap gap-1.5">
              {data.allowedTools.map((t) => (
                <span key={t.id} title={t.id} className="inline-flex items-center gap-1 rounded-full border border-stone-200 bg-stone-50 py-1 pl-2.5 pr-1 text-[13px]">
                  {t.label}
                  <button
                    type="button"
                    aria-label={`Ask before ${t.label}`}
                    disabled={busy === `tool:${t.id}`}
                    onClick={() => void disallow(t)}
                    className="flex h-5 w-5 items-center justify-center rounded-full text-zinc-500 hover:bg-stone-200 hover:text-zinc-900"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </span>
              ))}
              {data.allowedTools.length === 0 && <span className="text-[13px] text-zinc-500">Nothing — the agent asks for every tool.</span>}
            </div>
          </Card>
        </div>

        {/* ---- Memory ---- */}
        <ProactiveCard onToast={onToast} />

        <MemoryCard onToast={onToast} />

        {/* ---- Skills ---- */}
        <Card title={<CardTitle icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}>Skills</CardTitle>}>
          <p className="m-0 -mt-1 text-[13px] text-zinc-600">
            Playbooks the agent picks by itself when a task matches. To add one, ask the agent in Chat — e.g. “make a skill for
            sending payment reminders”.
          </p>
          {data.skills.length === 0 ? (
            <div className="rounded-xl bg-stone-50 px-3 py-3 text-[13px] text-zinc-600">No skills yet.</div>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2">
              {data.skills.map((s) => (
                <div key={s.name} className="rounded-xl border border-stone-200 px-3.5 py-3">
                  <div className="text-sm font-semibold">{s.name}</div>
                  <div className="mt-0.5 line-clamp-2 text-[13px] text-zinc-600">{s.description || 'No description'}</div>
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* ---- Activity ---- */}
        <Card
          title="Recent activity"
          action={
            <a href="/api/export/xlsx" className="text-[13px] font-medium text-teal-700 hover:text-teal-800">
              Export records
            </a>
          }
        >
          {logs.length === 0 ? (
            <div className="text-[13px] text-zinc-500">Nothing yet.</div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {logs.map((l) => (
                <li key={l.id} className="flex gap-3 text-[13px]">
                  <span className="w-12 flex-none tabular-nums text-zinc-500">{formatTime(toMs(l.createdAt))}</span>
                  <Dot tone={l.level === 'error' ? 'bad' : l.level === 'warn' ? 'warn' : 'off'} />
                  <span className="min-w-0 flex-1 text-zinc-700">{l.message}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
};

function cliStatusLabel(cli: ToolCheck | null): string {
  if (!cli) return 'Not checked';
  if (cli.status === 'ready') return cli.version ? `Ready · ${cli.version.replace(/\s*\(.*\)$/, '')}` : 'Ready';
  if (cli.status === 'needs_auth') return 'Sign-in needed';
  return 'Not installed';
}

const CliHelp: React.FC<{ name: string; cli: ToolCheck | null }> = ({ name, cli }) => {
  if (cli?.status === 'ready') return null;
  const command = cli?.status === 'needs_auth' ? `${name.toLowerCase()} login` : cli?.installHint;
  return (
    <div className="flex flex-col gap-1.5 rounded-xl bg-rose-50 px-3 py-2.5 text-[13px] text-rose-900">
      <div>
        {cli?.status === 'needs_auth'
          ? `${name} is installed but not signed in. Run this in a terminal on this computer:`
          : `${name} isn't installed on this computer. Install it, then sign in:`}
      </div>
      {command && <code className="rounded-md bg-white px-2 py-1 font-mono text-[12px] text-zinc-800">{command}</code>}
      {cli?.authHint && cli.status !== 'needs_auth' && <div className="text-[12px] text-rose-800">{cli.authHint}</div>}
    </div>
  );
};

const CodexModel: React.FC<{ value: string; disabled: boolean; onSave: (model: string) => void }> = ({ value, disabled, onSave }) => {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(text.trim());
      }}
    >
      <label htmlFor="codex-model" className="text-[13px] font-semibold text-zinc-700">
        Model
      </label>
      <div className="flex gap-2">
        <input
          id="codex-model"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Default from your Codex config"
          className="h-10 min-w-0 flex-1 rounded-[10px] border border-stone-300 px-3 text-sm outline-none focus:border-teal-700"
        />
        <Button type="submit" disabled={disabled || text.trim() === value}>
          Save
        </Button>
      </div>
    </form>
  );
};

/** Where Bond talks to you on WhatsApp: a Bond Desk group (no # needed) or the self-chat. */
const DeskPicker: React.FC<{
  desk: AgentOverview['desk'];
  candidates: AgentOverview['deskCandidates'];
  connected: boolean;
  busy: boolean;
  onUse: (jid: string | null) => void;
  onCreate: () => void;
  onTest: () => void;
}> = ({ desk, candidates, connected, busy, onUse, onCreate, onTest }) => {
  const [pick, setPick] = useState('');
  useEffect(() => {
    if (!candidates.some((c) => c.jid === pick)) setPick(candidates[0]?.jid ?? '');
  }, [candidates, pick]);

  if (desk) {
    return (
      <div className="flex flex-col gap-2 rounded-xl border border-teal-200 bg-teal-50/60 px-3 py-2.5">
        <div className="text-sm">
          <span className="font-medium">Bond Desk:</span> <b>“{desk.subject}”</b>
        </div>
        <div className="text-[12px] text-zinc-600">
          Everything you send in this group goes to Bond — no # needed. Questions come with tap-to-answer buttons (allow once, finish the
          whole job, always allow, no). Remembered until you change it.
        </div>
        {desk.warning && <div className="text-[12px] font-medium text-amber-700">⚠️ {desk.warning}</div>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || !connected} onClick={onTest}>
            <Send className="h-4 w-4" aria-hidden="true" /> Send a test with buttons
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => onUse(null)}>
            Stop using
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2.5">
      <div className="text-sm font-medium">Talk to Bond without typing #</div>
      <div className="text-[12px] text-zinc-600">
        Use a WhatsApp group with only you in it as your <b>Bond Desk</b>. Everything you send there goes to Bond, and your “Message
        yourself” chat stays a private notepad.
      </div>
      {candidates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="desk-pick" className="sr-only">
            Bond Desk group
          </label>
          <select
            id="desk-pick"
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            className="h-9 min-w-0 max-w-full rounded-lg border border-stone-300 bg-white px-2 text-[13px] outline-none focus:border-teal-700"
          >
            {candidates.map((c) => (
              <option key={c.jid} value={c.jid}>
                {c.subject}
              </option>
            ))}
          </select>
          <Button variant="primary" disabled={busy || !pick} onClick={() => onUse(pick)}>
            Use as Bond Desk
          </Button>
        </div>
      ) : (
        <div className="text-[12px] text-zinc-500">No group with only you in it yet.</div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy || !connected} onClick={onCreate}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Sparkles className="h-4 w-4" aria-hidden="true" />} Create
          “Bond Desk” for me
        </Button>
        <span className="text-[12px] text-zinc-500">
          Or on your phone: New group → add any contact → create → remove them. Then refresh the Groups page.
        </span>
      </div>
    </div>
  );
};

const CardTitle: React.FC<{ icon: React.ReactNode; children: React.ReactNode }> = ({ icon, children }) => (
  <span className="flex items-center gap-2">
    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-stone-100 text-zinc-700">{icon}</span>
    {children}
  </span>
);
