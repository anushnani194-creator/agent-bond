import type { AppConfig } from '../types.js';
import type { BondDatabase } from '../storage/db.js';
import { isRateLimitError } from './brain.js';
import type { AgentOrchestrator } from './orchestrator.js';
import {
  backupNow,
  closeFollowUps,
  isQuietHour,
  lastRun,
  listFollowUps,
  markRun,
  quietEndsAt,
  readProactiveSettings,
  rescheduleFollowUp,
  routineEnabled,
  ROUTINES,
  type FollowUp,
} from './proactive.js';

/**
 * Wakes up every minute and does what's due: routines, the agent's own follow-ups, the nightly
 * backup. One thing at a time, never during quiet hours, never while paused or out of Claude.
 */
export class ProactiveEngine {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private backoffUntil = 0;

  constructor(
    private readonly deps: { db: BondDatabase; config: AppConfig; orchestrator: AgentOrchestrator; isPaused: () => boolean; isRateLimited: () => boolean }
  ) {}

  public start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    setTimeout(() => void this.tick(), 20_000).unref?.();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass (exposed for tests with a simulated time). Returns what it did. */
  public async tick(now = new Date()): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    const did: string[] = [];
    try {
      const { db, config } = this.deps;
      // The backup runs whatever else is going on.
      const today = now.toDateString();
      if (now.getHours() >= 3 && db.getSetting('backup_last') !== today) {
        try {
          backupNow(db, config.dataDir, config.agentWorkspaceDir, 30, now);
          db.setSetting('backup_last', today);
          did.push('backup');
        } catch (err) {
          this.deps.orchestrator.log('warn', 'backup', `Backup failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const settings = readProactiveSettings(db);
      if (!settings.enabled || this.deps.isPaused() || this.deps.isRateLimited() || now.getTime() < this.backoffUntil) return did;

      // Follow-ups first: they were promised to someone.
      for (const f of listFollowUps(db).filter((x) => new Date(x.atIso).getTime() <= now.getTime())) {
        if (isQuietHour(settings, now)) {
          rescheduleFollowUp(db, f.id, quietEndsAt(settings, now));
          continue;
        }
        await this.runFollowUp(f);
        did.push(`follow_up:${f.id}`);
        return did; // one agent run per tick
      }

      if (isQuietHour(settings, now)) return did;
      for (const r of ROUTINES) {
        const last = lastRun(db, r.id);
        if (!r.due(now, last) || !routineEnabled(db, settings, r, config.agentWorkspaceDir)) continue;
        await this.runRoutine(r.id, now);
        did.push(r.id);
        return did;
      }
      return did;
    } finally {
      this.busy = false;
    }
  }

  /** Runs a routine now (also the "Run now" button and `#brief`). */
  public async runRoutine(id: string, now = new Date()): Promise<string> {
    const r = ROUTINES.find((x) => x.id === id);
    if (!r) throw new Error(`No routine called ${id}`);
    const { db, orchestrator } = this.deps;
    const last = lastRun(db, r.id);
    markRun(db, r.id, now.getTime()); // mark first: a failing routine must not retry every minute
    try {
      return await orchestrator.runProactive(r.name, r.prompt(now, last), { model: r.model, routineId: r.id });
    } catch (err) {
      if (isRateLimitError(err)) {
        markRun(db, r.id, last); // try again when Claude is back
        this.backoffUntil = Date.now() + 30 * 60_000;
      }
      orchestrator.log('warn', 'proactive', `${r.name} didn't run: ${err instanceof Error ? err.message : String(err)}`);
      return 'error';
    }
  }

  private async runFollowUp(f: FollowUp): Promise<void> {
    const { db, orchestrator } = this.deps;
    closeFollowUps(db, [f.id], 'done');
    const set = new Date(f.createdMs).toLocaleString();
    try {
      if (f.groupJid && db.getSyncedGroup(f.groupJid)?.isActive) {
        await orchestrator.followUpInGroup(
          f.groupJid,
          [
            `Follow-up you set on ${set}: "${f.about}".`,
            'Look at the conversation since then. If it is still open, post a short, natural nudge in the group (mention the person by name).',
            'If it was already handled, do not post anything (should_reply: false).',
          ].join(' ')
        );
      } else {
        await orchestrator.runProactive(
          'Follow-up',
          [
            `A follow-up you set on ${set} is due now: "${f.about}".`,
            'Check whether it is still open (tools/history, connectors, memory). Then tell the Owner in 1–3 lines what the status is and what you suggest,',
            'or do it yourself if it is something you can do without them. If it turns out to be done already, say so in one line.',
          ].join('\n'),
          { always: true, routineId: `follow_up:${f.id}` }
        );
      }
    } catch (err) {
      if (isRateLimitError(err)) {
        // Put it back for when Claude is available again.
        const list = listFollowUps(db, true);
        const again = list.find((x) => x.id === f.id);
        if (again) {
          again.status = 'open';
          again.atIso = new Date(Date.now() + 30 * 60_000).toISOString();
          db.setSetting('follow_ups', JSON.stringify(list));
        }
        this.backoffUntil = Date.now() + 30 * 60_000;
      }
      orchestrator.log('warn', 'proactive', `Follow-up #${f.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
