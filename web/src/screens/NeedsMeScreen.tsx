import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { apiFetch } from '../api';
import { PermissionCard } from '../PermissionCard';
import type { ApprovalView, MissedMessageView, PermissionRequestView, StatusPayload, SyncedGroup } from '../types';
import { Button, Card, Dot, GroupChip, formatTime, timeAgo, toMs } from '../ui';
import { parseReasons } from './ChatScreen';

interface Props {
  status: StatusPayload | null;
  groups: SyncedGroup[];
  refreshKey: number;
  onToast: (msg: string) => void;
  onChanged: () => void;
  onOpenAgent: () => void;
}

export const NeedsMeScreen: React.FC<Props> = ({ status, groups, refreshKey, onToast, onChanged, onOpenAgent }) => {
  const [approvals, setApprovals] = useState<ApprovalView[] | null>(null);
  const [permissions, setPermissions] = useState<PermissionRequestView[]>([]);
  const [missed, setMissed] = useState<MissedMessageView[]>([]);
  const [loadError, setLoadError] = useState('');
  const groupMap = useMemo(() => new Map(groups.map((g) => [g.jid, g])), [groups]);

  const load = useCallback(async () => {
    try {
      const [a, p, m] = await Promise.all([
        apiFetch<{ approvals: ApprovalView[] }>('/api/approvals?status=pending'),
        apiFetch<{ requests: PermissionRequestView[] }>('/api/permission-requests'),
        apiFetch<{ items: MissedMessageView[] }>('/api/missed'),
      ]);
      setApprovals(a.approvals.filter((x) => !x.isPreview));
      setPermissions(p.requests);
      setMissed(m.items);
      setLoadError('');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load');
      setApprovals((prev) => prev ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const after = async (msg: string) => {
    onToast(msg);
    await load();
    onChanged();
  };

  const wa = status?.whatsapp.status;
  const needsLink = wa === 'qr_ready' || wa === 'logged_out';
  const total = (approvals?.length ?? 0) + permissions.length + missed.length + (needsLink ? 1 : 0);
  const provider = status?.control.provider ?? 'claude';
  const cli = provider === 'codex' ? status?.preflight.codex : status?.preflight.claude;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[1140px] flex-wrap justify-center gap-7 px-4 pb-12 pt-8 sm:px-8">
        <div className="flex min-w-0 max-w-[760px] flex-[999_1_520px] flex-col gap-7">
          <div className="flex flex-col gap-1.5">
            <h1 className="m-0 text-[26px] font-bold tracking-tight">Needs me</h1>
            <p className="m-0 text-[15px] text-zinc-600">
              Replies waiting for your OK, actions the agent wants permission for, and messages it couldn't answer. Clear this list
              and you're done.
            </p>
          </div>

          {loadError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              Couldn't refresh: {loadError}
            </div>
          )}

          {approvals === null && (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
            </div>
          )}

          {approvals !== null && total === 0 && (
            <div className="flex flex-col items-center gap-2 rounded-2xl border border-stone-200 bg-white px-6 py-14 text-center">
              <CheckCircle2 className="h-8 w-8 text-teal-700" aria-hidden="true" />
              <div className="text-[17px] font-semibold">You're all caught up</div>
              <p className="m-0 max-w-sm text-sm text-zinc-600">
                Nothing needs you right now. When the agent wants to send something sensitive or use a tool for the first time,
                it shows up here.
              </p>
            </div>
          )}

          {needsLink && status && (
            <Section title="LINK WHATSAPP">
              <div className="flex flex-wrap items-center gap-6 rounded-2xl border border-orange-200 bg-orange-50/60 p-5">
                {status.whatsapp.qrDataUrl ? (
                  <img src={status.whatsapp.qrDataUrl} alt="WhatsApp QR code to scan" className="h-44 w-44 rounded-xl bg-white p-2" />
                ) : (
                  <Loader2 className="h-6 w-6 animate-spin text-orange-700" aria-hidden="true" />
                )}
                <div className="flex min-w-[220px] flex-1 flex-col gap-1.5">
                  <div className="text-[15px] font-semibold text-orange-900">
                    {wa === 'logged_out' ? 'WhatsApp was logged out' : 'Scan to connect WhatsApp'}
                  </div>
                  <p className="m-0 text-sm text-zinc-700">
                    On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan this code.
                  </p>
                </div>
              </div>
            </Section>
          )}

          {permissions.length > 0 && (
            <Section title={`THE AGENT ASKS PERMISSION · ${permissions.length}`}>
              {permissions.map((p) => (
                <PermissionCard key={p.id} request={p} onDone={(msg) => void after(msg)} />
              ))}
            </Section>
          )}

          {missed.length > 0 && (
            <Section title={`MESSAGES I DIDN'T ANSWER · ${missed.length}`}>
              {missed.map((m) => (
                <MissedCard key={m.taskId} item={m} groupMap={groupMap} onDone={after} />
              ))}
            </Section>
          )}

          {approvals && approvals.length > 0 && (
            <Section title={`REPLIES WAITING FOR YOUR OK · ${approvals.length}`}>
              {approvals.map((a) => (
                <ApprovalCard key={a.id} approval={a} groupMap={groupMap} onDone={after} />
              ))}
            </Section>
          )}
        </div>

        <aside className="flex min-w-0 max-w-[340px] flex-[1_1_260px] flex-col gap-4 lg:pt-[78px]">
          {status && (
            <Card title="Agent health">
              <HealthRow
                tone={
                  status.whatsapp.enabled === false
                    ? 'off'
                    : wa === 'connected'
                      ? 'ok'
                      : wa === 'connecting' || wa === 'reconnecting'
                        ? 'warn'
                        : 'bad'
                }
                label="WhatsApp"
                detail={
                  status.whatsapp.enabled === false
                    ? 'switched off'
                    : wa === 'connected' && status.whatsapp.connection?.connectedSince
                    ? `since ${formatTime(toMs(status.whatsapp.connection.connectedSince))}`
                    : (wa ?? '').replace('_', ' ')
                }
              />
              <HealthRow
                tone={cli?.status === 'ready' ? 'ok' : 'bad'}
                label={provider === 'codex' ? 'Codex CLI' : 'Claude CLI'}
                detail={cli?.status === 'ready' ? 'ready' : 'needs setup'}
                action={cli?.status === 'ready' ? undefined : onOpenAgent}
              />
              {status.control.rateLimitedUntil && (
                <HealthRow tone="warn" label="Usage limit" detail={`until ${formatTime(toMs(status.control.rateLimitedUntil))}`} />
              )}
              <HealthRow
                tone={status.preflight.whisper.status === 'ready' ? 'ok' : 'off'}
                label="Voice notes"
                detail={status.preflight.whisper.status === 'ready' ? 'ready' : 'not set up'}
              />
              {status.whatsapp.connection?.lastDisconnect && (
                <div className="text-xs text-zinc-500">
                  Last drop: {status.whatsapp.connection.lastDisconnect.reason} ·{' '}
                  {timeAgo(toMs(status.whatsapp.connection.lastDisconnect.at))}
                </div>
              )}
            </Card>
          )}
          <Card title="Records">
            <p className="m-0 text-[13px] text-zinc-600">Invoices and receipts the agent logged from your groups.</p>
            <div className="flex gap-3">
              <a href="/api/export/xlsx" className="text-[13px] font-medium text-teal-700 hover:text-teal-800">
                Download Excel
              </a>
              <a href="/api/export/csv" className="text-[13px] font-medium text-teal-700 hover:text-teal-800">
                CSV
              </a>
            </div>
          </Card>
        </aside>
      </div>
    </div>
  );
};

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="flex flex-col gap-3">
    <h2 className="m-0 text-[13px] font-semibold tracking-wide text-zinc-500">{title}</h2>
    {children}
  </section>
);

const HealthRow: React.FC<{ tone: 'ok' | 'warn' | 'bad' | 'off'; label: string; detail: string; action?: () => void }> = ({
  tone,
  label,
  detail,
  action,
}) => (
  <div className="flex items-center gap-2 text-sm">
    <Dot tone={tone} />
    <span className="flex-1">{label}</span>
    {action ? (
      <button type="button" onClick={action} className="text-[13px] font-medium text-teal-700 hover:text-teal-800">
        Fix
      </button>
    ) : (
      <span className="text-[13px] text-zinc-600">{detail}</span>
    )}
  </div>
);

const MissedCard: React.FC<{
  item: MissedMessageView;
  groupMap: Map<string, SyncedGroup>;
  onDone: (msg: string) => Promise<void>;
}> = ({ item, groupMap, onDone }) => {
  const [busy, setBusy] = useState(false);
  const act = async (action: 'answer' | 'dismiss') => {
    setBusy(true);
    try {
      await apiFetch(`/api/missed/${item.taskId}/${action}`, { method: 'POST' });
      await onDone(action === 'answer' ? `Answering ${item.senderName} now` : 'Okay — left it');
    } catch (err) {
      await onDone(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="overflow-hidden rounded-2xl border border-stone-200 bg-white">
      <div className="flex flex-col gap-2.5 px-4 py-4 sm:px-[18px]">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <GroupChip jid={item.groupJid} groups={groupMap} />
          <b className="font-semibold">{item.senderName}</b>
          {item.sentAtMs && <span className="text-zinc-500">· {formatTime(item.sentAtMs)}</span>}
        </div>
        <div className="whitespace-pre-line border-l-[3px] border-stone-200 pl-3 text-[15px] text-zinc-700">{item.text}</div>
        {item.reason && <div className="text-[13px] text-orange-900">{item.reason}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-stone-100 bg-stone-50 px-4 py-3 sm:px-[18px]">
        <Button variant="primary" className="h-10 px-[18px]" disabled={busy} onClick={() => void act('answer')}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          Answer now
        </Button>
        <Button className="h-10" disabled={busy} onClick={() => void act('dismiss')}>
          Dismiss
        </Button>
      </div>
    </article>
  );
};

const ApprovalCard: React.FC<{
  approval: ApprovalView;
  groupMap: Map<string, SyncedGroup>;
  onDone: (msg: string) => Promise<void>;
}> = ({ approval, groupMap, onDone }) => {
  const [text, setText] = useState(approval.draftReply);
  const [busy, setBusy] = useState(false);
  const reasons = parseReasons(approval.reasonsJson);
  const act = async (action: 'approve_send' | 'reject') => {
    setBusy(true);
    try {
      await apiFetch(`/api/approvals/${approval.id}/resolve`, {
        method: 'POST',
        body: { action, editedReply: action === 'approve_send' && text !== approval.draftReply ? text : undefined },
      });
      await onDone(action === 'approve_send' ? 'Sent to the group' : 'Okay — no reply sent');
    } catch (err) {
      await onDone(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };
  const created = toMs(approval.createdAt);
  return (
    <article className="overflow-hidden rounded-2xl border border-stone-200 bg-white">
      <div className="flex flex-col gap-2.5 px-4 py-4 sm:px-[18px]">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <GroupChip jid={approval.groupJid} groups={groupMap} />
          <b className="font-semibold">{approval.senderName}</b>
          <span className="text-zinc-500">
            · {formatTime(created)} · waiting {timeAgo(created).replace(' ago', '')}
          </span>
        </div>
        {approval.messageBody && (
          <div className="border-l-[3px] border-stone-200 pl-3 text-[15px] text-zinc-700">{approval.messageBody}</div>
        )}
        <label htmlFor={`ap-${approval.id}`} className="text-xs font-semibold text-zinc-600">
          Agent's draft — edit before sending if you like
        </label>
        <textarea
          id={`ap-${approval.id}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={Math.min(8, Math.max(3, Math.ceil(text.length / 80) + 1))}
          className="w-full resize-y rounded-[10px] border border-stone-300 px-3 py-2.5 text-[15px] leading-relaxed outline-none focus:border-teal-700"
        />
        {reasons && <div className="text-[13px] text-orange-900">Why it asked: {reasons}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-stone-100 bg-stone-50 px-4 py-3 sm:px-[18px]">
        <Button variant="primary" className="h-10 px-[18px]" disabled={busy || !text.trim()} onClick={() => void act('approve_send')}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          Approve &amp; send
        </Button>
        <Button className="h-10" disabled={busy} onClick={() => void act('reject')}>
          Don't reply
        </Button>
      </div>
    </article>
  );
};
