/* ============================================================
   ct-panels.js — live session panels (CT.Panels)

   One panel per selected session (keyed by pid, updated in
   place): header, context + cost, Chat / CLI / Insights views,
   reply box, exit action, panel layout.

   Layouts: List (stacked, full width), Auto (2 per row, equal
   sizes) and Grid (free canvas: drag a header to move, drag the
   corner grip to resize, optional Snap; other panels are pushed
   down so nothing overlaps). Grid positions live in localStorage
   'ct-grid-pos' = { pid: { x, w, y, h } }: x/w are fractions of
   (canvas width + gap), y/h are px. Entries for sessions that are
   gone are dropped. 'ct-grid-snap' = '1' when Snap is on.
   Clicking Auto clears 'ct-grid-pos' (back to default sizes).

   CLI view: sessions Lumina runs itself (CT.Term, js/claude/ct-term.js)
   show a live xterm.js terminal in data-r="term" (refits on panel
   resize; panels with one open in CLI view). Other sessions show the
   transcript with a "Move into Lumina" bar; Lumina-run ones get
   "Pop out". The Chat reply box types into the terminal for those.

   CT.Panels.init(panelsEl, layoutSegEl)
   .LAYOUTS .setLayout(id) (user pick; 'auto' resets Grid) .layout()
   .selected() .toggle(pid) .adopt(oldPid, newPid) (moved session keeps its slot)
   .onAgents(info) .onLog(d) .onUsage() .showError(msg)
   .handleClick(btn, act) -> true if handled
   .handleSubmit(e) .handleKeydown(e) .projectsList()
   Styles: css/tabs/claude.css (+ ct-shared.css for insights).
   ============================================================ */
