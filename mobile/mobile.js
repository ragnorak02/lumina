/* ============================================================
   LUMINA Claude Count — Mobile Companion Client
   SSE-based real-time agent monitoring + quick input.
   ============================================================ */

(function () {
  'use strict';

  var agents = [];
  var tasks = [];
  var eventSource = null;
  var currentTab = 'agents';
  var inputModalPid = null;

  /* ---- Token from URL query param ---- */
  var urlParams = new URLSearchParams(window.location.search);
  var TOKEN = urlParams.get('token') || '';

  /* ---- API helpers ---- */
  function apiFetch(path, opts) {
    var options = opts || {};
    options.headers = options.headers || {};
    options.headers['Authorization'] = 'Bearer ' + TOKEN;
    if (options.body && typeof options.body === 'object') {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    return fetch('/api' + path, options).then(function (r) { return r.json(); });
  }

  function formatTokens(n) {
    if (!n) return '0';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return Math.round(n / 1000) + 'K';
    return String(n);
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function getAttentionLabel(state) {
    switch (state) {
      case 'waiting_input': return 'Needs Input';
      case 'waiting_permission': return 'Needs Approval';
      case 'running': return 'Running';
      case 'inactive': return 'Idle';
      case 'stalled': return 'Stalled';
      case 'ended': return 'Ended';
      default: return state || 'Unknown';
    }
  }

  function contextColor(pct) {
    if (pct < 50) return '#22c55e';
    if (pct < 80) return '#eab308';
    return '#ef4444';
  }

  /* ---- Rendering ---- */
  function renderAgents() {
    var container = document.getElementById('agents-view');
    if (agents.length === 0) {
      container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">&#9670;</div><div class="empty-state-text">No Claude agents detected</div></div>';
      return;
    }

    var html = '';
    for (var i = 0; i < agents.length; i++) {
      var a = agents[i];
      var pct = a.contextMax ? Math.round((a.tokens / a.contextMax) * 100) : 0;
      var isAttention = a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission';
      html += '<div class="agent-card' + (isAttention ? ' attention' : '') + '" data-pid="' + a.pid + '">';
      html += '<div class="agent-card-header">';
      html += '<span class="agent-name">' + escapeHtml(a.name || 'Unknown') + '</span>';
      html += '<span class="agent-status ' + (a.attentionState || a.status) + '"><span class="status-dot ' + (a.attentionState || a.status) + '"></span> ' + getAttentionLabel(a.attentionState) + '</span>';
      html += '</div>';
      if (a.model) html += '<div class="agent-model">' + escapeHtml(a.model) + '</div>';
      if (a.lastOutput) html += '<div class="agent-output">' + escapeHtml(a.lastOutput) + '</div>';
      html += '<div class="agent-context"><div class="agent-context-fill" style="width:' + pct + '%;background:' + contextColor(pct) + '"></div></div>';
      html += '<div class="agent-tokens"><span>' + formatTokens(a.tokens) + ' used</span><span>' + pct + '% context</span></div>';

      html += '<div class="agent-actions">';
      if (isAttention) {
        html += '<button class="btn btn-primary" onclick="window._openInput(' + a.pid + ')">Respond</button>';
      }
      html += '<button class="btn btn-sm" onclick="window._openInput(' + a.pid + ')">Send Input</button>';
      html += '</div>';
      html += '</div>';
    }
    container.innerHTML = html;
  }

  function renderTasks() {
    var container = document.getElementById('tasks-view');
    var sections = [
      { key: 'queued', label: 'Queued', color: '#8b949e' },
      { key: 'in_progress', label: 'In Progress', color: '#f0883e' },
      { key: 'done', label: 'Done', color: '#3fb950' },
      { key: 'failed', label: 'Failed', color: '#f85149' },
    ];

    var html = '';
    for (var s = 0; s < sections.length; s++) {
      var sec = sections[s];
      var items = tasks.filter(function (t) { return t.status === sec.key; });
      html += '<div class="task-section">';
      html += '<div class="task-section-header">';
      html += '<span class="task-section-title" style="color:' + sec.color + '">' + sec.label + '</span>';
      html += '<span class="task-section-count">' + items.length + '</span>';
      html += '</div>';
      for (var i = 0; i < items.length; i++) {
        html += '<div class="task-card">';
        html += '<div class="task-title">' + escapeHtml(items[i].title) + '</div>';
        if (items[i].description) html += '<div class="task-desc">' + escapeHtml(items[i].description) + '</div>';
        html += '</div>';
      }
      if (items.length === 0) {
        html += '<div class="task-card" style="text-align:center;color:var(--text-dim);font-size:12px;">No tasks</div>';
      }
      html += '</div>';
    }
    container.innerHTML = html;
  }

  function updateStats() {
    var active = agents.filter(function (a) { return a.status === 'active'; }).length;
    var totalTokens = agents.reduce(function (sum, a) { return sum + (a.tokens || 0); }, 0);
    var attention = agents.filter(function (a) { return a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission'; }).length;

    document.getElementById('stat-active').textContent = active;
    document.getElementById('stat-tokens').textContent = formatTokens(totalTokens);
    document.getElementById('stat-attention').textContent = attention;
  }

  function render() {
    updateStats();
    if (currentTab === 'agents') renderAgents();
    else renderTasks();
  }

  /* ---- Input Modal ---- */
  window._openInput = function (pid) {
    inputModalPid = pid;
    var agent = agents.find(function (a) { return a.pid === pid; });
    var modal = document.getElementById('input-modal');
    var titleEl = document.getElementById('modal-title');
    var questionEl = document.getElementById('modal-question');
    var optionsEl = document.getElementById('modal-options');
    var inputEl = document.getElementById('modal-input');

    titleEl.textContent = 'Send to ' + (agent ? agent.name : 'PID ' + pid);
    inputEl.value = '';

    if (agent && agent.promptInfo && agent.promptInfo.type === 'ask_user') {
      questionEl.textContent = agent.promptInfo.question || '';
      questionEl.style.display = agent.promptInfo.question ? 'block' : 'none';
      var opts = agent.promptInfo.options || [];
      var html = '';
      for (var i = 0; i < opts.length; i++) {
        html += '<button class="modal-option" data-option="' + escapeHtml(opts[i]) + '">' + escapeHtml(opts[i]) + '</button>';
      }
      optionsEl.innerHTML = html;
      optionsEl.style.display = opts.length > 0 ? 'flex' : 'none';
    } else {
      questionEl.style.display = 'none';
      optionsEl.innerHTML = '';
      optionsEl.style.display = 'none';
    }

    modal.classList.remove('hidden');
    inputEl.focus();
  };

  function sendInput(text) {
    if (!inputModalPid || !text) return;
    apiFetch('/agents/' + inputModalPid + '/input', {
      method: 'POST',
      body: { text: text },
    }).then(function () {
      document.getElementById('input-modal').classList.add('hidden');
      inputModalPid = null;
    });
  }

  /* ---- SSE Connection ---- */
  function connectSSE() {
    var statusEl = document.getElementById('connection-status');
    statusEl.className = 'connecting';
    statusEl.textContent = 'Connecting...';

    if (eventSource) { try { eventSource.close(); } catch {} }
    eventSource = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));

    eventSource.onopen = function () {
      statusEl.className = 'connected';
      statusEl.textContent = 'Connected';
    };

    eventSource.addEventListener('agents-updated', function (e) {
      try {
        var data = JSON.parse(e.data);
        if (data.agents) { agents = data.agents; render(); }
      } catch {}
    });

    eventSource.onerror = function () {
      statusEl.className = 'disconnected';
      statusEl.textContent = 'Disconnected — Reconnecting...';
    };
  }

  /* ---- Initialization ---- */
  document.addEventListener('DOMContentLoaded', function () {
    // Tab switching
    var tabBtns = document.querySelectorAll('.tab');
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].addEventListener('click', function () {
        currentTab = this.getAttribute('data-tab');
        document.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
        this.classList.add('active');
        document.querySelectorAll('.view').forEach(function (v) { v.classList.remove('active'); });
        document.getElementById(currentTab + '-view').classList.add('active');
        render();
      });
    }

    // Modal events
    document.getElementById('modal-close').addEventListener('click', function () {
      document.getElementById('input-modal').classList.add('hidden');
    });
    document.getElementById('modal-send').addEventListener('click', function () {
      var text = document.getElementById('modal-input').value.trim();
      if (text) sendInput(text);
    });
    document.getElementById('modal-options').addEventListener('click', function (e) {
      if (e.target.classList.contains('modal-option')) {
        sendInput(e.target.getAttribute('data-option'));
      }
    });

    // Load initial data
    apiFetch('/agents').then(function (data) {
      if (Array.isArray(data)) { agents = data; render(); }
    }).catch(function () {});

    apiFetch('/tasks').then(function (data) {
      if (Array.isArray(data)) { tasks = data; if (currentTab === 'tasks') renderTasks(); }
    }).catch(function () {});

    // Connect SSE
    connectSSE();
  });
})();
