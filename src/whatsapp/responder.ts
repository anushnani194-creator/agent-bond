import type { BondDatabase } from '../storage/db.js';
import type { WhatsAppTransport } from './gateway.js';
import { resolveMentions } from './mentions.js';

export interface HumanReplyOptions {
  groupJid: string;
  text: string;
  quotedWaMessageId?: string;
  sendTypingIndicator: boolean;
  typingMs?: number;
}

export class HumanResponder {
  constructor(
    private readonly transport: WhatsAppTransport,
    private readonly db: BondDatabase
  ) {}

  public async sendGroupReply(opts: HumanReplyOptions): Promise<string | null> {
    const cleanText = opts.text.trim();
    if (!cleanText) return null;

    if (opts.sendTypingIndicator) {
      await this.transport.sendTyping(opts.groupJid, opts.typingMs ?? 900);
    }

    // "@Meena" → a real WhatsApp tag when Meena is in this group.
    const own = [this.transport.getOwnJid()].filter((j): j is string => !!j);
    const tagged = resolveMentions(cleanText, this.db.listGroupMembers(opts.groupJid), own);
    const sentId = await this.transport.sendTextMessage(opts.groupJid, tagged.text, {
      quotedWaMessageId: opts.quotedWaMessageId,
      ...(tagged.mentions.length ? { mentions: tagged.mentions } : {}),
    });

    const waId = sentId ?? `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.db.insertMessage({
      waMessageId: waId,
      groupJid: opts.groupJid,
      senderJid: this.transport.getOwnJid() ?? 'agent@local',
      senderName: 'Agent Bond',
      role: 'agent',
      mediaType: 'text',
      body: cleanText,
      quotedWaMessageId: opts.quotedWaMessageId ?? null,
      timestampMs: Date.now(),
    });

    return waId;
  }

  /**
   * Shows WhatsApp's "typing…" in the group while Claude is thinking. WhatsApp clears the
   * indicator after ~10-25s, so it is refreshed every 8s until `stop()` is called.
   */
  public startThinkingIndicator(groupJid: string): { stop: () => Promise<void> } {
    if (!this.transport.setTypingPresence) {
      return { stop: async () => {} };
    }
    let stopped = false;
    void this.transport.setTypingPresence(groupJid, true);
    const timer = setInterval(() => {
      if (!stopped) void this.transport.setTypingPresence?.(groupJid, true);
    }, 8_000);
    return {
      stop: async () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        await this.transport.setTypingPresence?.(groupJid, false);
      },
    };
  }

  /**
   * Starts a natural delayed acknowledgment timer for heavy/slow tasks.
   * If cancelled before `delayMs`, nothing is sent (fast tasks get a single clean reply).
   * If `triggerNow()` is called (e.g. task paused for approval) or the timer elapses,
   * sends the ack at most once.
   */
  public startDelayedAck(input: {
    groupJid: string;
    quotedWaMessageId?: string;
    delayMs: number;
    ackMessage: string;
    sendTypingIndicator: boolean;
    onAckSent?: () => void;
  }): { cancel: () => void; triggerNow: () => Promise<boolean>; wasSent: () => boolean } {
    let sent = false;
    let cancelled = false;
    let inFlight: Promise<boolean> | null = null;

    const fire = (): Promise<boolean> => {
      if (sent || cancelled) return Promise.resolve(false);
      if (inFlight) return inFlight;
      sent = true;
      inFlight = (async () => {
        await this.sendGroupReply({
          groupJid: input.groupJid,
          text: input.ackMessage,
          quotedWaMessageId: input.quotedWaMessageId,
          sendTypingIndicator: input.sendTypingIndicator,
          typingMs: 500,
        });
        input.onAckSent?.();
        return true;
      })();
      return inFlight;
    };

    const timer = setTimeout(() => {
      void fire();
    }, input.delayMs);

    return {
      cancel: () => {
        cancelled = true;
        clearTimeout(timer);
      },
      triggerNow: async () => {
        clearTimeout(timer);
        return fire();
      },
      wasSent: () => sent,
    };
  }
}
