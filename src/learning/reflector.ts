import type { BondDatabase } from '../storage/db.js';
import type {
  AppConfig,
  FeedbackRecord,
  LearningProposalRecord,
  ProposalTargetType,
} from '../types.js';
import type { LearningController } from '../web/server.js';
import {
  applyVersionedUpdate,
  readWorkspaceTarget,
  rollbackVersionedUpdate,
} from './versioning.js';

export interface ProposedUpgrade {
  targetType: ProposalTargetType;
  targetPath: string;
  title: string;
  rationale: string;
  proposedContent: string;
}

export type ProposalSynthesizer = (
  feedback: FeedbackRecord[],
  workspaceDir: string
) => Promise<ProposedUpgrade[]>;

/**
 * Deterministic Owner-grounded proposal synthesizer.
 * Turns unprocessed Owner edits, manual group rules, and Teach Agent notes
 * into clean Markdown memory/skill diff proposals without risking prompt injection
 * from non-Owner group members.
 */
export const deterministicSynthesizer: ProposalSynthesizer = async (feedback, workspaceDir) => {
  const byTarget = new Map<
    string,
    { targetType: ProposalTargetType; titles: string[]; bullets: string[]; rationales: string[] }
  >();

  const dateTag = new Date().toISOString().slice(0, 10);

  for (const fb of feedback) {
    const lesson = formatLessonFromFeedback(fb);
    if (!lesson) continue;

    const { targetType, targetPath, label } = classifyFeedbackTarget(lesson, fb);
    const group = byTarget.get(targetPath) ?? {
      targetType,
      titles: [],
      bullets: [],
      rationales: [],
    };
    group.titles.push(label);
    group.bullets.push(`- [${dateTag}] ${lesson}`);
    group.rationales.push(`${fb.source}: ${fb.note || 'Owner feedback'}`);
    byTarget.set(targetPath, group);
  }

  const upgrades: ProposedUpgrade[] = [];
  for (const [targetPath, group] of byTarget.entries()) {
    const before = readWorkspaceTarget(workspaceDir, targetPath).trimEnd();
    const dedupedBullets = group.bullets.filter((b) => !before.includes(b.slice(14)));
    if (dedupedBullets.length === 0) continue;

    const proposedContent = `${before ? before + '\n' : ''}${dedupedBullets.join('\n')}\n`;
    upgrades.push({
      targetType: group.targetType,
      targetPath,
      title: `Update ${targetPath} (${dedupedBullets.length} Owner lesson${dedupedBullets.length > 1 ? 's' : ''})`,
      rationale: [...new Set(group.rationales)].join(' | '),
      proposedContent,
    });
  }

  return upgrades;
};

function formatLessonFromFeedback(fb: FeedbackRecord): string {
  if (fb.source === 'manual_teach' || fb.source === 'owner_group_message') {
    return (fb.afterText ?? fb.note).trim();
  }
  if (fb.source === 'approval_edit') {
    const parts: string[] = [];
    if (fb.note && !fb.note.startsWith('Owner edited drafted')) {
      parts.push(fb.note.trim());
    }
    if (fb.beforeText && fb.afterText) {
      parts.push(`Prefer reply style "${fb.afterText.trim()}" over "${fb.beforeText.trim()}".`);
    }
    return parts.join(' ').trim();
  }
  if (fb.source === 'approval_reject') {
    return `Avoid rejected action/reply (${fb.note.trim()}). Original draft: "${(fb.beforeText ?? '').trim()}"`;
  }
  return '';
}