CT.Panels = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;
  var D = CT.data;

  var LAYOUTS = [
    { id: 'list', label: 'List', title: 'Panels stacked, full width' },
    { id: 'grid', label: 'Grid', title: 'Move panels by their header and resize them with the corner grip' },
    { id: 'auto', label: 'Auto', title: 'Two panels per row, equal sizes (also resets Grid sizes)' }
  ];
  var MAX_ENTRIES = 200;
  var MAX_AUTO_PANELS = 4;

  var host = null, seg = null;
  var selected = [];            // pids shown as panels, in order
  var panels = {};              // pid -> panel state
  var layout = 'auto';

  // Grid canvas
  var GRID_KEY = 'ct-grid-pos', SNAP_KEY = 'ct-grid-snap';
  var COLS = 12;                // snap columns (halves, thirds, quarters)
  var ROW = 40;                 // snap row unit, px
  var MIN_W = 360, MIN_H = 340, DEFAULT_H = 760;
  var gridPos = {};             // pid -> { x, w, y, h }
  var snap = false;
  var drag = null;              // active move / resize
  var lastW = 0;

  function byPid() { return D.state.byPid; }

  /* ---------- Prefs ---------- */
  function loadPrefs() {
    // Legacy keys from the old sub-tab UI
    CT.lsDel('ct-view');
    CT.lsDel('ct-grid-layout');
    var legacy = CT.lsGet('ct-grid-panels');
    CT.lsDel('ct-grid-panels');
    var l = CT.lsGet('ct-layout');
    if (l === '1' || l === '2') { l = 'list'; CT.lsSet('ct-layout', l); }   // old "1 up" / "2 up"
    layout = LAYOUTS.some(function (x) { return x.id === l; }) ? l : 'auto';
    try {
      var saved = JSON.parse(CT.lsGet('ct-panels') || legacy || '[]');
      selected = Array.isArray(saved) ? saved.filter(function (p) { return typeof p === 'number'; }) : [];
    } catch (e) { selected = []; }
    try {
      var g = JSON.parse(CT.lsGet(GRID_KEY) || '{}');
      gridPos = g && typeof g === 'object' && !Array.isArray(g) ? g : {};
    } catch (e) { gridPos = {}; }
    snap = CT.lsGet(SNAP_KEY) === '1';
  }
  function saveSelection() { CT.lsSet('ct-panels', JSON.stringify(selected)); }

  /* ---------- Layout ---------- */
  // User pick from the toolbar. Auto also resets custom Grid sizes.
  function setLayout(id) {
    if (!LAYOUTS.some(function (x) { return x.id === id; })) return;
    if (id === 'auto') { gridPos = {}; CT.lsDel(GRID_KEY); }
    useLayout(id);
  }
  function useLayout(id) {
    layout = id;
    CT.lsSet('ct-layout', id);
    if (seg) {
      seg.querySelectorAll('[data-layout]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-layout') === id)); });
      var sb = seg.querySelector('[data-act="snap"]');
      if (sb) { sb.hidden = id !== 'grid'; sb.setAttribute('aria-pressed', String(snap)); }
    }
    applyLayout();
  }
  function applyLayout() {
    if (!host) return;
    var eff = layout;
    if (layout === 'auto' && selected.length <= 1) eff = 'list';
    host.setAttribute('data-layout', eff);
    if (eff === 'grid') renderGrid(); else clearGrid();
  }
  function toggleSnap() {
    snap = !snap;
    CT.lsSet(SNAP_KEY, snap ? '1' : '0');
    var sb = seg && seg.querySelector('[data-act="snap"]');
    if (sb) sb.setAttribute('aria-pressed', String(snap));
  }

  /* ---------- Grid canvas ---------- */
  function shownPids() { return selected.filter(function (pid) { return panels[pid]; }); }
  function metrics() {
    var W = host.clientWidth;
    var g = parseFloat(getComputedStyle(host).columnGap) || 14;
    return { W: W, g: g, U: W + g, col: (W + g) / COLS };
  }
  function validPos(p) {
    return !!p && [p.x, p.w, p.y, p.h].every(function (v) { return typeof v === 'number' && isFinite(v); }) && p.w > 0 && p.h > 0;
  }
  function minW(m) { return Math.min(MIN_W, m.W); }
  function toPx(p, m) {
    var w = Math.max(minW(m), Math.min(p.w * m.U - m.g, m.W));
    return { l: Math.max(0, Math.min(p.x * m.U, m.W - w)), t: Math.max(0, p.y), w: w, h: Math.max(MIN_H, p.h) };
  }
  function toPos(r, m) {
    var f = function (v) { return Math.round(v * 10000) / 10000; };
    return { x: f(r.l / m.U), w: f((r.w + m.g) / m.U), y: Math.round(r.t), h: Math.round(r.h) };
  }
  function overlaps(a, b, g) {
    var e = 0.5;
    return a.l < b.l + b.w + g - e && b.l < a.l + a.w + g - e && a.t < b.t + b.h + g - e && b.t < a.t + a.h + g - e;
  }
  // Place rects in priority order; a rect that hits an earlier one moves down below it.
  function resolve(list, g) {
    var placed = [];
    list.forEach(function (r) {
      var moved = true;
      while (moved) {
        moved = false;
        for (var i = 0; i < placed.length; i++) {
          if (overlaps(r, placed[i], g)) { r.t = placed[i].t + placed[i].h + g; moved = true; }
        }
      }
      placed.push(r);
    });
  }
  function byTop(a, b) { return a.t - b.t || a.l - b.l; }
  // First free half-width spot (fills the hole next to a lone panel).
  function freeSlot(placed, m) {
    var w = Math.max(minW(m), (m.W - m.g) / 2);
    var ts = [0].concat(placed.map(function (r) { return r.t + r.h + m.g; })).sort(function (a, b) { return a - b; });
    for (var i = 0; i < ts.length; i++) {
      var xs = [0, m.W - w];
      for (var j = 0; j < xs.length; j++) {
        var r = { l: xs[j], t: ts[i], w: w, h: DEFAULT_H };
        if (!placed.some(function (p) { return overlaps(r, p, m.g); })) return r;
      }
    }
    return { l: 0, t: ts[ts.length - 1], w: w, h: DEFAULT_H };
  }
  // pid -> px rect. Nothing saved yet = the Auto look (2 per row, equal sizes).
  function gridRects(m) {
    var pids = shownPids(), rects = {};
    var saved = pids.filter(function (pid) { return validPos(gridPos[pid]); });
    if (!saved.length) {
      var cols = pids.length <= 1 || (m.W - m.g) / 2 < MIN_W ? 1 : 2;
      var w = (m.W - (cols - 1) * m.g) / cols;
      pids.forEach(function (pid, i) {
        rects[pid] = { l: (i % cols) * (w + m.g), t: Math.floor(i / cols) * (DEFAULT_H + m.g), w: w, h: DEFAULT_H };
      });
      return rects;
    }
    var placed = saved.map(function (pid) { var r = toPx(gridPos[pid], m); r.pid = pid; return r; }).sort(byTop);
    resolve(placed, m.g);
    // No empty band at the top (e.g. after the panels above were closed)
    var top = placed.length ? placed[0].t : 0;
    placed.forEach(function (r) { r.t -= top; rects[r.pid] = r; });
    var added = false;
    pids.forEach(function (pid) {
      if (rects[pid]) return;
      var r = freeSlot(placed, m);
      r.pid = pid;
      placed.push(r);
      rects[pid] = r;
      gridPos[pid] = toPos(r, m);
      added = true;
    });
    if (added) saveGrid();
    return rects;
  }
  function saveGrid() { CT.lsSet(GRID_KEY, JSON.stringify(gridPos)); }
  function paint(rects) {
    var bottom = 0;
    Object.keys(rects).forEach(function (pid) {
      var r = rects[pid], p = panels[pid];
      if (!p) return;
      var s = p.el.style;
      s.left = r.l + 'px'; s.top = r.t + 'px'; s.width = r.w + 'px'; s.height = r.h + 'px';
      bottom = Math.max(bottom, r.t + r.h);
    });
    host.style.height = bottom ? bottom + 'px' : '';
  }
  function renderGrid() {
    if (!host || layout !== 'grid' || (drag && drag.started)) return;
    var m = metrics();
    if (!m.W) return;          // tab hidden; redrawn when it has a width again
    lastW = m.W;
    paint(gridRects(m));
  }
  function clearGrid() {
    if (!host) return;
    host.style.height = '';
    Object.keys(panels).forEach(function (k) {
      var s = panels[k].el.style;
      s.left = s.top = s.width = s.height = '';
    });
  }
  function commit(rects, m) {
    Object.keys(rects).forEach(function (pid) { gridPos[pid] = toPos(rects[pid], m); });
    saveGrid();
  }
  function prune() {
    var bp = byPid(), changed = false;
    Object.keys(gridPos).forEach(function (k) { if (!bp[k]) { delete gridPos[k]; changed = true; } });
    if (changed) saveGrid();
  }
  // Active panel gets rect r; the others keep their start spots unless pushed down.
  function arrange(base, pid, r, m) {
    var out = {}, others = [];
    Object.keys(base).forEach(function (k) {
      if (String(k) === String(pid)) return;
      others.push({ l: base[k].l, t: base[k].t, w: base[k].w, h: base[k].h, pid: k });
    });
    others.sort(byTop);
    r.pid = pid;
    resolve([r].concat(others), m.g);
    out[pid] = r;
    others.forEach(function (c) { out[c.pid] = c; });
    return out;
  }
  function sizeRect(b, w, h, m) {
    if (snap) {
      w = Math.round((b.l + w + m.g) / m.col) * m.col - m.g - b.l;
      h = Math.round((b.t + h) / ROW) * ROW - b.t;
    }
    var maxW = m.W - b.l;
    return { l: b.l, t: b.t, w: Math.max(Math.min(MIN_W, maxW), Math.min(w, maxW)), h: Math.max(MIN_H, h) };
  }
  function moveRect(b, l, t, m) {
    if (snap) { l = Math.round(l / m.col) * m.col; t = Math.round(t / ROW) * ROW; }
    return { l: Math.max(0, Math.min(l, m.W - b.w)), t: Math.max(0, t), w: b.w, h: b.h };
  }

  function startDrag(e, p, mode, target) {
    var m = metrics();
    if (!m.W) return;
    drag = { pid: p.pid, mode: mode, x0: e.clientX, y0: e.clientY, id: e.pointerId, target: target, m: m, base: gridRects(m), started: false, cur: null };
    try { target.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
  }
  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.started) {
      if (Math.abs(dx) + Math.abs(dy) < 5) return;
      drag.started = true;
      host.classList.add('is-arranging');
      if (panels[drag.pid]) panels[drag.pid].el.classList.add('is-active');
    }
    var b = drag.base[drag.pid], m = drag.m;
    if (!b) return;
    var r = drag.mode === 'size' ? sizeRect(b, b.w + dx, b.h + dy, m) : moveRect(b, b.l + dx, b.t + dy, m);
    drag.cur = arrange(drag.base, drag.pid, r, m);
    paint(drag.cur);
  }
  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var d = drag;
    drag = null;
    try { if (d.target.hasPointerCapture(d.id)) d.target.releasePointerCapture(d.id); } catch (err) { /* already released */ }
    if (!d.started) return;
    host.classList.remove('is-arranging');
    if (panels[d.pid]) panels[d.pid].el.classList.remove('is-active');
    if (d.cur) commit(d.cur, d.m);
    renderGrid();
  }
  function onGripKey(e, p) {
    if (layout !== 'grid') return;
    var k = e.key;
    if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'ArrowUp' && k !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    var m = metrics();
    if (!m.W) return;
    var base = gridRects(m), b = base[p.pid];
    if (!b) return;
    var w = b.w + (k === 'ArrowRight' ? m.col : k === 'ArrowLeft' ? -m.col : 0);
    var h = b.h + (k === 'ArrowDown' ? ROW : k === 'ArrowUp' ? -ROW : 0);
    var rects = arrange(base, p.pid, sizeRect(b, w, h, m), m);
    commit(rects, m);
    paint(rects);
  }
  function wireGrid(p) {
    var head = p.el.querySelector('.ct-ph');
    var grip = p.r.grip;
    head.addEventListener('pointerdown', function (e) {
      if (layout !== 'grid' || e.button !== 0 || drag) return;
      if (e.target.closest('button, input, select, textarea, a, label, [data-act]')) return;
      startDrag(e, p, 'move', head);
    });
    grip.addEventListener('pointerdown', function (e) {
      if (layout !== 'grid' || e.button !== 0 || drag) return;
      e.preventDefault();
      grip.focus();
      startDrag(e, p, 'size', grip);
    });
    [head, grip].forEach(function (n) {
      n.addEventListener('pointermove', onPointerMove);
      n.addEventListener('pointerup', onPointerUp);
      n.addEventListener('pointercancel', onPointerUp);
      n.addEventListener('lostpointercapture', onPointerUp);
    });
    grip.addEventListener('keydown', function (e) { onGripKey(e, p); });
  }

  /* ---------- Empty / error states ---------- */
  function renderEmpty(loading) {
    if (!host) return;
    var empty = host.querySelector(':scope > .ct-panels-empty');
    if (selected.length && !loading) { if (empty) empty.remove(); return; }
    var html;
    if (loading) html = '<div class="l-card ct-panel-skel"><div class="l-skeleton" style="height:36px;width:50%"></div><div class="l-skeleton" style="height:12px"></div><div class="l-skeleton" style="height:160px"></div></div>';
    else if (!D.state.agents.length) html = '<div class="l-card l-empty"><span>' + L.icon('claude', 32) + '</span><h3>No Claude sessions running</h3><p>Start one with <b>New session</b>. Sessions opened anywhere on this PC show up here automatically.</p></div>';
    else html = '<div class="l-card l-empty"><h3>No session selected</h3><p>Pick a session chip above to open its panel.</p></div>';
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'ct-panels-empty';
      host.appendChild(empty);
    }
    empty.innerHTML = html;
  }
  function showError(msg) {
    if (!host) return;
    host.innerHTML = '<div class="ct-panels-empty"><div class="l-card l-empty"><h3>Could not reach the session monitor</h3><p>' + esc(msg) + '</p><button type="button" class="l-btn" data-act="retry-agents">Try again</button></div></div>';
  }

  /* ---------- Sync with the session list ---------- */
  function sync() {
    if (!host) return;
    var bp = byPid();
    Object.keys(panels).forEach(function (k) {
      var pid = Number(k);
      if (selected.indexOf(pid) < 0 || !bp[pid]) {
        if (drag && String(drag.pid) === k) { host.classList.remove('is-arranging'); drag = null; }
        if (panels[k].tv) panels[k].tv.dispose();
        panels[k].el.remove();
        delete panels[k];
      }
    });
    var order = [];
    selected.forEach(function (pid) {
      var a = bp[pid];
      if (!a) return;
      if (!panels[pid]) createPanel(a); else updatePanel(panels[pid], a);
      order.push(panels[pid].el);
    });
    // Re-order only if needed (moving nodes would blur a focused input)
    var current = Array.prototype.filter.call(host.children, function (c) { return c.classList.contains('ct-panel'); });
    var same = current.length === order.length && current.every(function (c, i) { return c === order[i]; });
    if (!same) order.forEach(function (el) { host.appendChild(el); });
    renderEmpty(false);
    applyLayout();
  }

  function onAgents(info) {
    var st = D.state, bp = st.byPid;
    var before = selected.join(',');
    selected = selected.filter(function (pid) { return bp[pid]; });
    prune();
    if (info && info.firstLoad) {
      if (!selected.length) {
        selected = st.agents.filter(function (a) { return !CT.isEnded(a); })
          .sort(function (a, b) { return Date.parse(b.lastActivity || 0) - Date.parse(a.lastActivity || 0); })
          .slice(0, MAX_AUTO_PANELS).map(function (a) { return a.pid; });
      }
    } else if (info) {
      // Newly started sessions open as panels automatically
      st.agents.forEach(function (a) {
        if (info.prevKnown[a.pid] || CT.isEnded(a) || selected.indexOf(a.pid) >= 0) return;
        var ad = adopted[a.pid];
        if (ad) {
          // Moved into Lumina: take the old panel's place (and Grid size)
          delete adopted[a.pid];
          var oi = selected.indexOf(ad.old);
          if (oi >= 0) selected.splice(oi, 1);
          selected.splice(Math.max(0, Math.min(oi >= 0 ? oi : ad.index, selected.length)), 0, a.pid);
          if (ad.pos) { gridPos[a.pid] = ad.pos; saveGrid(); }
        } else if (selected.length < 6) selected.push(a.pid);
      });
    }
    if (selected.join(',') !== before) saveSelection();
    sync();
  }

  // A session moved into Lumina gets a new pid; its panel keeps the old slot
  var adopted = {};               // newPid -> { old, index, pos }
  function adopt(oldPid, newPid) {
    if (!newPid) return;
    adopted[newPid] = { old: oldPid, index: selected.indexOf(oldPid), pos: validPos(gridPos[oldPid]) ? gridPos[oldPid] : null };
  }

  function toggle(pid) {
    var i = selected.indexOf(pid);
    if (i >= 0) selected.splice(i, 1); else selected.push(pid);
    saveSelection();
    sync();
    if (i < 0 && panels[pid]) panels[pid].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ---------- Panel ---------- */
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
          '<button type="button" class="l-btn sm danger" data-act="exit" data-r="exitBtn">Exit</button>' +
        '</div>' +
      '</header>' +
      '<div class="ct-pmeta">' +
        '<div class="ct-ctx"><span class="ct-ctx-label">Context</span><span class="l-progress claude" data-r="ctxBar"><span></span></span><span class="ct-ctx-val" data-r="ctxVal"></span></div>' +
        '<div class="ct-cost"><span class="l-label">Session cost</span><span class="ct-cost-val" data-r="cost">—</span><span class="ct-cost-sub" data-r="costSub"></span><span class="l-pill warn" data-r="est" hidden title="Cost is estimated from token counts">estimated</span></div>' +
        '<div class="ct-mtable" data-r="models" role="table" aria-label="Cost by model"></div>' +
      '</div>' +
      '<div class="ct-term-bar" data-r="termBar" hidden></div>' +
      '<div class="ct-msgs" data-r="msgs" tabindex="0" aria-label="Conversation">' +
        '<div class="ct-msg-list" data-r="list"><div class="ct-loading"><div class="l-skeleton" style="height:14px;width:70%"></div><div class="l-skeleton" style="height:14px;width:45%;align-self:flex-end"></div><div class="l-skeleton" style="height:14px;width:60%"></div></div></div>' +
        '<span class="l-pill ct-wait" data-r="wait" hidden></span>' +
      '</div>' +
      // Live terminal (CLI view of sessions Lumina runs; CT.Term mounts xterm.js here)
      '<div class="ct-term" data-r="term" hidden></div>' +
      '<div class="ct-ins" data-r="ins" hidden></div>' +
      '<form class="ct-input" data-r="form" autocomplete="off">' +
        '<label class="l-sr" data-r="inputLabel"></label>' +
        '<input type="text" class="l-input" data-r="input" maxlength="4000">' +
        '<button type="submit" class="l-btn primary" data-r="send">Send</button>' +
      '</form>' +
      '<span class="ct-grip" data-r="grip" tabindex="0" role="button" aria-label="Resize panel. Drag it, or use the arrow keys." title="Drag to resize (arrow keys work too)">' +
        '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M13 3L3 13M13 7.5L7.5 13M13 12L12 13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>' +
      '</span>';
    var p = { pid: a.pid, el: el, r: {}, entries: [], view: 'chat', loaded: false, tv: null, barKey: '' };
    el.querySelectorAll('[data-r]').forEach(function (n) { p.r[n.getAttribute('data-r')] = n; });
    var inputId = 'ct-input-' + a.pid;
    p.r.input.id = inputId;
    p.r.inputLabel.setAttribute('for', inputId);
    panels[a.pid] = p;
    wireGrid(p);
    // Sessions Lumina runs open on their live terminal
    var t = CT.Term.forPid(a.pid);
    if (t && t.running) setView(a.pid, 'cli');
    updatePanel(p, a);
    loadLogs(p);
    return p;
  }

  /* ---------- Live terminal (CT.Term) ---------- */
  function liveTerm(p) { return CT.Term.forPid(p.pid); }
  function syncTerm(p, a) {
    var t = liveTerm(p);
    if (t && !p.tv) {
      p.tv = CT.Term.mount(p.r.term, t);
      // Opens on its live terminal unless the user already picked a view
      if (!p.userView && t.running && p.view !== 'cli') setView(p.pid, 'cli');
    }
    renderTermBar(p, a, t);
    applyView(p);
  }
  function renderTermBar(p, a, t) {
    var ended = CT.isEnded(a);
    var sid = CT.sessionIdOf(a);
    var key = [!!p.tv, !!t, t && t.running, ended, !!sid, CT.Term.available()].join('|');
    if (key === p.barKey) return;
    p.barKey = key;
    var bar = p.r.termBar;
    if (p.tv) {
      bar.innerHTML = '<span class="ct-term-note">' + L.icon('claude', 16) + (t && t.running && !ended ? 'Running inside Lumina' : 'Ended inside Lumina') + '</span>' +
        '<button type="button" class="l-btn sm" data-act="term-popout"' + (t && t.running && !ended ? '' : ' disabled') +
        ' title="End it here and continue the same conversation in a terminal window">Pop out</button>';
    } else {
      var why = ended ? 'This session has ended' : !CT.Term.available() ? 'Live terminals are not available on this Lumina server' + (CT.Term.state.error ? ' (' + CT.Term.state.error + ')' : '') :
        !sid ? 'Waiting until Lumina has matched this session to its conversation' : '';
      bar.innerHTML = '<span class="ct-term-note">Runs in its own terminal window</span>' +
        '<button type="button" class="l-claude-btn sm" data-act="term-move"' + (why ? ' disabled title="' + esc(why) + '"' : ' title="End the outside process and continue the same conversation here, in a live terminal"') + '>' +
        '<span class="ico">' + L.icon('claude', 16, { color: 'currentColor' }) + '</span>Move into Lumina</button>';
    }
  }
  // Show the parts that belong to the current view
  function applyView(p) {
    var view = p.view, ins = view === 'insights', live = view === 'cli' && !!p.tv;
    p.el.classList.toggle('is-insights', ins);
    p.el.classList.toggle('is-live', live);
    p.r.ins.hidden = !ins;
    p.r.msgs.hidden = ins || live;
    p.r.term.hidden = !live;
    p.r.form.hidden = ins || live;
    p.r.termBar.hidden = view !== 'cli';
  }

  function updatePanel(p, a) {
    var r = p.r, st = CT.stateOf(a), ended = CT.isEnded(a);
    r.name.textContent = a.name || ('PID ' + a.pid);
    r.path.textContent = (a.cwd || 'Working folder unknown') + (a.sessionName ? ' · ' + a.sessionName : '');
    r.path.title = CT.sessionTitle(a);
    r.status.className = 'l-pill' + (st.tone ? ' ' + st.tone : '');
    r.status.innerHTML = '<span class="l-dot ' + st.tone + '"></span>' + esc(st.label);
    p.el.classList.toggle('is-waiting', CT.isWaiting(a));
    p.el.classList.toggle('is-ended', ended);
    r.exitBtn.title = 'End this Claude session (PID ' + a.pid + ')';
    r.exitBtn.disabled = ended;

    var pct = CT.contextPct(a);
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
    r.wait.className = 'l-pill ct-wait' + (CT.isWaiting(a) ? ' warn' : '');
    r.wait.textContent = waitText;

    r.input.placeholder = ended ? 'Session ended' : 'Reply to ' + a.name + '…';
    r.inputLabel.textContent = 'Message ' + a.name;
    r.input.disabled = ended;
    r.send.disabled = ended;
    syncTerm(p, a);
  }

  function renderCost(p, a) {
    var r = p.r, u = D.usageFor(a), us = D.state.usageSessions;
    if (us === 'unavailable' || us === 'error' || !u) {
      r.cost.textContent = '—';
      r.costSub.textContent = us === null ? 'Loading cost…' :
        us === 'unavailable' ? 'Cost tracking not available yet' :
        us === 'error' ? 'Could not load cost' :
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
        return '<div class="ct-mrow" role="row"><span role="cell" title="' + esc(m.model) + '">' + esc(CT.prettyModel(m.model)) + '</span>' +
          '<span role="cell">' + L.fmt.tokens(m.input || 0) + '</span><span role="cell">' + L.fmt.tokens(m.output || 0) + '</span>' +
          '<span role="cell">' + L.fmt.tokens(m.cacheWrite || 0) + '</span><span role="cell">' + L.fmt.tokens(m.cacheRead || 0) + '</span>' +
          '<span role="cell"><b>' + L.fmt.usd(m.costUsd || 0) + '</b></span></div>';
      }).join('');
  }

  function onUsage() {
    var bp = byPid();
    Object.keys(panels).forEach(function (k) { if (bp[k]) renderCost(panels[k], bp[k]); });
  }

  /* ---------- Insights ---------- */
  function loadInsights(p) {
    var a = byPid()[p.pid] || {};
    var sid = CT.sessionIdOf(a);
    p.insAt = Date.now();
    if (!sid) { p.r.ins.innerHTML = '<div class="l-empty"><h3>No session file yet</h3><p>Insights appear once this session has a transcript.</p></div>'; return; }
    if (!p.ins) p.r.ins.innerHTML = '<div class="ct-loading"><div class="l-skeleton" style="height:60px"></div><div class="l-skeleton" style="height:120px"></div></div>';
    CT.Insights.load(sid, a.contextMax || 200000).then(function (x) {
      p.ins = x;
      if (p.view === 'insights') CT.Insights.render(p.r.ins, x);
    }).catch(function (err) {
      if (!p.ins) p.r.ins.innerHTML = '<div class="l-empty"><h3>Could not load insights</h3><p>' + esc((err && err.message) || '') + '</p><button type="button" class="l-btn sm" data-act="ins-retry">Try again</button></div>';
    });
  }

  /* ---------- Transcript ---------- */
  function atBottom(el) { return el.scrollTop + el.clientHeight >= el.scrollHeight - 40; }

  function renderEntries(p) {
    var a = byPid()[p.pid] || {};
    if (!p.entries.length) p.r.list.innerHTML = '<div class="ct-msgs-empty">No messages yet.</div>';
    else p.r.list.innerHTML = p.entries.map(function (e) { return CT.entryHtml(e, p.view, a.cwd); }).join('');
    p.el.classList.toggle('is-cli', p.view === 'cli');
    p.r.msgs.scrollTop = p.r.msgs.scrollHeight;
  }

  function loadLogs(p) {
    return L.api('/api/claude/agents/' + p.pid + '/logs', { silent: true }).then(function (data) {
      if (!panels[p.pid]) return;
      p.entries = Array.isArray(data) ? data.slice(-MAX_ENTRIES) : [];
      p.loaded = true;
      renderEntries(p);
      var a = byPid()[p.pid];
      if (a) updatePanel(p, a);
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
    var a = byPid()[p.pid] || {};
    p.r.list.insertAdjacentHTML('beforeend', CT.entryHtml(entry, p.view, a.cwd));
    while (p.entries.length > MAX_ENTRIES) {
      p.entries.shift();
      if (p.r.list.firstElementChild) p.r.list.removeChild(p.r.list.firstElementChild);
    }
    if (stick) p.r.msgs.scrollTop = p.r.msgs.scrollHeight;
  }

  function onLog(d) {
    if (!d || !d.pid || !d.line) return;
    var p = panels[d.pid];
    if (!p) return;
    var entry = CT.parseLogLine(d.line);
    if (entry) appendEntry(p, entry);
  }

  function setView(pid, view, user) {
    var p = panels[pid];
    if (p && user) p.userView = true;
    if (!p || p.view === view) return;
    p.view = view;
    p.el.querySelectorAll('[data-act="view"]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-view') === view)); });
    applyView(p);
    if (view === 'insights') { loadInsights(p); return; }
    if (p.loaded) renderEntries(p);
    if (view === 'cli' && p.tv && user) p.tv.focus();
  }

  /* ---------- Actions ---------- */
  function panelPid(el) {
    var panel = el.closest('.ct-panel');
    return panel ? Number(panel.getAttribute('data-pid')) : null;
  }

  function handleClick(b, act) {
    var pid = panelPid(b);
    switch (act) {
      case 'reload-logs': if (panels[pid]) loadLogs(panels[pid]); return true;
      case 'view': setView(pid, b.getAttribute('data-view'), true); return true;
      case 'ins-retry': if (panels[pid]) loadInsights(panels[pid]); return true;
      case 'exit': exitSession(pid, b); return true;
      case 'snap': toggleSnap(); return true;
      case 'term-move': CT.Term.moveIn(byPid()[pid], b); return true;
      case 'term-popout': if (panels[pid]) CT.Term.popOut(liveTerm(panels[pid]), byPid()[pid], b); return true;
    }
    return false;
  }

  function handleKeydown(e) {
    // Esc clears the reply draft
    if (e.key === 'Escape' && e.target.matches && e.target.matches('.ct-input .l-input') && e.target.value) {
      e.target.value = '';
      e.stopPropagation();
    }
  }

  function handleSubmit(e) {
    var form = e.target.closest('.ct-input');
    if (!form) return;
    e.preventDefault();
    var pid = panelPid(form);
    var p = panels[pid];
    if (!p) return;
    var text = p.r.input.value.trim();
    if (!text) return;
    // Runs inside Lumina: type it into the live terminal
    if (p.tv && !p.tv.ended) {
      if (p.tv.sendLine(text)) { p.r.input.value = ''; L.toast('Sent to ' + ((byPid()[pid] || {}).name || 'session'), 'ok'); }
      else L.toast('The terminal is not connected yet. Try again in a moment.', 'warn');
      return;
    }
    p.r.send.disabled = true;
    L.api('/api/claude/agents/' + pid + '/input', { method: 'POST', body: { text: text }, errorPrefix: 'Send failed' })
      .then(function () {
        p.r.input.value = '';
        L.toast('Sent to ' + ((byPid()[pid] || {}).name || 'session'), 'ok');
      })
      .catch(function () { /* toast shown by Lumina.api; keep the draft */ })
      .then(function () { var a = byPid()[pid]; p.r.send.disabled = !!(a && CT.isEnded(a)); p.r.input.focus(); });
  }

  // Projects (or games as fallback) — used by claude-tab.js for New session
  function projectsList() {
    return L.store.projects().then(function (d) {
      return { kind: 'projects', list: (d && d.projects) || [] };
    }).catch(function () {
      return L.store.games().then(function (g) {
        return { kind: 'games', list: Array.isArray(g) ? g : ((g && g.games) || []) };
      }).catch(function () { return { kind: 'none', list: [] }; });
    });
  }

  function exitSession(pid, btn) {
    var a = byPid()[pid];
    if (!a) return;
    L.confirm('End the Claude session in ' + a.name + ' (PID ' + pid + ')? Its terminal process will be killed and any unsent work in it is lost.', { title: 'Exit session?', okLabel: 'Exit session', danger: true })
      .then(function (ok) {
        if (!ok) return;
        L.busy(btn, L.api('/api/claude/agents/' + pid + '/kill', { method: 'POST', errorPrefix: 'Exit' }).then(function (r) {
          if (r && r.ok === false) { L.toast('Could not end ' + a.name + (r.error ? ': ' + r.error : ''), 'bad'); return; }
          L.toast('Ended ' + a.name, 'ok');
          var i = selected.indexOf(pid);
          if (i >= 0) { selected.splice(i, 1); saveSelection(); }
          return D.loadAgents();
        }).catch(function () {}));
      });
  }

  function init(panelsEl, layoutSegEl) {
    host = panelsEl;
    seg = layoutSegEl;
    loadPrefs();
    useLayout(layout);
    renderEmpty(true);
    // Terminal list changed: mount / relabel live terminals
    CT.Term.on('change', function () {
      var bp = byPid();
      Object.keys(panels).forEach(function (k) { if (bp[k]) syncTerm(panels[k], bp[k]); });
    });
    // Keep Grid panels inside the canvas when the window changes width
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (layout === 'grid' && host.clientWidth && host.clientWidth !== lastW) renderGrid();
      }).observe(host);
    }
  }

  return {
    LAYOUTS: LAYOUTS, init: init, setLayout: setLayout,
    layout: function () { return layout; },
    snap: function () { return snap; },
    selected: function () { return selected.slice(); },
    toggle: toggle, adopt: adopt, sync: sync, onAgents: onAgents, onLog: onLog, onUsage: onUsage, showError: showError,
    handleClick: handleClick, handleSubmit: handleSubmit, handleKeydown: handleKeydown,
    projectsList: projectsList
  };
})();
