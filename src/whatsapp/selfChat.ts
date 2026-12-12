import { describeTool } from '../agent/agentSettings.js';
import { ALWAYS_ASK, classifyTool, RISK_LABELS } from '../agent/toolPolicy.js';
import { closeFollowUps, listFollowUps, listTrusted, readProactiveSettings, writeProactiveSettings } from '../agent/proactive.js';
import type { ProactiveEngine } from '../agent/proactiveEngine.js';
import { OWNER_PREVIEW_REASON, type AgentOrchestrator, type OwnerAttachment, type OwnerCommandResult, type PermissionDecision } from '../agent/orchestrator.js';
import type { RuntimeControlPlane } from '../control/runtimeState.js';
import type { ApprovalRecord } from '../types.js';
import type { BondDatabase, OwnerChatRecord, PermissionRequestRecord, SelfChatNoticeKind, SelfChatNoticeRecord } from '../storage/db.js';
import { SELF_CHAT_AGENT_PREFIX, type IncomingNormalizedMessage, type WhatsAppTransport } from './gateway.js';

/**
 * The Owner's WhatsApp "Message yourself" chat as a second door into Agent Bond.
 *
 * - Out: only things that need the Owner (reply approvals, tool permissions), after a short grace
 *   period — if the Owner handles it in the web app meanwhile, WhatsApp is never pinged. When an
 *   item is handled elsewhere, its WhatsApp message is edited to show the outcome.
 * - In: `# …` (or `@bond …`) talks to the agent; `12 ok` / a swipe-reply answers notice #12. Every other
 *   message in the self-chat is the Owner's own note and is ignored.
 */
export interface SelfChatDeps {
  db: BondDatabase;
  transport: WhatsAppTransport;
  orchestrator: AgentOrchestrator;
  runtime: RuntimeControlPlane;
  /** Items that become due together within this window are bundled (default 1.5 s). */
  batchWindowMs?: number;
  /** Runs routines on demand (#brief). */
  proactive?: ProactiveEngine;
  /** Send "On it…" when an answer takes longer than this (default 12 s). */
  onItAfterMs?: number;
  /** Questions arriving within this window are answered together (default 2.5 s). */
  mergeWindowMs?: number;
}

/** Settings key holding the Bond Desk group's id. */
export const OWNER_DESK_SETTING = 'owner_desk_jid';

type Key = `${SelfChatNoticeKind}:${number}`;

function riskWords(p: PermissionRequestRecord): string {
  const risks = [...new Set(p.tools.map((t) => classifyTool(t.tool)).filter((r) => ALWAYS_ASK.has(r)))];
  return risks.map((r) => RISK_LABELS[r].toLowerCase()).join(', ');
}

const key = (kind: SelfChatNoticeKind, id: number): Key => `${kind}:${id}`;

const BUNDLE_OVER = 3;
const RECENT_WHATSAPP_MS = 10 * 60_000;
const P = SELF_CHAT_AGENT_PREFIX;

