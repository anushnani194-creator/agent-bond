import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type { BondDatabase } from '../storage/db.js';
import type { DocumentRecord } from '../types.js';

export interface ExportResult {
  xlsxPath: string;
  csvPath: string;
  approvedCount: number;
  pendingCount: number;
}

const COLUMNS = [
  { header: 'ID', key: 'id', width: 8 },
  { header: 'Status', key: 'status', width: 16 },
  { header: 'Type', key: 'documentType', width: 14 },
  { header: 'Vendor', key: 'vendorName', width: 26 },
  { header: 'Invoice #', key: 'invoiceNumber', width: 18 },
  { header: 'Invoice Date', key: 'invoiceDate', width: 14 },
  { header: 'Due Date', key: 'dueDate', width: 14 },
  { header: 'Currency', key: 'currency', width: 10 },
  { header: 'Subtotal', key: 'subtotal', width: 14 },
  { header: 'Tax', key: 'taxAmount', width: 12 },
  { header: 'Total', key: 'totalAmount', width: 14 },
  { header: 'Tax ID', key: 'taxId', width: 20 },
  { header: 'Payment Status', key: 'paymentStatus', width: 15 },
  { header: 'Category', key: 'category', width: 18 },
  { header: 'Sender', key: 'senderName', width: 18 },
  { header: 'Confidence', key: 'confidence', width: 12 },
  { header: 'Summary', key: 'summary', width: 38 },
  { header: 'Attachment', key: 'attachmentPath', width: 32 },
  { header: 'Logged At', key: 'createdAt', width: 20 },
];

function styleSheet(sheet: ExcelJS.Worksheet, rows: DocumentRecord[]): void {
  sheet.columns = COLUMNS;
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: COLUMNS.length },
  };

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E293B' },
  };
  headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
  headerRow.height = 24;

  for (const doc of rows) {
    sheet.addRow({
      id: doc.id,
      status: doc.status,
      documentType: doc.documentType,
      vendorName: doc.vendorName ?? '',
      invoiceNumber: doc.invoiceNumber ?? '',
      invoiceDate: doc.invoiceDate ?? '',
      dueDate: doc.dueDate ?? '',
      currency: doc.currency,
      subtotal: doc.subtotal ?? '',
      taxAmount: doc.taxAmount ?? '',
      totalAmount: doc.totalAmount ?? '',
      taxId: doc.taxId ?? '',
      paymentStatus: doc.paymentStatus,
      category: doc.category,
      senderName: doc.senderName,
      confidence: Number((doc.confidence * 100).toFixed(1)),
      summary: doc.summary,
      attachmentPath: doc.attachmentPath ? path.basename(doc.attachmentPath) : '',
      createdAt: doc.createdAt,
    });
  }

  for (const colKey of ['subtotal', 'taxAmount', 'totalAmount']) {
    sheet.getColumn(colKey).numFmt = '#,##0.00';
  }
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export async function exportSpreadsheets(
  db: BondDatabase,
  dataDir: string
): Promise<ExportResult> {
  const exportDir = path.join(dataDir, 'exports');
  fs.mkdirSync(exportDir, { recursive: true });

  const allDocs = db.listDocuments(undefined, 2000);
  const approved = allDocs.filter((d) => d.status === 'auto_approved' || d.status === 'approved');
  const pending = allDocs.filter((d) => d.status === 'pending_approval');

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Agent Bond';
  workbook.created = new Date();

  const approvedSheet = workbook.addWorksheet('Invoices');
  styleSheet(approvedSheet, approved);

  const pendingSheet = workbook.addWorksheet('Pending Review');
  styleSheet(pendingSheet, pending);

  const xlsxPath = path.join(exportDir, 'invoices.xlsx');
  await workbook.xlsx.writeFile(xlsxPath);

  // CSV export of approved documents
  const headerLine = COLUMNS.map((c) => escapeCsvCell(c.header)).join(',');
  const csvLines = [headerLine];
  for (const doc of approved) {
    csvLines.push(
      [
        doc.id,
        doc.status,
        doc.documentType,
        doc.vendorName ?? '',
        doc.invoiceNumber ?? '',
        doc.invoiceDate ?? '',
        doc.dueDate ?? '',
        doc.currency,
        doc.subtotal ?? '',
        doc.taxAmount ?? '',
        doc.totalAmount ?? '',
        doc.taxId ?? '',
        doc.paymentStatus,
        doc.category,
        doc.senderName,
        (doc.confidence * 100).toFixed(1),
        doc.summary,
        doc.attachmentPath ? path.basename(doc.attachmentPath) : '',
        doc.createdAt,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  const csvPath = path.join(exportDir, 'invoices.csv');
  fs.writeFileSync(csvPath, csvLines.join('\n') + '\n', 'utf8');

  return {
    xlsxPath,
    csvPath,
    approvedCount: approved.length,
    pendingCount: pending.length,
  };
}
