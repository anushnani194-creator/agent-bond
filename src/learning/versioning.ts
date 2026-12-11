import fs from 'node:fs';
import path from 'node:path';

export function resolveSafeLearningTarget(workspaceDir: string, relTargetPath: string): string {
  const clean = relTargetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const isMemory = clean.startsWith('memory/') && clean.endsWith('.md') && !clean.endsWith('.example.md');
  const isSkill = clean.startsWith('.claude/skills/') && clean.endsWith('/SKILL.md');
  if (!isMemory && !isSkill) {
    throw new Error(`Invalid learning target path: ${relTargetPath}`);
  }
  const root = path.resolve(workspaceDir);
  const full = path.resolve(root, clean);
  if (!full.startsWith(root + path.sep)) {
    throw new Error('Path traversal blocked');
  }
  return full;
}

export function readWorkspaceTarget(workspaceDir: string, relTargetPath: string): string {
  const full = resolveSafeLearningTarget(workspaceDir, relTargetPath);
  if (!fs.existsSync(full)) return '';
  return fs.readFileSync(full, 'utf8');
}

export function applyVersionedUpdate(
  workspaceDir: string,
  relTargetPath: string,
  newContent: string
): { backupPath: string } {
  const full = resolveSafeLearningTarget(workspaceDir, relTargetPath);
  const historyDir = path.join(workspaceDir, '.history');
  fs.mkdirSync(historyDir, { recursive: true });
  fs.mkdirSync(path.dirname(full), { recursive: true });

  const safeSlug = relTargetPath.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(historyDir, `${stamp}_${safeSlug}.bak`);

  const previous = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
  fs.writeFileSync(backupPath, previous, 'utf8');
  fs.writeFileSync(full, newContent, 'utf8');

  return { backupPath };
}

export function rollbackVersionedUpdate(
  workspaceDir: string,
  relTargetPath: string,
  backupPath: string
): void {
  const full = resolveSafeLearningTarget(workspaceDir, relTargetPath);
  const historyRoot = path.resolve(workspaceDir, '.history');
  const resolvedBackup = path.resolve(backupPath);
  if (!resolvedBackup.startsWith(historyRoot + path.sep) || !fs.existsSync(resolvedBackup)) {
    throw new Error('Backup snapshot not found for rollback');
  }
  const prevContent = fs.readFileSync(resolvedBackup, 'utf8');
  fs.writeFileSync(full, prevContent, 'utf8');
}
