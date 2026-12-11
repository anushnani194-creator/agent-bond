import type { BondDatabase } from '../storage/db.js';
import type {
  ActiveControlSurface,
  ControlSurfaceMode,
  SyncedGroupRecord,
  WorkingHoursSchedule,
} from '../types.js';

export const DEFAULT_WORKING_HOURS: WorkingHoursSchedule = {
  enabled: false,
  timezone: 'Asia/Kolkata',
  days: [1, 2, 3, 4, 5, 6], // Mon-Sat
  startTime: '09:00',
  endTime: '19:00',
};

export interface RuntimeControlSnapshot {
  masterPaused: boolean;
  strictBlackoutPause: boolean;
  fullAutoMode: boolean;
  debounceMs: number;
  ownerTriggerPrefix: string;
  controlSurfaceMode: ControlSurfaceMode;
  activeControlSurface: ActiveControlSurface;
  webAppActive: boolean;
  phoneTakeoverActive: boolean;
  workingHours: WorkingHoursSchedule;
  rateLimitedUntil: string | null;
  dailyDigestEnabled: boolean;
  dailyDigestTime: string;
}

function parseTimeMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

export function getZonedDayAndMinutes(
  date: Date,
  timezone: string
): { dayOfWeek: number; minutes: number } {
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);

    const wd = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
    const hrRaw = Number(parts.find((p) => p.type === 'hour')?.value ?? '9');
    const hr = hrRaw === 24 ? 0 : hrRaw;
    const min = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    return { dayOfWeek: weekdayMap[wd] ?? date.getDay(), minutes: hr * 60 + min };
  } catch {
    return { dayOfWeek: date.getDay(), minutes: date.getHours() * 60 + date.getMinutes() };
  }
}

export function isWithinWorkingHours(
  schedule: WorkingHoursSchedule,
  now: Date = new Date()
): boolean {
  if (!schedule.enabled) return true;
  const { dayOfWeek, minutes } = getZonedDayAndMinutes(now, schedule.timezone);
  if (!schedule.days.includes(dayOfWeek)) return false;

  const start = parseTimeMinutes(schedule.startTime);
  const end = parseTimeMinutes(schedule.endTime);
  if (start <= end) {
    return minutes >= start && minutes < end;
  }
  // Overnight shift (e.g. 22:00 -> 06:00)
  return minutes >= start || minutes < end;
}

export class RuntimeControlPlane {
  private readonly webHeartbeats = new Map<string, { lastSeenMs: number; visible: boolean }>();
  private phoneTakeoverUntilMs = 0;
  private rateLimitedUntilMs = 0;

  constructor(
    private readonly db: BondDatabase,
    private readonly webIdleTimeoutMs = 45_000
  ) {}

  // -------------------- Master Kill Switch --------------------

  public isMasterPaused(): boolean {
    return this.db.getSetting('master_paused') === 'true';
  }

  public setMasterPaused(paused: boolean): void {
    this.db.setSetting('master_paused', paused ? 'true' : 'false');
  }

  public isStrictBlackoutPause(): boolean {
    return this.db.getSetting('strict_blackout_pause') === 'true';
  }

  public setStrictBlackoutPause(enabled: boolean): void {
    this.db.setSetting('strict_blackout_pause', enabled ? 'true' : 'false');
  }

  public isFullAutoMode(): boolean {
    return this.db.getSetting('full_auto_mode') === 'true';
  }

  public setFullAutoMode(enabled: boolean): void {
    this.db.setSetting('full_auto_mode', enabled ? 'true' : 'false');
  }

  public getDebounceMs(): number {
    const raw = Number(this.db.getSetting('debounce_ms'));
    return Number.isFinite(raw) && raw >= 0 ? raw : 6000;
  }

  public setDebounceMs(ms: number): void {
    this.db.setSetting('debounce_ms', String(Math.max(0, Math.min(30000, Math.floor(ms)))));
  }

  public getOwnerTriggerPrefix(): string {
    return this.db.getSetting('owner_trigger_prefix')?.trim() || '!bond';
  }

  public setOwnerTriggerPrefix(prefix: string): void {
    this.db.setSetting('owner_trigger_prefix', prefix.trim() || '!bond');
  }

  // -------------------- Daily Digest --------------------

  public getDailyDigestConfig(): { enabled: boolean; time: string } {
    return {
      enabled: this.db.getSetting('daily_digest_enabled') !== 'false',
      time: this.db.getSetting('daily_digest_time') || '20:00',
    };
  }

  public setDailyDigestConfig(enabled: boolean, time: string): void {
    this.db.setSetting('daily_digest_enabled', enabled ? 'true' : 'false');
    this.db.setSetting('daily_digest_time', time.trim() || '20:00');
  }

  // -------------------- Working Hours --------------------

  public getGlobalWorkingHours(): WorkingHoursSchedule {
    const raw = this.db.getSetting('working_hours_json');
    if (!raw) return { ...DEFAULT_WORKING_HOURS };
    try {
      const parsed = JSON.parse(raw) as Partial<WorkingHoursSchedule>;
      return {
        enabled: Boolean(parsed.enabled),
        timezone: parsed.timezone || DEFAULT_WORKING_HOURS.timezone,
        days: Array.isArray(parsed.days) ? parsed.days : DEFAULT_WORKING_HOURS.days,
        startTime: parsed.startTime || DEFAULT_WORKING_HOURS.startTime,
        endTime: parsed.endTime || DEFAULT_WORKING_HOURS.endTime,
      };
    } catch {
      return { ...DEFAULT_WORKING_HOURS };
    }
  }

