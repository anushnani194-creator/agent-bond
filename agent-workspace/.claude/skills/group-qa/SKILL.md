---
name: group-qa
description: Answer work questions in the WhatsApp group using group history, logged documents, and structured memory files while staying silent on casual chatter.
---

# Group Q&A & Context Recall Skill

## When to Use
Trigger when someone asks a work-related question in the group (e.g., status of an invoice, vendor details, totals from earlier messages, or follow-up on a prior task).

## Steps
1. Check recent group history first — especially `[Owner]` messages, which take precedence over everything else.
2. Check provided history search results and `memory/*.md` files.
3. If the question is casual banter or already answered by `[Owner]`, set `should_reply: false`.
4. If the information is genuinely missing, say so plainly in 1 short sentence instead of guessing.
