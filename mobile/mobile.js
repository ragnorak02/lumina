/* ============================================================
   LUMINA — Phone companion client (self-contained; cannot load
   the dashboard's core JS). Tabs: Games, Agents, Tasks, Pipeline,
   Assets. Live agent updates over SSE; input goes to the agent's
   terminal. Token comes from ?token= (QR) or the PIN gate.
   ============================================================ */

(function () {
  'use strict';

  /* ---------- Theme (runs before first paint; script is in <head>) ---------- */
  var THEME_KEY = 'lumina-mobile-theme';
  var darkMq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function storedTheme() { try { return localStorage.getItem(THEME_KEY); } catch (e) { return null; } }
  function effectiveTheme() {
    var t = document.documentElement.getAttribute('data-theme');
    if (t === 'light' || t === 'dark') return t;
    return darkMq && darkMq.matches ? 'dark' : 'light';
  }
  (function applyStoredTheme() {
    var t = storedTheme();
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  })();

  /* ---------- Icons (paths copied from js/core/lumina-core.js) ---------- */
  var CLAUDE_PATH = 'M14.6 12H21.4M14.25 13.3L18.58 15.8M13.3 14.25L16.7 20.14M12 14.6V19.6M10.7 14.25L7.3 20.14M9.75 13.3L5.42 15.8M9.4 12H2.6M9.75 10.7L5.42 8.2M10.7 9.75L7.3 3.86M12 9.4V4.4M13.3 9.75L16.7 3.86M14.25 10.7L18.58 8.2';
  var STROKE = {
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>',
    moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    gamepad: '<path d="M6 8h12a4 4 0 0 1 4 4v3a3 3 0 0 1-5.4 1.8L15 15H9l-1.6 1.8A3 3 0 0 1 2 15v-3a4 4 0 0 1 4-4z"/><path d="M7 11v3M5.5 12.5h3"/>',
    board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v16"/>',
    pipeline: '<circle cx="5" cy="12" r="2.5"/><circle cx="19" cy="6" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M7.5 12h4l5-6M11.5 12l5 6"/>',
    cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    power: '<path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>'
  };
  function icon(name, size, color) {
    size = size || 20;
    if (name === 'claude') {
      return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="' + CLAUDE_PATH + '" fill="none" stroke="' + (color || 'var(--claude)') + '" stroke-width="2.4" stroke-linecap="round"/></svg>';
    }
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (STROKE[name] || STROKE.cube) + '</svg>';
  }

  /* ---------- Helpers ---------- */
  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(v) { return v == null ? '' : String(v).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }
  function $(id) { return document.getElementById(id); }
  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'K';
    return String(n);
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n ? n + ' B' : '';
  }
  function relTime(iso) {
    var t = Date.parse(iso);
    if (!t) return '';
    var s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }
  function safeColor(c) { return /^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : null; }

  function toast(msg, type) {
    var box = $('toasts');
    if (!box) return;
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.setAttribute('role', type === 'bad' ? 'alert' : 'status');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(function () { el.remove(); }, type === 'bad' ? 6000 : 3500);
  }

  function busy(btn, p) {
    if (btn) { btn.classList.add('is-busy'); btn.disabled = true; }
    return p.finally(function () { if (btn) { btn.classList.remove('is-busy'); btn.disabled = false; } });
  }

  /* ---------- Token ---------- */
  var TOKEN_KEY = 'lumina-mobile-token';
  var TOKEN = '';
  (function readToken() {
    var params = new URLSearchParams(location.search);
    var fromUrl = params.get('token');
    if (fromUrl && /^\d{6}$/.test(fromUrl)) {
      TOKEN = fromUrl;
      try { localStorage.setItem(TOKEN_KEY, TOKEN); } catch (e) {}
      // Don't leave the PIN in the address bar / history.
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
    } else {
      try { TOKEN = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { TOKEN = ''; }
    }
  })();
  function setToken(t) {
    TOKEN = t || '';
    try { if (TOKEN) localStorage.setItem(TOKEN_KEY, TOKEN); else localStorage.removeItem(TOKEN_KEY); } catch (e) {}
  }

  /* ---------- API ---------- */
  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: { Authorization: 'Bearer ' + TOKEN }, cache: 'no-store' };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch('/api' + path, init).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        if (r.status === 401) { onUnauthorized(); }
        if (!r.ok) {
          var err = new Error((data && data.error) || ('HTTP ' + r.status));
          err.status = r.status;
          throw err;
        }
        return data;
      });
    }, function () {
      var err = new Error('Can’t reach Lumina — is the PC awake and on the same Wi-Fi?');
      err.status = 0;
      throw err;
    });
  }

  var cache = {};
  function cached(path, ttl, force) {
    var c = cache[path];
    if (!force && c && c.expiry > Date.now()) return Promise.resolve(c.data);
    return api(path).then(function (d) { cache[path] = { data: d, expiry: Date.now() + ttl }; return d; });
  }

  /* ---------- State ---------- */
  var S = {
    tab: 'games',
    games: null, gamesErr: null,
    agents: null, agentsErr: null,
    tasks: null, tasksErr: null,
    stats: null, statsErr: null,
    stage: null, stageAssets: null, stageErr: null,
    assets: null, assetsErr: null
  };
  var inputPid = null;
  var es = null, esRetry = 0, esTimer = null;

  /* ---------- Shared bits ---------- */
  function skeletons(n) {
    var h = '';
    for (var i = 0; i < (n || 3); i++) {
      h += '<div class="card skel-card"><div class="skeleton" style="width:55%;height:18px"></div><div class="skeleton" style="width:90%"></div><div class="skeleton" style="width:70%"></div></div>';
    }
    return h;
  }
  function emptyState(ic, title, text) {
    return '<div class="empty">' + icon(ic, 36) + '<h3>' + esc(title) + '</h3>' + (text ? '<p>' + esc(text) + '</p>' : '') + '</div>';
  }
  function errorState(err, what) {
    return '<div class="empty">' + icon('power', 36) + '<h3>Couldn’t load ' + esc(what) + '</h3><p>' + esc(err && err.message) + '</p>' +
      '<button type="button" class="btn" data-act="retry">' + icon('refresh', 18) + 'Try again</button></div>';
  }
  function statusPill(level, label) { return '<span class="pill ' + level + '"><span class="dot"></span>' + esc(label) + '</span>'; }
  function pctLevel(p) { return p >= 80 ? 'ok' : p >= 40 ? 'warn' : p > 0 ? 'bad' : ''; }

  /* ---------- Games ---------- */
  function testLevel(s) {
    s = String(s || '').toLowerCase();
    if (s === 'green' || s === 'pass' || s === 'passing') return ['ok', 'Tests pass'];
    if (s === 'orange' || s === 'yellow' || s === 'warning' || s === 'partial') return ['warn', 'Tests warn'];
    if (s === 'red' || s === 'fail' || s === 'failing') return ['bad', 'Tests fail'];
    return ['', 'Not run'];
  }
  function renderGames() {
    var el = $('games-view');
    if (S.gamesErr && !S.games) { el.innerHTML = errorState(S.gamesErr, 'games'); return; }
    if (!S.games) { el.innerHTML = skeletons(4); return; }
    if (!S.games.length) { el.innerHTML = emptyState('gamepad', 'No games found', 'Lumina did not detect any game folders.'); return; }
    var h = S.gamesErr ? '<div class="alert">Showing cached data — ' + esc(S.gamesErr.message) + '</div>' : '';
    S.games.forEach(function (g) {
      var pct = Math.max(0, Math.min(100, Math.round(Number(g.completion) || 0)));
      var color = safeColor(g.color);
      var t = testLevel(g.testStatus);
      h += '<article class="card game"' + (color ? ' style="--game-color:' + color + '"' : '') + '>';
      h += '<div class="row"><span class="game-icon" aria-hidden="true">' + esc(g.icon || '🎮') + '</span>' +
        '<div class="title-block"><span class="title">' + esc(g.name || g.id) + '</span>' +
        '<span class="subtitle">' + esc([g.engine, g.phase].filter(Boolean).join(' · ') || '—') + '</span></div></div>';
      h += '<div class="progress-row"><div class="progress ' + pctLevel(pct) + '"><span style="width:' + pct + '%"></span></div><b>' + pct + '%</b></div>';
      h += '<div class="meta"><span><span class="dot ' + t[0] + '"></span>' + t[1] + '</span>';
      if (g.complianceScore != null) h += '<span>Compliance <b>' + esc(g.complianceScore) + '/' + esc(g.complianceTotal || 8) + '</b></span>';
      if (g.daysSinceUpdate != null) h += '<span>Updated <b>' + esc(g.daysSinceUpdate) + 'd</b> ago</span>';
      h += '</div>';
      if (g.currentGoal) h += '<div class="goal"><span>Goal · </span>' + esc(g.currentGoal) + '</div>';
      if (g.workMode) h += '<div class="meta"><span class="pill accent">' + esc(g.workMode) + '</span></div>';
      h += '<div class="actions"><button type="button" class="btn claude" data-act="launch-claude" data-id="' + esc(g.id) + '" data-name="' + esc(g.name || g.id) + '">' + icon('claude', 20) + 'Open Claude on PC</button></div>';
      h += '</article>';
    });
    el.innerHTML = h;
  }
  function loadGames(force) {
    return cached('/games', 30000, force).then(function (d) {
      if (!Array.isArray(d)) throw new Error('Unexpected games response');
      S.games = d; S.gamesErr = null;
    }).catch(function (e) { S.gamesErr = e; }).then(function () { if (S.tab === 'games') { renderGames(); updateStats(); } });
  }

  /* ---------- Agents ---------- */
  var ATTN = {
    waiting_input: ['claude', 'Needs input'],
    waiting_permission: ['warn', 'Needs approval'],
    running: ['ok', 'Running'],
    inactive: ['', 'Idle'],
    stalled: ['bad', 'Stalled'],
    ended: ['', 'Ended'],
    unknown: ['', 'Unknown']
  };
  function needsAttention(a) { return a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission'; }
  function renderAgents() {
    var el = $('agents-view');
    if (S.agentsErr && !S.agents) { el.innerHTML = errorState(S.agentsErr, 'agents'); return; }
    if (!S.agents) { el.innerHTML = skeletons(3); return; }
    if (!S.agents.length) { el.innerHTML = emptyState('claude', 'No Claude agents', 'Start Claude Code on the PC and it will show up here.'); return; }
    var list = S.agents.slice().sort(function (a, b) { return (needsAttention(b) ? 1 : 0) - (needsAttention(a) ? 1 : 0); });
    var h = '';
    list.forEach(function (a) {
      var max = Number(a.contextMax) || 200000;
      var used = Number(a.contextUsed) || 0;
      var pct = Math.max(0, Math.min(100, Math.round((used / max) * 100)));
      var st = ATTN[a.attentionState] || ATTN.unknown;
      var attn = needsAttention(a);
      h += '<article class="card agent' + (attn ? ' attention' : '') + '">';
      h += '<div class="row">' + icon('claude', 22) + '<div class="title-block"><span class="title">' + esc(a.name || 'Unknown') + '</span>' +
        '<span class="subtitle">' + esc([a.model, a.lastActivity ? relTime(a.lastActivity) : ''].filter(Boolean).join(' · ') || 'PID ' + a.pid) + '</span></div>' +
        statusPill(st[0], st[1]) + '</div>';
      if (a.promptInfo && a.promptInfo.type === 'ask_user' && a.promptInfo.question) {
        h += '<div class="agent-prompt">' + esc(a.promptInfo.question) + '</div>';
      } else if (a.promptInfo && a.promptInfo.type === 'tool_permission') {
        h += '<div class="agent-prompt">Wants to use: ' + esc((a.promptInfo.tools || []).join(', ')) + '</div>';
      }
      if (a.lastOutput) h += '<div class="agent-output">' + esc(a.lastOutput) + '</div>';
      h += '<div class="progress-row"><div class="progress ' + (pct >= 80 ? 'bad' : pct >= 50 ? 'warn' : 'ok') + '"><span style="width:' + pct + '%"></span></div><b>' + pct + '%</b></div>';
      h += '<div class="meta"><span>Context <b>' + fmtTokens(used) + '</b> / ' + fmtTokens(max) + '</span><span>Tokens <b>' + fmtTokens(a.tokens) + '</b></span></div>';
      if (a.attentionState !== 'ended') {
        h += '<div class="actions"><button type="button" class="btn ' + (attn ? 'claude' : '') + '" data-act="input" data-pid="' + esc(a.pid) + '">' + icon(attn ? 'claude' : 'chat', 20) + (attn ? 'Respond' : 'Send input') + '</button></div>';
      }
      h += '</article>';
    });
    el.innerHTML = h;
  }
  function loadAgents() {
    return api('/agents').then(function (d) {
      if (!Array.isArray(d)) throw new Error('Unexpected agents response');
      S.agents = d; S.agentsErr = null;
    }).catch(function (e) { S.agentsErr = e; }).then(function () { agentsChanged(); });
  }
  function agentsChanged() {
    var n = (S.agents || []).filter(needsAttention).length;
    var badge = $('agents-badge');
    if (badge) { badge.hidden = !n; badge.textContent = n; }
    if (S.tab === 'agents') { renderAgents(); updateStats(); }
  }

  /* ---------- Tasks ---------- */
  var TASK_SECTIONS = [
    { key: 'queued', label: 'Queued', level: '' },
    { key: 'in_progress', label: 'In progress', level: 'warn' },
    { key: 'done', label: 'Done', level: 'ok' },
    { key: 'failed', label: 'Failed', level: 'bad' }
  ];
  function renderTasks() {
    var el = $('tasks-view');
    if (S.tasksErr && !S.tasks) { el.innerHTML = errorState(S.tasksErr, 'tasks'); return; }
    if (!S.tasks) { el.innerHTML = skeletons(3); return; }
    if (!S.tasks.length) { el.innerHTML = emptyState('board', 'No tasks yet', 'Tasks created on the Kanban board in Lumina appear here.'); return; }
    var h = '';
    TASK_SECTIONS.forEach(function (sec) {
      var items = S.tasks.filter(function (t) { return t.status === sec.key; });
      h += '<div class="section-head"><span class="label">' + esc(sec.label) + '</span>' + statusPill(sec.level, String(items.length)) + '</div>';
      if (!items.length) { h += '<div class="card task-empty">Nothing here</div>'; return; }
      items.forEach(function (t) {
        h += '<div class="card task"><div class="row"><span class="title task-title">' + esc(t.title) + '</span>' +
          (t.agentType ? '<span class="pill' + (t.agentType === 'claude' ? ' claude' : '') + '">' + (t.agentType === 'claude' ? icon('claude', 14) : '') + esc(t.agentType) + '</span>' : '') + '</div>' +
          (t.description ? '<div class="task-desc">' + esc(t.description) + '</div>' : '') + '</div>';
      });
    });
    el.innerHTML = h;
  }
  function loadTasks() {
    return api('/tasks').then(function (d) {
      if (!Array.isArray(d)) throw new Error('Unexpected tasks response');
      S.tasks = d; S.tasksErr = null;
    }).catch(function (e) { S.tasksErr = e; }).then(function () { if (S.tab === 'tasks') { renderTasks(); updateStats(); } });
  }

  /* ---------- Pipeline ---------- */
  var STAGES = [
    { id: 'concept', label: 'Concept', color: '--c-purple' },
    { id: 'curated', label: 'Curated', color: '--c-purple' },
    { id: 'queued', label: 'Queued', color: '--c-gold' },
    { id: 'converting', label: 'Converting', color: '--c-orange' },
    { id: 'raw', label: 'Raw', color: '--c-red' },
    { id: 'modeling', label: 'Modeling', color: '--c-blue' },
    { id: 'rigging', label: 'Rigging', color: '--c-teal' },
    { id: 'review', label: 'Review', color: '--c-gold' },
    { id: 'approved', label: 'Approved', color: '--c-green' },
    { id: 'synced', label: 'Synced', color: '--c-green' }
  ];
  function renderPipeline() {
    var el = $('pipeline-view');
    if (S.statsErr && !S.stats) { el.innerHTML = errorState(S.statsErr, 'the pipeline'); return; }
    if (!S.stats) { el.innerHTML = '<div class="stages">' + STAGES.map(function () { return '<div class="skeleton" style="height:56px"></div>'; }).join('') + '</div>'; return; }
    var counts = S.stats.counts || {};
    var h = '<div class="view-note">Tap a stage to list its assets.</div><div class="stages">';
    STAGES.forEach(function (st) {
      var n = counts[st.id] || 0;
      h += '<button type="button" class="stage' + (n ? '' : ' is-dim') + '" data-act="stage" data-stage="' + st.id + '" aria-pressed="' + (S.stage === st.id) + '" style="--stage-color:var(' + st.color + ')">' +
        '<b>' + n + '</b><span>' + esc(st.label) + '</span></button>';
    });
    h += '</div>';
    if (S.stage) {
      var label = (STAGES.filter(function (s) { return s.id === S.stage; })[0] || {}).label || S.stage;
      h += '<div class="section-head"><span class="label">' + esc(label) + '</span></div><div class="card">';
      if (S.stageErr) h += errorState(S.stageErr, label.toLowerCase() + ' assets');
      else if (!S.stageAssets) h += '<div class="skel-card"><div class="skeleton"></div><div class="skeleton" style="width:70%"></div></div>';
      else if (!S.stageAssets.length) h += '<div class="task-empty">No assets in this stage</div>';
      else {
        h += '<div class="list">';
        S.stageAssets.forEach(function (a) {
          h += '<div class="list-item"><span class="title">' + esc(a.name || a.id) + '</span>' +
            (a.category ? '<span class="pill">' + esc(a.category) + '</span>' : '') +
            (a.targetGame ? '<span class="pill accent">' + esc(a.targetGame) + '</span>' : '') + '</div>';
        });
        h += '</div>';
      }
      h += '</div>';
    }
    el.innerHTML = h;
  }
  function loadPipeline(force) {
    return cached('/pipeline/stats', 15000, force).then(function (d) {
      if (!d || typeof d !== 'object') throw new Error('Unexpected pipeline response');
      S.stats = d; S.statsErr = null;
    }).catch(function (e) { S.statsErr = e; }).then(function () {
      if (S.tab === 'pipeline') { renderPipeline(); updateStats(); }
      if (S.stage) return loadStage(S.stage);
    });
  }
  function loadStage(stage) {
    S.stageAssets = null; S.stageErr = null;
    renderPipeline();
    return api('/pipeline?stage=' + encodeURIComponent(stage)).then(function (d) {
      if (S.stage !== stage) return;
      S.stageAssets = Array.isArray(d) ? d : (d && Array.isArray(d.assets) ? d.assets : []);
    }).catch(function (e) { if (S.stage === stage) S.stageErr = e; }).then(function () { if (S.tab === 'pipeline') renderPipeline(); });
  }

  /* ---------- Assets ---------- */
  function renderAssets() {
    var el = $('assets-view');
    if (S.assetsErr && !S.assets) { el.innerHTML = errorState(S.assetsErr, '3D assets'); return; }
    if (!S.assets) { el.innerHTML = skeletons(4); return; }
    if (!S.assets.length) { el.innerHTML = emptyState('cube', 'No 3D assets', 'Run the asset scan in Lumina to index models.'); return; }
    var h = '<div class="view-note">' + S.assets.length + ' indexed 3D model' + (S.assets.length === 1 ? '' : 's') + '</div>';
    S.assets.forEach(function (a) {
      var name = a.displayName || a.fileName || a.name || 'Unknown';
      var ext = String(a.fileType || a.ext || '').toUpperCase();
      h += '<div class="card asset"><div class="thumb">';
      if (a.previewPath) h += '<img loading="lazy" alt="" src="/api/file?path=' + encodeURIComponent(a.previewPath) + '&token=' + encodeURIComponent(TOKEN) + '">';
      else h += icon('cube', 26);
      h += '</div><div class="title-block"><span class="title">' + esc(name) + '</span><div class="meta">';
      if (ext) h += '<span class="pill">' + esc(ext) + '</span>';
      if (a.category && a.category !== 'Uncategorized') h += '<span>' + esc(a.category) + '</span>';
      if (a.fileSize) h += '<span>' + fmtBytes(a.fileSize) + '</span>';
      h += '</div></div></div>';
    });
    el.innerHTML = h;
    // Broken thumbnails fall back to the cube icon (no inline handlers under CSP).
    el.querySelectorAll('.thumb img').forEach(function (img) {
      img.addEventListener('error', function () { var p = img.parentNode; if (p) p.innerHTML = icon('cube', 26); });
    });
  }
  function loadAssets(force) {
    return cached('/assets/3d', 60000, force).then(function (d) {
      var list = Array.isArray(d) ? d : (d && Array.isArray(d.assets) ? d.assets : null);
      if (!list) throw new Error('Unexpected assets response');
      S.assets = list; S.assetsErr = null;
    }).catch(function (e) { S.assetsErr = e; }).then(function () { if (S.tab === 'assets') { renderAssets(); updateStats(); } });
  }

  /* ---------- Stats strip ---------- */
  function setStat(i, value, label) { $('stat-' + i).textContent = value; $('stat-' + i + '-label').textContent = label; }
  function updateStats() {
    var t = S.tab;
    if (t === 'games') {
      var g = S.games || [];
      var avg = g.length ? Math.round(g.reduce(function (s, x) { return s + (Number(x.completion) || 0); }, 0) / g.length) : 0;
      setStat(1, S.games ? g.length : '–', 'Games');
      setStat(2, S.games ? g.filter(function (x) { return x.status !== 'placeholder'; }).length : '–', 'Active');
      setStat(3, S.games ? avg + '%' : '–', 'Avg done');
    } else if (t === 'agents') {
      var a = S.agents || [];
      setStat(1, S.agents ? a.filter(function (x) { return x.status === 'active' || x.attentionState === 'running'; }).length : '–', 'Running');
      setStat(2, S.agents ? fmtTokens(a.reduce(function (s, x) { return s + (Number(x.tokens) || 0); }, 0)) : '–', 'Tokens');
      setStat(3, S.agents ? a.filter(needsAttention).length : '–', 'Need you');
    } else if (t === 'tasks') {
      var k = S.tasks || [];
      setStat(1, S.tasks ? k.length : '–', 'Total');
      setStat(2, S.tasks ? k.filter(function (x) { return x.status === 'in_progress'; }).length : '–', 'Active');
      setStat(3, S.tasks ? k.filter(function (x) { return x.status === 'done'; }).length : '–', 'Done');
    } else if (t === 'pipeline') {
      var c = (S.stats && S.stats.counts) || {};
      setStat(1, S.stats ? (S.stats.total || 0) : '–', 'Assets');
      setStat(2, S.stats ? (c.review || 0) : '–', 'In review');
      setStat(3, S.stats ? (c.synced || 0) : '–', 'Synced');
    } else if (t === 'assets') {
      var m = S.assets || [];
      setStat(1, S.assets ? m.length : '–', '3D models');
      setStat(2, S.assets ? m.filter(function (x) { return x.textured; }).length : '–', 'Textured');
      setStat(3, S.assets ? m.filter(function (x) { return x.usedInGames && x.usedInGames.length; }).length : '–', 'In games');
    }
  }

  /* ---------- Tabs ---------- */
  var TITLES = { games: 'Games', agents: 'Claude agents', tasks: 'Task board', pipeline: 'Asset pipeline', assets: '3D assets' };
  var RENDER = { games: renderGames, agents: renderAgents, tasks: renderTasks, pipeline: renderPipeline, assets: renderAssets };
  function loadTab(tab, force) {
    if (tab === 'games') return loadGames(force);
    if (tab === 'agents') return loadAgents();
    if (tab === 'tasks') return loadTasks();
    if (tab === 'pipeline') return loadPipeline(force);
    if (tab === 'assets') return loadAssets(force);
    return Promise.resolve();
  }
  function switchTab(tab) {
    if (!RENDER[tab]) tab = 'games';
    S.tab = tab;
    document.querySelectorAll('#tabs .tab').forEach(function (b) {
      if (b.getAttribute('data-tab') === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    document.querySelectorAll('.view').forEach(function (v) { v.hidden = v.getAttribute('data-view') !== tab; });
    $('header-subtitle').textContent = TITLES[tab];
    try { sessionStorage.setItem('lumina-mobile-tab', tab); } catch (e) {}
    RENDER[tab]();
    updateStats();
    window.scrollTo(0, 0);
    loadTab(tab, false);
  }

  /* ---------- Input sheet ---------- */
  function openInput(pid) {
    var agent = (S.agents || []).filter(function (a) { return String(a.pid) === String(pid); })[0];
    inputPid = pid;
    $('sheet-title').textContent = 'Send to ' + (agent ? agent.name : 'PID ' + pid);
    var q = $('sheet-question'), o = $('sheet-options');
    var info = agent && agent.promptInfo;
    if (info && info.type === 'ask_user') {
      q.textContent = info.question || '';
      q.hidden = !info.question;
      var opts = info.options || [];
      o.innerHTML = opts.map(function (x) { return '<button type="button" class="btn" data-option="' + esc(x) + '">' + esc(x) + '</button>'; }).join('');
      o.hidden = !opts.length;
    } else if (info && info.type === 'tool_permission') {
      q.textContent = 'Claude wants to use: ' + (info.tools || []).join(', ');
      q.hidden = false;
      o.innerHTML = ''; o.hidden = true;
    } else {
      q.hidden = true; o.innerHTML = ''; o.hidden = true;
    }
    $('sheet-input').value = '';
    $('sheet').hidden = false;
    setTimeout(function () { $('sheet-input').focus(); }, 50);
  }
  function closeInput() { $('sheet').hidden = true; inputPid = null; }
  function sendInput(text, btn) {
    if (!inputPid || !text) return;
    var pid = inputPid;
    busy(btn, api('/agents/' + encodeURIComponent(pid) + '/input', { method: 'POST', body: { text: text } })
      .then(function (r) {
        if (r && r.ok === false) throw new Error(r.error || 'Input was not delivered');
        toast('Sent to Claude', 'ok');
        closeInput();
      })
      .catch(function (e) { toast('Not sent: ' + e.message, 'bad'); }));
  }

  /* ---------- SSE ---------- */
  function setConn(level, label) {
    var el = $('conn');
    el.className = 'pill ' + level;
    el.querySelector('.conn-label').textContent = label;
  }
  function connectSSE() {
    clearTimeout(esTimer);
    if (es) { try { es.close(); } catch (e) {} es = null; }
    if (!TOKEN) return;
    setConn('warn', 'Connecting');
    es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
    es.onopen = function () { esRetry = 0; setConn('ok', 'Live'); };
    es.onmessage = function (e) { // initial "connected" payload
      try { var d = JSON.parse(e.data); if (d && Array.isArray(d.agents)) { S.agents = d.agents; S.agentsErr = null; agentsChanged(); } }
      catch (err) { console.warn('[companion] bad SSE payload', err); }
    };
    es.addEventListener('agents-updated', function (e) {
      try { var d = JSON.parse(e.data); if (d && Array.isArray(d.agents)) { S.agents = d.agents; S.agentsErr = null; agentsChanged(); } }
      catch (err) { console.warn('[companion] bad SSE payload', err); }
    });
    es.onerror = function () {
      setConn('bad', 'Offline');
      if (es && es.readyState === EventSource.CLOSED) {
        // Browser gave up (e.g. 401 or server stopped): probe auth, then back off.
        es = null;
        var wait = Math.min(30000, 2000 * Math.pow(2, esRetry++));
        esTimer = setTimeout(function () {
          api('/agents').then(function (d) { if (Array.isArray(d)) { S.agents = d; agentsChanged(); } connectSSE(); })
            .catch(function (err) { if (err.status !== 401) connectSSE(); });
        }, wait);
      }
    };
  }

  /* ---------- Auth gate ---------- */
  var gated = false;
  function onUnauthorized() {
    if (gated) return;
    setToken('');
    showGate('That PIN was not accepted — it may have been regenerated in Lumina.', true);
  }
  function showGate(msg, isError) {
    gated = true;
    if (es) { try { es.close(); } catch (e) {} es = null; }
    clearTimeout(esTimer);
    setConn('', 'Signed out');
    $('app').hidden = true;
    $('gate').hidden = false;
    var m = $('gate-msg');
    m.textContent = msg || 'Enter the 6-digit access PIN shown in Lumina → Mobile, or scan its QR code.';
    m.classList.toggle('is-error', !!isError);
    setTimeout(function () { $('gate-pin').focus(); }, 50);
  }
  function startApp() {
    gated = false;
    $('gate').hidden = true;
    $('app').hidden = false;
    cache = {};
    var saved = null;
    try { saved = sessionStorage.getItem('lumina-mobile-tab'); } catch (e) {}
    switchTab(saved || 'games');
    if (S.tab !== 'agents') loadAgents();
    connectSSE();
  }

  /* ---------- Theme toggle ---------- */
  function paintThemeBtn() {
    var dark = effectiveTheme() === 'dark';
    var b = $('btn-theme');
    b.innerHTML = icon(dark ? 'sun' : 'moon', 20);
    b.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    var meta = document.querySelectorAll('meta[name="theme-color"]');
    var bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    meta.forEach(function (m) { if (document.documentElement.hasAttribute('data-theme')) m.setAttribute('content', bg); });
  }

  /* ---------- Wiring ---------- */
  document.addEventListener('DOMContentLoaded', function () {
    $('btn-refresh').innerHTML = icon('refresh', 20);
    $('sheet-close').innerHTML = icon('close', 20);
    document.querySelectorAll('[data-icon]').forEach(function (el) { el.innerHTML = icon(el.getAttribute('data-icon'), el.classList.contains('tab-ico') ? 22 : 20); });
    paintThemeBtn();
    if (darkMq && darkMq.addEventListener) darkMq.addEventListener('change', paintThemeBtn);

    $('btn-theme').addEventListener('click', function () {
      var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
      paintThemeBtn();
    });

    $('btn-refresh').addEventListener('click', function () {
      var btn = this;
      if (gated) return;
      busy(btn, loadTab(S.tab, true).then(function () { if (!es) connectSSE(); }));
    });

    $('tabs').addEventListener('click', function (e) {
      var b = e.target.closest('.tab');
      if (b) switchTab(b.getAttribute('data-tab'));
    });

    $('content').addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b) return;
      var act = b.getAttribute('data-act');
      if (act === 'retry') { busy(b, loadTab(S.tab, true)); }
      else if (act === 'input') { openInput(b.getAttribute('data-pid')); }
      else if (act === 'stage') {
        var st = b.getAttribute('data-stage');
        S.stage = S.stage === st ? null : st;
        if (S.stage) loadStage(S.stage); else renderPipeline();
      } else if (act === 'launch-claude') {
        var id = b.getAttribute('data-id'), name = b.getAttribute('data-name');
        busy(b, api('/games/' + encodeURIComponent(id) + '/launch-claude', { method: 'POST' })
          .then(function () { toast('Claude is opening on the PC for ' + name, 'ok'); })
          .catch(function (err) { toast('Couldn’t open Claude: ' + err.message, 'bad'); }));
      }
    });

    $('sheet-close').addEventListener('click', closeInput);
    $('sheet').addEventListener('click', function (e) { if (e.target === this) closeInput(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('sheet').hidden) closeInput(); });
    $('sheet-send').addEventListener('click', function () {
      var text = $('sheet-input').value.trim();
      if (!text) { toast('Type a message first', 'warn'); return; }
      sendInput(text, this);
    });
    $('sheet-options').addEventListener('click', function (e) {
      var b = e.target.closest('[data-option]');
      if (b) sendInput(b.getAttribute('data-option'), b);
    });

    $('gate-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var pin = $('gate-pin').value.replace(/\D/g, '');
      if (pin.length !== 6) { showGate('The PIN has 6 digits.', true); return; }
      setToken(pin);
      var btn = this.querySelector('button');
      busy(btn, api('/agents').then(function (d) {
        if (Array.isArray(d)) S.agents = d;
        $('gate-pin').value = '';
        startApp();
      }).catch(function (err) {
        if (err.status === 401) { setToken(''); gated = false; showGate('Wrong PIN — check Lumina → Mobile.', true); }
        else showGate(err.message, true);
      }));
    });

    // Reconnect promptly when the phone wakes up.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || gated) return;
      if (!es) connectSSE();
      loadTab(S.tab, false);
    });

    if (TOKEN) startApp(); else showGate();
  });
})();
