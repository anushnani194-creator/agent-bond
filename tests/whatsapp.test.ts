import { describe, expect, it } from 'vitest';
import { BondDatabase } from '../src/storage/db.js';
import {
  classifyIncomingMessage,
  normalizeJid,
  type WhatsAppTransport,
} from '../src/whatsapp/gateway.js';
import { HumanResponder } from '../src/whatsapp/responder.js';
import {
  parseSelfChatCommand,
  SELF_CHAT_BOT_PREFIX,
} from '../src/whatsapp/selfChatBridge.js';

describe('WhatsApp Single-Group Isolation & Routing', () => {
  const targetGroup = '120363011111111111@g.us';
  const otherGroup = '120363022222222222@g.us';
  const ownJid = '919999999999@s.whatsapp.net';
  const friendDm = '918888888888@s.whatsapp.net';

  it('normalizes device-suffixed JIDs', () => {
    expect(normalizeJid('919999999999:14@s.whatsapp.net')).toBe('919999999999@s.whatsapp.net');
  });

  it('drops ALL personal/business DMs and ALL other groups', () => {
    const sent = new Set<string>();

    expect(
      classifyIncomingMessage({
        remoteJid: friendDm,
        waMessageId: 'dm-1',
        fromMe: false,
        body: 'Hey bro are we meeting?',
        targetGroupJid: targetGroup,
        selfChatApprovalsEnabled: true,
        ownJids: [ownJid],
        sentMessageIds: sent,
      })
    ).toEqual({ kind: 'ignored', reason: 'direct_message_blocked' });

    expect(
      classifyIncomingMessage({
        remoteJid: otherGroup,
        waMessageId: 'grp-2',
        fromMe: false,
        body: 'Family group photo',
        targetGroupJid: targetGroup,
        selfChatApprovalsEnabled: true,
        ownJids: [ownJid],
        sentMessageIds: sent,
      })
    ).toEqual({ kind: 'ignored', reason: 'unwatched_group' });
  });

  it('separates Owner manual messages from Member messages in the watched group and blocks bot loops', () => {
    const sent = new Set<string>(['bot-msg-1']);

    expect(
      classifyIncomingMessage({
        remoteJid: targetGroup,
        waMessageId: 'bot-msg-1',
        fromMe: true,
        body: 'Logged invoice #101.',
        targetGroupJid: targetGroup,
        selfChatApprovalsEnabled: false,
        ownJids: [ownJid],
        sentMessageIds: sent,
      })
    ).toEqual({ kind: 'ignored', reason: 'bot_self_echo' });

    expect(
      classifyIncomingMessage({
        remoteJid: targetGroup,
        waMessageId: 'owner-msg-1',
        fromMe: true,
        body: 'I already paid this vendor yesterday.',
        targetGroupJid: targetGroup,
        selfChatApprovalsEnabled: false,
        ownJids: [ownJid],
        sentMessageIds: sent,
      })
    ).toEqual({ kind: 'owner_group_message' });

    expect(
      classifyIncomingMessage({
        remoteJid: targetGroup,
        waMessageId: 'member-msg-1',
        fromMe: false,
        body: 'Attached invoice PDF',
        targetGroupJid: targetGroup,
        selfChatApprovalsEnabled: false,
        ownJids: [ownJid],
        sentMessageIds: sent,
      })
    ).toEqual({ kind: 'member_group_message' });
  });

  it('handles self-chat quick-approve commands safely without touching personal notes', () => {
    expect(parseSelfChatCommand('buy groceries tonight')).toBeNull();
    expect(parseSelfChatCommand(`${SELF_CHAT_BOT_PREFIX} Approval #4`)).toBeNull();
    expect(parseSelfChatCommand('ok 14')).toEqual({
      type: 'approve_send',
      approvalId: 14,
      customReply: undefined,
    });
    expect(parseSelfChatCommand('approve #14 Thanks Rahul, logged for Friday payout.')).toEqual({
      type: 'approve_send',
      approvalId: 14,
      customReply: 'Thanks Rahul, logged for Friday payout.',
    });
    expect(parseSelfChatCommand('silent 7')).toEqual({ type: 'approve_silent', approvalId: 7 });
    expect(parseSelfChatCommand('no 9 duplicate bill')).toEqual({
      type: 'reject',
      approvalId: 9,
      reason: 'duplicate bill',
    });
    expect(parseSelfChatCommand('pending')).toEqual({ type: 'pending' });
  });

  it('HumanResponder cancels delayed ack on fast task and sends single ack on slow/paused task', async () => {
    const db = new BondDatabase(':memory:');
    const sentTexts: string[] = [];
    const mockTransport: WhatsAppTransport = {
      getStatus: () => 'connected',
      getQrDataUrl: () => null,
      getOwnJid: () => ownJid,
      getTargetGroupJid: () => targetGroup,
      setTargetGroupJid: () => {},
      setSelfChatApprovalsEnabled: () => {},
      listGroups: async () => [],
      sendTyping: async () => {},
      sendTextMessage: async (_jid, text) => {
        sentTexts.push(text);
        return `sent-${sentTexts.length}`;
      },
      sendSelfChatMessage: async () => 'self-1',
    };

    const responder = new HumanResponder(mockTransport, db);

    // Fast task: cancel before delay -> no ack sent
    const fastAck = responder.startDelayedAck({
      groupJid: targetGroup,
      delayMs: 5000,
      ackMessage: 'Working on it...',
      sendTypingIndicator: false,
    });
    fastAck.cancel();
    expect(fastAck.wasSent()).toBe(false);
    expect(sentTexts).toHaveLength(0);

    // Paused task: triggerNow fires exactly once even if called twice
    const slowAck = responder.startDelayedAck({
      groupJid: targetGroup,
      delayMs: 5000,
      ackMessage: 'Got it, checking this now — will update shortly.',
      sendTypingIndicator: false,
    });
    await slowAck.triggerNow();
    await slowAck.triggerNow();
    expect(slowAck.wasSent()).toBe(true);
    expect(sentTexts).toEqual(['Got it, checking this now — will update shortly.']);
    expect(db.getRecentMessages(targetGroup, 5)).toHaveLength(1);

    db.close();
  });
});
