import React from 'react';
import type { SyncedGroup } from './types';

/** One stable color per group, used everywhere (chip, dot, sidebar). */
const GROUP_PALETTE = [
  { bg: '#E6F4F1', fg: '#0F5F57', dot: '#0F766E' },
  { bg: '#E8EEFB', fg: '#1D4ED8', dot: '#1D4ED8' },
  { bg: '#F1ECFB', fg: '#6D28D9', dot: '#6D28D9' },
  { bg: '#FDF3E1', fg: '#92400E', dot: '#D97706' },
  { bg: '#FCE9EE', fg: '#9F1239', dot: '#E11D48' },
  { bg: '#E3F5FA', fg: '#0E7490', dot: '#0891B2' },
  { bg: '#EEF0F3', fg: '#334155', dot: '#64748B' },
];

export function groupColor(jid: string) {
  let h = 0;
  for (let i = 0; i < jid.length; i++) h = (h * 31 + jid.charCodeAt(i)) >>> 0;
  return GROUP_PALETTE[h % GROUP_PALETTE.length];
}

export function groupLabel(jid: string, groups: Map<string, SyncedGroup>): string {
  const g = groups.get(jid);
  return g ? `@${g.handle}` : '@group';
}

export const GroupChip: React.FC<{
  jid: string;
  groups: Map<string, SyncedGroup>;
  onClick?: () => void;
}> = ({ jid, groups, onClick }) => {
  const c = groupColor(jid);
  const g = groups.get(jid);
  const content = (
    <span
      title={g?.subject}
      style={{ background: c.bg, color: c.fg }}
      className="inline-flex items-center rounded-md px-2 py-0.5 text-[13px] font-semibold leading-5"
    >
      {groupLabel(jid, groups)}
    </span>
  );
  if (!onClick) return content;
  return (
    <button type="button" onClick={onClick} className="rounded-md focus-visible:outline-2 focus-visible:outline-teal-700">
      {content}
    </button>
  );
};

export const GroupDot: React.FC<{ jid: string; muted?: boolean }> = ({ jid, muted }) => (
  <span
    aria-hidden="true"
    className="inline-block h-2 w-2 flex-none rounded-full"
    style={{ background: muted ? '#A1A1AA' : groupColor(jid).dot }}
  />
);

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export const Avatar: React.FC<{ name: string; jid?: string; kind?: 'agent' | 'person' | 'alert' }> = ({
  name,
  jid,
  kind = 'person',
}) => {
  if (kind === 'agent') {
    return (
      <div className="flex h-[34px] w-[34px] flex-none items-center justify-center rounded-full bg-zinc-900 text-[13px] font-bold text-white">
        B
      </div>
    );
  }
  const c = groupColor(jid ?? name);
  return (
    <div
      className="flex h-[34px] w-[34px] flex-none items-center justify-center rounded-full text-[12px] font-semibold"
      style={{ background: c.bg, color: c.fg }}
      aria-hidden="true"
    >
      {initials(name)}
    </div>
  );
};

/** SQLite `YYYY-MM-DD HH:MM:SS` (UTC) or ISO -> epoch ms. */
export function toMs(value: string | number | null | undefined): number {
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

export function timeAgo(ms: number): string {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

export const Button: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'dark' | 'outline' | 'ghost' | 'soft' }
> = ({ variant = 'outline', className = '', ...rest }) => {
  const styles: Record<string, string> = {
    primary: 'bg-teal-700 text-white hover:bg-teal-800 font-semibold',
    dark: 'bg-zinc-900 text-white hover:bg-zinc-800 font-semibold',
    outline: 'border border-stone-300 bg-white text-zinc-900 hover:bg-stone-50',
    ghost: 'bg-transparent text-zinc-600 hover:bg-stone-100',
    soft: 'bg-teal-50 text-teal-800 hover:bg-teal-100 font-semibold',
  };
  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] px-3.5 text-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${styles[variant]} ${className}`}
    />
  );
};

export const Switch: React.FC<{ label: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }> = ({
  label,
  checked,
  disabled,
  onChange,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative h-6 w-11 flex-none rounded-full transition disabled:opacity-50 ${checked ? 'bg-teal-700' : 'bg-stone-300'}`}
  >
    <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${checked ? 'left-[22px]' : 'left-0.5'}`} />
  </button>
);

export const Card: React.FC<{ title?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string }> = ({
  title,
  action,
  children,
  className = '',
}) => (
  <section className={`flex flex-col gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-4 sm:px-5 ${className}`}>
    {(title || action) && (
      <div className="flex items-center justify-between gap-3">
        {title && <h2 className="m-0 text-[15px] font-semibold">{title}</h2>}
        {action}
      </div>
    )}
    {children}
  </section>
);

export const Dot: React.FC<{ tone: 'ok' | 'warn' | 'bad' | 'off' }> = ({ tone }) => (
  <span
    aria-hidden="true"
    className={`inline-block h-2 w-2 flex-none rounded-full ${
      tone === 'ok' ? 'bg-green-600' : tone === 'warn' ? 'bg-amber-500' : tone === 'bad' ? 'bg-rose-600' : 'bg-zinc-400'
    }`}
  />
);
