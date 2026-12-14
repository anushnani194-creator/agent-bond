import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchLatest = vi.fn();
vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>();
  return { ...actual, fetchLatestBaileysVersion: (...args: unknown[]) => fetchLatest(...args) };
});

const { BaileysGateway, describeDisconnectCode } = await import('../src/whatsapp/gateway.js');

type Internals = { resolveVersion(): Promise<number[] | undefined>; cachedVersion: number[] | null };
const make = () =>
  new BaileysGateway({ targetGroupJid: '', dataDir: '/nonexistent' } as never) as unknown as Internals & {
    handleClose(code: number | null): void;
    stop(): Promise<void>;
  };

describe('WhatsApp web version cache', () => {
  beforeEach(() => fetchLatest.mockReset());

  it('never caches the bundled fallback Baileys returns when the fetch fails (boot without network)', async () => {
    const gw = make();
    fetchLatest.mockResolvedValueOnce({ version: [2, 3000, 1], isLatest: false, error: new Error('ENOTFOUND') });
    expect(await gw.resolveVersion()).toBeUndefined();
    expect(gw.cachedVersion).toBeNull();

    fetchLatest.mockResolvedValueOnce({ version: [2, 3000, 2], isLatest: true });
    expect(await gw.resolveVersion()).toEqual([2, 3000, 2]);
    expect(await gw.resolveVersion()).toEqual([2, 3000, 2]);
    expect(fetchLatest).toHaveBeenCalledTimes(2);
  });

  it('drops the cached version when WhatsApp rejects it with 405', async () => {
    const gw = make();
    gw.cachedVersion = [2, 3000, 1];
    await gw.stop(); // stopped: handleClose won't schedule a reconnect
    gw.handleClose(405);
    expect(gw.cachedVersion).toBeNull();
    expect(describeDisconnectCode(405)).toMatch(/version/i);
  });
});
