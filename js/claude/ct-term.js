/* ============================================================
   ct-term.js — live Claude terminals inside Lumina (CT.Term)

   Sessions Lumina runs itself live in a server-side pseudo-terminal
   (server/routes/claude-terminal.js). This module keeps the list of
   those terminals, starts / moves / pops them out, and mounts an
   xterm.js view (js/vendor/xterm, loaded on first use) that talks to
   the server over a WebSocket. Output is replayed on (re)connect, so a
   page reload shows the recent screen and stays interactive.

   A terminal's pid is the pid claude-monitor reports for the session,
   so panels look terminals up by pid: CT.Term.forPid(pid).

   CT.Term
     .refresh() -> Promise          reload the terminal list (on agent updates)
     .available() .forPid(pid) .on('change', fn)
     .start(body) -> Promise<term>  { project } | { target } | { resume } (no confirm)
     .moveIn(agent, btn)            confirm, end the outside process, continue here
     .openHere(sid, btn)            resume a past session here
     .popOut(term, agent, btn)      confirm, end it here, reopen in a terminal window
     .mount(el, term) -> view       { term, focus(), send(text), sendLine(text), dispose(), connected() }
   Theme: colours read from CSS tokens, re-read on Lumina.theme change.
   ============================================================ */
CT.Term = (function () {
  'use strict';
  var L = window.Lumina;

  var st = { loaded: false, available: false, error: null, list: [], byPid: {} };
  var fns = {};
  var views = [];
  var inflight = null, again = false;
  var xtermReady = null;

  function on(evt, fn) { (fns[evt] = fns[evt] || []).push(fn); }
  function emit(evt, arg) { (fns[evt] || []).forEach(function (fn) { try { fn(arg); } catch (e) { console.error('[CT.Term]', e); } }); }

  /* ---------- List ---------- */
  function setList(d) {
    st.loaded = true;
    st.available = !!(d && d.available);
    st.error = (d && d.error) || null;
    st.list = (d && Array.isArray(d.terminals)) ? d.terminals : [];
    st.byPid = {};
    st.list.forEach(function (t) { if (t.running || !st.byPid[t.pid]) st.byPid[t.pid] = t; });
    emit('change');
  }
  // Coalesced: at most one request in flight, one follow-up queued
  function refresh() {
    if (inflight) { again = true; return inflight; }
    inflight = L.api('/api/claude/terminals', { silent: true }).then(setList, function (err) {
      if (err && err.status === 404) setList({ available: false, error: 'Not supported by this Lumina server', terminals: [] });
    }).then(function () {
      inflight = null;
      if (again) { again = false; return refresh(); }
    });
    return inflight;
  }
  function remember(t) {
    if (!t) return;
    st.list = st.list.filter(function (x) { return x.id !== t.id; }).concat([t]);
    st.byPid[t.pid] = t;
    emit('change');
  }
  function forPid(pid) { return st.byPid[pid] || null; }

  /* ---------- Actions ---------- */
  function start(body) {
    return L.api('/api/claude/terminals', { method: 'POST', body: body, silent: true }).then(function (r) {
      remember(r && r.terminal);
      // The monitor rescans shortly after; load agents then so the panel opens quickly
      CT.data.loadAgents().catch(function () {});
      return r && r.terminal;
    });
  }

  function moveIn(a, btn) {
    if (!a) return Promise.resolve(null);
    return L.confirm('This ends the Claude process in its outside terminal window (PID ' + a.pid + ') and continues the same conversation here, inside Lumina. Anything Claude is doing right now in that window is stopped. The outside window may stay open with a command prompt; you can close it.',
      { title: 'Move ' + (a.name || 'session') + ' into Lumina?', okLabel: 'Move into Lumina' }).then(function (ok) {
      if (!ok) return null;
      return L.busy(btn, start({ move: a.pid }).then(function (t) {
        if (CT.Panels && CT.Panels.adopt) CT.Panels.adopt(a.pid, t.pid);
        L.toast((a.name || 'Session') + ' now runs inside Lumina', 'ok');
        return t;
      }, function (err) { L.toast('Move into Lumina: ' + err.message, 'bad'); return null; }));
    });
  }

  function openHere(sid, btn) {
    return L.busy(btn, start({ resume: sid }).then(function (t) {
      L.toast('Session opened inside Lumina', 'ok');
      return t;
    }));
  }

  function popOut(t, a, btn) {
    if (!t) return Promise.resolve(false);
    var name = (a && a.name) || t.title || 'session';
    return L.confirm('This ends the Claude process running inside Lumina and continues the same conversation in a new terminal window. Anything Claude is doing right now is stopped.',
      { title: 'Pop ' + name + ' out to a window?', okLabel: 'Pop out' }).then(function (ok) {
      if (!ok) return false;
      return L.busy(btn, L.api('/api/claude/terminals/' + encodeURIComponent(t.id) + '/popout', { method: 'POST', body: {}, silent: true }).then(function () {
        L.toast(name + ' opened in a terminal window', 'ok');
        refresh();
        CT.data.loadAgents().catch(function () {});
        return true;
      }, function (err) { L.toast('Pop out: ' + err.message, 'bad'); return false; }));
    });
  }

  /* ---------- xterm.js (vendored, loaded once) ---------- */
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }
  function loadXterm() {
    if (xtermReady) return xtermReady;
    if (!document.querySelector('link[data-xterm]')) {
      var l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = 'js/vendor/xterm/xterm.css';
      l.setAttribute('data-xterm', '');
      document.head.appendChild(l);
    }
    xtermReady = (window.Terminal ? Promise.resolve() : loadScript('js/vendor/xterm/xterm.js'))
      .then(function () { return window.FitAddon ? null : loadScript('js/vendor/xterm/addon-fit.js'); })
      .catch(function (err) { xtermReady = null; throw err; });
    return xtermReady;
  }

  function tok(n) { return L.theme.token(n); }
  function theme() {
    return {
      background: tok('--panel-3'), foreground: tok('--text'),
      cursor: tok('--accent'), cursorAccent: tok('--panel-3'),
      selectionBackground: tok('--accent-soft'), selectionForeground: tok('--text'),
      black: tok('--text'), red: tok('--c-red'), green: tok('--c-green'), yellow: tok('--c-gold'),
      blue: tok('--c-blue'), magenta: tok('--c-purple'), cyan: tok('--c-teal'), white: tok('--muted'),
      brightBlack: tok('--faint'), brightRed: tok('--bad'), brightGreen: tok('--ok'), brightYellow: tok('--warn'),
      brightBlue: tok('--accent'), brightMagenta: tok('--accent-2'), brightCyan: tok('--c-teal'), brightWhite: tok('--muted')
    };
  }
  L.theme.onChange(function () {
    var th = theme();
    views.forEach(function (v) { if (v.term) v.term.options.theme = th; });
  });

  /* ---------- View ---------- */
  function mount(el, t) {
    var v = { id: t.id, el: el, term: null, fit: null, ws: null, disposed: false, open: false, ended: !t.running, ro: null, raf: 0, cols: 0, rows: 0 };
    views.push(v);
    el.innerHTML = '<div class="ct-term-status" data-r="tstatus">Starting the terminal…</div>';
    // Keys typed in the terminal belong to it: stop them reaching Lumina's page shortcuts
    el.addEventListener('keydown', function (e) { e.stopPropagation(); });

    function status(text) {
      var s = el.querySelector('.ct-term-status');
      if (!text) { if (s) s.remove(); return; }
      if (!s) { s = document.createElement('div'); s.className = 'ct-term-status'; el.appendChild(s); }
      s.textContent = text;
    }
    v.status = status;

    loadXterm().then(function () {
      if (v.disposed) return;
      var term = new window.Terminal({
        fontFamily: tok('--mono') || 'Consolas, monospace',
        fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000,
        allowProposedApi: false, convertEol: false, theme: theme(),
        // Claude Code picks its own colours (often made for dark terminals): keep them readable on both themes
        minimumContrastRatio: 4.5
      });
      var fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      var box = document.createElement('div');
      box.className = 'ct-term-xterm';
      el.insertBefore(box, el.firstChild);
      term.open(box);
      v.term = term; v.fit = fit;
      // Ctrl+C copies when text is selected; Ctrl+V / Ctrl+Shift+V paste through the browser
      term.attachCustomKeyEventHandler(function (e) {
        if (e.type !== 'keydown') return true;
        var k = (e.key || '').toLowerCase();
        if ((e.ctrlKey || e.metaKey) && k === 'c' && (e.shiftKey || term.hasSelection())) {
          var sel = term.getSelection();
          if (sel && navigator.clipboard) navigator.clipboard.writeText(sel).catch(function () {});
          term.clearSelection();
          e.preventDefault();
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && k === 'v') return false;
        return true;
      });
      term.onData(function (d) { send(d); });
      if (window.ResizeObserver) {
        v.ro = new ResizeObserver(function () { schedFit(); });
        v.ro.observe(el);
      }
      connect();
    }).catch(function (err) { status('Could not load the terminal: ' + err.message); });

    function schedFit() {
      if (v.raf || v.disposed) return;
      v.raf = requestAnimationFrame(function () { v.raf = 0; doFit(); });
    }
    function doFit() {
      if (!v.term || v.disposed || !el.clientWidth || !el.clientHeight) return; // hidden: refit when shown
      try { v.fit.fit(); } catch (e) { return; }
      if (v.term.cols !== v.cols || v.term.rows !== v.rows) {
        v.cols = v.term.cols; v.rows = v.term.rows;
        wsSend({ t: 'r', cols: v.cols, rows: v.rows });
      }
    }
    v.fitNow = doFit;

    function wsSend(obj) {
      if (v.ws && v.ws.readyState === 1) v.ws.send(JSON.stringify(obj));
    }
    function send(d) { if (!v.ended) wsSend({ t: 'i', d: d }); }
    v.send = send;

    function connect() {
      if (v.disposed || (v.ws && v.ws.readyState <= 1)) return;
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var ws = new WebSocket(proto + '//' + location.host + '/api/claude/terminals/' + encodeURIComponent(v.id) + '/ws');
      v.ws = ws;
      ws.onopen = function () { v.open = true; };
      ws.onmessage = function (e) {
        var m;
        try { m = JSON.parse(e.data); } catch (err) { return; }
        if (m.t === 'replay') {
          v.term.reset();
          status(m.d ? '' : (m.running ? 'Waiting for Claude…' : ''));
          if (m.d) v.term.write(m.d);
          v.cols = 0; v.rows = 0;   // force a resize message for this connection
          doFit();
          if (!m.running) ended(m.code);
        } else if (m.t === 'o') {
          status('');
          v.term.write(m.d);
        } else if (m.t === 'x') {
          ended(m.code);
        }
      };
      ws.onclose = function (e) {
        v.open = false;
        if (v.disposed) return;
        if (e.code === 4000) { connect(); return; }     // too far behind: reconnect + replay
        if (!v.ended) status('Disconnected from Lumina’s terminal. It reconnects when the session list updates.');
      };
    }
    v.reconnect = connect;

    function ended(code) {
      if (v.ended && v.term && v.term._ctEndShown) return;
      v.ended = true;
      if (v.term && !v.term._ctEndShown) {
        v.term._ctEndShown = true;
        v.term.write('\r\n\x1b[2m[Claude ended' + (code !== null && code !== undefined ? ', exit code ' + code : '') + ']\x1b[0m\r\n');
      }
    }

    v.focus = function () { if (v.term) v.term.focus(); };
    // Chat-view reply box: type the text, then Enter (separate write so the TUI sees a keypress, not a paste)
    v.sendLine = function (text) {
      if (v.ended || !v.open) return false;
      send(text);
      setTimeout(function () { send('\r'); }, 120);
      return true;
    };
    v.connected = function () { return v.open; };
    v.dispose = function () {
      v.disposed = true;
      if (v.raf) cancelAnimationFrame(v.raf);
      if (v.ro) v.ro.disconnect();
      if (v.ws) { try { v.ws.close(); } catch (e) { /* closed */ } }
      if (v.term) v.term.dispose();
      views = views.filter(function (x) { return x !== v; });
      el.innerHTML = '';
    };
    return v;
  }

  // Views whose socket dropped reconnect when the list says the terminal still runs
  on('change', function () {
    views.forEach(function (v) {
      var t = st.list.filter(function (x) { return x.id === v.id; })[0];
      if (t && t.running && !v.open && v.term && !v.disposed) v.reconnect();
    });
  });

  return {
    state: st, on: on, refresh: refresh, forPid: forPid,
    available: function () { return st.available; },
    loaded: function () { return st.loaded; },
    start: start, moveIn: moveIn, openHere: openHere, popOut: popOut, mount: mount
  };
})();
