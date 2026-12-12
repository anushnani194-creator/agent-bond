import { isRateLimitError, limitResetAt, type AgentBrain, type AgentResult, type AgentRunContext } from '../agent/brain.js';
import type { AgentProvider, RuntimeControlPlane } from './runtimeState.js';

/**
 * Picks the CLI chosen on the Agent page (Claude or Codex). When that CLI hits its plan's usage
 * limit and fallback is on, the other CLI answers instead. A resumed session always goes back to
 * the CLI that started it.
 */
export class ProviderBrain implements AgentBrain {
  constructor(
    private readonly brains: Record<AgentProvider, AgentBrain>,
    private readonly control: RuntimeControlPlane,
    private readonly onFallback?: (info: { from: AgentProvider; to: AgentProvider; reason: string }) => void
  ) {}

  public async run(context: AgentRunContext): Promise<AgentResult> {
    if (context.resume) return this.brains[context.resume.provider].run(context);

    const primary = this.control.getProvider();
    const other: AgentProvider = primary === 'claude' ? 'codex' : 'claude';
    const fallback = this.control.isFallbackEnabled();

    if (this.control.isRateLimited() && fallback) {
      return this.brains[other].run(context);
    }
    try {
      return await this.brains[primary].run(context);
    } catch (err) {
      if (!isRateLimitError(err)) throw err;
      this.control.setRateLimitedFor(Math.max(60_000, limitResetAt(err) - Date.now()));
      if (!fallback) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      this.onFallback?.({ from: primary, to: other, reason });
      return this.brains[other].run(context);
    }
  }
}
