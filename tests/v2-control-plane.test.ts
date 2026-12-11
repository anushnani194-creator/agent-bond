import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { importWhatsAppChatExport } from '../src/control/chatImport.js';
import { MultiProviderBrain } from '../src/control/providerAdapter.js';
import { isWithinWorkingHours, RuntimeControlPlane } from '../src/control/runtimeState.js';
import { resolveOwnerAtCommand } from '../src/control/targetResolver.js';
import {
  evaluateThreeTierPolicy,
  matchRestrictedTopicPreClaude,
} from '../src/control/threeTierPolicy.js';
import { BondDatabase } from '../src/storage/db.js';
import { searchGroupHistory } from '../src/storage/historySearch.js';
import type { AgentOutput } from '../src/types.js';

describe('v2 Phase 2: Control Plane, 3-Tier Policy, @Target Resolver, Chat Import & Provider Adapter', () => {
  let db: BondDatabase;

  beforeEach(() => {
    db = new BondDatabase(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('manages Master Kill Switch, Working Hours (with timezone), and Web <-> Self-Chat Smart Hand-Off', () => {
    const ctrl = new RuntimeControlPlane(db, 45_000);

    // Master pause toggle
    expect(ctrl.isMasterPaused()).toBe(false);
    ctrl.setMasterPaused(true);
    expect(ctrl.isMasterPaused()).toBe(true);
    ctrl.setMasterPaused(false);

    // Working hours: Mon-Fri 09:00-19:00 UTC
    const sched = { enabled: true, timezone: 'UTC', days: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '19:00' };
    expect(isWithinWorkingHours(sched, new Date('2026-12-11T10:30:00Z'))).toBe(true); // Fri 10:30
    expect(isWithinWorkingHours(sched, new Date('2026-12-11T22:00:00Z'))).toBe(false); // Fri 22:00 (sleeping)
    expect(isWithinWorkingHours(sched, new Date('2026-12-13T11:00:00Z'))).toBe(false); // Sun (off)

    // Smart Hand-Off: No web tab -> Self-Chat active
    const t0 = 1_000_000;
    expect(ctrl.getActiveControlSurface(t0)).toBe('self_chat');

    // Web UI opens & sends visible heartbeat -> Self-Chat goes INACTIVE
    ctrl.recordWebHeartbeat('tab-1', true, t0);
    expect(ctrl.getActiveControlSurface(t0 + 10_000)).toBe('web');
    expect(ctrl.isSelfChatNotificationActive(t0 + 10_000)).toBe(false);

    // Phone `/takeover` overrides open desktop Web tab
    ctrl.triggerPhoneTakeover(60_000, t0 + 15_000);
    expect(ctrl.getActiveControlSurface(t0 + 20_000)).toBe('self_chat');

    // Clear takeover -> Web idle past 45s -> Self-Chat active automatically
    ctrl.clearPhoneTakeover();
    expect(ctrl.getActiveControlSurface(t0 + 50_000)).toBe('self_chat');
  });

  it('enforces 3-Tier Policy (RESTRICTED > ASK ME > AUTO) with per-group overrides', () => {
    const cfg = loadConfig({ AUTO_APPROVE_MAX_AMOUNT: '5000', MIN_AUTO_APPROVE_CONFIDENCE: '0.85' });
    const rules = db.listPermissionRules('g-fin@g.us');

    // Pre-Claude restricted topic catch
    expect(matchRestrictedTopicPreClaude('Hey what is Rahul salary?', rules)?.pattern).toBe('salary');

    const baseOutput: AgentOutput = {
      should_reply: true,
      group_reply: 'Done.',
      internal_notes: '',
      requires_approval: false,
      approval_reason: null,
      skill_used: 'group-qa',
      confidence: 0.95,
      warnings: [],
      extracted_document: null,
      planned_actions: [],
    };

    // Routine group-qa -> AUTO
    expect(
      evaluateThreeTierPolicy(baseOutput, {
        config: cfg,
        rules,
        rawText: 'Did we pay Figma?',
        duplicateDoc: null,
        ownerRepliedSince: false,
      }).decision
    ).toBe('auto');

    // Restricted tool (stripe.refund) -> RESTRICTED even in Full Auto Mode!
    const refundRes = evaluateThreeTierPolicy(
      {
        ...baseOutput,
        planned_actions: [{ tool: 'stripe.refund', description: 'Refund', params: {}, sensitive: true }],
      },
      {
        config: cfg,
        rules,
        rawText: 'Refund client',
        duplicateDoc: null,
        ownerRepliedSince: false,
        fullAutoMode: true,
      }
    );
    expect(refundRes.decision).toBe('restricted');
    expect(refundRes.matchedRestrictedRule).toBe('tool:stripe.refund');

    // Per-group override: make `group-qa` ASK_ME only in Client group
    db.addPermissionRule({
      tier: 'ask_me',
      scopeGroupJid: 'g-client@g.us',
      ruleType: 'skill',
      pattern: 'group-qa',
      description: 'Review all replies to Client group',
    });
    const clientRules = db.listPermissionRules('g-client@g.us');
    expect(
      evaluateThreeTierPolicy(baseOutput, {
        config: cfg,
        rules: clientRules,
        rawText: 'Any update?',
        duplicateDoc: null,
        ownerRepliedSince: false,
      }).decision
    ).toBe('ask_me');
  });

  it('resolves @Group and @username commands safely and refuses to guess on ambiguity', () => {
    const g1 = db.upsertSyncedGroup({ jid: 'g1@g.us', subject: 'Finance Ops', participantCount: 4, defaultActive: true });
    const g2 = db.upsertSyncedGroup({ jid: 'g2@g.us', subject: 'Client Alpha', participantCount: 3, defaultActive: true });
    const g3 = db.upsertSyncedGroup({ jid: 'g3@g.us', subject: 'Client Alpha Billing', participantCount: 3, defaultActive: true });
    const c1 = db.updateContactMeta(
      db.upsertSyncedContact({ jid: '911111@s.whatsapp.net', displayName: 'Rahul Sharma', groupJid: 'g1@g.us' }).jid,
      { handle: 'rahul' }
    )!;
    const c2 = db.upsertSyncedContact({ jid: '912222@s.whatsapp.net', displayName: 'Rahul Verma', groupJid: 'g2@g.us' });

    const groups = [g1, g2, g3];
    const contacts = [c1, c2];

    const rGroup = resolveOwnerAtCommand('@Finance Ops respond to them on what they said', groups, contacts);
    expect(rGroup?.kind).toBe('group');
    if (rGroup?.kind === 'group') {
      expect(rGroup.group.jid).toBe('g1@g.us');
      expect(rGroup.isRespondToRecent).toBe(true);
    }

    const rContactExact = resolveOwnerAtCommand('@rahul exact: Hi Rahul, invoice cleared!', groups, contacts);
    expect(rContactExact?.kind).toBe('contact');
    if (rContactExact?.kind === 'contact') {
      expect(rContactExact.contact.jid).toBe('911111@s.whatsapp.net');
      expect(rContactExact.exactText).toBe('Hi Rahul, invoice cleared!');
    }

    // Ambiguous partial match -> refuses to guess
    const rAmb = resolveOwnerAtCommand('@Client tell them hello', groups, contacts);
    expect(rAmb?.kind).toBe('ambiguous');
    if (rAmb?.kind === 'ambiguous') {
      expect(rAmb.candidates.length).toBe(2);
    }
  });

  it('imports WhatsApp .txt Chat Export cleanly into isolated group FTS5 memory', () => {
    const sample = [
      '05/12/26, 10:15 am - Rahul: Uploaded Zoho annual invoice #ZH-900 for 12000',
      '05/12/26, 10:18 am - You: Got it, mark Zoho under Software.',
      '[06/12/26, 14:20:00] Priya: Confirmed paid via NEFT.',
    ].join('\n');

    const { imported } = importWhatsAppChatExport(db, 'g-imp@g.us', sample, ['You']);
    expect(imported).toBe(3);

    const hits = searchGroupHistory(db, 'g-imp@g.us', 'Zoho ZH-900');
    expect(hits.length).toBeGreaterThanOrEqual(1);
    const msgs = db.getRecentMessages('g-imp@g.us', 10);
    expect(msgs[1].role).toBe('owner');
  });

  it('fails over to fallback provider on Claude Pro 5-hour rate limit', async () => {
    const ctrl = new RuntimeControlPlane(db);
    let alerted = false;

    const multi = new MultiProviderBrain(
      {
        id: 'claude-pro',
        label: 'Claude Pro',
        run: async () => {
          throw new Error('HTTP 429: Claude Pro 5-hour usage limit reached');
        },
      },
      ctrl,
      {
        fallback: {
          id: 'fallback',
          label: 'Fallback CLI',
          run: async () => ({
            should_reply: true,
            group_reply: 'Handled via fallback!',
            internal_notes: 'fallback ok',
            requires_approval: false,
            approval_reason: null,
            skill_used: null,
            confidence: 0.92,
            warnings: [],
            extracted_document: null,
            planned_actions: [],
          }),
        },
        onRateLimit: () => {
          alerted = true;
        },
      }
    );

    const out = await multi.run({} as never);
    expect(alerted).toBe(true);
    expect(ctrl.isRateLimited()).toBe(true);
    expect(out.group_reply).toBe('Handled via fallback!');
  });
});
