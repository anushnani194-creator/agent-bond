import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureWorkspaceInitialized, loadConfig } from '../src/config.js';
import { LearningEngine } from '../src/learning/reflector.js';
import { resolveSafeLearningTarget } from '../src/learning/versioning.js';
import { BondDatabase } from '../src/storage/db.js';

describe('Phase 5: 3-Layer Memory & Owner-Grounded Self-Improvement Loop', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('blocks unsafe learning paths outside memory/*.md and .claude/skills/*/SKILL.md', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-sec-'));
    tmpDirs.push(tmp);
    expect(() => resolveSafeLearningTarget(tmp, '../package.json')).toThrow();
    expect(() => resolveSafeLearningTarget(tmp, 'memory/vendors.example.md')).toThrow();
    expect(() => resolveSafeLearningTarget(tmp, '.mcp.json')).toThrow();
    expect(resolveSafeLearningTarget(tmp, 'memory/vendors.md')).toContain('vendors.md');
    expect(resolveSafeLearningTarget(tmp, '.claude/skills/invoice-processing/SKILL.md')).toContain(
      'SKILL.md'
    );
  });

  it('synthesizes Owner feedback into proposals, accepts with backup, and rolls back cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-learn-'));
    tmpDirs.push(tmp);

    const config = loadConfig({
      DATA_DIR: path.join(tmp, 'data'),
      AGENT_WORKSPACE_DIR: path.join(tmp, 'workspace'),
    });
    ensureWorkspaceInitialized(config);

    // Seed initial memory files
    const vendorsPath = path.join(config.agentWorkspaceDir, 'memory', 'vendors.md');
    const prefsPath = path.join(config.agentWorkspaceDir, 'memory', 'preferences.md');
    fs.writeFileSync(vendorsPath, '# Vendors\n', 'utf8');
    fs.writeFileSync(prefsPath, '# Preferences\n', 'utf8');

    const db = new BondDatabase(':memory:');
    const engine = new LearningEngine(config, db);

    // Capture 2 Owner-grounded signals: a manual vendor rule + an approval reply edit
    db.addFeedback({
      source: 'manual_teach',
      afterText: 'Always categorize AWS Bangalore under Cloud Infrastructure with 18% GST.',
      note: 'Direct Owner rule',
    });
    db.addFeedback({
      source: 'approval_edit',
      beforeText: 'Logged AWS invoice, will pay Friday.',
      afterText: 'Got AWS invoice — queued for review.',
      note: 'Never promise exact payout dates in the WhatsApp group.',
    });

    const { created, proposals } = await engine.runReflection();
    expect(created).toBe(2);
    expect(db.listFeedback(true)).toHaveLength(0); // All consumed

    const vendorProposal = proposals.find((p) => p.targetPath === 'memory/vendors.md')!;
    const prefProposal = proposals.find((p) => p.targetPath === 'memory/preferences.md')!;
    expect(vendorProposal).toBeDefined();
    expect(prefProposal).toBeDefined();

    // Accept vendor proposal -> file updated + versioned backup written
    await engine.acceptProposal(vendorProposal.id);
    const updatedVendors = fs.readFileSync(vendorsPath, 'utf8');
    expect(updatedVendors).toContain('AWS Bangalore');
    expect(updatedVendors).toContain('18% GST');

    // Dismiss preference proposal
    await engine.dismissProposal(prefProposal.id);
    expect(db.getLearningProposalById(prefProposal.id)?.status).toBe('dismissed');
    expect(fs.readFileSync(prefsPath, 'utf8')).toBe('# Preferences\n');

    // Rollback accepted vendor proposal -> exact original content restored!
    await engine.rollbackProposal(vendorProposal.id);
    expect(fs.readFileSync(vendorsPath, 'utf8')).toBe('# Vendors\n');
    expect(db.getLearningProposalById(vendorProposal.id)?.status).toBe('rolled_back');

    db.close();
  });
});
