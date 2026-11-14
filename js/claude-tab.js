/* ============================================================
   claude-tab.js — Claude Count tab (window.ClaudeTab)

   Thin tab shell: lays out the page and wires the shared parts.
     CT.Summary  (js/claude/ct-summary.js)  KPI row — also on Main
     CT.Panels   (js/claude/ct-panels.js)   live session panels
     CT.Costs    (js/claude/ct-costs.js)    cost breakdown
     CT.data     (js/claude/ct-core.js)     shared store + polling
   This file owns the toolbar (chips, refresh, layout + Snap,
   New session). Slots left for other views: data-ref="viewSlot"
   (toolbar start) and data-ref="history" (below the panels).
   Styles: css/tabs/claude.css + css/tabs/ct-shared.css.
   ============================================================ */
var ClaudeTab = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;
  var D = CT.data;

  var root = null, els = {}, stop = null;

  /* ---------- Shell ---------- */
  function buildShell() {
    root.innerHTML =
      '<div class="ct-root">' +
        '<section aria-label="Session summary" data-ref="kpis"></section>' +
        '<div class="l-card ct-toolbar">' +
          '<div class="ct-view-slot" data-ref="viewSlot"></div>' +
          '<div class="ct-chips" role="group" aria-label="Sessions shown as panels" data-ref="chips"></div>' +
          '<span class="shell-spacer"></span>' +
          '<button type="button" class="l-icon-btn sm" data-act="refresh" title="Re-scan sessions" aria-label="Re-scan sessions">' + L.icon('refresh', 16) + '</button>' +
          '<div class="l-seg ct-layout-seg" role="group" aria-label="Panel layout" data-ref="layout">' +
            CT.Panels.LAYOUTS.map(function (x) { return '<button type="button" data-layout="' + x.id + '" aria-pressed="false" title="' + esc(x.title) + '">' + x.label + '</button>'; }).join('') +
            '<button type="button" class="ct-snap" data-act="snap" aria-pressed="false" hidden title="Snap moves and resizes to a grid">Snap</button>' +
          '</div>' +
          '<button type="button" class="l-claude-btn sm" data-act="new-session" aria-haspopup="menu">' +
            '<span class="ico">' + L.icon('claude', 20, { color: 'currentColor' }) + '</span>New session' + L.icon('chevron', 14) +
          '</button>' +
        '</div>' +
        '<div class="ct-panels" data-ref="panels"></div>' +
        '<div class="ct-history-host" data-ref="history" hidden></div>' +
      '</div>';
    els = {};
    root.querySelectorAll('[data-ref]').forEach(function (el) { els[el.getAttribute('data-ref')] = el; });
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', CT.Panels.handleKeydown);
    root.addEventListener('submit', CT.Panels.handleSubmit);
    CT.Summary.mount(els.kpis);
    CT.Panels.init(els.panels, els.layout);
    CT.History.mount(els.viewSlot, els.history, root.querySelector('.ct-root'));
    renderChips();
  }

  /* ---------- Chips ---------- */
  function renderChips() {
    if (!els.chips) return;
    var st = D.state;
    var focusedPid = document.activeElement && document.activeElement.closest && document.activeElement.closest('.ct-chip') ?
      document.activeElement.closest('.ct-chip').getAttribute('data-pid') : null;
    if (st.knownPids === null) {
      els.chips.innerHTML = '<span class="l-skeleton ct-chip-skel"></span><span class="l-skeleton ct-chip-skel"></span>';
      return;
    }
    if (!st.agents.length) {
      els.chips.innerHTML = '<span class="ct-chips-empty">No Claude sessions detected</span>';
      return;
    }
    var selected = CT.Panels.selected();
    var nameCount = {};
    st.agents.forEach(function (a) { nameCount[a.name] = (nameCount[a.name] || 0) + 1; });
    els.chips.innerHTML = st.agents.map(function (a) {
      var s = CT.stateOf(a);
      var u = D.usageFor(a);
      var on = selected.indexOf(a.pid) >= 0;
      // Two sessions in one folder: tell them apart by session name (or PID)
      var label = a.name || ('PID ' + a.pid);
      if (a.name && nameCount[a.name] > 1) label += ' · ' + (a.sessionName || ('PID ' + a.pid));
      return '<button type="button" class="ct-chip' + (CT.isEnded(a) ? ' is-ended' : '') + '" data-act="chip" data-pid="' + a.pid + '" aria-pressed="' + on + '" title="' + esc((on ? 'Hide ' : 'Show ') + a.name + ' panel\n' + CT.sessionTitle(a)) + '">' +
        L.icon('claude', 18) + '<span class="ct-chip-name">' + esc(label) + '</span>' +
        '<span class="ct-chip-status"><span class="l-dot ' + s.tone + '"></span>' + esc(s.label) + '</span>' +
        (u && u.costUsd !== undefined ? '<span class="ct-chip-cost">' + esc(L.fmt.usd(u.costUsd)) + '</span>' : '') +
        '</button>';
    }).join('');
    if (focusedPid) {
      var f = els.chips.querySelector('.ct-chip[data-pid="' + focusedPid + '"]');
      if (f) f.focus();
    }
  }

  /* ---------- Data ---------- */
  function loadAgents() {
    return D.loadAgents().catch(function (err) {
      if (D.state.knownPids === null) CT.Panels.showError(err.message);
    });
  }

  function subscribe() {
    D.on('agents', function (info) { CT.Panels.onAgents(info); renderChips(); CT.Term.refresh(); });
    D.on('usage', function () { CT.Panels.onUsage(); renderChips(); });
    D.on('log', CT.Panels.onLog);
    D.ensureSse();
  }

  /* ---------- Actions ---------- */
  function onClick(e) {
    var b = e.target.closest('[data-act], [data-layout]');
    if (!b || !root.contains(b)) return;
    if (b.hasAttribute('data-layout')) return CT.Panels.setLayout(b.getAttribute('data-layout'));
    var act = b.getAttribute('data-act');
    switch (act) {
      case 'chip':
        CT.Panels.toggle(Number(b.getAttribute('data-pid')));
        renderChips();
        return;
      case 'refresh':
        L.busy(b, L.api('/api/claude/refresh', { method: 'POST', errorPrefix: 'Re-scan' }).then(loadAgents));
        return;
      case 'retry-agents': return loadAgents();
      case 'new-session': return openNewSession(b);
      case 'more': return CT.toggleMore(b);
    }
    CT.Panels.handleClick(b, act);
  }

  /* ---------- New session ---------- */
  var CAT_ORDER = { game: 1, app: 2, tool: 3, device: 4, docs: 5, asset: 6 };
  function sessionTargets() {
    return CT.Panels.projectsList().then(function (res) {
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

  // "Open inside Lumina" (live terminal in a panel) vs a separate terminal window; remembered
  var INSIDE_KEY = 'ct-new-inside';
  function insideOn() { return CT.Term.available() && CT.lsGet(INSIDE_KEY) === '1'; }
  function setInside(on) { CT.lsSet(INSIDE_KEY, on ? '1' : '0'); }
  function canRunInside(t) { return t.kind === 'project' || t.id === 'lumina'; }

  function launchTarget(t, btn) {
    var job;
    if (insideOn() && canRunInside(t)) {
      job = CT.Term.start(t.kind === 'project' ? { project: t.id } : { target: 'lumina' })
        .then(function () { L.toast('Claude is starting inside Lumina in ' + t.name, 'ok'); })
        .catch(function (err) { L.toast('Claude: ' + err.message, 'bad'); });
      return L.busy(btn, job);
    }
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
    L.busy(btn, Promise.all([sessionTargets(), CT.Term.loaded() ? null : CT.Term.refresh()]).then(function (res) {
      var targets = res[0];
      if (!targets.length) { L.toast('No projects found', 'warn'); return; }
      if (targets.length <= 10) { openMenu(targets, btn); return; }
      openPicker(targets, btn);
    }));
  }

  function openMenu(targets, btn) {
    var items = targets.map(function (t) {
      return { label: t.name, icon: catIcon(t), onClick: function () { launchTarget(t, btn); } };
    });
    if (CT.Term.available()) {
      items.push('-');
      items.push({
        label: insideOn() ? 'Opens inside Lumina (click for a terminal window)' : 'Opens in a terminal window (click for inside Lumina)',
        icon: 'code',
        onClick: function () { setInside(!insideOn()); openMenu(targets, btn); }
      });
    }
    L.menu(btn, items);
  }

  function openPicker(targets, btn) {
    var body = document.createElement('div');
    body.className = 'ct-picker';
    body.innerHTML =
      '<label class="l-search ct-picker-search">' + L.icon('search', 16) + '<span class="l-sr">Search projects</span><input type="search" placeholder="Search projects…" autofocus></label>' +
      (CT.Term.available() ? '<label class="ct-picker-inside"><input type="checkbox" data-inside' + (insideOn() ? ' checked' : '') + '> Open inside Lumina <span class="ct-picker-sub">(live terminal in a panel here, instead of a new terminal window)</span></label>' : '') +
      '<div class="ct-picker-list" role="listbox" aria-label="Projects"></div>';
    var input = body.querySelector('input[type="search"]');
    var inside = body.querySelector('[data-inside]');
    if (inside) inside.addEventListener('change', function () { setInside(inside.checked); });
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
  function init(container) {
    root = container || document.getElementById('mode-claude');
    if (!root) return;
    buildShell();
    subscribe();
    if (D.state.knownPids !== null) { CT.Panels.onAgents({ firstLoad: true, prevKnown: {} }); renderChips(); }
    // Terminal list first, so panels of Lumina-run sessions open on their live terminal
    CT.Term.refresh().then(loadAgents);
  }

  function onShow() {
    if (!root) return;
    if (stop) stop();
    stop = D.start('claude');
    if (D.state.knownPids !== null) loadAgents();
  }

  function onHide() {
    if (stop) stop();
    stop = null;
  }

  return { init: init, onShow: onShow, onHide: onHide };
})();
