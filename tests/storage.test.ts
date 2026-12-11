import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BondDatabase } from '../src/storage/db.js';
import { searchGroupHistory } from '../src/storage/historySearch.js';

describe('SQLite + FTS5 Storage Layer', () => {
  let db: BondDatabase;
  const groupJid = '120363011111111111@g.us';

  beforeEach(() => {
    db = new BondDatabase(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('stores owner, member, and agent messages and detects when owner replied later', () => {
    const m1 = db.insertMessage({
      waMessageId: 'wa-1',
      groupJid,
      senderJid: '911111111111@s.whatsapp.net',
      senderName: 'Rahul',
      role: 'member',
      mediaType: 'pdf',
      body: 'Here is the Acme Cloud hosting invoice #INV-901',
      timestampMs: 1000,
    });

    expect(db.hasOwnerRepliedSince(groupJid, m1.timestampMs)).toBe(false);

    db.insertMessage({
      waMessageId: 'wa-2',
      groupJid,
      senderJid: '919999999999@s.whatsapp.net',
      senderName: 'Owner',
      role: 'owner',
      mediaType: 'text',
      body: 'I already paid Acme Cloud yesterday, mark it settled.',
      timestampMs: 2000,
    });

    expect(db.hasOwnerRepliedSince(groupJid, m1.timestampMs)).toBe(true);
    const recent = db.getRecentMessages(groupJid, 10);
    expect(recent.map((m) => m.role)).toEqual(['member', 'owner']);
  });

  it('indexes voice note transcripts into FTS5 and finds older messages + documents', () => {
    const audioMsg = db.insertMessage({
      waMessageId: 'wa-voice-1',
      groupJid,
      senderJid: '912222222222@s.whatsapp.net',
      senderName: 'Priya',
      role: 'member',
      mediaType: 'audio',
      body: '',
      timestampMs: 3000,
    });

    db.updateMessageTranscript(audioMsg.id, 'Please check the AWS Bangalore invoice for forty two thousand rupees');

    db.insertDocument({
      messageId: audioMsg.id,
      waMessageId: audioMsg.waMessageId,
      groupJid,
      senderName: 'Priya',
      attachmentPath: 'data/attachments/aws.pdf',
      attachmentHash: 'hash-aws-1',
      status: 'auto_approved',
      extracted: {
        is_financial_document: true,
        document_type: 'invoice',
        vendor_name: 'AWS Bangalore',
        invoice_number: 'AWS-2026-88',
        invoice_date: '2026-12-01',
        due_date: '2026-12-15',
        currency: 'INR',
        subtotal: 35593,
        tax_amount: 6407,
        tax_id: '29AABCA1234F1Z5',
        total_amount: 42000,
        payment_status: 'unpaid',
        category: 'Software',
        summary: 'AWS monthly cloud invoice',
        line_items: [],
      },
      confidence: 0.96,
      warnings: [],
    });

    const hits = searchGroupHistory(db, groupJid, 'AWS Bangalore invoice');
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits.some((h) => h.source === 'message' && h.snippet.includes('forty two thousand'))).toBe(true);
    expect(hits.some((h) => h.source === 'document' && h.snippet.includes('AWS-2026-88'))).toBe(true);
  });

  it('detects duplicates by hash and vendor+invoice number, and flags pending approvals when owner replies', () => {
    const msg = db.insertMessage({
      waMessageId: 'wa-dup-1',
      groupJid,
      senderJid: '913333333333@s.whatsapp.net',
      senderName: 'Kiran',
      role: 'member',
      mediaType: 'pdf',
      body: 'Vendor bill',
      timestampMs: 4000,
    });

    const doc = db.insertDocument({
      messageId: msg.id,
      waMessageId: msg.waMessageId,
      groupJid,
      senderName: 'Kiran',
      attachmentPath: 'data/attachments/bill.pdf',
      attachmentHash: 'sha256-xyz',
      status: 'pending_approval',
      extracted: {
        is_financial_document: true,
        document_type: 'invoice',
        vendor_name: 'Delta Logistics',
        invoice_number: 'DL-77',
        invoice_date: '2026-12-05',
        due_date: null,
        currency: 'INR',
        subtotal: 10000,
        tax_amount: 1800,
        tax_id: null,
        total_amount: 11800,
        payment_status: 'unpaid',
        category: 'Other',
        summary: 'Freight invoice',
        line_items: [],
      },
      confidence: 0.91,
      warnings: [],
    });

    expect(db.findDuplicateByHash('sha256-xyz')?.id).toBe(doc.id);
    expect(db.findDuplicateByVendorInvoice(' delta logistics ', 'dl-77')?.id).toBe(doc.id);

    const task = db.createTask({ messageId: msg.id, waMessageId: msg.waMessageId, groupJid, status: 'awaiting_approval' });
    const approval = db.createApproval({
      taskId: task.id,
      messageId: msg.id,
      documentId: doc.id,
      groupJid,
      waMessageId: msg.waMessageId,
      senderName: 'Kiran',
      reasons: ['Amount exceeds auto-approve threshold'],
      draftReply: 'Got Delta Logistics invoice #DL-77 for ₹11,800 — logged for payment.',
      plannedActions: [],
      extractedDoc: null,
    });

    expect(approval.ownerRepliedInGroup).toBe(false);
    const updated = db.markPendingApprovalsOwnerReplied(groupJid);
    expect(updated).toBe(1);
    expect(db.getApprovalById(approval.id)?.ownerRepliedInGroup).toBe(true);
  });
});
