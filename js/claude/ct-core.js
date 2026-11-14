/* ============================================================
   ct-core.js — shared Claude Count core (window.CT)

   Helpers used by every Claude view (state labels, model names,
   ANSI → theme classes, transcript entry HTML) and CT.data: ONE
   shared store for sessions, cost and plan data, so the Claude
   Count tab and the Main tab show the same numbers.

   CT.data
     .state                 { agents, byPid, knownPids, usageSessions, plan, summaries{range}, sse }
     .on(evt, fn) -> off    evts: agents, usage, plan, summary(range), log(data), sse(status)
     .loadAgents() .loadUsageSessions() .loadPlan() .loadSummary(range)
     .want(range)           a cost view needs this range kept fresh
     .start(tab) -> stop    poll while `tab` is visible (call from onShow, stop in onHide)
   Load order: after lumina-core.js, before ct-*.js and claude-tab.js.
   ============================================================ */
window.CT = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;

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

  /* ---------- Storage ---------- */
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  /* ---------- Session helpers ---------- */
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
  // Hover text: which session this is and how the monitor knows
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
  // Junk processes the monitor sometimes reports (helper .exe with no session or folder)
  function isRealAgent(a) { return !!(a && (a.cwd || a.sessionFile || !/\.exe$/i.test(a.name || ''))); }
  function unavailable(err) { return err && (err.status === 404 || err.status === 501); }
  function rangeLabel(id) { return (RANGES.filter(function (x) { return x.id === id; })[0] || RANGES[0]).label; }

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

  /* ---------- Transcript entries ---------- */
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

  // One transcript entry as HTML. view: 'chat' | 'cli'. Buttons use data-act="more".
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

  // "Show more" toggle for any container that renders textBlock()
  function toggleMore(btn) {
    var t = btn.previousElementSibling;
    if (!t) return;
    var collapsed = t.classList.toggle('is-collapsed');
    btn.textContent = collapsed ? 'Show more' : 'Show less';
  }

  /* ============================================================
     CT.data — shared store
     ============================================================ */
  var data = (function () {
    var st = {
      agents: [], byPid: {}, knownPids: null,
      usageSessions: null,      // array | 'unavailable' | 'error' | null (loading)
      plan: null,               // claude usage object | 'unavailable' | null
      summaries: {},            // range -> object | 'unavailable' | 'error' (missing = loading)
      sse: 'idle'
    };
    var fns = {};
    var wanted = { today: 1 };
    function on(evt, fn) {
      (fns[evt] = fns[evt] || []).push(fn);
      return function off() { fns[evt] = (fns[evt] || []).filter(function (f) { return f !== fn; }); };
    }
    function emit(evt, arg) {
      (fns[evt] || []).slice().forEach(function (fn) { try { fn(arg); } catch (e) { console.error('[CT] ' + evt, e); } });
    }

    function setAgents(raw) {
      var list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.agents) ? raw.agents : null);
      if (!list) return;
      list = list.filter(isRealAgent);
      var prevKnown = st.knownPids;
      st.agents = list.slice().sort(function (a, b) {
        var ea = isEnded(a) ? 1 : 0, eb = isEnded(b) ? 1 : 0;
        if (ea !== eb) return ea - eb;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });
      st.byPid = {};
      st.knownPids = {};
      st.agents.forEach(function (a) { st.byPid[a.pid] = a; st.knownPids[a.pid] = true; });
      if (L.tabs.setBadge) L.tabs.setBadge('claude', st.agents.filter(function (a) { return !isEnded(a) && isWaiting(a); }).length);
      emit('agents', { firstLoad: prevKnown === null, prevKnown: prevKnown || {} });
    }

    function loadAgents() {
      ensureSse();
      return L.api('/api/claude/agents', { silent: true }).then(setAgents);
    }
    function loadUsageSessions() {
      return L.api('/api/usage/claude/sessions', { silent: true }).then(function (d) {
        st.usageSessions = Array.isArray(d && d.sessions) ? d.sessions : [];
      }).catch(function (err) {
        st.usageSessions = unavailable(err) ? 'unavailable' : (Array.isArray(st.usageSessions) ? st.usageSessions : 'error');
      }).then(function () { emit('usage'); });
    }
    function loadPlan() {
      return L.api('/api/usage', { silent: true }).then(function (d) {
        st.plan = (d && d.claude) || {};
      }).catch(function (err) {
        st.plan = unavailable(err) ? 'unavailable' : (st.plan && st.plan !== 'unavailable' ? st.plan : 'unavailable');
      }).then(function () { emit('plan'); });
    }
    function loadSummary(range) {
      return L.api('/api/usage/claude/summary?range=' + encodeURIComponent(range), { silent: true }).then(function (d) {
        st.summaries[range] = d || {};
      }).catch(function (err) {
        var prev = st.summaries[range];
        st.summaries[range] = unavailable(err) ? 'unavailable' : (prev && typeof prev === 'object' ? prev : 'error');
      }).then(function () { emit('summary', range); });
    }
    function loadSummaries() {
      return Promise.all(Object.keys(wanted).map(loadSummary));
    }
    function want(range) {
      if (wanted[range]) return;
      wanted[range] = 1;
      loadSummary(range);
    }

    var sseOn = false;
    function ensureSse() {
      if (sseOn) return;
      sseOn = true;
      L.sse.on('agents-updated', setAgents);
      L.sse.on('agent-log-line', function (d) { emit('log', d); });
      L.sse.onStatus(function (s) { st.sse = s; emit('sse', s); });
    }

    // Poll while `tab` is visible. Loads once now, then on timers.
    function start(tab) {
      ensureSse();
      loadUsageSessions(); loadPlan(); loadSummaries();
      if (st.knownPids === null) loadAgents().catch(function () {});
      var stops = [
        L.poll(tab, loadUsageSessions, 30000, { immediate: false }),
        L.poll(tab, loadPlan, 60000, { immediate: false }),
        L.poll(tab, loadSummaries, 60000, { immediate: false })
      ];
      return function stop() { stops.forEach(function (s) { s(); }); };
    }

    // Cost row for a live session (by session id, else newest in the same folder since it started)
    function usageFor(a) {
      var us = st.usageSessions;
      if (!Array.isArray(us)) return null;
      var sid = sessionIdOf(a);
      var hit = null;
      if (sid) hit = us.filter(function (s) { return s.sessionId === sid; })[0] || null;
      if (!hit && a.cwd) {
        var cwd = normPath(a.cwd);
        var started = a.started ? Date.parse(a.started) : 0;
        us.forEach(function (s) {
          if (normPath(s.cwd) !== cwd) return;
          if (started && s.updatedAt && Date.parse(s.updatedAt) < started - 60000) return;
          if (!hit || Date.parse(s.updatedAt || 0) > Date.parse(hit.updatedAt || 0)) hit = s;
        });
      }
      return hit;
    }

    return {
      state: st, on: on, emit: emit,
      setAgents: setAgents, loadAgents: loadAgents, loadUsageSessions: loadUsageSessions,
      loadPlan: loadPlan, loadSummary: loadSummary, loadSummaries: loadSummaries,
      want: want, start: start, usageFor: usageFor, ensureSse: ensureSse
    };
  })();

  return {
    RANGES: RANGES, STATES: STATES,
    lsGet: lsGet, lsSet: lsSet, lsDel: lsDel,
    stateOf: stateOf, isWaiting: isWaiting, isEnded: isEnded, sessionIdOf: sessionIdOf,
    normPath: normPath, contextPct: contextPct, prettyModel: prettyModel, shortPath: shortPath,
    stripAnsi: stripAnsi, sessionTitle: sessionTitle, isRealAgent: isRealAgent, unavailable: unavailable,
    rangeLabel: rangeLabel, ansiToHtml: ansiToHtml, parseLogLine: parseLogLine, toolSummary: toolSummary,
    textBlock: textBlock, entryHtml: entryHtml, toggleMore: toggleMore,
    data: data
  };
})();
