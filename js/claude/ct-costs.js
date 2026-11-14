/* ============================================================
   ct-costs.js — cost breakdown (CT.Costs)

   CT.Costs.mount(el) -> { destroy }
   Cost by project + cost by model for Today / 7 days / 30 days,
   from CT.data summaries. Range choice is shared (localStorage
   'ct-cost-range'). Styles: css/tabs/ct-shared.css.

   Session segments: click a project row → its bar splits into one
   segment per session (GET /api/usage/claude/sessions?range=&project=).
   Hover / focus a segment → popup (title, date, cost, tokens, duration,
   models); click / Enter → the session's details (transcript, insights,
   what changed) open inline beside the list via CT.History.openInline;
   click the same segment again or × to close them. Session rows are
   cached per range+project for all instances; a new 'summary' whose
   project cost changed marks them stale (refetched only while open).
   Event: CT.data 'costsessions' (cache key) when a fetch finishes.
   ============================================================ */
CT.Costs = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;
  var D = CT.data;
  var MODEL_COLORS = ['ct-c-purple', 'ct-c-blue', 'ct-c-teal', 'ct-c-gold', 'ct-c-green', 'ct-c-slate'];
  var SMALL_SHARE = 0.02;   // sessions under 2% of the project ...
  var SMALL_GROUP_MIN = 4;  // ... are grouped once there are at least this many
  var popSeq = 0;

  function savedRange() {
    var r = CT.lsGet('ct-cost-range');
    return CT.RANGES.some(function (x) { return x.id === r; }) ? r : 'today';
  }

  function barList(items, labelKey, colorFn) {
    var max = items.reduce(function (m, it) { return Math.max(m, it.costUsd || 0); }, 0) || 1;
    return '<div class="l-barlist">' + items.map(function (it, i) {
      var w = Math.max(1, Math.round(((it.costUsd || 0) / max) * 100));
      var label = labelKey === 'model' ? CT.prettyModel(it.model) : (it.project || 'Other');
      return '<div class="l-barlist-row" data-key="' + esc(labelKey === 'model' ? it.model : (it.project || '')) + '"><span class="ct-bar-label" title="' + esc(labelKey === 'model' ? it.model : it.project) + '">' + esc(label) + '</span>' +
        '<span class="l-progress" role="img" aria-label="' + esc(label + ' ' + L.fmt.usd(it.costUsd || 0)) + '"><span class="' + colorFn(i) + '" style="width:' + w + '%"></span></span>' +
        '<span>' + esc(L.fmt.usd(it.costUsd || 0)) + '</span></div>';
    }).join('') + '</div>';
  }

  /* ---------- Session rows per range + project (shared by all instances) ---------- */
  var cache = {};   // key -> { status: 'loading'|'ok'|'error', sessions, projCost, stale, promise }
  function ckey(range, proj) { return range + '|' + proj; }
  function projCost(range, proj) {
    var s = D.state.summaries[range];
    if (!s || typeof s !== 'object') return null;
    var hit = (s.byProject || []).filter(function (p) { return (p.project || '') === proj; })[0];
    return hit ? (hit.costUsd || 0) : 0;
  }
  function fetchSessions(range, proj) {
    var k = ckey(range, proj);
    var c = cache[k];
    if (c && c.promise) return c.promise;
    if (c && c.status === 'ok' && !c.stale) return Promise.resolve(c);
    c = cache[k] = c || { status: 'loading', sessions: null };
    if (c.status !== 'ok') c.status = 'loading';
    var cost = projCost(range, proj);
    c.promise = L.api('/api/usage/claude/sessions?range=' + encodeURIComponent(range) + '&project=' + encodeURIComponent(proj), { silent: true }).then(function (d) {
      var want = String(proj).toLowerCase();
      // filter here too, in case the server ignores ?project=
      c.sessions = (Array.isArray(d && d.sessions) ? d.sessions : []).filter(function (r) { return String(r.project || '').toLowerCase() === want; });
      c.status = 'ok'; c.stale = false; c.projCost = cost;
    }).catch(function () {
      if (c.status !== 'ok') c.status = 'error';
    }).then(function () {
      c.promise = null;
      D.emit('costsessions', k);
      return c;
    });
    return c.promise;
  }
  // New summary for a range: rows whose project cost moved are stale
  var openCount = {};   // key -> number of instances showing it open
  D.on('summary', function (range) {
    Object.keys(cache).forEach(function (k) {
      var i = k.indexOf('|');
      if (k.slice(0, i) !== range) return;
      var c = cache[k];
      if (c.status !== 'ok' || c.promise) return;
      var now = projCost(range, k.slice(i + 1));
      if (now === null || Math.abs(now - (c.projCost || 0)) < 0.005) return;
      c.stale = true;
      if (openCount[k]) fetchSessions(range, k.slice(i + 1));
    });
  });

  /* ---------- Segment helpers ---------- */
  function sessionTokens(s) {
    if (typeof s.tokens === 'number') return s.tokens;
    return (s.models || []).reduce(function (n, m) { return n + (m.input || 0) + (m.output || 0) + (m.cacheRead || 0) + (m.cacheWrite || 0); }, 0);
  }
  function sessionModels(s) {
    var list = (s.models || []).slice().sort(function (a, b) { return (b.costUsd || 0) - (a.costUsd || 0); })
      .map(function (m) { return m.label || CT.prettyModel(m.model); });
    if (!list.length && s.model) list = [s.model];
    return list.filter(function (m, i) { return list.indexOf(m) === i; });
  }
  function sessionName(s) { return s.title || ('Session ' + String(s.sessionId || '').slice(0, 8)); }
  function sameDay(a, b) { var x = new Date(a), y = new Date(b); return x.toDateString() === y.toDateString(); }
  function whenText(first, last) {
    if (!first && !last) return 'Time unknown';
    if (!first || !last) return L.fmt.dateTime(first || last);
    if (sameDay(first, last)) return L.fmt.dateTime(first) + ' – ' + L.fmt.time(last);
    return L.fmt.dateTime(first) + ' – ' + L.fmt.dateTime(last);
  }

  // Sessions → segments, oldest first; tiny ones grouped when there are many
  function buildSegments(sessions) {
    var list = sessions.filter(function (s) { return (s.costUsd || 0) > 0; })
      .sort(function (a, b) { return Date.parse(a.firstAt || a.startedAt || 0) - Date.parse(b.firstAt || b.startedAt || 0); });
    var total = list.reduce(function (n, s) { return n + (s.costUsd || 0); }, 0);
    if (!total) return { total: 0, segs: [] };
    var small = list.filter(function (s) { return s.costUsd / total < SMALL_SHARE; });
    var group = small.length >= SMALL_GROUP_MIN;
    var segs = list.filter(function (s) { return !group || s.costUsd / total >= SMALL_SHARE; })
      .map(function (s) { return { kind: 'one', s: s, cost: s.costUsd }; });
    if (group) segs.push({ kind: 'group', list: small, cost: small.reduce(function (n, s) { return n + s.costUsd; }, 0) });
    return { total: total, segs: segs };
  }

  function segAria(seg) {
    if (seg.kind === 'group') return seg.list.length + ' small sessions, ' + L.fmt.usd(seg.cost);
    var s = seg.s;
    return sessionName(s) + ', ' + L.fmt.usd(s.costUsd) + ', ' + whenText(s.firstAt, s.lastAt);
  }

  function popHtml(seg) {
    if (seg.kind === 'group') {
      var l = seg.list.slice().sort(function (a, b) { return b.costUsd - a.costUsd; });
      var tok = l.reduce(function (n, s) { return n + sessionTokens(s); }, 0);
      var firsts = l.map(function (s) { return s.firstAt || s.startedAt; }).filter(Boolean).sort();
      var lasts = l.map(function (s) { return s.lastAt || s.updatedAt; }).filter(Boolean).sort();
      return '<div class="ct-seg-pop-title">' + l.length + ' small sessions</div>' +
        '<div class="ct-seg-pop-sub">' + esc(whenText(firsts[0], lasts[lasts.length - 1])) + '</div>' +
        '<dl class="ct-seg-pop-grid"><dt>Cost</dt><dd>' + esc(L.fmt.usd(seg.cost)) + '</dd><dt>Tokens</dt><dd>' + esc(L.fmt.tokens(tok)) + '</dd></dl>' +
        '<ul class="ct-seg-pop-list">' + l.slice(0, 5).map(function (s) {
          return '<li><span>' + esc(sessionName(s)) + '</span><b>' + esc(L.fmt.usd(s.costUsd)) + '</b></li>';
        }).join('') + (l.length > 5 ? '<li class="is-more">and ' + (l.length - 5) + ' more</li>' : '') + '</ul>' +
        '<div class="ct-seg-pop-hint">Each is under 2% of this project. Click to show the largest one.</div>';
    }
    var s = seg.s;
    var dur = s.durationMs || (s.firstAt && s.lastAt ? Date.parse(s.lastAt) - Date.parse(s.firstAt) : null);
    var models = sessionModels(s);
    return '<div class="ct-seg-pop-title">' + esc(sessionName(s)) + '</div>' +
      '<div class="ct-seg-pop-sub">' + esc(whenText(s.firstAt || s.startedAt, s.lastAt || s.updatedAt)) + '</div>' +
      '<dl class="ct-seg-pop-grid">' +
        '<dt>Cost</dt><dd>' + esc(L.fmt.usd(s.costUsd)) + '</dd>' +
        '<dt>Tokens</dt><dd>' + esc(L.fmt.tokens(sessionTokens(s))) + '</dd>' +
        '<dt>Duration</dt><dd>' + esc(L.fmt.duration(dur)) + '</dd>' +
        '<dt>' + (models.length > 1 ? 'Models' : 'Model') + '</dt><dd>' + esc(models.join(', ') || 'Unknown') + '</dd>' +
      '</dl>' +
      '<div class="ct-seg-pop-hint">Click to show this session here</div>';
  }

  function mount(el) {
    var range = savedRange();
    var openProj = null;          // project name shown as segments (one at a time)
    var segMap = {};              // segment id -> seg (current render)
    var popFor = null;            // segment element the popup belongs to
    var selSid = null;            // session shown in the inline detail pane
    var detail = null;            // CT.History.openInline handle
    var inst = ++popSeq;
    var popId = 'ct-seg-pop-' + inst;
    var pop = document.createElement('div');
    pop.className = 'ct-seg-pop';
    pop.id = popId;
    pop.setAttribute('role', 'tooltip');
    pop.hidden = true;
    document.body.appendChild(pop);

    el.classList.add('ct-costs');
    el.setAttribute('aria-label', 'Cost breakdown');
    el.innerHTML =
      '<div class="ct-costs-grid">' +
        '<section class="l-card"><div class="l-card-head plain"><h2 class="l-card-title">Cost by project</h2><span class="l-kpi-sub" data-ref="projSub"></span>' +
          '<span class="shell-spacer"></span><div class="l-seg" role="group" aria-label="Cost range" data-ref="range">' +
          CT.RANGES.map(function (x) { return '<button type="button" data-range="' + x.id + '" aria-pressed="false">' + x.label + '</button>'; }).join('') +
          '</div></div><div class="l-card-body ct-costs-body" data-ref="body"><div class="ct-costs-list" data-ref="byProject"></div><div class="ct-sess-detail" data-ref="detail" role="region" aria-label="Session details" hidden></div></div></section>' +
      '</div>';
    var r = {};
    el.querySelectorAll('[data-ref]').forEach(function (n) { r[n.getAttribute('data-ref')] = n; });

    function setOpen(proj) {
      if (openProj) openCount[ckey(range, openProj)] = Math.max(0, (openCount[ckey(range, openProj)] || 1) - 1);
      openProj = proj;
      if (openProj) {
        openCount[ckey(range, openProj)] = (openCount[ckey(range, openProj)] || 0) + 1;
        fetchSessions(range, openProj);
      }
    }

    function setButtons() {
      r.range.querySelectorAll('[data-range]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-range') === range)); });
    }

    function projBar(it, max, idx) {
      var proj = it.project || '';
      var name = it.project || 'Other';
      var w = Math.max(1, Math.round(((it.costUsd || 0) / max) * 100));
      var isOpen = proj === openProj && !!proj;
      var c = isOpen ? cache[ckey(range, proj)] : null;
      var hintId = 'ct-proj-hint-' + inst + '-' + idx;
      var bar, hint = '';
      if (isOpen && c && c.status === 'ok' && c.sessions) {
        var b = buildSegments(c.sessions);
        if (b.segs.length) {
          bar = '<span class="l-progress ct-segbar" role="group" aria-label="' + esc(name + ' sessions') + '"><span class="ct-segs" style="width:' + w + '%">' +
            b.segs.map(function (seg, i) {
              var id = idx + '-' + i;
              segMap[id] = seg;
              var share = (seg.cost / b.total) * 100;
              var tint = seg.kind === 'group' ? 'ct-seg-small' : 'ct-seg-t' + (i % 3);
              var sel = selSid && segSid(seg) === selSid;
              return '<button type="button" class="ct-seg ' + tint + (sel ? ' is-sel' : '') + '" aria-pressed="' + !!sel + '" data-seg="' + id + '" style="flex-grow:' + share.toFixed(3) + '" aria-label="' + esc(segAria(seg)) + '"></button>';
            }).join('') + '</span></span>';
          var n = c.sessions.filter(function (x) { return (x.costUsd || 0) > 0; }).length;
          hint = '<div class="ct-proj-hint" id="' + hintId + '">' + n + (n === 1 ? ' session' : ' sessions') + ' · hover a segment for details, click to show it</div>';
        } else {
          bar = '<span class="l-progress"><span class="ct-c-claude" style="width:' + w + '%"></span></span>';
          hint = '<div class="ct-proj-hint" id="' + hintId + '">No session details for this range.</div>';
        }
      } else {
        bar = '<span class="l-progress' + (isOpen ? ' is-loading' : '') + '" role="img" aria-label="' + esc(name + ' ' + L.fmt.usd(it.costUsd || 0)) + '"><span class="ct-c-claude" style="width:' + w + '%"></span></span>';
        if (isOpen) hint = '<div class="ct-proj-hint" id="' + hintId + '">' + (c && c.status === 'error'
          ? 'Could not load sessions. <button type="button" class="ct-more" data-act="retry-sessions">Try again</button>'
          : 'Loading sessions…') + '</div>';
      }
      return '<div class="ct-proj' + (isOpen ? ' is-open' : '') + '" data-key="' + esc(proj) + '">' +
        '<div class="l-barlist-row ct-proj-row" data-proj="' + esc(proj) + '">' +
          '<button type="button" class="ct-bar-label ct-proj-btn" data-proj-btn aria-expanded="' + isOpen + '"' + (isOpen ? ' aria-describedby="' + hintId + '"' : '') +
            ' title="' + esc(isOpen ? 'Hide sessions' : 'Show sessions for ' + name) + '"' + (proj ? '' : ' disabled') + '>' +
            '<span class="ct-proj-chev" aria-hidden="true">' + L.icon('chevron', 14) + '</span><span class="ct-proj-name">' + esc(name) + '</span></button>' +
          bar +
          '<span>' + esc(L.fmt.usd(it.costUsd || 0)) + '</span>' +
        '</div>' + hint + '</div>';
    }

    function render() {
      hidePop();
      var rLabel = CT.rangeLabel(range).toLowerCase();
      r.projSub.textContent = 'API-equivalent · click a project for its sessions';
      var s = D.state.summaries[range];
      if (!s) {
        var skel = '<div class="l-barlist">' + [80, 60, 40].map(function (w) { return '<div class="l-skeleton" style="height:16px;width:' + w + '%"></div>'; }).join('') + '</div>';
        r.byProject.innerHTML = skel;
        return;
      }
      if (s === 'unavailable' || s === 'error') {
        var msg = s === 'unavailable' ? '<div class="l-empty ct-cost-empty"><h3>Cost tracking not available yet</h3><p>Costs appear once usage telemetry is connected.</p></div>'
          : '<div class="l-empty ct-cost-empty"><h3>Could not load costs</h3><button type="button" class="l-btn sm" data-act="retry-costs">Try again</button></div>';
        r.byProject.innerHTML = msg;
        return;
      }
      var proj = (s.byProject || []).slice().sort(function (a, b) { return (b.costUsd || 0) - (a.costUsd || 0); }).slice(0, 10);
      var none = '<div class="l-empty ct-cost-empty"><p>No usage recorded for ' + esc(rLabel) + '.</p></div>';
      // keep focus on the same row / segment across re-renders
      var ae = document.activeElement;
      var keep = ae && r.byProject.contains(ae) ? (ae.hasAttribute('data-seg') ? '[data-seg="' + ae.getAttribute('data-seg') + '"]'
        : (ae.hasAttribute('data-proj-btn') ? 'proj:' + ae.closest('[data-proj]').getAttribute('data-proj') : null)) : null;
      segMap = {};
      if (openProj && !proj.some(function (p) { return (p.project || '') === openProj; })) setOpen(null);
      var max = proj.reduce(function (m, it) { return Math.max(m, it.costUsd || 0); }, 0) || 1;
      r.byProject.innerHTML = proj.length ? '<div class="l-barlist ct-proj-list">' + proj.map(function (it, i) { return projBar(it, max, i); }).join('') + '</div>' : none;
      if (keep) {
        var t = null;
        if (keep.indexOf('proj:') === 0) {
          var want = keep.slice(5);
          r.byProject.querySelectorAll('[data-proj]').forEach(function (row) { if (row.getAttribute('data-proj') === want) t = row.querySelector('[data-proj-btn]'); });
        } else t = r.byProject.querySelector(keep);
        if (t) t.focus({ preventScroll: true });
      }
    }

    /* ---------- Popup ---------- */
    function showPop(segEl) {
      var seg = segMap[segEl.getAttribute('data-seg')];
      if (!seg) return;
      if (popFor && popFor !== segEl) popFor.removeAttribute('aria-describedby');
      popFor = segEl;
      segEl.setAttribute('aria-describedby', popId);
      pop.innerHTML = popHtml(seg);
      pop.hidden = false;
      var b = segEl.getBoundingClientRect();
      var pw = pop.offsetWidth, ph = pop.offsetHeight;
      var vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
      var left = Math.max(8, Math.min(vw - pw - 8, b.left + b.width / 2 - pw / 2));
      var top = b.top - ph - 10;
      var below = top < 8;
      if (below) top = Math.min(vh - ph - 8, b.bottom + 10);
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(Math.max(8, top)) + 'px';
      pop.classList.toggle('is-below', below);
      window.addEventListener('scroll', hidePop, true);
    }
    function hidePop() {
      if (popFor) popFor.removeAttribute('aria-describedby');
      popFor = null;
      pop.hidden = true;
      window.removeEventListener('scroll', hidePop, true);
    }

    function segSid(seg) {
      var s = seg.kind === 'group' ? seg.list.slice().sort(function (a, b) { return b.costUsd - a.costUsd; })[0] : seg.s;
      return s && s.sessionId || null;
    }
    // Session details open inline, next to the project list (no dialog).
    // Clicking the selected segment again closes them.
    function openSession(segEl) {
      var seg = segMap[segEl.getAttribute('data-seg')];
      if (!seg) return;
      var sid = segSid(seg);
      if (!sid) return;
      hidePop();
      if (sid === selSid) { closeDetail(); return; }
      if (!CT.History || typeof CT.History.openInline !== 'function') { L.toast('Session details are not available yet', 'info'); return; }
      if (detail) detail.close();
      selSid = sid;
      r.detail.hidden = false;
      r.body.classList.add('has-detail');
      detail = CT.History.openInline(sid, r.detail, { onClose: closeDetail });
      markSel();
    }
    function closeDetail() {
      if (detail) detail.close();
      detail = null;
      selSid = null;
      r.detail.hidden = true;
      r.detail.innerHTML = '';
      r.body.classList.remove('has-detail');
      markSel();
    }
    function markSel() {
      r.byProject.querySelectorAll('[data-seg]').forEach(function (b) {
        var seg = segMap[b.getAttribute('data-seg')];
        var on = !!(selSid && seg && segSid(seg) === selSid);
        b.classList.toggle('is-sel', on);
        b.setAttribute('aria-pressed', String(on));
      });
    }

    function onClick(e) {
      if (r.detail.contains(e.target)) return;   // the detail pane handles its own clicks
      var segEl = e.target.closest('[data-seg]');
      if (segEl && el.contains(segEl)) { openSession(segEl); return; }
      var row = e.target.closest('[data-proj]');
      if (row && el.contains(row) && !e.target.closest('[data-act]')) {
        var p = row.getAttribute('data-proj');
        if (!p) return;
        setOpen(openProj === p ? null : p);
        render();
        return;
      }
      var b = e.target.closest('[data-range], [data-act="retry-costs"], [data-act="retry-sessions"]');
      if (!b || !el.contains(b)) return;
      if (b.getAttribute('data-act') === 'retry-sessions') {
        if (openProj) fetchSessions(range, openProj);
        render();
        return;
      }
      if (b.hasAttribute('data-range')) {
        changeRange(b.getAttribute('data-range'));
        D.emit('costrange', range);
        return;
      }
      delete D.state.summaries[range];
      render();
      D.loadSummary(range);
    }
    function changeRange(rg) {
      var keepProj = openProj;
      setOpen(null);
      range = rg;
      CT.lsSet('ct-cost-range', range);
      D.want(range);
      if (keepProj) setOpen(keepProj);   // same project stays open in the new range (dropped in render if absent)
      setButtons();
      render();
    }
    function onOver(e) {
      var segEl = e.target.closest('[data-seg]');
      if (segEl && segEl !== popFor && el.contains(segEl)) showPop(segEl);
    }
    function onOut(e) {
      var segEl = e.target.closest('[data-seg]');
      if (!segEl || segEl !== popFor) return;
      if (e.relatedTarget && segEl.contains(e.relatedTarget)) return;
      if (document.activeElement === segEl && segEl.matches(':focus-visible')) return;   // keyboard focus keeps it
      hidePop();
    }
    function onFocusIn(e) {
      var segEl = e.target.closest('[data-seg]');
      if (segEl) showPop(segEl); else hidePop();
    }
    function onFocusOut(e) {
      if (e.target.closest('[data-seg]') && !(e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('[data-seg]'))) hidePop();
    }
    function onKey(e) {
      if (e.key === 'Escape' && popFor) { hidePop(); e.stopPropagation(); return; }
      if (e.key === 'Escape' && selSid && r.detail.contains(e.target) && !e.target.closest('input, textarea')) { closeDetail(); e.stopPropagation(); return; }
      var segEl = e.target.closest('[data-seg]');
      if (!segEl || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End')) return;
      var all = Array.prototype.slice.call(segEl.parentNode.querySelectorAll('[data-seg]'));
      var i = all.indexOf(segEl);
      var n = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : i + (e.key === 'ArrowRight' ? 1 : -1);
      if (n < 0 || n >= all.length) return;
      e.preventDefault();
      all[n].focus();
    }

    el.addEventListener('click', onClick);
    el.addEventListener('mouseover', onOver);
    el.addEventListener('mouseout', onOut);
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    el.addEventListener('keydown', onKey);
    var offs = [
      D.on('summary', function (rg) { if (rg === range) render(); }),
      // another instance (Main / Claude Count) switched range
      D.on('costrange', function (rg) {
        if (rg === range || !CT.RANGES.some(function (x) { return x.id === rg; })) return;
        changeRange(rg);
      }),
      D.on('costsessions', function (k) { if (openProj && k === ckey(range, openProj)) render(); })
    ];
    D.want(range);
    setButtons();
    render();
    return {
      el: el, render: render,
      destroy: function () {
        offs.forEach(function (f) { f(); });
        closeDetail();
        setOpen(null);
        hidePop();
        if (pop.parentNode) pop.parentNode.removeChild(pop);
        el.removeEventListener('click', onClick);
        el.removeEventListener('mouseover', onOver);
        el.removeEventListener('mouseout', onOut);
        el.removeEventListener('focusin', onFocusIn);
        el.removeEventListener('focusout', onFocusOut);
        el.removeEventListener('keydown', onKey);
      }
    };
  }

  return { mount: mount, barList: barList, savedRange: savedRange, MODEL_COLORS: MODEL_COLORS };
})();
