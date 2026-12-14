import { describe, it, expect } from 'vitest';
import { computeHealth, extractPhoneFromJid, preferPhoneJid, NOT_RECEIVING_AFTER_MS } from '../src/whatsapp/gateway.js';

const base = {
  status: 'connected' as const,
  connectedSince: null,
  reconnectAttempts: 0,
  nextRetryAt: null,
  lastDisconnect: null,
  lastMessageAt: null,
  watchingSince: null,
  ownDecryptFailures: 0,
};
const ago = (ms: number, now: number) => new Date(now - ms).toISOString();

describe('WhatsApp health (what the web app shows)', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');

  it('is "working" while messages keep arriving', () => {
    expect(computeHealth({ ...base, watchingSince: ago(3 * 3600_000, now), lastMessageAt: ago(60_000, now) }, now)).toBe('working');
    expect(computeHealth({ ...base, watchingSince: ago(60_000, now) }, now)).toBe('working'); // just connected
  });

  it('is "not_receiving" when connected but nothing arrives for a long time — reconnects do not hide it', () => {
    expect(computeHealth({ ...base, watchingSince: ago(NOT_RECEIVING_AFTER_MS + 60_000, now) }, now)).toBe('not_receiving');
    expect(computeHealth({ ...base, watchingSince: ago(5 * 3600_000, now), lastMessageAt: ago(NOT_RECEIVING_AFTER_MS + 1, now) }, now)).toBe('not_receiving');
  });

  it('is "broken_link" when the Owner\'s own messages can\'t be decrypted', () => {
    expect(computeHealth({ ...base, lastMessageAt: ago(1000, now), ownDecryptFailures: 3 }, now)).toBe('broken_link');
    expect(computeHealth({ ...base, lastMessageAt: ago(1000, now), ownDecryptFailures: 2 }, now)).toBe('working');
  });

  it('passes through the connection state when not connected', () => {
    for (const status of ['connecting', 'reconnecting', 'disconnected', 'qr_ready', 'logged_out'] as const) {
      expect(computeHealth({ ...base, status, ownDecryptFailures: 9 }, now)).toBe(status);
    }
  });
});

describe('WhatsApp ids (phone number vs private LID)', () => {
  it('never treats a LID as a phone number', () => {
    expect(extractPhoneFromJid('919876543210@s.whatsapp.net')).toBe('919876543210');
    expect(extractPhoneFromJid('123456789012345@lid')).toBeNull();
  });

  it('prefers the phone-number id for a member when WhatsApp gives both', () => {
    expect(preferPhoneJid({ id: '123456789012345@lid', phoneNumber: '919876543210@s.whatsapp.net' })).toBe('919876543210@s.whatsapp.net');
    expect(preferPhoneJid({ id: '919876543210@s.whatsapp.net', lid: '123@lid' })).toBe('919876543210@s.whatsapp.net');
    expect(preferPhoneJid({ id: '123456789012345@lid' })).toBe('123456789012345@lid');
  });
});
