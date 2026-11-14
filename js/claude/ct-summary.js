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

  function kpi(label, value, unit, sub, tone, extra) {
    return '<div class="ct-kpi"><span class="ct-kpi-label">' + esc(label) + '</span>' +
      '<div class="ct-kpi-value"><b class="ct-k-' + tone + '">' + esc(value) + '</b>' + (unit ? '<span>' + esc(unit) + '</span>' : '') + '</div>' +
      '<span class="ct-kpi-sub" title="' + esc(sub) + '">' + esc(sub) + '</span>' + (extra || '') + '</div>';
  }
  /* The Cost breakdown expander sits inside the Claude plan cell. */
  function toggleHtml(panelId) {
    var open = isOpen();
    return '<button type="button" class="ct-sum-toggle" data-toggle aria-expanded="' + open + '" aria-controls="' + panelId + '"' +
      ' aria-label="Cost by project" title="' + (open ? 'Hide' : 'Show') + ' cost by project">' +
      '<span class="ct-sum-chev" aria-hidden="true">' + L.icon('chevron', 14) + '</span></button>';
  }

  /* Cost by model, compact (two columns of name · bar · cost), for the range picked in the cost panel. */
  function curRange() { return CT.Costs ? CT.Costs.savedRange() : 'today'; }
  function modelsHtml() {
    var range = curRange();
    var s = D.state.summaries[range];
    var head = '<span class="ct-kpi-label">By model · ' + esc(CT.rangeLabel(range)) + '</span>';
    var body;
    if (!s) body = '<span class="ct-kpi-sub">Loading…</span>';
    else if (s === 'unavailable' || s === 'error') body = '<span class="ct-kpi-sub">' + (s === 'error' ? 'Could not load' : 'Not available yet') + '</span>';
    else {
      var mods = (s.byModel || []).slice().sort(function (a, b) { return (b.costUsd || 0) - (a.costUsd || 0); }).slice(0, 4);
      var max = mods.reduce(function (m, it) { return Math.max(m, it.costUsd || 0); }, 0) || 1;
      var colors = (CT.Costs && CT.Costs.MODEL_COLORS) || ['ct-c-purple'];
      body = mods.length ? '<div class="ct-mods">' + mods.map(function (m, i) {
        var name = CT.prettyModel(m.model), usd = L.fmt.usd(m.costUsd || 0);
        var w = Math.max(2, Math.round(((m.costUsd || 0) / max) * 100));
        return '<div class="ct-mod" title="' + esc(name + ' ' + usd) + '"><span class="ct-mod-name">' + esc(name) + '</span>' +
          '<span class="l-progress" aria-hidden="true"><span class="' + colors[i % colors.length] + '" style="width:' + w + '%"></span></span>' +
          '<b>' + esc(usd) + '</b></div>';
      }).join('') + '</div>' : '<span class="ct-kpi-sub">No usage recorded</span>';
    }
    return '<div class="ct-kpi ct-kpi-models" role="group" aria-label="Cost by model">' + head + body + '</div>';
  }

  function html(panelId) {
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
    else if (today) { costVal = L.fmt.usd(today.costUsd || 0); costSub = L.fmt.tokens(today.tokens || 0) + ' tokens · API-equiv.'; }

    var plan = st.plan;
    var planVal = '—', planUnit = '', planSub = 'Loading…';
    var fh = plan && plan !== 'unavailable' && plan.fiveHour;
    var wk = plan && plan !== 'unavailable' && plan.sevenDay;
    if (fh && fh.usedPct !== undefined && fh.usedPct !== null) {
      planVal = L.fmt.pct(fh.usedPct); planUnit = 'used 5h';
      planSub = (fh.resetsAt ? 'Resets ' + L.fmt.time(fh.resetsAt) : '5-hour window') +
        (wk && wk.usedPct != null ? ' · wk ' + L.fmt.pct(wk.usedPct) : '');
    } else if (plan) planSub = plan === 'unavailable' ? 'Plan usage not available yet' : 'Appears after a session replies';

    return kpi('Active', loading ? '—' : String(live.length), '', activeSub, 'claude') +
      kpi('Waiting', loading ? '—' : String(waiting.length), '', waitSub, 'orange') +
      kpi('Cost today', costVal, '', costSub, 'blue') +
      kpi('Claude plan', planVal, planUnit, planSub, 'green') +
      modelsHtml() + toggleHtml(panelId);
  }

  var OPEN_KEY = 'ct-cost-open';
  var seq = 0;
  function isOpen() { return CT.lsGet(OPEN_KEY) === '1'; }

  /* DOM per instance:
     .ct-summary
       .ct-sum-kpis.l-card        (4 compact cells, re-rendered on events;
                                   the Claude plan cell holds button.ct-sum-toggle)
       .ct-sum-panel#id (grid-rows animation) > .ct-sum-inner > .ct-sum-costs  (CT.Costs mounted lazily on first open) */
  function mount(el) {
    var id = 'ct-sum-panel-' + (++seq);
    el.classList.add('ct-summary');
    if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', 'Claude session summary');
    el.innerHTML =
      '<div class="ct-sum-kpis l-card" data-ref="kpis"></div>' +
      '<div class="ct-sum-panel" id="' + id + '" data-ref="panel" role="region" aria-label="Cost breakdown"><div class="ct-sum-inner"><div class="ct-sum-costs" data-ref="costs"></div></div></div>';
    var r = {};
    el.querySelectorAll('[data-ref]').forEach(function (n) { r[n.getAttribute('data-ref')] = n; });
    var costs = null;

    function render() { r.kpis.innerHTML = html(id); }
    function applyOpen(open) {
      el.classList.toggle('is-open', open);
      var t = r.kpis.querySelector('[data-toggle]');
      if (t) { t.setAttribute('aria-expanded', String(open)); t.title = (open ? 'Hide' : 'Show') + ' cost by project'; }
      r.panel.inert = !open;
      if (open && !costs && CT.Costs) costs = CT.Costs.mount(r.costs);
      else if (open && costs) costs.render();
    }
    function onClick(e) {
      if (!e.target.closest('[data-toggle]')) return;
      var open = !isOpen();
      CT.lsSet(OPEN_KEY, open ? '1' : '0');
      D.emit('costui', { open: open });
    }
    el.addEventListener('click', onClick);
    var offs = [
      D.on('agents', render),
      D.on('plan', render),
      D.on('summary', function (rg) { if (rg === 'today' || rg === curRange()) render(); }),
      D.on('costrange', function (rg) { D.want(rg); render(); }),
      D.on('costui', function () { applyOpen(isOpen()); })
    ];
    D.want(curRange());
    render();
    applyOpen(isOpen());
    return {
      el: el, render: render,
      destroy: function () { offs.forEach(function (o) { o(); }); el.removeEventListener('click', onClick); if (costs) costs.destroy(); }
    };
  }

  return { mount: mount };
})();
