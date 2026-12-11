import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MediaType } from '../types.js';

const MIME_TO_EXT: Record<string, { ext: string; mediaType: MediaType }> = {
  'application/pdf': { ext: '.pdf', mediaType: 'pdf' },
  'image/jpeg': { ext: '.jpg', mediaType: 'image' },
  'image/jpg': { ext: '.jpg', mediaType: 'image' },
  'image/png': { ext: '.png', mediaType: 'image' },
  'image/webp': { ext: '.webp', mediaType: 'image' },
  'audio/ogg': { ext: '.ogg', mediaType: 'audio' },
  'audio/ogg; codecs=opus': { ext: '.ogg', mediaType: 'audio' },
  'audio/mpeg': { ext: '.mp3', mediaType: 'audio' },
  'audio/mp4': { ext: '.m4a', mediaType: 'audio' },
  'audio/wav': { ext: '.wav', mediaType: 'audio' },
  'text/csv': { ext: '.csv', mediaType: 'document' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    ext: '.xlsx',
    mediaType: 'document',
  },
};

export interface SavedAttachment {
  filePath: string;
  sha256: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes: number;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'file');
  return base.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'file';
}

export function resolveMimeInfo(
  mimeType: string | undefined,
  fileName?: string
): { ext: string; mediaType: MediaType; normalizedMime: string } | null {
  const cleanMime = (mimeType ?? '').toLowerCase().trim();
  if (cleanMime && MIME_TO_EXT[cleanMime]) {
    return { ...MIME_TO_EXT[cleanMime], normalizedMime: cleanMime };
  }
  const baseMime = cleanMime.split(';')[0]?.trim() ?? '';
  if (baseMime && MIME_TO_EXT[baseMime]) {
    return { ...MIME_TO_EXT[baseMime], normalizedMime: baseMime };
  }
  const ext = path.extname(fileName ?? '').toLowerCase();
  for (const [mime, info] of Object.entries(MIME_TO_EXT)) {
    if (info.ext === ext) {
      return { ...info, normalizedMime: mime };
    }
  }
  return null;
}

export function saveAttachmentBuffer(input: {
  buffer: Buffer;
  dataDir: string;
  waMessageId: string;
  mimeType?: string;
  originalName?: string;
  maxAttachmentMb: number;
}): SavedAttachment {
  const maxBytes = input.maxAttachmentMb * 1024 * 1024;
  if (input.buffer.length > maxBytes) {
    throw new Error(
      `Attachment exceeds ${input.maxAttachmentMb}MB limit (${(input.buffer.length / (1024 * 1024)).toFixed(2)}MB).`
    );
  }

  const info = resolveMimeInfo(input.mimeType, input.originalName);
  if (!info) {
    throw new Error(`Unsupported attachment type: ${input.mimeType ?? input.originalName ?? 'unknown'}`);
  }

  const sha256 = sha256Buffer(input.buffer);
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const targetDir = path.join(input.dataDir, 'attachments', ym);
  fs.mkdirSync(targetDir, { recursive: true });

  const safeId = sanitizeFilename(input.waMessageId).slice(0, 24);
  const safeBase = input.originalName
    ? sanitizeFilename(path.parse(input.originalName).name)
    : info.mediaType;
  const filePath = path.join(targetDir, `${safeId}_${safeBase}${info.ext}`);

  fs.writeFileSync(filePath, input.buffer);

  return {
    filePath,
    sha256,
    mimeType: info.normalizedMime,
    mediaType: info.mediaType,
    sizeBytes: input.buffer.length,
  };
}
