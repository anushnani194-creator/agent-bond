# Agent Bond — Final Architecture & Execution Plan

**Repository:** https://github.com/anushnani194-creator/agent-bond  
**Target Runtime:** 24/7 Linux Laptop Server (distro-agnostic: Arch/Omarchy, Ubuntu/Debian, Fedora)  
**AI Engine:** Official Claude Code CLI (`claude -p`) on your Claude Pro subscription  
**Primary Channel:** Single allowlisted WhatsApp Group on your shared Personal + Business number  
**Control Interface:** Custom Private Web Control Center (LAN + Tailscale) + optional WhatsApp Self-Chat Quick-Approve  

---

## 1. Core Requirements & Design Principles

1. **Strict Single-Group Isolation (Personal + Business Number Safe)**
   - Connects to your existing WhatsApp account as a Linked Device (Baileys).
   - At the very first gate in the message handler:
     - **Any personal or business DM** → Dropped immediately (never downloaded, never stored, never read by Claude, never replied to).
     - **Any other WhatsApp group** → Dropped immediately.
     - **Only your 1 selected business group** → Enters the system.
   - **Exception (opt-in toggle only):** Your own WhatsApp "Message Yourself" self-chat can optionally receive short approval pings and accept `ok <id>` / `no <id>` commands.

2. **Context vs. Trigger Separation (Full Group Awareness Without Interrupting You)**
   - **Silent Group Memory (`group_messages` in SQLite + FTS5):** Every message in the 1 watched group — yours (`[Owner]`), teammates' (`[Sender]`), attachments, voice transcripts, and the agent's own replies (`[Agent]`) — is stored locally.
   - **Your Manual Messages:** Always recorded into group memory so the agent knows what you answered, approved, or instructed — **without ever triggering the agent to reply to you**.
   - **Smart Double-Reply Prevention:** If you manually reply in the group while a task is waiting in your Approval Inbox, the agent flags the pending card so you don't double-reply.
   - **Deep Recall:** Claude receives the recent conversation window (~25 messages) plus a read-only local search tool over older group messages and saved documents.

3. **All 4 Input Formats Supported**
   - **Text** → Recorded directly into group memory & triaged.
   - **PDFs & Images** → Validated (MIME + size), deduplicated (SHA-256), saved to `data/attachments/YYYY-MM/`, and read natively by Claude Code.
   - **Voice Notes (`.ogg`/Opus)** → Converted via `ffmpeg` and transcribed **100% locally on Linux** using auto-detected Whisper (`whisper.cpp` / `faster-whisper`), stored in group memory, and passed to Claude.

4. **Human-Like WhatsApp Replies (Zero Background Noise)**
   - **Never** posts tool traces, processing logs, stack traces, or raw JSON into the WhatsApp group. All internal logs live strictly in the Private Web UI.
   - **Casual chatter** (`"ok"`, `"thanks"`, off-topic chat) → Recorded in memory; agent stays silent (filtered cheaply to protect Claude Pro quota).
   - **Fast tasks** → Single clean, natural quoted reply once completed.
   - **Heavy / multi-step / approval-gated tasks** → After a short threshold (~8s), sends one brief natural acknowledgment (*"Got it, checking this now — will update shortly."*), works quietly in the background, then sends the clean final reply once finished/approved.
   - **Loop Prevention:** Every outgoing bot message ID is tracked so the bot never responds to itself.

5. **Native Claude Code Skills, 3-Layer Memory & Owner-Grounded Self-Improvement**
   - **Native Skills (`agent-workspace/.claude/skills/<name>/SKILL.md`):** Modular playbooks loaded natively by Claude Code on demand (keeps Claude Pro token usage lean as skills grow).
   - **3-Layer Memory:**
     1. *Episodic Memory:* Full SQLite + FTS5 timeline for the 1 watched group.
     2. *Structured Knowledge (`agent-workspace/memory/*.md`):* Human-readable Markdown files (`vendors.md`, `team.md`, `preferences.md`, `decisions.md`).
     3. *Feedback Memory (`feedback_log` in SQLite):* Captures before → after diffs whenever you edit/reject an approval card or teach a rule.
   - **Safe Continuous Learning:** Only **Owner-grounded signals** (your Approval Inbox edits, your `[Owner]` manual group messages, and direct "Teach Agent" inputs) can generate learning proposals. Proposals appear as side-by-side diffs in the Web UI with **1-click Accept, Dismiss, and Versioned Rollback** — teammates in the group can never poison permanent memory or skills.

