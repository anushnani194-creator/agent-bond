import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultCommandRunner, type CommandRunner } from '../preflight/detector.js';

export interface TranscriptionResult {
  ok: boolean;
  transcript: string | null;
  engine: string | null;
  error: string | null;
}

export interface TranscriberOptions {
  ffmpegBin: string | null;
  whisperBin: string | null;
  whisperModel: string;
  runner?: CommandRunner;
}

/**
 * Transcribes a WhatsApp voice note (.ogg/opus) 100% locally on Linux:
 * 1) ffmpeg converts audio -> 16kHz mono WAV
 * 2) Local Whisper (whisper-cli / whisper-cpp / faster-whisper / whisper) transcribes WAV -> text
 */
export async function transcribeVoiceNote(
  audioFilePath: string,
  options: TranscriberOptions
): Promise<TranscriptionResult> {
  const runner = options.runner ?? defaultCommandRunner;

  if (!options.ffmpegBin) {
    return {
      ok: false,
      transcript: null,
      engine: null,
      error: 'ffmpeg is not installed; cannot convert WhatsApp voice note.',
    };
  }
  if (!options.whisperBin) {
    return {
      ok: false,
      transcript: null,
      engine: null,
      error: 'Local Whisper CLI is not installed; voice note cannot be transcribed yet.',
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bond-stt-'));
  const wavPath = path.join(tmpDir, 'voice.wav');

  try {
    const conv = await runner(
      options.ffmpegBin,
      ['-y', '-i', audioFilePath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
      30000
    );
    if (!conv.ok) {
      return {
        ok: false,
        transcript: null,
        engine: 'ffmpeg',
        error: `ffmpeg failed: ${conv.stderr || 'unknown error'}`,
      };
    }

    const binBase = path.basename(options.whisperBin).toLowerCase();

    if (binBase.includes('whisper-cli') || binBase.includes('whisper-cpp')) {
      // whisper.cpp CLI style
      const modelArg = options.whisperModel;
      const outBase = path.join(tmpDir, 'transcript');
      const args = ['-f', wavPath, '-otxt', '-of', outBase, '-nt'];
      if (modelArg && fs.existsSync(modelArg)) {
        args.unshift('-m', modelArg);
      }
      const res = await runner(options.whisperBin, args, 120000);
      const txtPath = `${outBase}.txt`;
      const text = fs.existsSync(txtPath)
        ? fs.readFileSync(txtPath, 'utf8').trim()
        : res.stdout.trim();
      if (!res.ok && !text) {
        return { ok: false, transcript: null, engine: binBase, error: res.stderr || 'whisper.cpp failed' };
      }
      return { ok: true, transcript: text.replace(/\s+/g, ' ').trim(), engine: binBase, error: null };
    }

    // OpenAI whisper / faster-whisper CLI style
    const res = await runner(
      options.whisperBin,
      [wavPath, '--model', options.whisperModel || 'base', '--output_format', 'txt', '--output_dir', tmpDir],
      120000
    );
    const txtPath = path.join(tmpDir, 'voice.txt');
    const text = fs.existsSync(txtPath)
      ? fs.readFileSync(txtPath, 'utf8').trim()
      : res.stdout.trim();

    if (!res.ok && !text) {
      return { ok: false, transcript: null, engine: binBase, error: res.stderr || 'whisper failed' };
    }
    return { ok: true, transcript: text.replace(/\s+/g, ' ').trim(), engine: binBase, error: null };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
