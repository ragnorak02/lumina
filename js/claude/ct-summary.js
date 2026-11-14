/* ============================================================
   ct-summary.js — Claude session summary row (CT.Summary)

   CT.Summary.mount(el) -> { destroy }
   Renders the KPI cards (Active sessions, Waiting on you, Cost
   today, Claude plan) plus an expandable Cost breakdown panel
   (CT.Costs, open state in localStorage 'ct-cost-open') from CT.data. Any number of instances —
   the Claude Count tab and the Main tab mount the same component,
   so they always match. Styles: css/tabs/ct-shared.css.
   The host tab must keep CT.data fresh: CT.data.start(tabId).
   ============================================================ */
CT.Summary = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;
  var D = CT.data;

  function kpi(label, value, unit, sub, tone) {
    return '<div class="l-card l-kpi"><span class="l-label">' + esc(label) + '</span>' +
      '<div class="l-kpi-value"><b class="ct-k-' + tone + '">' + esc(value) + '</b>' + (unit ? '<span>' + esc(unit) + '</span>' : '') + '</div>' +
      '<span class="l-kpi-sub">' + esc(sub) + '</span></div>';
  }

  function html() {
    var st = D.state;
    var live = st.agents.filter(function (a) { return !CT.isEnded(a); });
    var waiting = live.filter(CT.isWaiting);
    var idle = live.filter(function (a) { return a.attentionState === 'inactive' || a.attentionState === 'idle'; });
    var names = live.map(function (a) { return a.name; });
    var loading = st.knownPids === null;
    var activeSub = loading ? 'Looking for sessions…' :
      (names.length ? names.slice(0, 3).join(' · ') + (names.length > 3 ? ' +' + (names.length - 3) : '') : 'No Claude sessions running');
    var waitSub = waiting.length ? waiting[0].name + (waiting[0].attentionState === 'waiting_permission' ? ' needs approval' : ' asked a question') + (waiting.length > 1 ? ' +' + (waiting.length - 1) : '')
      : (idle.length ? idle.length + ' idle, your turn' : 'Nothing waiting');

    var today = st.summaries.today;
    var costVal = '—', costSub = 'Loading…';
    if (today === 'unavailable') costSub = 'Cost tracking not available yet';
    else if (today === 'error') costSub = 'Could not load cost';
    else if (today) { costVal = L.fmt.usd(today.costUsd || 0); costSub = 'API-equivalent · ' + L.fmt.tokens(today.tokens || 0) + ' tokens'; }

    var plan = st.plan;
    var planVal = '—', planUnit = '', planSub = 'Loading…';
    var fh = plan && plan !== 'unavailable' && plan.fiveHour;
    var wk = plan && plan !== 'unavailable' && plan.sevenDay;
    if (fh && fh.usedPct !== undefined && fh.usedPct !== null) {
      planVal = L.fmt.pct(fh.usedPct); planUnit = 'used (5h)';
      planSub = (fh.resetsAt ? 'Resets ' + L.fmt.time(fh.resetsAt) : '5-hour window') +
        (wk && wk.usedPct != null ? ' · week ' + L.fmt.pct(wk.usedPct) + ' used' : '');
    } else if (plan) planSub = plan === 'unavailable' ? 'Plan usage not available yet' : 'Appears after a session replies';

    return kpi('Active sessions', loading ? '—' : String(live.length), '', activeSub, 'claude') +
      kpi('Waiting on you', loading ? '—' : String(waiting.length), '', waitSub, 'orange') +
      kpi('Cost today', costVal, '', costSub, 'blue') +
      kpi('Claude plan', planVal, planUnit, planSub, 'green');
  }

  var OPEN_KEY = 'ct-cost-open';
  var seq = 0;
  function isOpen() { return CT.lsGet(OPEN_KEY) === '1'; }

  /* DOM per instance:
     .ct-summary
       .ct-sum-kpis.l-kpis        (cards, re-rendered on events)
       .ct-sum-bar > button.ct-sum-toggle[aria-expanded][aria-controls]
       .ct-sum-panel#id (grid-rows animation) > .ct-sum-inner > .ct-sum-costs  (CT.Costs mounted lazily on first open) */
  function mount(el) {
    var id = 'ct-sum-panel-' + (++seq);
    el.classList.add('ct-summary');
    if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', 'Claude session summary');
    el.innerHTML =
      '<div class="ct-sum-kpis l-kpis" data-ref="kpis"></div>' +
      '<div class="ct-sum-bar"><span class="ct-sum-hint" data-ref="hint"></span>' +
        '<button type="button" class="ct-sum-toggle" data-ref="toggle" aria-expanded="false" aria-controls="' + id + '">' +
          '<span>Cost breakdown</span><span class="ct-sum-chev" aria-hidden="true">' + L.icon('chevron', 14) + '</span></button></div>' +
      '<div class="ct-sum-panel" id="' + id + '" data-ref="panel" role="region" aria-label="Cost breakdown"><div class="ct-sum-inner"><div class="ct-sum-costs" data-ref="costs"></div></div></div>';
    var r = {};
    el.querySelectorAll('[data-ref]').forEach(function (n) { r[n.getAttribute('data-ref')] = n; });
    var costs = null;

    function render() { r.kpis.innerHTML = html(); }
    function applyOpen(open) {
      el.classList.toggle('is-open', open);
      r.toggle.setAttribute('aria-expanded', String(open));
      r.panel.inert = !open;
      if (open && !costs && CT.Costs) costs = CT.Costs.mount(r.costs);
      else if (open && costs) costs.render();
    }
    function onClick(e) {
      if (!e.target.closest('[data-ref="toggle"]')) return;
      var open = !isOpen();
      CT.lsSet(OPEN_KEY, open ? '1' : '0');
      D.emit('costui', { open: open });
    }
    el.addEventListener('click', onClick);
    var offs = [
      D.on('agents', render),
      D.on('plan', render),
      D.on('summary', function (rg) { if (rg === 'today') render(); }),
      D.on('costui', function () { applyOpen(isOpen()); })
    ];
    render();
    applyOpen(isOpen());
    return {
      el: el, render: render,
      destroy: function () { offs.forEach(function (o) { o(); }); el.removeEventListener('click', onClick); if (costs) costs.destroy(); }
    };
  }

  return { mount: mount };
})();
