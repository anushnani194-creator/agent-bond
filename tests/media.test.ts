import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveAttachmentBuffer, sanitizeFilename } from '../src/media/downloader.js';
import { transcribeVoiceNote } from '../src/media/transcriber.js';
import type { CommandRunner } from '../src/preflight/detector.js';

describe('Media Downloader & Local Whisper Transcriber', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saves valid PDF attachments with SHA-256 hash and blocks path traversal & oversized files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-media-'));
    tmpDirs.push(dir);

    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');

    const saved = saveAttachmentBuffer({
      buffer: Buffer.from('%PDF-1.4 fake invoice'),
      dataDir: dir,
      waMessageId: 'msg-123',
      mimeType: 'application/pdf',
      originalName: '../Acme Invoice #42.pdf',
      maxAttachmentMb: 5,
    });

    expect(saved.mediaType).toBe('pdf');
    expect(saved.sha256).toHaveLength(64);
    expect(fs.existsSync(saved.filePath)).toBe(true);

    expect(() =>
      saveAttachmentBuffer({
        buffer: Buffer.alloc(2 * 1024 * 1024),
        dataDir: dir,
        waMessageId: 'msg-big',
        mimeType: 'application/pdf',
        maxAttachmentMb: 1,
      })
    ).toThrow(/exceeds 1MB/);
  });

  it('transcribes voice notes locally via ffmpeg + whisper-cli and falls back gracefully if missing', async () => {
    const missing = await transcribeVoiceNote('/tmp/fake.ogg', {
      ffmpegBin: null,
      whisperBin: null,
      whisperModel: 'base',
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('ffmpeg');

    const calls: string[] = [];
    const mockRunner: CommandRunner = async (bin, args) => {
      calls.push(path.basename(bin));
      if (bin.includes('whisper-cli')) {
        const ofIdx = args.indexOf('-of');
        if (ofIdx !== -1 && args[ofIdx + 1]) {
          fs.writeFileSync(`${args[ofIdx + 1]}.txt`, 'Please log the Zoho renewal invoice for 8500 rupees\n');
        }
      }
      return { ok: true, stdout: '', stderr: '', code: 0 };
    };

    const res = await transcribeVoiceNote('/tmp/voice.ogg', {
      ffmpegBin: '/usr/bin/ffmpeg',
      whisperBin: '/usr/local/bin/whisper-cli',
      whisperModel: 'base',
      runner: mockRunner,
    });

    expect(res.ok).toBe(true);
    expect(res.transcript).toBe('Please log the Zoho renewal invoice for 8500 rupees');
    expect(calls).toEqual(['ffmpeg', 'whisper-cli']);
  });
});