6. **Future-Ready MCP & CLI Extensibility**
   - Built around Claude Code's native `.mcp.json` and CLI skill permissions so adding **Stripe**, **Google Workspace (Sheets/Drive/Gmail)**, or accounting CLIs later requires no core rewrite.
   - **Hybrid Autonomy Gate:** Safe/routine tasks run automatically; sensitive actions (Stripe/money operations, high invoice amounts, duplicates, low confidence, external sends, or ambiguous asks) pause in the Approval Inbox.

7. **Distro-Agnostic Linux Preflight & Auto-Setup**
   - Never hardcodes Arch/Omarchy or assumes dependencies are pre-installed.
   - On startup (CLI & Web Setup Wizard), automatically checks:
     - `claude` CLI presence (across `PATH` and common user bin directories) + Claude Pro authentication state.
     - If found & authenticated → auto-selects it immediately.
     - If missing or unauthenticated → guides installation (`curl -fsSL https://claude.ai/install.sh | bash` or `npm`) and `claude login` OAuth flow, then verifies before starting the agent.
     - Same auto-detection + distro-aware hints (`pacman`, `apt`, `dnf`) for `ffmpeg` and local Whisper.

---

## 2. Git, GitHub CLI (`gh`) & Collaboration Workflow

We verified `gh` CLI is authenticated as `anushnani194-creator` and connected to `https://github.com/anushnani194-creator/agent-bond` (currently empty).

### Security Notice (Important)
- `agent-bond` is currently **public**.
- `.gitignore` will strictly block `.env`, `data/` (WhatsApp auth keys, SQLite DB, attachments, transcripts), and live `agent-workspace/memory/*.md` files from ever being committed. Only clean `.example` templates are committed.
- Recommended before adding business-specific skills: switch to private anytime via:
  ```bash
  gh repo edit anushnani194-creator/agent-bond --visibility private --accept-visibility-change-consequences
  ```

### Branching, Issues & Pull Requests
1. **`main` branch** is always clean, typechecked, tested, and deployable on Linux.
2. **GitHub Issues (`gh issue create`)** track each build phase and future MCP plugins (Stripe, Google Workspace).
3. **Feature Branches & PRs (`gh pr create`):** Every phase is implemented on a dedicated branch (`feat/<phase-name>`) and opened as a Pull Request with:
   - Summary of changes & design notes
   - Verification results (`npm run typecheck`, `npm test`, `npm run build`)
   - Linked issue (`Closes #<n>`)
4. **Automated Linux CI (`.github/workflows/ci.yml`):** Runs on every PR on `ubuntu-latest` (Node 22/24) to verify TypeScript compilation, unit tests, and build cleanly on Linux.
5. **Merge & Deploy:** Once you approve a PR, we squash-merge via `gh pr merge --squash --delete-branch`. On your Linux laptop, updating is a single command: `./scripts/deploy.sh`.

---

## 3. Repository & Codebase Structure

