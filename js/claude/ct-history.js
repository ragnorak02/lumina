/* ============================================================
   ct-history.js — Claude session history (CT.History)

   CT.History.mount(viewSlotEl, historyEl, rootEl)
        "Current | History" toggle in the toolbar slot; History shows the
        list in historyEl and adds .is-history to rootEl (CSS hides the
        live panels, chips and layout buttons). Choice is remembered.
   CT.History.open(sid)      session detail dialog — works from any tab,
                             before or without mount().
   CT.History.openInline(sid, el, { onClose })
                             the same detail rendered inside el (no dialog);
                             used by Cost by project. The History list opens
                             a session in place, under its row.
   CT.History.show('current'|'history'), CT.History.view()

   Detail tabs: Transcript (Chat/CLI), Insights (saved file, else live),
   What changed (git areas). Server: server/routes/claude-history.js.
   Styles: css/tabs/ct-history.css (unscoped ct-hist-*).
   ============================================================ */
CT.History = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;
  var LS_VIEW = 'ct.history.view', LS_PROJECT = 'ct.history.project', LS_XCRIPT = 'ct.history.transcriptView';
  var PAGE = 30;

  var host = null, rootEl = null, slot = null;
  var view = 'current';
  var st = { rows: [], total: 0, matched: 0, nextBefore: null, projects: [], q: '', project: '', loading: false, error: null, loaded: false, stats: null };
  var stopPoll = null, reqSeq = 0, qTimer = null;
  var openSid = null, detailEl = null, detailH = null, actsEl = null, actsRO = null;   // History list: session open under its row

  function api(path, opts) { return L.api(path, Object.assign({ silent: true }, opts || {})); }
  function sidUrl(sid) { return encodeURIComponent(sid); }

  /* ---------- Mount / toggle ---------- */
  function mount(viewSlotEl, historyEl, root) {
    slot = viewSlotEl; host = historyEl; rootEl = root;
    if (slot) {
      slot.innerHTML = '<div class="l-seg" role="group" aria-label="Claude view">' +
        '<button type="button" data-hview="current" aria-pressed="true">Current</button>' +
        '<button type="button" data-hview="history" aria-pressed="false">History</button></div>';
      slot.addEventListener('click', function (e) {
        var b = e.target.closest('[data-hview]');
        if (b) show(b.getAttribute('data-hview'));
      });
    }
    if (host) {
      host.addEventListener('click', onHostClick);
      host.addEventListener('input', onHostInput);
      host.addEventListener('change', onHostChange);
    }
    st.project = CT.lsGet(LS_PROJECT) || '';
    // "Move into Lumina" / "in Lumina" on live rows depend on the terminal list
    CT.Term.on('change', function () { if (view === 'history' && host && host.firstChild && st.loaded) renderList(); });
    show(CT.lsGet(LS_VIEW) === 'history' ? 'history' : 'current', true);
  }

  function currentView() { return view; }

  function show(v, initial) {
    view = v === 'history' ? 'history' : 'current';
    if (!initial) CT.lsSet(LS_VIEW, view);
    if (slot) slot.querySelectorAll('[data-hview]').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-hview') === view ? 'true' : 'false'); });
    if (rootEl) rootEl.classList.toggle('is-history', view === 'history');
    if (host) host.hidden = view !== 'history';
    if (stopPoll) { stopPoll(); stopPoll = null; }
    if (view === 'history' && host) {
      if (!host.firstChild) buildHost();
      stopPoll = L.poll('claude', function () { load(false, true); loadStats(); }, 30000, { immediate: true });
    }
  }

  /* ---------- List ---------- */
  function buildHost() {
    host.innerHTML =
      '<div class="l-card ct-hist-bar">' +
        '<input type="search" class="l-input ct-hist-search" data-ref="q" placeholder="Search title, project, messages" aria-label="Search history" value="' + esc(st.q) + '">' +
        '<select class="l-select ct-hist-proj" data-ref="project" aria-label="Filter by project"></select>' +
        '<span class="ct-hist-count l-label" data-ref="count"></span>' +
        '<span class="shell-spacer"></span>' +
        '<button type="button" class="l-btn sm" data-act="h-saved" aria-haspopup="menu" data-ref="saved">Saved insights</button>' +
      '</div>' +
      '<div class="ct-hist-list" data-ref="list" aria-live="polite"></div>' +
      '<div class="ct-hist-more" data-ref="more"></div>';
    renderList();
  }
  function ref(n) { return host && host.querySelector('[data-ref="' + n + '"]'); }

  function load(more, quiet) {
    if (st.loading && !quiet) return;
    var seq = ++reqSeq;
    var qs = new URLSearchParams();
    if (st.q) qs.set('q', st.q);
    if (st.project) qs.set('project', st.project);
    if (more && st.nextBefore) { qs.set('limit', PAGE); qs.set('before', st.nextBefore); }
    else qs.set('limit', Math.max(PAGE, Math.min(200, st.rows.length)));
    st.loading = true; st.error = null;
    if (!quiet) renderList();
    return api('/api/claude/history?' + qs.toString()).then(function (r) {
      if (seq !== reqSeq) return;
      st.rows = more ? st.rows.concat(r.sessions || []) : (r.sessions || []);
      st.total = r.total; st.matched = r.matched; st.nextBefore = r.nextBefore || null;
      if (r.projects) st.projects = r.projects;
      st.loaded = true;
    }).catch(function (err) {
      if (seq !== reqSeq) return;
      st.error = err.status === 404 ? 'History is not available on this server version. Restart Lumina to enable it.' : err.message;
    }).then(function () { if (seq === reqSeq) { st.loading = false; renderList(); } });
  }

  function loadStats() {
    return api('/api/claude/insights-store').then(function (s) { st.stats = s; renderSavedBtn(); }, function () { });
  }
  function renderSavedBtn() {
    var b = ref('saved'); if (!b) return;
    var s = st.stats;
    b.innerHTML = L.icon('folder', 16) + ' Saved insights' + (s ? ' <span class="ct-hist-dim">' + s.count + ' · ' + esc(L.fmt.bytes(s.totalBytes)) + '</span>' : '');
  }

  function projectOptions() {
    var cur = st.project;
    var list = (st.projects || []).map(function (p) {
      return typeof p === 'string' ? { id: p, name: p } : { id: p.id || p.project || p.name, name: p.name || p.projectName || p.id, count: p.count };
    });
    return '<option value="">All projects</option>' + list.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === cur ? ' selected' : '') + '>' + esc(p.name) + (p.count ? ' (' + p.count + ')' : '') + '</option>';
    }).join('');
  }

  function rowHtml(r) {
    var when = r.lastAt || r.firstAt;
    var meta = [];
    meta.push('<span title="' + esc(r.cwd || '') + '">' + esc(r.projectName || r.project || '—') + '</span>');
    meta.push('<span title="' + esc(when || '') + '">' + esc(L.fmt.dateTime(when)) + ' <span class="ct-hist-dim">(' + esc(L.fmt.relTime(when)) + ')</span></span>');
    if (r.gitBranch) meta.push('<span class="ct-hist-mono">' + esc(r.gitBranch) + '</span>');
    if (r.durationMs) meta.push(esc(L.fmt.duration(r.durationMs)));
    meta.push('<b>' + esc(L.fmt.usd(r.costUsd)) + '</b>');
    meta.push(esc(L.fmt.tokens(r.tokens)) + ' tokens');
    if ((r.models || []).length) meta.push(esc(r.models.map(function (m) { return CT.prettyModel(m); }).join(', ')));
    var tail = '';
    if (r.handoff) tail += '<div class="ct-hist-handoff"><span class="l-label">Where it left off</span><span>' + esc(r.handoff) + '</span></div>';
    else if (r.lastMessage) tail += '<div class="ct-hist-last">' + esc(r.lastMessage) + '</div>';
    var inLumina = r.live && CT.Term.forPid(r.live);
    var move = r.live && !inLumina && CT.Term.available();
    var isOpen = r.sessionId === openSid;
    var row = '<button type="button" class="l-card ct-hist-row' + (isOpen ? ' is-open' : '') + '" data-act="h-open" data-sid="' + esc(r.sessionId) + '" aria-expanded="' + isOpen + '">' +
      '<div class="ct-hist-head"><b class="ct-hist-title">' + esc(r.title || r.firstPrompt || r.sessionId) + '</b>' +
        (r.live ? '<span class="l-pill ok"><span class="l-dot"></span>live</span>' : '') +
        (inLumina ? '<span class="l-pill" title="Runs in a live terminal inside Lumina">in Lumina</span>' : '') +
        (r.continuedIn ? '<span class="l-pill" title="Continued in another session">continued</span>' : '') + '</div>' +
      '<div class="ct-hist-meta">' + meta.join('<span class="ct-hist-sep">·</span>') + '</div>' + tail + '</button>';
    if (isOpen) return '<div class="ct-hist-item has-acts">' + row + '</div>';
    if (!move) return row;
    // Running in an outside window: offer to continue it inside Lumina (sibling button, not nested)
    return '<div class="ct-hist-item has-act">' + row +
      '<button type="button" class="l-claude-btn sm ct-hist-row-act" data-act="h-move" data-pid="' + esc(r.live) + '" title="End the outside process and continue this conversation in a live terminal inside Lumina">' +
      '<span class="ico">' + L.icon('claude', 16, { color: 'currentColor' }) + '</span>Move into Lumina</button></div>';
  }

  function renderList() {
    var list = ref('list'); if (!list) return;
    var sel = ref('project');
    if (sel && document.activeElement !== sel) sel.innerHTML = projectOptions();
    var cnt = ref('count');
    if (cnt) cnt.textContent = st.loaded ? (st.matched === st.total ? st.total + ' sessions' : st.matched + ' of ' + st.total) : '';
    var more = ref('more');
    if (st.error && !st.rows.length) {
      list.innerHTML = '<div class="l-empty"><h3>History unavailable</h3><p>' + esc(st.error) + '</p><button type="button" class="l-btn sm" data-act="h-retry">Try again</button></div>';
    } else if (!st.loaded) {
      list.innerHTML = '<div class="ct-loading">' + '<div class="l-skeleton" style="height:64px"></div>'.repeat(4) + '</div>';
    } else if (!st.rows.length) {
      list.innerHTML = '<div class="l-empty"><h3>' + (st.q || st.project ? 'No matching sessions' : 'No past sessions yet') + '</h3><p>' +
        (st.q || st.project ? 'Try a different search or project.' : 'Claude sessions show up here once they have a transcript.') + '</p></div>';
    } else {
      list.innerHTML = st.rows.map(rowHtml).join('');
    }
    placeDetail();
    if (more) more.innerHTML = st.nextBefore ? '<button type="button" class="l-btn" data-act="h-more"' + (st.loading ? ' disabled' : '') + '>Load more</button>' : '';
    renderSavedBtn();
  }

  function onHostInput(e) {
    if (e.target.matches('[data-ref="q"]')) {
      var v = e.target.value.trim();
      clearTimeout(qTimer);
      qTimer = setTimeout(function () { if (v !== st.q) { st.q = v; st.nextBefore = null; load(false); } }, 250);
    }
  }
  function onHostChange(e) {
    if (e.target.matches('[data-ref="project"]')) {
      st.project = e.target.value; CT.lsSet(LS_PROJECT, st.project);
      st.rows = []; st.nextBefore = null; st.loaded = false; renderList(); load(false);
    }
  }
  // Session detail in place: under its row, pushing the rest of the list down.
  // Survives list re-renders (the same element is moved back under its row).
  function toggleDetail(sid) {
    if (sid === openSid) { closeDetail(); return; }
    closeDetail();
    openSid = sid;
    detailEl = document.createElement('div');
    detailEl.className = 'ct-hist-inline';
    detailEl.setAttribute('role', 'region');
    detailEl.setAttribute('aria-label', 'Session details');
    detailEl.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !e.target.closest('input, textarea')) { e.stopPropagation(); closeDetail(true); }
    });
    // The row's action buttons (save / delete insights, open or move into Lumina, resume)
    actsEl = document.createElement('div');
    actsEl.className = 'ct-hist-row-acts';
    actsEl.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeDetail(true); } });
    if (window.ResizeObserver) {
      actsRO = new ResizeObserver(function () {
        var item = actsEl.parentNode;
        if (item) item.style.setProperty('--acts-w', actsEl.offsetWidth + 'px');
      });
      actsRO.observe(actsEl);
    }
    detailH = openInline(sid, detailEl, { compact: true, actionsEl: actsEl, onClose: function () { closeDetail(true); } });
    renderList();   // re-render so the row gets its action area
  }
  function rowFor(sid) {
    var list = ref('list'); if (!list || !sid) return null;
    var rows = list.querySelectorAll('.ct-hist-row[data-sid]');
    for (var i = 0; i < rows.length; i++) if (rows[i].getAttribute('data-sid') === sid) return rows[i];
    return null;
  }
  function placeDetail() {
    if (!detailEl) return;
    var row = rowFor(openSid);
    if (!row) { if (st.loaded && !st.loading) closeDetail(); return; }
    var anchor = row.closest('.ct-hist-item') || row;
    if (anchor.nextSibling !== detailEl) anchor.parentNode.insertBefore(detailEl, anchor.nextSibling);
    if (anchor !== row && actsEl.parentNode !== anchor) {
      anchor.appendChild(actsEl);
      anchor.style.setProperty('--acts-w', actsEl.offsetWidth + 'px');
    }
  }
  function closeDetail(focusRow) {
    if (!detailEl) return;
    var sid = openSid;
    if (detailH) detailH.close();
    if (detailEl.parentNode) detailEl.parentNode.removeChild(detailEl);
    if (actsRO) actsRO.disconnect();
    if (actsEl && actsEl.parentNode) actsEl.parentNode.removeChild(actsEl);
    detailEl = null; detailH = null; openSid = null; actsEl = null; actsRO = null;
    markOpen();
    renderList();   // put back the row's own Move into Lumina button
    var row = focusRow && rowFor(sid);
    if (row) row.focus({ preventScroll: true });
  }
  function markOpen() {
    var list = ref('list'); if (!list) return;
    list.querySelectorAll('.ct-hist-row[data-sid]').forEach(function (b) {
      var on = b.getAttribute('data-sid') === openSid;
      b.classList.toggle('is-open', on);
      b.setAttribute('aria-expanded', String(on));
    });
  }

  function onHostClick(e) {
    if ((detailEl && detailEl.contains(e.target)) || (actsEl && actsEl.contains(e.target))) return;   // the detail handles its own clicks
    var b = e.target.closest('[data-act]'); if (!b) return;
    var act = b.getAttribute('data-act');
    if (act === 'h-open') toggleDetail(b.getAttribute('data-sid'));
    else if (act === 'h-move') moveLive(Number(b.getAttribute('data-pid')), b);
    else if (act === 'h-more') load(true);
    else if (act === 'h-retry') { st.loaded = false; load(false); }
    else if (act === 'h-saved') savedMenu(b);
  }

  /* ---------- Saved insights ---------- */
  function savedMenu(anchor) {
    api('/api/claude/insights-store').then(function (s) { st.stats = s; renderSavedBtn(); }, function () { }).then(function () {
      var s = st.stats || { count: 0, totalBytes: 0 };
      L.menu(anchor, [
        { label: s.count + ' saved · ' + L.fmt.bytes(s.totalBytes), disabled: true },
        '-',
        { label: 'Open folder', icon: 'folder', onClick: function () { api('/api/claude/insights-store/open', { method: 'POST', body: {} }).catch(function (err) { L.toast(err.message, 'bad'); }); } },
        { label: 'Clear all', icon: 'trash', danger: true, disabled: !s.count, onClick: clearAll }
      ]);
    });
  }
  function clearAll() {
    var n = st.stats ? st.stats.count : 0;
    L.confirm('Delete all ' + n + ' saved insight files? This only removes the copies Lumina saved. Claude\'s own session transcripts are not touched.',
      { title: 'Clear saved insights', okLabel: 'Delete saved insights', danger: true }).then(function (ok) {
      if (!ok) return;
      api('/api/claude/insights-store', { method: 'DELETE' }).then(function () { L.toast('Saved insights cleared', 'ok'); loadStats(); }, function (err) { L.toast(err.message, 'bad'); });
    });
  }

  /* ---------- Detail dialog ---------- */
  function open(sid) {
    if (!sid) return null;
    var m = L.modal({ title: 'Session', wide: true, body: '<div class="ct-loading"><div class="l-skeleton" style="height:18px;width:60%"></div><div class="l-skeleton" style="height:14px;width:40%"></div></div>' });
    m.el.classList.add('ct-hist-modal');
    var ctx = { sid: sid, row: null, saved: null, tab: 'transcript', xview: CT.lsGet(LS_XCRIPT) === 'cli' ? 'cli' : 'chat', entries: null, changes: null, m: m };
    Promise.all([
      api('/api/claude/history/' + sidUrl(sid)).catch(function (err) { return { __err: err }; }),
      api('/api/claude/insights-store/' + sidUrl(sid)).catch(function () { return null; })
    ]).then(function (r) {
      if (r[0] && r[0].__err) {
        m.body.innerHTML = '<div class="l-empty"><h3>Session not found</h3><p>' + esc(r[0].__err.message) + '</p></div>';
        return;
      }
      ctx.row = r[0]; ctx.saved = r[1];
      buildDetail(ctx);
    });
    return m;
  }

  /* Same detail, rendered inside a page element instead of a dialog.
     hostEl: element to fill. opts.onClose(): called by the close button and by
     actions that leave the page (open in Lumina, move).
     opts.compact + opts.actionsEl (History list): no title / info line (the row
     above already shows them, and clicking the row toggles it); the action
     buttons go into actionsEl (on the row). Returns { close }. */
  function openInline(sid, hostEl, opts) {
    if (!sid || !hostEl) return null;
    opts = opts || {};
    var tall = CT.lsGet('ct-sess-tall') === '1';
    var compact = !!opts.compact;
    hostEl.innerHTML =
      '<div class="ct-sess-inline' + (tall ? ' is-tall' : '') + (compact ? ' is-compact' : '') + '">' +
        (compact ? '' : '<div class="ct-sess-ihead"><h3 class="ct-sess-ititle" data-d-title>Session</h3>' +
          '<button type="button" class="l-icon-btn sm" data-sess="tall" aria-pressed="' + tall + '" title="' + (tall ? 'Make shorter' : 'Make taller') + '" aria-label="Taller">' + L.icon('focus', 16) + '</button>' +
          '<button type="button" class="l-icon-btn sm" data-sess="close" title="Close session details" aria-label="Close session details">' + L.icon('close', 16) + '</button>' +
        '</div>') +
        '<div class="ct-sess-ibody"><div class="ct-loading"><div class="l-skeleton" style="height:18px;width:60%"></div><div class="l-skeleton" style="height:14px;width:40%"></div></div></div>' +
      '</div>';
    var wrap = hostEl.firstChild;
    var ctx = null;
    var m = {
      el: wrap, body: wrap.querySelector('.ct-sess-ibody'),
      close: function () { if (ctx) ctx.dead = true; if (opts.onClose) opts.onClose(); }
    };
    if (!compact) wrap.querySelector('.ct-sess-ihead').addEventListener('click', function (e) {
      var b = e.target.closest('[data-sess]');
      if (!b) return;
      if (b.getAttribute('data-sess') === 'close') return m.close();
      toggleTall(wrap);
    });
    var tab = CT.lsGet('ct-sess-tab');
    ctx = { sid: sid, row: null, saved: null, tab: ['transcript', 'insights', 'changes'].indexOf(tab) >= 0 ? tab : 'transcript',
      xview: CT.lsGet(LS_XCRIPT) === 'cli' ? 'cli' : 'chat', entries: null, changes: null, m: m, inline: true,
      compact: compact, actsEl: compact ? opts.actionsEl || null : null };
    Promise.all([
      api('/api/claude/history/' + sidUrl(sid)).catch(function (err) { return { __err: err }; }),
      api('/api/claude/insights-store/' + sidUrl(sid)).catch(function () { return null; })
    ]).then(function (r) {
      if (ctx.dead || !wrap.isConnected) return;
      if (r[0] && r[0].__err) {
        m.body.innerHTML = '<div class="l-empty"><h3>Session not found</h3><p>' + esc(r[0].__err.message) + '</p></div>';
        return;
      }
      ctx.row = r[0]; ctx.saved = r[1];
      buildDetail(ctx);
    });
    return { close: function () { ctx.dead = true; } };
  }

  function toggleTall(wrap) {
    var on = !wrap.classList.contains('is-tall');
    wrap.classList.toggle('is-tall', on);
    wrap.querySelectorAll('[data-sess="tall"]').forEach(function (x) {
      x.setAttribute('aria-pressed', String(on));
      x.title = on ? 'Make shorter' : 'Make taller';
    });
    CT.lsSet('ct-sess-tall', on ? '1' : '0');
  }
  // A detail element: in the body, or in the outside actions box (compact)
  function dq(ctx, sel) { return ctx.m.body.querySelector(sel) || (ctx.actsEl && ctx.actsEl.querySelector(sel)); }

  function buildDetail(ctx) {
    var r = ctx.row, m = ctx.m;
    var title = m.el.querySelector('[data-d-title]') || m.el.querySelector('.l-modal-head h2');
    if (title) title.textContent = r.title || r.firstPrompt || r.sessionId;
    var acts =
      '<div class="ct-hist-actions">' +
        (r.live && !ctx.compact ? '<span class="l-pill ok"><span class="l-dot"></span>live</span>' : '') +
        '<button type="button" class="l-btn sm danger" data-d="del-saved"' + (ctx.saved ? '' : ' hidden') + '>Delete saved insights</button>' +
        '<button type="button" class="l-btn sm" data-d="save-now">Save insights now</button>' +
        '<span class="ct-hist-live-acts" data-d-live></span>' +
        '<button type="button" class="l-btn sm" data-d="resume" title="Continue this conversation in a new terminal window">' + L.icon('claude', 16) + 'Resume in window</button>' +
      '</div>';
    var tall = m.el.classList.contains('is-tall');
    var tabRow =
      '<div class="ct-hist-tabrow">' +
        '<div class="l-seg ct-hist-tabs" role="tablist">' +
        [['transcript', 'Transcript'], ['insights', 'Insights'], ['changes', 'What changed']].map(function (t) {
          return '<button type="button" role="tab" data-d-tab="' + t[0] + '" aria-pressed="' + (t[0] === ctx.tab ? 'true' : 'false') + '">' + t[1] + '</button>';
        }).join('') + '</div>' +
        '<div class="ct-hist-tabextra" data-d-extra></div>' +
        (ctx.compact ? '<button type="button" class="l-icon-btn sm ct-hist-tall" data-sess="tall" aria-pressed="' + tall + '" title="' + (tall ? 'Make shorter' : 'Make taller') + '" aria-label="Taller">' + L.icon('focus', 16) + '</button>' : '') +
      '</div>';
    if (ctx.compact) {
      // The History row above already shows the title, info line, live pill and handoff
      if (ctx.actsEl) {
        ctx.actsEl.innerHTML = acts;
        ctx.actsEl.addEventListener('click', function (e) { onDetailClick(ctx, e); });
      }
      m.body.innerHTML = tabRow + '<div class="ct-hist-pane" data-d-pane></div>';
      m.body.addEventListener('click', function (e) { onDetailClick(ctx, e); });
      renderLiveActions(ctx);
      CT.Term.refresh().then(function () { renderLiveActions(ctx); });
      showTab(ctx, ctx.tab);
      return;
    }
    m.body.innerHTML =
      '<div class="ct-hist-dhead">' +
        '<div class="ct-hist-meta">' + [
          '<span title="' + esc(r.cwd || '') + '">' + esc(r.projectName || r.project || '—') + '</span>',
          '<span>' + esc(L.fmt.dateTime(r.firstAt)) + ' to ' + esc(L.fmt.dateTime(r.lastAt)) + '</span>',
          r.gitBranch ? '<span class="ct-hist-mono">' + esc(r.gitBranch) + '</span>' : '',
          r.durationMs ? esc(L.fmt.duration(r.durationMs)) : '',
          '<b>' + esc(L.fmt.usd(r.costUsd)) + '</b>',
          esc(L.fmt.tokens(r.tokens)) + ' tokens',
          (r.models || []).length ? esc(r.models.map(function (x) { return CT.prettyModel(x); }).join(', ')) : ''
        ].filter(Boolean).join('<span class="ct-hist-sep">·</span>') + '</div>' +
        acts +
      '</div>' +
      (r.handoff ? '<div class="ct-hist-handoff"><span class="l-label">Where it left off</span><span>' + esc(r.handoff) + '</span></div>' : '') +
      tabRow +
      '<div class="ct-hist-pane" data-d-pane></div>';
    m.body.addEventListener('click', function (e) { onDetailClick(ctx, e); });
    renderLiveActions(ctx);
    // Works from any tab: make sure the terminal list is known
    CT.Term.refresh().then(function () { renderLiveActions(ctx); });
    showTab(ctx, ctx.tab);
  }

  function pane(ctx) { return ctx.m.body.querySelector('[data-d-pane]'); }

  function showTab(ctx, tab) {
    ctx.tab = tab;
    if (ctx.inline) CT.lsSet('ct-sess-tab', tab);
    ctx.m.body.querySelectorAll('[data-d-tab]').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-d-tab') === tab ? 'true' : 'false'); });
    var extra = ctx.m.body.querySelector('[data-d-extra]');
    if (extra) extra.innerHTML = '';
    pane(ctx).innerHTML = '<div class="ct-loading"><div class="l-skeleton" style="height:14px;width:70%"></div><div class="l-skeleton" style="height:14px;width:45%"></div><div class="l-skeleton" style="height:14px;width:60%"></div></div>';
    if (tab === 'transcript') loadTranscript(ctx);
    else if (tab === 'insights') loadInsights(ctx);
    else loadChanges(ctx);
  }

  function onDetailClick(ctx, e) {
    var t = e.target.closest('[data-d-tab]');
    if (t) return showTab(ctx, t.getAttribute('data-d-tab'));
    if (e.target.closest('[data-sess="tall"]')) return toggleTall(ctx.m.el);
    var more = e.target.closest('[data-act="more"]');
    if (more) return CT.toggleMore(more);
    var xv = e.target.closest('[data-xview]');
    if (xv) { ctx.xview = xv.getAttribute('data-xview'); CT.lsSet(LS_XCRIPT, ctx.xview); return renderTranscript(ctx); }
    if (e.target.closest('[data-act="ins-retry"]')) return loadInsights(ctx);
    var a = e.target.closest('[data-area-toggle]');
    if (a) {
      var area = a.closest('.ct-hist-area');
      area.classList.toggle('is-open');
      a.setAttribute('aria-expanded', area.classList.contains('is-open') ? 'true' : 'false');
      return;
    }
    var d = e.target.closest('[data-d]');
    if (!d) return;
    var act = d.getAttribute('data-d');
    if (act === 'resume') resume(ctx, d);
    else if (act === 'move') moveLive(ctx.row.live, d, ctx);
    else if (act === 'open-here') openHere(ctx, d);
    else if (act === 'save-now') saveNow(ctx, d);
    else if (act === 'del-saved') delSaved(ctx, d);
  }

  function saveNow(ctx, btn) {
    L.busy(btn, api('/api/claude/insights-store/' + sidUrl(ctx.sid), { method: 'POST', body: {} }).then(function () {
      return api('/api/claude/insights-store/' + sidUrl(ctx.sid)).then(function (s) {
        ctx.saved = s;
        dq(ctx, '[data-d="del-saved"]').hidden = false;
        L.toast('Insights saved', 'ok');
        loadStats();
        if (ctx.tab === 'insights') loadInsights(ctx);
      });
    }).catch(function (err) { L.toast(err.message, 'bad'); }));
  }

  function delSaved(ctx, btn) {
    L.confirm('Delete the saved insights for this session? Claude\'s own transcript is not touched.', { title: 'Delete saved insights', okLabel: 'Delete', danger: true }).then(function (ok) {
      if (!ok) return;
      api('/api/claude/insights-store/' + sidUrl(ctx.sid), { method: 'DELETE' }).then(function () {
        ctx.saved = null; btn.hidden = true;
        L.toast('Saved insights deleted', 'ok');
        loadStats();
        if (ctx.tab === 'insights') loadInsights(ctx);
      }, function (err) { L.toast(err.message, 'bad'); });
    });
  }

  /* ---------- Live terminal inside Lumina (CT.Term) ---------- */
  // After a session starts inside Lumina: show it in the Current view
  function showLive() {
    if (L.tabs.current() !== 'claude') L.tabs.show('claude');
    if (view !== 'current') show('current');
  }
  function moveLive(pid, btn, ctx) {
    var a = CT.data.state.byPid[pid] || { pid: pid, name: (ctx && ctx.row && (ctx.row.projectName || ctx.row.project)) || 'session' };
    CT.Term.moveIn(a, btn).then(function (t) {
      if (!t) return;
      if (ctx) ctx.m.close();
      showLive();
      if (host && host.firstChild) load(false, true);
    });
  }
  function openHere(ctx, btn) {
    CT.Term.openHere(ctx.sid, btn).then(function () {
      ctx.m.close();
      showLive();
    }, function (err) {
      if (err.status === 409 && err.data && err.data.live && !err.data.terminal) {
        L.confirm(err.message + ' Move it into Lumina instead? That ends the outside process and continues the same conversation here.',
          { title: 'Still running', okLabel: 'Move into Lumina' }).then(function (ok) {
          if (!ok) return;
          moveLiveNoConfirm(err.data.live, btn, ctx);
        });
      } else if (err.status === 409 && err.data && err.data.terminal) {
        ctx.m.close();
        showLive();
      } else L.toast('Open in Lumina: ' + err.message, 'bad');
    });
  }
  function moveLiveNoConfirm(pid, btn, ctx) {
    L.busy(btn, CT.Term.start({ move: pid }).then(function (t) {
      if (CT.Panels && CT.Panels.adopt) CT.Panels.adopt(pid, t.pid);
      L.toast('Session now runs inside Lumina', 'ok');
      ctx.m.close();
      showLive();
    }, function (err) { L.toast('Move into Lumina: ' + err.message, 'bad'); }));
  }
  function renderLiveActions(ctx) {
    var box = dq(ctx, '[data-d-live]');
    if (!box) return;
    var r = ctx.row, html = '';
    var inLumina = r.live && CT.Term.forPid(r.live);
    if (inLumina) html = '<span class="l-pill" title="Runs in a live terminal inside Lumina">in Lumina</span>';
    else if (CT.Term.available()) {
      html = r.live ?
        '<button type="button" class="l-claude-btn sm" data-d="move" title="End the outside process (PID ' + esc(r.live) + ') and continue this conversation in a live terminal inside Lumina"><span class="ico">' + L.icon('claude', 20, { color: 'currentColor' }) + '</span>Move into Lumina</button>' :
        '<button type="button" class="l-claude-btn sm" data-d="open-here" title="Continue this conversation in a live terminal inside Lumina"><span class="ico">' + L.icon('claude', 20, { color: 'currentColor' }) + '</span>Open in Lumina</button>';
    }
    box.innerHTML = html;
  }

  function resume(ctx, btn) {
    L.busy(btn, api('/api/claude/history/' + sidUrl(ctx.sid) + '/resume', { method: 'POST', body: {} }).then(function () {
      L.toast('Opened Claude in a new terminal', 'ok');
    }, function (err) {
      if (err.status === 409) {
        L.modal({
          title: 'Still running',
          body: '<p style="margin:0">' + esc(err.message) + '</p>' +
            '<p class="ct-hist-dim" style="margin:8px 0 0">Find it in the Current view, or close that Claude window first and then resume.</p>',
          actions: [{ label: 'OK', kind: 'primary' }]
        });
      } else L.toast(err.message, 'bad');
    }));
  }

  /* ---------- Transcript ---------- */
  function loadTranscript(ctx) {
    if (ctx.entries) return renderTranscript(ctx);
    api('/api/claude/history/' + sidUrl(ctx.sid) + '/transcript?limit=200').then(function (e) { ctx.entries = e || []; }, function (err) { ctx.entries = err; })
      .then(function () { renderTranscript(ctx); });
  }
  function renderTranscript(ctx) {
    if (ctx.tab !== 'transcript') return;
    var p = pane(ctx), e = ctx.entries;
    if (e instanceof Error) { p.innerHTML = '<div class="l-empty"><h3>No transcript</h3><p>' + esc(e.message) + '</p></div>'; return; }
    var old = p.querySelector('.ct-hist-xscript');
    var top = old ? old.scrollTop : 0;
    var xbar = '<div class="ct-hist-xbar"><div class="l-seg" role="group" aria-label="Transcript style">' +
      ['chat', 'cli'].map(function (v) { return '<button type="button" data-xview="' + v + '" aria-pressed="' + (ctx.xview === v ? 'true' : 'false') + '">' + (v === 'chat' ? 'Chat' : 'CLI') + '</button>'; }).join('') + '</div>' +
      '<span class="ct-hist-dim">Last ' + e.length + ' entries</span></div>';
    // Chat / CLI sit on the same line as the Transcript / Insights / What changed tabs
    var extra = ctx.m.body.querySelector('[data-d-extra]');
    if (extra) extra.innerHTML = xbar;
    p.innerHTML = (extra ? '' : xbar) +
      '<div class="ct-hist-xscript' + (ctx.xview === 'cli' ? ' is-cli' : '') + '"><div class="ct-msg-list">' +
      (e.length ? e.map(function (x) { return CT.entryHtml(x, ctx.xview, ctx.row.cwd); }).join('') : '<div class="ct-msgs-empty">No messages in this transcript.</div>') + '</div></div>';
    var box = p.querySelector('.ct-hist-xscript');
    box.scrollTop = top || box.scrollHeight;
  }

  /* ---------- Insights ---------- */
  function loadInsights(ctx) {
    var p = pane(ctx);
    if (ctx.saved && ctx.saved.insights) {
      p.innerHTML = '<div class="ct-hist-ins"></div>';
      CT.Insights.render(p.firstChild, ctx.saved.insights, { foot: 'Saved ' + L.fmt.dateTime(ctx.saved.savedAt) + ' by Lumina. This is a snapshot, not live.', noRefresh: true });
      return;
    }
    api('/api/usage/claude/insights?session=' + sidUrl(ctx.sid)).then(function (x) {
      if (ctx.tab !== 'insights') return;
      p.innerHTML = '<div class="ct-hist-ins"></div>';
      CT.Insights.render(p.firstChild, x, { foot: 'Not saved yet. Computed now from the session log.' });
    }, function (err) {
      if (ctx.tab !== 'insights') return;
      p.innerHTML = '<div class="l-empty"><h3>No insights</h3><p>' + esc(err.message) + '</p><button type="button" class="l-btn sm" data-act="ins-retry">Try again</button></div>';
    });
  }

  /* ---------- What changed ---------- */
  function loadChanges(ctx) {
    var apply = function (c) { if (ctx.tab === 'changes') pane(ctx).innerHTML = changesHtml(c); };
    if (ctx.changes) return apply(ctx.changes);
    api('/api/claude/changes?sid=' + sidUrl(ctx.sid)).then(function (c) { ctx.changes = c; apply(c); }, function (err) {
      if (ctx.tab === 'changes') pane(ctx).innerHTML = '<div class="l-empty"><h3>Could not load changes</h3><p>' + esc(err.message) + '</p></div>';
    });
  }
  function lines(a, r) { return '<span class="ct-hist-add">+' + (a || 0) + '</span> <span class="ct-hist-del">-' + (r || 0) + '</span>'; }
  function changesHtml(c) {
    if (!c || c.available === false) {
      return '<div class="l-empty"><h3>No git changes to show</h3><p>' + esc((c && c.reason) || 'Git information is not available for this session.') + '</p></div>';
    }
    var t = c.totals || {};
    var commits = c.commits || [];
    var h = '<div class="ct-hist-ctotal"><b>' + commits.length + ' commits</b>' +
      '<span>' + (t.files != null ? t.files + ' files · ' : '') + lines(t.added, t.removed) + '</span>' +
      (c.branch ? '<span class="ct-hist-mono">' + esc(c.branch) + '</span>' : '') + '</div>';
    if (c.uncommitted) {
      var u = c.uncommitted;
      var n = typeof u === 'object' ? (u.files != null ? u.files : u.count) : null;
      h += '<p class="ct-hist-note">Uncommitted changes in the working folder' + (n != null ? ': ' + esc(String(n)) + ' files' : '') + '.</p>';
    }
    var areas = c.areas || [];
    h += '<h3 class="l-label ct-hist-h">By area</h3>';
    h += areas.length ? '<div class="ct-hist-areas">' + areas.map(function (a) {
      var pct = Math.max(0, Math.min(100, a.pct || 0));
      var nc = Array.isArray(a.commits) ? a.commits.length : a.commits;
      return '<div class="ct-hist-area"><button type="button" class="ct-hist-area-head" data-area-toggle aria-expanded="false">' +
        '<span class="ct-hist-area-name">' + L.icon('chevron', 14) + esc(a.label || a.area) + '</span>' +
        '<span class="ct-hist-bar-track"><span class="ct-hist-bar-fill" style="width:' + pct + '%"></span></span>' +
        '<b class="ct-hist-pct">' + Math.round(pct) + '%</b>' +
        '<span class="ct-hist-area-n">' + (a.files || 0) + ' files · ' + lines(a.added, a.removed) + '</span></button>' +
        '<div class="ct-hist-area-body">' +
          ((a.topFiles || []).length ? '<div class="ct-hist-files">' + a.topFiles.map(function (f) {
            var name = typeof f === 'string' ? f : (f.file || f.path || '');
            return '<div class="ct-hist-file"><span class="ct-hist-mono" title="' + esc(name) + '">' + esc(name) + '</span>' + (typeof f === 'object' ? '<span>' + lines(f.added, f.removed) + '</span>' : '') + '</div>';
          }).join('') + '</div>' : '') +
          (nc != null ? '<p class="ct-hist-dim">' + nc + ' commits touch this area</p>' : '') +
        '</div></div>';
    }).join('') + '</div>' : '<p class="ct-hist-dim">No files changed in this session\'s time window.</p>';
    h += '<h3 class="l-label ct-hist-h">Commits (' + commits.length + ')</h3>';
    h += commits.length ? '<div class="ct-hist-commits">' + commits.map(function (k) {
      return '<div class="ct-hist-commit"><span class="ct-hist-mono ct-hist-hash">' + esc(String(k.hash || '').slice(0, 7)) + '</span>' +
        '<span class="ct-hist-subject" title="' + esc(k.subject) + '">' + esc(k.subject) + '</span>' +
        '<span class="ct-hist-dim">' + esc(L.fmt.dateTime(k.at)) + '</span><span>' + (k.files || 0) + ' files ' + lines(k.added, k.removed) + '</span></div>';
    }).join('') + '</div>' : '<p class="ct-hist-dim">No commits in this session\'s time window.</p>';
    return h;
  }

  return { mount: mount, open: open, openInline: openInline, show: show, view: currentView };
})();
