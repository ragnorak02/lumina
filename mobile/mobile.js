/* ============================================================
   LUMINA — Mobile Companion Client
   Multi-tab monitoring: Games, Agents, Tasks, Pipeline, Assets
   SSE-based real-time updates + input injection.
   ============================================================ */

(function () {
  'use strict';

  /* ---- State ---- */
  var agents = [];
  var tasks = [];
  var games = [];
  var pipelineStats = null;
  var pipelineAssets = [];
  var pipelineFilter = null;
  var assets3d = [];
  var eventSource = null;
  var currentTab = 'games';
  var inputModalPid = null;

  /* ---- Cache ---- */
  var _cache = {};
  function cachedFetch(path, ttlMs) {
    var now = Date.now();
    if (_cache[path] && _cache[path].expiry > now) {
      return Promise.resolve(_cache[path].data);
    }
    return apiFetch(path).then(function (data) {
      _cache[path] = { data: data, expiry: now + ttlMs };
      return data;
    });
  }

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

  function healthColor(status) {
    if (status === 'pass' || status === 'passing') return '#22c55e';
    if (status === 'warning' || status === 'partial') return '#eab308';
    if (status === 'fail' || status === 'failing') return '#ef4444';
    return '#8b949e';
  }

  function completionColor(pct) {
    if (pct >= 80) return '#22c55e';
    if (pct >= 40) return '#eab308';
    if (pct > 0) return '#f0883e';
    return '#8b949e';
  }

  /* ============================================================
     RENDER — Games View
     ============================================================ */
  function renderGames() {
    var container = document.getElementById('games-view');
    if (!games || games.length === 0) {
      container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">&#127918;</div><div class="empty-state-text">No games detected</div></div>';
      return;
    }
    var html = '';
    for (var i = 0; i < games.length; i++) {
      var g = games[i];
      var pct = g.completion || 0;
      var color = g.color || '#d4af37';
      html += '<div class="game-card" style="border-left-color:' + color + '">';
      html += '<div class="game-card-header">';
      html += '<span class="game-icon">' + (g.icon || '&#127918;') + '</span>';
      html += '<span class="game-name">' + escapeHtml(g.name) + '</span>';
      if (g.phase) html += '<span class="game-phase">' + escapeHtml(g.phase) + '</span>';
      html += '</div>';

      /* Completion bar */
      html += '<div class="game-bar"><div class="game-bar-fill" style="width:' + pct + '%;background:' + completionColor(pct) + '"></div></div>';
      html += '<div class="game-meta">';
      html += '<span>' + pct + '%</span>';
      if (g.engine) html += '<span class="game-engine">' + escapeHtml(g.engine) + '</span>';
      html += '<span class="game-health-dot" style="background:' + healthColor(g.testStatus) + '" title="Test status"></span>';
      if (g.complianceScore != null) html += '<span>' + g.complianceScore + '/' + (g.complianceTotal || 8) + '</span>';
      if (g.daysSinceUpdate != null) html += '<span>' + g.daysSinceUpdate + 'd ago</span>';
      html += '</div>';

      if (g.currentGoal) html += '<div class="game-goal">' + escapeHtml(g.currentGoal) + '</div>';
      if (g.workMode) html += '<div class="game-workmode">' + escapeHtml(g.workMode) + '</div>';

      html += '<div class="game-actions">';
      html += '<button class="btn btn-primary btn-sm" onclick="window._launchClaude(\'' + escapeHtml(g.id) + '\')">Launch Claude</button>';
      html += '</div>';
      html += '</div>';
    }
    container.innerHTML = html;
  }

  window._launchClaude = function (gameId) {
    apiFetch('/games/' + gameId + '/launch-claude', { method: 'POST' }).then(function (r) {
      if (r.status === 'launched') alert('Claude Code launched for ' + gameId);
      else alert('Error: ' + (r.error || 'unknown'));
    }).catch(function () { alert('Failed to reach server'); });
  };

  /* ============================================================
     RENDER — Agents View
     ============================================================ */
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
      if (isAttention) html += '<button class="btn btn-primary" onclick="window._openInput(' + a.pid + ')">Respond</button>';
      html += '<button class="btn btn-sm" onclick="window._openInput(' + a.pid + ')">Send Input</button>';
      html += '</div></div>';
    }
    container.innerHTML = html;
  }

  /* ============================================================
     RENDER — Tasks View
     ============================================================ */
  var AGENT_TYPES = {
    claude: { color: 'rgba(188,140,255,0.3)', text: '#bc8cff' },
    hunyuan: { color: 'rgba(0,212,255,0.3)', text: '#00d4ff' },
    chatgpt: { color: 'rgba(34,197,94,0.3)', text: '#22c55e' },
    comfyui: { color: 'rgba(240,136,62,0.3)', text: '#f0883e' },
    blender: { color: 'rgba(235,119,52,0.3)', text: '#eb7734' },
    manual: { color: 'rgba(139,148,158,0.3)', text: '#8b949e' },
    other: { color: 'rgba(139,148,158,0.3)', text: '#8b949e' },
  };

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
        var t = items[i];
        var at = AGENT_TYPES[t.agentType] || AGENT_TYPES.other;
        html += '<div class="task-card">';
        if (t.agentType) html += '<span class="task-type-badge" style="background:' + at.color + ';color:' + at.text + '">' + (t.agentType || '').toUpperCase() + '</span>';
        html += '<div class="task-title">' + escapeHtml(t.title) + '</div>';
        if (t.description) html += '<div class="task-desc">' + escapeHtml(t.description) + '</div>';
        html += '</div>';
      }
      if (items.length === 0) {
        html += '<div class="task-card" style="text-align:center;color:var(--text-dim);font-size:12px;">No tasks</div>';
      }
      html += '</div>';
    }
    container.innerHTML = html;
  }

  /* ============================================================
     RENDER — Pipeline View
     ============================================================ */
  var STAGES = [
    { id: 'concept', label: 'Concept', color: '#a78bfa' },
    { id: 'curated', label: 'Curated', color: '#c084fc' },
    { id: 'queued', label: 'Queued', color: '#eab308' },
    { id: 'converting', label: 'Converting', color: '#f97316' },
    { id: 'raw', label: 'Raw', color: '#ef4444' },
    { id: 'modeling', label: 'Modeling', color: '#00d4ff' },
    { id: 'rigging', label: 'Rigging', color: '#06b6d4' },
    { id: 'review', label: 'Review', color: '#d4af37' },
    { id: 'approved', label: 'Approved', color: '#22c55e' },
    { id: 'synced', label: 'Synced', color: '#10b981' },
  ];

  function renderPipeline() {
    var container = document.getElementById('pipeline-view');
    if (!pipelineStats) {
      container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">&#9881;</div><div class="empty-state-text">Loading pipeline data...</div></div>';
      return;
    }
    var counts = pipelineStats.counts || {};
    var html = '<div class="pipeline-stages">';
    for (var i = 0; i < STAGES.length; i++) {
      var st = STAGES[i];
      var count = counts[st.id] || 0;
      var isActive = pipelineFilter === st.id;
      html += '<button class="pipeline-chip' + (isActive ? ' active' : '') + (count === 0 ? ' dim' : '') + '" style="--chip-color:' + st.color + '" data-stage="' + st.id + '">';
      html += '<span class="pipeline-chip-count">' + count + '</span>';
      html += '<span class="pipeline-chip-label">' + st.label + '</span>';
      html += '</button>';
    }
    html += '</div>';

    /* Asset list if a stage is selected */
    if (pipelineFilter && pipelineAssets.length > 0) {
      html += '<div class="pipeline-list">';
      for (var j = 0; j < pipelineAssets.length; j++) {
        var a = pipelineAssets[j];
        html += '<div class="pipeline-asset">';
        html += '<span class="pipeline-asset-name">' + escapeHtml(a.name) + '</span>';
        if (a.category) html += '<span class="pipeline-asset-cat">' + escapeHtml(a.category) + '</span>';
        if (a.targetGame) html += '<span class="pipeline-asset-game">' + escapeHtml(a.targetGame) + '</span>';
        html += '</div>';
      }
      html += '</div>';
    } else if (pipelineFilter) {
      html += '<div style="text-align:center;color:var(--text-dim);padding:20px;font-size:13px;">No assets in this stage</div>';
    }

    container.innerHTML = html;

    /* Wire stage chip clicks */
    var chips = container.querySelectorAll('.pipeline-chip');
    for (var c = 0; c < chips.length; c++) {
      chips[c].addEventListener('click', function () {
        var stage = this.getAttribute('data-stage');
        pipelineFilter = pipelineFilter === stage ? null : stage;
        if (pipelineFilter) {
          apiFetch('/pipeline?stage=' + pipelineFilter).then(function (data) {
            pipelineAssets = Array.isArray(data) ? data : [];
            renderPipeline();
          });
        } else {
          pipelineAssets = [];
          renderPipeline();
        }
      });
    }
  }

  /* ============================================================
     RENDER — Assets View
     ============================================================ */
  function renderAssets() {
    var container = document.getElementById('assets-view');
    if (!assets3d || assets3d.length === 0) {
      container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">&#128230;</div><div class="empty-state-text">No 3D assets found</div></div>';
      return;
    }
    var html = '<div class="assets-summary">Total 3D Models: <strong>' + assets3d.length + '</strong></div>';
    html += '<div class="assets-list">';
    for (var i = 0; i < assets3d.length; i++) {
      var a = assets3d[i];
      var name = a.displayName || a.fileName || a.name || 'Unknown';
      var ext = (a.fileType || a.ext || '').toUpperCase();
      html += '<div class="asset-card">';
      /* Preview thumbnail if available */
      if (a.previewPath) {
        html += '<img class="asset-thumb" src="/api/file?path=' + encodeURIComponent(a.previewPath) + '" alt="" onerror="this.style.display=\'none\'">';
      }
      html += '<div class="asset-info">';
      html += '<span class="asset-name">' + escapeHtml(name) + '</span>';
      html += '<div class="asset-meta">';
      if (ext) html += '<span class="asset-format">' + ext + '</span>';
      if (a.category && a.category !== 'Uncategorized') html += '<span class="asset-cat">' + escapeHtml(a.category) + '</span>';
      if (a.fileSize) html += '<span class="asset-size">' + formatSize(a.fileSize) + '</span>';
      html += '</div></div></div>';
    }
    html += '</div>';
    container.innerHTML = html;
  }

  function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes > 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes > 1024) return Math.round(bytes / 1024) + ' KB';
    return bytes + ' B';
  }

  /* ============================================================
     STATUS BAR — Context-sensitive
     ============================================================ */
  function updateStats() {
    var v1 = document.getElementById('stat-1');
    var l1 = document.getElementById('stat-1-label');
    var v2 = document.getElementById('stat-2');
    var l2 = document.getElementById('stat-2-label');
    var v3 = document.getElementById('stat-3');
    var l3 = document.getElementById('stat-3-label');

    if (currentTab === 'games') {
      var activeGames = games.filter(function (g) { return g.status !== 'placeholder'; }).length;
      var avgComp = games.length > 0 ? Math.round(games.reduce(function (s, g) { return s + (g.completion || 0); }, 0) / games.length) : 0;
      v1.textContent = games.length; l1.textContent = 'Games';
      v2.textContent = activeGames; l2.textContent = 'Active';
      v3.textContent = avgComp + '%'; l3.textContent = 'Avg';
    } else if (currentTab === 'agents') {
      var active = agents.filter(function (a) { return a.status === 'active'; }).length;
      var totalTokens = agents.reduce(function (s, a) { return s + (a.tokens || 0); }, 0);
      var attention = agents.filter(function (a) { return a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission'; }).length;
      v1.textContent = active; l1.textContent = 'Active';
      v2.textContent = formatTokens(totalTokens); l2.textContent = 'Tokens';
      v3.textContent = attention; l3.textContent = 'Attention';
    } else if (currentTab === 'tasks') {
      var queued = tasks.filter(function (t) { return t.status === 'queued'; }).length;
      var inProg = tasks.filter(function (t) { return t.status === 'in_progress'; }).length;
      var done = tasks.filter(function (t) { return t.status === 'done'; }).length;
      v1.textContent = tasks.length; l1.textContent = 'Total';
      v2.textContent = inProg; l2.textContent = 'Active';
      v3.textContent = done; l3.textContent = 'Done';
    } else if (currentTab === 'pipeline') {
      var total = pipelineStats ? (pipelineStats.total || 0) : 0;
      var inReview = pipelineStats && pipelineStats.counts ? (pipelineStats.counts.review || 0) : 0;
      var synced = pipelineStats && pipelineStats.counts ? (pipelineStats.counts.synced || 0) : 0;
      v1.textContent = total; l1.textContent = 'Total';
      v2.textContent = inReview; l2.textContent = 'Review';
      v3.textContent = synced; l3.textContent = 'Synced';
    } else if (currentTab === 'assets') {
      v1.textContent = assets3d.length; l1.textContent = '3D Models';
      v2.textContent = '0'; l2.textContent = 'Audio';
      v3.textContent = '0'; l3.textContent = 'New';
    }
  }

  /* ============================================================
     TAB SWITCHING & DATA LOADING
     ============================================================ */
  var TAB_SUBTITLES = {
    games: 'Studio',
    agents: 'Claude Count',
    tasks: 'Task Board',
    pipeline: 'Asset Pipeline',
    assets: 'Assets',
  };

  function switchTab(tab) {
    currentTab = tab;
    document.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
    var activeBtn = document.querySelector('.tab[data-tab="' + tab + '"]');
    if (activeBtn) {
      activeBtn.classList.add('active');
      activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
    document.querySelectorAll('.view').forEach(function (v) { v.classList.remove('active'); });
    var view = document.getElementById(tab + '-view');
    if (view) view.classList.add('active');
    document.getElementById('header-subtitle').textContent = TAB_SUBTITLES[tab] || '';
    loadTabData(tab);
  }

  function loadTabData(tab) {
    if (tab === 'games') {
      cachedFetch('/games', 30000).then(function (data) {
        if (Array.isArray(data)) { games = data; renderGames(); updateStats(); }
      }).catch(function () {});
    } else if (tab === 'agents') {
      renderAgents();
      updateStats();
    } else if (tab === 'tasks') {
      apiFetch('/tasks').then(function (data) {
        if (Array.isArray(data)) { tasks = data; renderTasks(); updateStats(); }
      }).catch(function () {});
    } else if (tab === 'pipeline') {
      cachedFetch('/pipeline/stats', 15000).then(function (data) {
        if (data && !data.error) { pipelineStats = data; renderPipeline(); updateStats(); }
      }).catch(function () {});
    } else if (tab === 'assets') {
      cachedFetch('/assets/3d', 60000).then(function (data) {
        if (Array.isArray(data)) { assets3d = data; renderAssets(); updateStats(); }
        else if (data && data.assets) { assets3d = data.assets; renderAssets(); updateStats(); }
      }).catch(function () {});
    }
  }

  /* ============================================================
     INPUT MODAL
     ============================================================ */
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
    }).then(function (response) {
      if (response && response.ok === false) {
        alert('Failed to send input: ' + (response.error || 'unknown error'));
      } else {
        document.getElementById('input-modal').classList.add('hidden');
        inputModalPid = null;
      }
    }).catch(function (err) {
      alert('Network error: ' + (err.message || err));
    });
  }

  /* ============================================================
     SSE CONNECTION
     ============================================================ */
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
        if (data.agents) {
          agents = data.agents;
          if (currentTab === 'agents') { renderAgents(); updateStats(); }
        }
      } catch {}
    });

    eventSource.onerror = function () {
      statusEl.className = 'disconnected';
      statusEl.textContent = 'Disconnected — Reconnecting...';
    };
  }

  /* ============================================================
     INITIALIZATION
     ============================================================ */
  document.addEventListener('DOMContentLoaded', function () {
    /* Tab switching */
    var tabBtns = document.querySelectorAll('.tab');
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].addEventListener('click', function () {
        switchTab(this.getAttribute('data-tab'));
      });
    }

    /* Modal events */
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

    /* Load initial data */
    apiFetch('/agents').then(function (data) {
      if (Array.isArray(data)) agents = data;
    }).catch(function () {});

    apiFetch('/tasks').then(function (data) {
      if (Array.isArray(data)) tasks = data;
    }).catch(function () {});

    /* Load games tab (default) */
    switchTab('games');

    /* Connect SSE */
    connectSSE();
  });
})();
