import crypto from 'node:crypto';
import type { BondDatabase } from '../storage/db.js';
import type { MessageRole } from '../types.js';

export interface ParsedExportMessage {
  timestampMs: number;
  senderName: string;
  body: string;
}

// Android: "11/12/26, 4:15 pm - Rahul: Here is the invoice" or "11/12/2026, 16:15 - Rahul: ..."
const ANDROID_RX = /^(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)\s+-\s+([^:]+):\s+([\s\S]*)$/i;
// iOS: "[11/12/26, 4:15:00 PM] Rahul: Here is the invoice"
const IOS_RX = /^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)\]\s+([^:]+):\s+([\s\S]*)$/i;

function parseWhatsAppDateTime(datePart: string, timePart: string): number {
  const [p1, p2, p3] = datePart.split('/').map(Number);
  const year = p3 < 100 ? 2000 + p3 : p3;
  // Support DD/MM/YYYY (standard outside US) and MM/DD/YYYY gracefully
  const day = p1 > 12 ? p1 : p2 > 12 ? p2 : p1;
  const month = p1 > 12 ? p2 : p2 > 12 ? p1 : p2;

  const tm = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?/i.exec(timePart.trim());
  let hour = tm ? Number(tm[1]) : 12;
  const min = tm ? Number(tm[2]) : 0;
  const sec = tm && tm[3] ? Number(tm[3]) : 0;
  const ampm = tm?.[4]?.toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;

  const d = new Date(year, Math.max(0, month - 1), day, hour, min, sec);
  return Number.isNaN(d.getTime()) ? Date.now() : d.getTime();
}

export function parseWhatsAppExportTxt(content: string): ParsedExportMessage[] {
  const lines = content.replace(/\u200e|\u200f|\ufeff/g, '').split(/\r?\n/);
  const out: ParsedExportMessage[] = [];

  for (const rawLine of lines) {
    const m = ANDROID_RX.exec(rawLine) ?? IOS_RX.exec(rawLine);
    if (m) {
      const sender = m[3].trim();
      const body = m[4].trim();
      if (!body || body === '<Media omitted>') continue;
      out.push({
        timestampMs: parseWhatsAppDateTime(m[1], m[2]),
        senderName: sender,
        body,
      });
    } else if (out.length > 0 && rawLine.trim()) {
      out[out.length - 1].body += `\n${rawLine.trim()}`;
    }
  }
  return out;
}

export function importWhatsAppChatExport(
  db: BondDatabase,
  groupJid: string,
  txtContent: string,
  ownerNames: string[] = ['You', 'Owner']
): { imported: number } {
  const parsed = parseWhatsAppExportTxt(txtContent);
  const ownerSet = new Set(ownerNames.map((n) => n.toLowerCase().trim()));
  let imported = 0;

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    const hash = crypto
      .createHash('sha1')
      .update(`${groupJid}|${item.timestampMs}|${item.senderName}|${item.body}`)
      .digest('hex')
      .slice(0, 16);
    const waMessageId = `import-${hash}-${i}`;
    if (db.getMessageByWaId(waMessageId)) continue;

    const role: MessageRole = ownerSet.has(item.senderName.toLowerCase()) ? 'owner' : 'member';
    db.insertMessage({
      waMessageId,
      groupJid,
      senderJid: `imported-${item.senderName.toLowerCase().replace(/[^a-z0-9]+/g, '')}@local`,
      senderName: item.senderName,
      role,
      mediaType: 'text',
      body: item.body,
      timestampMs: item.timestampMs,
    });
    imported++;
  }

  return { imported };
}
