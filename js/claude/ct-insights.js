/* ============================================================
   ct-insights.js — one session's Insights view (CT.Insights)

   CT.Insights.load(sid, window) -> Promise<insights>
   CT.Insights.render(el, insights)   draws into el, keeps open
                                      subagent rows + scroll position
   Data shape: server/lib/session-insights.js. The footer's
   Refresh button has data-act="ins-retry" (the host handles it).
   Styles: css/tabs/ct-shared.css.
   ============================================================ */
CT.Insights = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;
  var TIP_TONE = { warn: 'warn', info: 'info', ok: 'ok' };

  function load(sid, win) {
    return L.api('/api/usage/claude/insights?session=' + encodeURIComponent(sid) + '&window=' + (win || 200000), { silent: true });
  }

  function insStat(label, val, sub, tone) {
    return '<div class="ct-ins-stat' + (tone ? ' is-' + tone : '') + '"><span class="l-label">' + esc(label) + '</span><b>' + val + '</b>' + (sub ? '<span class="ct-ins-sub">' + sub + '</span>' : '') + '</div>';
  }

  function html(x, opts) {
    opts = opts || {};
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

    h += '<p class="ct-ins-sub ct-ins-foot">' + (opts.foot ? esc(opts.foot) :
      'Estimated from the session log at API prices (your plan may not bill this way). Updated ' + esc(L.fmt.time(new Date()))) +
      (opts.noRefresh ? '' : ' · <button type="button" class="ct-more" data-act="ins-retry">Refresh</button>') + '</p>';
    return h;
  }

  // opts: { foot: text instead of the default footer, noRefresh: hide the Refresh button }
  function render(el, x, opts) {
    if (!x) return;
    var open = {};
    el.querySelectorAll('details.ct-sub[open] .ct-sub-desc').forEach(function (n) { open[n.textContent] = 1; });
    var top = el.scrollTop;
    el.innerHTML = html(x, opts);
    el.querySelectorAll('details.ct-sub .ct-sub-desc').forEach(function (n) { if (open[n.textContent]) n.closest('details').open = true; });
    el.scrollTop = top;
  }

  return { load: load, render: render, html: html };
})();
