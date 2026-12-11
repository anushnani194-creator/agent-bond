import { EventEmitter } from 'node:events';
import { isWithinWorkingHours, type RuntimeControlPlane } from '../control/runtimeState.js';
import type { BondDatabase } from '../storage/db.js';
import type { ScheduledJobRecord } from '../types.js';

export interface SchedulerJobExecutor {
  executeScheduledJob(job: ScheduledJobRecord): Promise<string>;
  sendDailyDigest?(summaryText: string): Promise<void>;
  sendApprovalReminder?(approvalId: number, senderName: string): Promise<void>;
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const result = new Set<number>();
  const parts = field.trim().split(',');

  for (const part of parts) {
    if (!part) return null;
    if (part === '*') {
      for (let i = min; i <= max; i++) result.add(i);
      continue;
    }

    const stepMatch = /^(\*|\d+-\d+)\/(\d+)$/.exec(part);
    if (stepMatch) {
      const step = Number(stepMatch[2]);
      if (!Number.isInteger(step) || step <= 0) return null;
      let start = min;
      let end = max;
      if (stepMatch[1] !== '*') {
        const [a, b] = stepMatch[1].split('-').map(Number);
        start = a;
        end = b;
      }
      for (let i = start; i <= end; i += step) {
        if (i >= min && i <= max) result.add(i);
      }
      continue;
    }

    const rangeMatch = /^(\d+)-(\d+)$/.exec(part);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start > end) return null;
      for (let i = start; i <= end; i++) {
        if (i >= min && i <= max) result.add(i);
      }
      continue;
    }

    const num = Number(part);
    if (Number.isInteger(num) && num >= min && num <= max) {
      result.add(num);
      continue;
    }

    return null;
  }

  return result.size > 0 ? result : null;
}

export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields;

  const mins = parseCronField(minF, 0, 59);
  const hours = parseCronField(hourF, 0, 23);
  const doms = parseCronField(domF, 1, 31);
  const mons = parseCronField(monF, 1, 12);
  const dows = parseCronField(dowF, 0, 6);

  if (!mins || !hours || !doms || !mons || !dows) return false;

  return (
    mins.has(date.getMinutes()) &&
    hours.has(date.getHours()) &&
    doms.has(date.getDate()) &&
    mons.has(date.getMonth() + 1) &&
    dows.has(date.getDay())
  );
}

/**
 * Computes the next run ISO timestamp for any preset (`once`, `daily`, `weekly`, `monthly`)
 * or 5-field cron expression (`cron`).
 */
export function computeNextRunAt(
  job: Pick<ScheduledJobRecord, 'cadence' | 'scheduleExpr' | 'runAtIso'>,
  from = new Date()
): string | null {
  const expr = (job.scheduleExpr || job.runAtIso || '').trim();

  if (job.cadence === 'once') {
    const parsed = new Date(job.runAtIso || expr);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.getTime() > from.getTime() ? parsed.toISOString() : null;
  }

  if (job.cadence === 'daily') {
    // Expects "HH:MM" (e.g. "09:00")
    const [h, m] = parseTimeHM(expr);
    const next = new Date(from.getTime());
    next.setSeconds(0, 0);
    next.setHours(h, m, 0, 0);
    if (next.getTime() <= from.getTime()) {
      next.setDate(next.getDate() + 1);
    }
    return next.toISOString();
  }

  if (job.cadence === 'weekly') {
    // Expects "DOW HH:MM" e.g. "1 09:00" (Monday 9:00) or "mon 09:00"
    const [dowToken, hmToken] = expr.split(/\s+/);
    const targetDow = parseDow(dowToken ?? '1');
    const [h, m] = parseTimeHM(hmToken ?? '09:00');
    const next = new Date(from.getTime());
    next.setSeconds(0, 0);
    next.setHours(h, m, 0, 0);
    const diff = (targetDow - next.getDay() + 7) % 7;
    next.setDate(next.getDate() + diff);
    if (next.getTime() <= from.getTime()) {
      next.setDate(next.getDate() + 7);
    }
    return next.toISOString();
  }

  if (job.cadence === 'monthly') {
    // Expects "DOM HH:MM" e.g. "1 09:00"
    const [domToken, hmToken] = expr.split(/\s+/);
    const dom = Math.max(1, Math.min(28, Number(domToken) || 1));
    const [h, m] = parseTimeHM(hmToken ?? '09:00');
    const next = new Date(from.getTime());
    next.setSeconds(0, 0);
    next.setDate(dom);
    next.setHours(h, m, 0, 0);
    if (next.getTime() <= from.getTime()) {
      next.setMonth(next.getMonth() + 1);
      next.setDate(dom);
    }
    return next.toISOString();
  }

  if (job.cadence === 'cron') {
    const cursor = new Date(from.getTime());
    cursor.setSeconds(0, 0);
    cursor.setMinutes(cursor.getMinutes() + 1);
    const maxMinutes = 31 * 24 * 60;
    for (let i = 0; i < maxMinutes; i++) {
      if (matchesCronExpression(expr, cursor)) {
        return cursor.toISOString();
      }
      cursor.setMinutes(cursor.getMinutes() + 1);
    }
    return null;
  }

  return null;
}