```text
agent-bond/
├── .github/workflows/ci.yml        # Linux CI: typecheck, test, build on every PR
├── PLAN.md                         # This master plan
├── package.json                    # Scripts & dependencies (Node 22/24 ESM + TypeScript)
├── tsconfig.json
├── .env.example                    # All config knobs documented
├── .gitignore                      # Blocks .env, data/, live memory, auth keys
├── scripts/
│   ├── install-linux.sh            # Distro-agnostic bootstrap (Arch/Ubuntu/Fedora)
│   ├── install-systemd.sh          # Installs systemd --user service + enable-linger
│   └── deploy.sh                   # Pull main, install, build, restart systemd service
├── agent-workspace/                # Dedicated Claude Code agent home
│   ├── CLAUDE.md                   # Agent identity, human WhatsApp tone, injection firewall
│   ├── .mcp.json.example           # Template for future Stripe / Google Workspace MCPs
│   ├── .claude/skills/
│   │   ├── invoice-processing/SKILL.md
│   │   ├── voice-task-triage/SKILL.md
│   │   └── group-qa/SKILL.md
│   └── memory/                     # Live .md files gitignored; *.example.md committed
│       ├── vendors.example.md
│       ├── team.example.md
│       ├── preferences.example.md
│       └── decisions.example.md
├── src/
│   ├── index.ts                    # CLI entrypoint (server, doctor, setup, export)
│   ├── config.ts                   # Zod-validated configuration
│   ├── types.ts                    # Shared domain types
│   ├── preflight/
│   │   ├── detector.ts             # Detects OS/distro, claude CLI, auth, ffmpeg, whisper
│   │   └── setupFlow.ts            # Guided install & claude login verification helpers
│   ├── storage/
│   │   ├── db.ts                   # SQLite (node:sqlite) + FTS5 migrations & repositories
│   │   └── historySearch.ts        # Read-only group history & document search
│   ├── whatsapp/
│   │   ├── gateway.ts              # Baileys adapter, strict 1-group filter, loop guard
│   │   ├── responder.ts            # Human-like typing, delayed ack, clean quoted replies
│   │   └── selfChatBridge.ts       # Optional self-chat approval pings & ok/no commands
│   ├── media/
│   │   ├── downloader.ts           # Safe attachment saving, MIME/size check, SHA-256 dedupe
│   │   └── transcriber.ts          # Local ffmpeg + Whisper voice-note transcription
│   ├── agent/
│   │   ├── queue.ts                # Sequential job queue (concurrency=1 for Claude Pro)
│   │   ├── triage.ts               # Fast chatter filter before invoking Claude
│   │   ├── claudeRunner.ts         # Official `claude -p` runner wired to agent-workspace/
│   │   └── policy.ts               # Hybrid autonomy engine (Auto vs Require Approval)
│   ├── learning/
│   │   ├── feedback.ts             # Records approval edits, Owner group overrides, teachings
│   │   ├── reflector.ts            # Generates skill/memory upgrade diff proposals
│   │   └── versioning.ts           # Versioned backups & 1-click rollback for memory/skills
│   ├── export/
│   │   └── spreadsheet.ts          # Styled Excel (.xlsx) & CSV exporter
│   └── web/
│       ├── server.ts               # Lightweight HTTP API + SSE live log stream + auth
│       └── ui/                     # Private Web Control Center (5 clean views)
└── tests/                          # Vitest unit & integration tests
```

---

## 4. Phased Pull Request Roadmap

### Phase 0 — Repository Bootstrap (Direct Initial Commit to `main`)
- Initialize git in the workspace, connect remote `origin` (`anushnani194-creator/agent-bond`), switch default branch to `main`.
- Commit `PLAN.md`, updated `package.json` (`agent-bond`), `tsconfig.json`, strict `.gitignore`, `.env.example`, GitHub Actions Linux CI (`.github/workflows/ci.yml`), and starter `agent-workspace/` templates (`CLAUDE.md`, starter skills, example memory files).
- Create GitHub Issues for Phases 1–6 and future MCP integrations via `gh issue create`.

### PR #1 (`feat/preflight-and-storage`) — Linux Preflight Engine & SQLite/FTS5 Core
- Distro-agnostic detector (`Arch/Omarchy`, `Debian/Ubuntu`, `Fedora`, generic Linux):
  - Auto-detects `claude` CLI path and checks Claude Pro authentication.
  - Exposes structured setup status & guided install/login workflow when missing.
  - Auto-detects `ffmpeg` and local Whisper (`whisper-cli` / `whisper` / `faster-whisper`) with distro-specific install instructions.
- SQLite (`node:sqlite`) schema + FTS5 full-text index for:
  - `group_messages`, `tasks`, `approvals`, `documents`, `feedback_log`, `learning_proposals`, `settings`.
- CLI `npm run doctor` command + unit tests.

### PR #2 (`feat/whatsapp-gateway-and-voice`) — Single-Group WhatsApp Gateway & Voice/Media Pipeline
- Baileys linked-device client with **hard single-group boundary** (drops all DMs & non-target groups at entry).
- Full group memory recording (stores `[Owner]`, `[Sender]`, `[Agent]` messages; ignores `[Owner]` as a reply trigger).
- Outgoing message ID loop guard + automatic reconnection + QR/pairing-code emitter for Web UI & CLI.
- Attachment downloader with MIME/size validation & SHA-256 deduplication.
- Local `ffmpeg` + Whisper transcription pipeline for WhatsApp voice notes (`.ogg`).
- Optional WhatsApp self-chat quick-approve companion (`ok <id>`, `no <id>`, `pending`).
- Unit tests for allowlist isolation, loop prevention, Owner-message handling, and self-chat command parsing.