  public setGlobalWorkingHours(schedule: WorkingHoursSchedule): void {
    this.db.setSetting('working_hours_json', JSON.stringify(schedule));
  }

  public getEffectiveWorkingHours(group: SyncedGroupRecord | null): WorkingHoursSchedule {
    if (group?.workingHoursJson) {
      try {
        return JSON.parse(group.workingHoursJson) as WorkingHoursSchedule;
      } catch {
        // fallback to global
      }
    }
    return this.getGlobalWorkingHours();
  }

  public getGroupOperatingState(
    group: SyncedGroupRecord,
    now: Date = new Date()
  ): 'active' | 'paused' | 'sleeping' {
    if (this.isMasterPaused() || group.isPaused) return 'paused';
    const schedule = this.getEffectiveWorkingHours(group);
    return isWithinWorkingHours(schedule, now) ? 'active' : 'sleeping';
  }

  // -------------------- Web App <-> Self-Chat Smart Hand-Off --------------------

  public getControlSurfaceMode(): ControlSurfaceMode {
    const raw = this.db.getSetting('control_surface_mode');
    if (raw === 'force_self_chat' || raw === 'web_only') return raw;
    return 'auto';
  }

  public setControlSurfaceMode(mode: ControlSurfaceMode): void {
    this.db.setSetting('control_surface_mode', mode);
    if (mode !== 'force_self_chat') {
      this.phoneTakeoverUntilMs = 0;
    }
  }

  public recordWebHeartbeat(clientId: string, visible: boolean, nowMs = Date.now()): void {
    if (!visible) {
      this.webHeartbeats.delete(clientId);
      return;
    }
    this.webHeartbeats.set(clientId, { lastSeenMs: nowMs, visible: true });
    // Explicit fresh Web visibility clears expired takeover
    if (nowMs > this.phoneTakeoverUntilMs) {
      this.phoneTakeoverUntilMs = 0;
    }
  }

  public removeWebClient(clientId: string): void {
    this.webHeartbeats.delete(clientId);
  }

  public isWebAppActive(nowMs = Date.now()): boolean {
    for (const [id, entry] of this.webHeartbeats.entries()) {
      if (nowMs - entry.lastSeenMs > this.webIdleTimeoutMs) {
        this.webHeartbeats.delete(id);
      } else if (entry.visible) {
        return true;
      }
    }
    return false;
  }

  /**
   * Called when Owner explicitly runs `/takeover` on WhatsApp Self-Chat
   * (e.g. left Web App open on desk PC and walked away with phone).
   */
  public triggerPhoneTakeover(durationMs = 2 * 60 * 60 * 1000, nowMs = Date.now()): void {
    this.phoneTakeoverUntilMs = nowMs + durationMs;
  }

  public clearPhoneTakeover(): void {
    this.phoneTakeoverUntilMs = 0;
  }

  public isPhoneTakeoverActive(nowMs = Date.now()): boolean {
    return nowMs < this.phoneTakeoverUntilMs;
  }

  public getActiveControlSurface(nowMs = Date.now()): ActiveControlSurface {
    const mode = this.getControlSurfaceMode();
    if (mode === 'web_only') return 'web';
    if (mode === 'force_self_chat') return 'self_chat';
    if (this.isPhoneTakeoverActive(nowMs)) return 'self_chat';
    return this.isWebAppActive(nowMs) ? 'web' : 'self_chat';
  }

  public isSelfChatNotificationActive(nowMs = Date.now()): boolean {
    return this.getActiveControlSurface(nowMs) === 'self_chat';
  }

  // -------------------- Claude Pro Rate-Limit State --------------------

  public setRateLimitedFor(durationMs: number, nowMs = Date.now()): void {
    this.rateLimitedUntilMs = nowMs + durationMs;
  }

  public isRateLimited(nowMs = Date.now()): boolean {
    if (this.rateLimitedUntilMs === 0) return false;
    if (nowMs >= this.rateLimitedUntilMs) {
      this.rateLimitedUntilMs = 0;
      return false;
    }
    return true;
  }

  public getRateLimitedUntilIso(nowMs = Date.now()): string | null {
    return this.isRateLimited(nowMs) ? new Date(this.rateLimitedUntilMs).toISOString() : null;
  }

  public getSnapshot(nowMs = Date.now()): RuntimeControlSnapshot {
    const digest = this.getDailyDigestConfig();
    return {
      masterPaused: this.isMasterPaused(),
      strictBlackoutPause: this.isStrictBlackoutPause(),
      fullAutoMode: this.isFullAutoMode(),
      debounceMs: this.getDebounceMs(),
      ownerTriggerPrefix: this.getOwnerTriggerPrefix(),
      controlSurfaceMode: this.getControlSurfaceMode(),
      activeControlSurface: this.getActiveControlSurface(nowMs),
      webAppActive: this.isWebAppActive(nowMs),
      phoneTakeoverActive: this.isPhoneTakeoverActive(nowMs),
      workingHours: this.getGlobalWorkingHours(),
      rateLimitedUntil: this.getRateLimitedUntilIso(nowMs),
      dailyDigestEnabled: digest.enabled,
      dailyDigestTime: digest.time,
    };
  }
}
