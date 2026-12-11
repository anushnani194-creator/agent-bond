import { describe, expect, it } from 'vitest';
import { runRealWorldSimulation } from '../src/simulation/runSimulation.js';

describe('Agent Bond v2: End-to-End Real-World Usage Simulation (16 Scenarios)', () => {
  it('passes all 16 real-world multi-group, Sync button, Mention-Only, 3-Tier, @Group/@username DM, Pause, Sleep, Scheduler, Hand-Off & Learning scenarios', async () => {
    const report = await runRealWorldSimulation();
    expect(report.scenarios).toHaveLength(16);
    for (const s of report.scenarios) {
      expect(s.passed, `Scenario #${s.id} (${s.name}) failed: ${s.summary}`).toBe(true);
    }
    expect(report.allPassed).toBe(true);
    expect(report.stats.approvedDocsInExcel).toBe(2);
    expect(report.stats.oneTimeDmsSent).toBe(1);
    expect(report.stats.learningProposalsAccepted).toBeGreaterThanOrEqual(1);
  });
});