### PR #3 (`feat/claude-agent-and-skills`) — Claude Pro Agent Engine, Native Skills & Human Responder
- Sequential job queue (1 job at a time to stay cleanly inside Claude Pro limits).
- Lightweight chatter pre-filter so casual messages never waste Claude Pro calls.
- Official `claude -p` runner executing inside `agent-workspace/` (automatically discovers `.claude/skills/`, `CLAUDE.md`, `memory/`, and `.mcp.json`).
- Read-only group history recall helper so Claude can look up older messages/invoices from the watched group.
- Structured output split into `internal_notes`, `extracted_data`, `planned_actions`, `group_reply`, and `confidence`/`warnings`.
- Hybrid Autonomy Policy Engine (`auto_approved` vs `needs_approval` vs `silent_ignore`).
- Human-like Group Responder: typing indicator, delayed *"working on it"* ack for slow/pending tasks, clean quoted final reply, zero internal log leakage.
- Unit tests for triage, policy rules, prompt-injection guardrails, and responder timing.

### PR #4 (`feat/private-web-control-center`) — Private Web Control Center (LAN + Tailscale)
- Token/PIN-authenticated local web server (`HOST=0.0.0.0` or Tailscale interface, configurable port).
- **5 focused views:**
  1. **Setup & Preflight Wizard:** Live checks for Claude Code CLI (with guided install + `claude login` flow if missing), Whisper/`ffmpeg`, live WhatsApp QR code, and clickable single-group picker.
  2. **Approval Inbox:** Inline PDF/image/voice-transcript preview, extracted fields & planned actions, warning badge if `[Owner]` already replied in the group, editable drafted reply, and **Approve & Send / Approve Silently / Reject**.
  3. **Private Activity & Group Memory:** Real-time SSE log viewer (tool calls, transcripts, errors — never shown in WhatsApp) + searchable group timeline.
  4. **Integrations & Rules:** Manage `.mcp.json` (ready for Stripe, Google Workspace, etc.), CLI permissions, auto-approve thresholds, and self-chat toggle.
  5. **Records & Export:** Filterable document/task ledger + 1-click `.xlsx` and `.csv` download.
- API & exporter unit tests.

### PR #5 (`feat/memory-and-self-improvement`) — 3-Layer Memory & Owner-Grounded Self-Improvement
- Automatic `before -> after` diff capture whenever you edit/reject an approval card.
- Automatic detection of authoritative `[Owner]` corrections/rules posted in the group + **"Teach Agent"** form in the Web UI.
- On-demand & scheduled **Reflection Runner** that proposes concrete diffs to `agent-workspace/memory/*.md` and `.claude/skills/*/SKILL.md` (or drafts brand-new skills for repeated workflows).
- **Skills & Learning Web Tab:** Browse/edit skills & memory files, review proposed upgrades side-by-side, **1-click Accept / Dismiss**, and **Versioned Rollback**.
- Unit tests for diff capture, Owner-only learning isolation, and rollback snapshots.

### PR #6 (`feat/linux-systemd-and-deploy`) — Linux Server Hardening & 24/7 Operations
- `scripts/install-linux.sh` — interactive distro-agnostic setup (checks Node, Claude CLI, `ffmpeg`, Whisper, creates `.env`).
- `scripts/install-systemd.sh` — generates and enables `agent-bond.service` under `systemd --user` + `loginctl enable-linger` so it starts on boot without desktop login.
- `scripts/deploy.sh` — safe one-command update from `main` on the laptop server.
- Lid-close server configuration guide (`systemd-logind`) and Tailscale private access setup.

### Future Plug-in PRs (After Core v1 Is Live)
- **`feat/mcp-google-workspace`:** Connect Google Sheets / Drive / Gmail MCP + `google-workspace/SKILL.md` (auto-log to Sheets & upload PDFs to Drive; require approval before sending external emails).
- **`feat/mcp-stripe`:** Connect Stripe MCP/CLI + `stripe-ops/SKILL.md` (auto-read invoice/payment status; always require approval for charges, refunds, or payment links).

---

## 5. Verification & Quality Bar for Every PR

Before any PR is opened via `gh pr create`:
- `npm run typecheck` passes with zero errors.
- `npm test` passes (all new & existing Vitest suites green).
- `npm run build` succeeds cleanly.
- No secrets, auth tokens, or `data/` files staged (`git status` verified).
- GitHub Actions Linux CI check passes on the PR before merging.

---

## 6. Next Step

Once you approve this plan:
1. I will initialize git, set up `main` on `https://github.com/anushnani194-creator/agent-bond`, push Phase 0 (bootstrap + `PLAN.md` + CI + `agent-workspace/` templates), and create the tracked GitHub Issues for Phases 1–6.
2. Then we immediately open **PR #1 (`feat/preflight-and-storage`)** and walk through each phase cleanly via PRs.
