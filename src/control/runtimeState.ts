import type { BondDatabase } from '../storage/db.js';

/** Which CLI does the thinking. Both run as signed-in subscriptions on this machine. */
export type AgentProvider = 'claude' | 'codex';

export interface RuntimeControlSnapshot {
  masterPaused: boolean;
  debounceMs: number;
  ownerTriggerPrefix: string;
  provider: AgentProvider;
  fallbackEnabled: boolean;
  rateLimitedUntil: string | null;
}

/**
 * The few runtime switches the app itself owns. Everything about *how the agent thinks*
 * (instructions, skills, connectors, tool permissions) lives in the CLI's own files.
 */
export class RuntimeControlPlane {
  private rateLimitedUntilMs = 0;

  constructor(private readonly db: BondDatabase) {}

  public isMasterPaused(): boolean {
    return this.db.getSetting('master_paused') === 'true';
  }

  public setMasterPaused(paused: boolean): void {
    this.db.setSetting('master_paused', paused ? 'true' : 'false');
  }

  /** Quiet window that bundles rapid-fire messages from one sender into one agent run. */
  public getDebounceMs(): number {
    const raw = Number(this.db.getSetting('debounce_ms'));
    return Number.isFinite(raw) && raw >= 0 ? raw : 6000;
  }

  public setDebounceMs(ms: number): void {
    this.db.setSetting('debounce_ms', String(Math.max(0, Math.min(30000, Math.floor(ms)))));
  }

  /** Owner can summon the agent inside a group with e.g. `!bond summarise this`. */
  public getOwnerTriggerPrefix(): string {
    return this.db.getSetting('owner_trigger_prefix')?.trim() || '!bond';
  }

  public getProvider(): AgentProvider {
    return this.db.getSetting('agent_provider') === 'codex' ? 'codex' : 'claude';
  }

  public setProvider(provider: AgentProvider): void {
    this.db.setSetting('agent_provider', provider);
  }

  /** When the main CLI hits its plan's usage limit, use the other one instead of going silent. */
  public isFallbackEnabled(): boolean {
    return this.db.getSetting('agent_fallback') === 'true';
  }

  public setFallbackEnabled(enabled: boolean): void {
    this.db.setSetting('agent_fallback', enabled ? 'true' : 'false');
  }

  public getModel(provider: AgentProvider): string | null {
    return this.db.getSetting(provider === 'claude' ? 'claude_model' : 'codex_model') || null;
  }

  public setModel(provider: AgentProvider, model: string | null): void {
    this.db.setSetting(provider === 'claude' ? 'claude_model' : 'codex_model', model ?? '');
  }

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
    return {
      masterPaused: this.isMasterPaused(),
      debounceMs: this.getDebounceMs(),
      ownerTriggerPrefix: this.getOwnerTriggerPrefix(),
      provider: this.getProvider(),
      fallbackEnabled: this.isFallbackEnabled(),
      rateLimitedUntil: this.getRateLimitedUntilIso(nowMs),
    };
  }
}
