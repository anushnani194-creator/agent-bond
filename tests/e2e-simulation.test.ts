import { describe, expect, it } from 'vitest';
import { runRealWorldSimulation } from '../src/simulation/runSimulation.js';

describe('Phase 6: End-to-End Real-World Usage Simulation (10 Scenarios)', () => {
  it('passes all 10 real-world WhatsApp + Voice + Approval + Memory + Learning scenarios', async () => {
    const report = await runRealWorldSimulation();
    for (const s of report.scenarios) {
      expect(s.passed, `Scenario #${s.id} (${s.name}) failed: ${s.summary}`).toBe(true);
    }
    expect(report.allPassed).toBe(true);
    expect(report.stats.approvedDocsInExcel).toBe(2);
    expect(report.stats.learningProposalsAccepted).toBeGreaterThanOrEqual(1);
  });
});
