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
  whatsappAsk: { enabled: boolean; graceMs: number };
}

/**
 * The few runtime switches the app itself owns. Everything about *how the agent thinks*
 * (instructions, skills, connectors, tool permissions) lives in the CLI's own files.
 */
export class RuntimeControlPlane {
  private rateLimitedUntilMs = 0;

  constructor(private readonly db: BondDatabase) {}

  /** A saved non-negative number, or the default when nothing is saved (an empty value is not 0). */
  private numberSetting(key: string, fallback: number): number {
    const value = this.db.getSetting(key);
    if (value === null || value.trim() === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  public isMasterPaused(): boolean {
    return this.db.getSetting('master_paused') === 'true';
  }

  public setMasterPaused(paused: boolean): void {
    this.db.setSetting('master_paused', paused ? 'true' : 'false');
  }

  /**
   * Groups where the agent may answer members on its own. null (nothing saved) = every active group.
   * Elsewhere it only reads and stores; the Owner's explicit actions (`!bond`, "send to @group",
   * approving a draft) still work everywhere.
   */
  public getAutoReplyGroupJids(): string[] | null {
    const raw = this.db.getSetting('group_auto_reply_jids');
    if (raw === null || raw.trim() === '') return null;
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list.map(String) : null;
    } catch {
      return null;
    }
  }

  public setAutoReplyGroupJids(jids: string[] | null): void {
    this.db.setSetting('group_auto_reply_jids', jids === null ? '' : JSON.stringify(jids));
  }

  public canAutoReplyInGroup(groupJid: string): boolean {
    const allowed = this.getAutoReplyGroupJids();
    return allowed === null || allowed.includes(groupJid);
  }

  /** Internal groups where members may ask the agent read-only look-ups with `#bond …`. */
  public getLookupGroupJids(): string[] {
    try {
      const list = JSON.parse(this.db.getSetting('hashbond_group_jids') ?? '[]');
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      return [];
    }
  }

  public setLookupGroupJids(jids: string[]): void {
    this.db.setSetting('hashbond_group_jids', JSON.stringify(jids));
  }

  public canLookupInGroup(groupJid: string): boolean {
    return this.getLookupGroupJids().includes(groupJid);
  }

  /** Quiet window that bundles rapid-fire messages from one sender into one agent run. */
  public getDebounceMs(): number {
    return this.numberSetting('debounce_ms', 6000);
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

  /** Send items that need the Owner (approvals, permissions) to their WhatsApp "Message yourself" chat. */
  public isWhatsAppAskEnabled(): boolean {
    return this.db.getSetting('wa_ask_enabled') !== 'false';
  }

  public setWhatsAppAskEnabled(enabled: boolean): void {
    this.db.setSetting('wa_ask_enabled', enabled ? 'true' : 'false');
  }

  /** How long to wait before pinging WhatsApp — handled in the web app meanwhile means no ping at all. */
  public getWhatsAppAskGraceMs(): number {
    return this.numberSetting('wa_ask_grace_ms', 60_000);
  }

  public setWhatsAppAskGraceMs(ms: number): void {
    this.db.setSetting('wa_ask_grace_ms', String(Math.max(0, Math.min(30 * 60_000, Math.floor(ms)))));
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
      whatsappAsk: { enabled: this.isWhatsAppAskEnabled(), graceMs: this.getWhatsAppAskGraceMs() },
    };
  }
}
