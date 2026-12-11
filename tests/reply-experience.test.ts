import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgentPrompt, type AgentRunContext } from '../src/agent/brain.js';
import type { BondDatabase } from '../src/storage/db.js';
import type { GroupMessageRecord } from '../src/types.js';
import type { WhatsAppTransport } from '../src/whatsapp/gateway.js';
import { HumanResponder } from '../src/whatsapp/responder.js';

afterEach(() => {
  vi.useRealTimers();
});

function ctx(overrides: Partial<AgentRunContext> = {}): AgentRunContext {
  const message = {
    id: 1,
    waMessageId: 'w1',
    groupJid: 'g@g.us',
    senderJid: 's@s.whatsapp.net',
    senderName: 'Eshwar',
    role: 'member',
    mediaType: 'text',
    body: '@bond hii dude',
    transcript: null,
    attachmentPath: null,
    attachmentMime: null,
    attachmentHash: null,
    quotedWaMessageId: null,
    timestampMs: Date.now(),
    createdAt: new Date().toISOString(),
  } as unknown as GroupMessageRecord;
  return {
    message,
    recentHistory: [],
    historySearchHits: [],
    availableSkills: [],
    memoryFiles: [],
    claudeBin: 'claude',
    ...overrides,
  };
}

describe('reply experience', () => {
  it('instructs Claude to always answer when directly @mentioned', () => {
    expect(buildAgentPrompt(ctx({ directlyAddressed: true }))).toMatch(/YOU WERE DIRECTLY ADDRESSED/);
    expect(buildAgentPrompt(ctx({ directlyAddressed: false }))).not.toMatch(/DIRECTLY ADDRESSED/);
    // Owner instructions already have their own explicit directive.
    expect(
      buildAgentPrompt(ctx({ directlyAddressed: true, ownerInstruction: 'say hi' }))
    ).not.toMatch(/DIRECTLY ADDRESSED/);
  });

  it('keeps WhatsApp "typing…" alive while thinking and clears it when done', async () => {
    vi.useFakeTimers();
    const presence: Array<boolean> = [];
    const transport = {
      setTypingPresence: async (_jid: string, typing: boolean) => {
        presence.push(typing);
      },
    } as unknown as WhatsAppTransport;
    const responder = new HumanResponder(transport, {} as BondDatabase);

    const indicator = responder.startThinkingIndicator('g@g.us');
    expect(presence).toEqual([true]);
    await vi.advanceTimersByTimeAsync(17_000); // refreshed twice (8s, 16s)
    expect(presence).toEqual([true, true, true]);
    await indicator.stop();
    expect(presence.at(-1)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000); // no refresh after stop
    expect(presence).toHaveLength(4);
  });

  it('does nothing when the transport cannot show presence', async () => {
    const responder = new HumanResponder({} as WhatsAppTransport, {} as BondDatabase);
    await expect(responder.startThinkingIndicator('g@g.us').stop()).resolves.toBeUndefined();
  });
});
