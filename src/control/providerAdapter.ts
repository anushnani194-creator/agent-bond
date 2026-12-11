import type { AgentBrain, AgentRunContext } from '../agent/claudeRunner.js';
import type { AgentOutput } from '../types.js';
import type { RuntimeControlPlane } from './runtimeState.js';

export interface ProviderAdapter {
  readonly id: string;
  readonly label: string;
  run(context: AgentRunContext): Promise<AgentOutput>;
}

export function isRateLimitError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return /\b(rate.?limit|429|usage.?limit|5.?hour|too many requests|overloaded|quota)\b/.test(msg);
}

/**
 * T3-inspired Provider Adapter:
 * - Runs Claude Code CLI (Claude Pro) as primary provider.
 * - On Claude Pro 5-hour rate limit: automatically fails over to optional secondary provider
 *   if configured; otherwise pauses gracefully, records rateLimitedUntil, and notifies Owner privately.
 */
export class MultiProviderBrain implements AgentBrain {
  constructor(
    private readonly primary: ProviderAdapter,
    private readonly control: RuntimeControlPlane,
    private readonly options?: {
      fallback?: ProviderAdapter | null;
      cooldownMs?: number;
      onRateLimit?: (info: { provider: string; usedFallback: boolean; reason: string }) => Promise<void> | void;
    }
  ) {}

  public getPrimaryLabel(): string {
    return this.primary.label;
  }

  public getFallbackLabel(): string | null {
    return this.options?.fallback?.label ?? null;
  }

  public async run(context: AgentRunContext): Promise<AgentOutput> {
    if (this.control.isRateLimited()) {
      if (this.options?.fallback) {
        return this.options.fallback.run(context);
      }
      throw new Error(
        `Primary provider (${this.primary.label}) is in rate-limit cooldown until ${this.control.getRateLimitedUntilIso()}.`
      );
    }

    try {
      return await this.primary.run(context);
    } catch (err) {
      if (!isRateLimitError(err)) {
        throw err;
      }

      const reason = err instanceof Error ? err.message : String(err);
      this.control.setRateLimitedFor(this.options?.cooldownMs ?? 15 * 60 * 1000);

      if (this.options?.fallback) {
        await this.options.onRateLimit?.({
          provider: this.primary.label,
          usedFallback: true,
          reason,
        });
        return this.options.fallback.run(context);
      }

      await this.options?.onRateLimit?.({
        provider: this.primary.label,
        usedFallback: false,
        reason,
      });
      throw err;
    }
  }
}
