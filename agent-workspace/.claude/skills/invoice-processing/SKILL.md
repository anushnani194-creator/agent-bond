---
name: invoice-processing
description: Extract structured data from invoices, bills, receipts, and credit notes (PDF or image), validate math and tax IDs, detect duplicates, and draft a concise human confirmation for the WhatsApp group.
---

# Invoice & Receipt Processing Skill

## When to Use
Trigger when a message in the watched WhatsApp group includes a PDF, image, or document containing an invoice, receipt, vendor bill, purchase order, or credit note.

## Extraction Checklist
1. Read the attached file using the `Read` tool.
2. Check `memory/vendors.md` for known vendor naming conventions, tax rules, or default categories.
3. Extract:
   - `vendor_name`, `invoice_number`, `invoice_date` (`YYYY-MM-DD`), `due_date` (`YYYY-MM-DD`)
   - `currency`, `subtotal`, `tax_amount`, `tax_id` (GSTIN / VAT / TIN), `total_amount`
   - `payment_status` (`paid` | `unpaid` | `partial` | `unknown`), `category`, and `line_items`
4. Verify arithmetic: if `subtotal + tax_amount != total_amount` (tolerance > 1.0), add a clear entry to `warnings`.
5. If text is blurry, cut off, or missing a total/vendor, lower `confidence` below `0.80` and note what is unclear in `warnings`.

## Group Reply Style
- Routine clean invoice: e.g. `"Logged invoice #INV-402 from Acme Cloud (₹4,200, paid)."`
- Missing/unclear details (after Owner approval if needed): politely ask for the missing detail in 1 sentence.
- Never include raw JSON, confidence scores, or internal file paths in `group_reply`.
