/* ============================================================
   js/core/shell.js — app shell: tab bar, header actions,
   energy bars, status dots, detach/dock windows, deep links.
   Loaded after lumina-core.js and after every tab module.

   Tab modules expose a global object with:
     init(container)   once, the first time the tab is shown
     onShow(container) every time the tab becomes visible   (optional)
     onHide()          every time the tab is hidden          (optional)
   ============================================================ */
(function () {
  'use strict';
  var L = window.Lumina;

  var params = new URLSearchParams(location.search);
  var detachedMode = params.get('detach');
  var isDocked = params.get('docked') === 'true';
  L.isDetached = !!detachedMode;
  if (detachedMode) document.body.classList.add('is-detached');
  if (isDocked) document.body.classList.add('is-docked');

  function mod(name) { return window[name]; }
  function call(name, fn, arg) {
    var m = mod(name);
    if (m && typeof m[fn] === 'function') return m[fn](arg);
  }

  /* ---------- Tab definitions ---------- */
  var TABS = [
    { id: 'games', label: 'Main', icon: 'grid', module: 'GamesTab' },
    { id: 'pipeline', label: 'Pipeline', icon: 'pipeline', module: 'PipelineTab' },
    { id: 'claude', label: 'Claude Count', icon: 'claude', module: 'ClaudeTab' },
    { id: 'hunyuan', label: 'Hunyuan', icon: 'cube', module: 'HunyuanTab' },
    { id: 'audio', label: 'Audio', icon: 'music', module: 'AudioTab' },
    { id: 'kanban', label: 'Kanban', icon: 'board', module: 'KanbanTab' },
    { id: 'mobile', label: 'Mobile', icon: 'phone', module: 'MobileTab' }
  ];

  TABS.forEach(function (t) {
    L.tabs.register({
      id: t.id,
      label: t.label,
      icon: t.icon,
      init: function (el) {
        // Pipeline's "Generated" view re-uses the Hunyuan UI, so Hunyuan must exist first
        if (t.id === 'pipeline') {
          var hy = L.tabs.get('hunyuan');
          if (hy && !hy.inited) { hy.inited = true; call('HunyuanTab', 'init', document.getElementById('mode-hunyuan')); }
        }
        call(t.module, 'init', el);
      },
      onShow: function (el) {
        if (t.id === 'hunyuan') setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 60);
        call(t.module, 'onShow', el);
      },
      onHide: function () {
        call(t.module, 'onHide');
        // Pipeline borrows the Hunyuan UI for its "Generated" view; give it back on leave
        if (t.id === 'pipeline' && !(mod('PipelineTab') && mod('PipelineTab').onHide)) {
          var plHy = document.getElementById('pl-hunyuan-container');
          var stdHy = document.getElementById('mode-hunyuan');
          if (plHy && stdHy) while (plHy.firstChild) stdHy.appendChild(plHy.firstChild);
        }
      }
    });
  });

  /* ---------- Tab bar ---------- */
  var nav = document.getElementById('mode-tabs');
  var detachedWindows = {};

  function renderTabs() {
    if (!nav) return;
    nav.innerHTML = L.tabs.list().map(function (t) {
      return '<button type="button" class="l-tab' + (t.detached ? ' is-detached' : '') + '" data-tab="' + t.id + '"' +
        (L.tabs.current() === t.id ? ' aria-current="page"' : '') + '>' +
        (t.icon === 'claude' ? L.icon('claude', 16) : '') +
        '<span>' + L.esc(t.label) + '</span>' +
        '<span class="l-badge" data-badge="' + t.id + '" hidden></span>' +
        '<span class="tab-detach" data-detach="' + t.id + '" title="Open in a new window" role="button" aria-label="Open ' + L.esc(t.label) + ' in a new window">' + L.icon('external', 13) + '</span>' +
        '</button>';
    }).join('');
  }
  L.tabs.onChange(function (id) {
    if (!nav) return;
    nav.querySelectorAll('.l-tab').forEach(function (b) {
      if (b.dataset.tab === id) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
  });
  // Badge helper for tabs: L.tabs.setBadge('claude', 3) / setBadge('claude', 0)
  L.tabs.setBadge = function (id, n) {
    var b = document.querySelector('[data-badge="' + id + '"]');
    if (!b) return;
    b.hidden = !n;
    b.textContent = n > 99 ? '99+' : String(n || '');
  };

  if (nav) {
    nav.addEventListener('click', function (e) {
      var det = e.target.closest('[data-detach]');
      if (det) {
        e.preventDefault();
        e.stopPropagation();
        openDetachMenu(det, det.dataset.detach);
        return;
      }
      var btn = e.target.closest('.l-tab');
      if (!btn) return;
      var def = L.tabs.get(btn.dataset.tab);
      if (def && def.detached) {
        var w = detachedWindows[def.id];
        if (w && !w.closed) w.focus();
        return;
      }
      L.tabs.show(btn.dataset.tab);
    });
  }

  function openDetachMenu(anchor, id) {
    var items = [{ label: 'Open in new window', icon: 'external', onClick: function () { detach(id); } }];
    if (id !== 'games' && typeof window.luminaDockTab === 'function') {
      items.unshift({ label: 'Dock beside Main', icon: 'grid', onClick: function () { window.luminaDockTab(id); } });
    }
    L.menu(anchor, items);
  }

  function detach(id) {
    var w = window.open('lumina%20dashboard.html?detach=' + id, 'lumina-detach-' + id, 'width=1280,height=860');
    if (!w) return;
    detachedWindows[id] = w;
    L.tabs.get(id).detached = true;
    renderTabs();
    if (L.tabs.current() === id) L.tabs.show('games');
  }
  function reattach(id) {
    var def = L.tabs.get(id);
    if (def) def.detached = false;
    delete detachedWindows[id];
    renderTabs();
  }
  var channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('lumina-tabs') : null;
  if (!detachedMode) {
    if (channel) channel.addEventListener('message', function (ev) {
      if (ev.data && ev.data.type === 'tab-reattached') reattach(ev.data.mode);
    });
    setInterval(function () {
      Object.keys(detachedWindows).forEach(function (id) { if (detachedWindows[id].closed) reattach(id); });
    }, 2000);
  } else if (channel) {
    window.addEventListener('beforeunload', function () { channel.postMessage({ type: 'tab-reattached', mode: detachedMode }); });
  }

  /* ---------- Header actions ---------- */
  function on(id, fn) { var el = document.getElementById(id); if (el) el.addEventListener('click', function (e) { fn(el, e); }); }

  on('shell-home', function () { L.tabs.show('games'); });
  on('launch-claude-lumina', function (btn) { L.launch.claude('lumina', btn); });
  on('launch-claude-hunyuan', function (btn) { L.launch.claude('hunyuan', btn); });
  on('btn-theme', function () { L.theme.toggle(); });
  on('btn-settings', function (btn) { openMainMenu(btn); });
  on('btn-screenshot', function (btn) { screenshot(btn); });

  function syncThemeButton() {
    var b = document.getElementById('btn-theme');
    if (!b) return;
    var dark = L.theme.get() === 'dark';
    b.setAttribute('aria-checked', dark ? 'true' : 'false');
    b.title = dark ? 'Dark mode (click for light mode)' : 'Light mode (click for dark mode)';
  }
  L.theme.onChange(syncThemeButton);
  syncThemeButton();

  /* Screenshot → clipboard.
     Desktop app: native window capture (electron-preload captureWindow).
     Browser: one frame of this tab via screen sharing (the browser asks first).
     html2canvas was removed: it cannot parse modern CSS colours, froze the page
     and leaked a hidden copy of the page on every click. */
  function screenshot(btn) {
    if (btn.classList.contains('is-busy')) return;
    btn.classList.add('is-busy');
    var done = function () { btn.classList.remove('is-busy'); };
    var fail = function (err) {
      if (err && err.name === 'NotAllowedError') L.toast('Screenshot cancelled', 'info');
      else L.toast('Screenshot failed: ' + (err && err.message || err), 'bad');
    };
    var shellApi = window.luminaShell;
    if (shellApi && shellApi.captureWindow) {
      shellApi.captureWindow().then(function (r) {
        if (r && r.ok) L.toast('Screenshot copied (' + r.width + '×' + r.height + ')', 'ok');
        else fail(new Error('empty capture'));
      }, fail).then(done);
      return;
    }
    browserCapture().then(function () { L.toast('Screenshot copied', 'ok'); }, fail).then(done);
  }
  function browserCapture() {
    var md = navigator.mediaDevices;
    if (!md || !md.getDisplayMedia || !navigator.clipboard || typeof ClipboardItem === 'undefined') {
      return Promise.reject(new Error('not supported in this browser — use the Lumina desktop app or Win+Shift+S'));
    }
    return md.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' })
      .then(function (stream) {
        var video = document.createElement('video');
        video.muted = true; video.srcObject = stream;
        var stop = function () { stream.getTracks().forEach(function (t) { t.stop(); }); };
        return video.play().then(function () {
          return new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });
        }).then(function () {
          var canvas = document.createElement('canvas');
          canvas.width = video.videoWidth; canvas.height = video.videoHeight;
          canvas.getContext('2d').drawImage(video, 0, 0);
          stop();
          return new Promise(function (resolve, reject) {
            canvas.toBlob(function (blob) {
              if (!blob) return reject(new Error('empty capture'));
              navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(resolve, reject);
            }, 'image/png');
          });
        }, function (err) { stop(); throw err; });
      });
  }

  /* ---------- Main menu (☰) ---------- */
  var UI_KEY_RE = /^(lumina-|ct-|kb-|gm-|hy-|pl-|cr-|ib-|audio-)/;
  function uiPrefs() {
    var out = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (UI_KEY_RE.test(k)) out[k] = localStorage.getItem(k);
      }
    } catch (e) {}
    return out;
  }
  function saveSettings() {
    L.api('/api/settings', { errorPrefix: 'Save settings' }).then(function (server) {
      var data = { app: 'lumina', version: 1, savedAt: new Date().toISOString(), server: server, ui: uiPrefs() };
      var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'lumina-settings-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      L.toast('Settings saved to your Downloads folder', 'ok');
    }).catch(function () {});
  }
  function loadSettings() {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      if (!f) return;
      f.text().then(function (txt) {
        var data;
        try { data = JSON.parse(txt); } catch (e) { L.toast('That file is not valid JSON', 'bad'); return; }
        if (!data || data.app !== 'lumina' || !data.server) { L.toast('That file is not a Lumina settings backup', 'bad'); return; }
        L.confirm('Replace your current Lumina settings (scan folders, devices, pinned/hidden projects, view preferences) with the backup from ' +
          L.fmt.dateTime(data.savedAt) + '?', { title: 'Load settings', okLabel: 'Load settings' }).then(function (ok) {
          if (!ok) return;
          L.api('/api/settings', { method: 'POST', body: { settings: data.server }, errorPrefix: 'Load settings' }).then(function () {
            try { Object.keys(data.ui || {}).forEach(function (k) { if (UI_KEY_RE.test(k)) localStorage.setItem(k, data.ui[k]); }); } catch (e) {}
            L.toast('Settings loaded — reloading', 'ok');
            setTimeout(function () { location.reload(); }, 800);
          }).catch(function () {});
        });
      });
    });
    input.click();
  }
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
    else document.documentElement.requestFullscreen().catch(function () { L.toast('Full screen is not available here', 'warn'); });
  }
  function openMainMenu(btn) {
    var canQuit = !!(window.luminaShell && window.luminaShell.quit);
    var dark = L.theme.get() === 'dark';
    L.menu(btn, [
      { label: 'Save settings…', icon: 'check', onClick: saveSettings },
      { label: 'Load settings…', icon: 'folder', onClick: loadSettings },
      { label: 'Open settings file', icon: 'edit', onClick: function () { L.api('/api/open-path', { method: 'POST', body: { root: 'project', path: 'data/lumina.settings.json' } }).catch(function () {}); } },
      '-',
      { label: 'Reload Lumina', icon: 'refresh', onClick: function () { location.reload(); } },
      { label: document.fullscreenElement ? 'Exit full screen' : 'Full screen', icon: 'focus', onClick: toggleFullscreen },
      { label: dark ? 'Light mode' : 'Dark mode', icon: dark ? 'sun' : 'moon', onClick: function () { L.theme.toggle(); } },
      '-',
      { label: canQuit ? 'Exit Lumina' : 'Exit (desktop app only)', icon: 'power', danger: canQuit, disabled: !canQuit, onClick: function () { window.luminaShell.quit(); } }
    ]);
  }

  /* ---------- Header search (games, projects, tabs) ---------- */
  (function headerSearch() {
    var input = document.getElementById('shell-search-input');
    if (!input) return;
    var panel = null, items = [], active = 0, timer = null;

    function close() {
      if (panel) { panel.remove(); panel = null; }
      input.setAttribute('aria-expanded', 'false');
    }
    function position() {
      if (!panel) return;
      var r = input.closest('.shell-search').getBoundingClientRect();
      panel.style.width = Math.max(440, Math.min(r.width, 720)) + 'px';
      panel.style.top = (r.bottom + 6) + 'px';
      panel.style.left = Math.max(8, Math.min(r.left, window.innerWidth - panel.offsetWidth - 8)) + 'px';
    }
    function score(name, q) {
      var n = String(name || '').toLowerCase();
      if (n === q) return 0;
      if (n.indexOf(q) === 0) return 1;
      if (n.split(/[\s\-_]+/).some(function (w) { return w.indexOf(q) === 0; })) return 2;
      return n.indexOf(q) >= 0 ? 3 : -1;
    }
    function claudeFor(it, btn) {
      if (it.kind === 'game') return L.launch.claude(it.id, btn);
      return L.launch.project(it.id, 'claude', btn).then(function () { L.toast('Claude is opening in ' + it.name, 'ok'); }).catch(function () {});
    }
    function runFor(it, btn) {
      if (it.kind === 'game') return L.busy(btn, L.api('/launch/' + encodeURIComponent(it.id))).then(function () { L.toast('Launching ' + it.name, 'ok'); }).catch(function () {});
      return L.launch.project(it.id, 'run', btn).then(function () { L.toast('Starting ' + it.name, 'ok'); }).catch(function () {});
    }
    function projectMenu(it, anchor) {
      var p = it.p;
      var acts = [{ label: 'Open Claude here', icon: 'claude', onClick: function () { claudeFor(it); } }];
      if (p.canRun) acts.push({ label: 'Run', icon: 'play', onClick: function () { runFor(it); } });
      acts.push({ label: 'VS Code', icon: 'code', onClick: function () { L.launch.project(p.id, 'vscode').catch(function () {}); } });
      acts.push({ label: 'Terminal', icon: 'terminal', onClick: function () { L.launch.project(p.id, 'terminal').catch(function () {}); } });
      acts.push({ label: 'Folder', icon: 'folder', onClick: function () { L.launch.project(p.id, 'folder').catch(function () {}); } });
      L.menu(anchor, acts);
    }
    function primary(it) {
      close();
      input.value = '';
      if (it.kind === 'game') { L.tabs.show('games'); location.hash = 'games/' + it.id; }
      else if (it.kind === 'tab') L.tabs.show(it.id);
      else projectMenu(it, input);
    }
    function render() {
      var q = input.value.trim().toLowerCase();
      if (!q) { close(); return; }
      Promise.all([
        L.store.projects().catch(function () { return { projects: [] }; }),
        L.store.games().catch(function () { return []; })
      ]).then(function (res) {
        if (input.value.trim().toLowerCase() !== q) return;
        var projects = (res[0] && res[0].projects) || [];
        var games = Array.isArray(res[1]) ? res[1] : [];
        var out = [];
        games.forEach(function (g) {
          var sc = score(g.name || g.id, q);
          if (sc >= 0) out.push({ kind: 'game', id: g.id, name: g.name || g.id, sub: [g.engine, g.phase].filter(Boolean).join(' · '), thumb: g.art && g.art.thumbnail, sc: sc });
        });
        projects.forEach(function (p) {
          if (p.category === 'game' || p.hidden) return;
          var sc = score(p.name || p.id, q);
          if (sc >= 0) out.push({ kind: 'project', id: p.id, name: p.name, sub: p.typeLabel || p.category, p: p, sc: sc + 0.1 });
        });
        L.tabs.list().forEach(function (t) {
          var sc = score(t.label, q);
          if (sc >= 0) out.push({ kind: 'tab', id: t.id, name: t.label, sub: 'Tab', sc: sc + 0.5 });
        });
        var order = { game: 0, project: 1, tab: 2 };
        out.sort(function (a, b) { return order[a.kind] - order[b.kind] || a.sc - b.sc || a.name.localeCompare(b.name); });
        items = out.slice(0, 14);
        active = 0;
        draw();
      });
    }
    function draw() {
      if (!panel) {
        panel = document.createElement('div');
        panel.className = 'shell-results';
        panel.id = 'shell-search-results';
        panel.setAttribute('role', 'listbox');
        document.body.appendChild(panel);
        panel.addEventListener('mousedown', function (e) { e.preventDefault(); });
        panel.addEventListener('click', function (e) {
          var row = e.target.closest('.shell-result');
          if (!row) return;
          var it = items[+row.dataset.i];
          var btn = e.target.closest('[data-act]');
          if (btn && btn.dataset.act === 'claude') { close(); claudeFor(it); return; }
          if (btn && btn.dataset.act === 'run') { close(); runFor(it); return; }
          primary(it);
        });
      }
      input.setAttribute('aria-expanded', 'true');
      if (!items.length) {
        panel.innerHTML = '<div class="l-empty"><p>No games or projects match.</p></div>';
      } else {
        var html = '', lastKind = null;
        var labels = { game: 'Games', project: 'Projects', tab: 'Tabs' };
        items.forEach(function (it, i) {
          if (it.kind !== lastKind) { html += '<div class="shell-results-group">' + labels[it.kind] + '</div>'; lastKind = it.kind; }
          var ini = (it.name || '?').replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).map(function (w) { return w.charAt(0); }).join('').slice(0, 2).toUpperCase();
          html += '<div class="shell-result' + (i === active ? ' is-active' : '') + '" role="option" data-i="' + i + '" aria-selected="' + (i === active) + '">' +
            '<span class="shell-result-ini">' + (it.thumb ? '<img src="/' + L.esc(it.thumb) + '" alt="">' : L.esc(ini)) + '</span>' +
            '<span class="shell-result-main"><b>' + L.esc(it.name) + '</b><span>' + L.esc(it.sub || '') + '</span></span>' +
            (it.kind !== 'tab' ? '<button type="button" class="l-icon-btn sm claude" data-act="claude" aria-label="Open Claude in ' + L.esc(it.name) + '">' + L.icon('claude', 16) + '</button>' : '') +
            ((it.kind === 'game' || (it.p && it.p.canRun)) ? '<button type="button" class="l-icon-btn sm" data-act="run" aria-label="' + (it.kind === 'game' ? 'Play ' : 'Run ') + L.esc(it.name) + '">' + L.icon('play', 14) + '</button>' : '') +
            '</div>';
        });
        panel.innerHTML = html;
      }
      position();
      var a = panel.querySelector('.is-active');
      if (a) a.scrollIntoView({ block: 'nearest' });
    }
    input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(render, 60); });
    input.addEventListener('focus', function () { if (input.value.trim()) render(); });
    input.addEventListener('blur', function () { setTimeout(close, 120); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { close(); input.blur(); return; }
      if (!panel || !items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); primary(items[active]); }
    });
    window.addEventListener('resize', position);
    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); input.focus(); input.select(); }
    });
  })();


  /* ---------- Usage section: collapsed shows Claude only ---------- */
  (function usageToggle() {
    var wrap = document.getElementById('shell-usage');
    var btn = document.getElementById('usage-toggle');
    if (!wrap || !btn) return;
    function apply(open) {
      wrap.classList.toggle('is-collapsed', !open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.title = open ? 'Hide ChatGPT and ComfyUI' : 'Show ChatGPT and ComfyUI';
    }
    var open = false;
    try { open = localStorage.getItem('lumina-usage-expanded') === '1'; } catch (e) {}
    apply(open);
    btn.addEventListener('click', function () {
      open = !open;
      try { localStorage.setItem('lumina-usage-expanded', open ? '1' : '0'); } catch (e) {}
      apply(open);
    });
  })();

  /* ---------- Energy bars + status dots ----------
     GET /api/usage →
       { claude:  { fiveHour: { usedPct, resetsAt }, sevenDay: { usedPct, resetsAt }, updatedAt },
         chatgpt: { connected: false, url },
         comfyui: { online, queueRunning, queuePending, vramFree, vramTotal } }
     GET /api/devices/batocera/status → { state: 'ok'|'warn'|'off', ssh, claudeSession } */
  function level(pct) { return pct > 50 ? 'ok' : pct > 20 ? 'warn' : 'bad'; }
  function usedLevel(pct) { return pct < 60 ? 'ok' : pct < 85 ? 'warn' : 'bad'; }
  function renderEnergy(id, cfg) {
    var el = document.getElementById(id);
    if (!el) return;
    var pct = cfg.pct;
    var none = pct === null || pct === undefined;
    var on = none ? 0 : Math.round(Math.max(0, Math.min(100, pct)) / 10);
    var segs = '';
    for (var i = 0; i < 10; i++) segs += '<span' + (i < on ? ' class="on"' : '') + '></span>';
    el.classList.toggle('is-off', !!cfg.off);
    el.title = cfg.title || '';
    if (cfg.href) el.dataset.href = cfg.href; else delete el.dataset.href;
    el.innerHTML =
      '<span class="energy-head">' + cfg.icon + '<span class="energy-name">' + L.esc(cfg.name) + '</span><span class="energy-value">' + L.esc(cfg.value) + '</span></span>' +
      '<span class="energy-bar" data-level="' + (none ? '' : (cfg.used ? usedLevel(pct) : level(pct))) + '" role="img" aria-label="' + L.esc(cfg.aria || cfg.title || cfg.name) + '">' + segs + '</span>' +
      (cfg.sub ? '<span class="energy-sub">' + L.esc(cfg.sub) + '</span>' : '');
  }

  /* Claude usage popover (like claude.ai's usage page). Shows USED percentages. */
  var claudeUsage = null, usagePop = null;
  function resetText(iso, withDay) {
    if (!iso) return 'Reset time not known yet';
    var d = new Date(iso);
    if (isNaN(d)) return 'Reset time not known yet';
    var t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    var sameDay = d.toDateString() === new Date().toDateString();
    if (sameDay && !withDay) return 'Resets at ' + t;
    return 'Resets ' + (sameDay ? 'today' : d.toLocaleDateString([], { weekday: 'long' })) + ' ' + t;
  }
  function popRow(label, w, withDay) {
    var has = w && w.usedPct !== null && w.usedPct !== undefined;
    var pct = has ? Math.max(0, Math.min(100, Math.round(w.usedPct))) : 0;
    return '<div class="cu-row"><div class="cu-line"><span class="cu-label">' + L.esc(label) + '</span><span class="cu-val">' + (has ? pct + '% used' : 'No data') + '</span></div>' +
      '<div class="cu-bar" data-level="' + (has ? usedLevel(pct) : '') + '" role="progressbar" aria-label="' + L.esc(label) + '" aria-valuemin="0" aria-valuemax="100"' + (has ? ' aria-valuenow="' + pct + '"' : '') + '><span style="width:' + pct + '%"></span></div>' +
      '<div class="cu-reset">' + L.esc(has ? resetText(w.resetsAt, withDay) : 'Not reported yet') + '</div></div>';
  }
  function closeUsagePop() {
    if (!usagePop) return;
    document.removeEventListener('mousedown', usagePop._out, true);
    document.removeEventListener('keydown', usagePop._key, true);
    if (usagePop.parentNode) usagePop.parentNode.removeChild(usagePop);
    usagePop = null;
    var b = document.getElementById('energy-claude');
    if (b) b.setAttribute('aria-expanded', 'false');
  }
  function openUsagePop() {
    var anchor = document.getElementById('energy-claude');
    if (!anchor) return;
    if (usagePop) { closeUsagePop(); return; }
    if (L.closeMenu) L.closeMenu();
    var c = claudeUsage || {};
    var p = document.createElement('div');
    p.className = 'cu-pop';
    p.setAttribute('role', 'dialog');
    p.setAttribute('aria-label', 'Claude usage');
    p.tabIndex = -1;
    var has = c.fiveHour || c.sevenDay;
    p.innerHTML = '<div class="cu-title">' + L.icon('claude', 16) + '<span>Claude usage</span></div>' +
      (has
        ? popRow('Current session (5-hour window)', c.fiveHour, false) + popRow('This week', c.sevenDay, true) +
          '<div class="cu-note">Numbers come from your Claude Code sessions' + (c.updatedAt ? ' and were updated at ' + L.fmt.time(c.updatedAt) : '') + '. They only change while Claude Code is running.</div>'
        : '<div class="cu-empty">No usage data yet. It appears after a Claude Code session sends its first reply.</div>');
    document.body.appendChild(p);
    var r = anchor.getBoundingClientRect(), pr = p.getBoundingClientRect();
    p.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pr.width - 8)) + 'px';
    p.style.top = (r.bottom + 8) + 'px';
    usagePop = p;
    anchor.setAttribute('aria-expanded', 'true');
    p._out = function (e) { if (!p.contains(e.target) && !anchor.contains(e.target)) closeUsagePop(); };
    p._key = function (e) { if (e.key === 'Escape') { closeUsagePop(); anchor.focus(); } };
    setTimeout(function () { document.addEventListener('mousedown', p._out, true); }, 0);
    document.addEventListener('keydown', p._key, true);
    p.focus();
  }
  (function () {
    var b = document.getElementById('energy-claude');
    if (!b) return;
    b.setAttribute('aria-haspopup', 'dialog');
    b.setAttribute('aria-expanded', 'false');
    b.style.cursor = 'pointer';
    b.addEventListener('click', openUsagePop);
  })();

  function renderUsage(u) {
    u = u || {};
    var c = u.claude || {};
    claudeUsage = c;
    var fh = c.fiveHour, sd = c.sevenDay;
    function has(w) { return w && w.usedPct !== null && w.usedPct !== undefined; }
    if (has(fh) || has(sd)) {
      var fu = has(fh) ? L.fmt.pct(fh.usedPct) : '—', su = has(sd) ? L.fmt.pct(sd.usedPct) : '—';
      renderEnergy('energy-claude', {
        name: 'Claude', icon: L.icon('claude', 16), pct: has(fh) ? fh.usedPct : null, used: true,
        value: '5h ' + fu + ' · wk ' + su,
        title: 'Claude plan, percent used. 5h = current 5-hour session: ' + fu + ' used. wk = this week: ' + su + ' used. Click for details.',
        aria: 'Claude usage: ' + fu + ' of the 5-hour session used, ' + su + ' of the week used'
      });
    } else {
      renderEnergy('energy-claude', { name: 'Claude', icon: L.icon('claude', 16), pct: null, value: 'no data', off: true, title: 'Usage appears after a Claude session sends its first reply. Click for details.' });
    }
    var g = u.chatgpt || {};
    renderEnergy('energy-chatgpt', g.connected && g.leftPct !== undefined ? {
      name: 'ChatGPT', icon: L.icon('chat', 16), pct: g.leftPct, value: L.fmt.pct(g.leftPct), sub: g.sub || ''
    } : {
      name: 'ChatGPT', icon: L.icon('chat', 16), pct: null, value: 'Open', sub: 'Not connected', off: true,
      href: g.url || 'https://chatgpt.com/', title: "ChatGPT doesn't share usage with other apps. Click to open ChatGPT."
    });
    var cf = u.comfyui || {};
    if (cf.online) {
      var free = cf.vramTotal ? Math.round(100 * cf.vramFree / cf.vramTotal) : null;
      var q = (cf.queueRunning || 0) + (cf.queuePending || 0);
      renderEnergy('energy-comfyui', {
        name: 'ComfyUI', icon: L.icon('nodes', 16), pct: free, value: q ? q + ' queued' : 'Idle',
        sub: cf.vramTotal ? 'VRAM ' + L.fmt.bytes(cf.vramFree) + ' / ' + L.fmt.bytes(cf.vramTotal) + ' free' : 'online',
        title: 'ComfyUI online' + (free !== null ? ', ' + free + '% VRAM free' : '')
      });
    } else {
      renderEnergy('energy-comfyui', { name: 'ComfyUI', icon: L.icon('nodes', 16), pct: null, value: 'Offline', sub: 'not running', off: true, title: 'ComfyUI is not running' });
    }
  }
  document.addEventListener('click', function (e) {
    var en = e.target.closest('.energy[data-href]');
    if (en) window.open(en.dataset.href, '_blank', 'noopener');
  });

  function refreshStatus() {
    L.api('/api/usage', { silent: true })
      .then(renderUsage)
      .catch(function () { renderUsage({}); });
  }
  if (!isDocked) {
    renderUsage({});
    L.poll(null, refreshStatus, 30000, { always: true });
  }

  /* ---------- Claude badge from startup (ClaudeTab keeps it exact once opened) ---------- */
  if (!isDocked) {
    L.sse.on('agents-updated', function (d) {
      var agents = (d && d.agents) || [];
      var n = agents.filter(function (a) {
        return (a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission') &&
          !/terminated|ended|archived/i.test(String(a.status || ''));
      }).length;
      L.tabs.setBadge('claude', n);
    });
  }

  /* ---------- Start ---------- */
  renderTabs();
  function initialTab() {
    if (detachedMode && L.tabs.get(detachedMode)) return detachedMode;
    var hash = (location.hash || '').replace(/^#/, '').split('/')[0];
    if (hash === 'lumina') hash = 'games';
    if (L.tabs.get(hash)) return hash;
    var last = null;
    try { last = localStorage.getItem('lumina-last-tab'); } catch (e) {}
    return L.tabs.get(last) ? last : 'games';
  }
  if (detachedMode) document.title = (L.tabs.get(detachedMode) || {}).label + ' — LUMINA';
  L.tabs.show(initialTab(), { noHash: !!detachedMode });
  window.addEventListener('hashchange', function () {
    var id = (location.hash || '').replace(/^#/, '').split('/')[0];
    if (L.tabs.get(id)) L.tabs.show(id, { noHash: true });
  });
})();
