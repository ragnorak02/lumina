/* ============================================================
   claude-tab.js — Claude Count tab (window.ClaudeTab)

   KPI row, session chips + toolbar, one live panel per selected
   session (keyed by pid, updated in place), and cost breakdown
   cards. Data: /api/claude/* (monitor), /api/usage* (cost, plan).
   Styles: css/tabs/claude.css (theme tokens only).
   ============================================================ */
var ClaudeTab = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;

  var LAYOUTS = [
    { id: '1', label: '1 up' },
    { id: '2', label: '2 up' },
    { id: 'grid', label: 'Grid' },
    { id: 'auto', label: 'Auto' }
  ];
  var RANGES = [
    { id: 'today', label: 'Today' },
    { id: '7d', label: '7 days' },
    { id: '30d', label: '30 days' }
  ];
  var STATES = {
    running: { label: 'Running', tone: 'ok' },
    active: { label: 'Running', tone: 'ok' },
    waiting_input: { label: 'Needs input', tone: 'warn' },
    waiting_permission: { label: 'Needs approval', tone: 'warn' },
    inactive: { label: 'Idle', tone: '' },
    idle: { label: 'Idle', tone: '' },
    stalled: { label: 'Stalled', tone: 'bad' },
    ended: { label: 'Ended', tone: '' },
    terminated: { label: 'Ended', tone: '' },
    unknown: { label: 'Starting', tone: '' }
  };
  var MAX_ENTRIES = 200;
  var MAX_AUTO_PANELS = 4;

  /* ---------- State ---------- */
  var root = null, els = {};
  var agents = [], byPid = {}, knownPids = null;
  var selected = [];            // pids shown as panels, in order
  var panels = {};              // pid -> panel state
  var layout = 'auto';
  var range = 'today';
  var usageSessions = null;     // array | 'unavailable' | null (loading)
  var summaryToday = null;      // object | 'unavailable' | null
  var summaryRange = null;      // object | 'unavailable' | 'error' | null
  var plan = null;              // claude usage object | 'unavailable' | null
  var sseStatus = 'idle';
  var stops = [];

  /* ---------- Storage ---------- */
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  function loadPrefs() {
    // Legacy keys from the old sub-tab UI: 'ct-view' could hide every control.
    lsDel('ct-view');
    lsDel('ct-grid-layout');
    var legacy = lsGet('ct-grid-panels');
    lsDel('ct-grid-panels');
    var l = lsGet('ct-layout');
    layout = LAYOUTS.some(function (x) { return x.id === l; }) ? l : 'auto';
    var r = lsGet('ct-cost-range');
    range = RANGES.some(function (x) { return x.id === r; }) ? r : 'today';
    try {
      var saved = JSON.parse(lsGet('ct-panels') || legacy || '[]');
      selected = Array.isArray(saved) ? saved.filter(function (p) { return typeof p === 'number'; }) : [];
    } catch (e) { selected = []; }
  }
  function saveSelection() { lsSet('ct-panels', JSON.stringify(selected)); }

  /* ---------- Helpers ---------- */
  function stateOf(a) { return STATES[a.attentionState] || STATES[a.status] || STATES.unknown; }
  function isWaiting(a) { return a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission'; }
  function isEnded(a) { return a.status === 'terminated' || a.attentionState === 'ended'; }
  function sessionIdOf(a) {
    if (a.sessionId) return a.sessionId;
    if (!a.sessionFile) return null;
    return String(a.sessionFile).split(/[\\/]/).pop().replace(/\.jsonl$/i, '');
  }
  function normPath(p) { return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase(); }
  function contextPct(a) {
    if (!a.contextMax) return 0;
    return Math.max(0, Math.min(100, Math.round(((a.contextUsed || 0) / a.contextMax) * 100)));
  }
  function prettyModel(m) {
    if (!m) return 'Unknown model';
    var s = String(m).replace(/\[.*?\]/g, '').replace(/^claude-/i, '');
    var parts = s.split('-').filter(function (t) { return t && !/^\d{8}$/.test(t); });
    var fam = parts.filter(function (t) { return /^[a-z]+$/i.test(t); })[0];
    var nums = parts.filter(function (t) { return /^\d+$/.test(t); });
    if (!fam) return m;
    return fam.charAt(0).toUpperCase() + fam.slice(1) + (nums.length ? ' ' + nums.join('.') : '');
  }
  function shortPath(p, cwd) {
    if (!p) return '';
    var s = String(p);
    if (cwd && normPath(s).indexOf(normPath(cwd) + '\\') === 0) s = s.slice(String(cwd).replace(/[\\/]+$/, '').length + 1);
    return s;
  }
  function stripAnsi(s) { return String(s || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''); }
  // Junk processes the monitor sometimes reports (helper .exe with no session or folder)
  // Hover text: which session this panel shows and how the monitor knows
  function sessionTitle(a) {
    var src = { 'statusline-pid': 'matched by process (status line)', 'statusline-cwd': 'matched by folder (status line)', heuristic: 'matched by folder + time (no status line yet)' }[a.sessionSource] || 'not matched to a session yet';
    var lines = [a.cwd || 'Working folder unknown'];
    if (a.sessionName) lines.push('Session: ' + a.sessionName);
    var sid = sessionIdOf(a);
    if (sid) lines.push('ID: ' + sid);
    lines.push(src + (a.sessionAmbiguous ? ' — several sessions in this folder' : ''));
    if (a.statusUpdatedAt) lines.push('Last status: ' + new Date(a.statusUpdatedAt).toLocaleTimeString());
    return lines.join('\n');
  }
  function isRealAgent(a) { return !!(a && (a.cwd || a.sessionFile || !/\.exe$/i.test(a.name || ''))); }

  /* ---------- ANSI (CLI view) → theme-token classes ---------- */
  function ansiToHtml(str) {
    var parts = String(str || '').split(/\x1b\[([0-9;]*)m/);
    var html = '', open = 0, bold = false, fg = null;
    function openSpan() {
      var cls = [];
      if (fg !== null) cls.push('ct-fg-' + fg);
      if (bold) cls.push('ct-bold');
      if (cls.length) { html += '<span class="' + cls.join(' ') + '">'; open++; }
    }
    function closeAll() { while (open > 0) { html += '</span>'; open--; } }
    for (var i = 0; i < parts.length; i++) {
      if (i % 2 === 0) { html += esc(parts[i]); continue; }
      var codes = parts[i] === '' ? [0] : parts[i].split(';').map(Number);
      for (var c = 0; c < codes.length; c++) {
        var n = codes[c];
        if (n === 0) { bold = false; fg = null; }
        else if (n === 1) bold = true;
        else if (n === 22) bold = false;
        else if (n >= 30 && n <= 37) fg = n - 30;
        else if (n >= 90 && n <= 97) fg = n - 90;
        else if (n === 39) fg = null;
        else if (n === 38) {
          // 256-colour: keep the 16 basic ones, drop the rest; truecolor: drop
          if (codes[c + 1] === 5) { var x = codes[c + 2]; fg = x < 8 ? x : (x < 16 ? x - 8 : null); c += 2; }
          else if (codes[c + 1] === 2) { c += 4; }
        }
      }
      closeAll();
      openSpan();
    }
    closeAll();
    return html;
  }

  /* ---------- Log entries ---------- */
  function parseLogLine(line) {
    if (!line || !line.message) return null;
    var content = line.message.content;
    if (line.type === 'assistant') {
      if (!Array.isArray(content)) return null;
      var text = content.filter(function (b) { return b.type === 'text' && b.text; }).map(function (b) { return b.text; }).join('\n');
      var tools = content.filter(function (b) { return b.type === 'tool_use'; }).map(function (t) { return { name: t.name || 'Tool', input: t.input || null }; });
      if (!text && !tools.length) return null;
      return { type: 'assistant', text: text, tools: tools, timestamp: line.timestamp || null };
    }
    if (line.type === 'user') {
      var t = '';
      if (typeof content === 'string') t = content;
      else if (Array.isArray(content)) t = content.filter(function (b) { return b.type === 'text' && b.text; }).map(function (b) { return b.text; }).join('\n');
      if (!t) return null;
      return { type: 'user', text: t, timestamp: line.timestamp || null };
    }
    return null;
  }

  var TOOL_KEYS = ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'query', 'description', 'skill', 'prompt'];
  function toolSummary(tool, cwd) {
    var input = tool.input;
    if (!input && tool.inputPreview) {
      try { input = JSON.parse(tool.inputPreview); } catch (e) {
        // Preview is cut at 200 chars — pull the first useful key out by hand
        for (var k = 0; k < TOOL_KEYS.length; k++) {
          var m = new RegExp('"' + TOOL_KEYS[k] + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)').exec(tool.inputPreview);
          if (m) {
            var v = m[1];
            try { v = JSON.parse('"' + v + '"'); } catch (e2) { v = v.replace(/\\\\/g, '\\'); }
            return TOOL_KEYS[k].indexOf('path') >= 0 ? shortPath(v, cwd) : v;
          }
        }
        return '';
      }
    }
    if (!input || typeof input !== 'object') return '';
    for (var i = 0; i < TOOL_KEYS.length; i++) {
      var val = input[TOOL_KEYS[i]];
      if (typeof val === 'string' && val) return TOOL_KEYS[i].indexOf('path') >= 0 ? shortPath(val, cwd) : val.split('\n')[0];
    }
    return '';
  }

  function isLong(text) {
    var s = String(text || '');
    return s.length > 700 || s.split('\n').length > 12;
  }
  function textBlock(text, view) {
    var long = isLong(text);
    var body = view === 'cli' ? ansiToHtml(text) : esc(stripAnsi(text));
    return '<div class="ct-text' + (long ? ' is-collapsed' : '') + '">' + body + '</div>' +
      (long ? '<button type="button" class="ct-more" data-act="more">Show more</button>' : '');
  }

  function entryHtml(e, view, cwd) {
    var html = '';
    var tools = e.tools || [];
    if (view === 'cli') {
      if (e.type === 'user') return '<div class="ct-entry ct-cli-user"><span class="ct-cli-prompt">&gt;</span>' + textBlock(e.text, 'cli') + '</div>';
      if (e.text) html += '<div class="ct-cli-asst">' + textBlock(e.text, 'cli') + '</div>';
      tools.forEach(function (t) {
        var s = toolSummary(t, cwd);
        html += '<div class="ct-cli-tool"><b>' + esc(t.name) + '</b>' + (s ? '(' + esc(s) + ')' : '') + '</div>';
      });
      return '<div class="ct-entry">' + html + '</div>';
    }
    var sys = e.type === 'user' && /^\s*<([a-z][\w-]*)>/i.exec(e.text || '');
    if (sys) {
      // Harness-injected user turns (system reminders, task notifications, slash-command output)
      var plain = String(e.text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return '<div class="ct-entry"><div class="ct-tool ct-sys"><b>' + esc(sys[1]) + '</b><span title="' + esc(plain.slice(0, 400)) + '">' + esc(plain.slice(0, 200)) + '</span></div></div>';
    }
    if (e.type === 'user') {
      return '<div class="ct-entry ct-entry-user"><div class="ct-msg ct-user">' + textBlock(e.text, 'chat') + '</div></div>';
    }
    if (e.text) html += '<div class="ct-msg ct-asst">' + L.icon('claude', 18) + '<div class="ct-asst-body">' + textBlock(e.text, 'chat') + '</div></div>';
    tools.forEach(function (t) {
      var s = toolSummary(t, cwd);
      html += '<div class="ct-tool"><b>' + esc(t.name) + '</b><span title="' + esc(s) + '">' + esc(s) + '</span></div>';
    });
    return '<div class="ct-entry">' + html + '</div>';
  }

  /* ---------- Shell ---------- */
  function buildShell() {
    root.innerHTML =
      '<div class="ct-root">' +
        '<section class="l-kpis" aria-label="Session summary" data-ref="kpis"></section>' +
        '<div class="l-card ct-toolbar">' +
          '<div class="ct-chips" role="group" aria-label="Sessions shown as panels" data-ref="chips"></div>' +
          '<span class="shell-spacer"></span>' +
          '<span class="l-pill" data-ref="live"><span class="l-dot"></span><span>Connecting</span></span>' +
          '<button type="button" class="l-icon-btn sm" data-act="refresh" title="Re-scan sessions" aria-label="Re-scan sessions">' + L.icon('refresh', 16) + '</button>' +
          '<div class="l-seg" role="group" aria-label="Panel layout" data-ref="layout">' +
            LAYOUTS.map(function (x) { return '<button type="button" data-layout="' + x.id + '" aria-pressed="false">' + x.label + '</button>'; }).join('') +
          '</div>' +
          '<button type="button" class="l-claude-btn sm" data-act="new-session" aria-haspopup="menu">' +
            '<span class="ico">' + L.icon('claude', 20, { color: 'currentColor' }) + '</span>New session' + L.icon('chevron', 14) +
          '</button>' +
        '</div>' +
        '<div class="ct-panels" data-ref="panels"></div>' +
        '<section class="ct-costs" aria-label="Cost breakdown">' +
          '<div class="ct-costs-head"><span class="l-label">Cost breakdown</span><span class="shell-spacer"></span>' +
            '<div class="l-seg" role="group" aria-label="Cost range" data-ref="range">' +
              RANGES.map(function (x) { return '<button type="button" data-range="' + x.id + '" aria-pressed="false">' + x.label + '</button>'; }).join('') +
            '</div>' +
          '</div>' +
          '<div class="ct-costs-grid">' +
            '<section class="l-card"><div class="l-card-head plain"><h2 class="l-card-title">Cost by project</h2><span class="l-kpi-sub" data-ref="projSub"></span></div><div class="l-card-body" data-ref="byProject"></div></section>' +
            '<section class="l-card"><div class="l-card-head plain"><h2 class="l-card-title">Cost by model</h2><span class="l-kpi-sub" data-ref="modelSub"></span></div><div class="l-card-body" data-ref="byModel"></div></section>' +
          '</div>' +
        '</section>' +
      '</div>';
    els = {};
    root.querySelectorAll('[data-ref]').forEach(function (el) { els[el.getAttribute('data-ref')] = el; });
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('submit', onSubmit);
    setLayout(layout);
    setRangeButtons();
    renderKpis();
    renderChips();
    renderPanelsEmpty(true);
    renderCosts();
  }

  /* ---------- KPIs ---------- */
  function kpi(label, value, unit, sub, tone) {
    return '<div class="l-card l-kpi"><span class="l-label">' + esc(label) + '</span>' +
      '<div class="l-kpi-value"><b class="ct-k-' + tone + '">' + esc(value) + '</b>' + (unit ? '<span>' + esc(unit) + '</span>' : '') + '</div>' +
      '<span class="l-kpi-sub">' + esc(sub) + '</span></div>';
  }
  function renderKpis() {
    if (!els.kpis) return;
    var live = agents.filter(function (a) { return !isEnded(a); });
    var waiting = live.filter(isWaiting);
    var idle = live.filter(function (a) { return a.attentionState === 'inactive' || a.attentionState === 'idle'; });
    var names = live.map(function (a) { return a.name; });
    var activeSub = knownPids === null ? 'Looking for sessions…' :
      (names.length ? names.slice(0, 3).join(' · ') + (names.length > 3 ? ' +' + (names.length - 3) : '') : 'No Claude sessions running');
    var waitSub = waiting.length ? waiting[0].name + (waiting[0].attentionState === 'waiting_permission' ? ' needs approval' : ' asked a question') + (waiting.length > 1 ? ' +' + (waiting.length - 1) : '')
      : (idle.length ? idle.length + ' idle, your turn' : 'Nothing waiting');

    var costVal = '—', costSub = 'Loading…';
    if (summaryToday === 'unavailable') costSub = 'Cost tracking not available yet';
    else if (summaryToday === 'error') costSub = 'Could not load cost';
    else if (summaryToday) { costVal = L.fmt.usd(summaryToday.costUsd || 0); costSub = 'API-equivalent · ' + L.fmt.tokens(summaryToday.tokens || 0) + ' tokens'; }

    var planVal = '—', planUnit = '', planSub = 'Loading…';
    var fh = plan && plan !== 'unavailable' && plan.fiveHour;
    if (fh && fh.usedPct !== undefined && fh.usedPct !== null) {
      planVal = L.fmt.pct(100 - fh.usedPct); planUnit = 'left';
      planSub = '5-hour window' + (fh.resetsAt ? ' · resets ' + L.fmt.time(fh.resetsAt) : '');
    } else if (plan) planSub = plan === 'unavailable' ? 'Plan usage not available yet' : 'Appears after a session replies';

    els.kpis.innerHTML =
      kpi('Active sessions', knownPids === null ? '—' : String(live.length), '', activeSub, 'claude') +
      kpi('Waiting on you', knownPids === null ? '—' : String(waiting.length), '', waitSub, 'orange') +
      kpi('Cost today', costVal, '', costSub, 'blue') +
      kpi('Claude plan', planVal, planUnit, planSub, 'green');
  }

  /* ---------- Chips ---------- */
  function renderChips() {
    if (!els.chips) return;
    var focusedPid = document.activeElement && document.activeElement.closest && document.activeElement.closest('.ct-chip') ?
      document.activeElement.closest('.ct-chip').getAttribute('data-pid') : null;
    if (knownPids === null) {
      els.chips.innerHTML = '<span class="l-skeleton ct-chip-skel"></span><span class="l-skeleton ct-chip-skel"></span>';
      return;
    }
    if (!agents.length) {
      els.chips.innerHTML = '<span class="ct-chips-empty">No Claude sessions detected</span>';
      return;
    }
    var nameCount = {};
    agents.forEach(function (a) { nameCount[a.name] = (nameCount[a.name] || 0) + 1; });
    els.chips.innerHTML = agents.map(function (a) {
      var st = stateOf(a);
      var u = usageFor(a);
      var on = selected.indexOf(a.pid) >= 0;
      // Two sessions in one folder: tell them apart by session name (or PID)
      var label = a.name || ('PID ' + a.pid);
      if (a.name && nameCount[a.name] > 1) label += ' · ' + (a.sessionName || ('PID ' + a.pid));
      return '<button type="button" class="ct-chip' + (isEnded(a) ? ' is-ended' : '') + '" data-act="chip" data-pid="' + a.pid + '" aria-pressed="' + on + '" title="' + esc((on ? 'Hide ' : 'Show ') + a.name + ' panel\n' + sessionTitle(a)) + '">' +
        L.icon('claude', 18) + '<span class="ct-chip-name">' + esc(label) + '</span>' +
        '<span class="ct-chip-status"><span class="l-dot ' + st.tone + '"></span>' + esc(st.label) + '</span>' +
        (u && u.costUsd !== undefined ? '<span class="ct-chip-cost">' + esc(L.fmt.usd(u.costUsd)) + '</span>' : '') +
        '</button>';
    }).join('');
    if (focusedPid) {
      var f = els.chips.querySelector('.ct-chip[data-pid="' + focusedPid + '"]');
      if (f) f.focus();
    }
  }

  function setLive(s) {
    sseStatus = s;
    if (!els.live) return;
    var map = { live: ['ok', 'Live'], connecting: ['warn', 'Connecting'], offline: ['bad', 'Offline'], idle: ['', 'Not connected'] };
    var m = map[s] || map.idle;
    els.live.className = 'l-pill' + (m[0] === 'ok' ? ' ok' : m[0] === 'bad' ? ' bad' : '');
    els.live.innerHTML = '<span class="l-dot ' + m[0] + '"></span><span>' + m[1] + '</span>';
    els.live.title = s === 'live' ? 'Receiving live session updates' : s === 'offline' ? 'Live updates disconnected, retrying' : 'Connecting to live updates';
  }

  function setLayout(id) {
    layout = id;
    lsSet('ct-layout', id);
    if (els.layout) els.layout.querySelectorAll('[data-layout]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-layout') === id)); });
    applyLayout();
  }
  function applyLayout() {
    if (!els.panels) return;
    var eff = layout;
    if (layout === 'auto') eff = selected.length <= 1 ? '1' : '2';
    els.panels.setAttribute('data-layout', eff);
  }

  /* ---------- Usage matching ---------- */
  function usageFor(a) {
    if (!Array.isArray(usageSessions)) return null;
    var sid = sessionIdOf(a);
    var hit = null;
    if (sid) hit = usageSessions.filter(function (s) { return s.sessionId === sid; })[0] || null;
    if (!hit && a.cwd) {
      var cwd = normPath(a.cwd);
      var started = a.started ? Date.parse(a.started) : 0;
      usageSessions.forEach(function (s) {
        if (normPath(s.cwd) !== cwd) return;
        if (started && s.updatedAt && Date.parse(s.updatedAt) < started - 60000) return;
        if (!hit || Date.parse(s.updatedAt || 0) > Date.parse(hit.updatedAt || 0)) hit = s;
      });
    }
    return hit;
  }

  /* ---------- Panels ---------- */
  function renderPanelsEmpty(loading) {
    if (!els.panels) return;
    var empty = els.panels.querySelector(':scope > .ct-panels-empty');
    if (selected.length && !loading) { if (empty) empty.remove(); return; }
    var html;
    if (loading) html = '<div class="l-card ct-panel-skel"><div class="l-skeleton" style="height:36px;width:50%"></div><div class="l-skeleton" style="height:12px"></div><div class="l-skeleton" style="height:160px"></div></div>';
    else if (!agents.length) html = '<div class="l-card l-empty"><span>' + L.icon('claude', 32) + '</span><h3>No Claude sessions running</h3><p>Start one with <b>New session</b>. Sessions opened anywhere on this PC show up here automatically.</p></div>';
    else html = '<div class="l-card l-empty"><h3>No session selected</h3><p>Pick a session chip above to open its panel.</p></div>';
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'ct-panels-empty';
      els.panels.appendChild(empty);
    }
    empty.innerHTML = html;
  }

  function syncPanels() {
    if (!els.panels) return;
    // Drop panels for sessions that are gone or deselected
    Object.keys(panels).forEach(function (k) {
      var pid = Number(k);
      if (selected.indexOf(pid) < 0 || !byPid[pid]) { panels[k].el.remove(); delete panels[k]; }
    });
    var order = [];
    selected.forEach(function (pid) {
      var a = byPid[pid];
      if (!a) return;
      if (!panels[pid]) createPanel(a); else updatePanel(panels[pid], a);
      order.push(panels[pid].el);
    });
    // Re-order only if needed (moving nodes would blur a focused input)
    var current = Array.prototype.filter.call(els.panels.children, function (c) { return c.classList.contains('ct-panel'); });
    var same = current.length === order.length && current.every(function (c, i) { return c === order[i]; });
    if (!same) order.forEach(function (el) { els.panels.appendChild(el); });
    renderPanelsEmpty(false);
    applyLayout();
  }

  function createPanel(a) {
    var el = document.createElement('article');
    el.className = 'l-card ct-panel';
    el.setAttribute('data-pid', a.pid);
    el.innerHTML =
      '<header class="ct-ph">' +
        '<span class="ct-badge" aria-hidden="true">' + L.icon('claude', 20) + '</span>' +
        '<div class="ct-ph-title"><span class="ct-ph-name" data-r="name"></span><span class="ct-ph-path" data-r="path"></span></div>' +
        '<span class="l-pill" data-r="status"></span>' +
        '<div class="l-seg ct-view-seg" role="group" aria-label="Panel view">' +
          '<button type="button" data-act="view" data-view="chat" aria-pressed="true">Chat</button>' +
          '<button type="button" data-act="view" data-view="cli" aria-pressed="false">CLI</button>' +
          '<button type="button" data-act="view" data-view="insights" aria-pressed="false" title="Cost, cache, context, subagents and tips for this session">Insights</button>' +
        '</div>' +
        '<div class="ct-ph-actions">' +
          '<button type="button" class="l-icon-btn sm" data-act="focus" data-r="focusBtn">' + L.icon('focus', 16) + '</button>' +
          '<button type="button" class="l-btn sm" data-act="terminal" data-r="termBtn">' + L.icon('terminal', 16) + 'Terminal</button>' +
          '<button type="button" class="l-btn sm danger" data-act="exit" data-r="exitBtn">Exit</button>' +
        '</div>' +
      '</header>' +
      '<div class="ct-pmeta">' +
        '<div class="ct-ctx"><span class="ct-ctx-label">Context</span><span class="l-progress claude" data-r="ctxBar"><span></span></span><span class="ct-ctx-val" data-r="ctxVal"></span></div>' +
        '<div class="ct-cost"><span class="l-label">Session cost</span><span class="ct-cost-val" data-r="cost">—</span><span class="ct-cost-sub" data-r="costSub"></span><span class="l-pill warn" data-r="est" hidden title="Cost is estimated from token counts">estimated</span></div>' +
        '<div class="ct-mtable" data-r="models" role="table" aria-label="Cost by model"></div>' +
      '</div>' +
      '<div class="ct-msgs" data-r="msgs" tabindex="0" aria-label="Conversation">' +
        '<div class="ct-msg-list" data-r="list"><div class="ct-loading"><div class="l-skeleton" style="height:14px;width:70%"></div><div class="l-skeleton" style="height:14px;width:45%;align-self:flex-end"></div><div class="l-skeleton" style="height:14px;width:60%"></div></div></div>' +
        '<span class="l-pill ct-wait" data-r="wait" hidden></span>' +
      '</div>' +
      '<div class="ct-ins" data-r="ins" hidden></div>' +
      '<form class="ct-input" data-r="form" autocomplete="off">' +
        '<label class="l-sr" data-r="inputLabel"></label>' +
        '<input type="text" class="l-input" data-r="input" maxlength="4000">' +
        '<button type="submit" class="l-btn primary" data-r="send">Send</button>' +
      '</form>';
    var p = { pid: a.pid, el: el, r: {}, entries: [], view: 'chat', loaded: false };
    el.querySelectorAll('[data-r]').forEach(function (n) { p.r[n.getAttribute('data-r')] = n; });
    var inputId = 'ct-input-' + a.pid;
    p.r.input.id = inputId;
    p.r.inputLabel.setAttribute('for', inputId);
    panels[a.pid] = p;
    updatePanel(p, a);
    loadLogs(p);
    return p;
  }

  function updatePanel(p, a) {
    var r = p.r, st = stateOf(a);
    r.name.textContent = a.name || ('PID ' + a.pid);
    r.path.textContent = (a.cwd || 'Working folder unknown') + (a.sessionName ? ' · ' + a.sessionName : '');
    r.path.title = sessionTitle(a);
    r.status.className = 'l-pill' + (st.tone ? ' ' + st.tone : '');
    r.status.innerHTML = '<span class="l-dot ' + st.tone + '"></span>' + esc(st.label);
    p.el.classList.toggle('is-waiting', isWaiting(a));
    p.el.classList.toggle('is-ended', isEnded(a));
    r.focusBtn.setAttribute('aria-label', 'Focus ' + a.name + ' window');
    r.focusBtn.title = 'Bring the ' + a.name + ' terminal to the front';
    r.termBtn.title = a.cwd ? 'Open a terminal in ' + a.cwd : 'Working folder unknown';
    r.termBtn.disabled = !a.cwd;
    r.exitBtn.title = 'End this Claude session (PID ' + a.pid + ')';
    r.exitBtn.disabled = isEnded(a);
    r.focusBtn.disabled = isEnded(a);

    var pct = contextPct(a);
    r.ctxBar.className = 'l-progress ' + (pct >= 85 ? 'bad' : 'claude');
    r.ctxBar.firstChild.style.width = pct + '%';
    r.ctxBar.setAttribute('role', 'img');
    r.ctxBar.setAttribute('aria-label', 'Context ' + pct + ' percent used');
    r.ctxVal.textContent = pct + '%';
    r.ctxVal.title = L.fmt.tokens(a.contextUsed) + ' of ' + L.fmt.tokens(a.contextMax) + ' tokens';

    renderCost(p, a);
    if (p.view === 'insights' && (!p.insAt || Date.now() - p.insAt > 30000)) loadInsights(p);

    var w = a.attentionState;
    var waitText = w === 'waiting_permission' ? 'Waiting for your approval' : (w === 'waiting_input' || w === 'inactive') ? 'Waiting for your reply' :
      (w === 'idle' && a.statusAgeMs) ? 'No activity for ' + (a.statusAgeMs < 5400000 ? Math.round(a.statusAgeMs / 60000) + ' min' : Math.round(a.statusAgeMs / 3600000) + ' h') : '';
    r.wait.hidden = !waitText || !p.loaded;
    r.wait.className = 'l-pill ct-wait' + (isWaiting(a) ? ' warn' : '');
    r.wait.textContent = waitText;

    r.input.placeholder = isEnded(a) ? 'Session ended' : 'Reply to ' + a.name + '…';
    r.inputLabel.textContent = 'Message ' + a.name;
    r.input.disabled = isEnded(a);
    r.send.disabled = isEnded(a);
  }

  function renderCost(p, a) {
    var r = p.r, u = usageFor(a);
    if (usageSessions === 'unavailable' || usageSessions === 'error' || !u) {
      r.cost.textContent = '—';
      r.costSub.textContent = usageSessions === null ? 'Loading cost…' :
        usageSessions === 'unavailable' ? 'Cost tracking not available yet' :
        usageSessions === 'error' ? 'Could not load cost' :
        'No cost recorded for this session yet' + (a.tokens ? ' · ' + L.fmt.tokens(a.tokens) + ' tokens' : '');
      r.est.hidden = true;
      r.models.innerHTML = '';
      r.models.hidden = true;
      return;
    }
    var models = Array.isArray(u.models) ? u.models : [];
    var tokens = models.reduce(function (s, m) { return s + (m.input || 0) + (m.output || 0) + (m.cacheWrite || 0) + (m.cacheRead || 0); }, 0) || a.tokens || 0;
    var dur = u.durationMs || (a.started ? Date.now() - Date.parse(a.started) : null);
    r.cost.textContent = L.fmt.usd(u.costUsd || 0);
    r.costSub.textContent = [dur ? L.fmt.duration(dur) : null, tokens ? L.fmt.tokens(tokens) + ' tokens' : null].filter(Boolean).join(' · ');
    r.est.hidden = !u.estimated;
    r.models.hidden = !models.length;
    if (!models.length) { r.models.innerHTML = ''; return; }
    r.models.innerHTML =
      '<div class="ct-mrow ct-mhead" role="row"><span role="columnheader">Model</span><span role="columnheader">Input</span><span role="columnheader">Output</span><span role="columnheader">Cache write</span><span role="columnheader">Cache read</span><span role="columnheader">Cost</span></div>' +
      models.map(function (m) {
        return '<div class="ct-mrow" role="row"><span role="cell" title="' + esc(m.model) + '">' + esc(prettyModel(m.model)) + '</span>' +
          '<span role="cell">' + L.fmt.tokens(m.input || 0) + '</span><span role="cell">' + L.fmt.tokens(m.output || 0) + '</span>' +
          '<span role="cell">' + L.fmt.tokens(m.cacheWrite || 0) + '</span><span role="cell">' + L.fmt.tokens(m.cacheRead || 0) + '</span>' +
          '<span role="cell"><b>' + L.fmt.usd(m.costUsd || 0) + '</b></span></div>';
      }).join('');
  }

  /* ---- Insights: what this session (and its subagents) spent, and how to spend less ---- */
  function loadInsights(p) {
    var a = byPid[p.pid] || {};
    var sid = sessionIdOf(a);
    p.insAt = Date.now();
    if (!sid) { p.r.ins.innerHTML = '<div class="l-empty"><h3>No session file yet</h3><p>Insights appear once this session has a transcript.</p></div>'; return; }
    if (!p.ins) p.r.ins.innerHTML = '<div class="ct-loading"><div class="l-skeleton" style="height:60px"></div><div class="l-skeleton" style="height:120px"></div></div>';
    var win = a.contextMax || 200000;
    L.api('/api/usage/claude/insights?session=' + encodeURIComponent(sid) + '&window=' + win, { silent: true }).then(function (x) {
      p.ins = x;
      if (p.view === 'insights') renderInsights(p);
    }).catch(function (err) {
      if (!p.ins) p.r.ins.innerHTML = '<div class="l-empty"><h3>Could not load insights</h3><p>' + esc((err && err.message) || '') + '</p><button type="button" class="l-btn sm" data-act="ins-retry">Try again</button></div>';
    });
  }

  var TIP_TONE = { warn: 'warn', info: 'info', ok: 'ok' };
  function insStat(label, val, sub, tone) {
    return '<div class="ct-ins-stat' + (tone ? ' is-' + tone : '') + '"><span class="l-label">' + esc(label) + '</span><b>' + val + '</b>' + (sub ? '<span class="ct-ins-sub">' + sub + '</span>' : '') + '</div>';
  }
  function renderInsights(p) {
    var x = p.ins;
    if (!x) return;
    var ctxPct = x.context.window ? Math.round(x.context.last / x.context.window * 100) : 0;
    var subCost = (x.subagents || []).reduce(function (s, a) { return s + (a.costUsd || 0); }, 0);
    var idle = (x.cache.rebuilds || []).filter(function (r) { return r.idle; }).length;
    var span = x.firstAt && x.lastAt ? Date.parse(x.lastAt) - Date.parse(x.firstAt) : 0;
    var h = '<div class="ct-ins-stats">' +
      insStat('Total cost', esc(L.fmt.usd(x.totals.costUsd)), 'main ' + esc(L.fmt.usd(x.main.costUsd)) + ' · subagents ' + esc(L.fmt.usd(subCost)), '') +
      insStat('Model · version', esc(x.mainModelLabel || '—'), 'Claude Code ' + esc(x.version || '?'), '') +
      insStat('Context now', ctxPct + '%', esc(L.fmt.tokens(x.context.last)) + ' of ' + esc(L.fmt.tokens(x.context.window)) + ' · peak ' + esc(L.fmt.tokens(x.context.peak)), ctxPct >= 70 ? 'bad' : ctxPct >= 45 ? 'warn' : '') +
      insStat('Cache hits', x.cache.hitRate == null ? '—' : x.cache.hitRate + '%', (x.cache.rebuilds || []).length + ' rebuilds' + (idle ? ' (' + idle + ' after idle)' : ''), idle ? 'warn' : '') +
      insStat('Requests', esc(String(x.totals.requests)), x.compactions + ' compactions' + (span ? ' · ' + esc(L.fmt.duration(span)) : ''), '') +
      insStat('Same tokens on', 'Sonnet ' + esc(L.fmt.usd(x.alt.sonnet)), 'Haiku ' + esc(L.fmt.usd(x.alt.haiku)), '') +
    '</div>';

    h += '<section class="ct-ins-sec"><h3 class="l-label">How to improve this session</h3><ul class="ct-tips">' +
      (x.tips || []).map(function (t) {
        return '<li class="ct-tip is-' + (TIP_TONE[t.level] || 'info') + '"><b>' + esc(t.title) + '</b><span>' + esc(t.detail) + '</span></li>';
      }).join('') + '</ul></section>';

    h += '<section class="ct-ins-sec"><h3 class="l-label">By model</h3><div class="ct-mtable" role="table" aria-label="Session tokens by model">' +
      '<div class="ct-mrow ct-mhead" role="row"><span role="columnheader">Model</span><span role="columnheader">Requests</span><span role="columnheader">Output</span><span role="columnheader">Cache write</span><span role="columnheader">Cache read</span><span role="columnheader">Cost</span></div>' +
      (x.models || []).map(function (m) {
        return '<div class="ct-mrow" role="row"><span role="cell" title="' + esc(m.model) + '">' + esc(m.label) + '</span><span role="cell">' + m.requests + '</span>' +
          '<span role="cell">' + L.fmt.tokens(m.output) + '</span><span role="cell">' + L.fmt.tokens(m.cacheWrite) + '</span><span role="cell">' + L.fmt.tokens(m.cacheRead) + '</span>' +
          '<span role="cell"><b>' + L.fmt.usd(m.costUsd) + '</b></span></div>';
      }).join('') + '</div></section>';

    var subs = (x.subagents || []).slice().sort(function (a, b) { return (b.costUsd || 0) - (a.costUsd || 0); });
    h += '<section class="ct-ins-sec"><h3 class="l-label">Subagents (' + subs.length + ')' + (subs.length ? ' · ' + esc(L.fmt.usd(subCost)) : '') + '</h3>' +
      (subs.length ? '<div class="ct-subs">' + subs.map(function (s) {
        var tools = (s.tools || []).map(function (t) { return esc(t.name.replace(/^mcp__[^_]+(?:-[^_]+)*__/, '')) + ' ' + t.count; }).join(' · ');
        return '<details class="ct-sub"><summary>' +
            '<span class="ct-sub-type l-pill">' + esc(s.type) + '</span>' +
            '<span class="ct-sub-desc">' + esc(s.description || (s.task ? s.task.slice(0, 80) : s.id)) + '</span>' +
            '<span class="ct-sub-model">' + esc(s.modelLabel || '') + '</span>' +
            '<span class="ct-sub-tok">' + esc(L.fmt.tokens(s.tokens)) + '</span>' +
            '<b class="ct-sub-cost">' + esc(L.fmt.usd(s.costUsd)) + '</b>' +
          '</summary><div class="ct-sub-body">' +
            (s.task ? '<p class="ct-sub-task">' + esc(s.task) + (s.task.length >= 400 ? '…' : '') + '</p>' : '') +
            '<p class="ct-ins-sub">' + [s.requests + ' requests', L.fmt.tokens(s.output) + ' output', s.durationMs ? L.fmt.duration(s.durationMs) : null,
              s.background ? 'background' : null, s.finished ? null : 'still running',
              'on Sonnet ≈ ' + L.fmt.usd(s.alt.sonnet) + ', Haiku ≈ ' + L.fmt.usd(s.alt.haiku)].filter(Boolean).map(esc).join(' · ') + '</p>' +
            (tools ? '<p class="ct-ins-sub">Tools: ' + tools + '</p>' : '') +
          '</div></details>';
      }).join('') + '</div>' : '<p class="ct-ins-sub">No subagents in this session.</p>') + '</section>';

    var tools = (x.tools || []);
    if (tools.length) h += '<section class="ct-ins-sec"><h3 class="l-label">Most used tools</h3><p class="ct-ins-tools">' +
      tools.map(function (t) { return '<span class="l-pill">' + esc(t.name.replace(/^mcp__([^_]+(?:-[^_]+)*)__/, '$1 · ')) + ' <b>' + t.count + '</b></span>'; }).join('') + '</p></section>';

    h += '<p class="ct-ins-sub ct-ins-foot">Estimated from the session log at API prices (your plan may not bill this way). Updated ' + esc(L.fmt.time(new Date())) + ' · <button type="button" class="ct-more" data-act="ins-retry">Refresh</button></p>';
    var open = {};
    p.r.ins.querySelectorAll('details.ct-sub[open] .ct-sub-desc').forEach(function (n) { open[n.textContent] = 1; });
    var top = p.r.ins.scrollTop;
    p.r.ins.innerHTML = h;
    p.r.ins.querySelectorAll('details.ct-sub .ct-sub-desc').forEach(function (n) { if (open[n.textContent]) n.closest('details').open = true; });
    p.r.ins.scrollTop = top;
  }

  function atBottom(el) { return el.scrollTop + el.clientHeight >= el.scrollHeight - 40; }

  function renderEntries(p) {
    var a = byPid[p.pid] || {};
    if (!p.entries.length) {
      p.r.list.innerHTML = '<div class="ct-msgs-empty">No messages yet.</div>';
    } else {
      p.r.list.innerHTML = p.entries.map(function (e) { return entryHtml(e, p.view, a.cwd); }).join('');
    }
    p.el.classList.toggle('is-cli', p.view === 'cli');
    p.r.msgs.scrollTop = p.r.msgs.scrollHeight;
  }

  function loadLogs(p) {
    return L.api('/api/claude/agents/' + p.pid + '/logs', { silent: true }).then(function (data) {
      if (!panels[p.pid]) return;
      p.entries = Array.isArray(data) ? data.slice(-MAX_ENTRIES) : [];
      p.loaded = true;
      renderEntries(p);
      if (byPid[p.pid]) updatePanel(p, byPid[p.pid]);
    }).catch(function (err) {
      if (!panels[p.pid]) return;
      p.r.list.innerHTML = '<div class="ct-msgs-empty">Could not load the conversation (' + esc(err.message) + '). <button type="button" class="l-btn sm" data-act="reload-logs">Retry</button></div>';
    });
  }

  function appendEntry(p, entry) {
    if (!p.loaded) return; // the initial load will include it
    var stick = atBottom(p.r.msgs);
    if (!p.entries.length) p.r.list.innerHTML = '';
    p.entries.push(entry);
    var a = byPid[p.pid] || {};
    p.r.list.insertAdjacentHTML('beforeend', entryHtml(entry, p.view, a.cwd));
    while (p.entries.length > MAX_ENTRIES) {
      p.entries.shift();
      if (p.r.list.firstElementChild) p.r.list.removeChild(p.r.list.firstElementChild);
    }
    if (stick) p.r.msgs.scrollTop = p.r.msgs.scrollHeight;
  }

  /* ---------- Data ---------- */
  function onAgents(data) {
    var list = Array.isArray(data) ? data : (data && Array.isArray(data.agents) ? data.agents : null);
    if (!list) return;
    list = list.filter(isRealAgent);
    var firstLoad = knownPids === null;
    var prevKnown = knownPids || {};
    agents = list.slice().sort(function (a, b) {
      var ea = isEnded(a) ? 1 : 0, eb = isEnded(b) ? 1 : 0;
      if (ea !== eb) return ea - eb;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    byPid = {};
    knownPids = {};
    agents.forEach(function (a) { byPid[a.pid] = a; knownPids[a.pid] = true; });

    var before = selected.join(',');
    selected = selected.filter(function (pid) { return byPid[pid]; });
    if (firstLoad) {
      if (!selected.length) {
        selected = agents.filter(function (a) { return !isEnded(a); })
          .sort(function (a, b) { return Date.parse(b.lastActivity || 0) - Date.parse(a.lastActivity || 0); })
          .slice(0, MAX_AUTO_PANELS).map(function (a) { return a.pid; });
      }
    } else {
      // Newly started sessions open as panels automatically
      agents.forEach(function (a) {
        if (!prevKnown[a.pid] && !isEnded(a) && selected.indexOf(a.pid) < 0 && selected.length < 6) selected.push(a.pid);
      });
    }
    if (selected.join(',') !== before) saveSelection();

    L.tabs.setBadge('claude', agents.filter(function (a) { return !isEnded(a) && isWaiting(a); }).length);
    if (!root) return;
    renderKpis();
    renderChips();
    syncPanels();
  }

  function onLogLine(data) {
    if (!data || !data.pid || !data.line) return;
    var p = panels[data.pid];
    if (!p) return;
    var entry = parseLogLine(data.line);
    if (entry) appendEntry(p, entry);
  }

  function loadAgents() {
    return L.api('/api/claude/agents', { silent: true }).then(onAgents).catch(function (err) {
      if (knownPids === null && els.panels) {
        els.panels.innerHTML = '<div class="ct-panels-empty"><div class="l-card l-empty"><h3>Could not reach the session monitor</h3><p>' + esc(err.message) + '</p><button type="button" class="l-btn" data-act="retry-agents">Try again</button></div></div>';
      }
    });
  }

  function unavailable(err) { return err && (err.status === 404 || err.status === 501); }

  function loadUsageSessions() {
    return L.api('/api/usage/claude/sessions', { silent: true }).then(function (d) {
      usageSessions = Array.isArray(d && d.sessions) ? d.sessions : [];
    }).catch(function (err) {
      usageSessions = unavailable(err) ? 'unavailable' : (Array.isArray(usageSessions) ? usageSessions : 'error');
    }).then(function () {
      Object.keys(panels).forEach(function (k) { if (byPid[k]) renderCost(panels[k], byPid[k]); });
      renderChips();
    });
  }

  function loadPlan() {
    return L.api('/api/usage', { silent: true }).then(function (d) {
      plan = (d && d.claude) || {};
    }).catch(function (err) {
      plan = unavailable(err) ? 'unavailable' : (plan && plan !== 'unavailable' ? plan : 'unavailable');
    }).then(renderKpis);
  }

  function fetchSummary(r) {
    return L.api('/api/usage/claude/summary?range=' + encodeURIComponent(r), { silent: true });
  }
  function loadSummaries() {
    var jobs = [fetchSummary('today').then(function (d) { summaryToday = d || {}; if (range === 'today') summaryRange = summaryToday; })
      .catch(function (err) { summaryToday = unavailable(err) ? 'unavailable' : 'error'; if (range === 'today') summaryRange = summaryToday; })];
    if (range !== 'today') {
      var want = range;
      jobs.push(fetchSummary(want).then(function (d) { if (range === want) summaryRange = d || {}; })
        .catch(function (err) { if (range === want) summaryRange = unavailable(err) ? 'unavailable' : 'error'; }));
    }
    return Promise.all(jobs).then(function () { renderKpis(); renderCosts(); });
  }

  function setRangeButtons() {
    if (!els.range) return;
    els.range.querySelectorAll('[data-range]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-range') === range)); });
  }

  function barList(items, labelKey, colorFn) {
    var max = items.reduce(function (m, it) { return Math.max(m, it.costUsd || 0); }, 0) || 1;
    return '<div class="l-barlist">' + items.map(function (it, i) {
      var w = Math.max(1, Math.round(((it.costUsd || 0) / max) * 100));
      var label = labelKey === 'model' ? prettyModel(it.model) : (it.project || 'Other');
      return '<div class="l-barlist-row"><span class="ct-bar-label" title="' + esc(labelKey === 'model' ? it.model : it.project) + '">' + esc(label) + '</span>' +
        '<span class="l-progress" role="img" aria-label="' + esc(label + ' ' + L.fmt.usd(it.costUsd || 0)) + '"><span class="' + colorFn(i) + '" style="width:' + w + '%"></span></span>' +
        '<span>' + esc(L.fmt.usd(it.costUsd || 0)) + '</span></div>';
    }).join('') + '</div>';
  }
  var MODEL_COLORS = ['ct-c-purple', 'ct-c-blue', 'ct-c-teal', 'ct-c-gold', 'ct-c-green', 'ct-c-slate'];
  function renderCosts() {
    if (!els.byProject) return;
    var rLabel = (RANGES.filter(function (x) { return x.id === range; })[0] || RANGES[0]).label.toLowerCase();
    els.projSub.textContent = rLabel + ' · API-equivalent';
    els.modelSub.textContent = rLabel + ' · input, output and cache';
    var s = summaryRange;
    if (s === null) {
      var skel = '<div class="l-barlist">' + [80, 60, 40].map(function (w) { return '<div class="l-skeleton" style="height:16px;width:' + w + '%"></div>'; }).join('') + '</div>';
      els.byProject.innerHTML = skel; els.byModel.innerHTML = skel;
      return;
    }
    if (s === 'unavailable' || s === 'error') {
      var msg = s === 'unavailable' ? '<div class="l-empty ct-cost-empty"><h3>Cost tracking not available yet</h3><p>Costs appear once usage telemetry is connected.</p></div>'
        : '<div class="l-empty ct-cost-empty"><h3>Could not load costs</h3><button type="button" class="l-btn sm" data-act="retry-costs">Try again</button></div>';
      els.byProject.innerHTML = msg; els.byModel.innerHTML = msg;
      return;
    }
    var proj = (s.byProject || []).slice().sort(function (a, b) { return (b.costUsd || 0) - (a.costUsd || 0); });
    var mods = (s.byModel || []).slice().sort(function (a, b) { return (b.costUsd || 0) - (a.costUsd || 0); });
    var none = '<div class="l-empty ct-cost-empty"><p>No usage recorded for ' + esc(rLabel) + '.</p></div>';
    els.byProject.innerHTML = proj.length ? barList(proj.slice(0, 10), 'project', function () { return 'ct-c-claude'; }) : none;
    els.byModel.innerHTML = mods.length ? barList(mods, 'model', function (i) { return MODEL_COLORS[i % MODEL_COLORS.length]; }) : none;
  }

  /* ---------- Actions ---------- */
  function panelPid(el) {
    var panel = el.closest('.ct-panel');
    return panel ? Number(panel.getAttribute('data-pid')) : null;
  }

  function onClick(e) {
    var b = e.target.closest('[data-act], [data-layout], [data-range]');
    if (!b || !root.contains(b)) return;
    if (b.hasAttribute('data-layout')) return setLayout(b.getAttribute('data-layout'));
    if (b.hasAttribute('data-range')) {
      range = b.getAttribute('data-range');
      lsSet('ct-cost-range', range);
      setRangeButtons();
      summaryRange = range === 'today' && summaryToday ? summaryToday : null;
      renderCosts();
      loadSummaries();
      return;
    }
    var act = b.getAttribute('data-act');
    var pid = panelPid(b);
    switch (act) {
      case 'chip': return toggleSelected(Number(b.getAttribute('data-pid')));
      case 'refresh':
        L.busy(b, L.api('/api/claude/refresh', { method: 'POST', errorPrefix: 'Re-scan' }).then(loadAgents));
        return;
      case 'retry-agents': return loadAgents();
      case 'retry-costs': summaryRange = null; renderCosts(); return loadSummaries();
      case 'new-session': return openNewSession(b);
      case 'more': {
        var t = b.previousElementSibling;
        var collapsed = t.classList.toggle('is-collapsed');
        b.textContent = collapsed ? 'Show more' : 'Show less';
        return;
      }
      case 'reload-logs': if (panels[pid]) loadLogs(panels[pid]); return;
      case 'view': return setPanelView(pid, b.getAttribute('data-view'));
      case 'ins-retry': if (panels[pid]) loadInsights(panels[pid]); return;
      case 'focus': return focusSession(pid, b);
      case 'terminal': return openTerminal(pid, b);
      case 'exit': return exitSession(pid, b);
    }
  }

  function onKeydown(e) {
    // Enter in the input sends; handled by the form submit. Esc clears the draft.
    if (e.key === 'Escape' && e.target.matches && e.target.matches('.ct-input .l-input') && e.target.value) {
      e.target.value = '';
      e.stopPropagation();
    }
  }

  function onSubmit(e) {
    var form = e.target.closest('.ct-input');
    if (!form) return;
    e.preventDefault();
    var pid = panelPid(form);
    var p = panels[pid];
    if (!p) return;
    var text = p.r.input.value.trim();
    if (!text) return;
    p.r.send.disabled = true;
    L.api('/api/claude/agents/' + pid + '/input', { method: 'POST', body: { text: text }, errorPrefix: 'Send failed' })
      .then(function () {
        p.r.input.value = '';
        L.toast('Sent to ' + ((byPid[pid] || {}).name || 'session'), 'ok');
      })
      .catch(function () { /* toast shown by Lumina.api; keep the draft */ })
      .then(function () { p.r.send.disabled = !!(byPid[pid] && isEnded(byPid[pid])); p.r.input.focus(); });
  }

  function toggleSelected(pid) {
    var i = selected.indexOf(pid);
    if (i >= 0) selected.splice(i, 1); else selected.push(pid);
    saveSelection();
    renderChips();
    syncPanels();
    if (i < 0 && panels[pid]) panels[pid].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function setPanelView(pid, view) {
    var p = panels[pid];
    if (!p || p.view === view) return;
    p.view = view;
    p.el.querySelectorAll('[data-act="view"]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-view') === view)); });
    var ins = view === 'insights';
    p.el.classList.toggle('is-insights', ins);
    p.r.ins.hidden = !ins;
    p.r.msgs.hidden = ins;
    p.r.form.hidden = ins;
    if (ins) { loadInsights(p); return; }
    if (p.loaded) renderEntries(p);
  }

  function focusSession(pid, btn) {
    var a = byPid[pid];
    if (!a) return;
    L.busy(btn, L.api('/api/claude/agents/' + pid + '/focus', { method: 'POST', errorPrefix: 'Focus' }).then(function (r) {
      if (r && r.ok === false) L.toast('Could not focus ' + a.name + (r.error ? ': ' + r.error : ''), 'warn');
      else L.toast('Brought ' + a.name + ' to the front', 'ok');
    }).catch(function () {}));
  }

  function projectsList() {
    return L.store.projects().then(function (d) {
      var list = (d && d.projects) || [];
      return { kind: 'projects', list: list };
    }).catch(function () {
      return L.store.games().then(function (g) {
        var arr = Array.isArray(g) ? g : ((g && g.games) || []);
        return { kind: 'games', list: arr };
      }).catch(function () { return { kind: 'none', list: [] }; });
    });
  }

  function openTerminal(pid, btn) {
    var a = byPid[pid];
    if (!a || !a.cwd) return L.toast('This session has no known working folder', 'warn');
    var cwd = normPath(a.cwd);
    var job = projectsList().then(function (res) {
      if (res.kind === 'projects') {
        var proj = res.list.filter(function (pr) { return pr.path && normPath(pr.path) === cwd; })[0];
        if (proj) return L.api('/api/projects/' + encodeURIComponent(proj.id) + '/terminal', { method: 'POST', body: {}, errorPrefix: 'Terminal' }).then(function () { return 'terminal'; });
      } else if (res.kind === 'games') {
        var m = /\\games\\([^\\]+)$/.exec(cwd);
        if (m) {
          var game = res.list.filter(function (g) { return String(g.folder || '').toLowerCase() === m[1]; })[0];
          if (game) return L.api('/api/open-terminal/' + encodeURIComponent(game.folder), { method: 'POST', errorPrefix: 'Terminal' }).then(function () { return 'terminal'; });
        }
      }
      // Not a known project: open the folder itself (paths under Z:\Development only)
      var dev = 'z:\\development\\';
      if (cwd.indexOf(dev) !== 0 && cwd !== dev.slice(0, -1)) {
        L.toast('Can only open folders inside Z:\\Development', 'warn');
        return 'none';
      }
      var rel = a.cwd.replace(/\//g, '\\').slice(dev.length);
      return L.api('/api/open-terminal-path', { method: 'POST', body: { root: 'development', path: rel }, errorPrefix: 'Terminal' }).then(function () { return 'terminal'; });
    }).then(function (how) {
      if (how === 'terminal') L.toast('Terminal opening in ' + a.cwd, 'ok');
      else if (how === 'folder') L.toast('Opened ' + a.cwd + ' in Explorer', 'info');
    }).catch(function () {});
    L.busy(btn, job);
  }

  function exitSession(pid, btn) {
    var a = byPid[pid];
    if (!a) return;
    L.confirm('End the Claude session in ' + a.name + ' (PID ' + pid + ')? Its terminal process will be killed and any unsent work in it is lost.', { title: 'Exit session?', okLabel: 'Exit session', danger: true })
      .then(function (ok) {
        if (!ok) return;
        L.busy(btn, L.api('/api/claude/agents/' + pid + '/kill', { method: 'POST', errorPrefix: 'Exit' }).then(function (r) {
          if (r && r.ok === false) { L.toast('Could not end ' + a.name + (r.error ? ': ' + r.error : ''), 'bad'); return; }
          L.toast('Ended ' + a.name, 'ok');
          var i = selected.indexOf(pid);
          if (i >= 0) { selected.splice(i, 1); saveSelection(); }
          return loadAgents();
        }).catch(function () {}));
      });
  }

  /* ---------- New session ---------- */
  var CAT_ORDER = { game: 1, app: 2, tool: 3, device: 4, docs: 5, asset: 6 };
  function sessionTargets() {
    return projectsList().then(function (res) {
      if (res.kind === 'projects') {
        return res.list.filter(function (p) { return !p.hidden && !p.duplicateOf; }).map(function (p) {
          return { id: p.id, name: p.name || p.id, sub: p.typeLabel || p.category || '', pinned: !!p.pinned, cat: p.category, kind: 'project' };
        }).sort(function (a, b) {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          var ca = CAT_ORDER[a.cat] || 9, cb = CAT_ORDER[b.cat] || 9;
          if (ca !== cb) return ca - cb;
          return a.name.localeCompare(b.name);
        });
      }
      var out = [{ id: 'lumina', name: 'Lumina', sub: 'This dashboard', pinned: true, cat: 'app', kind: 'claude' }];
      res.list.slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); }).forEach(function (g) {
        out.push({ id: g.id, name: g.name || g.id, sub: g.engine || 'Game', pinned: false, cat: 'game', kind: 'claude' });
      });
      return out;
    });
  }

  function launchTarget(t, btn) {
    var job;
    if (t.kind === 'project') {
      job = L.api('/api/projects/' + encodeURIComponent(t.id) + '/claude', { method: 'POST', body: {}, silent: true })
        .then(function () { L.toast('Claude is opening in ' + t.name, 'ok'); })
        .catch(function (err) {
          if (t.cat === 'game' && err.status === 404) return L.launch.claude(t.id);
          L.toast('Claude: ' + err.message, 'bad');
        });
    } else {
      job = L.launch.claude(t.id).catch(function () {});
    }
    return L.busy(btn, job);
  }

  function catIcon(t) { return t.pinned ? 'pin' : t.cat === 'game' ? 'gamepad' : t.cat === 'device' ? 'phone' : t.cat === 'docs' ? 'edit' : 'code'; }

  function openNewSession(btn) {
    L.busy(btn, sessionTargets().then(function (targets) {
      if (!targets.length) { L.toast('No projects found', 'warn'); return; }
      if (targets.length <= 10) {
        L.menu(btn, targets.map(function (t) {
          return { label: t.name, icon: catIcon(t), onClick: function () { launchTarget(t, btn); } };
        }));
        return;
      }
      openPicker(targets, btn);
    }));
  }

  function openPicker(targets, btn) {
    var body = document.createElement('div');
    body.className = 'ct-picker';
    body.innerHTML =
      '<label class="l-search ct-picker-search">' + L.icon('search', 16) + '<span class="l-sr">Search projects</span><input type="search" placeholder="Search projects…" autofocus></label>' +
      '<div class="ct-picker-list" role="listbox" aria-label="Projects"></div>';
    var input = body.querySelector('input');
    var list = body.querySelector('.ct-picker-list');
    var modal;
    function draw() {
      var q = input.value.trim().toLowerCase();
      var hits = targets.filter(function (t) { return !q || t.name.toLowerCase().indexOf(q) >= 0 || String(t.id).toLowerCase().indexOf(q) >= 0; });
      var lastGroup = null;
      list.innerHTML = hits.length ? hits.map(function (t, i) {
        var g = t.pinned ? 'Pinned' : t.cat === 'game' ? 'Games' : t.cat === 'app' ? 'Apps' : 'Other';
        var head = g !== lastGroup ? '<div class="l-label ct-picker-group">' + g + '</div>' : '';
        lastGroup = g;
        return head + '<button type="button" class="ct-picker-item" role="option" data-i="' + targets.indexOf(t) + '"' + (i === 0 ? ' data-first' : '') + '>' +
          L.icon(catIcon(t), 16) + '<span class="ct-picker-name">' + esc(t.name) + '</span><span class="ct-picker-sub">' + esc(t.sub) + '</span></button>';
      }).join('') : '<div class="l-empty"><p>No project matches “' + esc(input.value) + '”.</p></div>';
    }
    input.addEventListener('input', draw);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { var f = list.querySelector('[data-first]'); if (f) f.click(); }
      if (e.key === 'ArrowDown') { var n = list.querySelector('.ct-picker-item'); if (n) { e.preventDefault(); n.focus(); } }
    });
    list.addEventListener('keydown', function (e) {
      var items = Array.prototype.slice.call(list.querySelectorAll('.ct-picker-item'));
      var i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' && i < items.length - 1) { e.preventDefault(); items[i + 1].focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); if (i > 0) items[i - 1].focus(); else input.focus(); }
    });
    list.addEventListener('click', function (e) {
      var it = e.target.closest('.ct-picker-item');
      if (!it) return;
      var t = targets[Number(it.getAttribute('data-i'))];
      modal.close();
      launchTarget(t, btn);
    });
    draw();
    modal = L.modal({ title: 'New Claude session', body: body });
  }

  /* ---------- Lifecycle ---------- */
  var subscribed = false;
  function subscribe() {
    if (subscribed) return;
    subscribed = true;
    L.sse.on('agents-updated', onAgents);
    L.sse.on('agent-log-line', onLogLine);
    L.sse.onStatus(setLive);
  }

  function init(container) {
    root = container || document.getElementById('mode-claude');
    if (!root) return;
    loadPrefs();
    buildShell();
    subscribe();
    setLive(L.sse.status());
    loadAgents();
  }

  function onShow() {
    if (!root) return;
    stops.forEach(function (s) { s(); });
    // Load once now even if the window is in the background, then poll
    loadUsageSessions(); loadPlan(); loadSummaries();
    stops = [
      L.poll('claude', loadUsageSessions, 30000, { immediate: false }),
      L.poll('claude', loadPlan, 60000, { immediate: false }),
      L.poll('claude', loadSummaries, 60000, { immediate: false })
    ];
    if (knownPids !== null) loadAgents();
  }

  function onHide() {
    stops.forEach(function (s) { s(); });
    stops = [];
  }

  return { init: init, onShow: onShow, onHide: onHide };
})();
