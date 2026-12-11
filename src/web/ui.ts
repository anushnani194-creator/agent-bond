export function renderControlCenterHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Bond — Private Control Center</title>
  <style>
    :root {
      --bg: #0b1120;
      --surface: #111827;
      --card: #1e293b;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg); color: var(--text); line-height: 1.5;
    }
    header {
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 14px 20px; display: flex; align-items: center; justify-content: space-between;
      flex-wrap: wrap; gap: 12px; position: sticky; top: 0; z-index: 20;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 1.05rem; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px;
      border-radius: 999px; font-size: 0.78rem; font-weight: 600; background: var(--card);
      border: 1px solid var(--border);
    }
    .pill.ok { color: var(--ok); border-color: rgba(34,197,94,0.4); }
    .pill.warn { color: var(--warn); border-color: rgba(245,158,11,0.4); }
    .pill.err { color: var(--err); border-color: rgba(239,68,68,0.4); }
    nav {
      display: flex; gap: 6px; padding: 10px 20px; background: var(--surface);
      border-bottom: 1px solid var(--border); overflow-x: auto;
    }
    nav button {
      background: transparent; color: var(--muted); border: 1px solid transparent;
      padding: 8px 14px; border-radius: 8px; cursor: pointer; font-weight: 600;
      white-space: nowrap; font-size: 0.88rem;
    }
    nav button.active { background: var(--card); color: var(--text); border-color: var(--border); }
    main { max-width: 1200px; margin: 0 auto; padding: 20px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
      padding: 18px; margin-bottom: 16px;
    }
    .card h3 { margin: 0 0 10px; font-size: 1rem; }
    .muted { color: var(--muted); font-size: 0.86rem; }
    .btn {
      background: var(--accent); color: #082f49; border: none; border-radius: 8px;
      padding: 8px 14px; font-weight: 600; cursor: pointer; font-size: 0.86rem;
    }
    .btn.secondary { background: var(--card); color: var(--text); border: 1px solid var(--border); }
    .btn.danger { background: var(--err); color: white; }
    .btn.ok { background: var(--ok); color: #052e16; }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    input, textarea, select {
      width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 9px 11px; font: inherit; font-size: 0.9rem;
    }
    textarea { min-height: 82px; resize: vertical; }
    code, pre {
      background: #020617; color: #e2e8f0; border: 1px solid var(--border);
      border-radius: 8px; padding: 8px 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.82rem; overflow-x: auto; display: block;
    }
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .banner-warn {
      background: rgba(245,158,11,0.12); border: 1px solid rgba(245,158,11,0.5);
      color: #fde68a; padding: 10px 12px; border-radius: 8px; margin: 10px 0; font-size: 0.86rem;
    }
    table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    .log-line { font-family: ui-monospace, monospace; font-size: 0.8rem; padding: 5px 0; border-bottom: 1px solid #1e293b; }
    .msg-bubble { padding: 10px 12px; border-radius: 10px; margin-bottom: 8px; border: 1px solid var(--border); }
    .msg-owner { border-left: 3px solid var(--warn); background: rgba(245,158,11,0.06); }
    .msg-agent { border-left: 3px solid var(--accent); background: rgba(56,189,248,0.06); }
    .msg-member { border-left: 3px solid #64748b; background: var(--card); }
    .hidden { display: none !important; }
    #login-screen { max-width: 400px; margin: 90px auto; }
    .diff-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 720px) { .diff-grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div id="login-screen" class="card hidden">
    <h3>Agent Bond — Private Control Center</h3>
    <p class="muted">Enter your local PIN / Web Auth Token to access this Linux server.</p>
    <input id="login-token" type="password" placeholder="Web Auth Token" />
    <div style="margin-top:12px" class="row">
      <button class="btn" onclick="doLogin()">Unlock Control Center</button>
      <span id="login-error" class="muted" style="color:var(--err)"></span>
    </div>
  </div>

  <div id="app" class="hidden">
    <header>
      <div class="brand">
        <span>Agent Bond</span>
        <span id="hdr-wa" class="pill warn">WhatsApp: checking</span>
        <span id="hdr-claude" class="pill warn">Claude CLI: checking</span>
      </div>
      <div class="row">
        <span id="hdr-group" class="muted">Group: unbound</span>
        <button class="btn secondary" onclick="refreshAll()">Refresh</button>
      </div>
    </header>

    <nav>
      <button class="active" data-tab="approvals" onclick="switchTab('approvals')">Approval Inbox <span id="badge-approvals"></span></button>
      <button data-tab="setup" onclick="switchTab('setup')">Setup &amp; Health</button>
      <button data-tab="activity" onclick="switchTab('activity')">Activity &amp; Group Memory</button>
      <button data-tab="learning" onclick="switchTab('learning')">Skills, Memory &amp; Learning <span id="badge-learning"></span></button>
      <button data-tab="integrations" onclick="switchTab('integrations')">Integrations &amp; Rules</button>
      <button data-tab="records" onclick="switchTab('records')">Records &amp; Export</button>
    </nav>

    <main>
      <!-- TAB: APPROVAL INBOX -->
      <section id="tab-approvals">
        <div id="approvals-list"></div>
      </section>

      <!-- TAB: SETUP & HEALTH -->
      <section id="tab-setup" class="hidden">
        <div class="grid">
          <div class="card">
            <h3>System Preflight &amp; Claude Code CLI</h3>
            <div id="preflight-box" class="muted">Loading...</div>
            <div style="margin-top:12px">
              <button class="btn secondary" onclick="recheckPreflight()">Re-check Dependencies</button>
            </div>
          </div>
          <div class="card">
            <h3>WhatsApp Single-Group Binding</h3>
            <p class="muted">Only the 1 selected group is processed. All DMs and other groups are dropped at entry.</p>
            <div id="qr-container" style="margin:12px 0"></div>
            <div class="row" style="margin-bottom:10px">
              <button class="btn secondary" onclick="loadGroups()">Load WhatsApp Groups</button>
            </div>
            <select id="group-select"></select>
            <div style="margin-top:10px" class="row">
              <button class="btn" onclick="bindSelectedGroup()">Bind Single Group</button>
              <span id="group-save-msg" class="muted"></span>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB: ACTIVITY & GROUP MEMORY -->
      <section id="tab-activity" class="hidden">
        <div class="grid">
          <div class="card">
            <h3>Group Rolling Memory (Searchable via FTS5)</h3>
            <div class="row" style="margin-bottom:12px">
              <input id="history-query" placeholder="Search past messages, vendors, voice transcripts..." style="flex:1" />
              <button class="btn secondary" onclick="loadMessages()">Search</button>
            </div>
            <div id="messages-list"></div>
          </div>
          <div class="card">
            <h3>Private Processing Logs (Hidden from WhatsApp)</h3>
            <div id="logs-list" style="max-height:540px;overflow-y:auto"></div>
          </div>
        </div>
      </section>

      <!-- TAB: SKILLS, MEMORY & LEARNING -->
      <section id="tab-learning" class="hidden">
        <div class="card">
          <h3>Teach Agent a New Rule (Owner-Grounded)</h3>
          <div class="row">
            <input id="teach-note" placeholder="e.g. Always categorize Acme Cloud under Infrastructure with 18% GST" style="flex:1" />
            <button class="btn" onclick="teachAgent()">Save Rule</button>
            <button class="btn secondary" onclick="runReflection()">Run Reflection</button>
          </div>
          <p id="teach-msg" class="muted" style="margin:8px 0 0"></p>
        </div>
        <div class="card">
          <h3>Proposed Learning Upgrades (Accept / Dismiss / Rollback)</h3>
          <div id="proposals-list"></div>
        </div>
        <div class="grid">
          <div class="card">
            <h3>Structured Memory Files (memory/*.md)</h3>
            <select id="memory-select" onchange="loadMemoryFile()"></select>
            <textarea id="memory-editor" style="min-height:180px;margin-top:10px"></textarea>
            <div style="margin-top:10px" class="row">
              <button class="btn" onclick="saveMemoryFile()">Save Memory</button>
              <span id="memory-msg" class="muted"></span>
            </div>
          </div>
          <div class="card">
            <h3>Native Claude Code Skills (.claude/skills/*/SKILL.md)</h3>
            <select id="skill-select" onchange="loadSkillFile()"></select>
            <textarea id="skill-editor" style="min-height:180px;margin-top:10px"></textarea>
            <div style="margin-top:10px" class="row">
              <button class="btn" onclick="saveSkillFile()">Save Skill</button>
              <span id="skill-msg" class="muted"></span>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB: INTEGRATIONS & RULES -->
      <section id="tab-integrations" class="hidden">
        <div class="grid">
          <div class="card">
            <h3>Hybrid Autonomy Rules</h3>
            <label class="muted">Auto-approve max amount</label>
            <input id="cfg-max-amount" type="number" />
            <label class="muted" style="display:block;margin-top:10px">Min confidence (0.0 - 1.0)</label>
            <input id="cfg-min-conf" type="number" step="0.05" min="0" max="1" />
            <label class="muted" style="display:block;margin-top:10px">Sensitive tool prefixes (comma-separated)</label>
            <input id="cfg-sensitive" />
            <label style="display:flex;align-items:center;gap:8px;margin-top:12px">
              <input id="cfg-selfchat" type="checkbox" style="width:auto" />
              <span>Enable WhatsApp Self-Chat quick-approve companion</span>
            </label>
            <div style="margin-top:12px" class="row">
              <button class="btn" onclick="saveRules()">Save Rules</button>
              <span id="rules-msg" class="muted"></span>
            </div>
          </div>
          <div class="card">
            <h3>MCP Servers (agent-workspace/.mcp.json)</h3>
            <p class="muted">Plug in Stripe, Google Workspace (Sheets/Drive/Gmail), or custom MCP servers here.</p>
            <textarea id="mcp-editor" style="min-height:220px;font-family:monospace"></textarea>
            <div style="margin-top:10px" class="row">
              <button class="btn" onclick="saveMcp()">Save .mcp.json</button>
              <span id="mcp-msg" class="muted"></span>
            </div>
          </div>
        </div>
      </section>

      <!-- TAB: RECORDS & EXPORT -->
      <section id="tab-records" class="hidden">
        <div class="card">
          <div class="row" style="justify-content:space-between;margin-bottom:12px">
            <h3 style="margin:0">Logged Financial Documents</h3>
            <div class="row">
              <a class="btn" href="/api/export/xlsx">Download Excel (.xlsx)</a>
              <a class="btn secondary" href="/api/export/csv">Download CSV (.csv)</a>
            </div>
          </div>
          <div style="overflow-x:auto">
            <table>
              <thead>
                <tr>
                  <th>ID</th><th>Status</th><th>Vendor</th><th>Invoice #</th>
                  <th>Amount</th><th>Category</th><th>Sender</th><th>Conf</th><th>Date</th>
                </tr>
              </thead>
              <tbody id="docs-tbody"></tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  </div>

  <script>
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    async function api(url, opts = {}) {
      const res = await fetch(url, {
        ...opts,
        headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
        credentials: 'same-origin',
      });
      if (res.status === 401) {
        document.getElementById('app').classList.add('hidden');
        document.getElementById('login-screen').classList.remove('hidden');
        throw new Error('Unauthorized');
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request failed');
      return data;
    }

    async function doLogin() {
      const token = document.getElementById('login-token').value.trim();
      try {
        await api('/api/login', { method: 'POST', body: JSON.stringify({ token }) });
        document.getElementById('login-screen').classList.add('hidden');
        document.getElementById('app').classList.remove('hidden');
        startEvents();
        await refreshAll();
      } catch (e) {
        document.getElementById('login-error').textContent = e.message;
      }
    }

    function switchTab(name) {
      document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
      document.querySelectorAll('main section').forEach((s) => s.classList.toggle('hidden', s.id !== 'tab-' + name));
    }

    async function refreshAll() {
      const status = await api('/api/status');
      renderHeader(status);
      renderPreflight(status);
      await Promise.all([loadApprovals(), loadMessages(), loadLogs(), loadDocuments(), loadRulesAndMcp(), loadLearning()]);
    }

    function renderHeader(st) {
      const wa = document.getElementById('hdr-wa');
      wa.textContent = 'WhatsApp: ' + st.whatsapp.status;
      wa.className = 'pill ' + (st.whatsapp.status === 'connected' ? 'ok' : st.whatsapp.status === 'logged_out' ? 'err' : 'warn');

      const cl = document.getElementById('hdr-claude');
      cl.textContent = 'Claude CLI: ' + st.preflight.claude.status;
      cl.className = 'pill ' + (st.preflight.claude.status === 'ready' ? 'ok' : 'warn');

      document.getElementById('hdr-group').textContent = st.whatsapp.targetGroupJid
        ? 'Group: ' + st.whatsapp.targetGroupJid
        : 'Group: not bound yet';
    }

    function renderPreflight(st) {
      const p = st.preflight;
      const steps = st.setupSteps || [];
      document.getElementById('preflight-box').innerHTML =
        '<p><strong>OS:</strong> ' + esc(p.distro.name) + ' (' + esc(p.distro.packageManager) + ') | <strong>Node:</strong> ' + esc(p.nodeVersion) + '</p>' +
        steps.map((s) =>
          '<div style="margin:8px 0"><strong>' + esc(s.title) + '</strong> ' +
          '<span class="pill ' + (s.status === 'done' ? 'ok' : s.status === 'action_required' ? 'err' : 'warn') + '">' + esc(s.status) + '</span>' +
          '<div class="muted">' + esc(s.description) + '</div>' +
          (s.command ? '<code>' + esc(s.command) + '</code>' : '') + '</div>'
        ).join('');

      const qrBox = document.getElementById('qr-container');
      if (st.whatsapp.qrDataUrl) {
        qrBox.innerHTML = '<p class="muted">Scan with WhatsApp → Linked Devices:</p><img src="' + st.whatsapp.qrDataUrl + '" style="border-radius:8px;max-width:240px" />';
      } else if (st.whatsapp.status === 'connected') {
        qrBox.innerHTML = '<span class="pill ok">Connected as Linked Device</span>';
      } else {
        qrBox.innerHTML = '<span class="muted">WhatsApp status: ' + esc(st.whatsapp.status) + '</span>';
      }
    }

    async function recheckPreflight() {
      await api('/api/preflight/recheck', { method: 'POST' });
      await refreshAll();
    }

    async function loadGroups() {
      const data = await api('/api/groups');
      const sel = document.getElementById('group-select');
      sel.innerHTML = data.groups.length
        ? data.groups.map((g) => '<option value="' + esc(g.jid) + '">' + esc(g.subject) + ' (' + g.participantCount + ' members)</option>').join('')
        : '<option value="">Connect WhatsApp first to list groups</option>';
    }

    async function bindSelectedGroup() {
      const jid = document.getElementById('group-select').value;
      if (!jid) return;
      await api('/api/groups/select', { method: 'POST', body: JSON.stringify({ groupJid: jid }) });
      document.getElementById('group-save-msg').textContent = 'Bound to ' + jid;
      await refreshAll();
    }

    async function loadApprovals() {
      const data = await api('/api/approvals?status=pending');
      const list = data.approvals || [];
      document.getElementById('badge-approvals').textContent = list.length ? '(' + list.length + ')' : '';
      const box = document.getElementById('approvals-list');
      if (!list.length) {
        box.innerHTML = '<div class="card"><p class="muted">No pending approvals. Routine work is being handled automatically.</p></div>';
        return;
      }
      box.innerHTML = list.map((a) => {
        const reasons = JSON.parse(a.reasonsJson || '[]');
        const actions = JSON.parse(a.plannedActionsJson || '[]');
        return '<div class="card">' +
          '<div class="row" style="justify-content:space-between"><h3>Approval #' + a.id + ' — from ' + esc(a.senderName) + '</h3><span class="pill warn">pending</span></div>' +
          '<p class="muted"><strong>Reasons:</strong> ' + esc(reasons.join(' | ')) + '</p>' +
          (a.ownerRepliedInGroup ? '<div class="banner-warn">Heads up: You already sent a manual reply in the WhatsApp group after this message. Consider "Approve Silently" or "Reject" to avoid double-replying.</div>' : '') +
          (actions.length ? '<pre>' + esc(JSON.stringify(actions, null, 2)) + '</pre>' : '') +
          '<div style="margin:8px 0"><a class="muted" target="_blank" href="/api/attachments/' + a.messageId + '">Inspect original attachment (if attached)</a></div>' +
          '<label class="muted">Drafted Human Group Reply (edit before approving if needed):</label>' +
          '<textarea id="reply-' + a.id + '">' + esc(a.draftReply) + '</textarea>' +
          '<input id="note-' + a.id + '" placeholder="Optional note for Agent Bond learning (why you edited or rejected)" style="margin-top:8px" />' +
          '<div class="row" style="margin-top:10px">' +
            '<button class="btn ok" onclick="resolveApproval(' + a.id + ', \'approve_send\')">Approve &amp; Send Reply</button>' +
            '<button class="btn secondary" onclick="resolveApproval(' + a.id + ', \'approve_silent\')">Approve Silently</button>' +
            '<button class="btn danger" onclick="resolveApproval(' + a.id + ', \'reject\')">Reject</button>' +
          '</div></div>';
      }).join('');
    }

    async function resolveApproval(id, action) {
      const editedReply = document.getElementById('reply-' + id).value;
      const ownerNote = document.getElementById('note-' + id).value;
      await api('/api/approvals/' + id + '/resolve', {
        method: 'POST',
        body: JSON.stringify({ action, editedReply, ownerNote }),
      });
      await refreshAll();
    }

    async function loadMessages() {
      const q = document.getElementById('history-query').value.trim();
      const data = await api('/api/messages' + (q ? '?q=' + encodeURIComponent(q) : ''));
      const box = document.getElementById('messages-list');
      if (data.hits) {
        box.innerHTML = data.hits.length
          ? data.hits.map((h) => '<div class="msg-bubble msg-member"><strong>' + esc(h.sender) + '</strong> <span class="muted">(' + esc(h.source) + ' · ' + esc(h.timestamp) + ')</span><div>' + esc(h.snippet) + '</div></div>').join('')
          : '<p class="muted">No matches.</p>';
        return;
      }
      box.innerHTML = (data.messages || []).map((m) =>
        '<div class="msg-bubble msg-' + esc(m.role) + '"><strong>' + esc(m.role === 'owner' ? 'Owner (You)' : m.senderName) + '</strong> <span class="muted">(' + esc(m.mediaType) + ' · ' + esc(m.createdAt) + ')</span>' +
        '<div>' + esc(m.body || '') + (m.transcript ? ' <em>[Voice: ' + esc(m.transcript) + ']</em>' : '') + '</div></div>'
      ).join('') || '<p class="muted">No messages recorded for this group yet.</p>';
    }

    async function loadLogs() {
      const data = await api('/api/logs');
      document.getElementById('logs-list').innerHTML = (data.logs || []).map((l) =>
        '<div class="log-line">[' + esc(l.createdAt) + '] <strong>' + esc(l.level.toUpperCase()) + '</strong> (' + esc(l.category) + ') ' + esc(l.message) + '</div>'
      ).join('');
    }

    async function loadDocuments() {
      const data = await api('/api/documents');
      document.getElementById('docs-tbody').innerHTML = (data.documents || []).map((d) =>
        '<tr><td>' + d.id + '</td><td>' + esc(d.status) + '</td><td>' + esc(d.vendorName || '-') + '</td>' +
        '<td>' + esc(d.invoiceNumber || '-') + '</td><td>' + esc(d.currency) + ' ' + esc(d.totalAmount ?? '-') + '</td>' +
        '<td>' + esc(d.category) + '</td><td>' + esc(d.senderName) + '</td><td>' + Math.round((d.confidence || 0) * 100) + '%</td><td>' + esc(d.invoiceDate || d.createdAt) + '</td></tr>'
      ).join('') || '<tr><td colspan="9" class="muted">No documents logged yet.</td></tr>';
    }

    async function loadRulesAndMcp() {
      const [rules, mcp] = await Promise.all([api('/api/rules'), api('/api/mcp')]);
      document.getElementById('cfg-max-amount').value = rules.autoApproveMaxAmount;
      document.getElementById('cfg-min-conf').value = rules.minAutoApproveConfidence;
      document.getElementById('cfg-sensitive').value = (rules.sensitiveActionPrefixes || []).join(',');
      document.getElementById('cfg-selfchat').checked = Boolean(rules.selfChatApprovalsEnabled);
      document.getElementById('mcp-editor').value = mcp.content || '{}';
    }

    async function saveRules() {
      await api('/api/rules', {
        method: 'POST',
        body: JSON.stringify({
          autoApproveMaxAmount: Number(document.getElementById('cfg-max-amount').value),
          minAutoApproveConfidence: Number(document.getElementById('cfg-min-conf').value),
          sensitiveActionPrefixes: document.getElementById('cfg-sensitive').value,
          selfChatApprovalsEnabled: document.getElementById('cfg-selfchat').checked,
        }),
      });
      document.getElementById('rules-msg').textContent = 'Saved.';
    }

    async function saveMcp() {
      try {
        await api('/api/mcp', {
          method: 'POST',
          body: JSON.stringify({ content: document.getElementById('mcp-editor').value }),
        });
        document.getElementById('mcp-msg').textContent = 'Saved .mcp.json';
      } catch (e) {
        document.getElementById('mcp-msg').textContent = e.message;
      }
    }

    async function loadLearning() {
      const data = await api('/api/learning');
      const proposals = data.proposals || [];
      const pendingCount = proposals.filter((p) => p.status === 'pending').length;
      document.getElementById('badge-learning').textContent = pendingCount ? '(' + pendingCount + ')' : '';

      document.getElementById('proposals-list').innerHTML = proposals.length
        ? proposals.map((p) =>
            '<div class="card"><strong>#' + p.id + ' ' + esc(p.title) + '</strong> <span class="pill">' + esc(p.status) + '</span>' +
            '<div class="muted">' + esc(p.targetPath) + ' — ' + esc(p.rationale) + '</div>' +
            '<div class="diff-grid" style="margin:8px 0"><div><div class="muted">Before</div><pre>' + esc(p.beforeContent) + '</pre></div><div><div class="muted">Proposed</div><pre>' + esc(p.proposedContent) + '</pre></div></div>' +
            '<div class="row">' +
              (p.status === 'pending' ? '<button class="btn ok" onclick="actProposal(' + p.id + ',\'accept\')">Accept</button><button class="btn secondary" onclick="actProposal(' + p.id + ',\'dismiss\')">Dismiss</button>' : '') +
              (p.status === 'accepted' ? '<button class="btn danger" onclick="actProposal(' + p.id + ',\'rollback\')">Rollback</button>' : '') +
            '</div></div>'
          ).join('')
        : '<p class="muted">No learning proposals yet. Edit an approval or teach a rule above, then click Run Reflection.</p>';

      const memSel = document.getElementById('memory-select');
      const skillSel = document.getElementById('skill-select');
      if (!memSel.options.length && data.memoryFiles) {
        memSel.innerHTML = data.memoryFiles.map((f) => '<option value="' + esc(f) + '">' + esc(f) + '</option>').join('');
        if (data.memoryFiles.length) await loadMemoryFile();
      }
      if (!skillSel.options.length && data.skills) {
        skillSel.innerHTML = data.skills.map((s) => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
        if (data.skills.length) await loadSkillFile();
      }
    }

    async function loadMemoryFile() {
      const name = document.getElementById('memory-select').value;
      if (!name) return;
      const d = await api('/api/workspace/file?path=' + encodeURIComponent(name));
      document.getElementById('memory-editor').value = d.content;
    }

    async function saveMemoryFile() {
      const filePath = document.getElementById('memory-select').value;
      await api('/api/workspace/file', {
        method: 'POST',
        body: JSON.stringify({ path: filePath, content: document.getElementById('memory-editor').value }),
      });
      document.getElementById('memory-msg').textContent = 'Saved.';
    }

    async function loadSkillFile() {
      const skill = document.getElementById('skill-select').value;
      if (!skill) return;
      const d = await api('/api/workspace/file?path=' + encodeURIComponent('.claude/skills/' + skill + '/SKILL.md'));
      document.getElementById('skill-editor').value = d.content;
    }

    async function saveSkillFile() {
      const skill = document.getElementById('skill-select').value;
      await api('/api/workspace/file', {
        method: 'POST',
        body: JSON.stringify({ path: '.claude/skills/' + skill + '/SKILL.md', content: document.getElementById('skill-editor').value }),
      });
      document.getElementById('skill-msg').textContent = 'Saved.';
    }

    async function teachAgent() {
      const note = document.getElementById('teach-note').value.trim();
      if (!note) return;
      await api('/api/learning/teach', { method: 'POST', body: JSON.stringify({ note }) });
      document.getElementById('teach-note').value = '';
      document.getElementById('teach-msg').textContent = 'Rule recorded! Click "Run Reflection" to generate a versioned memory/skill upgrade.';
    }

    async function runReflection() {
      const res = await api('/api/learning/reflect', { method: 'POST' });
      document.getElementById('teach-msg').textContent = 'Generated ' + (res.created || 0) + ' proposal(s).';
      await loadLearning();
    }

    async function actProposal(id, action) {
      await api('/api/learning/proposals/' + id + '/' + action, { method: 'POST' });
      await loadLearning();
    }

    function startEvents() {
      const es = new EventSource('/api/events');
      es.onmessage = () => { void loadApprovals(); void loadLogs(); };
    }

    (async () => {
      try {
        await api('/api/status');
        document.getElementById('app').classList.remove('hidden');
        startEvents();
        await refreshAll();
      } catch {
        document.getElementById('login-screen').classList.remove('hidden');
      }
    })();
  </script>
</body>
</html>`;
}
