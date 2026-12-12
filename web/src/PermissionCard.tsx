import React, { useState } from 'react';
import { AlertTriangle, Loader2, ShieldQuestion } from 'lucide-react';
import { apiFetch } from './api';
import type { PermissionDecision, PermissionRequestView } from './types';
import { Button, timeAgo, toMs } from './ui';

/** Short, readable preview of what the tool would be called with (e.g. the email it would send). */
function inputPreview(input: unknown): Array<[string, string]> {
  if (!input || typeof input !== 'object') return [];
  return Object.entries(input as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .slice(0, 6)
    .map(([k, v]) => {
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      const label = k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      return [label, text.length > 220 ? `${text.slice(0, 220)}…` : text];
    });
}

/**
 * The agent's CLI stopped because it wanted a tool that isn't allowed yet. The Owner decides here;
 * the agent then continues the same session (with the tool, or knowing it was declined).
 */
export const PermissionCard: React.FC<{
  request: PermissionRequestView;
  compact?: boolean;
  onDone: (msg: string) => void;
}> = ({ request, compact, onDone }) => {
  const [busy, setBusy] = useState<PermissionDecision | null>(null);
  const [error, setError] = useState('');
  const uniqueLabels = [...new Set(request.tools.map((t) => t.label))];
  const risky = request.tools.filter((t) => ['money', 'send', 'share', 'delete'].includes(t.risk));
  const riskText = [...new Set(risky.map((t) => t.riskLabel))].join(' · ');
  const account = request.tools.find((t) => t.account)?.account;
  const decide = async (decision: PermissionDecision) => {
    setBusy(decision);
    setError('');
    try {
      await apiFetch(`/api/permission-requests/${request.id}/resolve`, { method: 'POST', body: { decision } });
      onDone(
        decision === 'deny'
          ? 'Declined — the agent will continue without it'
          : decision === 'allow_always'
            ? `Allowed from now on — the agent is continuing`
            : decision === 'allow_task'
              ? 'Allowed for this job — the agent is finishing it'
              : 'Allowed once — the agent is continuing'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not answer');
      setBusy(null);
    }
  };

  if (request.status !== 'pending') {
    return (
      <div className="inline-flex items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 py-2 text-[13px] text-zinc-600">
        <ShieldQuestion className="h-4 w-4 text-zinc-400" aria-hidden="true" />
        {uniqueLabels.join(', ')} · {request.status === 'allowed' ? 'you allowed it' : request.superseded ? 'replaced by a newer question' : 'you declined'}
      </div>
    );
  }

  return (
    <article className={`overflow-hidden rounded-2xl border bg-white ${risky.length ? 'border-rose-300' : 'border-amber-200'}`}>
      <div className="flex flex-col gap-2.5 px-4 py-4 sm:px-[18px]">
        <div className="flex items-start gap-2.5">
          <span className={`mt-0.5 flex h-7 w-7 flex-none items-center justify-center rounded-lg ${risky.length ? 'bg-rose-100' : 'bg-amber-100'}`}>
            {risky.length ? (
              <AlertTriangle className="h-4 w-4 text-rose-700" aria-hidden="true" />
            ) : (
              <ShieldQuestion className="h-4 w-4 text-amber-800" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold">
              Allow the agent to use {uniqueLabels.join(', ')}?
            </div>
            <div className="text-[13px] text-zinc-500">
              {request.origin === 'group' && request.groupSubject ? `In ${request.groupSubject}` : 'For your question'} ·{' '}
              {account ? `${account} · ` : ''}
              {request.provider === 'codex' ? 'Codex' : 'Claude'} · {timeAgo(toMs(request.createdAt))}
            </div>
            {risky.length > 0 && (
              <div className="mt-1.5 inline-flex rounded-full bg-rose-50 px-2.5 py-0.5 text-[12px] font-semibold text-rose-800">
                {riskText} — asked every time
              </div>
            )}
          </div>
        </div>
        {!compact && request.messageBody && (
          <div className="border-l-[3px] border-stone-200 pl-3 text-[14px] text-zinc-700">
            <b className="font-semibold">{request.senderName}</b>: {request.messageBody}
          </div>
        )}
        {request.tools.map((t, i) => {
          const rows = inputPreview(t.input);
          if (rows.length === 0) return null;
          return (
            <dl key={i} className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 rounded-xl bg-stone-50 px-3 py-2.5 text-[13px]">
              {rows.map(([k, v]) => (
                <React.Fragment key={k}>
                  <dt className="font-medium text-zinc-500 first-letter:uppercase">{k}</dt>
                  <dd className="m-0 min-w-0 whitespace-pre-wrap break-words text-zinc-800">{v}</dd>
                </React.Fragment>
              ))}
            </dl>
          );
        })}
        {error && <div className="text-[13px] text-rose-700">{error}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-stone-100 bg-stone-50 px-4 py-3 sm:px-[18px]">
        <Button variant="primary" className="h-10" disabled={busy !== null} onClick={() => void decide('allow_once')}>
          {busy === 'allow_once' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          Allow once
        </Button>
        {request.canTask && (
          <Button className="h-10" disabled={busy !== null} onClick={() => void decide('allow_task')} title="Also allows the next steps of this same job, e.g. emailing the invoice to the customer">
            {busy === 'allow_task' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Allow for this job
          </Button>
        )}
        {request.canAlways !== false && (
          <Button className="h-10" disabled={busy !== null} onClick={() => void decide('allow_always')}>
            {busy === 'allow_always' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Always allow
          </Button>
        )}
        <Button variant="ghost" className="h-10" disabled={busy !== null} onClick={() => void decide('deny')}>
          Don't allow
        </Button>
      </div>
    </article>
  );
};
