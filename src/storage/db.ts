import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  ActivityLogRecord,
  ApprovalRecord,
  ApprovalStatus,
  DocumentRecord,
  DocumentStatus,
  ExtractedDocument,
  GroupMessageRecord,
  GroupTriggerMode,
  LogLevel,
  MediaType,
  MessageRole,
  ScheduleCadence,
  ScheduleDeliveryMode,
  ScheduledJobRecord,
  SyncedContactRecord,
  SyncedGroupRecord,
  TaskJob,
  TaskRecord,
  TaskStatus,
} from '../types.js';

function parseTaskJob(raw: unknown): TaskJob | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const job = JSON.parse(raw) as TaskJob;
    return job && Array.isArray(job.messageIds) ? job : null;
  } catch {
    return null;
  }
}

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
    // WAL + NORMAL is crash-safe (only the last few commits can roll back on power loss)
    // and avoids an fsync on every single commit, which used to freeze the event loop
    // for minutes during big directory syncs.
    this.raw.exec('PRAGMA synchronous = NORMAL;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private readonly stmtCache = new Map<string, StatementSync>();
  private txDepth = 0;

  /** Prepared-statement cache: re-preparing SQL on every call is wasteful in hot loops. */
  private stmt(sql: string): StatementSync {
    let s = this.stmtCache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.stmtCache.set(sql, s);
    }
    return s;
  }

  /**
   * Runs `fn` inside a single transaction (one commit instead of one per row).
   * Nested calls join the outer transaction.
   */
  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.raw.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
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

      CREATE INDEX IF NOT EXISTS idx_synced_contacts_handle_lower ON synced_contacts(LOWER(handle));

      -- A tool call the agent's CLI refused (not in its allow list), waiting for the Owner.
      CREATE TABLE IF NOT EXISTS permission_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('group','owner_chat')),
        group_jid TEXT,
        task_id INTEGER,
        message_id INTEGER,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','allowed','denied')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT
      );

      -- Items sent to the Owner's WhatsApp "Message yourself" chat. id is the #number the Owner replies with.
      CREATE TABLE IF NOT EXISTS self_chat_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK(kind IN ('approval','permission')),
        ref_id INTEGER NOT NULL,
        wa_message_id TEXT,
        text TEXT NOT NULL DEFAULT '',
        from_whatsapp INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        sent_at TEXT,
        UNIQUE(kind, ref_id)
      );
      CREATE INDEX IF NOT EXISTS idx_self_chat_notices_wa ON self_chat_notices(wa_message_id);

      -- Owner <-> agent conversation in the web Chat page (single persistent thread)
      CREATE TABLE IF NOT EXISTS owner_chat (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL CHECK(role IN ('owner','agent')),
        text TEXT NOT NULL,
        meta_json TEXT,
        created_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_chat_created ON owner_chat(created_ms);
      CREATE INDEX IF NOT EXISTS idx_synced_groups_handle_lower ON synced_groups(LOWER(handle));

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

    `);
    this.upgrade();
  }

  /**
   * Changes to tables that already exist. Each step runs once, in order, and the database remembers
   * how far it got (PRAGMA user_version). Only ever append new steps — never edit or reorder old ones.
   */
  private upgrade(): void {
    const steps: Array<() => void> = [
      // 1. Tasks remember how to run again after a restart.
      () => {
        this.addColumnIfMissing('tasks', 'lane', 'TEXT');
        this.addColumnIfMissing('tasks', 'job_json', 'TEXT');
        this.addColumnIfMissing('tasks', 'not_before_ms', 'INTEGER');
        this.addColumnIfMissing('tasks', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
        this.addColumnIfMissing('tasks', 'needs_owner', 'INTEGER NOT NULL DEFAULT 0');
        this.raw.exec('CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)');
      },
    ];
    const at = Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    for (let v = at; v < steps.length; v++) {
      this.transaction(() => {
        steps[v]();
        this.raw.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  private addColumnIfMissing(table: string, column: string, type: string): void {
    const cols = this.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  public schemaVersion(): number {
    return Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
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

  /** The Owner's own recent text messages across groups (newest last) — examples of how they write. */
  public getRecentOwnerMessages(limit = 12, preferGroupJid?: string): GroupMessageRecord[] {
    const rows = this.raw
      .prepare(
        `SELECT * FROM group_messages
         WHERE role = 'owner' AND length(trim(body)) >= 3 AND body NOT LIKE '!%'
         ORDER BY (group_jid = ?) DESC, timestamp_ms DESC, id DESC
         LIMIT ?`
      )
      .all(preferGroupJid ?? '', limit) as Array<Record<string, unknown>>;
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
    lane?: string;
    job?: TaskJob;
    notBeforeMs?: number | null;
  }): TaskRecord {
    const res = this.raw
      .prepare(
        `INSERT INTO tasks (message_id, wa_message_id, group_jid, status, lane, job_json, not_before_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.messageId,
        input.waMessageId,
        input.groupJid,
        input.status ?? 'queued',
        input.lane ?? input.groupJid,
        input.job ? JSON.stringify(input.job) : null,
        input.notBeforeMs ?? null
      );
    return this.getTaskById(Number(res.lastInsertRowid))!;
  }

  /** Tasks that were waiting or running — after a restart these must be picked up again. */
  public listUnfinishedTasks(): TaskRecord[] {
    const rows = this.raw
      .prepare("SELECT * FROM tasks WHERE status IN ('queued','processing') ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  /** Messages Bond couldn't answer, for the Owner to decide (newest first). */
  public listTasksNeedingOwner(limit = 50): TaskRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM tasks WHERE needs_owner = 1 ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  public countTasksNeedingOwner(): number {
    return Number((this.raw.prepare('SELECT COUNT(*) AS n FROM tasks WHERE needs_owner = 1').get() as { n: number }).n);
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
      job: TaskJob;
      notBeforeMs: number | null;
      attempts: number;
      needsOwner: boolean;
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
    if (patch.job !== undefined) {
      fields.push('job_json = ?');
      vals.push(JSON.stringify(patch.job));
    }
    if (patch.notBeforeMs !== undefined) {
      fields.push('not_before_ms = ?');
      vals.push(patch.notBeforeMs);
    }
    if (patch.attempts !== undefined) {
      fields.push('attempts = ?');
      vals.push(patch.attempts);
    }
    if (patch.needsOwner !== undefined) {
      fields.push('needs_owner = ?');
      vals.push(patch.needsOwner ? 1 : 0);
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
      lane: row['lane'] != null ? String(row['lane']) : null,
      job: parseTaskJob(row['job_json']),
      notBeforeMs: row['not_before_ms'] != null ? Number(row['not_before_ms']) : null,
      attempts: Number(row['attempts'] ?? 0),
      needsOwner: Number(row['needs_owner'] ?? 0) === 1,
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
      this.stmt(
          `UPDATE synced_groups
           SET subject = ?, participant_count = ?, synced_at = datetime('now'), updated_at = datetime('now')
           WHERE jid = ?`
        )
        .run(input.subject || existing.subject, input.participantCount, input.jid);
      return this.getSyncedGroup(input.jid)!;
    }

    const handle = this.allocateUniqueGroupHandle(input.subject || input.jid);
    this.stmt(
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
      this.stmt('SELECT 1 FROM synced_groups WHERE LOWER(handle) = LOWER(?)').get(candidate)
    ) {
      candidate = `${base}-${i++}`;
    }
    return candidate;
  }

  public getSyncedGroup(jid: string): SyncedGroupRecord | null {
    const row = this.stmt('SELECT * FROM synced_groups WHERE jid = ?')
      .get(jid) as Record<string, unknown> | undefined;
    return row ? this.mapSyncedGroup(row) : null;
  }

  public listSyncedGroups(onlyActive = false): SyncedGroupRecord[] {
    const sql = onlyActive
      ? 'SELECT * FROM synced_groups WHERE is_active = 1 ORDER BY LOWER(subject) ASC'
      : 'SELECT * FROM synced_groups ORDER BY is_active DESC, LOWER(subject) ASC';
    const rows = this.stmt(sql).all() as Array<Record<string, unknown>>;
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
      this.stmt(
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
    this.stmt(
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
      this.stmt('SELECT 1 FROM synced_contacts WHERE LOWER(handle) = LOWER(?)').get(candidate)
    ) {
      candidate = `${base}-${i++}`;
    }
    return candidate;
  }

  public getSyncedContact(jid: string): SyncedContactRecord | null {
    const row = this.stmt('SELECT * FROM synced_contacts WHERE jid = ?')
      .get(jid) as Record<string, unknown> | undefined;
    return row ? this.mapSyncedContact(row) : null;
  }

  /**
   * Bulk directory upsert used by WhatsApp syncs. Each contact is written at most once,
   * unchanged rows are skipped entirely, and a real display name is never overwritten
   * by a bare phone-number fallback. Call inside `transaction()` for speed.
   */
  public bulkUpsertSyncedContacts(
    items: Array<{ jid: string; phone?: string | null; displayName?: string | null; groupJids?: string[] }>
  ): { inserted: number; updated: number; unchanged: number } {
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    const select = this.stmt(
      'SELECT phone, display_name, push_name, group_jids_json FROM synced_contacts WHERE jid = ?'
    );
    const update = this.stmt(
      `UPDATE synced_contacts
       SET phone = ?, display_name = ?, group_jids_json = ?,
           synced_at = datetime('now'), updated_at = datetime('now')
       WHERE jid = ?`
    );
    const insert = this.stmt(
      `INSERT INTO synced_contacts (jid, phone, display_name, push_name, handle, group_jids_json)
       VALUES (?, ?, ?, '', ?, ?)`
    );

    for (const item of items) {
      if (!item.jid) continue;
      const phone = item.phone || item.jid.split('@')[0]?.split(':')[0] || '';
      const incomingName = (item.displayName ?? '').trim();
      const nameIsFallback = !incomingName || incomingName === phone || incomingName === item.jid.split('@')[0];
      const row = select.get(item.jid) as
        | { phone: string; display_name: string; push_name: string; group_jids_json: string }
        | undefined;

      if (!row) {
        const groups = [...new Set(item.groupJids ?? [])];
        const handle = this.allocateUniqueContactHandle(incomingName || phone || 'contact');
        insert.run(item.jid, phone, incomingName, handle, JSON.stringify(groups));
        inserted++;
        continue;
      }

      const existingGroups = JSON.parse(row.group_jids_json || '[]') as string[];
      const mergedGroups = new Set(existingGroups);
      for (const g of item.groupJids ?? []) mergedGroups.add(g);
      const keepExistingName = nameIsFallback && !!row.display_name;
      const nextName = keepExistingName ? row.display_name : incomingName || row.display_name;
      const nextPhone = phone || row.phone;

      if (
        mergedGroups.size === existingGroups.length &&
        nextName === row.display_name &&
        nextPhone === row.phone
      ) {
        unchanged++;
        continue;
      }
      update.run(nextPhone, nextName, JSON.stringify([...mergedGroups]), item.jid);
      updated++;
    }
    return { inserted, updated, unchanged };
  }

  // -------------------- Web Chat: owner thread + unified feed --------------------

  public addOwnerChat(role: 'owner' | 'agent', text: string, meta?: unknown): OwnerChatRecord {
    const createdMs = Date.now();
    const res = this.stmt(
      'INSERT INTO owner_chat (role, text, meta_json, created_ms) VALUES (?, ?, ?, ?)'
    ).run(role, text, meta === undefined ? null : JSON.stringify(meta), createdMs);
    return { id: Number(res.lastInsertRowid), role, text, meta: meta ?? null, createdMs };
  }

  public listOwnerChat(limit = 200): OwnerChatRecord[] {
    const rows = this.stmt(
      'SELECT * FROM (SELECT * FROM owner_chat ORDER BY created_ms DESC, id DESC LIMIT ?) ORDER BY created_ms ASC, id ASC'
    ).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r['id']),
      role: String(r['role']) as 'owner' | 'agent',
      text: String(r['text']),
      meta: r['meta_json'] ? (JSON.parse(String(r['meta_json'])) as unknown) : null,
      createdMs: Number(r['created_ms']),
    }));
  }

  /**
   * Recent messages across groups (newest `limit`, returned oldest -> newest), each with the
   * status of the agent task it triggered (null = the agent never looked at it).
   */
  public createPermissionRequest(input: {
    provider: string;
    sessionId: string;
    tools: Array<{ tool: string; input: unknown }>;
    origin: 'group' | 'owner_chat';
    groupJid?: string | null;
    taskId?: number | null;
    messageId?: number | null;
    summary?: string;
  }): PermissionRequestRecord {
    const res = this.stmt(
      `INSERT INTO permission_requests (provider, session_id, tools_json, origin, group_jid, task_id, message_id, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.provider,
      input.sessionId,
      JSON.stringify(input.tools),
      input.origin,
      input.groupJid ?? null,
      input.taskId ?? null,
      input.messageId ?? null,
      input.summary ?? ''
    );
    return this.getPermissionRequest(Number(res.lastInsertRowid))!;
  }

  public getPermissionRequest(id: number): PermissionRequestRecord | null {
    const row = this.stmt('SELECT * FROM permission_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPermissionRequest(row) : null;
  }

  public listPermissionRequests(status: 'pending' | 'all' = 'pending', limit = 50): PermissionRequestRecord[] {
    const rows = (
      status === 'all'
        ? this.stmt('SELECT * FROM permission_requests ORDER BY id DESC LIMIT ?').all(limit)
        : this.stmt("SELECT * FROM permission_requests WHERE status = 'pending' ORDER BY id DESC LIMIT ?").all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPermissionRequest(r));
  }

  public resolvePermissionRequest(id: number, status: 'allowed' | 'denied'): void {
    this.stmt("UPDATE permission_requests SET status = ?, resolved_at = datetime('now') WHERE id = ?").run(status, id);
  }

  // -------------------- WhatsApp self-chat notices --------------------

  /** Creates (or returns the existing) notice for an approval / permission request. */
  public upsertSelfChatNotice(input: { kind: SelfChatNoticeKind; refId: number; fromWhatsApp?: boolean }): SelfChatNoticeRecord {
    this.stmt('INSERT OR IGNORE INTO self_chat_notices (kind, ref_id, from_whatsapp) VALUES (?, ?, ?)').run(
      input.kind,
      input.refId,
      input.fromWhatsApp ? 1 : 0
    );
    if (input.fromWhatsApp) {
      this.stmt('UPDATE self_chat_notices SET from_whatsapp = 1 WHERE kind = ? AND ref_id = ?').run(input.kind, input.refId);
    }
    return this.getSelfChatNoticeFor(input.kind, input.refId)!;
  }

  public getSelfChatNotice(id: number): SelfChatNoticeRecord | null {
    const row = this.stmt('SELECT * FROM self_chat_notices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSelfChatNotice(row) : null;
  }

  public getSelfChatNoticeFor(kind: SelfChatNoticeKind, refId: number): SelfChatNoticeRecord | null {
    const row = this.stmt('SELECT * FROM self_chat_notices WHERE kind = ? AND ref_id = ?').get(kind, refId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSelfChatNotice(row) : null;
  }

  /** All notices delivered in one WhatsApp message (several when they were bundled). */
  public listSelfChatNoticesByWaId(waMessageId: string): SelfChatNoticeRecord[] {
    return (this.stmt('SELECT * FROM self_chat_notices WHERE wa_message_id = ? ORDER BY id').all(waMessageId) as Array<
      Record<string, unknown>
    >).map((r) => this.mapSelfChatNotice(r));
  }

  public listOpenSelfChatNotices(): SelfChatNoticeRecord[] {
    return (this.stmt("SELECT * FROM self_chat_notices WHERE status = 'open' AND wa_message_id IS NOT NULL ORDER BY id").all() as Array<
      Record<string, unknown>
    >).map((r) => this.mapSelfChatNotice(r));
  }

  public markSelfChatNoticeSent(id: number, waMessageId: string, text: string): void {
    this.stmt("UPDATE self_chat_notices SET wa_message_id = ?, text = ?, sent_at = datetime('now') WHERE id = ?").run(waMessageId, text, id);
  }

  public closeSelfChatNotice(id: number): void {
    this.stmt("UPDATE self_chat_notices SET status = 'closed' WHERE id = ?").run(id);
  }

  private mapSelfChatNotice(row: Record<string, unknown>): SelfChatNoticeRecord {
    return {
      id: Number(row['id']),
      kind: row['kind'] === 'permission' ? 'permission' : 'approval',
      refId: Number(row['ref_id']),
      waMessageId: (row['wa_message_id'] as string | null) ?? null,
      text: String(row['text'] ?? ''),
      fromWhatsApp: Number(row['from_whatsapp']) === 1,
      status: row['status'] === 'closed' ? 'closed' : 'open',
      createdAt: String(row['created_at']),
      sentAt: (row['sent_at'] as string | null) ?? null,
    };
  }

  private mapPermissionRequest(row: Record<string, unknown>): PermissionRequestRecord {
    let tools: Array<{ tool: string; input: unknown }> = [];
    try {
      tools = JSON.parse(String(row['tools_json'] ?? '[]'));
    } catch {
      tools = [];
    }
    return {
      id: Number(row['id']),
      provider: String(row['provider']),
      sessionId: String(row['session_id']),
      tools,
      origin: row['origin'] === 'owner_chat' ? 'owner_chat' : 'group',
      groupJid: (row['group_jid'] as string | null) ?? null,
      taskId: row['task_id'] == null ? null : Number(row['task_id']),
      messageId: row['message_id'] == null ? null : Number(row['message_id']),
      summary: String(row['summary'] ?? ''),
      status: String(row['status']) as PermissionRequestRecord['status'],
      createdAt: String(row['created_at']),
      resolvedAt: (row['resolved_at'] as string | null) ?? null,
    };
  }

  public listFeedMessages(opts: { groupJid?: string; limit?: number } = {}): Array<
    GroupMessageRecord & { taskStatus: string | null; taskId: number | null }
  > {
    const limit = opts.limit ?? 200;
    const where = opts.groupJid ? 'WHERE m.group_jid = ?' : '';
    const sql = `
      SELECT * FROM (
        SELECT m.*,
          (SELECT t.status FROM tasks t WHERE t.message_id = m.id ORDER BY t.id DESC LIMIT 1) AS task_status,
          (SELECT t.id FROM tasks t WHERE t.message_id = m.id ORDER BY t.id DESC LIMIT 1) AS task_id
        FROM group_messages m ${where}
        ORDER BY m.timestamp_ms DESC, m.id DESC LIMIT ?
      ) ORDER BY timestamp_ms ASC, id ASC`;
    const args: Array<string | number> = opts.groupJid ? [opts.groupJid, limit] : [limit];
    const rows = this.raw.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...this.mapMessage(r),
      taskStatus: r['task_status'] == null ? null : String(r['task_status']),
      taskId: r['task_id'] == null ? null : Number(r['task_id']),
    }));
  }

  /** Statuses of tasks currently running (used for "Agent is replying in …"). */
  public listProcessingTaskGroups(): string[] {
    const rows = this.stmt(
      "SELECT DISTINCT group_jid FROM tasks WHERE status IN ('queued','processing')"
    ).all() as Array<{ group_jid: string }>;
    return rows.map((r) => r.group_jid);
  }

  public searchSyncedContacts(q: string, limit = 20): SyncedContactRecord[] {
    const like = `%${q.toLowerCase()}%`;
    const rows = this.stmt(
      `SELECT * FROM synced_contacts
       WHERE LOWER(handle) LIKE ? OR LOWER(display_name) LIKE ? OR LOWER(push_name) LIKE ? OR phone LIKE ?
       ORDER BY (LOWER(handle) LIKE ?) DESC, LENGTH(display_name) ASC
       LIMIT ?`
    ).all(like, like, like, like, `${q.toLowerCase()}%`, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncedContact(r));
  }

  /** Everyone known to be in a group (a person can appear twice: by phone number and by private id). */
  public listGroupMembers(groupJid: string): SyncedContactRecord[] {
    const rows = this.stmt('SELECT * FROM synced_contacts WHERE group_jids_json LIKE ?').all(`%"${groupJid}"%`) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncedContact(r));
  }

  public countSyncedContacts(): number {
    const row = this.stmt('SELECT COUNT(*) AS n FROM synced_contacts').get() as { n: number };
    return Number(row.n);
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

  // -------------------- Scheduled jobs --------------------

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

  public listDocumentsByGroup(groupJid: string, limit = 200): DocumentRecord[] {
    const rows = this.raw
      .prepare('SELECT * FROM documents WHERE group_jid = ? ORDER BY id DESC LIMIT ?')
      .all(groupJid, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDocument(r));
  }

}

export type SelfChatNoticeKind = 'approval' | 'permission';

export interface SelfChatNoticeRecord {
  /** The #number shown to the Owner. */
  id: number;
  kind: SelfChatNoticeKind;
  refId: number;
  waMessageId: string | null;
  text: string;
  /** The Owner started this from WhatsApp (an `@bond …` message), so answers go back there too. */
  fromWhatsApp: boolean;
  status: 'open' | 'closed';
  createdAt: string;
  sentAt: string | null;
}

export interface PermissionRequestRecord {
  id: number;
  provider: string;
  sessionId: string;
  tools: Array<{ tool: string; input: unknown }>;
  origin: 'group' | 'owner_chat';
  groupJid: string | null;
  taskId: number | null;
  messageId: number | null;
  summary: string;
  status: 'pending' | 'allowed' | 'denied';
  createdAt: string;
  resolvedAt: string | null;
}

export interface OwnerChatRecord {
  id: number;
  role: 'owner' | 'agent';
  text: string;
  meta: unknown;
  createdMs: number;
}