function classifyFeedbackTarget(
  lesson: string,
  fb: FeedbackRecord
): { targetType: ProposalTargetType; targetPath: string; label: string } {
  const lower = lesson.toLowerCase();
  const noteLower = fb.note.toLowerCase();

  if (/\b(skill|extraction|invoice checklist|line item|split tax|pdf)\b/.test(lower)) {
    return {
      targetType: 'skill',
      targetPath: '.claude/skills/invoice-processing/SKILL.md',
      label: 'Invoice skill refinement',
    };
  }
  if (
    fb.source === 'approval_edit' &&
    !/\b(vendor|gst|gstin|vat|tds|category|categorize)\b/.test(noteLower)
  ) {
    return {
      targetType: 'memory',
      targetPath: 'memory/preferences.md',
      label: 'Owner reply preference',
    };
  }
  if (/\b(vendor|gst|gstin|vat|tds|category|categorize|cloud|aws|stripe|zoho|figma|acme)\b/.test(lower)) {
    return {
      targetType: 'memory',
      targetPath: 'memory/vendors.md',
      label: 'Vendor rule',
    };
  }
  if (/\b(team|role|manager|accountant|member|rahul|priya)\b/.test(lower)) {
    return {
      targetType: 'memory',
      targetPath: 'memory/team.md',
      label: 'Team context',
    };
  }
  if (/\b(never|always|tone|reply|promise|payout|polite|concise|prefer)\b/.test(lower)) {
    return {
      targetType: 'memory',
      targetPath: 'memory/preferences.md',
      label: 'Owner preference',
    };
  }
  return {
    targetType: 'memory',
    targetPath: 'memory/decisions.md',
    label: 'Owner decision',
  };
}

export class LearningEngine implements LearningController {
  private readonly synthesizer: ProposalSynthesizer;

  constructor(
    private readonly config: AppConfig,
    private readonly db: BondDatabase,
    synthesizer?: ProposalSynthesizer
  ) {
    this.synthesizer = synthesizer ?? deterministicSynthesizer;
  }

  public async runReflection(): Promise<{ created: number; proposals: LearningProposalRecord[] }> {
    const unprocessed = this.db.listFeedback(true, 100);
    if (unprocessed.length === 0) {
      return { created: 0, proposals: [] };
    }

    const upgrades = await this.synthesizer(unprocessed, this.config.agentWorkspaceDir);
    const created: LearningProposalRecord[] = [];

    for (const u of upgrades) {
      const beforeContent = readWorkspaceTarget(this.config.agentWorkspaceDir, u.targetPath);
      const rec = this.db.createLearningProposal({
        targetType: u.targetType,
        targetPath: u.targetPath,
        title: u.title,
        rationale: u.rationale,
        beforeContent,
        proposedContent: u.proposedContent,
      });
      created.push(rec);
    }

    this.db.markFeedbackProcessed(unprocessed.map((f) => f.id));
    this.db.addLog(
      'info',
      'learning',
      `Reflection reviewed ${unprocessed.length} Owner feedback item(s) and created ${created.length} proposal(s).`
    );

    return { created: created.length, proposals: created };
  }

  public async acceptProposal(id: number): Promise<void> {
    const proposal = this.db.getLearningProposalById(id);
    if (!proposal) throw new Error(`Proposal #${id} not found.`);
    if (proposal.status !== 'pending') {
      throw new Error(`Proposal #${id} is already ${proposal.status}.`);
    }

    const { backupPath } = applyVersionedUpdate(
      this.config.agentWorkspaceDir,
      proposal.targetPath,
      proposal.proposedContent
    );
    this.db.updateLearningProposalStatus(id, 'accepted', backupPath);
    this.db.addLog('info', 'learning', `Accepted learning proposal #${id} -> ${proposal.targetPath}`, {
      backupPath,
    });
  }

  public async dismissProposal(id: number): Promise<void> {
    const proposal = this.db.getLearningProposalById(id);
    if (!proposal) throw new Error(`Proposal #${id} not found.`);
    if (proposal.status !== 'pending') {
      throw new Error(`Proposal #${id} is already ${proposal.status}.`);
    }
    this.db.updateLearningProposalStatus(id, 'dismissed');
    this.db.addLog('info', 'learning', `Dismissed learning proposal #${id}.`);
  }

  public async rollbackProposal(id: number): Promise<void> {
    const proposal = this.db.getLearningProposalById(id);
    if (!proposal) throw new Error(`Proposal #${id} not found.`);
    if (proposal.status !== 'accepted' || !proposal.backupPath) {
      throw new Error(`Proposal #${id} cannot be rolled back (status=${proposal.status}).`);
    }

    rollbackVersionedUpdate(
      this.config.agentWorkspaceDir,
      proposal.targetPath,
      proposal.backupPath
    );
    this.db.updateLearningProposalStatus(id, 'rolled_back');
    this.db.addLog('warn', 'learning', `Rolled back learning proposal #${id} on ${proposal.targetPath}.`);
  }
}
