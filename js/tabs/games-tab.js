/* ============================================================
   js/tabs/games-tab.js — Games tab (home).
   Renders into #mode-games:
     1. KPI row
     2. Workspace dock + Batocera card
     3. Games card (cards / table) + detail drawer
   Also exposes:
     window.GamesTab      { init, onShow, onHide }   (tab contract)
     window.WorkspaceDock { openPopover(anchorEl) }  (header ▦ button)
     window.luminaDockTab(mode)                      (dock a tab beside Games)
   Uses only js/core/lumina-core.js helpers and css/tabs/games.css.
   ============================================================ */
(function () {
  'use strict';
  var L = window.Lumina;
  var TAB = 'games';
  var esc = L.esc;

  var PALETTE = ['blue', 'green', 'purple', 'red', 'orange', 'teal', 'gold', 'slate'];
  var STALE_DAYS = 30;
  var DOCK_MODES = [
    { id: 'pipeline', label: 'Pipeline' }, { id: 'claude', label: 'Claude Count' },
    { id: 'hunyuan', label: 'Hunyuan' }, { id: 'audio', label: 'Audio' },
    { id: 'kanban', label: 'Kanban' }, { id: 'mobile', label: 'Mobile' }
  ];
  var MAX_SLOTS = 3;

  /* ---------- small helpers ---------- */
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function hash(s) { var h = 0; s = String(s || ''); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
  function colorKey(id, preferred) { return PALETTE.indexOf(preferred) >= 0 ? preferred : PALETTE[hash(id) % PALETTE.length]; }
  function initials(name) {
    var words = String(name || '?').replace(/[_-]+/g, ' ').trim().split(/\s+/);
    if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
    var w = words[0] || '?';
    return (w[0] + (w[1] || '')).toUpperCase();
  }
  function fileUrl(p) { return '/' + String(p).split('/').map(encodeURIComponent).join('/'); }
  function toTime(d) { if (!d) return 0; var t = new Date(d).getTime(); return isNaN(t) ? 0 : t; }
  function clampPct(n) { n = Number(n) || 0; return Math.max(0, Math.min(100, Math.round(n))); }
  function dash() { return '<span class="gm-faint">—</span>'; }
  function api(path, opts) { return L.api(path, opts); }
  function byId(list, id) { for (var i = 0; i < (list || []).length; i++) if (list[i].id === id) return list[i]; return null; }

  /* ---------- game derived values ---------- */
  function dates(g) { return (g.dashboard && g.dashboard.dates) || {}; }
  function compliance(g) { return (g.dashboard && g.dashboard.compliance) || {}; }
  function daysSince(g) {
    var d = dates(g);
    if (typeof d.daysSinceUpdate === 'number') return d.daysSinceUpdate;
    var t = toTime(d.lastCodeUpdate);
    return t ? Math.floor((Date.now() - t) / 86400000) : null;
  }
  function isStale(g) { var d = daysSince(g); return d === null || d >= STALE_DAYS; }
  function testsOf(g) { return (g.health && g.health.tests) || {}; }
  function testInfo(g) {
    var t = testsOf(g), s = String(t.status || (g.testingStatus && g.testingStatus.status) || '').toLowerCase();
    if (s === 'red' || s === 'fail' || s === 'failed' || s === 'error') return { st: 'bad', label: t.failed ? t.failed + ' failing' : 'Tests failing' };
    if (s === 'orange' || s === 'yellow' || s === 'warn' || s === 'warning') return { st: 'warn', label: 'Test warnings' };
    if (s === 'green' || s === 'pass' || s === 'passed') return { st: 'ok', label: t.total ? t.passed + '/' + t.total + ' tests' : 'Tests pass' };
    return { st: 'idle', label: g.hasTestRunner ? 'Not run' : 'No tests' };
  }
  function hasTests(g) { return !!(g.hasTestRunner || testsOf(g).total); }
  function hasGaps(g) { var c = compliance(g); return (c.complianceScore || 0) < (c.complianceTotal || 8); }
  function statusOk(g) { var c = compliance(g), v = g.dashboard && g.dashboard.validation; return !!c.hasProjectStatus && !(v && v.valid === false); }
  function needsAttention(g) { return testInfo(g).st === 'bad' || !compliance(g).hasClaudeMd || !statusOk(g); }
  function attentionReasons(g) {
    var r = [];
    if (testInfo(g).st === 'bad') r.push('failing tests');
    if (!compliance(g).hasClaudeMd) r.push('no CLAUDE.md');
    if (!compliance(g).hasProjectStatus) r.push('no project_status.json');
    else if (!statusOk(g)) r.push('invalid project_status.json');
    return r;
  }
  function gitOf(g) {
    var p = Dock.projectForGame(g.id);
    if (p && p.git) return { branch: p.git.branch, at: p.git.lastCommitAt, msg: p.git.lastCommitMsg };
    var d = dates(g);
    if ((d.recentCommits || []).length || d.lastCommitMsg) return { branch: null, at: lastCommit(g), msg: d.lastCommitMsg };
    return null;
  }
  /* Generic criteria — apply to any project, shown as a ✓ / ✗ / – matrix */
  var CRITERIA = [
    { id: 'c-docs', label: 'Docs', title: 'CLAUDE.md present', eval: function (g) { return compliance(g).hasClaudeMd ? ['ok', 'CLAUDE.md present'] : ['bad', 'No CLAUDE.md']; } },
    { id: 'c-status', label: 'Status', title: 'project_status.json present and valid', eval: function (g) {
      var v = g.dashboard && g.dashboard.validation;
      if (!compliance(g).hasProjectStatus) return ['bad', 'No project_status.json'];
      if (v && v.valid === false) return ['bad', 'project_status.json has problems: ' + (v.errors || []).slice(0, 4).join('; ') + ((v.errors || []).length > 4 ? '…' : '')];
      return ['ok', 'project_status.json present and valid'];
    } },
    { id: 'c-tests', label: 'Tests', title: 'Test results', eval: function (g) {
      var t = testInfo(g);
      if (t.st === 'ok') return ['ok', 'Tests pass · ' + t.label];
      if (t.st === 'bad') return ['bad', t.label];
      if (t.st === 'warn') return ['warn', t.label];
      return ['none', g.hasTestRunner ? 'Tests not run yet' : 'No test runner'];
    } },
    { id: 'c-git', label: 'Git', title: 'Git repository', eval: function (g) { var x = gitOf(g); return x ? ['ok', 'Git repo' + (x.branch ? ' · ' + x.branch : '') + (x.at ? ' · last commit ' + L.fmt.relTime(x.at) : '')] : ['bad', 'No git repository found']; } },
    { id: 'c-active', label: 'Active', title: 'Code updated in the last ' + STALE_DAYS + ' days', eval: function (g) { var d = daysSince(g); return d !== null && d < STALE_DAYS ? ['ok', 'Code updated ' + L.fmt.relTime(dates(g).lastCodeUpdate)] : ['none', d === null ? 'No code updates recorded' : 'No code update in ' + d + ' days']; } },
    { id: 'c-art', label: 'Art', title: 'Thumbnail / preview art', eval: function (g) { var a = g.art || {}; return a.thumbnail ? ['ok', 'Thumbnail' + ((a.gallery || []).length ? ' + ' + a.gallery.length + ' gallery images' : '')] : ['none', 'No thumbnail art']; } }
  ];
    function critBadge(state, title) {
    var ico = state === 'ok' ? L.icon('check', 14, { stroke: 2.6 }) : state === 'bad' ? L.icon('close', 14, { stroke: 2.6 }) : state === 'warn' ? '<b aria-hidden="true">!</b>' : '<b aria-hidden="true">–</b>';
    return '<span class="gm-crit is-' + state + '" title="' + esc(title) + '" role="img" aria-label="' + esc(title) + '">' + ico + '</span>';
  }
  function critRank(state) { return { ok: 0, warn: 1, none: 2, bad: 3 }[state]; }
  function healthOf(g) {
    var t = testInfo(g);
    if (t.st === 'bad' || t.st === 'ok' || t.st === 'warn') return t;
    var d = daysSince(g);
    if (isStale(g)) return { st: 'warn', label: d === null ? 'No updates' : 'Stale ' + d + 'd' };
    return t;
  }
  function phaseLine(g) {
    var p = g.phase || 'No phase';
    if (g.subphase !== null && g.subphase !== undefined && String(p).indexOf(String(g.subphase)) < 0) p += ' · ' + g.subphase;
    if (g.currentGoal) p += ' · ' + g.currentGoal;
    return p;
  }
  function phaseRank(g) {
    var p = String(g.phase || '').toLowerCase();
    if (p.indexOf('concept') >= 0) return 0;
    if (p.indexOf('prototype') >= 0) return 1;
    if (p.indexOf('production') >= 0 || p.indexOf('release') >= 0) return 3;
    return 2;
  }
  function lastTestRun(g) { return testsOf(g).lastRun || (g.testingStatus && (g.testingStatus.lastRunAt || g.testingStatus.lastRun)) || null; }
  function lastCommit(g) { var d = dates(g); return (d.recentCommits && d.recentCommits[0] && d.recentCommits[0].date) || (g.health && g.health.lastCommit) || null; }
  function gameColor(g) { return colorKey(g.id); }

  /* ============================================================
     STATE
     ============================================================ */
  var root = null;            // #mode-games
  var els = {};
  var S = {
    games: null, gamesError: null, packages: [],
    filter: lsGet('lumina-games-filter', 'all'),
    q: '',
    sort: lsGet('lumina-games-sort', { key: 'updated', dir: 'desc' }),
    view: lsGet('lumina-games-view2', 'list') === 'cards' ? 'cards' : 'list',
    groups: lsGet('lumina-games-groups2', { core: true, crit: true, prog: false, track: true, more: false }),
    hiddenCols: lsGet('lumina-games-hidden-cols', []),
    pinned: lsGet('lumina-pinned-games', []),
    focus: -1,
    drawerId: null, drawerImg: 0,
    pendingDeepLink: null,
    visible: []
  };
  var stops = [];
  var ctStop = null;   // CT.data.start('games') release

  /* ============================================================
     TABLE COLUMNS — single source of truth for the table view
     group: 'base' (always) | core | feat | prog | comp | track
     ============================================================ */
  var GROUPS = [
    { id: 'core', label: 'Core' }, { id: 'crit', label: 'Criteria' }, { id: 'prog', label: 'Progress' },
    { id: 'track', label: 'Tracking' }, { id: 'more', label: 'More' }
  ];
  function tri(v) {
    if (v === 'complete') return '<span class="gm-tri ok" title="Complete">' + L.icon('check', 14) + '</span>';
    if (v === 'partial') return '<span class="gm-tri warn" title="Partial"><span class="l-dot warn"></span></span>';
    if (v === 'missing') return '<span class="gm-tri bad" title="Missing">' + L.icon('close', 14) + '</span>';
    return dash();
  }
  function bool(v) { return v ? '<span class="gm-tri ok" title="Present">' + L.icon('check', 14) + '</span>' : '<span class="gm-tri bad" title="Missing">' + L.icon('close', 14) + '</span>'; }
  function relCell(d) { return d ? '<span title="' + esc(L.fmt.dateTime(d)) + '">' + esc(L.fmt.relTime(d)) + '</span>' : dash(); }
  function textCell(v, max) { return v ? '<span class="gm-clip" style="max-width:' + (max || 180) + 'px" title="' + esc(v) + '">' + esc(v) + '</span>' : dash(); }
  function ff(g, k) { return ((g.dashboard && g.dashboard.featureFlags) || {})[k]; }
  function triRank(v) { return v === 'complete' ? 0 : v === 'partial' ? 1 : v === 'missing' ? 2 : 3; }

  var COLS = [
    { id: 'name', label: 'Game', group: 'base', sort: function (g) { return String(g.name || '').toLowerCase(); },
      cell: function (g) {
        var attn = attentionReasons(g);
        return '<div class="gm-lname"><div class="gm-lname-top"><h3>' + esc(g.name) + '</h3>' +
          (isPinned(g.id) ? '<span class="gm-pin-mark" title="Pinned">' + L.icon('pin', 14) + '</span>' : '') +
          (attn.length ? '<span class="gm-attn" title="Needs attention: ' + esc(attn.join(', ')) + '"><span class="l-dot bad"></span></span>' : '') +
          '</div><span class="gm-lsub" title="' + esc(phaseLine(g)) + '">' + esc(phaseLine(g)) + '</span></div>';
      } },
    { id: 'engine', label: 'Engine', group: 'core', hideBelow: 1400, sort: function (g) { return String(g.engine || '').toLowerCase(); }, cell: function (g) { return esc(g.engine || '—'); } },
    { id: 'phase', label: 'Macro phase', group: 'core', sort: function (g) { return phaseRank(g) * 1000 + (g.completion || 0); }, cell: function (g) { return textCell(g.phase, 160); } },
    { id: 'subphase', label: 'Subphase', group: 'core', hideBelow: 1700, center: true, sort: function (g) { return g.subphase === null || g.subphase === undefined ? -1 : Number(g.subphase) || 0; },
      cell: function (g) { return g.subphase === null || g.subphase === undefined ? dash() : esc(g.subphase); } },
    { id: 'completion', label: 'Completion', group: 'core', dir: 'desc', sort: function (g) { return g.completion || 0; },
      cell: function (g) { var p = clampPct(g.completion); return '<span class="gm-pctcell gm-c-' + gameColor(g) + '"><span class="l-progress gm-tile-bar"><span style="width:' + p + '%"></span></span><b class="l-num">' + p + '%</b></span>'; } },
    { id: 'tests', label: 'Test status', group: 'core', sort: function (g) { return ['bad', 'warn', 'idle', 'ok'].indexOf(testInfo(g).st); },
      cell: function (g) { var t = testInfo(g); return '<span class="gm-health"><span class="l-dot ' + t.st + '"></span>' + esc(t.label) + '</span>'; } },
    { CRIT: true },
    { id: 'ctrl', label: 'Controller', group: 'more', sort: function (g) { return triRank(ff(g, 'controllerSupport')); }, cell: function (g) { return tri(ff(g, 'controllerSupport')); }, center: true },
    { id: 'visual', label: 'Visual pass', group: 'more', sort: function (g) { return triRank(ff(g, 'firstVisualUpgrade')); }, cell: function (g) { return tri(ff(g, 'firstVisualUpgrade')); }, center: true },
    { id: 'achv', label: 'Achievements', group: 'more', sort: function (g) { return triRank(ff(g, 'achievements')); }, cell: function (g) { return tri(ff(g, 'achievements')); }, center: true },
    { id: 'testscripts', label: 'Test scripts', group: 'more', sort: function (g) { return triRank(ff(g, 'testingScripts')); }, cell: function (g) { return tri(ff(g, 'testingScripts')); }, center: true },
    { id: 'docs', label: 'Docs flag', group: 'more', sort: function (g) { return triRank(ff(g, 'documentationComplete')); }, cell: function (g) { return tri(ff(g, 'documentationComplete')); }, center: true },
    { id: 'assets', label: 'Assets', group: 'more', sort: function (g) { return (g.sharedAssetPackages || []).length; },
      cell: function (g) { var n = (g.sharedAssetPackages || []).length; return n ? '<span class="l-pill accent">' + n + ' pkg</span>' : dash(); }, center: true },
    { id: 'goal', label: 'Current goal', group: 'prog', sort: function (g) { return String(g.currentGoal || '~').toLowerCase(); }, cell: function (g) { return textCell(g.currentGoal, 220); } },
    { id: 'task', label: 'Current task', group: 'prog', sort: function (g) { return String(g.currentTask || '~').toLowerCase(); }, cell: function (g) { return textCell(g.currentTask, 220); } },
    { id: 'mode', label: 'Work mode', group: 'prog', sort: function (g) { return String(g.workMode || '~').toLowerCase(); }, cell: function (g) { return g.workMode ? '<span class="l-pill">' + esc(g.workMode) + '</span>' : dash(); } },
    { id: 'score', label: 'Compliance', group: 'more', dir: 'desc', sort: function (g) { return compliance(g).complianceScore || 0; },
      cell: function (g) { var c = compliance(g), s = c.complianceScore || 0, t = c.complianceTotal || 8; return '<span class="l-pill ' + (s >= t ? 'ok' : s >= 5 ? 'warn' : 'bad') + '">' + s + '/' + t + '</span>'; }, center: true },
    { id: 'claudemd', label: 'CLAUDE.md', group: 'more', sort: function (g) { return compliance(g).hasClaudeMd ? 0 : 1; }, cell: function (g) { return bool(compliance(g).hasClaudeMd); }, center: true },
    { id: 'direction', label: 'Direction', group: 'more', sort: function (g) { return compliance(g).hasGameDirection ? 0 : 1; }, cell: function (g) { return bool(compliance(g).hasGameDirection); }, center: true },
    { id: 'testplan', label: 'Test plan', group: 'more', sort: function (g) { return compliance(g).hasTestPlan ? 0 : 1; }, cell: function (g) { return bool(compliance(g).hasTestPlan); }, center: true },
    { id: 'statusjson', label: 'Status JSON', group: 'more', sort: function (g) { return compliance(g).hasProjectStatus ? 0 : 1; }, cell: function (g) { return bool(compliance(g).hasProjectStatus); }, center: true },
    { id: 'editfile', label: 'Last edit', group: 'track', hideBelow: 1500, sort: function (g) { return String(dates(g).lastCodeFile || '~').toLowerCase(); },
      cell: function (g) { var f = dates(g).lastCodeFile; return f ? '<span class="gm-clip gm-mono" style="max-width:160px" title="' + esc(f) + '">' + esc(f.split('/').pop()) + '</span>' : dash(); } },
    { id: 'commit', label: 'Last git commit', group: 'track', dir: 'desc', sort: function (g) { return toTime(lastCommit(g)); },
      cell: function (g) { var m = dates(g).lastCommitMsg, d = lastCommit(g); return d || m ? '<span class="gm-stack">' + relCell(d) + (m ? '<span class="gm-commitmsg gm-faint" title="' + esc(m) + '">' + esc(m) + '</span>' : '') + '</span>' : dash(); } },
    { id: 'gameplay', label: 'Last gameplay', group: 'track', hideBelow: 2200, dir: 'desc', sort: function (g) { return toTime(dates(g).lastGameplayUpdate); }, cell: function (g) { return relCell(dates(g).lastGameplayUpdate); } },
    { id: 'art', label: 'Last art', group: 'track', hideBelow: 2200, dir: 'desc', sort: function (g) { return toTime(dates(g).lastArtUpdate); }, cell: function (g) { return relCell(dates(g).lastArtUpdate); } },
    { id: 'testrun', label: 'Last test run', group: 'track', hideBelow: 2200, dir: 'desc', sort: function (g) { return toTime(lastTestRun(g)); }, cell: function (g) { return relCell(lastTestRun(g)); } },
    { id: 'updated', label: 'Last code update', group: 'base', dir: 'desc', sort: function (g) { return toTime(dates(g).lastCodeUpdate); },
      cell: function (g) { var u = dates(g).lastCodeUpdate; return u ? '<span class="gm-updated' + (isStale(g) ? ' is-stale' : '') + '" title="' + esc(L.fmt.dateTime(u)) + '">' + esc(L.fmt.relTime(u)) + '</span>' : dash(); } },
    { id: 'actions', label: '', group: 'base', actions: true,
      cell: function (g) {
        return '<span class="gm-rowact">' +
          '<button type="button" class="l-btn sm primary" data-act="play" data-id="' + esc(g.id) + '" aria-label="Play ' + esc(g.name) + '">' + L.icon('play', 13) + 'Play</button>' +
          '<button type="button" class="l-icon-btn sm claude" data-act="claude" data-id="' + esc(g.id) + '" aria-label="Launch Claude in ' + esc(g.name) + '" title="Claude">' + L.icon('claude', 18) + '</button>' +
          '<button type="button" class="l-icon-btn sm" data-act="more" data-id="' + esc(g.id) + '" aria-label="More actions for ' + esc(g.name) + '" title="More">' + L.icon('more', 16) + '</button></span>';
      } },
    { id: 'preview', label: 'Preview', group: 'base', hideBelow: 1280, preview: true, center: true,
      cell: function (g) { return thumbHtml(g, 'list'); } }
  ];
  // Expand the criteria placeholder into one column per criterion
  COLS = COLS.reduce(function (out, c) {
    if (!c.CRIT) { out.push(c); return out; }
    CRITERIA.forEach(function (cr) {
      out.push({ id: cr.id, label: cr.label, group: 'crit', center: true, title: cr.title,
        sort: function (g) { return critRank(cr.eval(g)[0]); },
        cell: function (g) { var r = cr.eval(g); return critBadge(r[0], r[1]); } });
    });
    return out;
  }, []);
  var SORT_OPTIONS = [
    { key: 'updated', label: 'Last update' }, { key: 'completion', label: 'Completion' },
    { key: 'phase', label: 'Phase' }, { key: 'name', label: 'Name' }
  ];
  function colById(id) { return byId(COLS, id); }
  // Less important columns drop out on narrower screens (measured on the tab's own width)
  function listWidth() { return els.main ? els.main.clientWidth + 40 : window.innerWidth; }
  function visibleCols() {
    var w = listWidth();
    return COLS.filter(function (c) {
      if (S.hiddenCols.indexOf(c.id) >= 0) return false;
      if (c.hideBelow && w < c.hideBelow) return false;
      return c.group === 'base' || S.groups[c.group];
    });
  }

  /* ============================================================
     LAYOUT
     ============================================================ */
  function init(container) {
    root = container;
    root.classList.add('gm-host');
    root.innerHTML =
      '<div class="gm-layout">' +
        '<div class="gm-main" id="gm-main">' +
          '<div class="gm-toprow">' +
            '<section class="gm-ctsum" id="gm-ctsum" aria-label="Claude session summary"></section>' +
            '<section class="l-card gm-kpibox" id="gm-kpis" aria-label="Portfolio summary"></section>' +
          '</div>' +
          '<div class="gm-strip">' +
            '<section class="l-card gm-dock" id="gm-dock" aria-labelledby="gm-ws-title"></section>' +
            '<section class="l-card gm-bat" id="gm-bat" aria-labelledby="gm-bat-title"></section>' +
          '</div>' +
          '<section class="l-card gm-games" aria-labelledby="gm-games-title">' +
            '<div class="l-card-head">' +
              '<h2 class="l-card-title" id="gm-games-title">Games</h2>' +
              '<div class="gm-chips" id="gm-chips" role="group" aria-label="Filter games"></div>' +
              '<span class="shell-spacer"></span>' +
              '<label class="l-search">' + L.icon('search', 16) + '<span class="l-sr">Search games</span><input type="search" id="gm-search" placeholder="Search games" autocomplete="off"></label>' +
              '<label class="gm-sortlbl"><span class="l-sr">Sort games</span><select class="l-select" id="gm-sort"></select></label>' +
              '<div class="l-seg" id="gm-view" role="group" aria-label="Games view">' +
                '<button type="button" data-view="list">List</button><button type="button" data-view="cards">Cards</button>' +
              '</div>' +
              '<button type="button" class="l-icon-btn" id="gm-refresh" aria-label="Refresh games" title="Refresh">' + L.icon('refresh', 16) + '</button>' +
              '<button type="button" class="l-icon-btn" id="gm-more" aria-label="More game actions" title="More">' + L.icon('more', 16) + '</button>' +
            '</div>' +
            '<div class="gm-colbar" id="gm-colbar" hidden></div>' +
            '<div class="gm-gbody" id="gm-gbody"></div>' +
          '</section>' +
        '</div>' +
        '<aside class="gm-side" id="gm-side" hidden aria-label="Docked tabs"></aside>' +
      '</div>' +
      '<div class="gm-scrim" id="gm-scrim" hidden></div>' +
      '<aside class="gm-drawer" id="gm-drawer" role="dialog" aria-modal="false" aria-labelledby="gm-dr-title" hidden></aside>';

    ['gm-main', 'gm-kpis', 'gm-dock', 'gm-bat', 'gm-chips', 'gm-search', 'gm-sort', 'gm-view', 'gm-refresh', 'gm-more', 'gm-colbar', 'gm-gbody', 'gm-side', 'gm-scrim', 'gm-drawer']
      .forEach(function (id) { els[id.replace('gm-', '')] = document.getElementById(id); });

    els.sort.innerHTML = SORT_OPTIONS.map(function (o) { return '<option value="' + o.key + '">' + esc(o.label) + '</option>'; }).join('') +
      '<option value="" hidden>Custom (column)</option>';

    if (window.CT && CT.Summary) CT.Summary.mount(document.getElementById('gm-ctsum'));
    wireGames();
    wireDrawer();
    Dock.mount(els.dock);
    Bat.mount(els.bat);
    Side.restore();
    Sections.mount();

    var m = (location.hash || '').match(/^#games\/(.+)$/);
    if (m) S.pendingDeepLink = decodeURIComponent(m[1]);

    window.addEventListener('hashchange', onHash);
    var rz = null;
    window.addEventListener('resize', function () {
      clearTimeout(rz);
      rz = setTimeout(function () {
        if (S.view === 'list' && S.games && root.classList.contains('active') && visibleCols().map(function (c) { return c.id; }).join(',') !== S.colKey) renderGames();
      }, 150);
    });
    document.addEventListener('lumina:pad', onPad);
    L.hotkeys.bind(TAB, onKey);
    renderKpis();
    renderGames();
  }

  function onShow() {
    if (window.CT && CT.data) { if (ctStop) ctStop(); ctStop = CT.data.start('games'); }
    loadGames(false);
    Sections.show(true);
    if (Sections.shown('dock')) Dock.load(false);
    if (Sections.shown('bat')) Bat.refresh();
    // hidden sections are not polled; showing one refreshes it (Sections.toggle)
    stops.push(L.poll(TAB, function () { if (Sections.shown('bat')) Bat.refresh(); }, 30000, { immediate: false }));
    stops.push(L.poll(TAB, function () { if (Sections.shown('dock')) Dock.refreshRunning(); }, 30000, { immediate: false }));
    if (S.drawerId) setTimeout(function () { setHash(S.drawerId); }, 0);
  }

  /* ============================================================
     SECTIONS — header buttons that show/hide Workspace and Batocera
     (state in localStorage 'gm-hide-<id>'; buttons live in #shell-view while Main is open)
     ============================================================ */
  var Sections = (function () {
    var LIST = [{ id: 'dock', label: 'Workspace', icon: 'grid' }, { id: 'bat', label: 'Batocera', icon: 'terminal' }];
    var slot = null;
    function shown(id) { try { return localStorage.getItem('gm-hide-' + id) !== '1'; } catch (e) { return true; } }
    function apply() {
      var vis = LIST.filter(function (x) { return shown(x.id); });
      LIST.forEach(function (x) { if (els[x.id]) els[x.id].hidden = !shown(x.id); });
      var strip = els.dock && els.dock.parentNode;
      if (strip) { strip.hidden = !vis.length; strip.classList.toggle('is-single', vis.length === 1); }
      if (slot) slot.querySelectorAll('[data-sec]').forEach(function (b) {
        var on = shown(b.getAttribute('data-sec'));
        b.setAttribute('aria-pressed', String(on));
        b.title = (on ? 'Hide ' : 'Show ') + b.getAttribute('data-label');
      });
    }
    function toggle(id) {
      var on = !shown(id);
      try { localStorage.setItem('gm-hide-' + id, on ? '0' : '1'); } catch (e) {}
      apply();
      if (on && id === 'dock') Dock.load(false);
      if (on && id === 'bat') Bat.refresh();
    }
    function mount() {
      slot = document.getElementById('shell-view');
      if (slot) {
        slot.innerHTML = LIST.map(function (x) {
          return '<button type="button" class="shell-view-btn" data-sec="' + x.id + '" data-label="' + esc(x.label) + '" aria-pressed="true">' +
            L.icon(x.icon, 16) + '<span>' + esc(x.label) + '</span></button>';
        }).join('');
        slot.addEventListener('click', function (e) {
          var b = e.target.closest('[data-sec]');
          if (b) toggle(b.getAttribute('data-sec'));
        });
      }
      apply();
    }
    function show(on) { if (slot) slot.hidden = !on; }
    return { mount: mount, shown: shown, show: show, toggle: toggle };
  })();

  function onHide() {
    Sections.show(false);
    if (ctStop) { ctStop(); ctStop = null; }
    stops.forEach(function (s) { s(); });
    stops = [];
    setPadFocus(-1);
  }

  /* ============================================================
     DATA
     ============================================================ */
  function loadGames(force) {
    var p = L.store.games(force);
    return Promise.all([p, S.packages.length && !force ? Promise.resolve(null) : loadPackages()]).then(function (r) {
      var list = Array.isArray(r[0]) ? r[0] : (r[0] && r[0].games) || [];
      var changed = list !== S._raw;
      S._raw = r[0];
      S.games = list;
      S.gamesError = null;
      if (changed || force) { renderKpis(); renderGames(); }
      if (S.pendingDeepLink) { var id = S.pendingDeepLink; S.pendingDeepLink = null; if (byId(S.games, id)) openDrawer(id); }
      else if (S.drawerId) renderDrawer();
    }).catch(function (err) {
      S.gamesError = err;
      if (!S.games) { renderKpis(); renderGames(); }
      else L.toast('Could not refresh games: ' + err.message, 'bad');
    });
  }
  function loadPackages() {
    return api('/api/assets/packages', { silent: true })
      .then(function (d) { S.packages = (d && d.packages) || []; })
      .catch(function () { S.packages = []; });
  }

  /* ============================================================
     KPIs
     ============================================================ */
  // Compact KPI cell (all five KPIs share one card in the top strip)
  function kpi(label, value, unit, sub, cls, bar, filter) {
    var tag = filter ? 'button type="button" data-kpi-filter="' + filter + '" title="Show these games"' : 'div';
    return '<' + tag + ' class="gm-kpi' + (filter ? ' is-link' : '') + '">' +
      '<span class="gm-kpi-label">' + esc(label) + '</span>' +
      '<span class="gm-kpi-value"><b class="' + (cls || '') + '">' + value + '</b>' + (unit ? '<span>' + esc(unit) + '</span>' : '') + '</span>' +
      (bar ? '<span class="l-progress ' + bar.cls + '"><span style="width:' + clampPct(bar.pct) + '%"></span></span>' : '') +
      '<span class="gm-kpi-sub" title="' + esc(sub) + '">' + esc(sub) + '</span></' + (filter ? 'button' : 'div') + '>';
  }
  function renderKpis() {
    if (!els.kpis) return;
    var g = S.games;
    if (!g) {
      var sk = '';
      for (var i = 0; i < 4; i++) sk += '<div class="gm-kpi"><span class="l-skeleton gm-sk-label"></span><span class="l-skeleton gm-sk-kpi"></span><span class="l-skeleton gm-sk-sub"></span></div>';
      els.kpis.innerHTML = '<div class="gm-kpigrid">' + (S.gamesError ? kpi('Games', '—', '', 'Could not load games', '') : sk) + '</div>';
      return;
    }
    var godot = 0, html = 0, sum = 0, tTotal = 0, tPass = 0, tFail = 0, tWarn = 0, stale = 0;
    g.forEach(function (x) {
      if (x.engineType === 'godot') godot++;
      else if (x.engineType === 'html') html++;
      sum += x.completion || 0;
      if (hasTests(x)) {
        tTotal++;
        var st = testInfo(x).st;
        if (st === 'ok') tPass++; else if (st === 'bad') tFail++; else if (st === 'warn') tWarn++;
      }
      if (isStale(x)) stale++;
    });
    var other = g.length - godot - html;
    var avg = g.length ? Math.round(sum / g.length) : 0;
    els.kpis.innerHTML = '<div class="gm-kpigrid">' +
      kpi('Games', String(g.length), '', godot + ' Godot · ' + html + ' HTML5' + (other ? ' · ' + other + ' other' : ''), '') +
      kpi('Avg done', String(avg), '%', 'across ' + g.length + ' games', 'gm-v-blue', { cls: 'brand', pct: avg }) +
      kpi('Tests', String(tPass), '/ ' + tTotal, tFail + ' failing · ' + (tTotal - tPass - tFail - tWarn) + ' not run' + (tWarn ? ' · ' + tWarn + ' warning' : ''), 'gm-v-green', { cls: 'ok', pct: tTotal ? 100 * tPass / tTotal : 0 }) +
      kpi('Stale', String(stale), '', 'no code update in ' + STALE_DAYS + '+ days', stale ? 'gm-v-orange' : '', null, stale ? 'stale' : null) + '</div>';
  }

  /* ============================================================
     GAMES CARD
     ============================================================ */
  function isPinned(id) { return S.pinned.indexOf(id) >= 0; }
  function togglePin(id) {
    var i = S.pinned.indexOf(id);
    if (i >= 0) S.pinned.splice(i, 1); else S.pinned.push(id);
    lsSet('lumina-pinned-games', S.pinned);
    var g = byId(S.games, id);
    L.toast((i >= 0 ? 'Unpinned ' : 'Pinned ') + (g ? g.name : id), 'ok');
    renderGames();
    if (S.drawerId === id) renderDrawer();
  }

  function filtered() {
    var q = S.q.toLowerCase().trim();
    var list = (S.games || []).filter(function (g) {
      if (S.filter === 'godot' && g.engineType !== 'godot') return false;
      if (S.filter === 'html' && g.engineType !== 'html') return false;
      if (S.filter === 'attention' && !needsAttention(g)) return false;
      if (S.filter === 'stale' && !isStale(g)) return false;
      if (q) {
        var hay = [g.name, g.folder, g.engine, g.genre, g.phase, g.currentGoal, (g.tags || []).join(' ')].join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    var col = colById(S.sort.key) || colById('updated');
    var dir = S.sort.dir === 'asc' ? 1 : -1;
    return list.sort(function (a, b) {
      var pa = isPinned(a.id), pb = isPinned(b.id);
      if (pa !== pb) return pa ? -1 : 1;
      var va = col.sort(a), vb = col.sort(b);
      var r = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      if (r === 0) r = String(a.name).localeCompare(String(b.name)) * (dir === 1 ? 1 : -1);
      return r * dir;
    });
  }

  function renderChips() {
    var g = S.games || [];
    var counts = {
      all: g.length,
      godot: g.filter(function (x) { return x.engineType === 'godot'; }).length,
      html: g.filter(function (x) { return x.engineType === 'html'; }).length,
      attention: g.filter(needsAttention).length,
      stale: g.filter(isStale).length
    };
    var tips = {
      attention: 'Failing tests, no CLAUDE.md, or a missing / invalid project_status.json',
      stale: 'No code update in ' + STALE_DAYS + '+ days'
    };
    els.chips.innerHTML = [['all', 'All'], ['godot', 'Godot'], ['html', 'HTML5'], ['attention', 'Needs attention'], ['stale', 'Stale']].map(function (c) {
      return '<button type="button" class="l-chip" data-filter="' + c[0] + '" aria-pressed="' + (S.filter === c[0]) + '"' +
        (tips[c[0]] ? ' title="' + esc(tips[c[0]]) + '"' : '') + '>' +
        esc(c[1]) + ' <span class="l-num">' + (S.games ? counts[c[0]] : '') + '</span></button>';
    }).join('');
  }

  function renderGames() {
    if (!els.gbody) return;
    renderChips();
    els.view.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.view === S.view)); });
    var isOpt = SORT_OPTIONS.some(function (o) { return o.key === S.sort.key; });
    els.sort.value = isOpt ? S.sort.key : '';
    els.colbar.hidden = S.view !== 'list';
    if (S.view === 'list') renderColbar();

    if (!S.games) {
      if (S.gamesError) {
        els.gbody.innerHTML = '<div class="l-empty"><h3>Couldn\'t load games</h3><p>' + esc(S.gamesError.message) + '</p>' +
          '<button type="button" class="l-btn" data-act="retry">' + L.icon('refresh', 16) + 'Try again</button></div>';
      } else {
        var sk = '<div class="gm-grid">';
        for (var i = 0; i < 8; i++) sk += '<div class="gm-gcard is-skeleton"><div class="l-skeleton gm-sk-thumb"></div><div class="gm-gcard-body"><span class="l-skeleton gm-sk-label"></span><span class="l-skeleton gm-sk-sub"></span><span class="l-skeleton gm-sk-sub"></span></div></div>';
        els.gbody.innerHTML = sk + '</div>';
      }
      return;
    }
    var list = filtered();
    S.visible = list;
    if (!list.length) {
      els.gbody.innerHTML = '<div class="l-empty"><h3>' + (S.games.length ? 'No games match' : 'No games found') + '</h3><p>' +
        (S.games.length ? 'Try a different filter or search.' : 'Add a game folder with game.config.json to the games directory.') + '</p>' +
        (S.games.length ? '<button type="button" class="l-btn" data-act="clear-filters">Clear filters</button>' : '') + '</div>';
      return;
    }
    S.colKey = visibleCols().map(function (c) { return c.id; }).join(',');
    els.gbody.innerHTML = S.view === 'cards' ? cardsHtml(list) : listHtml(list);
    if (S.focus >= list.length) S.focus = list.length - 1;
    if (S.focus >= 0) setPadFocus(S.focus, true);
  }

  function thumbHtml(g, big) {
    var art = g.art || {};
    var ini = '<span class="gm-thumb-ini" aria-hidden="true">' + esc(initials(g.name)) + '</span>';
    return '<div class="gm-thumb gm-c-' + gameColor(g) + (art.thumbnail ? ' has-img' : '') + (big === 'list' ? ' list' : big ? ' big' : '') + '">' +
      (art.thumbnail ? '<img class="gm-thumb-img" src="' + esc(fileUrl(art.thumbnail)) + '" alt="" loading="lazy">' : '') + ini + '</div>';
  }

  function cardsHtml(list) {
    return '<div class="gm-grid" id="gm-grid">' + list.map(function (g, i) {
      var h = healthOf(g), p = clampPct(g.completion);
      var upd = dates(g).lastCodeUpdate;
      return '<article class="gm-gcard" data-id="' + esc(g.id) + '" data-idx="' + i + '" tabindex="0" aria-label="' + esc(g.name) + ', ' + p + '% complete">' +
        '<div class="gm-gcard-top">' + thumbHtml(g) +
          '<span class="gm-ovl gm-ovl-l">' + esc(g.engine || g.engineType || '—') + '</span>' +
          '<span class="gm-ovl gm-ovl-r"><span class="l-dot ' + h.st + '"></span>' + esc(h.label) + '</span>' +
        '</div>' +
        '<div class="gm-gcard-body">' +
          '<div class="gm-gcard-name"><h3>' + esc(g.name) + '</h3>' + (isPinned(g.id) ? '<span class="gm-pin-mark" title="Pinned">' + L.icon('pin', 14) + '</span>' : '') + '</div>' +
          '<span class="gm-gcard-phase" title="' + esc(phaseLine(g)) + '">' + esc(phaseLine(g)) + '</span>' +
          '<div class="gm-pctcell gm-c-' + gameColor(g) + '"><span class="l-progress gm-tile-bar"><span style="width:' + p + '%"></span></span><b class="l-num">' + p + '%</b></div>' +
          '<div class="gm-gcard-foot">' +
            '<span class="gm-updated' + (isStale(g) ? ' is-stale' : '') + '" title="' + esc(upd ? L.fmt.dateTime(upd) : 'No code update recorded') + '">' + (upd ? 'Updated ' + esc(L.fmt.relTime(upd)) : 'No updates') + '</span>' +
            '<button type="button" class="l-btn primary" data-act="play" data-id="' + esc(g.id) + '" aria-label="Play ' + esc(g.name) + '">' + L.icon('play', 14) + 'Play</button>' +
            '<button type="button" class="l-icon-btn claude" data-act="claude" data-id="' + esc(g.id) + '" aria-label="Launch Claude in ' + esc(g.name) + '" title="Claude">' + L.icon('claude', 20) + '</button>' +
          '</div>' +
        '</div></article>';
    }).join('') + '</div>';
  }

  function gameMenu(g, anchor) {
    L.menu(anchor, [
      { label: 'Details', icon: 'eye', onClick: function () { openDrawer(g.id); } },
      { label: 'VS Code', icon: 'code', onClick: function () { folderAction(g, 'vscode'); } },
      { label: 'Terminal', icon: 'terminal', onClick: function () { folderAction(g, 'terminal'); } },
      { label: 'Folder', icon: 'folder', onClick: function () { folderAction(g, 'folder'); } },
      '-',
      { label: isPinned(g.id) ? 'Unpin' : 'Pin to top', icon: 'pin', onClick: function () { togglePin(g.id); } }
    ]);
  }

  function renderColbar() {
    var hiddenN = S.hiddenCols.length;
    els.colbar.innerHTML = '<span class="l-label">Columns</span>' + GROUPS.map(function (gr) {
      return '<button type="button" class="l-chip gm-grp gm-grp-' + gr.id + '" data-group="' + gr.id + '" aria-pressed="' + !!S.groups[gr.id] + '">' + esc(gr.label) + '</button>';
    }).join('') +
      (hiddenN ? '<button type="button" class="l-btn sm ghost" data-act="show-cols">Show ' + hiddenN + ' hidden column' + (hiddenN === 1 ? '' : 's') + '</button>' : '') +
      '<span class="gm-faint gm-hint">Right-click a header to hide it</span>';
  }

  /* ---------- List view (default): one row per game, columns from COLS ---------- */
  function listHtml(list) {
    var cols = visibleCols();
    // Group row: consecutive visible columns sharing a group → one cell (colspan computed, never hardcoded)
    var groupRow = '', run = null;
    function flush() { if (run) groupRow += '<th colspan="' + run.n + '" class="gm-gh' + (run.g === 'base' ? '' : ' gm-gh-' + run.g) + '">' + (run.g === 'base' ? '' : esc((byId(GROUPS, run.g) || {}).label || '')) + '</th>'; }
    cols.forEach(function (c) {
      if (run && run.g === c.group) run.n++;
      else { flush(); run = { g: c.group, n: 1 }; }
    });
    flush();
    var head = cols.map(function (c) {
      var sorted = S.sort.key === c.id;
      var aria = sorted ? (S.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      return '<th scope="col" data-col="' + c.id + '"' + (c.sort ? ' class="is-sortable' + (sorted ? ' is-sorted' : '') + '" aria-sort="' + aria + '" tabindex="0"' : '') + (c.center ? ' data-center' : '') + (c.title ? ' title="' + esc(c.title) + '"' : '') + '>' +
        esc(c.label) + (sorted ? '<span class="gm-sortarrow" aria-hidden="true">' + (S.sort.dir === 'asc' ? '▲' : '▼') + '</span>' : '') + '</th>';
    }).join('');
    var body = list.map(function (g, i) {
      return '<tr class="gm-row-g" data-id="' + esc(g.id) + '" data-idx="' + i + '" tabindex="0">' + cols.map(function (c) {
        return '<td class="gm-td-' + c.id + (c.group === 'crit' ? ' gm-td-crit' : '') + '"' + (c.center ? ' data-center' : '') + '>' + c.cell(g) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<div class="gm-tablepad"><div class="l-table-wrap gm-tablewrap"><table class="l-table gm-table">' +
      '<thead><tr class="gm-grouprow">' + groupRow + '</tr><tr class="gm-colrow">' + head + '</tr></thead>' +
      '<tbody>' + body + '</tbody></table></div></div>';
  }

  function wireGames() {
    els.kpis.addEventListener('click', function (e) {
      var k = e.target.closest('[data-kpi-filter]');
      if (!k) return;
      S.filter = k.dataset.kpiFilter;
      lsSet('lumina-games-filter', S.filter);
      renderGames();
    });
    els.chips.addEventListener('click', function (e) {
      var b = e.target.closest('[data-filter]');
      if (!b) return;
      S.filter = b.dataset.filter;
      lsSet('lumina-games-filter', S.filter);
      S.focus = -1;
      renderGames();
    });
    var t = null;
    els.search.addEventListener('input', function () {
      clearTimeout(t);
      t = setTimeout(function () { S.q = els.search.value; S.focus = -1; renderGames(); }, 150);
    });
    els.sort.addEventListener('change', function () {
      var k = els.sort.value;
      if (!k) return;
      var c = colById(k);
      S.sort = { key: k, dir: c && c.dir === 'desc' ? 'desc' : 'asc' };
      if (k === 'phase') S.sort.dir = 'desc';
      lsSet('lumina-games-sort', S.sort);
      renderGames();
    });
    els.view.addEventListener('click', function (e) {
      var b = e.target.closest('[data-view]');
      if (!b) return;
      S.view = b.dataset.view;
      lsSet('lumina-games-view2', S.view);
      S.focus = -1;
      renderGames();
    });
    els.refresh.addEventListener('click', function () {
      L.busy(els.refresh, Promise.all([loadGames(true), Dock.load(true), Bat.refresh()]));
    });
    els.more.addEventListener('click', function () {
      L.menu(els.more, [
        { label: 'Run all tests', icon: 'check', onClick: runAllTests },
        { label: 'Package matrix', icon: 'grid', onClick: openMatrix },
        '-',
        { label: 'Dock a tab beside Main…', icon: 'external', onClick: function () { Side.pick(els.more); } }
      ]);
    });
    els.colbar.addEventListener('click', function (e) {
      var g = e.target.closest('[data-group]');
      if (g) {
        S.groups[g.dataset.group] = !S.groups[g.dataset.group];
        lsSet('lumina-games-groups2', S.groups);
        renderGames();
        return;
      }
      if (e.target.closest('[data-act="show-cols"]')) {
        S.hiddenCols = [];
        lsSet('lumina-games-hidden-cols', S.hiddenCols);
        renderGames();
      }
    });

    els.gbody.addEventListener('click', function (e) {
      var act = e.target.closest('[data-act]');
      if (act) {
        var a = act.dataset.act;
        if (a === 'retry') { S.gamesError = null; renderGames(); renderKpis(); loadGames(true); return; }
        if (a === 'clear-filters') { S.filter = 'all'; S.q = ''; els.search.value = ''; lsSet('lumina-games-filter', 'all'); renderGames(); return; }
        e.stopPropagation();
        var g = byId(S.games, act.dataset.id);
        if (g && a === 'play') playGame(g, act);
        if (g && a === 'claude') L.launch.claude(g.id, act);
        if (g && a === 'more') gameMenu(g, act);
        return;
      }
      var th = e.target.closest('.is-sortable[data-col]');
      if (th) { sortBy(th.dataset.col); return; }
      var item = e.target.closest('[data-id]');
      if (item) { S.focus = Number(item.dataset.idx); openDrawer(item.dataset.id); }
    });
    els.gbody.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var th = e.target.closest('.is-sortable[data-col]');
      if (th) { e.preventDefault(); sortBy(th.dataset.col); return; }
      if (e.target.matches('[data-id]') && !e.target.matches('button')) { e.preventDefault(); openDrawer(e.target.dataset.id); }
    });
    els.gbody.addEventListener('contextmenu', function (e) {
      var th = e.target.closest('.gm-colrow th[data-col]');
      if (!th) return;
      var c = colById(th.dataset.col);
      if (!c || c.id === 'name' || c.actions) return;
      e.preventDefault();
      var items = [{ label: 'Hide "' + c.label + '"', icon: 'eye', onClick: function () {
        S.hiddenCols.push(c.id);
        lsSet('lumina-games-hidden-cols', S.hiddenCols);
        renderGames();
      } }];
      if (S.hiddenCols.length) items.push({ label: 'Show all hidden columns (' + S.hiddenCols.length + ')', onClick: function () {
        S.hiddenCols = []; lsSet('lumina-games-hidden-cols', S.hiddenCols); renderGames();
      } });
      L.menu(th, items);
    });
    // Broken thumbnails fall back to initials
    root.addEventListener('error', function (e) {
      var img = e.target;
      if (img && img.classList && (img.classList.contains('gm-thumb-img') || img.classList.contains('gm-car-img'))) {
        if (img.parentNode && img.parentNode.classList) img.parentNode.classList.remove('has-img');
        img.remove();
      }
    }, true);
  }

  function sortBy(key) {
    var c = colById(key);
    if (!c || !c.sort) return;
    if (S.sort.key === key) S.sort.dir = S.sort.dir === 'asc' ? 'desc' : 'asc';
    else S.sort = { key: key, dir: c.dir || 'asc' };
    lsSet('lumina-games-sort', S.sort);
    renderGames();
  }

  /* ---------- Game actions ---------- */
  function playGame(g, btn) {
    return L.busy(btn, api('/launch/' + encodeURIComponent(g.id), { errorPrefix: 'Launch ' + g.name }).then(function (res) {
      res = res || {};
      if (res.status === 'embed' && res.embedUrl) { window.open(res.embedUrl, '_blank', 'noopener'); L.toast('Opened ' + g.name + ' in a new tab', 'info'); }
      else if (res.status === 'placeholder') L.toast(res.message || g.name + ' needs a manual launch', 'info');
      else if (res.status === 'already_running' || res.status === 'running') L.toast(g.name + ' is already running', 'info');
      else L.toast('Launched ' + g.name, 'ok');
    })).catch(function () {});
  }
  function folderAction(g, kind, btn) {
    var label = { vscode: 'VS Code', terminal: 'Terminal', folder: 'Folder' }[kind];
    return L.busy(btn, api('/api/open-' + kind + '/' + encodeURIComponent(g.folder), { method: 'POST', errorPrefix: label }))
      .then(function () { L.toast(label + ' opened for ' + g.name, 'ok'); }).catch(function () {});
  }
  function runAllTests() {
    L.confirm('Run the test suite of every game with a test runner? This runs them one after another and can take a few minutes.', { okLabel: 'Run all tests' }).then(function (ok) {
      if (!ok) return;
      var done = L.toast('Running all tests…', 'info', { duration: 600000 });
      api('/api/tests/run-all', { method: 'POST', errorPrefix: 'Run all tests' }).then(function (d) {
        var rs = (d && d.results) || [];
        var p = rs.filter(function (r) { return r.status === 'pass'; }).length;
        var f = rs.filter(function (r) { return r.status === 'fail' || r.status === 'error'; }).length;
        var s = rs.filter(function (r) { return r.status === 'skipped'; }).length;
        L.toast(p + ' passed, ' + f + ' failed, ' + s + ' skipped', f ? 'bad' : 'ok');
        L.store.invalidate('games');
        loadGames(true);
      }).catch(function () {}).finally(done);
    });
  }

  /* ============================================================
     DETAIL DRAWER
     ============================================================ */
  function setHash(id) {
    if (L.isDetached) return;
    try { history.replaceState(null, '', '#games' + (id ? '/' + encodeURIComponent(id) : '')); } catch (e) {}
  }
  function onHash() {
    if (L.tabs.current() !== TAB) return;
    var m = (location.hash || '').match(/^#games(?:\/(.+))?$/);
    if (!m) return;
    if (m[1]) { var id = decodeURIComponent(m[1]); if (id !== S.drawerId && byId(S.games, id)) openDrawer(id); }
    else if (S.drawerId) closeDrawer();
  }
  function openDrawer(id) {
    var g = byId(S.games, id);
    if (!g) return;
    if (S.drawerId !== id) S.drawerImg = 0;
    S.drawerId = id;
    renderDrawer();
    els.drawer.hidden = false;
    els.scrim.hidden = false;
    setHash(id);
    var c = els.drawer.querySelector('[data-dr="close"]');
    if (c) c.focus();
  }
  function closeDrawer() {
    if (!S.drawerId) return;
    var id = S.drawerId;
    S.drawerId = null;
    els.drawer.hidden = true;
    els.scrim.hidden = true;
    els.drawer.innerHTML = '';
    setHash(null);
    var item = els.gbody.querySelector('[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
    if (item) item.focus({ preventScroll: true });
  }

  function section(title, body, extra) {
    return '<section class="gm-dr-sec"><div class="gm-dr-sec-head"><h3 class="l-label">' + esc(title) + '</h3>' + (extra || '') + '</div>' + body + '</section>';
  }
  function checkItem(ok, label, title) {
    return '<li class="gm-check ' + (ok ? 'is-ok' : 'is-missing') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '><span class="gm-check-ico">' + L.icon(ok ? 'check' : 'close', 14) + '</span>' + esc(label) + '</li>';
  }

  var FILES = [
    { key: 'claudeMd', label: 'CLAUDE.md', comp: 'hasClaudeMd' },
    { key: 'projectStatus', label: 'project_status.json', comp: 'hasProjectStatus' },
    { key: 'gameConfig', label: 'game.config.json', comp: 'hasGameConfig' },
    { key: 'testResults', label: 'tests/test_results.json' },
    { key: 'gameDirection', label: 'game_direction.md', comp: 'hasGameDirection' },
    { key: 'achievements', label: 'achievements.json', comp: 'hasAchievements' }
  ];

  function renderDrawer() {
    var g = byId(S.games, S.drawerId);
    if (!g) { closeDrawer(); return; }
    var c = compliance(g), d = dates(g), ms = g.milestones || {}, tech = g.tech || {}, ts = g.testingStatus || {};
    var t = testInfo(g), p = clampPct(g.completion);
    var gallery = ((g.art && g.art.gallery) || []).slice();
    if (!gallery.length && g.art && g.art.thumbnail) gallery.push(g.art.thumbnail);
    if (S.drawerImg >= gallery.length) S.drawerImg = 0;

    var carousel;
    if (gallery.length) {
      carousel = '<div class="gm-car gm-c-' + gameColor(g) + '">' +
        '<img class="gm-car-img" src="' + esc(fileUrl(gallery[S.drawerImg])) + '" alt="' + esc(g.name) + ' artwork ' + (S.drawerImg + 1) + ' of ' + gallery.length + '">' +
        (gallery.length > 1 ?
          '<button type="button" class="l-icon-btn sm gm-car-btn gm-car-prev" data-dr="prev" aria-label="Previous image">' + L.icon('chevron', 16) + '</button>' +
          '<button type="button" class="l-icon-btn sm gm-car-btn gm-car-next" data-dr="next" aria-label="Next image">' + L.icon('chevron', 16) + '</button>' +
          '<span class="gm-ovl gm-car-count l-num">' + (S.drawerImg + 1) + ' / ' + gallery.length + '</span>' : '') +
        '</div>';
    } else {
      carousel = '<div class="gm-car">' + thumbHtml(g, true) + '</div>';
    }

    var status = '<dl class="gm-dl">' +
      '<dt>Status</dt><dd>' + esc(g.status || '—') + (g.version ? ' · v' + esc(g.version) : '') + '</dd>' +
      '<dt>Phase</dt><dd>' + esc(g.phase || '—') + (g.subphase !== null && g.subphase !== undefined ? ' · subphase ' + esc(g.subphase) : '') + '</dd>' +
      '<dt>Goal</dt><dd>' + (g.currentGoal ? esc(g.currentGoal) : dash()) + '</dd>' +
      '<dt>Task</dt><dd>' + (g.currentTask ? esc(g.currentTask) : dash()) + '</dd>' +
      '<dt>Work mode</dt><dd>' + (g.workMode ? esc(g.workMode) : dash()) + '</dd>' +
      '<dt>Last code</dt><dd>' + (d.lastCodeUpdate ? esc(L.fmt.dateTime(d.lastCodeUpdate)) + ' <span class="gm-faint">(' + esc(L.fmt.relTime(d.lastCodeUpdate)) + ')</span>' : dash()) + '</dd>' +
      '</dl>' +
      '<div class="gm-pctcell gm-c-' + gameColor(g) + ' gm-dr-pct"><span class="l-progress gm-tile-bar"><span style="width:' + p + '%"></span></span><b class="l-num">' + p + '%</b></div>';

    var compFiles = [
      ['CLAUDE.md', c.hasClaudeMd], ['game_direction.md', c.hasGameDirection], ['test_plan.md', c.hasTestPlan], ['status.html', c.hasStatusHtml],
      ['game.config.json', c.hasGameConfig], ['project_status.json', c.hasProjectStatus], ['achievements.json', c.hasAchievements], ['achievements_integration.md', c.hasAchievementsIntegration]
    ];
    var compBody = '<ul class="gm-checks two">' + compFiles.map(function (f) { return checkItem(f[1], f[0], f[1] ? null : 'Missing file'); }).join('') + '</ul>' +
      ((c.missingFiles || []).length ? '<p class="gm-dr-note">Missing: ' + c.missingFiles.map(esc).join(', ') + '</p>' : '');

    var mlist = [['First graphics pass', ms.firstGraphicsPass], ['Controller integration', ms.controllerIntegration], ['Core gameplay loop', ms.coreGameplayLoop],
      ['Vertical slice', ms.verticalSlice], ['Content complete', ms.contentComplete], ['Production ready', ms.productionReady]];
    var feats = g.features || {};
    var featKeys = Object.keys(feats);
    var msBody = '<ul class="gm-checks two">' + mlist.map(function (m) { return checkItem(!!m[1], m[0]); }).join('') + '</ul>' +
      (featKeys.length ? '<div class="gm-featrow">' + featKeys.map(function (k) {
        var v = feats[k];
        var cls = v === 'complete' ? 'ok' : v === 'partial' ? 'warn' : v === 'missing' ? 'bad' : '';
        var label = k.replace(/([A-Z])/g, ' $1').replace(/^./, function (s) { return s.toUpperCase(); });
        return '<span class="l-pill ' + cls + '" title="' + esc(label + ': ' + (v || 'unknown')) + '">' + esc(label) + '</span>';
      }).join('') + '</div>' : '');

    var techBody = '<dl class="gm-dl">' +
      '<dt>Engine</dt><dd>' + esc([tech.engine || g.engine, tech.engineVersion].filter(Boolean).join(' ') || '—') + '</dd>' +
      (tech.languages && tech.languages.length ? '<dt>Languages</dt><dd>' + esc(tech.languages.join(', ')) + '</dd>' : '') +
      (tech.graphicsType ? '<dt>Graphics</dt><dd>' + esc(tech.graphicsType) + '</dd>' : '') +
      '<dt>Tests</dt><dd><span class="gm-health"><span class="l-dot ' + t.st + '"></span>' + esc(t.label) + '</span>' + (lastTestRun(g) ? ' <span class="gm-faint">· ' + esc(L.fmt.relTime(lastTestRun(g))) + '</span>' : '') + '</dd>' +
      (ts.notes ? '<dt>Notes</dt><dd>' + esc(ts.notes) + '</dd>' : '') +
      '</dl>' +
      '<div class="gm-testres" id="gm-testres" aria-live="polite"></div>';
    var testBtn = g.hasTestRunner ? '<button type="button" class="l-btn sm" data-dr="test">' + L.icon('check', 14) + 'Run tests</button>' : '';

    var commits = d.recentCommits || [];
    var commitBody = commits.length ? '<ol class="gm-commits">' + commits.map(function (cm) {
      return '<li><span class="gm-faint l-num" title="' + esc(L.fmt.dateTime(cm.date)) + '">' + esc(L.fmt.relTime(cm.date)) + '</span>' +
        '<span class="gm-commit-msg">' + esc(cm.message) + '</span>' + (cm.hash ? '<code class="gm-mono gm-faint">' + esc(cm.hash) + '</code>' : '') + '</li>';
    }).join('') + '</ol>' : '<p class="gm-dr-note">No git history found.</p>';

    var pk = g.sharedAssetPackages || [];
    var pkgBody = pk.length ? '<div class="gm-featrow">' + pk.map(function (pid) {
      var pkg = byId(S.packages, pid);
      return pkg ? '<span class="l-pill accent">' + esc(pkg.name) + ' <span class="l-num">' + esc(pkg.assetCount) + '</span></span>' : '<span class="l-pill" title="Package not found in shared_assets/packages.json">' + esc(pid) + ' (missing)</span>';
    }).join('') + '</div>' : '<p class="gm-dr-note">No packages subscribed.</p>';

    var filesBody = '<ul class="gm-files">' + FILES.map(function (f) {
      var path = g.files && g.files[f.key];
      var present = !!path && (f.comp ? c[f.comp] !== false : true);
      if (present) return '<li><button type="button" class="gm-file" data-dr="file" data-path="' + esc(path) + '">' + L.icon(/\.json$/i.test(path) ? 'code' : 'eye', 16) + '<span>' + esc(f.label) + '</span><span class="gm-faint gm-clip">' + esc(path) + '</span></button></li>';
      return '<li><span class="gm-file is-missing" title="' + esc(f.label + ' not found in ' + g.folder + '/') + '">' + L.icon('close', 16) + '<span>' + esc(f.label) + '</span><span class="gm-faint">missing</span></span></li>';
    }).join('') + '</ul>';

    els.drawer.innerHTML =
      '<div class="gm-dr-head">' +
        '<span class="gm-ini gm-c-' + gameColor(g) + '" aria-hidden="true">' + esc(initials(g.name)) + '</span>' +
        '<div class="gm-dr-titles"><h2 id="gm-dr-title">' + esc(g.name) + '</h2><span class="gm-faint">' + esc([g.engine, g.genre].filter(Boolean).join(' · ')) + '</span></div>' +
        '<button type="button" class="l-icon-btn" data-dr="close" aria-label="Close details" title="Close (Esc)">' + L.icon('close', 18) + '</button>' +
      '</div>' +
      '<div class="gm-dr-body">' +
        carousel +
        '<div class="gm-dr-actions">' +
          '<button type="button" class="l-btn primary" data-dr="play">' + L.icon('play', 14) + 'Play</button>' +
          '<button type="button" class="l-btn claude" data-dr="claude">' + L.icon('claude', 18) + 'Claude</button>' +
          '<button type="button" class="l-icon-btn" data-dr="vscode" aria-label="Open in VS Code" title="VS Code">' + L.icon('code', 18) + '</button>' +
          '<button type="button" class="l-icon-btn" data-dr="terminal" aria-label="Open a terminal" title="Terminal">' + L.icon('terminal', 18) + '</button>' +
          '<button type="button" class="l-icon-btn" data-dr="folder" aria-label="Open the folder" title="Folder">' + L.icon('folder', 18) + '</button>' +
          '<button type="button" class="l-icon-btn' + (isPinned(g.id) ? ' is-on' : '') + '" data-dr="pin" aria-pressed="' + isPinned(g.id) + '" aria-label="' + (isPinned(g.id) ? 'Unpin' : 'Pin') + ' game" title="' + (isPinned(g.id) ? 'Unpin' : 'Pin to top') + '">' + L.icon('pin', 18) + '</button>' +
        '</div>' +
        section('Status', status) +
        section('Criteria', '<ul class="gm-critlist">' + CRITERIA.map(function (cr) {
          var r = cr.eval(g);
          return '<li>' + critBadge(r[0], r[1]) + '<b>' + esc(cr.label) + '</b><span class="gm-faint">' + esc(r[1]) + '</span></li>';
        }).join('') + '</ul>') +
        section('Compliance · ' + (c.complianceScore || 0) + '/' + (c.complianceTotal || 8), compBody) +
        section('Milestones & features', msBody) +
        section('Tech & tests', techBody, testBtn) +
        section('Recent commits', commitBody) +
        section('Shared asset packages', pkgBody, '<button type="button" class="l-btn sm" data-dr="packages">' + L.icon('edit', 14) + 'Manage</button>') +
        section('Files', filesBody) +
        '<p class="gm-dr-note gm-mono">' + esc(g.folder) + '/</p>' +
      '</div>';
  }

  function wireDrawer() {
    els.scrim.addEventListener('click', closeDrawer);
    els.drawer.addEventListener('click', function (e) {
      var b = e.target.closest('[data-dr]');
      if (!b) return;
      var g = byId(S.games, S.drawerId);
      if (!g) return;
      var a = b.dataset.dr;
      var n = ((g.art && g.art.gallery) || []).length || 1;
      if (a === 'close') closeDrawer();
      else if (a === 'prev') { S.drawerImg = (S.drawerImg - 1 + n) % n; renderDrawer(); focusDr('prev'); }
      else if (a === 'next') { S.drawerImg = (S.drawerImg + 1) % n; renderDrawer(); focusDr('next'); }
      else if (a === 'play') playGame(g, b);
      else if (a === 'claude') L.launch.claude(g.id, b);
      else if (a === 'vscode' || a === 'terminal' || a === 'folder') folderAction(g, a, b);
      else if (a === 'pin') togglePin(g.id);
      else if (a === 'test') runTest(g, b);
      else if (a === 'packages') openPackages(g);
      else if (a === 'file') openFile(b.dataset.path);
    });
  }
  function focusDr(a) { var b = els.drawer.querySelector('[data-dr="' + a + '"]'); if (b) b.focus(); }

  function runTest(g, btn) {
    var out = document.getElementById('gm-testres');
    if (out) out.innerHTML = '<div class="gm-testbox"><span class="l-skeleton gm-sk-sub"></span><span class="gm-faint">Running tests…</span></div>';
    L.busy(btn, api('/api/tests/' + encodeURIComponent(g.id), { method: 'POST', silent: true })).then(function (r) {
      r = r || {};
      var pass = r.status === 'pass';
      var msg = pass ? 'Passed ' + (r.testsPassed || 0) + '/' + (r.testsTotal || 0) : (r.status || 'fail') + ' · ' + (r.testsFailed || 0) + ' failed';
      var o = document.getElementById('gm-testres');
      if (o) o.innerHTML = '<div class="gm-testbox ' + (pass ? 'ok' : 'bad') + '"><b>' + esc(msg) + '</b>' + (r.durationMs ? ' <span class="gm-faint">· ' + Math.round(r.durationMs) + ' ms</span>' : '') +
        (r.rawOutput ? '<pre class="gm-mono">' + esc(r.rawOutput.slice(0, 1200)) + '</pre>' : '') + '</div>';
      L.toast(g.name + ': ' + msg, pass ? 'ok' : 'bad');
    }).catch(function (err) {
      var o = document.getElementById('gm-testres');
      if (o) o.innerHTML = '<div class="gm-testbox bad"><b>Error:</b> ' + esc(err.message) + '</div>';
    });
  }

  /* ---------- File viewer (read-only) ---------- */
  function mdInline(s) {
    s = esc(s);
    return s.replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }
  function renderMd(text) {
    var out = [], list = null, code = false, table = false;
    function close() { if (list) { out.push('</' + list + '>'); list = null; } if (table) { out.push('</table>'); table = false; } }
    String(text || '').split(/\r?\n/).forEach(function (line) {
      if (/^\s*```/.test(line)) { if (code) { out.push('</code></pre>'); code = false; } else { close(); out.push('<pre><code>'); code = true; } return; }
      if (code) { out.push(esc(line) + '\n'); return; }
      if (!line.trim()) { close(); return; }
      var m;
      if ((m = line.match(/^(#{1,6})\s+(.*)/))) { close(); out.push('<h' + m[1].length + '>' + mdInline(m[2]) + '</h' + m[1].length + '>'); return; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { close(); out.push('<hr>'); return; }
      if (/^\s*\|/.test(line)) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) return;
        if (!table) { close(); out.push('<table>'); table = true; }
        out.push('<tr>' + line.trim().replace(/^\||\|$/g, '').split('|').map(function (c) { return '<td>' + mdInline(c.trim()) + '</td>'; }).join('') + '</tr>');
        return;
      }
      if ((m = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)/))) {
        if (list !== 'ul') { close(); out.push('<ul class="gm-md-tasks">'); list = 'ul'; }
        out.push('<li class="' + (m[2] === ' ' ? '' : 'is-done') + '"><span class="gm-md-box" aria-hidden="true">' + (m[2] === ' ' ? '' : L.icon('check', 12)) + '</span>' + mdInline(m[3]) + '</li>');
        return;
      }
      if ((m = line.match(/^(\s*)[-*+]\s+(.*)/))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push('<li>' + mdInline(m[2]) + '</li>'); return; }
      if ((m = line.match(/^(\s*)\d+[.)]\s+(.*)/))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push('<li>' + mdInline(m[2]) + '</li>'); return; }
      if ((m = line.match(/^>\s?(.*)/))) { close(); out.push('<blockquote>' + mdInline(m[1]) + '</blockquote>'); return; }
      close();
      out.push('<p>' + mdInline(line) + '</p>');
    });
    close();
    if (code) out.push('</code></pre>');
    return out.join('');
  }
  function colorJson(text) {
    var pretty;
    try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return esc(text); }
    var re = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    var out = '', last = 0, m;
    while ((m = re.exec(pretty))) {
      out += esc(pretty.slice(last, m.index));
      var cls = m[1] ? (m[2] ? 'k' : 's') : m[3] ? 'b' : m[0] === 'null' ? 'n' : 'd';
      out += '<span class="gm-j-' + cls + '">' + esc(m[1] || m[0]) + '</span>' + (m[2] ? esc(m[2]) : '');
      last = re.lastIndex;
    }
    return out + esc(pretty.slice(last));
  }
  function openFile(path) {
    var name = String(path).split('/').pop();
    var data = null;
    var modal = L.modal({
      title: name,
      wide: true,
      body: '<div class="gm-viewer"><div class="gm-viewer-meta"><span class="l-pill">Read-only</span><span class="gm-faint gm-mono gm-clip">' + esc(path) + '</span></div>' +
        '<div class="gm-viewer-body"><span class="l-skeleton gm-sk-sub"></span><span class="l-skeleton gm-sk-sub"></span><span class="l-skeleton gm-sk-label"></span></div></div>',
      actions: [
        { label: 'Download', kind: 'ghost', close: false, onClick: function () {
          if (!data) return false;
          var blob = new Blob([data.content], { type: data.ext === '.json' ? 'application/json' : 'text/plain' });
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = data.name || name;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
          return false;
        } },
        { label: 'Close', kind: 'primary' }
      ]
    });
    modal.el.classList.add('gm-viewer-modal');
    var body = modal.body.querySelector('.gm-viewer-body');
    api('/api/file?path=' + encodeURIComponent(path), { silent: true }).then(function (d) {
      data = d || {};
      var ext = String(data.ext || '').toLowerCase();
      var meta = modal.body.querySelector('.gm-viewer-meta');
      meta.insertAdjacentHTML('beforeend', '<span class="gm-faint">' + esc(L.fmt.bytes(data.size)) + (data.modified ? ' · modified ' + esc(L.fmt.dateTime(data.modified)) : '') + '</span>');
      if (ext === '.md') body.innerHTML = '<div class="gm-md">' + renderMd(data.content) + '</div>';
      else if (ext === '.json') body.innerHTML = '<pre class="gm-code">' + colorJson(data.content) + '</pre>';
      else body.innerHTML = '<pre class="gm-code">' + esc(data.content) + '</pre>';
    }).catch(function (err) {
      body.innerHTML = '<div class="l-empty"><h3>Couldn\'t open this file</h3><p>' + esc(err.message) + '</p></div>';
    });
  }

  /* ---------- Packages ---------- */
  function openPackages(g) {
    var selected = (g.sharedAssetPackages || []).slice();
    function bodyHtml() {
      if (!S.packages.length) return '<div class="l-empty"><h3>No packages defined yet</h3><p>Add packages to <code>shared_assets/packages.json</code> to get started.</p></div>';
      return '<div class="gm-pkglist">' + S.packages.map(function (pkg) {
        var on = selected.indexOf(pkg.id) >= 0;
        return '<label class="gm-pkg' + (on ? ' is-on' : '') + '"><input type="checkbox" data-pkg="' + esc(pkg.id) + '"' + (on ? ' checked' : '') + '>' +
          '<span class="gm-pkg-text"><b>' + esc(pkg.name) + '</b>' + (pkg.description ? '<span class="gm-faint">' + esc(pkg.description) + '</span>' : '') +
          '<span class="gm-pkg-meta">' + [esc(pkg.assetCount) + ' assets', pkg.dimension, pkg.theme, pkg.category].filter(Boolean).map(function (x) { return '<span class="l-pill">' + esc(x) + '</span>'; }).join('') + '</span></span></label>';
      }).join('') + '</div>';
    }
    var m = L.modal({
      title: 'Shared asset packages — ' + g.name,
      body: bodyHtml(),
      actions: S.packages.length ? [
        { label: 'Cancel', kind: 'ghost' },
        { label: 'Save changes', kind: 'primary', onClick: function (mm) {
          var btn = mm.el.querySelector('.l-modal-foot .primary');
          L.busy(btn, api('/api/games/' + encodeURIComponent(g.id) + '/packages', { body: { packages: selected }, errorPrefix: 'Packages' })).then(function () {
            L.toast('Packages updated for ' + g.name, 'ok');
            mm.close();
            L.store.invalidate('games');
            loadPackages().then(function () { loadGames(true); });
          }).catch(function () {});
          return false;
        } }
      ] : [{ label: 'Close', kind: 'primary' }]
    });
    m.body.addEventListener('change', function (e) {
      var cb = e.target.closest('[data-pkg]');
      if (!cb) return;
      var id = cb.dataset.pkg, i = selected.indexOf(id);
      if (cb.checked && i < 0) selected.push(id);
      if (!cb.checked && i >= 0) selected.splice(i, 1);
      cb.closest('.gm-pkg').classList.toggle('is-on', cb.checked);
    });
  }
  function openMatrix() {
    var m = L.modal({ title: 'Package matrix', wide: true, body: '<span class="l-skeleton gm-sk-sub"></span>', actions: [{ label: 'Close', kind: 'primary' }] });
    loadPackages().then(function () {
      var pk = S.packages, games = (S.games || []).filter(function (g) { return (g.sharedAssetPackages || []).length; });
      if (!pk.length) { m.body.innerHTML = '<div class="l-empty"><h3>No packages defined yet</h3><p>Add packages to <code>shared_assets/packages.json</code>.</p></div>'; return; }
      if (!games.length) { m.body.innerHTML = '<div class="l-empty"><h3>No subscriptions yet</h3><p>Open a game and use “Shared asset packages → Manage”.</p></div>'; return; }
      m.body.innerHTML = '<div class="l-table-wrap gm-matrix"><table class="l-table"><thead><tr><th>Game</th>' + pk.map(function (p) {
        return '<th data-center title="' + esc(p.description || p.name) + '">' + esc(p.name) + '</th>';
      }).join('') + '</tr></thead><tbody>' + games.map(function (g) {
        return '<tr><td>' + esc(g.name) + '</td>' + pk.map(function (p) {
          var on = g.sharedAssetPackages.indexOf(p.id) >= 0;
          return '<td data-center>' + (on ? '<span class="l-dot ok" title="Subscribed"></span>' : '<span class="l-dot" title="Not subscribed"></span>') + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';
    });
  }

  /* ============================================================
     GAMEPAD + KEYBOARD
     ============================================================ */
  function padItems() { return els.gbody ? els.gbody.querySelectorAll('[data-idx]') : []; }
  function setPadFocus(i, quiet) {
    var items = padItems();
    for (var k = 0; k < items.length; k++) items[k].classList.remove('is-pad-focus');
    S.focus = i;
    if (i < 0 || !items[i]) return;
    items[i].classList.add('is-pad-focus');
    if (!quiet) items[i].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function gridCols() {
    var items = padItems();
    if (S.view !== 'cards' || items.length < 2) return 1;
    var top = items[0].offsetTop, n = 0;
    for (var i = 0; i < items.length && items[i].offsetTop === top; i++) n++;
    return Math.max(1, n);
  }
  function onPad(e) {
    var d = e.detail || {};
    if (d.tab !== TAB || L.hasOpenModal() || !S.games) return;
    var b = d.button, n = padItems().length;
    if (S.drawerId) {
      if (b === 'B') closeDrawer();
      else if (b === 'A') { var g0 = byId(S.games, S.drawerId); if (g0) playGame(g0, els.drawer.querySelector('[data-dr="play"]')); }
      else if (b === 'left' || b === 'right') { var bt = els.drawer.querySelector('[data-dr="' + (b === 'left' ? 'prev' : 'next') + '"]'); if (bt) bt.click(); }
      return;
    }
    if (!n) return;
    var cols = gridCols(), i = S.focus;
    if (b === 'up' || b === 'down' || b === 'left' || b === 'right') {
      if (i < 0) i = 0;
      else if (b === 'left') i = Math.max(0, i - 1);
      else if (b === 'right') i = Math.min(n - 1, i + 1);
      else if (b === 'up') i = i - cols >= 0 ? i - cols : i;
      else if (b === 'down') i = i + cols < n ? i + cols : i;
      setPadFocus(i);
      return;
    }
    var g = S.visible[S.focus];
    if (!g) return;
    if (b === 'A') playGame(g, padItems()[S.focus].querySelector('[data-act="play"]'));
    if (b === 'Y') openDrawer(g.id);
  }
  function onKey(e) {
    if (e.key === 'Escape' && S.drawerId) { e.preventDefault(); closeDrawer(); return; }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); els.search.focus(); }
  }

  /* ============================================================
     WORKSPACE DOCK (card + header popover)
     ============================================================ */
  var Dock = (function () {
    var D = { projects: null, error: null, filter: lsGet('lumina-ws-filter', 'all'), showHidden: false, running: {}, expanded: false, q: '' };
    var cardEl = null, pop = null;

    function isGameish(p) { return p.category === 'game' || p.category === 'device'; }
    function pool() {
      return (D.projects || []).filter(function (p) { return !isGameish(p) && (D.showHidden || (!p.hidden && !p.duplicateOf)); });
    }
    function list(q) {
      var out = pool().filter(function (p) {
        if (D.filter === 'apps' && p.category !== 'app') return false;
        if (D.filter === 'tools' && p.category === 'app') return false;
        if (q) { var hay = [p.name, p.id, p.typeLabel, p.description, p.path].join(' ').toLowerCase(); if (hay.indexOf(q) < 0) return false; }
        return true;
      });
      return out.sort(function (a, b) {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        return toTime(b.lastModified) - toTime(a.lastModified);
      });
    }
    function counts() {
      var p = pool();
      return { all: p.length, apps: p.filter(function (x) { return x.category === 'app'; }).length, tools: p.filter(function (x) { return x.category !== 'app'; }).length };
    }
    function isRunning(p) { var r = D.running[p.id]; return r ? !!(r.running || r.portOpen) : !!p.running; }
    function meta(p) {
      var run = p.run || {};
      var bits = [p.typeLabel || p.type || p.category];
      if (run.port) bits.push(':' + run.port);
      else if (p.entry) bits.push(p.entry);
      else if (run.command) bits.push(run.command);
      if (isRunning(p)) bits.push('running');
      return bits.filter(Boolean).join(' · ');
    }
    // Compact chip for the top strip: initials, name (meta in tooltip), Claude / Run / more
    function chip(p) {
      var on = isRunning(p);
      var tip = p.name + ' — ' + meta(p) + (p.description ? '\n' + p.description : '') + (p.path ? '\n' + p.path : '');
      return '<div class="gm-ws-chip' + (p.hidden ? ' is-hidden' : '') + '" data-pid="' + esc(p.id) + '" title="' + esc(tip) + '">' +
        '<span class="gm-ini xs gm-c-' + colorKey(p.id, p.color) + '" aria-hidden="true">' + esc(p.initials || initials(p.name)) + '</span>' +
        '<span class="gm-ws-chipname">' + esc(p.name) + '</span>' +
        (on ? '<span class="l-dot ok" title="Running"></span>' : '') +
        (p.isNew ? '<span class="gm-new-dot" title="New project"></span>' : '') +
        (p.pinned ? '<span class="gm-pin-mark" title="Pinned">' + L.icon('pin', 12) + '</span>' : '') +
        '<span class="gm-ws-chipbtns">' +
          '<button type="button" class="gm-mini claude" data-ws="claude" aria-label="Launch Claude in ' + esc(p.name) + '" title="Claude">' + L.icon('claude', 16) + '</button>' +
          (p.canRun ? (on
            ? '<button type="button" class="gm-mini is-on" data-ws="stop" aria-label="Stop ' + esc(p.name) + '" title="Stop"><span class="gm-stop-sq" aria-hidden="true"></span></button>'
            : '<button type="button" class="gm-mini" data-ws="run" aria-label="Run ' + esc(p.name) + '" title="Run">' + L.icon('play', 13) + '</button>') : '') +
          '<button type="button" class="gm-mini" data-ws="more" aria-label="More actions for ' + esc(p.name) + '" title="More">' + L.icon('more', 14) + '</button>' +
        '</span></div>';
    }
    function tile(p) {
      var on = isRunning(p);
      return '<div class="gm-ws-tile' + (p.hidden ? ' is-hidden' : '') + '" data-pid="' + esc(p.id) + '">' +
        '<span class="gm-ini gm-c-' + colorKey(p.id, p.color) + '" aria-hidden="true">' + esc(p.initials || initials(p.name)) + '</span>' +
        '<div class="gm-ws-text">' +
          '<div class="gm-ws-name"><span class="gm-clip" title="' + esc(p.path || p.name) + '">' + esc(p.name) + '</span>' +
            '<span class="l-dot' + (on ? ' ok' : '') + '" title="' + (on ? 'Running' : 'Not running') + '"></span>' +
            (p.isNew ? '<span class="l-pill accent gm-new">New</span>' : '') +
            (p.pinned ? '<span class="gm-pin-mark" title="Pinned">' + L.icon('pin', 13) + '</span>' : '') +
            (p.hidden ? '<span class="l-pill">Hidden</span>' : '') +
          '</div>' +
          '<span class="gm-ws-meta gm-clip" title="' + esc(p.description || meta(p)) + '">' + esc(meta(p)) + '</span>' +
        '</div>' +
        '<div class="gm-ws-btns">' +
          '<button type="button" class="l-icon-btn claude" data-ws="claude" aria-label="Launch Claude in ' + esc(p.name) + '" title="Claude">' + L.icon('claude', 20) + '</button>' +
          (p.canRun ? (on
            ? '<button type="button" class="l-icon-btn is-on" data-ws="stop" aria-label="Stop ' + esc(p.name) + '" title="Stop"><span class="gm-stop-sq" aria-hidden="true"></span></button>'
            : '<button type="button" class="l-icon-btn" data-ws="run" aria-label="Run ' + esc(p.name) + '" title="Run">' + L.icon('play', 16) + '</button>') : '') +
          '<button type="button" class="l-icon-btn" data-ws="more" aria-label="More actions for ' + esc(p.name) + '" title="More">' + L.icon('more', 16) + '</button>' +
        '</div></div>';
    }
    function segHtml() {
      var c = counts();
      return '<div class="l-seg" role="group" aria-label="Filter workspace">' + [['all', 'All'], ['apps', 'Apps'], ['tools', 'Tools']].map(function (f) {
        return '<button type="button" data-wsf="' + f[0] + '" aria-pressed="' + (D.filter === f[0]) + '">' + f[1] + ' <span class="l-num">' + (D.projects ? c[f[0]] : '') + '</span></button>';
      }).join('') + '</div>';
    }
    function hiddenToggle() {
      return '<label class="l-check gm-ws-hidden"><input type="checkbox" data-wsh' + (D.showHidden ? ' checked' : '') + '>Show hidden</label>';
    }
    function bodyHtml(items, compact) {
      if (D.error) {
        if (D.error.status === 404) return '<div class="l-empty gm-empty-sm"><h3>Workspace scanner not available yet</h3><p>Projects in the development folder will appear here once the scanner is running.</p></div>';
        return '<div class="l-empty gm-empty-sm"><h3>Couldn\'t load projects</h3><p>' + esc(D.error.message) + '</p><button type="button" class="l-btn sm" data-ws-retry>' + L.icon('refresh', 14) + 'Try again</button></div>';
      }
      if (!D.projects) {
        var sk = '';
        for (var i = 0; i < 6; i++) sk += compact ? '<span class="l-skeleton gm-sk-chip"></span>' : '<div class="gm-ws-tile"><span class="l-skeleton gm-sk-ini"></span><div class="gm-ws-text"><span class="l-skeleton gm-sk-label"></span><span class="l-skeleton gm-sk-sub"></span></div></div>';
        return '<div class="' + (compact ? 'gm-ws-chips' : 'gm-ws-grid') + '">' + sk + '</div>';
      }
      if (!items.length) return '<div class="l-empty gm-empty-sm"><h3>No projects here</h3><p>' + (D.q ? 'Nothing matches your search.' : 'Try another filter, or tick “Show hidden”.') + '</p></div>';
      if (compact) return '<div class="gm-ws-chips">' + items.map(chip).join('') + '</div>';
      return '<div class="gm-ws-grid">' + items.map(tile).join('') + '</div>';
    }
    function rootPath() {
      var p = (D.projects || []).find(function (x) { return x.path; });
      return p ? String(p.path).replace(/[\\/]+[^\\/]+[\\/]*$/, '') : '';
    }
    function renderCard() {
      if (!cardEl) return;
      var items = list('');
      var n = D.projects ? pool().length : null;
      var body = cardEl.querySelector('.gm-ws-body');
      var top = body ? body.scrollTop : 0;
      cardEl.innerHTML = '<div class="gm-mhead">' +
        '<h2 class="gm-mtitle" id="gm-ws-title">Workspace</h2>' +
        (n !== null ? '<span class="l-pill gm-count" title="' + esc((rootPath() ? rootPath() + ' · ' : '') + n + ' projects') + '">' + n + '</span>' : '') +
        '<span class="shell-spacer"></span>' + hiddenToggle() + segHtml() +
        '<button type="button" class="gm-mini" data-ws-all aria-label="Open all workspace projects" title="Open the full list (search, details)">' + L.icon('focus', 14) + '</button>' +
        '</div><div class="gm-ws-body">' + bodyHtml(items, true) + '</div>';
      body = cardEl.querySelector('.gm-ws-body');
      if (body) body.scrollTop = top;
    }
    function renderPop() {
      if (!pop) return;
      var body = pop.querySelector('.gm-pop-body');
      var top = body.scrollTop;
      pop.querySelector('.gm-pop-filters').innerHTML = segHtml() + hiddenToggle();
      body.innerHTML = bodyHtml(list(D.q.toLowerCase().trim()), false);
      body.scrollTop = top;
    }
    function render() { renderCard(); renderPop(); }

    function load(force) {
      if (force) L.store.invalidate('projects');
      return L.store.projects(force).then(function (d) {
        D.projects = (d && d.projects) || (Array.isArray(d) ? d : []);
        D.error = null;
        render();
        refreshRunning();
        if (S.games) renderGames();   // git criteria use project data
      }).catch(function (err) { D.error = err; render(); });
    }
    function refreshRunning() {
      if (!D.projects) return Promise.resolve();
      var targets = pool().filter(function (p) { return p.canRun && p.run && (p.run.port || p.run.kind === 'npm' || p.run.kind === 'electron'); }).slice(0, 24);
      return Promise.all(targets.map(function (p) {
        return api('/api/projects/' + encodeURIComponent(p.id) + '/status', { silent: true })
          .then(function (s) { D.running[p.id] = s || {}; }).catch(function () {});
      })).then(render);
    }
    function find(id) { return byId(D.projects, id); }
    function saveSettings(p, patch, okMsg) {
      return api('/api/projects/' + encodeURIComponent(p.id) + '/settings', { body: patch, errorPrefix: p.name }).then(function () {
        if (okMsg) L.toast(okMsg, 'ok');
        return load(true);
      });
    }
    function act(p, a, btn) {
      var labels = { run: 'Starting ' + p.name, stop: 'Stopped ' + p.name, vscode: 'VS Code opened', terminal: 'Terminal opened', folder: 'Folder opened', 'open-url': 'Opened ' + p.name };
      return L.launch.project(p.id, a, btn).then(function (r) {
        L.toast(labels[a] || 'Done', 'ok');
        if (a === 'run' || a === 'stop') setTimeout(refreshRunning, a === 'run' ? 2500 : 600);
        return r;
      }).catch(function () {});
    }
    function moreMenu(p, anchor) {
      var url = (p.run && p.run.url) || p.url;
      var items = [
        { label: 'VS Code', icon: 'code', onClick: function () { act(p, 'vscode'); } },
        { label: 'Terminal', icon: 'terminal', onClick: function () { act(p, 'terminal'); } },
        { label: 'Folder', icon: 'folder', onClick: function () { act(p, 'folder'); } }
      ];
      if (url) items.push({ label: 'Open URL', icon: 'external', onClick: function () { act(p, 'open-url'); } });
      items.push('-',
        { label: p.pinned ? 'Unpin' : 'Pin to top', icon: 'pin', onClick: function () { saveSettings(p, { pinned: !p.pinned }, (p.pinned ? 'Unpinned ' : 'Pinned ') + p.name).catch(function () {}); } },
        { label: p.hidden ? 'Unhide' : 'Hide', icon: 'eye', onClick: function () { saveSettings(p, { hidden: !p.hidden }, (p.hidden ? 'Showing ' : 'Hid ') + p.name).catch(function () {}); } },
        { label: 'Edit…', icon: 'edit', onClick: function () { edit(p); } });
      L.menu(anchor, items);
    }
    function edit(p) {
      closePopover();
      var run = p.run || {};
      var m = L.modal({
        title: 'Edit ' + p.name,
        body: '<form class="gm-form" onsubmit="return false">' +
          '<label class="l-field">Name<input class="l-input" name="name" value="' + esc(p.name) + '" autofocus></label>' +
          '<label class="l-field">Run command<input class="l-input gm-mono" name="run" value="' + esc(run.command || '') + '" placeholder="e.g. npm run dev"></label>' +
          '<label class="l-field">URL<input class="l-input" name="url" value="' + esc(run.url || p.url || '') + '" placeholder="http://localhost:3000"></label>' +
          '<p class="gm-dr-note">Saved to Lumina settings. Leave a field empty to use the detected value.</p></form>',
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          { label: 'Save', kind: 'primary', onClick: function (mm) {
            var f = mm.body.querySelector('form');
            var val = function (n) { var v = f.elements[n].value.trim(); return v ? v : null; };
            var btn = mm.el.querySelector('.l-modal-foot .primary');
            L.busy(btn, saveSettings(p, { name: val('name'), run: val('run'), url: val('url') }, 'Saved ' + (val('name') || p.name))).then(function () { mm.close(); }).catch(function () {});
            return false;
          } }
        ]
      });
      m.body.querySelector('form').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); m.el.querySelector('.l-modal-foot .primary').click(); }
      });
    }
    function onClick(e) {
      var f = e.target.closest('[data-wsf]');
      if (f) { D.filter = f.dataset.wsf; lsSet('lumina-ws-filter', D.filter); render(); return; }
      if (e.target.closest('[data-ws-retry]')) { D.error = null; render(); load(true); return; }
      var all = e.target.closest('[data-ws-all]');
      if (all) { openPopover(all); return; }
      var b = e.target.closest('[data-ws]');
      if (!b) return;
      var p = find(b.closest('[data-pid]').dataset.pid);
      if (!p) return;
      var a = b.dataset.ws;
      if (a === 'more') moreMenu(p, b);
      else if (a === 'claude') act(p, 'claude', b);
      else act(p, a, b);
    }
    function onChange(e) {
      if (e.target.matches('[data-wsh]')) { D.showHidden = e.target.checked; render(); }
    }

    /* ---------- header popover ---------- */
    function onOutside(e) {
      if (!pop) return;
      if (pop.contains(e.target) || e.target.closest('.l-menu, .l-modal-overlay') || (pop._anchor && pop._anchor.contains(e.target))) return;
      closePopover();
    }
    function onPopKey(e) {
      if (e.key === 'Escape' && pop && !L.hasOpenModal() && !document.querySelector('.l-menu')) { e.preventDefault(); closePopover(); }
    }
    function position() {
      if (!pop || !pop._anchor) return;
      var r = pop._anchor.getBoundingClientRect();
      var w = Math.min(560, window.innerWidth - 16);
      pop.style.width = w + 'px';
      pop.style.top = (r.bottom + 8) + 'px';
      pop.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
    }
    function openPopover(anchor) {
      if (pop) { closePopover(); return; }
      pop = document.createElement('div');
      pop.className = 'l-card gm-pop';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', 'Workspace projects');
      pop._anchor = anchor || null;
      pop.innerHTML = '<div class="gm-pop-head">' +
          '<h2 class="l-card-title">Workspace</h2><span class="shell-spacer"></span>' +
          '<button type="button" class="l-icon-btn sm" data-pop-close aria-label="Close">' + L.icon('close', 16) + '</button>' +
        '</div>' +
        '<div class="gm-pop-tools"><label class="l-search">' + L.icon('search', 16) + '<span class="l-sr">Search projects</span><input type="search" placeholder="Search projects" autocomplete="off" value="' + esc(D.q) + '"></label>' +
          '<div class="gm-pop-filters"></div></div>' +
        '<div class="gm-pop-body"></div>';
      document.body.appendChild(pop);
      if (anchor) anchor.setAttribute('aria-expanded', 'true');
      position();
      pop.addEventListener('click', function (e) { if (e.target.closest('[data-pop-close]')) { closePopover(); return; } onClick(e); });
      pop.addEventListener('change', onChange);
      var input = pop.querySelector('input[type="search"]');
      input.addEventListener('input', function () { D.q = input.value; renderPop(); });
      document.addEventListener('mousedown', onOutside, true);
      document.addEventListener('keydown', onPopKey);
      window.addEventListener('resize', position);
      renderPop();
      input.focus();
      if (!D.projects || D.error) load(false); else refreshRunning();
    }
    function closePopover() {
      if (!pop) return;
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onPopKey);
      window.removeEventListener('resize', position);
      if (pop._anchor) { pop._anchor.setAttribute('aria-expanded', 'false'); }
      var a = pop._anchor;
      pop.remove();
      pop = null;
      if (a && document.activeElement === document.body) a.focus();
    }

    return {
      mount: function (el) {
        cardEl = el;
        el.addEventListener('click', onClick);
        el.addEventListener('change', onChange);
        renderCard();
      },
      load: load,
      refreshRunning: function () { return refreshRunning(); },
      openPopover: openPopover,
      projectForGame: function (gameId) {
        var list = D.projects || [];
        for (var i = 0; i < list.length; i++) if (list[i].category === 'game' && (list[i].gameId === gameId || list[i].id === gameId)) return list[i];
        return null;
      },
      closePopover: closePopover
    };
  })();

  /* ============================================================
     BATOCERA CARD
     ============================================================ */
  var Bat = (function () {
    var el = null, st = null, err = null, loading = false;
    var OFF_TIP = 'Turn it on with the switch on the power supply';

    function line(label, value, dot, tip) {
      return '<div class="gm-bat-line" title="' + esc(tip || label + ': ' + value) + '"><span class="l-dot ' + (dot || '') + '"></span><b>' + esc(label) + '</b><span class="gm-clip">' + esc(value) + '</span></div>';
    }
    function headHtml(extra) {
      return '<div class="gm-mhead"><h2 class="gm-mtitle" id="gm-bat-title" title="Retro station · Raspberry Pi Zero 2 W · Batocera 43.1">Batocera</h2>' + (extra || '<span class="shell-spacer"></span>') + '</div>';
    }
    function render() {
      if (!el) return;
      if (!st) {
        var body;
        if (err && err.status === 404) body = '<div class="gm-mini-empty"><b>Device status not available yet</b><span>The Batocera status service isn\'t set up on this server.</span></div>';
        else if (err) body = '<div class="gm-mini-empty"><b>Couldn\'t reach the status service</b><span>' + esc(err.message) + '</span><button type="button" class="l-btn sm" data-bat="retry">' + L.icon('refresh', 14) + 'Try again</button></div>';
        else body = '<div class="gm-bat-grid"><span class="l-skeleton gm-sk-sub"></span><span class="l-skeleton gm-sk-sub"></span><span class="l-skeleton gm-sk-sub"></span><span class="l-skeleton gm-sk-sub"></span></div>';
        el.innerHTML = headHtml() + body;
        return;
      }
      var state = st.state === 'ok' || st.state === 'warn' ? st.state : 'off';
      var pill = state === 'ok' ? 'Online' : state === 'warn' ? (st.ssh ? 'SSH only' : 'Claude only') : 'Off';
      var pillTip = state === 'ok' ? 'Online · SSH + Claude' : state === 'warn' ? (st.ssh ? 'SSH up · no Claude session' : 'Claude open · SSH unreachable') : 'Off';
      if (st.checkedAt) pillTip += ' · checked ' + L.fmt.time(st.checkedAt);
      var since = st.claudeSince ? ' · ' + L.fmt.relTime(st.claudeSince).replace(' ago', '') : '';
      var lib = st.library ? (st.library.games || 0) + ' games · ' + (st.library.systems || 0) + ' sys' : 'Unknown';
      var power = state === 'off'
        ? '<span class="gm-power-wrap" title="' + esc(OFF_TIP) + '"><button type="button" class="gm-power is-off" disabled aria-label="Batocera is off. ' + esc(OFF_TIP) + '">' + L.icon('power', 18, { stroke: 2.4 }) + '</button></span>'
        : '<button type="button" class="gm-power is-' + state + '" data-bat="power" aria-haspopup="menu" aria-label="Batocera is on. Power options: reboot or shut down" title="Power options">' + L.icon('power', 18, { stroke: 2.4 }) + '</button>';
      var noSsh = st.ssh ? '' : ' disabled title="SSH is not reachable"';
      el.innerHTML = headHtml(
          '<span class="l-pill gm-bat-pill ' + (state === 'off' ? '' : state) + '" title="' + esc(pillTip) + '"><span class="l-dot ' + (state === 'off' ? '' : state) + '"></span>' + esc(pill) + '</span>' +
          '<span class="shell-spacer"></span>' + power) +
        '<div class="gm-bat-grid">' +
          line('SSH', st.ssh ? 'Connected' : 'Not reachable', st.ssh ? 'ok' : '') +
          line('Claude', st.claudeSession ? 'Open' + since : 'No session', st.claudeSession ? 'ok' : '', st.claudeSession ? 'Claude session open in RaspberryPi' + since : 'No Claude session in RaspberryPi') +
          line('Playing', st.playing ? st.playing.name + (st.playing.system ? ' · ' + st.playing.system : '') : 'Nothing', st.playing ? 'accent' : '') +
          line('Library', lib, '') +
        '</div>' +
        '<div class="gm-bat-foot">' +
          '<button type="button" class="gm-mini claude" data-bat="claude" aria-label="Open Claude in the RaspberryPi folder" title="Claude">' + L.icon('claude', 18) + '</button>' +
          '<button type="button" class="gm-mini" data-bat="ssh"' + (noSsh || ' title="Open an SSH session"') + ' aria-label="SSH">' + L.icon('terminal', 16) + '</button>' +
          '<button type="button" class="gm-mini" data-bat="reload-games"' + (noSsh || ' title="Reload the game list"') + ' aria-label="Reload games">' + L.icon('refresh', 16) + '</button>' +
          '<button type="button" class="gm-mini" data-bat="folder" aria-label="Open the RaspberryPi folder" title="Folder">' + L.icon('folder', 16) + '</button>' +
          '<span class="gm-faint gm-bat-model">Pi Zero 2 W · Batocera</span>' +
        '</div>';
    }
    function refresh() {
      if (loading) return Promise.resolve();
      loading = true;
      return api('/api/devices/batocera/status', { silent: true })
        .then(function (d) { st = d || null; err = null; })
        .catch(function (e) { err = e; st = null; })
        .then(function () { loading = false; render(); });
    }
    function post(action, body, okMsg, btn) {
      return L.busy(btn, api('/api/devices/batocera/' + action, { body: body || {}, errorPrefix: 'Batocera' }))
        .then(function () { if (okMsg) L.toast(okMsg, 'ok'); }).catch(function () {});
    }
    function power(btn) {
      L.menu(btn, [
        { label: 'Reboot…', icon: 'refresh', onClick: function () {
          L.confirm('Reboot the Batocera retro station? Any running game will close.', { okLabel: 'Reboot', danger: true, title: 'Reboot Batocera' }).then(function (ok) {
            if (ok) post('reboot', { confirm: true }, 'Batocera is rebooting').then(function () { setTimeout(refresh, 5000); });
          });
        } },
        { label: 'Shut down…', icon: 'power', danger: true, onClick: function () {
          L.confirm('Shut down the Batocera retro station? You\'ll need the switch on the power supply to turn it back on.', { okLabel: 'Shut down', danger: true, title: 'Shut down Batocera' }).then(function (ok) {
            if (ok) post('shutdown', { confirm: true }, 'Batocera is shutting down').then(function () { setTimeout(refresh, 5000); });
          });
        } }
      ]);
    }
    function onClick(e) {
      var b = e.target.closest('[data-bat]');
      if (!b || b.disabled) return;
      var a = b.dataset.bat;
      if (a === 'retry') { err = null; render(); refresh(); }
      else if (a === 'power') power(b);
      else if (a === 'claude') post('claude', {}, 'Claude is opening in RaspberryPi', b);
      else if (a === 'ssh') post('ssh', {}, 'SSH session opened', b);
      else if (a === 'folder') post('folder', {}, 'Folder opened', b);
      else if (a === 'reload-games') {
        L.confirm('Reload the game list on Batocera? EmulationStation restarts and any running game closes.', { okLabel: 'Reload games', title: 'Reload games' }).then(function (ok) {
          if (ok) post('reload-games', {}, 'Batocera is reloading its game list', b);
        });
      }
    }
    return {
      mount: function (node) { el = node; el.addEventListener('click', onClick); render(); },
      refresh: refresh
    };
  })();

  /* ============================================================
     DOCK BESIDE — iframes of other tabs in a resizable right panel
     ============================================================ */
  var Side = (function () {
    var slots = [];
    function save() { lsSet('lumina-dock-slots', slots); }
    function label(id) { var m = byId(DOCK_MODES, id); return m ? m.label : id; }
    function render() {
      var side = els.side;
      if (!side) return;
      side.hidden = !slots.length;
      root.classList.toggle('has-side', !!slots.length);
      if (!slots.length) { side.innerHTML = ''; return; }
      var w = lsGet('lumina-dock-width', null);
      if (w) side.style.width = Math.max(320, Math.min(window.innerWidth * 0.65, w)) + 'px';
      // Keep existing iframes alive: only (re)build when the slot set changed
      var have = Array.prototype.map.call(side.querySelectorAll('.gm-slot'), function (s) { return s.dataset.mode; }).join(',');
      if (have === slots.join(',')) return;
      side.innerHTML = '<div class="gm-side-grip" data-side="grip" role="separator" aria-orientation="vertical" aria-label="Resize docked panel" title="Drag to resize"></div>' +
        slots.map(function (m) {
          return '<div class="gm-slot" data-mode="' + esc(m) + '">' +
            '<div class="gm-slot-head"><span class="l-label">' + esc(label(m)) + '</span><span class="shell-spacer"></span>' +
            '<button type="button" class="l-icon-btn sm" data-side="pop" data-mode="' + esc(m) + '" aria-label="Open ' + esc(label(m)) + ' in a new window" title="Pop out">' + L.icon('external', 14) + '</button>' +
            '<button type="button" class="l-icon-btn sm" data-side="close" data-mode="' + esc(m) + '" aria-label="Close ' + esc(label(m)) + '" title="Close">' + L.icon('close', 14) + '</button></div>' +
            '<iframe src="lumina%20dashboard.html?detach=' + encodeURIComponent(m) + '&amp;docked=true" title="' + esc(label(m)) + '"></iframe></div>';
        }).join('') +
        (slots.length < MAX_SLOTS ? '<button type="button" class="l-btn sm ghost gm-side-add" data-side="add">' + L.icon('plus', 14) + 'Add a tab</button>' : '');
    }
    function add(mode) {
      if (!byId(DOCK_MODES, mode)) return false;
      if (slots.indexOf(mode) >= 0) return true;
      if (slots.length >= MAX_SLOTS) { L.toast('Up to ' + MAX_SLOTS + ' tabs can be docked', 'warn'); return false; }
      slots.push(mode);
      save();
      render();
      return true;
    }
    function remove(mode) { slots = slots.filter(function (m) { return m !== mode; }); save(); render(); }
    function pick(anchor) {
      var items = DOCK_MODES.filter(function (m) { return slots.indexOf(m.id) < 0; }).map(function (m) {
        return { label: m.label, onClick: function () { add(m.id); } };
      });
      if (!items.length || slots.length >= MAX_SLOTS) items = [{ label: slots.length >= MAX_SLOTS ? 'Dock is full (' + MAX_SLOTS + ' tabs)' : 'All tabs docked', disabled: true }];
      L.menu(anchor, items);
    }
    function grip(e) {
      e.preventDefault();
      var side = els.side, startX = e.clientX, startW = side.offsetWidth;
      side.classList.add('is-resizing');
      function mv(ev) { side.style.width = Math.max(320, Math.min(window.innerWidth * 0.65, startW + startX - ev.clientX)) + 'px'; }
      function up() {
        side.classList.remove('is-resizing');
        lsSet('lumina-dock-width', side.offsetWidth);
        document.removeEventListener('mousemove', mv);
        document.removeEventListener('mouseup', up);
      }
      document.addEventListener('mousemove', mv);
      document.addEventListener('mouseup', up);
    }
    return {
      restore: function () {
        slots = (lsGet('lumina-dock-slots', []) || []).filter(function (m) { return byId(DOCK_MODES, m); }).slice(0, MAX_SLOTS);
        els.side.addEventListener('click', function (e) {
          var b = e.target.closest('[data-side]');
          if (!b) return;
          var a = b.dataset.side;
          if (a === 'close') remove(b.dataset.mode);
          else if (a === 'pop') { var m = b.dataset.mode; remove(m); window.open('lumina%20dashboard.html?detach=' + encodeURIComponent(m), 'lumina-detach-' + m, 'width=1280,height=860'); }
          else if (a === 'add') pick(b);
        });
        els.side.addEventListener('mousedown', function (e) { if (e.target.closest('[data-side="grip"]')) grip(e); });
        render();
      },
      add: add,
      pick: pick
    };
  })();

  /* ============================================================
     GLOBALS
     ============================================================ */
  window.GamesTab = { init: init, onShow: onShow, onHide: onHide };
  window.WorkspaceDock = { openPopover: function (anchor) { Dock.openPopover(anchor); } };
  // Used by the shell's "Dock beside Games" tab menu
  window.luminaDockTab = function (mode) {
    if (L.isDetached) return false;
    if (L.tabs.current() !== TAB) L.tabs.show(TAB);
    return root ? Side.add(mode) : false;
  };
})();
