# Agent Bond v2 — Master Product & Architecture Plan

**Repository:** https://github.com/anushnani194-creator/agent-bond  
**Runtime:** 24/7 Distro-Agnostic Linux Laptop Server (`systemd --user`, Arch/Omarchy, Ubuntu/Debian, Fedora)  
**Primary AI Engine:** Official Claude Code CLI (`claude -p`) on Claude Pro via T3-inspired Provider Adapter (+ optional fallback slot)  
**Frontend:** Modular React + Vite + Tailwind Private Control Center (Dark default + Light toggle, Desktop Sidebar + Mobile Bottom Bar over LAN & Tailscale), served from the same single Node process  

---

## Locked-In v2 Capabilities

1. **Auto-Synced Multi-Group & People Directory (+ Live Sync Button)**
   - Right after WhatsApp QR authentication, Baileys automatically syncs all WhatsApp groups, group members, and WhatsApp contacts into SQLite.
   - All groups start **Inactive** by default — you simply click **`Activate`** on the groups Agent Bond should serve.
   - Dedicated **`Sync Groups & Contacts`** button reloads newly joined/created groups and new members on demand without touching existing group settings.
   - **Strict per-group isolation** (messages, FTS5 search, documents, memory) — zero cross-group leakage — while private Owner `/ask` can query across all activated groups.
   - Global defaults + **per-group overrides** (custom `@handle`, tone, enabled skills, working hours, 3-tier permission rules, optional signature, retention days).

2. **Mention-Only Default Group Replies + Silent Sync**
   - Silent Sync records all messages in activated groups (and locally pre-downloads/transcribes voice notes during Sleep/Pause with **0 Claude calls & 0 replies**).
   - Default trigger mode per group: **`Mention-Only`** — Agent Bond stays **100% silent** unless someone natively `@mentions` you (or configured alias like `@bond`) OR swipe-replies directly to your message.
   - Optional per-group toggle for **`All Work Messages`** (e.g., dedicated invoice drop-box groups).
   - **~6-second message-burst debounce** bundles rapid consecutive WhatsApp messages from the same sender into one smart Claude turn.
   - Normal Owner messages in any group stay silent in memory; starting explicitly with **`!bond ...`** summons Agent Bond on demand inside that group.

3. **Owner `@Group` & One-Time `@username` Remote Commands (Web UI + Self-Chat)**
   - **`@Group Name respond to them on what they said`** → reads that exact group's isolated timeline/media/voice notes and replies cleanly ONLY to that group.
   - **`@Group Name tell them ...` / `exact: ...`** → composes & sends directly ONLY to that matched activated group.
   - **`@username <task>` (One-Time Outbound DM Access):** Mints a single-use grant to send ONE outbound DM to any synced contact/group member, consumes & revokes the grant immediately, logs to the One-Time DM Audit Log, and keeps **all inbound DMs 100% blocked forever**.
   - **Zero guessing on ambiguity** — ambiguous `@handle` matches always ask you to pick #1 or #2.

4. **1-Button Master Kill Switch ("Live, But Not Working")**
   - Top-bar Master **Active / Paused** switch + per-group Pause toggles + Self-Chat `/pause` & `/resume`.
   - Clicking Pause keeps the server, Web UI, and WhatsApp session 100% live, **immediately blocks** any in-flight WhatsApp reply from sending, and blocks scheduled jobs.
   - Silent Sync stays ON by default (0 Claude calls, 0 replies) with an optional **Strict Blackout Pause** toggle.

5. **Working Hours, Sleep Silence & "While You Slept" Inbox**
   - Global timezone-aware Working Hours (days of week + start/end) + optional per-group overrides.
   - **100% silent** in WhatsApp while sleeping (no robotic offline auto-replies).
   - Overnight/offline messages land pre-transcribed in **"While You Slept"** so you tap `Run`, `Run All`, or `Dismiss` in the morning.

6. **3-Tier Task Permission Matrix (`AUTO` / `ASK ME` / `RESTRICTED`)**
   - Defined by **both** Tool/Skill rules (hard-enforced in code) AND Topic/Keyword rules (globally + per-group overrides).
   - `AUTO`: handles & replies naturally without asking.
   - `ASK ME`: pauses in Approval Inbox (with editable reply, attachment preview, Owner-replied badge, 24h gentle reminder, and blurry/vague clarification drafts).
   - `RESTRICTED`: hard-blocked — stays **100% silent** in the group + logs & alerts Owner privately.

7. **Persistent Scheduler + Daily Owner Digest**
   - Visual presets (`Once`, `Daily`, `Weekly`, `Monthly`) + custom Cron + **`Run Now`** trigger.
   - Per-job **Direct Send** vs **Approval First**, plus `"Run even during sleep"` toggle (Manual Pause always blocks).
   - Optional **Daily Owner Digest** on Web Home + evening Self-Chat summary.

8. **Automatic Web App ↔ WhatsApp Self-Chat Smart Hand-Off**
   - **Web App open & visible** (heartbeat/SSE) → Self-Chat automatically **INACTIVE** (zero duplicate pings).
   - **Web App closed / idle (~45s)** → Self-Chat automatically **ACTIVE**.
   - 3-way UI override (`Auto Hand-Off` / `Force Self-Chat` / `Web Only`) + **`/takeover`** from phone.
   - Full `/` Self-Chat command set (`/ask`, `/status`, `/pause`, `/resume`, `/groups`, `/pending`, `/overnight`, `/jobs`, `/runjob`, `/teach`, `/takeover`, `/web`, `/help`, plus `@group`, `@username`, `ok`/`silent`/`no <id>`).

9. **Beautiful, Simpler React + Vite Control Center (6 Calm Screens)**
   - **Home**, **Groups & People**, **Rules & Hours**, **Schedules**, **Brain** (Learning, Skills, Memory, Integrations), and **Records & System**.
   - Everything configurable through the UI — zero `.env` editing after first install.

---

## v2 PR Roadmap
- **PR #13 (Issue #13):** `PLAN_V2.md` & Multi-Group / Contacts / 3-Tier / Scheduler / Overnight / One-Time DM SQLite Schema
- **PR #14 (Issue #14):** Control Plane (Kill Switch, Working Hours, Smart Hand-Off, 3-Tier Policy Engine, `@Group`/`@User` Resolver, Provider Adapter + Rate-Limit Recovery, WhatsApp Chat `.txt` Import)
- **PR #15 (Issue #15):** Multi-Group Baileys Auto-Sync + Sync Button, Mention-Only Gate, 6s Debouncer, One-Time DM Grants, Persistent Scheduler + Daily Digest, Full Self-Chat Command Center
- **PR #16 (Issue #16):** Modular React + Vite + Tailwind Private Control Center (6 Calm Screens, Dark/Light, Mobile + Desktop, Live `@` Autocomplete)
- **PR #17 (Issue #17):** 16-Scenario End-to-End Real-World v2 Simulation Suite & Full Linux CI Verification