const APPROVE_WORDS = /^(ok|okay|send|yes|y|approve|go|👍|✅)$/i;
const REJECT_WORDS = /^(no|n|skip|reject|cancel|don'?t|dont|❌|👎)$/i;
const ALLOW_WORDS = /^(yes|y|ok|okay|allow|once|go|👍|✅)$/i;
const ALWAYS_WORDS = /^(always|allow always)$/i;
/** "Yes, and everything else this job needs" (e.g. finalize the invoice AND email it). */
const TASK_WORDS = /^(all|yes all|task|finish|finish it|do it all|whole job|yes,? finish( the whole job)?)$/i;
/** Poll options (the text is what the Owner taps). */
const POLL = {
  once: '✅ Yes, this once',
  task: '⏩ Yes, finish the whole job',
  always: '♾️ Always allow',
  no: '❌ No',
  send: '✅ Send it',
  skip: '❌ Don’t send',
  testYes: '👍 Yes, I can tap it',
  testNo: '👎 No',
} as const;
/** Poll "notice" id for the Agent page's test poll (real notices start at 1). */
const TEST_POLL = 0;
const POLL_WORDS: Record<string, string> = {
  [POLL.once]: 'yes',
  [POLL.task]: 'task',
  [POLL.always]: 'always',
  [POLL.no]: 'no',
  [POLL.send]: 'ok',
  [POLL.skip]: 'no',
};
/** Quick controls run straight away (never merged with a question). */
const COMMAND_RE =
  /^(stop|pause|resume|start|unpause|go on|status\??|reminders\??|follow[- ]?ups\??|todo\??|(forget|drop|cancel)\s+#?\d+|brief|morning brief|briefing|mute|quiet|shh+|unmute|loud|wake up|(un)?trust\s+.+|trusted\??|help|\?)[.!]*$/i;
const YES_EMOJI = /^(👍|✅|🙏|❤️|❤|👌|💯)/u;
const NO_EMOJI = /^(👎|❌|🚫|✋)/u;
/** A bare answer ("yes", "@bond yes", "ok") — meant for the question the agent just asked, not a new question. */
const SHORT_ANSWER = /^(ok|okay|send|yes|y|yep|yeah|approve|go|go ahead|allow|once|always|allow always|no|n|nope|skip|reject|cancel|deny|don'?t|dont|👍|✅|❌|👎)[.!]*$/i;
const DENY_WORDS = /^(no|n|deny|skip|don'?t|dont|❌|👎)$/i;
const ACTION_START = /^(ok|okay|send|yes|y|approve|go|no|n|skip|reject|cancel|don'?t|dont|allow|once|always|all|task|finish|deny|edit|details?|show|👍|✅|❌|👎)\b/i;

export class SelfChatDesk {
  private readonly timers = new Map<Key, NodeJS.Timeout>();
  private readonly due = new Set<Key>();
  private flushTimer: NodeJS.Timeout | null = null;
  /** Items the Owner is answering from WhatsApp right now (reply instead of edit). */
  private readonly answeringFromWhatsApp = new Set<Key>();
  private lastWhatsAppActivityMs = 0;
  private started = false;

  constructor(private readonly deps: SelfChatDeps) {}

  public start(): void {
    if (this.started) return;
    this.started = true;
    const o = this.deps.orchestrator;
    o.on('approval_created', (a: ApprovalRecord) => this.schedule('approval', a.id));
    o.on('permission_created', (p: PermissionRequestRecord) => this.schedule('permission', p.id));
    o.on('approval_updated', (a?: ApprovalRecord) => a && void this.onResolved('approval', a.id));
    o.on('permission_updated', (p: PermissionRequestRecord) => void this.onResolved('permission', p.id));
    o.on('owner_chat', (entry: OwnerChatRecord) => void this.onOwnerChat(entry));
    o.on('agent_limited', (info: { untilMs: number; groups: string[] }) => void this.onLimited(info));
    o.on('proactive_permission', (id: number) => void this.sendProactivePermission(id));
    o.on('alert', (a: { kind: string; text: string }) => void this.sendSafe(`${P} ⚠️ ${a.text}`));

    // After a restart: pick up items that still wait, and tidy notices whose item was handled meanwhile.
    for (const a of this.deps.db.listApprovals('pending', 100)) {
      if (!a.reasonsJson.includes(OWNER_PREVIEW_REASON)) this.schedule('approval', a.id);
    }
    for (const p of this.deps.db.listPermissionRequests('pending', 100)) this.schedule('permission', p.id);
    for (const n of this.deps.db.listOpenSelfChatNotices()) {
      if (!this.isPending(n.kind, n.refId)) void this.onResolved(n.kind, n.refId);
    }
  }

  /** Claude's plan limit is used up: tell the Owner once, with when it comes back. */
  private async onLimited(info: { untilMs: number; groups: string[] }): Promise<void> {
    if (!this.deps.runtime.isWhatsAppAskEnabled() || this.deps.transport.getStatus() !== 'connected') return;
    const at = new Date(info.untilMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const where = [...new Set(info.groups)].join(', ');
    try {
      await this.send(
        `${P} *Out of Claude until ${at}*\nYour plan's usage limit is used up${where ? `. I told ${where} I'll get back to them, and I'll answer automatically after ${at}` : `. I'll answer group messages automatically after ${at}`}.`
      );
    } catch {
      /* not linked */
    }
  }

  public stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  /** "Send a test" on the Agent page: a message, plus a poll to check the tap-to-answer buttons. */
  public async sendTest(): Promise<void> {
    await this.send(
      `${P} *Agent Bond test*\nIf your phone showed a notification for this, you'll get my questions here when you're away.\nTry it: send ${this.deskOn() ? '*hi*' : '*# hi*'}`
    );
    if (!this.deps.transport.sendSelfPoll) return;
    try {
      const options = [POLL.testYes, POLL.testNo];
      const poll = await this.deps.transport.sendSelfPoll('Can you tap these? This is how you’ll allow or decline things', options);
      if (!poll) return;
      this.agentMessageIds.add(poll.id);
      this.savePoll(poll.id, { secret: poll.secret, options, noticeId: TEST_POLL, atMs: Date.now() });
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not send the test buttons: ${String(err)}`);
    }
  }

  // ------------------------------------------------------------------ outgoing notices

  private schedule(kind: SelfChatNoticeKind, refId: number): void {
    if (!this.deps.runtime.isWhatsAppAskEnabled()) return;
    const k = key(kind, refId);
    if (this.timers.has(k) || this.due.has(k)) return;
    if (this.deps.db.getSelfChatNoticeFor(kind, refId)?.waMessageId) return;
    // Busy on WhatsApp right now? No reason to wait for the web app.
    const recentlyOnWhatsApp = Date.now() - this.lastWhatsAppActivityMs < RECENT_WHATSAPP_MS;
    const delay = recentlyOnWhatsApp ? 0 : this.deps.runtime.getWhatsAppAskGraceMs();
    const timer = setTimeout(() => {
      this.timers.delete(k);
      this.due.add(k);
      this.scheduleFlush();
    }, delay);
    timer.unref?.();
    this.timers.set(k, timer);
  }

  private scheduleFlush(delayMs = this.deps.batchWindowMs ?? 1500): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delayMs);
    this.flushTimer.unref?.();
  }

  /** Sends everything that is due (exposed for tests). */
  public async flush(): Promise<void> {
    const items = [...this.due]
      .map((k) => {
        const [kind, id] = k.split(':');
        return { kind: kind as SelfChatNoticeKind, refId: Number(id), k };
      })
      .filter((i) => this.isPending(i.kind, i.refId) && !this.deps.db.getSelfChatNoticeFor(i.kind, i.refId)?.waMessageId);
    this.due.clear();
    if (items.length === 0 || !this.deps.runtime.isWhatsAppAskEnabled()) return;

    if (this.deps.transport.getStatus() !== 'connected') {
      for (const i of items) this.due.add(i.k);
      this.scheduleFlush(30_000);
      return;
    }

    const notices = items.map((i) => this.deps.db.upsertSelfChatNotice({ kind: i.kind, refId: i.refId }));
    try {
      if (notices.length > BUNDLE_OVER) {
        const lines = notices.map((n) => `*#${n.id}* · ${this.oneLine(n)}`);
        const text = `${P} *${notices.length} things need you*\n${lines.join('\n')}\n\nReply with the number to see one (e.g. *${notices[0].id}*), or open Needs me in the app.`;
        const waId = await this.send(text);
        if (waId) for (const n of notices) this.deps.db.markSelfChatNoticeSent(n.id, waId, text);
      } else {
        for (const n of notices) await this.sendNotice(n);
      }
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not message you on WhatsApp: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async sendNotice(notice: SelfChatNoticeRecord, quotedWaMessageId?: string): Promise<void> {
    const text = this.fullText(notice);
    if (!text) return;
    const waId = await this.send(text, quotedWaMessageId);
    if (waId) this.deps.db.markSelfChatNoticeSent(notice.id, waId, text);
    await this.sendPoll(notice);
  }

  /** One-tap answers: a poll right under the question. */
  private async sendPoll(notice: SelfChatNoticeRecord): Promise<void> {
    if (!this.deps.transport.sendSelfPoll) return;
    let options: string[];
    let title: string;
    if (notice.kind === 'approval') {
      options = [POLL.send, POLL.skip];
      title = `#${notice.id} · Send this reply?`;
    } else {
      const req = this.deps.db.getPermissionRequest(notice.refId);
      if (!req) return;
      const risky = req.tools.some((t) => ALWAYS_ASK.has(classifyTool(t.tool)));
      options = [POLL.once, ...(req.origin === 'owner_chat' ? [POLL.task] : []), ...(risky ? [] : [POLL.always]), POLL.no];
      title = `#${notice.id} · Allow ${clip([...new Set(req.tools.map((t) => describeTool(t.tool)))].join(', '), 120)}?`;
    }
    try {
      const poll = await this.deps.transport.sendSelfPoll(title, options);
      if (!poll) return;
      this.agentMessageIds.add(poll.id);
      this.savePoll(poll.id, { secret: poll.secret, options, noticeId: notice.id, atMs: Date.now() });
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not send the answer buttons: ${String(err)}`);
    }
  }

  private savePoll(id: string, entry: { secret: string; options: string[]; noticeId: number; atMs: number }): void {
    const polls = this.polls();
    polls[id] = entry;
    const ids = Object.keys(polls).sort((a, b) => polls[b].atMs - polls[a].atMs);
    for (const old of ids.slice(200)) delete polls[old];
    this.deps.db.setSetting('self_chat_polls', JSON.stringify(polls));
  }

  private polls(): Record<string, { secret: string; options: string[]; noticeId: number; atMs: number }> {
    try {
      return JSON.parse(this.deps.db.getSetting('self_chat_polls') ?? '{}') as Record<string, { secret: string; options: string[]; noticeId: number; atMs: number }>;
    } catch {
      return {};
    }
  }

  /** The Owner tapped an option in one of our polls. */
  public async handlePollVote(v: { pollId: string; vote: { encPayload: Uint8Array; encIv: Uint8Array }; voterJid: string }): Promise<void> {
    const poll = this.polls()[v.pollId];
    if (!poll || !this.deps.transport.readPollVote) return;
    const chosen = this.deps.transport.readPollVote({ id: v.pollId, secret: poll.secret, options: poll.options }, v.vote, v.voterJid);
    if (chosen === null) {
      this.deps.orchestrator.log('warn', 'whatsapp', 'Could not read your poll answer — reply yes / no instead.');
      return;
    }
    if (poll.noticeId === TEST_POLL) {
      if (chosen.length) {
        await this.sendSafe(
          chosen[0] === POLL.testYes
            ? `${P} ✅ The buttons work. When I need your OK, tap *Yes, this once*, *Finish the whole job*, *Always allow* or *No* — or just reply yes / no.`
            : `${P} No problem — reply *yes* or *no* to my questions instead, or react 👍 / 👎.`
        );
      }
      return;
    }
    const words = chosen.length ? POLL_WORDS[chosen[0]] : null;
    const notice = this.deps.db.getSelfChatNotice(poll.noticeId);
    if (!words || !notice) return; // vote removed
    this.lastWhatsAppActivityMs = Date.now();
    if (!this.isPending(notice.kind, notice.refId)) {
      await this.sendSafe(`${P} #${notice.id} was already answered: ${this.outcome(notice.kind, notice.refId)}`);
      return;
    }
    await this.act(notice, words, this.pseudoMessage(v.pollId));
  }

  /** 👍 / 👎 on a question (or its poll) answers it. */
  public async handleReaction(r: { targetId: string; emoji: string }): Promise<void> {
    if (!r.emoji) return; // reaction removed
    const words = YES_EMOJI.test(r.emoji) ? 'yes' : NO_EMOJI.test(r.emoji) ? 'no' : null;
    if (!words) return;
    const viaPoll = this.polls()[r.targetId];
    const notices = viaPoll ? [this.deps.db.getSelfChatNotice(viaPoll.noticeId)].filter((n): n is SelfChatNoticeRecord => !!n) : this.deps.db.listSelfChatNoticesByWaId(r.targetId);
    if (notices.length !== 1) return;
    const notice = notices[0];
    if (!this.isPending(notice.kind, notice.refId)) return;
    this.lastWhatsAppActivityMs = Date.now();
    await this.act(notice, notice.kind === 'approval' ? (words === 'yes' ? 'ok' : 'no') : words, this.pseudoMessage(r.targetId));
  }

  private pseudoMessage(waMessageId: string): IncomingNormalizedMessage {
    return {
      waMessageId,
      remoteJid: '',
      senderJid: '',
      senderName: 'Owner',
      fromMe: true,
      body: '',
      mediaType: 'text',
      timestampMs: Date.now(),
      quotedWaMessageId: null,
    } as IncomingNormalizedMessage;
  }

  /** The item was handled (here or in the web app): edit or answer its WhatsApp message. */
  private async onResolved(kind: SelfChatNoticeKind, refId: number): Promise<void> {
    const k = key(kind, refId);
    const timer = this.timers.get(k);
    if (timer) clearTimeout(timer);
    this.timers.delete(k);
    this.due.delete(k);

    const notice = this.deps.db.getSelfChatNoticeFor(kind, refId);
    if (!notice || notice.status === 'closed') return;
    this.deps.db.closeSelfChatNotice(notice.id);
    if (!notice.waMessageId) return;

    const outcome = this.outcome(kind, refId);
    if (this.answeringFromWhatsApp.has(k)) return; // the reply to the Owner's message says it already
    const bundled = this.deps.db.listSelfChatNoticesByWaId(notice.waMessageId).length > 1;
    if (bundled) return;
    const original = notice.text.split('\n').filter((l) => !l.startsWith('↩️')).join('\n').trim();
    await this.deps.transport.editSelfMessage?.(notice.waMessageId, `${original}\n\n${outcome} — handled in the app`).catch(() => false);
  }

  // ------------------------------------------------------------------ incoming: the Owner's self-chat

  public async handleIncoming(msg: IncomingNormalizedMessage, opts: { desk?: boolean } = {}): Promise<void> {
    if (this.alreadyHandled(msg.waMessageId)) return;
    if (opts.desk) return this.handleDesk(msg);
    const text = msg.body.trim();
    if (!text) return;

    // "# question" (or "@bond question") talks to the agent. "#12 ok" stays an answer code.
    const ask = /^(?:@bond\b|#(?!\d))[\s:,]*([\s\S]*)$/i.exec(text);

    // "yes" / "@bond yes" right after the agent asked something answers THAT question —
    // it must never start a new conversation (which would just ask for permission again).
    const words = (ask ? ask[1] : text).trim();
    if (!msg.quotedWaMessageId && (SHORT_ANSWER.test(words) || (ask && /^edit\b/i.test(words)))) {
      const open = this.recentOpenNotices(ask ? 2 * 60 * 60_000 : 30 * 60_000);
      if (open.length === 1) {
        this.lastWhatsAppActivityMs = Date.now();
        await this.act(open[0], words, msg);
        return;
      }
      if (open.length > 1) {
        this.lastWhatsAppActivityMs = Date.now();
        await this.reply(msg, `${open.length} things are waiting — which one? Reply with its number, e.g. *${open[0].id} ${words.toLowerCase()}*, or swipe-reply to it.\n${open.map((n) => `• #${n.id} ${this.oneLine(n)}`).join('\n')}`);
        return;
      }
    }

    if (ask) {
      this.lastWhatsAppActivityMs = Date.now();
      await this.queueAsk(ask[1].trim(), msg);
      return;
    }

    const code = /^#?(\d{1,6})(?:\s+([\s\S]*))?$/.exec(text);
    if (code && (!code[2] || ACTION_START.test(code[2].trim()))) {
      const notice = this.deps.db.getSelfChatNotice(Number(code[1]));
      if (notice?.waMessageId) {
        this.lastWhatsAppActivityMs = Date.now();
        await this.act(notice, (code[2] ?? '').trim(), msg);
        return;
      }
    }

    if (msg.quotedWaMessageId) {
      const notices = this.deps.db.listSelfChatNoticesByWaId(msg.quotedWaMessageId);
      if (notices.length === 1) {
        this.lastWhatsAppActivityMs = Date.now();
        await this.act(notices[0], text, msg);
        return;
      }
      if (notices.length > 1) {
        this.lastWhatsAppActivityMs = Date.now();
        await this.reply(msg, `Which one? Reply with its number, e.g. *${notices[0].id} ok*.`);
        return;
      }
      // Swipe-reply to one of my answers = a follow-up question, no prefix needed.
      if (this.agentMessageIds.has(msg.quotedWaMessageId)) {
        this.lastWhatsAppActivityMs = Date.now();
        await this.queueAsk(text, msg);
        return;
      }
    }
    // Anything else is the Owner's own note — never read, never stored.
  }

  /**
   * The Bond Desk group: everything the Owner sends there is for the agent — no prefix. A leading
   * `#` or `@bond` (old habit) is dropped. Answers to numbered questions work as in the self-chat.
   */
  private async handleDesk(msg: IncomingNormalizedMessage): Promise<void> {
    const text = msg.body.trim().replace(/^(?:@bond\b|#(?!\d))[\s:,]*/i, '').trim();
    if (!text && !msg.attachment) return;
    this.lastWhatsAppActivityMs = Date.now();

    if (!msg.quotedWaMessageId && (SHORT_ANSWER.test(text) || /^edit\b/i.test(text))) {
      const open = this.recentOpenNotices(2 * 60 * 60_000);
      if (open.length === 1) return this.act(open[0], text, msg);
      if (open.length > 1) {
        await this.reply(msg, `${open.length} things are waiting — which one? Reply with its number, e.g. *${open[0].id} ${text.toLowerCase()}*, or swipe-reply to it.\n${open.map((n) => `• #${n.id} ${this.oneLine(n)}`).join('\n')}`);
        return;
      }
    }

    const code = /^#?(\d{1,6})(?:\s+([\s\S]*))?$/.exec(text);
    if (code && (!code[2] || ACTION_START.test(code[2].trim()))) {
      const notice = this.deps.db.getSelfChatNotice(Number(code[1]));
      if (notice?.waMessageId) return this.act(notice, (code[2] ?? '').trim(), msg);
    }

    if (msg.quotedWaMessageId) {
      const notices = this.deps.db.listSelfChatNoticesByWaId(msg.quotedWaMessageId);
      if (notices.length === 1) return this.act(notices[0], text, msg);
      if (notices.length > 1) {
        await this.reply(msg, `Which one? Reply with its number, e.g. *${notices[0].id} ok*.`);
        return;
      }
    }

    await this.queueAsk(text, msg);
  }

  /** True when the Owner talks to the agent in a Bond Desk group (no prefix needed). */
  private deskOn(): boolean {
    return Boolean(this.deps.transport.getOwnerDeskJid?.());
  }

  /** How a quick command is written for the Owner: `*stop*` in the Desk, `*#stop*` in the self-chat. */
  private cmd(word: string): string {
    return `*${this.deskOn() ? '' : '#'}${word}*`;
  }

  private pendingAsks: Array<{ question: string; msg: IncomingNormalizedMessage }> = [];
  private pendingFlush: Promise<void> | null = null;
  private askChain: Promise<void> = Promise.resolve();

  /**
   * Questions are answered one at a time, in order. Several sent together (typed quickly, or held
   * by WhatsApp while offline and delivered at once) become ONE question — not parallel runs that
   * each ask for the same permission.
   */
  private queueAsk(question: string, msg: IncomingNormalizedMessage): Promise<void> {
    // "# 12 yes" is an answer to notice #12, not a question.
    const code = /^#?(\d{1,6})\s+([\s\S]+)$/.exec(question);
    if (code && ACTION_START.test(code[2].trim())) {
      const notice = this.deps.db.getSelfChatNotice(Number(code[1]));
      if (notice?.waMessageId) return this.act(notice, code[2].trim(), msg);
    }
    const isCommand = COMMAND_RE.test(question);
    if (!isCommand) {
      this.saveAsk(question, msg);
      // Still answering an earlier question: say so, instead of looking ignored.
      if (this.asksInChain > 0 && !this.toldBusy) {
        this.toldBusy = true;
        void this.reply(msg, 'Got it — I’ll answer this right after the one I’m working on.');
      }
    }
    const windowMs = this.deps.mergeWindowMs ?? (this.deps.batchWindowMs === 0 ? 0 : 2500);
    if (windowMs <= 0 || msg.attachment || isCommand) return this.chain(() => this.ask(question, msg), [msg.waMessageId]);
    this.pendingAsks.push({ question, msg });
    if (!this.pendingFlush) {
      this.pendingFlush = new Promise<void>((r) => setTimeout(r, windowMs)).then(() => {
        const batch = this.pendingAsks.splice(0);
        this.pendingFlush = null;
        const texts = [...new Set(batch.map((b) => b.question.trim()).filter(Boolean))];
        return this.chain(
          () => this.ask(texts.join('\n'), batch[batch.length - 1].msg),
          batch.map((b) => b.msg.waMessageId)
        );
      });
    }
    return this.pendingFlush;
  }

  private asksInChain = 0;
  private toldBusy = false;

  /** Runs questions one after another; `ids` are the WhatsApp messages it answers (forgotten once answered). */
  private chain(fn: () => Promise<void>, ids: string[] = []): Promise<void> {
    this.asksInChain++;
    const run = () => fn().finally(() => this.forgetAsks(ids));
    const p = this.askChain.then(run, run).finally(() => {
      if (--this.asksInChain === 0) this.toldBusy = false;
    });
    this.askChain = p.catch(() => {});
    return p;
  }

  // ------------------------------------------------------------------ questions survive a restart

  private static readonly ASKS_SETTING = 'owner_pending_asks';
  private static readonly HANDLED_SETTING = 'owner_handled_ids';

  private savedAsks(): Array<{ id: string; question: string; atMs: number; file: boolean }> {
    try {
      const v = JSON.parse(this.deps.db.getSetting(SelfChatDesk.ASKS_SETTING) ?? '[]') as unknown;
      return Array.isArray(v) ? (v as Array<{ id: string; question: string; atMs: number; file: boolean }>) : [];
    } catch {
      return [];
    }
  }

  private saveAsk(question: string, msg: IncomingNormalizedMessage): void {
    const asks = this.savedAsks().filter((a) => a.id !== msg.waMessageId);
    asks.push({ id: msg.waMessageId, question, atMs: msg.timestampMs || Date.now(), file: Boolean(msg.attachment) });
    this.deps.db.setSetting(SelfChatDesk.ASKS_SETTING, JSON.stringify(asks.slice(-20)));
  }

  private forgetAsks(ids: string[]): void {
    if (ids.length === 0) return;
    const left = this.savedAsks().filter((a) => !ids.includes(a.id));
    this.deps.db.setSetting(SelfChatDesk.ASKS_SETTING, JSON.stringify(left));
  }

  /** WhatsApp can hand a message over again after a restart; each one is acted on once. */
  private alreadyHandled(id: string): boolean {
    let ids: string[] = [];
    try {
      ids = JSON.parse(this.deps.db.getSetting(SelfChatDesk.HANDLED_SETTING) ?? '[]') as string[];
    } catch {
      ids = [];
    }
    if (ids.includes(id)) return true;
    ids.push(id);
    this.deps.db.setSetting(SelfChatDesk.HANDLED_SETTING, JSON.stringify(ids.slice(-200)));
    return false;
  }

  /**
   * After a restart: questions that were never answered are answered now (up to 2 hours old);
   * older ones, and ones with a file (the file isn't kept), get a note asking to send them again.
   */
  public async recoverPendingAsks(now = Date.now()): Promise<number> {
    const asks = this.savedAsks();
    if (asks.length === 0) return 0;
    let answered = 0;
    const runs: Array<Promise<void>> = [];
    for (const a of asks) {
      const short = clip(a.question || 'your file', 80);
      const mins = Math.round((now - a.atMs) / 60_000);
      if (now - a.atMs > 2 * 60 * 60_000) {
        this.forgetAsks([a.id]);
        await this.sendSafe(`${P} I restarted before I answered “${short}” (${mins >= 90 ? `${Math.round(mins / 60)} hours` : `${mins} min`} ago). Send it again if you still need it.`);
        continue;
      }
      if (a.file) {
        this.forgetAsks([a.id]);
        await this.sendSafe(`${P} I restarted before I looked at the file you sent with “${short}”. Please send it again.`);
        continue;
      }
      await this.sendSafe(`${P} I restarted before I answered “${short}” — answering it now.`);
      const msg: IncomingNormalizedMessage = {
        waMessageId: a.id,
        remoteJid: this.deps.transport.getOwnerDeskJid?.() ?? this.deps.transport.getOwnJid() ?? '',
        senderJid: this.deps.transport.getOwnJid() ?? '',
        senderName: 'Owner',
        fromMe: true,
        mediaType: 'text',
        body: a.question,
        quotedWaMessageId: null,
        timestampMs: a.atMs,
      };
      runs.push(this.chain(() => this.ask(a.question, msg), [a.id]));
      answered++;
    }
    await Promise.all(runs);
    return answered;
  }

  /** Open questions to the Owner (newest first) whose item is still waiting. */
  private recentOpenNotices(maxAgeMs: number): SelfChatNoticeRecord[] {
    const db = this.deps.db;
    return db
      .listOpenSelfChatNotices()
      .filter((n) => {
        const sent = Date.parse(`${(n.sentAt ?? n.createdAt).replace(' ', 'T')}Z`);
        if (!Number.isFinite(sent) || Date.now() - sent > maxAgeMs) return false;
        return n.kind === 'approval'
          ? db.getApprovalById(n.refId)?.status === 'pending'
          : db.getPermissionRequest(n.refId)?.status === 'pending';
      })
      .reverse();
  }

  private async ask(question: string, msg: IncomingNormalizedMessage): Promise<void> {
    if ((!question && !msg.attachment) || /^(help|\?)$/i.test(question)) {
      await this.reply(msg, this.helpText());
      return;
    }
    const db = this.deps.db;
    const o = this.deps.orchestrator;
    if (!msg.attachment) {
      const handled = await this.command(question, msg);
      if (handled) return;
    }
    // A photo or file sent with a "#" caption comes along with the question.
    const attachments: OwnerAttachment[] = [];
    if (msg.attachment) {
      try {
        const buffer = await msg.attachment.download();
        attachments.push(await o.saveOwnerFile(buffer, msg.attachment.fileName ?? `whatsapp-file`, msg.attachment.mimeType));
      } catch (err) {
        await this.reply(msg, `I couldn't open that file: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    o.emit(
      'owner_chat',
      db.addOwnerChat('owner', question || 'Have a look at this file.', {
        source: 'whatsapp',
        ...(attachments.length ? { attachments: attachments.map((a) => ({ name: a.name, mime: a.mime, size: (a as { size?: number }).size ?? 0, path: a.path })) } : {}),
      })
    );
    await this.deps.transport.setTypingPresence?.(msg.remoteJid, true).catch(() => {});

    let res: OwnerCommandResult;
    // A long job (a PDF, a big inbox search) gets a quick "on it" so it doesn't look ignored.
    const onIt = setTimeout(() => void this.reply(msg, 'On it — give me a minute ⏳'), this.deps.onItAfterMs ?? 12_000);
    onIt.unref?.();
    try {
      res = await o.handleOwnerCommand(question, { attachments });
    } catch (err) {
      res = { ok: false, replyText: `Something went wrong: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      clearTimeout(onIt);
      await this.deps.transport.setTypingPresence?.(msg.remoteJid, false).catch(() => {});
    }
    o.emit(
      'owner_chat',
      db.addOwnerChat('agent', res.replyText || 'Done.', {
        source: 'whatsapp',
        ok: res.ok,
        action: res.action,
        targetJid: res.targetJid,
        approvalId: res.approvalId,
        permissionRequestId: res.permissionRequestId,
        ...(res.files?.length ? { files: res.files } : {}),
      })
    );

    if (res.approvalId) {
      await this.sendNotice(db.upsertSelfChatNotice({ kind: 'approval', refId: res.approvalId, fromWhatsApp: true }), msg.waMessageId);
    } else if (res.permissionRequestId) {
      await this.sendNotice(db.upsertSelfChatNotice({ kind: 'permission', refId: res.permissionRequestId, fromWhatsApp: true }), msg.waMessageId);
    } else {
      await this.reply(msg, res.replyText || 'Done.');
      await this.sendFiles(res.files ?? []);
    }
  }

  /** Files the agent made go to the self-chat as documents. */
  private async sendFiles(files: string[]): Promise<void> {
    for (const f of files) {
      try {
        const id = await this.deps.transport.sendSelfDocument?.(this.deps.orchestrator.workspacePath(f));
        if (id) this.agentMessageIds.add(id);
      } catch (err) {
        this.deps.orchestrator.log('warn', 'whatsapp', `Could not send ${f} to WhatsApp: ${String(err)}`);
      }
    }
  }

  private async act(notice: SelfChatNoticeRecord, words: string, msg: IncomingNormalizedMessage): Promise<void> {
    if (!this.isPending(notice.kind, notice.refId)) {
      await this.reply(msg, `#${notice.id} was already handled — ${this.outcome(notice.kind, notice.refId)}`);
      return;
    }
    if (!words || /^(details?|show)$/i.test(words)) {
      await this.sendNotice(notice, msg.waMessageId);
      return;
    }
    const k = key(notice.kind, notice.refId);
    const o = this.deps.orchestrator;
    try {
      if (notice.kind === 'approval') {
        const edit = /^edit\b[\s:]*([\s\S]+)$/i.exec(words);
        if (!edit && !APPROVE_WORDS.test(words) && !REJECT_WORDS.test(words)) {
          await this.reply(msg, `For #${notice.id} reply *ok* to send, *no* to skip, or *edit* followed by your own text.`);
          return;
        }
        this.answeringFromWhatsApp.add(k);
        if (edit) await o.resolveApproval(notice.refId, 'approve_send', { editedReply: edit[1].trim() });
        else await o.resolveApproval(notice.refId, APPROVE_WORDS.test(words) ? 'approve_send' : 'reject');
      } else {
        const decision: PermissionDecision | null = ALWAYS_WORDS.test(words)
          ? 'allow_always'
          : TASK_WORDS.test(words)
            ? 'allow_task'
          : ALLOW_WORDS.test(words)
            ? 'allow_once'
            : DENY_WORDS.test(words)
              ? 'deny'
              : null;
        if (!decision) {
          await this.reply(msg, `For #${notice.id} tap the poll, or reply *yes* (this time), *all* (finish the whole job), *always*, or *no*.`);
          return;
        }
        const req = this.deps.db.getPermissionRequest(notice.refId);
        const risky = !!req && req.tools.some((t) => ALWAYS_ASK.has(classifyTool(t.tool)));
        if (decision === 'allow_always' && risky) {
          await this.reply(msg, `#${notice.id} can't be allowed for good (${riskWords(req!)}) — I ask every time. Reply *yes* for this once, or *no*.`);
          return;
        }
        this.answeringFromWhatsApp.add(k);
        // Answered from the phone → the agent's answer comes back here too.
        this.deps.db.upsertSelfChatNotice({ kind: 'permission', refId: notice.refId, fromWhatsApp: true });
        void o.resolvePermission(notice.refId, decision).catch((err) =>
          o.log('error', 'permission', `Could not continue: ${err instanceof Error ? err.message : String(err)}`)
        );
      }
      await this.reply(msg, `#${notice.id} ${this.outcome(notice.kind, notice.refId)}`);
    } catch (err) {
      await this.reply(msg, `Couldn't do that: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.answeringFromWhatsApp.delete(k);
    }
  }

  /** Answers to questions the Owner asked from WhatsApp (after a permission) go back to WhatsApp. */
  private async sendProactivePermission(id: number): Promise<void> {
    if (this.deps.transport.getStatus() !== 'connected') return; // the normal reminder picks it up later
    try {
      await this.sendNotice(this.deps.db.upsertSelfChatNotice({ kind: 'permission', refId: id, fromWhatsApp: true }));
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not message you on WhatsApp: ${String(err)}`);
    }
  }

  /** Sends a message to the self-chat, never throwing (alerts, proactive messages). */
  private async sendSafe(text: string): Promise<string | null> {
    if (this.deps.transport.getStatus() !== 'connected') return null;
    try {
      return await this.send(text);
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not message you on WhatsApp: ${String(err)}`);
      return null;
    }
  }

  private async onOwnerChat(entry: OwnerChatRecord): Promise<void> {
    const meta = (entry.meta ?? {}) as { afterPermissionId?: number; permissionRequestId?: number; source?: string; files?: string[] };
    // The agent reaching out on its own (brief, inbox, money, follow-ups) — goes to WhatsApp.
    if (entry.role === 'agent' && meta.source === 'proactive' && !meta.permissionRequestId) {
      const id = await this.sendSafe(`${P} ${toWhatsAppText(entry.text)}`);
      if (id) await this.sendFiles(meta.files ?? []);
      return;
    }
    if (entry.role !== 'agent' || !meta.afterPermissionId || meta.source === 'whatsapp') return;
    const origin = this.deps.db.getSelfChatNoticeFor('permission', meta.afterPermissionId);
    if (!origin?.fromWhatsApp) return;
    try {
      if (meta.permissionRequestId) {
        await this.sendNotice(this.deps.db.upsertSelfChatNotice({ kind: 'permission', refId: meta.permissionRequestId, fromWhatsApp: true }));
      } else {
        await this.send(`${P} ${toWhatsAppText(entry.text)}`);
        await this.sendFiles(meta.files ?? []);
      }
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not send the answer to WhatsApp: ${String(err)}`);
    }
  }

  // ------------------------------------------------------------------ text

  private fullText(notice: SelfChatNoticeRecord): string | null {
    const db = this.deps.db;
    if (notice.kind === 'approval') {
      const a = db.getApprovalById(notice.refId);
      if (!a) return null;
      const group = db.getSyncedGroup(a.groupJid)?.subject ?? 'a group';
      const isDraftForOwner = a.reasonsJson.includes(OWNER_PREVIEW_REASON) || a.waMessageId.startsWith('owner-cmd-');
      const asked = isDraftForOwner ? null : db.getMessageById(a.messageId);
      const reasons = parseReasons(a.reasonsJson).filter((r) => r !== OWNER_PREVIEW_REASON);
      return [
        `${P} *#${notice.id} · ${group}*`,
        asked?.body ? `${a.senderName}: “${clip(asked.body, 300)}”` : null,
        isDraftForOwner ? `Draft for the group:` : `My reply:`,
        clip(a.draftReply, 1200),
        reasons.length ? `_Why I'm asking: ${reasons.join(' · ')}_` : null,
        `↩️ Tap in the poll below, react 👍 / 👎, or reply *ok* · *no* · *edit* + your text`,
      ]
        .filter(Boolean)
        .join('\n');
    }
    const p = db.getPermissionRequest(notice.refId);
    if (!p) return null;
    const labels = [...new Set(p.tools.map((t) => describeTool(t.tool)))].join(', ');
    const where =
      p.origin === 'group' && p.groupJid
        ? `In ${db.getSyncedGroup(p.groupJid)?.subject ?? 'a group'}${this.askedLine(p)}`
        : 'For your question';
    const details = p.tools.flatMap((t) => inputLines(t.input)).slice(0, 4);
    const risky = p.tools.some((t) => ALWAYS_ASK.has(classifyTool(t.tool)));
    return [
      `${P} *#${notice.id} · Permission*${risky ? ` ⚠️ ${riskWords(p)}` : ''}`,
      `I want to use *${labels}*`,
      where,
      ...details,
      `↩️ Tap in the poll below, react 👍 / 👎, or reply *yes* · *no*${risky ? '' : ' · *always*'}`,
    ].join('\n');
  }

  private askedLine(p: PermissionRequestRecord): string {
    const m = p.messageId ? this.deps.db.getMessageById(p.messageId) : null;
    return m?.role === 'member' && m.body ? ` — ${m.senderName}: “${clip(m.body, 160)}”` : '';
  }

  private oneLine(n: SelfChatNoticeRecord): string {
    if (n.kind === 'approval') {
      const a = this.deps.db.getApprovalById(n.refId);
      const group = a ? this.deps.db.getSyncedGroup(a.groupJid)?.subject ?? 'a group' : 'a group';
      return `${group} — reply to ${a?.senderName ?? 'someone'}`;
    }
    const p = this.deps.db.getPermissionRequest(n.refId);
    return `Use ${[...new Set((p?.tools ?? []).map((t) => describeTool(t.tool)))].join(', ')}`;
  }

  private outcome(kind: SelfChatNoticeKind, refId: number): string {
    if (kind === 'approval') {
      const a = this.deps.db.getApprovalById(refId);
      const group = a ? this.deps.db.getSyncedGroup(a.groupJid)?.subject ?? 'the group' : 'the group';
      if (a?.status === 'approved_sent') return `✓ Sent to ${group}`;
      if (a?.status === 'approved_silent') return '✓ Approved (not sent)';
      if (a?.status === 'rejected') return '✕ Not sent';
      return 'is still waiting';
    }
    const p = this.deps.db.getPermissionRequest(refId);
    if (p?.status === 'allowed') return '✓ Allowed — the agent is continuing';
    if (p?.status === 'denied' && this.deps.db.getSetting(`perm_superseded:${refId}`)) return '↪️ Replaced by a newer question';
    if (p?.status === 'denied') return '✕ Declined — the agent will continue without it';
    return 'is still waiting';
  }

  /** Quick controls: #stop, #resume, #status, #brief, #reminders, #mute, #unmute, #trust Sai, #untrust Sai. */
  private async command(text: string, msg: IncomingNormalizedMessage): Promise<boolean> {
    const db = this.deps.db;
    const o = this.deps.orchestrator;
    const rt = this.deps.runtime;
    const t = text.trim();
    let m: RegExpExecArray | null;
    if (/^(stop|pause)[.!]*$/i.test(t)) {
      rt.setMasterPaused(true);
      o.log('warn', 'control', 'You paused the agent from WhatsApp.');
      await this.reply(msg, `⏸️ Stopped. I won’t reply anywhere or do anything on my own until you send ${this.cmd('resume')}.`);
      return true;
    }
    if (/^(resume|start|unpause|go on)[.!]*$/i.test(t)) {
      rt.setMasterPaused(false);
      o.log('info', 'control', 'You resumed the agent from WhatsApp.');
      await this.reply(msg, '▶️ Back on.');
      return true;
    }
    if (/^status\??$/i.test(t)) {
      await this.reply(msg, this.statusText());
      return true;
    }
    if (/^(reminders|follow[- ]?ups|todo)\??$/i.test(t)) {
      const list = listFollowUps(db);
      await this.reply(
        msg,
        list.length
          ? `*I’m keeping an eye on ${list.length}:*\n${list
              .slice(0, 15)
              .map((f) => `• #${f.id} ${new Date(f.atIso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })} — ${f.about}`)
              .join('\n')}\n\nSend ${this.cmd('forget 3')} to drop one.`
          : 'Nothing on my list right now. Tell me “remind me…” anytime.'
      );
      return true;
    }
    if ((m = /^(?:forget|drop|cancel)\s+#?(\d+)$/i.exec(t))) {
      const n = closeFollowUps(db, [Number(m[1])], 'cancelled');
      await this.reply(msg, n ? `Dropped #${m[1]}.` : `There’s no open reminder #${m[1]}.`);
      return true;
    }
    if (/^(brief|morning brief|briefing)$/i.test(t)) {
      if (!this.deps.proactive) return false;
      await this.reply(msg, 'Putting your brief together…');
      const r = await this.deps.proactive.runRoutine('morning_brief');
      if (r === 'error') await this.reply(msg, 'I couldn’t make the brief right now — try again in a bit.');
      return true;
    }
    if (/^(mute|quiet|shh+)[.!]*$/i.test(t)) {
      writeProactiveSettings(db, { enabled: false });
      await this.reply(msg, `🔕 I won’t message you on my own (briefs, inbox, money, reminders) until you send ${this.cmd('unmute')}. Questions that need you still come through.`);
      return true;
    }
    if (/^(unmute|loud|wake up)[.!]*$/i.test(t)) {
      writeProactiveSettings(db, { enabled: true });
      await this.reply(msg, '🔔 Back to keeping you posted.');
      return true;
    }
    if ((m = /^(un)?trust\s+(.+)$/i.exec(t))) {
      const r = o.trustPerson(m[2], !m[1]);
      await this.reply(msg, r.text);
      return true;
    }
    if (/^trusted\??$/i.test(t)) {
      const people = listTrusted(db);
      await this.reply(msg, people.length ? `Trusted: ${people.map((p) => p.name).join(', ')}` : `Nobody is on the trusted list. Add someone with ${this.cmd('trust Name')}.`);
      return true;
    }
    return false;
  }

  private statusText(): string {
    const db = this.deps.db;
    const rt = this.deps.runtime;
    const groups = db.listSyncedGroups(true);
    const waiting = db.listOpenSelfChatNotices().filter((n) => this.isPending(n.kind, n.refId)).length;
    const limited = rt.getRateLimitedUntilIso();
    const ps = readProactiveSettings(db);
    return [
      rt.isMasterPaused() ? `⏸️ *Stopped* — send ${this.cmd('resume')}` : '✅ *Working*',
      `Watching ${groups.length} group${groups.length === 1 ? '' : 's'}${groups.length ? `: ${groups.map((g) => g.subject).join(', ')}` : ''}`,
      `${waiting} thing${waiting === 1 ? '' : 's'} waiting for you · ${listFollowUps(db).length} reminders`,
      limited ? `Out of Claude until ${new Date(limited).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '',
      ps.enabled ? `🔔 Keeping you posted (quiet ${ps.quietStart}:00–${ps.quietEnd}:00)` : `🔕 Muted — send ${this.cmd('unmute')}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private helpText(): string {
    const pending = this.deps.db.listOpenSelfChatNotices().filter((n) => this.isPending(n.kind, n.refId));
    const desk = this.deskOn();
    return [
      `${P} *Agent Bond on WhatsApp*`,
      desk
        ? '• Just type — everything you send here comes to me (e.g. _unpaid invoices this week?_). Files and photos too.'
        : '• *#* + your question — I answer here (e.g. _# unpaid invoices this week?_)',
      '• Swipe-reply to my answer to ask a follow-up',
      desk ? '• *@group* + what to say — I draft it for your OK' : '• *# @group* + what to say — I draft it for your OK',
      '• Reply *ok / no / edit …* or *yes / always / no* to my numbered messages',
      `• ${this.cmd('brief')} your brief now · ${this.cmd('reminders')} what I’m watching · ${this.cmd('status')}`,
      `• ${this.cmd('trust Sai')} lets a teammate get look-ups/drafts without you · ${this.cmd('mute')} / ${this.cmd('unmute')} · ${this.cmd('stop')} / ${this.cmd('resume')}`,
      pending.length ? `\nWaiting for you: ${pending.map((n) => `#${n.id}`).join(', ')}` : '\nNothing is waiting for you.',
    ].join('\n');
  }

  // ------------------------------------------------------------------ helpers

  private isPending(kind: SelfChatNoticeKind, refId: number): boolean {
    return kind === 'approval'
      ? this.deps.db.getApprovalById(refId)?.status === 'pending'
      : this.deps.db.getPermissionRequest(refId)?.status === 'pending';
  }

  /** Ids of everything the agent wrote here, so a swipe-reply to it continues the conversation. */
  private readonly agentMessageIds = new Set<string>();

  private async send(text: string, quotedWaMessageId?: string): Promise<string | null> {
    if (!this.deps.transport.sendSelfMessage) throw new Error('This WhatsApp connection cannot message you.');
    const id = await this.deps.transport.sendSelfMessage(text, quotedWaMessageId ? { quotedWaMessageId } : undefined);
    if (id) {
      this.agentMessageIds.add(id);
      if (this.agentMessageIds.size > 500) this.agentMessageIds.delete(this.agentMessageIds.values().next().value!);
    }
    return id;
  }

  private async reply(msg: IncomingNormalizedMessage, text: string): Promise<void> {
    try {
      await this.send(text.startsWith(P) ? text : `${P} ${toWhatsAppText(text)}`, msg.waMessageId);
    } catch (err) {
      this.deps.orchestrator.log('warn', 'whatsapp', `Could not reply on WhatsApp: ${String(err)}`);
    }
  }
}

/** Markdown from the CLI → WhatsApp formatting (*bold*, _italic_, no # headings). */
export function toWhatsAppText(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)');
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function parseReasons(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function inputLines(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  return Object.entries(input as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== '' && (typeof v !== 'object' || Array.isArray(v)))
    .slice(0, 3)
    .map(([k, v]) => {
      const label = k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      return `_${label}:_ ${clip(typeof v === 'string' ? v : JSON.stringify(v), 160)}`;
    });
}
