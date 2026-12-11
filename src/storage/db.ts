import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActivityLogRecord,
  ApprovalRecord,
  ApprovalStatus,
  DocumentRecord,
  DocumentStatus,
  ExtractedDocument,
  FeedbackRecord,
  GroupMessageRecord,
  GroupTriggerMode,
  LearningProposalRecord,
  LogLevel,
  MediaType,
  MessageRole,
  OneTimeDmRecord,
  OvernightItemRecord,
  OvernightStatus,
  PermissionRuleRecord,
  PermissionRuleType,
  PermissionTier,
  ProposalStatus,
  ProposalTargetType,
  RestrictedAlertRecord,
  ScheduleCadence,
  ScheduleDeliveryMode,
  ScheduledJobRecord,
  SyncedContactRecord,
  SyncedGroupRecord,
  TaskRecord,
  TaskStatus,
} from '../types.js';

export function slugifyHandle(input: string, fallback = 'item'): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || fallback;
}

export class BondDatabase {
  public readonly raw: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.raw = new DatabaseSync(dbPath);
    this.raw.exec('PRAGMA journal_mode = WAL;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  public close(): void {
    this.raw.close();
  }

  private migrate(): void {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS group_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        wa_message_id TEXT NOT NULL UNIQUE,
        group_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('owner','member','agent')),
        media_type TEXT NOT NULL CHECK(media_type IN ('text','image','pdf','audio','document')),
        body TEXT NOT NULL DEFAULT '',
        transcript TEXT,
        attachment_path TEXT,
        attachment_mime TEXT,
        attachment_hash TEXT,
        quoted_wa_message_id TEXT,
        timestamp_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_group_messages_group_ts
        ON group_messages(group_jid, timestamp_ms DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS group_messages_fts USING fts5(
        body,
        transcript,
        sender_name,
        content='group_messages',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS trg_group_messages_ai AFTER INSERT ON group_messages BEGIN
        INSERT INTO group_messages_fts(rowid, body, transcript, sender_name)
        VALUES (new.id, new.body, COALESCE(new.transcript, ''), new.sender_name);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_group_messages_au AFTER UPDATE ON group_messages BEGIN
        INSERT INTO group_messages_fts(group_messages_fts, rowid, body, transcript, sender_name)
        VALUES ('delete', old.id, old.body, COALESCE(old.transcript, ''), old.sender_name);
        INSERT INTO group_messages_fts(rowid, body, transcript, sender_name)
        VALUES (new.id, new.body, COALESCE(new.transcript, ''), new.sender_name);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_group_messages_ad AFTER DELETE ON group_messages BEGIN
        INSERT INTO group_messages_fts(group_messages_fts, rowid, body, transcript, sender_name)
        VALUES ('delete', old.id, old.body, COALESCE(old.transcript, ''), old.sender_name);
      END;

      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER REFERENCES group_messages(id) ON DELETE SET NULL,
        wa_message_id TEXT,
        group_jid TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        attachment_path TEXT,
        attachment_hash TEXT,
        status TEXT NOT NULL CHECK(status IN ('auto_approved','approved','pending_approval','rejected','ignored')),
        document_type TEXT NOT NULL DEFAULT 'other',
        vendor_name TEXT,
        invoice_number TEXT,
        invoice_date TEXT,
        due_date TEXT,
        currency TEXT NOT NULL DEFAULT 'INR',
        subtotal REAL,
        tax_amount REAL,
        tax_id TEXT,
        total_amount REAL,
        payment_status TEXT NOT NULL DEFAULT 'unknown',
        category TEXT NOT NULL DEFAULT 'Other',
        summary TEXT NOT NULL DEFAULT '',
        line_items_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 0,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(attachment_hash);
      CREATE INDEX IF NOT EXISTS idx_documents_vendor_inv ON documents(vendor_name, invoice_number);

      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
        wa_message_id TEXT NOT NULL,
        group_jid TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','processing','awaiting_approval','completed','failed','ignored')),
        skill_used TEXT,
        ack_sent INTEGER NOT NULL DEFAULT 0,
        final_reply_sent INTEGER NOT NULL DEFAULT 0,
        group_reply TEXT,
        internal_notes TEXT,
        error_message TEXT,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        message_id INTEGER NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
        document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
        group_jid TEXT NOT NULL,
        wa_message_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved_sent','approved_silent','rejected')),
        reasons_json TEXT NOT NULL DEFAULT '[]',
        draft_reply TEXT NOT NULL DEFAULT '',
        final_reply TEXT,
        planned_actions_json TEXT NOT NULL DEFAULT '[]',
        extracted_doc_json TEXT,
        owner_replied_in_group INTEGER NOT NULL DEFAULT 0,
        owner_note TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS feedback_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL CHECK(source IN ('approval_edit','approval_reject','owner_group_message','manual_teach')),
        approval_id INTEGER REFERENCES approvals(id) ON DELETE SET NULL,
        message_id INTEGER REFERENCES group_messages(id) ON DELETE SET NULL,
        before_text TEXT,
        after_text TEXT,
        note TEXT NOT NULL DEFAULT '',
        processed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS learning_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL CHECK(target_type IN ('memory','skill')),
        target_path TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        before_content TEXT NOT NULL,
        proposed_content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','dismissed','rolled_back')),
        backup_path TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL CHECK(level IN ('info','warn','error','debug')),
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(id DESC);

      -- ===================== v2 TABLES =====================

      CREATE TABLE IF NOT EXISTS synced_groups (
        jid TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        handle TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        is_paused INTEGER NOT NULL DEFAULT 0,
        trigger_mode TEXT NOT NULL DEFAULT 'mention_only' CHECK(trigger_mode IN ('mention_only','all_work')),
        reply_to_owner_triggers INTEGER NOT NULL DEFAULT 1,
        tone_instructions TEXT NOT NULL DEFAULT '',
        reply_signature TEXT NOT NULL DEFAULT '',
        enabled_skills_json TEXT NOT NULL DEFAULT '[]',
        working_hours_json TEXT,
        retention_days INTEGER NOT NULL DEFAULT 0,
        participant_count INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS synced_contacts (
        jid TEXT PRIMARY KEY,
        phone TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL DEFAULT '',
        push_name TEXT NOT NULL DEFAULT '',
        handle TEXT NOT NULL,
        group_jids_json TEXT NOT NULL DEFAULT '[]',
        synced_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS permission_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tier TEXT NOT NULL CHECK(tier IN ('auto','ask_me','restricted')),
        scope_group_jid TEXT,
        rule_type TEXT NOT NULL CHECK(rule_type IN ('tool','skill','topic')),
        pattern TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        group_jid TEXT NOT NULL,
        cadence TEXT NOT NULL CHECK(cadence IN ('once','daily','weekly','monthly','cron')),
        schedule_expr TEXT NOT NULL DEFAULT '',
        run_at_iso TEXT,
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        prompt TEXT NOT NULL,
        skill_name TEXT,
        delivery_mode TEXT NOT NULL DEFAULT 'direct_send' CHECK(delivery_mode IN ('direct_send','approval_first')),
        run_during_sleep INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        last_run_at TEXT,
        last_status TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS overnight_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
        group_jid TEXT NOT NULL,
        wa_message_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ran','dismissed')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS restricted_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER REFERENCES group_messages(id) ON DELETE SET NULL,
        group_jid TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        matched_rule TEXT NOT NULL,
        excerpt TEXT NOT NULL DEFAULT '',
        acknowledged INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS one_time_dm_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient_jid TEXT NOT NULL,
        recipient_name TEXT NOT NULL,
        handle_used TEXT NOT NULL,
        prompt TEXT NOT NULL,
        message_sent TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('sent','failed','blocked')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    this.seedDefaultPermissionRules();
  }

  private seedDefaultPermissionRules(): void {
    const countRow = this.raw
      .prepare('SELECT COUNT(*) AS c FROM permission_rules')
      .get() as { c: number };
    if (countRow.c > 0) return;

    const defaults: Array<{
      tier: PermissionTier;
      ruleType: PermissionRuleType;
      pattern: string;
      description: string;
    }> = [
      { tier: 'auto', ruleType: 'skill', pattern: 'group-qa', description: 'Routine Q&A from isolated group memory' },
      { tier: 'auto', ruleType: 'skill', pattern: 'invoice-processing', description: 'Routine invoices within auto-approve limit' },
      { tier: 'ask_me', ruleType: 'tool', pattern: 'stripe.payment', description: 'Stripe payment links & payment actions' },
      { tier: 'ask_me', ruleType: 'tool', pattern: 'email.send', description: 'Sending external emails' },
      { tier: 'restricted', ruleType: 'tool', pattern: 'stripe.refund', description: 'Issuing refunds is hard-blocked' },
      { tier: 'restricted', ruleType: 'tool', pattern: 'delete.', description: 'Deleting records is hard-blocked' },
      { tier: 'restricted', ruleType: 'topic', pattern: 'salary', description: 'Never discuss personal/staff salaries in groups' },
      { tier: 'restricted', ruleType: 'topic', pattern: 'bank password', description: 'Never share banking credentials or OTPs' },
    ];

    const stmt = this.raw.prepare(
      `INSERT INTO permission_rules (tier, scope_group_jid, rule_type, pattern, description, enabled)
       VALUES (?, NULL, ?, ?, ?, 1)`
    );
    for (const d of defaults) {
      stmt.run(d.tier, d.ruleType, d.pattern, d.description);
    }
  }

  // -------------------- Settings --------------------

  public getSetting(key: string): string | null {
    const row = this.raw
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  public setSetting(key: string, value: string): void {
    this.raw
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(key, value);
  }

  public getAllSettings(): Record<string, string> {
    const rows = this.raw.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  // -------------------- Group Messages --------------------

  public insertMessage(input: {
    waMessageId: string;
    groupJid: string;
    senderJid: string;
    senderName: string;
    role: MessageRole;
    mediaType: MediaType;
    body: string;
    transcript?: string | null;
    attachmentPath?: string | null;
    attachmentMime?: string | null;
    attachmentHash?: string | null;
    quotedWaMessageId?: string | null;
    timestampMs: number;
  }): GroupMessageRecord {
    const existing = this.getMessageByWaId(input.waMessageId);
    if (existing) return existing;

    const result = this.raw
      .prepare(
        `INSERT INTO group_messages (
          wa_message_id, group_jid, sender_jid, sender_name, role, media_type,
          body, transcript, attachment_path, attachment_mime, attachment_hash,
          quoted_wa_message_id, timestamp_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.waMessageId,
        input.groupJid,
        input.senderJid,
        input.senderName,
        input.role,
        input.mediaType,
        input.body,
        input.transcript ?? null,
        input.attachmentPath ?? null,
        input.attachmentMime ?? null,
        input.attachmentHash ?? null,
        input.quotedWaMessageId ?? null,
        input.timestampMs
      );

    return this.getMessageById(Number(result.lastInsertRowid))!;
  }

  public getMessageById(id: number): GroupMessageRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM group_messages WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMessage(row) : null;
  }

  public getMessageByWaId(waMessageId: string): GroupMessageRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM group_messages WHERE wa_message_id = ?')
      .get(waMessageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessage(row) : null;
  }

  public updateMessageTranscript(id: number, transcript: string): void {
    this.raw
      .prepare('UPDATE group_messages SET transcript = ? WHERE id = ?')
      .run(transcript, id);
  }

  public getRecentMessages(groupJid: string, limit = 25): GroupMessageRecord[] {
    const rows = this.raw
      .prepare(
        `SELECT * FROM group_messages
         WHERE group_jid = ?
         ORDER BY timestamp_ms DESC, id DESC
         LIMIT ?`
      )
      .all(groupJid, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMessage(r)).reverse();
  }

  public hasOwnerRepliedSince(groupJid: string, sinceTimestampMs: number): boolean {
    const row = this.raw
      .prepare(
        `SELECT 1 AS found FROM group_messages
         WHERE group_jid = ? AND role = 'owner' AND timestamp_ms > ?
         LIMIT 1`
      )
      .get(groupJid, sinceTimestampMs) as { found: number } | undefined;
    return Boolean(row?.found);
  }

  private mapMessage(row: Record<string, unknown>): GroupMessageRecord {
    return {
      id: Number(row['id']),
      waMessageId: String(row['wa_message_id']),
      groupJid: String(row['group_jid']),
      senderJid: String(row['sender_jid']),
      senderName: String(row['sender_name']),
      role: row['role'] as MessageRole,
      mediaType: row['media_type'] as MediaType,
      body: String(row['body'] ?? ''),
      transcript: row['transcript'] != null ? String(row['transcript']) : null,
      attachmentPath: row['attachment_path'] != null ? String(row['attachment_path']) : null,
      attachmentMime: row['attachment_mime'] != null ? String(row['attachment_mime']) : null,
      attachmentHash: row['attachment_hash'] != null ? String(row['attachment_hash']) : null,
      quotedWaMessageId: row['quoted_wa_message_id'] != null ? String(row['quoted_wa_message_id']) : null,
      timestampMs: Number(row['timestamp_ms']),
      createdAt: String(row['created_at']),
    };
  }

  // -------------------- Documents --------------------

  public insertDocument(input: {
    messageId: number | null;
    waMessageId: string | null;
    groupJid: string;
    senderName: string;
    attachmentPath: string | null;
    attachmentHash: string | null;
    status: DocumentStatus;
    extracted: ExtractedDocument;
    confidence: number;
    warnings: string[];
  }): DocumentRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO documents (
          message_id, wa_message_id, group_jid, sender_name, attachment_path, attachment_hash,
          status, document_type, vendor_name, invoice_number, invoice_date, due_date,
          currency, subtotal, tax_amount, tax_id, total_amount, payment_status,
          category, summary, line_items_json, confidence, warnings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.messageId,
        input.waMessageId,
        input.groupJid,
        input.senderName,
        input.attachmentPath,
        input.attachmentHash,
        input.status,
        input.extracted.document_type,
        input.extracted.vendor_name,
        input.extracted.invoice_number,
        input.extracted.invoice_date,
        input.extracted.due_date,
        input.extracted.currency,
        input.extracted.subtotal,
        input.extracted.tax_amount,
        input.extracted.tax_id,
        input.extracted.total_amount,
        input.extracted.payment_status,
        input.extracted.category,
        input.extracted.summary,
        JSON.stringify(input.extracted.line_items ?? []),
        input.confidence,
        JSON.stringify(input.warnings ?? [])
      );
    return this.getDocumentById(Number(res.lastInsertRowid))!;
  }

  public getDocumentById(id: number): DocumentRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM documents WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapDocument(row) : null;
  }

  public findDuplicateByHash(hash: string): DocumentRecord | null {
    const row = this.raw
      .prepare(
        `SELECT * FROM documents
         WHERE attachment_hash = ? AND status IN ('auto_approved','approved','pending_approval')
         LIMIT 1`
      )
      .get(hash) as Record<string, unknown> | undefined;
    return row ? this.mapDocument(row) : null;
  }

  public findDuplicateByVendorInvoice(vendorName: string, invoiceNumber: string): DocumentRecord | null {
    const row = this.raw
      .prepare(
        `SELECT * FROM documents
         WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?))
           AND LOWER(TRIM(invoice_number)) = LOWER(TRIM(?))
           AND status IN ('auto_approved','approved','pending_approval')
         LIMIT 1`
      )
      .get(vendorName, invoiceNumber) as Record<string, unknown> | undefined;
    return row ? this.mapDocument(row) : null;
  }

  public updateDocumentStatus(id: number, status: DocumentStatus): void {
    this.raw
      .prepare(`UPDATE documents SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(status, id);
  }

  public listDocuments(status?: DocumentStatus, limit = 200): DocumentRecord[] {
    const rows = status
      ? (this.raw
          .prepare('SELECT * FROM documents WHERE status = ? ORDER BY id DESC LIMIT ?')
          .all(status, limit) as Array<Record<string, unknown>>)
      : (this.raw
          .prepare('SELECT * FROM documents ORDER BY id DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapDocument(r));
  }

  private mapDocument(row: Record<string, unknown>): DocumentRecord {
    return {
      id: Number(row['id']),
      messageId: row['message_id'] != null ? Number(row['message_id']) : null,
      waMessageId: row['wa_message_id'] != null ? String(row['wa_message_id']) : null,
      groupJid: String(row['group_jid']),
      senderName: String(row['sender_name']),
      attachmentPath: row['attachment_path'] != null ? String(row['attachment_path']) : null,
      attachmentHash: row['attachment_hash'] != null ? String(row['attachment_hash']) : null,
      status: row['status'] as DocumentStatus,
      documentType: String(row['document_type']),
      vendorName: row['vendor_name'] != null ? String(row['vendor_name']) : null,
      invoiceNumber: row['invoice_number'] != null ? String(row['invoice_number']) : null,
      invoiceDate: row['invoice_date'] != null ? String(row['invoice_date']) : null,
      dueDate: row['due_date'] != null ? String(row['due_date']) : null,
      currency: String(row['currency']),
      subtotal: row['subtotal'] != null ? Number(row['subtotal']) : null,
      taxAmount: row['tax_amount'] != null ? Number(row['tax_amount']) : null,
      taxId: row['tax_id'] != null ? String(row['tax_id']) : null,
      totalAmount: row['total_amount'] != null ? Number(row['total_amount']) : null,
      paymentStatus: String(row['payment_status']),
      category: String(row['category']),
      summary: String(row['summary'] ?? ''),
      lineItemsJson: String(row['line_items_json'] ?? '[]'),
      confidence: Number(row['confidence'] ?? 0),
      warningsJson: String(row['warnings_json'] ?? '[]'),
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  // -------------------- Tasks --------------------

  public createTask(input: {
    messageId: number;
    waMessageId: string;
    groupJid: string;
    status?: TaskStatus;
  }): TaskRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO tasks (message_id, wa_message_id, group_jid, status) VALUES (?, ?, ?, ?)`
      )
      .run(input.messageId, input.waMessageId, input.groupJid, input.status ?? 'queued');
    return this.getTaskById(Number(res.lastInsertRowid))!;
  }

  public getTaskById(id: number): TaskRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  public updateTask(
    id: number,
    patch: Partial<{
      status: TaskStatus;
      skillUsed: string | null;
      ackSent: boolean;
      finalReplySent: boolean;
      groupReply: string | null;
      internalNotes: string | null;
      errorMessage: string | null;
      startedAt: string | null;
      finishedAt: string | null;
    }>
  ): void {
    const fields: string[] = [];
    const vals: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      fields.push('status = ?');
      vals.push(patch.status);
    }
    if (patch.skillUsed !== undefined) {
      fields.push('skill_used = ?');
      vals.push(patch.skillUsed);
    }
    if (patch.ackSent !== undefined) {
      fields.push('ack_sent = ?');
      vals.push(patch.ackSent ? 1 : 0);
    }
    if (patch.finalReplySent !== undefined) {
      fields.push('final_reply_sent = ?');
      vals.push(patch.finalReplySent ? 1 : 0);
    }
    if (patch.groupReply !== undefined) {
      fields.push('group_reply = ?');
      vals.push(patch.groupReply);
    }
    if (patch.internalNotes !== undefined) {
      fields.push('internal_notes = ?');
      vals.push(patch.internalNotes);
    }
    if (patch.errorMessage !== undefined) {
      fields.push('error_message = ?');
      vals.push(patch.errorMessage);
    }
    if (patch.startedAt !== undefined) {
      fields.push('started_at = ?');
      vals.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      fields.push('finished_at = ?');
      vals.push(patch.finishedAt);
    }
    if (fields.length === 0) return;
    vals.push(id);
    this.raw.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  }

  public listTasks(limit = 100): TaskRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      id: Number(row['id']),
      messageId: Number(row['message_id']),
      waMessageId: String(row['wa_message_id']),
      groupJid: String(row['group_jid']),
      status: row['status'] as TaskStatus,
      skillUsed: row['skill_used'] != null ? String(row['skill_used']) : null,
      ackSent: Number(row['ack_sent']) === 1,
      finalReplySent: Number(row['final_reply_sent']) === 1,
      groupReply: row['group_reply'] != null ? String(row['group_reply']) : null,
      internalNotes: row['internal_notes'] != null ? String(row['internal_notes']) : null,
      errorMessage: row['error_message'] != null ? String(row['error_message']) : null,
      startedAt: row['started_at'] != null ? String(row['started_at']) : null,
      finishedAt: row['finished_at'] != null ? String(row['finished_at']) : null,
      createdAt: String(row['created_at']),
    };
  }

  // -------------------- Approvals --------------------

  public createApproval(input: {
    taskId: number;
    messageId: number;
    documentId: number | null;
    groupJid: string;
    waMessageId: string;
    senderName: string;
    reasons: string[];
    draftReply: string;
    plannedActions: unknown[];
    extractedDoc: ExtractedDocument | null;
  }): ApprovalRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO approvals (
          task_id, message_id, document_id, group_jid, wa_message_id, sender_name,
          reasons_json, draft_reply, planned_actions_json, extracted_doc_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.taskId,
        input.messageId,
        input.documentId,
        input.groupJid,
        input.waMessageId,
        input.senderName,
        JSON.stringify(input.reasons),
        input.draftReply,
        JSON.stringify(input.plannedActions),
        input.extractedDoc ? JSON.stringify(input.extractedDoc) : null
      );
    return this.getApprovalById(Number(res.lastInsertRowid))!;
  }

  public getApprovalById(id: number): ApprovalRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM approvals WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapApproval(row) : null;
  }

  public listApprovals(status?: ApprovalStatus, limit = 100): ApprovalRecord[] {
    const rows = status
      ? (this.raw
          .prepare('SELECT * FROM approvals WHERE status = ? ORDER BY id DESC LIMIT ?')
          .all(status, limit) as Array<Record<string, unknown>>)
      : (this.raw
          .prepare('SELECT * FROM approvals ORDER BY id DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapApproval(r));
  }

  public markPendingApprovalsOwnerReplied(groupJid: string): number {
    const res = this.raw
      .prepare(
        `UPDATE approvals SET owner_replied_in_group = 1
         WHERE group_jid = ? AND status = 'pending' AND owner_replied_in_group = 0`
      )
      .run(groupJid);
    return Number(res.changes);
  }

  public resolveApproval(
    id: number,
    status: Exclude<ApprovalStatus, 'pending'>,
    finalReply: string | null,
    ownerNote?: string | null
  ): ApprovalRecord | null {
    this.raw
      .prepare(
        `UPDATE approvals
         SET status = ?, final_reply = ?, owner_note = ?, resolved_at = datetime('now')
         WHERE id = ?`
      )
      .run(status, finalReply, ownerNote ?? null, id);
    return this.getApprovalById(id);
  }

  private mapApproval(row: Record<string, unknown>): ApprovalRecord {
    return {
      id: Number(row['id']),
      taskId: Number(row['task_id']),
      messageId: Number(row['message_id']),
      documentId: row['document_id'] != null ? Number(row['document_id']) : null,
      groupJid: String(row['group_jid']),
      waMessageId: String(row['wa_message_id']),
      senderName: String(row['sender_name']),
      status: row['status'] as ApprovalStatus,
      reasonsJson: String(row['reasons_json'] ?? '[]'),
      draftReply: String(row['draft_reply'] ?? ''),
      finalReply: row['final_reply'] != null ? String(row['final_reply']) : null,
      plannedActionsJson: String(row['planned_actions_json'] ?? '[]'),
      extractedDocJson: row['extracted_doc_json'] != null ? String(row['extracted_doc_json']) : null,
      ownerRepliedInGroup: Number(row['owner_replied_in_group']) === 1,
      ownerNote: row['owner_note'] != null ? String(row['owner_note']) : null,
      createdAt: String(row['created_at']),
      resolvedAt: row['resolved_at'] != null ? String(row['resolved_at']) : null,
    };
  }

  // -------------------- Feedback & Learning --------------------

  public addFeedback(input: {
    source: FeedbackRecord['source'];
    approvalId?: number | null;
    messageId?: number | null;
    beforeText?: string | null;
    afterText?: string | null;
    note: string;
  }): FeedbackRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO feedback_log (source, approval_id, message_id, before_text, after_text, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.source,
        input.approvalId ?? null,
        input.messageId ?? null,
        input.beforeText ?? null,
        input.afterText ?? null,
        input.note
      );
    const row = this.raw
      .prepare('SELECT * FROM feedback_log WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return this.mapFeedback(row);
  }

  public listFeedback(onlyUnprocessed = false, limit = 100): FeedbackRecord[] {
    const sql = onlyUnprocessed
      ? 'SELECT * FROM feedback_log WHERE processed = 0 ORDER BY id ASC LIMIT ?'
      : 'SELECT * FROM feedback_log ORDER BY id DESC LIMIT ?';
    const rows = this.raw.prepare(sql).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFeedback(r));
  }

  public markFeedbackProcessed(ids: number[]): void {
    const stmt = this.raw.prepare('UPDATE feedback_log SET processed = 1 WHERE id = ?');
    for (const id of ids) stmt.run(id);
  }

  private mapFeedback(row: Record<string, unknown>): FeedbackRecord {
    return {
      id: Number(row['id']),
      source: row['source'] as FeedbackRecord['source'],
      approvalId: row['approval_id'] != null ? Number(row['approval_id']) : null,
      messageId: row['message_id'] != null ? Number(row['message_id']) : null,
      beforeText: row['before_text'] != null ? String(row['before_text']) : null,
      afterText: row['after_text'] != null ? String(row['after_text']) : null,
      note: String(row['note'] ?? ''),
      processed: Number(row['processed']) === 1,
      createdAt: String(row['created_at']),
    };
  }

  public createLearningProposal(input: {
    targetType: ProposalTargetType;
    targetPath: string;
    title: string;
    rationale: string;
    beforeContent: string;
    proposedContent: string;
  }): LearningProposalRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO learning_proposals (
          target_type, target_path, title, rationale, before_content, proposed_content
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.targetType,
        input.targetPath,
        input.title,
        input.rationale,
        input.beforeContent,
        input.proposedContent
      );
    return this.getLearningProposalById(Number(res.lastInsertRowid))!;
  }

  public getLearningProposalById(id: number): LearningProposalRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM learning_proposals WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProposal(row) : null;
  }

  public listLearningProposals(status?: ProposalStatus, limit = 100): LearningProposalRecord[] {
    const rows = status
      ? (this.raw
          .prepare('SELECT * FROM learning_proposals WHERE status = ? ORDER BY id DESC LIMIT ?')
          .all(status, limit) as Array<Record<string, unknown>>)
      : (this.raw
          .prepare('SELECT * FROM learning_proposals ORDER BY id DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapProposal(r));
  }

  public updateLearningProposalStatus(
    id: number,
    status: ProposalStatus,
    backupPath?: string | null
  ): LearningProposalRecord | null {
    this.raw
      .prepare(
        `UPDATE learning_proposals
         SET status = ?, backup_path = COALESCE(?, backup_path), resolved_at = datetime('now')
         WHERE id = ?`
      )
      .run(status, backupPath ?? null, id);
    return this.getLearningProposalById(id);
  }

  private mapProposal(row: Record<string, unknown>): LearningProposalRecord {
    return {
      id: Number(row['id']),
      targetType: row['target_type'] as ProposalTargetType,
      targetPath: String(row['target_path']),
      title: String(row['title']),
      rationale: String(row['rationale']),
      beforeContent: String(row['before_content']),
      proposedContent: String(row['proposed_content']),
      status: row['status'] as ProposalStatus,
      backupPath: row['backup_path'] != null ? String(row['backup_path']) : null,
      createdAt: String(row['created_at']),
      resolvedAt: row['resolved_at'] != null ? String(row['resolved_at']) : null,
    };
  }

  // -------------------- Activity Logs --------------------

  public addLog(level: LogLevel, category: string, message: string, meta?: unknown): ActivityLogRecord {
    const metaJson = meta !== undefined ? JSON.stringify(meta) : null;
    const res = this.raw
      .prepare(
        'INSERT INTO activity_logs (level, category, message, meta_json) VALUES (?, ?, ?, ?)'
      )
      .run(level, category, message, metaJson);
    const row = this.raw
      .prepare('SELECT * FROM activity_logs WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return {
      id: Number(row['id']),
      level: row['level'] as LogLevel,
      category: String(row['category']),
      message: String(row['message']),
      metaJson: row['meta_json'] != null ? String(row['meta_json']) : null,
      createdAt: String(row['created_at']),
    };
  }

  public listLogs(limit = 150): ActivityLogRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row['id']),
      level: row['level'] as LogLevel,
      category: String(row['category']),
      message: String(row['message']),
      metaJson: row['meta_json'] != null ? String(row['meta_json']) : null,
      createdAt: String(row['created_at']),
    }));
  }

  // -------------------- v2: Synced Groups --------------------

  public upsertSyncedGroup(input: {
    jid: string;
    subject: string;
    participantCount: number;
    defaultActive?: boolean;
  }): SyncedGroupRecord {
    const existing = this.getSyncedGroup(input.jid);
    if (existing) {
      this.raw
        .prepare(
          `UPDATE synced_groups
           SET subject = ?, participant_count = ?, synced_at = datetime('now'), updated_at = datetime('now')
           WHERE jid = ?`
        )
        .run(input.subject || existing.subject, input.participantCount, input.jid);
      return this.getSyncedGroup(input.jid)!;
    }

    const handle = this.allocateUniqueGroupHandle(input.subject || input.jid);
    this.raw
      .prepare(
        `INSERT INTO synced_groups (jid, subject, handle, is_active, participant_count)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        input.jid,
        input.subject || input.jid,
        handle,
        input.defaultActive ? 1 : 0,
        input.participantCount
      );
    return this.getSyncedGroup(input.jid)!;
  }

  private allocateUniqueGroupHandle(subject: string): string {
    const base = slugifyHandle(subject, 'group');
    let candidate = base;
    let i = 2;
    while (
      this.raw.prepare('SELECT 1 FROM synced_groups WHERE LOWER(handle) = LOWER(?)').get(candidate)
    ) {
      candidate = `${base}-${i++}`;
    }
    return candidate;
  }

  public getSyncedGroup(jid: string): SyncedGroupRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM synced_groups WHERE jid = ?')
      .get(jid) as Record<string, unknown> | undefined;
    return row ? this.mapSyncedGroup(row) : null;
  }

  public listSyncedGroups(onlyActive = false): SyncedGroupRecord[] {
    const sql = onlyActive
      ? 'SELECT * FROM synced_groups WHERE is_active = 1 ORDER BY LOWER(subject) ASC'
      : 'SELECT * FROM synced_groups ORDER BY is_active DESC, LOWER(subject) ASC';
    const rows = this.raw.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncedGroup(r));
  }

  public updateGroupConfig(
    jid: string,
    patch: Partial<{
      handle: string;
      isActive: boolean;
      isPaused: boolean;
      triggerMode: GroupTriggerMode;
      replyToOwnerTriggers: boolean;
      toneInstructions: string;
      replySignature: string;
      enabledSkills: string[];
      workingHoursJson: string | null;
      retentionDays: number;
    }>
  ): SyncedGroupRecord | null {
    const fields: string[] = [];
    const vals: Array<string | number | null> = [];

    if (patch.handle !== undefined) {
      fields.push('handle = ?');
      vals.push(slugifyHandle(patch.handle, 'group'));
    }
    if (patch.isActive !== undefined) {
      fields.push('is_active = ?');
      vals.push(patch.isActive ? 1 : 0);
    }
    if (patch.isPaused !== undefined) {
      fields.push('is_paused = ?');
      vals.push(patch.isPaused ? 1 : 0);
    }
    if (patch.triggerMode !== undefined) {
      fields.push('trigger_mode = ?');
      vals.push(patch.triggerMode);
    }
    if (patch.replyToOwnerTriggers !== undefined) {
      fields.push('reply_to_owner_triggers = ?');
      vals.push(patch.replyToOwnerTriggers ? 1 : 0);
    }
    if (patch.toneInstructions !== undefined) {
      fields.push('tone_instructions = ?');
      vals.push(patch.toneInstructions);
    }
    if (patch.replySignature !== undefined) {
      fields.push('reply_signature = ?');
      vals.push(patch.replySignature);
    }
    if (patch.enabledSkills !== undefined) {
      fields.push('enabled_skills_json = ?');
      vals.push(JSON.stringify(patch.enabledSkills));
    }
    if (patch.workingHoursJson !== undefined) {
      fields.push('working_hours_json = ?');
      vals.push(patch.workingHoursJson);
    }
    if (patch.retentionDays !== undefined) {
      fields.push('retention_days = ?');
      vals.push(Math.max(0, Math.floor(patch.retentionDays)));
    }
    if (fields.length === 0) return this.getSyncedGroup(jid);

    fields.push(`updated_at = datetime('now')`);
    vals.push(jid);
    this.raw.prepare(`UPDATE synced_groups SET ${fields.join(', ')} WHERE jid = ?`).run(...vals);
    return this.getSyncedGroup(jid);
  }

  private mapSyncedGroup(row: Record<string, unknown>): SyncedGroupRecord {
    return {
      jid: String(row['jid']),
      subject: String(row['subject']),
      handle: String(row['handle']),
      isActive: Number(row['is_active']) === 1,
      isPaused: Number(row['is_paused']) === 1,
      triggerMode: row['trigger_mode'] as GroupTriggerMode,
      replyToOwnerTriggers: Number(row['reply_to_owner_triggers']) === 1,
      toneInstructions: String(row['tone_instructions'] ?? ''),
      replySignature: String(row['reply_signature'] ?? ''),
      enabledSkillsJson: String(row['enabled_skills_json'] ?? '[]'),
      workingHoursJson: row['working_hours_json'] != null ? String(row['working_hours_json']) : null,
      retentionDays: Number(row['retention_days'] ?? 0),
      participantCount: Number(row['participant_count'] ?? 0),
      syncedAt: String(row['synced_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  // -------------------- v2: Synced Contacts / Members --------------------

  public upsertSyncedContact(input: {
    jid: string;
    phone?: string;
    displayName?: string;
    pushName?: string;
    groupJid?: string;
  }): SyncedContactRecord {
    const phone = input.phone ?? input.jid.split('@')[0]?.split(':')[0] ?? '';
    const existing = this.getSyncedContact(input.jid);

    if (existing) {
      const groups = new Set<string>(JSON.parse(existing.groupJidsJson || '[]') as string[]);
      if (input.groupJid) groups.add(input.groupJid);
      const displayName = input.displayName?.trim() || existing.displayName;
      const pushName = input.pushName?.trim() || existing.pushName;
      this.raw
        .prepare(
          `UPDATE synced_contacts
           SET phone = ?, display_name = ?, push_name = ?, group_jids_json = ?,
               synced_at = datetime('now'), updated_at = datetime('now')
           WHERE jid = ?`
        )
        .run(
          phone || existing.phone,
          displayName,
          pushName,
          JSON.stringify([...groups]),
          input.jid
        );
      return this.getSyncedContact(input.jid)!;
    }

    const bestName = input.displayName?.trim() || input.pushName?.trim() || phone || 'contact';
    const handle = this.allocateUniqueContactHandle(bestName);
    const groups = input.groupJid ? [input.groupJid] : [];
    this.raw
      .prepare(
        `INSERT INTO synced_contacts (jid, phone, display_name, push_name, handle, group_jids_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.jid,
        phone,
        input.displayName?.trim() ?? '',
        input.pushName?.trim() ?? '',
        handle,
        JSON.stringify(groups)
      );
    return this.getSyncedContact(input.jid)!;
  }

  private allocateUniqueContactHandle(name: string): string {
    const base = slugifyHandle(name, 'user');
    let candidate = base;
    let i = 2;
    while (
      this.raw.prepare('SELECT 1 FROM synced_contacts WHERE LOWER(handle) = LOWER(?)').get(candidate)
    ) {
      candidate = `${base}-${i++}`;
    }
    return candidate;
  }

  public getSyncedContact(jid: string): SyncedContactRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM synced_contacts WHERE jid = ?')
      .get(jid) as Record<string, unknown> | undefined;
    return row ? this.mapSyncedContact(row) : null;
  }

  public listSyncedContacts(limit = 500): SyncedContactRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM synced_contacts ORDER BY LOWER(COALESCE(NULLIF(display_name,\'\'), NULLIF(push_name,\'\'), phone)) ASC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncedContact(r));
  }

  public updateContactMeta(
    jid: string,
    patch: Partial<{ handle: string; displayName: string }>
  ): SyncedContactRecord | null {
    const fields: string[] = [];
    const vals: Array<string> = [];
    if (patch.handle !== undefined) {
      fields.push('handle = ?');
      vals.push(slugifyHandle(patch.handle, 'user'));
    }
    if (patch.displayName !== undefined) {
      fields.push('display_name = ?');
      vals.push(patch.displayName.trim());
    }
    if (fields.length === 0) return this.getSyncedContact(jid);
    fields.push(`updated_at = datetime('now')`);
    vals.push(jid);
    this.raw.prepare(`UPDATE synced_contacts SET ${fields.join(', ')} WHERE jid = ?`).run(...vals);
    return this.getSyncedContact(jid);
  }

  private mapSyncedContact(row: Record<string, unknown>): SyncedContactRecord {
    return {
      jid: String(row['jid']),
      phone: String(row['phone'] ?? ''),
      displayName: String(row['display_name'] ?? ''),
      pushName: String(row['push_name'] ?? ''),
      handle: String(row['handle']),
      groupJidsJson: String(row['group_jids_json'] ?? '[]'),
      syncedAt: String(row['synced_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  // -------------------- v2: 3-Tier Permission Rules --------------------

  public addPermissionRule(input: {
    tier: PermissionTier;
    scopeGroupJid?: string | null;
    ruleType: PermissionRuleType;
    pattern: string;
    description?: string;
    enabled?: boolean;
  }): PermissionRuleRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO permission_rules (tier, scope_group_jid, rule_type, pattern, description, enabled)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.tier,
        input.scopeGroupJid ?? null,
        input.ruleType,
        input.pattern.trim().toLowerCase(),
        input.description?.trim() ?? '',
        input.enabled === false ? 0 : 1
      );
    const row = this.raw
      .prepare('SELECT * FROM permission_rules WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return this.mapPermissionRule(row);
  }

  public listPermissionRules(scopeGroupJid?: string | null): PermissionRuleRecord[] {
    const rows =
      scopeGroupJid !== undefined
        ? (this.raw
            .prepare(
              `SELECT * FROM permission_rules
               WHERE scope_group_jid IS NULL OR scope_group_jid = ?
               ORDER BY CASE WHEN scope_group_jid IS NULL THEN 1 ELSE 0 END, id ASC`
            )
            .all(scopeGroupJid) as Array<Record<string, unknown>>)
        : (this.raw
            .prepare('SELECT * FROM permission_rules ORDER BY id DESC')
            .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapPermissionRule(r));
  }

  public updatePermissionRule(
    id: number,
    patch: Partial<{ tier: PermissionTier; pattern: string; description: string; enabled: boolean }>
  ): void {
    const fields: string[] = [];
    const vals: Array<string | number> = [];
    if (patch.tier !== undefined) {
      fields.push('tier = ?');
      vals.push(patch.tier);
    }
    if (patch.pattern !== undefined) {
      fields.push('pattern = ?');
      vals.push(patch.pattern.trim().toLowerCase());
    }
    if (patch.description !== undefined) {
      fields.push('description = ?');
      vals.push(patch.description.trim());
    }
    if (patch.enabled !== undefined) {
      fields.push('enabled = ?');
      vals.push(patch.enabled ? 1 : 0);
    }
    if (fields.length === 0) return;
    vals.push(id);
    this.raw.prepare(`UPDATE permission_rules SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  }

  public deletePermissionRule(id: number): void {
    this.raw.prepare('DELETE FROM permission_rules WHERE id = ?').run(id);
  }

  private mapPermissionRule(row: Record<string, unknown>): PermissionRuleRecord {
    return {
      id: Number(row['id']),
      tier: row['tier'] as PermissionTier,
      scopeGroupJid: row['scope_group_jid'] != null ? String(row['scope_group_jid']) : null,
      ruleType: row['rule_type'] as PermissionRuleType,
      pattern: String(row['pattern']),
      description: String(row['description'] ?? ''),
      enabled: Number(row['enabled']) === 1,
      createdAt: String(row['created_at']),
    };
  }

  // -------------------- v2: Scheduled Jobs --------------------

  public createScheduledJob(input: {
    name: string;
    groupJid: string;
    cadence: ScheduleCadence;
    scheduleExpr: string;
    runAtIso?: string | null;
    timezone?: string;
    prompt: string;
    skillName?: string | null;
    deliveryMode?: ScheduleDeliveryMode;
    runDuringSleep?: boolean;
    enabled?: boolean;
    nextRunAt?: string | null;
  }): ScheduledJobRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO scheduled_jobs (
          name, group_jid, cadence, schedule_expr, run_at_iso, timezone, prompt,
          skill_name, delivery_mode, run_during_sleep, enabled, next_run_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.name.trim(),
        input.groupJid,
        input.cadence,
        input.scheduleExpr.trim(),
        input.runAtIso ?? null,
        input.timezone ?? 'Asia/Kolkata',
        input.prompt.trim(),
        input.skillName ?? null,
        input.deliveryMode ?? 'direct_send',
        input.runDuringSleep ? 1 : 0,
        input.enabled === false ? 0 : 1,
        input.nextRunAt ?? null
      );
    return this.getScheduledJobById(Number(res.lastInsertRowid))!;
  }

  public getScheduledJobById(id: number): ScheduledJobRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM scheduled_jobs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapScheduledJob(row) : null;
  }

  public listScheduledJobs(): ScheduledJobRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM scheduled_jobs ORDER BY id DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapScheduledJob(r));
  }

  public updateScheduledJob(
    id: number,
    patch: Partial<{
      name: string;
      groupJid: string;
      cadence: ScheduleCadence;
      scheduleExpr: string;
      runAtIso: string | null;
      timezone: string;
      prompt: string;
      skillName: string | null;
      deliveryMode: ScheduleDeliveryMode;
      runDuringSleep: boolean;
      enabled: boolean;
      nextRunAt: string | null;
      lastRunAt: string | null;
      lastStatus: string | null;
    }>
  ): ScheduledJobRecord | null {
    const fields: string[] = [];
    const vals: Array<string | number | null> = [];
    if (patch.name !== undefined) { fields.push('name = ?'); vals.push(patch.name.trim()); }
    if (patch.groupJid !== undefined) { fields.push('group_jid = ?'); vals.push(patch.groupJid); }
    if (patch.cadence !== undefined) { fields.push('cadence = ?'); vals.push(patch.cadence); }
    if (patch.scheduleExpr !== undefined) { fields.push('schedule_expr = ?'); vals.push(patch.scheduleExpr); }
    if (patch.runAtIso !== undefined) { fields.push('run_at_iso = ?'); vals.push(patch.runAtIso); }
    if (patch.timezone !== undefined) { fields.push('timezone = ?'); vals.push(patch.timezone); }
    if (patch.prompt !== undefined) { fields.push('prompt = ?'); vals.push(patch.prompt); }
    if (patch.skillName !== undefined) { fields.push('skill_name = ?'); vals.push(patch.skillName); }
    if (patch.deliveryMode !== undefined) { fields.push('delivery_mode = ?'); vals.push(patch.deliveryMode); }
    if (patch.runDuringSleep !== undefined) { fields.push('run_during_sleep = ?'); vals.push(patch.runDuringSleep ? 1 : 0); }
    if (patch.enabled !== undefined) { fields.push('enabled = ?'); vals.push(patch.enabled ? 1 : 0); }
    if (patch.nextRunAt !== undefined) { fields.push('next_run_at = ?'); vals.push(patch.nextRunAt); }
    if (patch.lastRunAt !== undefined) { fields.push('last_run_at = ?'); vals.push(patch.lastRunAt); }
    if (patch.lastStatus !== undefined) { fields.push('last_status = ?'); vals.push(patch.lastStatus); }
    if (fields.length === 0) return this.getScheduledJobById(id);
    vals.push(id);
    this.raw.prepare(`UPDATE scheduled_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
    return this.getScheduledJobById(id);
  }

  public deleteScheduledJob(id: number): void {
    this.raw.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(id);
  }

  private mapScheduledJob(row: Record<string, unknown>): ScheduledJobRecord {
    return {
      id: Number(row['id']),
      name: String(row['name']),
      groupJid: String(row['group_jid']),
      cadence: row['cadence'] as ScheduleCadence,
      scheduleExpr: String(row['schedule_expr'] ?? ''),
      runAtIso: row['run_at_iso'] != null ? String(row['run_at_iso']) : null,
      timezone: String(row['timezone'] ?? 'Asia/Kolkata'),
      prompt: String(row['prompt']),
      skillName: row['skill_name'] != null ? String(row['skill_name']) : null,
      deliveryMode: row['delivery_mode'] as ScheduleDeliveryMode,
      runDuringSleep: Number(row['run_during_sleep']) === 1,
      enabled: Number(row['enabled']) === 1,
      nextRunAt: row['next_run_at'] != null ? String(row['next_run_at']) : null,
      lastRunAt: row['last_run_at'] != null ? String(row['last_run_at']) : null,
      lastStatus: row['last_status'] != null ? String(row['last_status']) : null,
      createdAt: String(row['created_at']),
    };
  }

  // -------------------- v2: Overnight ("While You Slept") Inbox --------------------

  public addOvernightItem(input: {
    messageId: number;
    groupJid: string;
    waMessageId: string;
    senderName: string;
    preview: string;
  }): OvernightItemRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO overnight_inbox (message_id, group_jid, wa_message_id, sender_name, preview)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(input.messageId, input.groupJid, input.waMessageId, input.senderName, input.preview);
    return this.getOvernightItemById(Number(res.lastInsertRowid))!;
  }

  public getOvernightItemById(id: number): OvernightItemRecord | null {
    const row = this.raw
      .prepare('SELECT * FROM overnight_inbox WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapOvernightItem(row) : null;
  }

  public listOvernightItems(status?: OvernightStatus, limit = 100): OvernightItemRecord[] {
    const rows = status
      ? (this.raw
          .prepare('SELECT * FROM overnight_inbox WHERE status = ? ORDER BY id DESC LIMIT ?')
          .all(status, limit) as Array<Record<string, unknown>>)
      : (this.raw
          .prepare('SELECT * FROM overnight_inbox ORDER BY id DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapOvernightItem(r));
  }

  public resolveOvernightItem(id: number, status: Exclude<OvernightStatus, 'pending'>): OvernightItemRecord | null {
    this.raw
      .prepare(`UPDATE overnight_inbox SET status = ?, resolved_at = datetime('now') WHERE id = ?`)
      .run(status, id);
    return this.getOvernightItemById(id);
  }

  private mapOvernightItem(row: Record<string, unknown>): OvernightItemRecord {
    return {
      id: Number(row['id']),
      messageId: Number(row['message_id']),
      groupJid: String(row['group_jid']),
      waMessageId: String(row['wa_message_id']),
      senderName: String(row['sender_name']),
      preview: String(row['preview'] ?? ''),
      status: row['status'] as OvernightStatus,
      createdAt: String(row['created_at']),
      resolvedAt: row['resolved_at'] != null ? String(row['resolved_at']) : null,
    };
  }

  // -------------------- v2: Restricted Alerts & One-Time DM Audit --------------------

  public addRestrictedAlert(input: {
    messageId: number | null;
    groupJid: string;
    senderName: string;
    matchedRule: string;
    excerpt: string;
  }): RestrictedAlertRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO restricted_alerts (message_id, group_jid, sender_name, matched_rule, excerpt)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(input.messageId, input.groupJid, input.senderName, input.matchedRule, input.excerpt.slice(0, 300));
    const row = this.raw
      .prepare('SELECT * FROM restricted_alerts WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return this.mapRestrictedAlert(row);
  }

  public listRestrictedAlerts(onlyUnacked = false, limit = 100): RestrictedAlertRecord[] {
    const sql = onlyUnacked
      ? 'SELECT * FROM restricted_alerts WHERE acknowledged = 0 ORDER BY id DESC LIMIT ?'
      : 'SELECT * FROM restricted_alerts ORDER BY id DESC LIMIT ?';
    const rows = this.raw.prepare(sql).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRestrictedAlert(r));
  }

  public acknowledgeRestrictedAlert(id: number): void {
    this.raw.prepare('UPDATE restricted_alerts SET acknowledged = 1 WHERE id = ?').run(id);
  }

  private mapRestrictedAlert(row: Record<string, unknown>): RestrictedAlertRecord {
    return {
      id: Number(row['id']),
      messageId: row['message_id'] != null ? Number(row['message_id']) : null,
      groupJid: String(row['group_jid']),
      senderName: String(row['sender_name']),
      matchedRule: String(row['matched_rule']),
      excerpt: String(row['excerpt'] ?? ''),
      acknowledged: Number(row['acknowledged']) === 1,
      createdAt: String(row['created_at']),
    };
  }

  public addOneTimeDmLog(input: {
    recipientJid: string;
    recipientName: string;
    handleUsed: string;
    prompt: string;
    messageSent: string;
    status: OneTimeDmRecord['status'];
  }): OneTimeDmRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO one_time_dm_log (recipient_jid, recipient_name, handle_used, prompt, message_sent, status)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.recipientJid,
        input.recipientName,
        input.handleUsed,
        input.prompt,
        input.messageSent,
        input.status
      );
    const row = this.raw
      .prepare('SELECT * FROM one_time_dm_log WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return {
      id: Number(row['id']),
      recipientJid: String(row['recipient_jid']),
      recipientName: String(row['recipient_name']),
      handleUsed: String(row['handle_used']),
      prompt: String(row['prompt']),
      messageSent: String(row['message_sent']),
      status: row['status'] as OneTimeDmRecord['status'],
      createdAt: String(row['created_at']),
    };
  }

  public listOneTimeDmLogs(limit = 100): OneTimeDmRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM one_time_dm_log ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row['id']),
      recipientJid: String(row['recipient_jid']),
      recipientName: String(row['recipient_name']),
      handleUsed: String(row['handle_used']),
      prompt: String(row['prompt']),
      messageSent: String(row['message_sent']),
      status: row['status'] as OneTimeDmRecord['status'],
      createdAt: String(row['created_at']),
    }));
  }

  // -------------------- v2: Retention & Daily Digest --------------------

  public pruneOldGroupMessages(groupJid: string, retentionDays: number): number {
    if (retentionDays <= 0) return 0;
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const res = this.raw
      .prepare('DELETE FROM group_messages WHERE group_jid = ? AND timestamp_ms < ?')
      .run(groupJid, cutoffMs);
    return Number(res.changes);
  }

  public listDocumentsByGroup(groupJid: string, limit = 200): DocumentRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM documents WHERE group_jid = ? ORDER BY id DESC LIMIT ?')
      .all(groupJid, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDocument(r));
  }

  public getDailyDigestStats(sinceSqliteDateTime?: string): {
    activeGroups: number;
    tasksCompleted: number;
    approvalsPending: number;
    approvalsResolved: number;
    overnightPending: number;
    restrictedBlocked: number;
    oneTimeDmsSent: number;
    documentsLogged: number;
    totalLoggedAmount: number;
  } {
    const since = sinceSqliteDateTime ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

    const activeGroups = Number((this.raw.prepare('SELECT COUNT(*) AS c FROM synced_groups WHERE is_active = 1').get() as { c: number }).c);
    const tasksCompleted = Number((this.raw.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE status = 'completed' AND created_at >= ?`).get(since) as { c: number }).c);
    const approvalsPending = Number((this.raw.prepare(`SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'`).get() as { c: number }).c);
    const approvalsResolved = Number((this.raw.prepare(`SELECT COUNT(*) AS c FROM approvals WHERE status != 'pending' AND resolved_at >= ?`).get(since) as { c: number }).c);
    const overnightPending = Number((this.raw.prepare(`SELECT COUNT(*) AS c FROM overnight_inbox WHERE status = 'pending'`).get() as { c: number }).c);
    const restrictedBlocked = Number((this.raw.prepare(`SELECT COUNT(*) AS c FROM restricted_alerts WHERE created_at >= ?`).get(since) as { c: number }).c);
    const oneTimeDmsSent = Number((this.raw.prepare(`SELECT COUNT(*) AS c FROM one_time_dm_log WHERE status = 'sent' AND created_at >= ?`).get(since) as { c: number }).c);
    const docAgg = this.raw
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(total_amount), 0) AS sum_amt
         FROM documents
         WHERE status IN ('auto_approved','approved') AND created_at >= ?`
      )
      .get(since) as { c: number; sum_amt: number };

    return {
      activeGroups,
      tasksCompleted,
      approvalsPending,
      approvalsResolved,
      overnightPending,
      restrictedBlocked,
      oneTimeDmsSent,
      documentsLogged: Number(docAgg.c),
      totalLoggedAmount: Number(docAgg.sum_amt ?? 0),
    };
  }
}
