---
name: voice-task-triage
description: Interpret transcribed WhatsApp voice notes, extract concrete action items or questions, correlate with recent group messages, and draft a concise human reply or request clarification.
---

# Voice Note Task Triage Skill

## When to Use
Trigger when a teammate sends a WhatsApp voice note that has been transcribed to text by local Whisper.

## Steps
1. Read the transcript alongside the recent group conversation history (voice notes often refer to a PDF or message sent just before).
2. Account for minor speech-to-text typos (vendor names, numbers, acronyms like GST/TDS/UTR) by cross-checking `memory/vendors.md` and recent group messages.
3. Identify whether the voice note is:
   - A concrete work request / invoice context → populate `planned_actions` and draft a clear confirmation.
   - A question answerable from group history or memory → answer directly and concisely.
   - Ambiguous or mentions a payment/transfer/refund → flag `requires_approval: true` and list the exact proposed action for the Owner.
4. Keep `group_reply` natural and brief — do not say "I transcribed your voice note".