function parseTimeHM(hm: string): [number, number] {
  const [hStr, mStr] = hm.split(':');
  const h = Math.max(0, Math.min(23, Number(hStr) || 9));
  const m = Math.max(0, Math.min(59, Number(mStr) || 0));
  return [h, m];
}

function parseDow(token: string): number {
  const map: Record<string, number> = {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
  };
  const lower = token.toLowerCase().slice(0, 3);
  if (lower in map) return map[lower];
  const n = Number(token);
  return Number.isInteger(n) && n >= 0 && n <= 6 ? n : 1;
}

export class BondScheduler extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastDigestDate = '';
  private readonly remindedApprovals = new Set<number>();

  constructor(
    private readonly db: BondDatabase,
    private readonly runtimeState: RuntimeControlPlane,
    private readonly executor: SchedulerJobExecutor,
    private readonly pollIntervalMs = 30_000
  ) {
    super();
  }

  public start(): void {
    if (this.timer) return;
    for (const job of this.db.listScheduledJobs()) {
      if (job.enabled && !job.nextRunAt) {
        const next = computeNextRunAt(job);
        if (next) this.db.updateScheduledJob(job.id, { nextRunAt: next });
      }
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Executes one scheduler tick. Safe to call directly in tests with a simulated `now` Date.
   */
  public async tick(now = new Date()): Promise<{ executedIds: number[]; skippedReason?: string }> {
    if (this.running) return { executedIds: [] };
    this.running = true;
    const executedIds: number[] = [];

    try {
      // Master Manual Pause ALWAYS blocks scheduled jobs!
      if (this.runtimeState.isMasterPaused()) {
        return { executedIds, skippedReason: 'master_paused' };
      }

      const jobs = this.db.listScheduledJobs();
      for (const job of jobs) {
        if (!job.enabled) continue;

        let nextRunIso = job.nextRunAt;
        if (!nextRunIso) {
          nextRunIso = computeNextRunAt(job, new Date(now.getTime() - 60_000));
          if (nextRunIso) this.db.updateScheduledJob(job.id, { nextRunAt: nextRunIso });
        }
        if (!nextRunIso) continue;

        const nextMs = new Date(nextRunIso).getTime();
        if (Number.isNaN(nextMs) || nextMs > now.getTime()) continue;

        const group = job.groupJid ? this.db.getSyncedGroup(job.groupJid) : null;
        const schedule = this.runtimeState.getEffectiveWorkingHours(group);
        if (!job.runDuringSleep && !isWithinWorkingHours(schedule, now)) {
          continue;
        }

        if (group && (!group.isActive || group.isPaused)) {
          continue;
        }

        await this.executeJobInternal(job, now);
        executedIds.push(job.id);
      }

      await this.checkApprovalReminders(now);
      await this.checkDailyDigest(now);

      return { executedIds };
    } finally {
      this.running = false;
    }
  }

  /**
   * Manual "Run Now" test trigger from Web UI or Self-Chat `/runjob <id>`.
   */
  public async runJobNow(jobId: number): Promise<string> {
    if (this.runtimeState.isMasterPaused()) {
      throw new Error('Agent Bond is Paused. Resume first before running scheduled jobs.');
    }
    const job = this.db.getScheduledJobById(jobId);
    if (!job) {
      throw new Error(`Scheduled job #${jobId} not found.`);
    }
    return this.executeJobInternal(job, new Date(), true);
  }

  private async executeJobInternal(
    job: ScheduledJobRecord,
    now: Date,
    manualTrigger = false
  ): Promise<string> {
    try {
      const summary = await this.executor.executeScheduledJob(job);
      const nextRunAt =
        manualTrigger
          ? job.nextRunAt
          : job.cadence === 'once'
            ? null
            : computeNextRunAt(job, new Date(now.getTime() + 1000));

      this.db.updateScheduledJob(job.id, {
        lastRunAt: now.toISOString(),
        lastStatus: 'ok',
        nextRunAt,
        enabled: !manualTrigger && job.cadence === 'once' ? false : job.enabled,
      });

      this.db.addLog('info', 'scheduler', `Executed scheduled job #${job.id} (${job.name}).`, {
        jobId: job.id,
        manualTrigger,
        summary,
      });
      this.emit('job_executed', { jobId: job.id, summary });
      return summary;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.db.updateScheduledJob(job.id, {
        lastRunAt: now.toISOString(),
        lastStatus: `error: ${errMsg.slice(0, 120)}`,
      });
      this.db.addLog('error', 'scheduler', `Scheduled job #${job.id} failed: ${errMsg}`, {
        jobId: job.id,
      });
      throw err;
    }
  }

  private async checkApprovalReminders(now: Date): Promise<void> {
    if (!this.executor.sendApprovalReminder) return;
    const pending = this.db.listApprovals('pending', 50);
    const dayMs = 24 * 60 * 60 * 1000;

    for (const a of pending) {
      if (this.remindedApprovals.has(a.id)) continue;
      const createdMs = new Date(a.createdAt.includes('T') ? a.createdAt : `${a.createdAt}Z`).getTime();
      if (!Number.isNaN(createdMs) && now.getTime() - createdMs >= dayMs) {
        this.remindedApprovals.add(a.id);
        await this.executor.sendApprovalReminder(a.id, a.senderName).catch(() => {});
      }
    }
  }

  private async checkDailyDigest(now: Date): Promise<void> {
    if (!this.executor.sendDailyDigest) return;
    const state = this.runtimeState.getSnapshot();
    if (!state.dailyDigestEnabled) return;

    const todayKey = now.toISOString().slice(0, 10);
    if (this.lastDigestDate === todayKey) return;

    const [targetH, targetM] = parseTimeHM(state.dailyDigestTime || '20:00');
    if (now.getHours() > targetH || (now.getHours() === targetH && now.getMinutes() >= targetM)) {
      this.lastDigestDate = todayKey;
      const stats = this.db.getDailyDigestStats();
      const summaryText = [
        `Daily Owner Digest (${todayKey}):`,
        `• Active groups: ${stats.activeGroups}`,
        `• Tasks completed: ${stats.tasksCompleted}`,
        `• Pending approvals: ${stats.approvalsPending}`,
        `• Restricted alerts blocked: ${stats.restrictedBlocked}`,
        `• Overnight items waiting: ${stats.overnightPending}`,
        `• 1-time DMs sent: ${stats.oneTimeDmsSent}`,
        `• Documents logged: ${stats.documentsLogged}`,
      ].join('\n');
      await this.executor.sendDailyDigest(summaryText).catch(() => {});
    }
  }
}
