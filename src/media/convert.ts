import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { transcribeVoiceNote, type TranscriberOptions } from './transcriber.js';

/**
 * Makes a readable text version next to an attachment (`<file>.txt`) so the agent can understand
 * it: spreadsheets → CSV-like text per sheet, Word/PowerPoint → text, PDFs → text, voice notes and
 * videos → transcript, zips → file list. Images and PDFs are also read directly by the agent.
 */
export interface TextVersion {
  textPath: string | null;
  /** Short note for the agent/Owner when something couldn't be read. */
  note: string | null;
  transcript?: string | null;
}

const MAX_CHARS = 400_000;

function run(bin: string, args: string[], timeoutMs = 120_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr || (err?.message ?? '')) })
    );
  });
}

function which(bin: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const full = path.join(dir, bin);
    if (dir && fs.existsSync(full)) return full;
  }
  return null;
}

/** LibreOffice conversion with a private profile (works while a desktop LibreOffice is open). */
async function soffice(file: string, to: string): Promise<string | null> {
  const bin = which('soffice') ?? which('libreoffice');
  if (!bin) return null;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-convert-'));
  const profile = path.join(os.tmpdir(), 'bond-libreoffice-profile');
  const res = await run(bin, [`-env:UserInstallation=file://${profile}`, '--headless', '--convert-to', to, '--outdir', out, file]);
  const produced = fs.readdirSync(out).map((f) => path.join(out, f))[0];
  return res.ok && produced ? produced : null;
}

async function spreadsheetText(file: string): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const parts: string[] = [];
  wb.eachSheet((sheet) => {
    parts.push(`## Sheet: ${sheet.name} (${sheet.rowCount} rows)`);
    let n = 0;
    sheet.eachRow({ includeEmpty: false }, (row) => {
      if (n++ > 5000) return;
      const values = (row.values as unknown[]).slice(1, 200).map((v) => {
        const cell = v && typeof v === 'object' && !(v instanceof Date) ? ((v as { result?: unknown; text?: unknown }).result ?? (v as { text?: unknown }).text ?? JSON.stringify(v)) : v;
        const t = cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell ?? '');
        return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
      });
      parts.push(values.join(','));
    });
    parts.push('');
  });
  return parts.join('\n');
}

export async function makeTextVersion(
  filePath: string,
  mime: string,
  transcriber: TranscriberOptions
): Promise<TextVersion> {
  const ext = path.extname(filePath).toLowerCase();
  const target = `${filePath}.txt`;
  const save = (text: string, transcript?: string | null): TextVersion => {
    const clean = text.trim();
    if (!clean) return { textPath: null, note: 'The file has no readable text.' };
    fs.writeFileSync(target, clean.length > MAX_CHARS ? `${clean.slice(0, MAX_CHARS)}\n… (cut — open the original for the rest)` : clean);
    return { textPath: target, note: null, transcript };
  };

  try {
    if (['.xlsx', '.xlsm'].includes(ext)) return save(await spreadsheetText(filePath));
    if (['.xls', '.ods'].includes(ext)) {
      const xlsx = await soffice(filePath, 'xlsx');
      return xlsx ? save(await spreadsheetText(xlsx)) : { textPath: null, note: 'LibreOffice is needed to read this spreadsheet.' };
    }
    if (['.docx', '.doc', '.odt', '.rtf'].includes(ext)) {
      const txt = await soffice(filePath, 'txt:Text (encoded):UTF8');
      return txt ? save(fs.readFileSync(txt, 'utf8')) : { textPath: null, note: 'LibreOffice is needed to read this document.' };
    }
    if (['.pptx', '.ppt', '.odp'].includes(ext)) {
      const pdf = await soffice(filePath, 'pdf');
      if (!pdf) return { textPath: null, note: 'LibreOffice is needed to read this presentation.' };
      const r = await run('pdftotext', ['-layout', pdf, '-']);
      return r.ok ? save(r.stdout) : { textPath: null, note: 'Could not read the slides.' };
    }
    if (ext === '.pdf' || mime === 'application/pdf') {
      const r = await run('pdftotext', ['-layout', filePath, '-']);
      return r.ok ? save(r.stdout) : { textPath: null, note: null }; // the agent reads PDFs directly anyway
    }
    if (ext === '.zip') {
      const r = await run('unzip', ['-l', filePath]);
      return r.ok ? save(`Files inside ${path.basename(filePath)}:\n${r.stdout}`) : { textPath: null, note: 'Could not open the zip.' };
    }
    if (mime.startsWith('audio/') || mime.startsWith('video/') || ['.mp4', '.mov', '.webm', '.mkv'].includes(ext)) {
      let audio = filePath;
      if (mime.startsWith('video/') || ['.mp4', '.mov', '.mkv'].includes(ext)) {
        if (!transcriber.ffmpegBin) return { textPath: null, note: 'ffmpeg is needed to listen to videos.' };
        audio = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bond-video-')), 'audio.ogg');
        const r = await run(transcriber.ffmpegBin, ['-y', '-i', filePath, '-vn', '-ac', '1', '-ar', '16000', audio]);
        if (!r.ok) return { textPath: null, note: 'Could not take the sound out of this video.' };
      }
      const stt = await transcribeVoiceNote(audio, transcriber);
      if (!stt.ok || !stt.transcript) {
        return { textPath: null, note: transcriber.whisperBin ? 'Could not transcribe the audio.' : 'Voice/video can’t be transcribed yet — Whisper isn’t installed.' };
      }
      return save(`Transcript of ${path.basename(filePath)}:\n${stt.transcript}`, stt.transcript);
    }
  } catch (err) {
    return { textPath: null, note: `Could not read the file: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { textPath: null, note: null };
}
