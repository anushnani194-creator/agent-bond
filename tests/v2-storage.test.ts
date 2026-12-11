import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BondDatabase } from '../src/storage/db.js';
import { searchAllActiveGroupsForOwner, searchGroupHistory } from '../src/storage/historySearch.js';

describe('v2 Phase 1: Multi-Group Synced Directory, 3-Tier Rules, Scheduler & Isolation', () => {
  let db: BondDatabase;

  beforeEach(() => {
    db = new BondDatabase(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('syncs groups as Inactive by default, allocates unique @handles, and preserves config on re-sync', () => {
    const g1 = db.upsertSyncedGroup({ jid: '1001@g.us', subject: 'Finance Ops', participantCount: 5 });
    const g2 = db.upsertSyncedGroup({ jid: '1002@g.us', subject: 'Finance Ops', participantCount: 3 });

    expect(g1.isActive).toBe(false);
    expect(g1.triggerMode).toBe('mention_only');
    expect(g1.handle).toBe('finance-ops');
    expect(g2.handle).toBe('finance-ops-2');

    // Owner activates g1 & customizes handle
    db.updateGroupConfig('1001@g.us', { isActive: true, handle: 'finance', toneInstructions: 'Crisp' });

    // Re-syncing newly updated participant count must NOT reset isActive or custom handle
    const resynced = db.upsertSyncedGroup({ jid: '1001@g.us', subject: 'Finance Ops Team', participantCount: 7 });
    expect(resynced.isActive).toBe(true);
    expect(resynced.handle).toBe('finance');
    expect(resynced.participantCount).toBe(7);
    expect(db.listSyncedGroups(true)).toHaveLength(1);
  });

  it('enforces strict per-group FTS5 isolation while allowing Owner cross-group search', () => {
    db.upsertSyncedGroup({ jid: 'g-a@g.us', subject: 'Client A', participantCount: 3, defaultActive: true });
    db.upsertSyncedGroup({ jid: 'g-b@g.us', subject: 'Client B', participantCount: 3, defaultActive: true });

    db.insertMessage({
      waMessageId: 'm-a',
      groupJid: 'g-a@g.us',
      senderJid: 'u1@s.whatsapp.net',
      senderName: 'Alice',
      role: 'member',
      mediaType: 'text',
      body: 'Client A invoice #ALPHA-99 for 15000 rupees',
      timestampMs: 1000,
    });
    db.insertMessage({
      waMessageId: 'm-b',
      groupJid: 'g-b@g.us',
      senderJid: 'u2@s.whatsapp.net',
      senderName: 'Bob',
      role: 'member',
      mediaType: 'text',
      body: 'Client B invoice #BETA-42 for 22000 rupees',
      timestampMs: 2000,
    });

    // Strict per-group isolation: Client B never sees ALPHA-99
    const hitsB = searchGroupHistory(db, 'g-b@g.us', 'ALPHA-99 invoice');
    expect(hitsB.some((h) => h.snippet.includes('ALPHA-99'))).toBe(false);

    // Owner cross-group search sees both
    const ownerHits = searchAllActiveGroupsForOwner(db, 'invoice');
    expect(ownerHits.some((h) => h.snippet.includes('ALPHA-99'))).toBe(true);
    expect(ownerHits.some((h) => h.snippet.includes('BETA-42'))).toBe(true);
  });

  it('seeds default 3-tier rules and manages contacts, scheduled jobs, overnight inbox, restricted alerts, and 1-time DM audit', () => {
    const defaultRules = db.listPermissionRules();
    expect(defaultRules.some((r) => r.tier === 'restricted' && r.pattern === 'stripe.refund')).toBe(true);
    expect(defaultRules.some((r) => r.tier === 'ask_me' && r.pattern === 'stripe.payment')).toBe(true);

    const contact = db.upsertSyncedContact({
      jid: '919111111111@s.whatsapp.net',
      displayName: 'Rahul Sharma',
      groupJid: 'g-a@g.us',
    });
    expect(contact.handle).toBe('rahul-sharma');

    const job = db.createScheduledJob({
      name: 'Friday Unpaid Summary',
      groupJid: 'g-a@g.us',
      cadence: 'weekly',
      scheduleExpr: 'FRI 18:00',
      prompt: 'Summarize unpaid invoices this week',
      deliveryMode: 'direct_send',
    });
    expect(job.enabled).toBe(true);

    const msg = db.insertMessage({
      waMessageId: 'ov-1',
      groupJid: 'g-a@g.us',
      senderJid: '919111111111@s.whatsapp.net',
      senderName: 'Rahul',
      role: 'member',
      mediaType: 'audio',
      body: '',
      transcript: 'Check invoice tomorrow',
      timestampMs: Date.now(),
    });
    const ov = db.addOvernightItem({
      messageId: msg.id,
      groupJid: 'g-a@g.us',
      waMessageId: 'ov-1',
      senderName: 'Rahul',
      preview: 'Check invoice tomorrow',
    });
    expect(db.listOvernightItems('pending')).toHaveLength(1);
    db.resolveOvernightItem(ov.id, 'ran');
    expect(db.listOvernightItems('pending')).toHaveLength(0);

    db.addRestrictedAlert({
      messageId: msg.id,
      groupJid: 'g-a@g.us',
      senderName: 'Rahul',
      matchedRule: 'topic:salary',
      excerpt: 'What is Priya salary?',
    });
    db.addOneTimeDmLog({
      recipientJid: contact.jid,
      recipientName: 'Rahul Sharma',
      handleUsed: '@rahul-sharma',
      prompt: 'Send unpaid list',
      messageSent: 'Hi Rahul, here is the unpaid list...',
      status: 'sent',
    });

    const digest = db.getDailyDigestStats('2000-01-01 00:00:00');
    expect(digest.restrictedBlocked).toBe(1);
    expect(digest.oneTimeDmsSent).toBe(1);
  });
});
