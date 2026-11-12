/* ============================================================
   js/tabs/games-tab.js — Games tab (formerly the inline "Lumina"
   tab in lumina dashboard.html). Renders into #mode-games.
   ============================================================ */
window.GamesTab = (function () {
  var MARKUP = '<div id="summaryBar">\n  <div class="stat-box"><div class="sv" id="sP">—</div><div class="sl">Projects</div></div>\n  <div class="stat-box"><div class="sv" id="sC">—</div><div class="sl">Avg Completion</div></div>\n  <div class="stat-box"><div class="sv" id="sF">—</div><div class="sl">Full Compliance</div></div>\n  <div class="stat-box"><div class="sv" id="sM">—</div><div class="sl">Missing Files</div></div>\n</div>\n\n<div class="toolbar">\n  <input type="text" id="searchInput" placeholder="Search games...">\n  <span class="chip" data-filter="engine" data-value="godot">Godot</span>\n  <span class="chip" data-filter="engine" data-value="html">HTML5</span>\n  <span class="chip-sep"></span>\n  <span class="chip" data-filter="genre" data-value="2d">2D</span>\n  <span class="chip" data-filter="genre" data-value="3d">3D</span>\n  <span class="chip" data-filter="genre" data-value="rpg">RPG</span>\n  <span class="chip" data-filter="genre" data-value="action">Action</span>\n  <span class="chip" data-filter="genre" data-value="platformer">Platformer</span>\n  <span class="chip-sep"></span>\n  <span class="chip" data-filter="compliance" data-value="full">Full (8/8)</span>\n  <span class="chip" data-filter="compliance" data-value="gaps">Has Gaps</span>\n  <span class="game-count" id="gameCount"></span>\n  <span class="toolbar-spacer"></span>\n  <div class="group-toggles">\n    <span class="gt-label">Columns</span>\n    <div class="gtog gtog-core" data-group="core" title="Core">C</div>\n    <div class="gtog gtog-feat off" data-group="feat" title="Features">F</div>\n    <div class="gtog gtog-prog off" data-group="prog" title="Progress">G</div>\n    <div class="gtog gtog-comp off" data-group="comp" title="Compliance">P</div>\n    <div class="gtog gtog-cat off" data-group="cat" title="Categories">K</div>\n    <div class="gtog gtog-track" data-group="track" title="Tracking">T</div>\n  </div>\n  <button id="matrixBtn" class="btn-matrix">Package Matrix</button>\n  <button id="runAllBtn">Run All Tests</button>\n  <button id="refreshBtn" class="primary">Refresh</button>\n  <button id="dockToggleBtn" class="dock-toggle" title="Toggle dock panel">\n    <svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1" y="1" width="12" height="12" rx="1.5"/><line x1="8.5" y1="1" x2="8.5" y2="13"/><line x1="8.5" y1="5" x2="13" y2="5"/></svg>\n    Dock\n  </button>\n</div>\n\n<div class="matrix-section" id="matrixSection">\n  <div id="matrixContent"></div>\n</div>\n\n<div class="dock-layout">\n<div class="dock-main">\n<div class="table-wrap">\n  <table>\n    <thead>\n      <tr>\n        <th colspan="6"></th>\n        <th class="gc core-col" colspan="6">Core</th>\n        <th class="gf feat-col" colspan="6">Features</th>\n        <th class="gm prog-col" colspan="3" style="color:#e879f9;border-color:rgba(232,121,249,0.3)">Progress</th>\n        <th class="gp comp-col" colspan="5">Compliance</th>\n        <th class="gk cat-col" colspan="5">Categories</th>\n        <th class="gt track-col" colspan="4">Tracking</th>\n      </tr>\n      <tr id="sortRow">\n        <th data-sort="index" style="width:26px">#</th>\n        <th style="width:28px"></th>\n        <th style="width:26px"></th>\n        <th style="width:36px"></th>\n        <th data-sort="name" class="al" style="width:180px">Game <span class="sa"></span></th>\n        <th data-sort="lastUpdated" style="width:90px">Updated <span class="sa"></span></th>\n        <th data-sort="engine" class="core-col" style="width:70px">Engine <span class="sa"></span></th>\n        <th data-sort="phase" class="core-col" style="width:65px">Phase <span class="sa"></span></th>\n        <th data-sort="subphase" class="core-col" style="width:52px">Sub#</th>\n        <th data-sort="completion" class="core-col" style="width:72px">Comp% <span class="sa"></span></th>\n        <th data-sort="status" class="core-col" style="width:46px">Status</th>\n        <th class="al core-col" style="width:80px">Next Step</th>\n        <th data-sort="controllerSupport" class="feat-col" style="width:42px">Ctrl</th>\n        <th data-sort="firstVisualUpgrade" class="feat-col" style="width:42px">Visual</th>\n        <th data-sort="achievements" class="feat-col" style="width:42px">Achv.</th>\n        <th data-sort="testingScripts" class="feat-col" style="width:42px">Tests</th>\n        <th data-sort="documentationComplete" class="feat-col" style="width:42px">Docs</th>\n        <th class="feat-col" style="width:46px">Assets</th>\n        <th class="al prog-col" style="width:130px">Goal</th>\n        <th class="al prog-col" style="width:120px">Task</th>\n        <th data-sort="workMode" class="prog-col" style="width:58px">Mode</th>\n        <th data-sort="complianceScore" class="comp-col" style="width:46px">Score <span class="sa"></span></th>\n        <th class="comp-col" style="width:40px">CL</th>\n        <th class="comp-col" style="width:40px">Dir</th>\n        <th class="comp-col" style="width:40px">Test</th>\n        <th class="comp-col" style="width:40px">Stat</th>\n        <th class="cat-col" style="width:48px">Gfx</th>\n        <th class="cat-col" style="width:48px">Play</th>\n        <th class="cat-col" style="width:48px">Menu</th>\n        <th class="cat-col" style="width:48px">Ctrl</th>\n        <th class="cat-col" style="width:48px">Music</th>\n        <th data-sort="lastEditFile" class="al track-col" style="width:110px">Last Edit <span class="sa"></span></th>\n        <th class="al track-col" style="width:160px">Last Change</th>\n        <th data-sort="lastGameplay" class="track-col" style="width:80px">Gameplay</th>\n        <th data-sort="lastArt" class="track-col" style="width:80px">Art</th>\n      </tr>\n    </thead>\n    <tbody id="tBody">\n      <tr><td colspan="35" class="loading">Loading game data...</td></tr>\n    </tbody>\n  </table>\n</div>\n</div><!-- /dock-main -->\n\n<div id="dockPanel" class="dock-panel">\n  <div class="dock-resize-handle" id="dockResizeHandle"></div>\n  <div class="dock-slot" id="dockSlot0">\n    <div class="dock-slot-empty"><button class="dock-add-btn" data-slot="0">+ Add Module</button></div>\n  </div>\n</div>\n</div><!-- /dock-layout -->\n\n<div id="toast"></div>\n\n<div class="modal-overlay" id="pkgModal">\n  <div class="modal-box">\n    <div class="modal-header">\n      <h3 id="pkgModalTitle">Manage Packages</h3>\n      <button class="modal-close" id="pkgModalClose">&times;</button>\n    </div>\n    <div class="modal-body" id="pkgModalBody"></div>\n    <div class="modal-footer">\n      <button id="pkgModalCancel">Cancel</button>\n      <button class="modal-save" id="pkgModalSave">Save Changes</button>\n    </div>\n  </div>\n</div>';

  function init(el) {
    el.innerHTML = MARKUP;
    run();
  }

  function run() {
(function() {
  var allGames = [];
  var allPackages = [];
  var sortCol = 'lastUpdated';
  var sortDir = 'desc';
  var expandedId = null;
  var activeFilters = { engine: {}, compliance: {}, genre: {} };
  var searchTimer = null;
  var pkgModalGameId = null;
  var pkgModalSelected = [];

  var tbody = document.getElementById('tBody');
  var searchInput = document.getElementById('searchInput');
  var gcEl = document.getElementById('gameCount');

  /* ---- Data ---- */
  function loadData() {
    return fetch('/api/games').then(function(r) {
      console.log('[Dashboard] API response status:', r.status);
      if (!r.ok) { console.error('[Dashboard] API not ok'); return []; }
      return r.json();
    }).then(function(data) {
      console.log('[Dashboard] Loaded', data.length, 'games');
      return data;
    }).catch(function(err) {
      console.error('[Dashboard] Fetch failed:', err);
      tbody.innerHTML = '<tr><td colspan="35" style="text-align:center;padding:2rem;color:var(--red)">Failed to load games. Is the server running on this port?</td></tr>';
      return [];
    });
  }

  function loadPackages() {
    return fetch('/api/assets/packages').then(function(r) {
      if (!r.ok) return [];
      return r.json();
    }).then(function(data) {
      return (data && data.packages) || [];
    }).catch(function() { return []; });
  }

  /* ---- Summary ---- */
  function renderSummary(games) {
    var tc = 0, fc = 0, tm = 0;
    games.forEach(function(g) {
      tc += (g.completion || 0);
      if (g.dashboard && g.dashboard.compliance) {
        if (g.dashboard.compliance.complianceScore === 8) fc++;
        tm += g.dashboard.compliance.missingFiles.length;
      }
    });
    document.getElementById('sP').textContent = games.length;
    document.getElementById('sC').textContent = (games.length ? Math.round(tc / games.length) : 0) + '%';
    document.getElementById('sF').textContent = fc;
    document.getElementById('sM').textContent = tm;
  }

  /* ---- Render helpers ---- */
  function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  function triIcon(v) {
    if (v === 'complete') return '<span class="ic">\u2714</span>';
    if (v === 'partial') return '<span class="ip">\u25CF</span>';
    if (v === 'missing') return '<span class="im">\u2716</span>';
    return '<span class="iu">\u2014</span>';
  }

  function boolIcon(v) {
    return v ? '<span class="ic">\u2714</span>' : '<span class="im">\u2716</span>';
  }

  function compClr(p) {
    if (p < 25) return 'var(--red)';
    if (p < 50) return 'var(--orange)';
    if (p < 75) return 'var(--yellow)';
    return 'var(--green)';
  }

  function compBar(p) {
    var v = Math.max(0, Math.min(100, p));
    return '<div class="cb"><div class="cbar"><div class="cfill" style="width:' + v + '%;background:' + compClr(p) + '"></div></div><span class="ctxt">' + p + '%</span></div>';
  }

  function catCell(v) {
    if (v === null || v === undefined) return '<span class="iu">\u2014</span>';
    return '<div class="kbar"><div class="kfill" style="width:' + v + '%;background:' + compClr(v) + '"></div></div>' + v + '%';
  }

  function cBadge(s, t) {
    var c = s >= 7 ? 'badge-g' : s >= 5 ? 'badge-y' : 'badge-r';
    return '<span class="badge ' + c + '">' + s + '/' + t + '</span>';
  }

  function daysAgo(d) {
    if (d === null || d === undefined) return '<span class="iu">\u2014</span>';
    var c = d <= 7 ? 'dg' : d <= 30 ? 'dy' : 'dr';
    return '<span class="' + c + '">' + d + 'd</span>';
  }

  function fmtTimestamp(iso) {
    if (!iso) return '<span class="iu">\u2014</span>';
    var d = new Date(iso);
    var now = Date.now();
    var diffMs = now - d.getTime();
    var days = Math.floor(diffMs / 86400000);
    var c = days <= 7 ? 'dg' : days <= 30 ? 'dy' : 'dr';
    var totalMin = Math.floor(diffMs / 60000);
    var label;
    if (totalMin < 1) {
      label = 'just now';
    } else if (totalMin < 60) {
      label = totalMin + 'm';
    } else if (days < 1) {
      var h = Math.floor(totalMin / 60);
      var m = totalMin % 60;
      label = m > 0 ? h + 'h ' + m + 'm' : h + 'h';
    } else if (days < 30) {
      var leftoverH = Math.floor((totalMin % 1440) / 60);
      label = leftoverH > 0 ? days + 'd ' + leftoverH + 'h' : days + 'd';
    } else {
      label = days + 'd';
    }
    var mo = d.getMonth() + 1;
    var dy = d.getDate();
    var hr = d.getHours();
    var mn = String(d.getMinutes()).padStart(2, '0');
    var ampm = hr >= 12 ? 'pm' : 'am';
    var hr12 = hr % 12 || 12;
    var absolute = mo + '/' + dy + ' ' + hr12 + ':' + mn + ampm;
    return '<span class="' + c + '" title="' + absolute + '">' + label + '</span>';
  }

  function fmtEditFile(f) {
    if (!f) return '<span class="iu">\u2014</span>';
    var name = f.indexOf('/') !== -1 ? f.substring(f.lastIndexOf('/') + 1) : f;
    return '<span style="font-size:0.68rem;color:var(--text-dim)" title="' + esc(f) + '">' + esc(name) + '</span>';
  }

  function fmtCommitMsg(msg) {
    if (!msg) return '<span class="iu">\u2014</span>';
    var short = msg.length > 28 ? msg.substring(0, 26) + '\u2026' : msg;
    return '<span style="font-size:0.66rem;color:var(--text-dim)" title="' + esc(msg) + '">' + esc(short) + '</span>';
  }

  function fmtDateOnly(d) {
    if (!d) return '<span class="iu">\u2014</span>';
    var dt = new Date(d);
    if (isNaN(dt.getTime())) return '<span class="iu">\u2014</span>';
    var now = Date.now();
    var days = Math.floor((now - dt.getTime()) / 86400000);
    var c = days <= 14 ? 'dg' : days <= 60 ? 'dy' : 'dr';
    var mo = dt.getMonth() + 1;
    var dy = dt.getDate();
    return '<span class="' + c + '" title="' + d + '">' + mo + '/' + dy + '</span>';
  }

  function fmtWorkMode(mode) {
    if (!mode) return '<span class="iu">\u2014</span>';
    var m = mode.toLowerCase();
    var c = m === 'in_progress' || m === 'active' ? 'dg' : m === 'feature' ? 'dy' : m === 'complete' || m === 'done' ? 'dg' : '';
    var label = mode.length > 10 ? mode.substring(0, 8) + '\u2026' : mode;
    return '<span class="' + c + '" style="font-size:0.72rem" title="' + esc(mode) + '">' + esc(label) + '</span>';
  }

  function assetBadge(g) {
    var h = (g.projectHealth && g.projectHealth.sharedAssetSync) || (g.health && g.health.sharedAssetSync);
    if (!h) return '<span class="iu">\u2014</span>';
    var s = h.synced || 0, e = h.eligible || 0;
    var c = e === 0 ? 'badge-y' : s >= e ? 'badge-g' : s > 0 ? 'badge-y' : 'badge-r';
    return '<span class="badge ' + c + '" title="' + s + ' synced / ' + e + ' eligible">' + s + '/' + e + '</span>';
  }

  function engCls(t) { return t === 'godot' ? 'eg' : t === 'unity' ? 'eu' : t === 'html' ? 'eh' : ''; }

  function phsCls(p) {
    var l = (p || '').toLowerCase();
    if (l.indexOf('concept') !== -1) return 'pc';
    if (l.indexOf('prototype') !== -1) return 'pp';
    if (l.indexOf('production') !== -1) return 'pr';
    return 'pd';
  }

  /* ---- Art helpers ---- */
  function artPlaceholderColor(name) {
    var h = 0;
    for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0x7fffffff;
    return 'hsl(' + (h % 360) + ',45%,35%)';
  }

  function artPlaceholderLetter(name) {
    return (name || '?').charAt(0).toUpperCase();
  }

  function artThumb(g) {
    var art = g.art || {};
    var color = artPlaceholderColor(g.folder || g.name);
    var letter = artPlaceholderLetter(g.name);
    var ph = '<span class="art-placeholder" style="background:' + color + '">' + letter + '</span>';
    if (!art.thumbnail) return '<div class="art-thumb-cell">' + ph + '</div>';
    return '<div class="art-thumb-cell">' +
      '<img class="art-thumb" src="/' + esc(art.thumbnail) + '" onerror="this.classList.add(\'art-hidden\');this.nextElementSibling.style.display=\'flex\'">' +
      '<span class="art-placeholder" style="background:' + color + ';display:none">' + letter + '</span></div>';
  }

  function buildArtPanel(g) {
    var art = g.art || {};
    var gallery = art.gallery || [];
    var color = artPlaceholderColor(g.folder || g.name);
    var letter = artPlaceholderLetter(g.name);

    if (gallery.length === 0) {
      return '<div class="ex-art-panel"><div class="art-placeholder-lg" style="background:' + color + '">' + letter + '</div></div>';
    }

    var h = '<div class="ex-art-panel" onmouseenter="window._pauseArt()" onmouseleave="window._resumeArt()">';
    gallery.forEach(function(src, i) {
      h += '<img src="/' + esc(src) + '" class="art-gallery-img' + (i === 0 ? ' art-active' : '') + '" onerror="this.classList.add(\'art-hidden\');this.classList.remove(\'art-active\')">';
    });
    if (gallery.length > 1) {
      h += '<div class="ex-art-counter"><span class="art-idx">1</span> / ' + gallery.length + '</div>';
      h += '<div class="ex-art-dots">';
      gallery.forEach(function(_, i) {
        h += '<div class="dot' + (i === 0 ? ' active' : '') + '"></div>';
      });
      h += '</div>';
    }
    h += '</div>';
    return h;
  }

  /* ---- Art rotation state ---- */
  var artCycleTimer = null;
  var artCycleIdx = 0;
  var artCyclePaused = false;

  function startArtCycle() {
    stopArtCycle();
    artCycleIdx = 0;
    artCyclePaused = false;
    artCycleTimer = setInterval(function() {
      if (artCyclePaused) return;
      var panel = document.querySelector('.ex-art-panel');
      if (!panel) { stopArtCycle(); return; }
      var imgs = panel.querySelectorAll('.art-gallery-img');
      if (imgs.length <= 1) return;

      // Collect visible (non-errored) images
      var visible = [];
      for (var i = 0; i < imgs.length; i++) {
        if (!imgs[i].classList.contains('art-hidden')) visible.push(i);
      }
      if (visible.length <= 1) return;

      // Find current active among visible
      var curVisIdx = -1;
      for (var j = 0; j < visible.length; j++) {
        if (imgs[visible[j]].classList.contains('art-active')) { curVisIdx = j; break; }
      }
      var nextVisIdx = (curVisIdx + 1) % visible.length;

      // Swap active
      for (var k = 0; k < imgs.length; k++) imgs[k].classList.remove('art-active');
      imgs[visible[nextVisIdx]].classList.add('art-active');

      // Update dots + counter
      var dots = panel.querySelectorAll('.dot');
      for (var d = 0; d < dots.length; d++) dots[d].classList.remove('active');
      if (dots[visible[nextVisIdx]]) dots[visible[nextVisIdx]].classList.add('active');
      var counter = panel.querySelector('.art-idx');
      if (counter) counter.textContent = visible[nextVisIdx] + 1;
    }, 4000);
  }

  function stopArtCycle() {
    if (artCycleTimer) { clearInterval(artCycleTimer); artCycleTimer = null; }
    artCycleIdx = 0;
  }

  window._pauseArt = function() { artCyclePaused = true; };
  window._resumeArt = function() { artCyclePaused = false; };

  function nextStep(g) {
    if (g.status === 'placeholder') return 'Manual launch';
    var p = (g.phase || '').toLowerCase();
    if (p.indexOf('concept') !== -1) return 'Build prototype';
    if (p.indexOf('prototype') !== -1) return 'Core mechanics';
    if ((g.completion || 0) >= 80) return 'Polish & ship';
    if ((g.completion || 0) >= 50) return 'Content pass';
    if ((g.completion || 0) >= 25) return 'Continue dev';
    return 'Early dev';
  }

  /* ---- Render table ---- */
  function renderTable(games) {
    gcEl.textContent = games.length + ' game' + (games.length !== 1 ? 's' : '');
    if (!games.length) {
      tbody.innerHTML = '<tr><td colspan="35" style="text-align:center;padding:2rem;color:var(--text-dark)">No games match your filters.</td></tr>';
      return;
    }
    var h = '';
    games.forEach(function(g, i) {
      var d = g.dashboard || {};
      var c = d.compliance || {};
      var f = d.featureFlags || {};
      var cat = d.categoryCompletion || {};
      var dt = d.dates || {};
      var ex = expandedId === g.id;

      h += '<tr data-id="' + g.id + '" class="game-row">';
      /* Always visible */
      h += '<td class="ci">' + (i + 1) + '</td>';
      h += '<td><button class="play-btn" data-game="' + g.id + '" data-name="' + esc(g.name) + '" title="Launch ' + esc(g.name) + '">\u25B6</button></td>';
      h += '<td><button class="claude-btn" data-game="' + g.id + '" title="Launch Claude Code"><svg viewBox="0 0 16 16" width="14" height="14" shape-rendering="crispEdges"><rect x="3" y="0" width="2" height="4" fill="#cc5b3e"/><rect x="11" y="0" width="2" height="4" fill="#cc5b3e"/><rect x="2" y="4" width="12" height="8" fill="#cc5b3e"/><rect x="5" y="6" width="2" height="2" fill="#fff"/><rect x="9" y="6" width="2" height="2" fill="#fff"/><rect x="3" y="12" width="3" height="2" fill="#cc5b3e"/><rect x="10" y="12" width="3" height="2" fill="#cc5b3e"/></svg></button></td>';
      h += '<td>' + artThumb(g) + '</td>';
      h += '<td class="al cn">' + esc(g.name);
      if (c.missingFiles && c.missingFiles.length > 0 && (c.complianceScore || 0) < 5) {
        h += '<span class="mpill" title="Missing: ' + esc(c.missingFiles.join(', ')) + '">' + c.missingFiles.length + ' gaps</span>';
      }
      h += '</td>';
      /* Updated (always visible) */
      h += '<td>' + fmtTimestamp(dt.lastCodeUpdate) + '</td>';
      /* Core */
      h += '<td class="core-col ' + engCls(g.engineType) + '">' + esc(g.engine) + '</td>';
      h += '<td class="core-col ' + phsCls(g.phase) + '">' + esc(g.phase) + '</td>';
      h += '<td class="core-col ci">' + (g.subphase != null ? g.subphase : '<span style="color:var(--text-dark)">\u2014</span>') + '</td>';
      h += '<td class="core-col">' + compBar(g.completion || 0) + '</td>';
      h += '<td class="core-col"><span class="sa-' + g.status + '">' + esc(g.status) + '</span></td>';
      h += '<td class="al core-col" style="font-size:0.68rem;color:var(--text-dim)">' + nextStep(g) + '</td>';
      /* Features */
      h += '<td class="feat-col">' + triIcon(f.controllerSupport) + '</td>';
      h += '<td class="feat-col">' + triIcon(f.firstVisualUpgrade) + '</td>';
      h += '<td class="feat-col">' + triIcon(f.achievements) + '</td>';
      h += '<td class="feat-col">' + triIcon(f.testingScripts) + '</td>';
      h += '<td class="feat-col">' + triIcon(f.documentationComplete) + '</td>';
      h += '<td class="feat-col">' + assetBadge(g) + '</td>';
      /* Progress */
      h += '<td class="al prog-col" style="font-size:0.68rem;color:var(--text-dim);max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(g.currentGoal || '') + '">' + esc(g.currentGoal || '\u2014') + '</td>';
      h += '<td class="al prog-col" style="font-size:0.68rem;color:var(--text-dim);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(g.currentTask || '') + '">' + esc(g.currentTask || '\u2014') + '</td>';
      h += '<td class="prog-col">' + fmtWorkMode(g.workMode) + '</td>';
      /* Compliance */
      h += '<td class="comp-col">' + cBadge(c.complianceScore || 0, c.complianceTotal || 8) + '</td>';
      h += '<td class="comp-col">' + boolIcon(c.hasClaudeMd) + '</td>';
      h += '<td class="comp-col">' + boolIcon(c.hasGameDirection) + '</td>';
      h += '<td class="comp-col">' + boolIcon(c.hasTestPlan) + '</td>';
      h += '<td class="comp-col">' + boolIcon(c.hasStatusHtml) + '</td>';
      /* Categories */
      h += '<td class="cat-col">' + catCell(cat.graphics) + '</td>';
      h += '<td class="cat-col">' + catCell(cat.gameplay) + '</td>';
      h += '<td class="cat-col">' + catCell(cat.menus) + '</td>';
      h += '<td class="cat-col">' + catCell(cat.controls) + '</td>';
      h += '<td class="cat-col">' + catCell(cat.music) + '</td>';
      /* Tracking */
      h += '<td class="al track-col">' + fmtEditFile(dt.lastCodeFile) + '</td>';
      h += '<td class="al track-col">' + fmtCommitMsg(dt.lastCommitMsg) + '</td>';
      h += '<td class="track-col">' + fmtDateOnly(dt.lastGameplayUpdate) + '</td>';
      h += '<td class="track-col">' + fmtDateOnly(dt.lastArtUpdate) + '</td>';
      h += '</tr>';

      if (ex) h += buildExpand(g);
    });
    tbody.innerHTML = h;
  }

  /* ---- Expand row ---- */
  function buildExpand(g) {
    var d = g.dashboard || {};
    var c = d.compliance || {};
    var ms = g.milestones || {};
    var tech = g.tech || {};
    var ts = g.testingStatus || {};

    var h = '<tr class="expand-row"><td colspan="35"><div class="ex-content">';

    /* Art panel */
    h += buildArtPanel(g);

    /* Info grid */
    h += '<div class="ex-info-grid">';

    /* Left: compliance grid */
    h += '<div class="ex-section"><h4>File Compliance (' + (c.complianceScore || 0) + '/8)</h4><div class="ex-grid">';
    var files = [
      ['CLAUDE.md', c.hasClaudeMd], ['game_direction.md', c.hasGameDirection],
      ['test_plan.md', c.hasTestPlan], ['status.html', c.hasStatusHtml],
      ['game.config.json', c.hasGameConfig], ['project_status.json', c.hasProjectStatus],
      ['achievements.json', c.hasAchievements], ['achievements_integration.md', c.hasAchievementsIntegration]
    ];
    files.forEach(function(f) { h += '<div class="ex-item">' + boolIcon(f[1]) + ' ' + esc(f[0]) + '</div>'; });
    h += '</div></div>';

    /* Center: milestones */
    h += '<div class="ex-section"><h4>Milestones</h4>';
    var mlist = [
      ['First Graphics Pass', ms.firstGraphicsPass],
      ['Controller Integration', ms.controllerIntegration],
      ['Core Gameplay Loop', ms.coreGameplayLoop],
      ['Vertical Slice', ms.verticalSlice],
      ['Content Complete', ms.contentComplete],
      ['Production Ready', ms.productionReady]
    ];
    mlist.forEach(function(m) { h += '<div class="ex-item">' + boolIcon(!!m[1]) + ' ' + esc(m[0]) + '</div>'; });
    h += '</div>';

    /* Right: tech + tests */
    h += '<div class="ex-section"><h4>Tech Stack</h4>';
    if (tech.engine) h += '<div class="ex-item">Engine: ' + esc(tech.engine + ' ' + (tech.engineVersion || '')) + '</div>';
    if (tech.languages && tech.languages.length) h += '<div class="ex-item">Languages: ' + esc(tech.languages.join(', ')) + '</div>';
    if (tech.graphicsType) h += '<div class="ex-item">Graphics: ' + esc(tech.graphicsType) + '</div>';
    h += '<h4 style="margin-top:0.6rem">Testing</h4>';
    if (ts.status) h += '<div class="ex-item">Status: ' + esc(ts.status) + '</div>';
    if (ts.notes) h += '<div class="ex-item" style="white-space:normal">' + esc(ts.notes) + '</div>';
    h += '<div id="tr-' + g.id + '"></div>';
    h += '</div>';

    /* Recent Changes (4th column) */
    var dt = d.dates || {};
    var commits = dt.recentCommits || [];
    h += '<div class="ex-section"><h4>Recent Changes</h4>';
    if (commits.length > 0) {
      commits.forEach(function(cm) {
        var cDate = '';
        if (cm.date) {
          var dd = new Date(cm.date);
          var cmo = dd.getMonth() + 1;
          var cdy = dd.getDate();
          var chr = dd.getHours();
          var cmn = String(dd.getMinutes()).padStart(2, '0');
          var campm = chr >= 12 ? 'pm' : 'am';
          var chr12 = chr % 12 || 12;
          cDate = cmo + '/' + cdy + ' ' + chr12 + ':' + cmn + campm;
        }
        h += '<div style="display:flex;gap:0.5rem;align-items:baseline;padding:0.15rem 0;font-size:0.7rem;border-bottom:1px solid rgba(42,37,69,0.5)">';
        h += '<span style="color:var(--text-dark);flex-shrink:0;min-width:80px;font-size:0.65rem">' + esc(cDate) + '</span>';
        h += '<span style="color:var(--text);white-space:normal">' + esc(cm.message) + '</span>';
        h += '</div>';
      });
    } else {
      h += '<div class="ex-item">No git history</div>';
    }
    h += '</div>';

    /* 5th column: Shared Assets */
    h += '<div class="ex-section"><h4>Shared Assets</h4>';
    var gamePkgs = g.sharedAssetPackages || [];
    if (gamePkgs.length > 0 && allPackages.length > 0) {
      gamePkgs.forEach(function(pid) {
        var pkg = null;
        for (var pi = 0; pi < allPackages.length; pi++) {
          if (allPackages[pi].id === pid) { pkg = allPackages[pi]; break; }
        }
        if (pkg) {
          h += '<span class="pkg-badge">' + esc(pkg.name) + '<span class="pkg-count">(' + pkg.assetCount + ')</span></span>';
        } else {
          h += '<span class="pkg-badge" style="opacity:0.5">' + esc(pid) + ' <span class="pkg-count">(missing)</span></span>';
        }
      });
    } else if (gamePkgs.length > 0) {
      gamePkgs.forEach(function(pid) {
        h += '<span class="pkg-badge" style="opacity:0.5">' + esc(pid) + '</span>';
      });
    } else {
      h += '<div class="ex-item">No packages subscribed</div>';
    }
    h += '</div>';

    h += '</div>'; /* end ex-info-grid */
    h += '</div>'; /* end ex-content */

    /* Actions */
    h += '<div class="ex-actions">';
    if (g.files && g.files.claudeMd) h += '<a href="/api/file?path=' + encodeURIComponent(g.files.claudeMd) + '" target="_blank">View CLAUDE.md</a>';
    if (g.files && g.files.gameDirection) h += '<a href="/api/file?path=' + encodeURIComponent(g.files.gameDirection) + '" target="_blank">View Direction</a>';
    if (g.hasTestRunner) h += '<button class="btn-t" onclick="event.stopPropagation();window._runTest(\'' + g.id + '\')">Run Tests</button>';
    h += '<button class="btn-pkg" onclick="event.stopPropagation();window._openPkgModal(\'' + g.id + '\')">Manage Packages</button>';
    h += '<button class="btn-claude" onclick="event.stopPropagation();launchClaude(\'' + g.id + '\')" title="Launch Claude Code with --dangerously-skip-permissions">Claude Code</button>';
    h += '<button class="btn-action" onclick="event.stopPropagation();fetch(\'/api/open-terminal/\'+encodeURIComponent(\'' + esc(g.folder) + '\'),{method:\'POST\'})" title="Open Terminal">&gt;_ Terminal</button>';
    h += '<button class="btn-action" onclick="event.stopPropagation();fetch(\'/api/open-vscode/\'+encodeURIComponent(\'' + esc(g.folder) + '\'),{method:\'POST\'})" title="Open VS Code">{} VS Code</button>';
    h += '<button class="btn-action" onclick="event.stopPropagation();fetch(\'/api/open-folder/\'+encodeURIComponent(\'' + esc(g.folder) + '\'),{method:\'POST\'})" title="Open Folder">\uD83D\uDCC2 Folder</button>';
    h += '<button class="btn-action btn-pin" onclick="event.stopPropagation();window.luminaPinGame(\'' + g.id + '\',\'' + esc(g.name).replace(/'/g, "\\'") + '\',' + (g.completion || 0) + ')" title="Pin to tray">\u2606 Pin</button>';
    h += '<span class="ex-folder">' + esc(g.folder) + '/</span>';
    h += '</div>';

    h += '</td></tr>';
    return h;
  }

  /* ---- Sorting ---- */
  function sortVal(g, col) {
    var d = g.dashboard || {};
    switch (col) {
      case 'index': return 0;
      case 'name': return (g.name || '').toLowerCase();
      case 'engine': return (g.engine || '').toLowerCase();
      case 'phase': return (g.phase || '').toLowerCase();
      case 'completion': return g.completion || 0;
      case 'status': return g.status || '';
      case 'complianceScore': return d.compliance ? d.compliance.complianceScore : 0;
      case 'lastUpdated': return d.dates && d.dates.lastCodeUpdate ? d.dates.lastCodeUpdate : '';
      case 'subphase': return g.subphase != null ? g.subphase : -1;
      case 'workMode': return (g.workMode || '').toLowerCase();
      case 'lastGameplay': return d.dates && d.dates.lastGameplayUpdate ? d.dates.lastGameplayUpdate : '';
      case 'lastArt': return d.dates && d.dates.lastArtUpdate ? d.dates.lastArtUpdate : '';
      case 'lastEditFile': return d.dates && d.dates.lastCodeFile ? d.dates.lastCodeFile.toLowerCase() : 'zzz';
      case 'controllerSupport':
      case 'firstVisualUpgrade':
      case 'achievements':
      case 'testingScripts':
      case 'documentationComplete':
        var ff = d.featureFlags || {};
        var v = ff[col] || 'unknown';
        return v === 'complete' ? 0 : v === 'partial' ? 1 : v === 'missing' ? 2 : 3;
      default: return 0;
    }
  }

  function doSort(games) {
    if (sortCol === 'index') return games;
    var dir = sortDir === 'asc' ? 1 : -1;
    return games.slice().sort(function(a, b) {
      var va = sortVal(a, sortCol), vb = sortVal(b, sortCol);
      if (typeof va === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
  }

  /* ---- Filtering ---- */
  function matchesGenreFilter(g, key) {
    var combined = ((g.genre || '') + ' ' + (g.tags || []).join(' ')).toLowerCase();
    switch (key) {
      case '2d': return combined.indexOf('2d') !== -1 || combined.indexOf('platformer') !== -1 || combined.indexOf('side-scroll') !== -1;
      case '3d': return combined.indexOf('3d') !== -1;
      case 'rpg': return combined.indexOf('rpg') !== -1;
      case 'action': return combined.indexOf('action') !== -1 || combined.indexOf('fighter') !== -1 || combined.indexOf('combat') !== -1;
      case 'platformer': return combined.indexOf('platformer') !== -1 || combined.indexOf('platform') !== -1;
      default: return true;
    }
  }

  function doFilter(games) {
    var q = searchInput.value.toLowerCase().trim();
    var ef = Object.keys(activeFilters.engine).filter(function(k) { return activeFilters.engine[k]; });
    var cf = Object.keys(activeFilters.compliance).filter(function(k) { return activeFilters.compliance[k]; });
    var gf = Object.keys(activeFilters.genre).filter(function(k) { return activeFilters.genre[k]; });

    return games.filter(function(g) {
      if (q) {
        var hay = [g.name, g.folder, g.engine, g.genre, g.phase].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      if (ef.length > 0 && ef.indexOf(g.engineType) === -1) return false;
      if (gf.length > 0) {
        var genreMatch = false;
        for (var gi = 0; gi < gf.length; gi++) {
          if (matchesGenreFilter(g, gf[gi])) { genreMatch = true; break; }
        }
        if (!genreMatch) return false;
      }
      if (cf.length > 0) {
        var cs = g.dashboard && g.dashboard.compliance ? g.dashboard.compliance.complianceScore : 0;
        var ct = g.dashboard && g.dashboard.compliance ? g.dashboard.compliance.complianceTotal : 8;
        var match = false;
        for (var i = 0; i < cf.length; i++) {
          if (cf[i] === 'full' && cs === ct) match = true;
          if (cf[i] === 'gaps' && cs < ct) match = true;
        }
        if (!match) return false;
      }
      return true;
    });
  }

  /* ---- Central render ---- */
  function filterAndRender() {
    stopArtCycle();
    var filtered = doFilter(allGames);
    var sorted = doSort(filtered);
    renderSummary(allGames);
    renderTable(sorted);
    if (expandedId) startArtCycle();
  }

  /* ---- Row click → expand/collapse (skip play/claude buttons) ---- */
  tbody.addEventListener('click', function(e) {
    var btn = e.target.closest('.play-btn');
    if (btn) {
      e.stopPropagation();
      window._launchGame(btn.getAttribute('data-game'), btn.getAttribute('data-name'));
      return;
    }
    var cbtn = e.target.closest('.claude-btn');
    if (cbtn) {
      e.stopPropagation();
      launchClaude(cbtn.getAttribute('data-game'));
      return;
    }
    var row = e.target.closest('tr.game-row');
    if (!row) return;
    var id = row.getAttribute('data-id');
    if (id) {
      expandedId = (expandedId === id) ? null : id;
      filterAndRender();
    }
  });

  /* ---- Sort header click ---- */
  document.getElementById('sortRow').addEventListener('click', function(e) {
    var th = e.target.closest('th[data-sort]');
    if (!th) return;
    var col = th.getAttribute('data-sort');
    if (sortCol === col) { sortDir = sortDir === 'asc' ? 'desc' : 'asc'; }
    else { sortCol = col; sortDir = (col === 'lastUpdated' || col === 'completion') ? 'desc' : 'asc'; }
    updateSortUI();
    filterAndRender();
  });

  function updateSortUI() {
    var ths = document.querySelectorAll('#sortRow th[data-sort]');
    for (var i = 0; i < ths.length; i++) {
      var th = ths[i];
      var arrow = th.querySelector('.sa');
      th.classList.remove('sorted');
      if (arrow) arrow.textContent = '';
      if (th.getAttribute('data-sort') === sortCol) {
        th.classList.add('sorted');
        if (arrow) arrow.textContent = sortDir === 'asc' ? ' \u25B2' : ' \u25BC';
      }
    }
  }

  /* ---- Chip toggles ---- */
  var chips = document.querySelectorAll('.chip');
  for (var ci = 0; ci < chips.length; ci++) {
    chips[ci].addEventListener('click', function() {
      var ft = this.getAttribute('data-filter');
      var fv = this.getAttribute('data-value');
      if (activeFilters[ft][fv]) {
        delete activeFilters[ft][fv];
        this.classList.remove('active');
      } else {
        activeFilters[ft][fv] = true;
        this.classList.add('active');
      }
      filterAndRender();
    });
  }

  /* ---- Search (debounced) ---- */
  searchInput.addEventListener('input', function() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(filterAndRender, 250);
  });

  /* ---- Group column toggles ---- */
  var tableWrap = document.querySelector('.table-wrap');
  // Categories, Features, Compliance hidden by default
  tableWrap.classList.add('hide-cat');
  tableWrap.classList.add('hide-feat');
  tableWrap.classList.add('hide-prog');
  tableWrap.classList.add('hide-comp');

  var gtogs = document.querySelectorAll('.gtog');
  for (var gi = 0; gi < gtogs.length; gi++) {
    gtogs[gi].addEventListener('click', function() {
      var grp = this.getAttribute('data-group');
      this.classList.toggle('off');
      tableWrap.classList.toggle('hide-' + grp);
    });
  }

  /* ---- Run Tests (single game) ---- */
  window._runTest = function(gameId) {
    var el = document.getElementById('tr-' + gameId);
    if (el) el.innerHTML = '<div class="test-res" style="color:var(--cyan)">Running tests...</div>';
    fetch('/api/tests/' + gameId, { method: 'POST' })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (!el) return;
        var cls = res.status === 'pass' ? 'tp' : res.status === 'error' ? 'te' : 'tf';
        var msg = res.status === 'pass'
          ? 'Passed ' + (res.testsPassed || 0) + '/' + (res.testsTotal || 0)
          : (res.status || 'fail') + ': ' + (res.testsFailed || 0) + ' failed';
        if (res.rawOutput) msg += '<br><small style="opacity:0.7">' + esc(res.rawOutput.substring(0, 200)) + '</small>';
        el.innerHTML = '<div class="test-res ' + cls + '">' + msg + '</div>';
      })
      .catch(function(err) {
        if (el) el.innerHTML = '<div class="test-res te">Error: ' + esc(err.message) + '</div>';
      });
  };

  /* ---- Launch Claude Code ---- */
  function launchClaude(gameId) {
    fetch('/api/claude/' + gameId, { method: 'POST' })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.status === 'launched') showToast('Claude Code launched for ' + gameId, 'success');
        else showToast('Error: ' + (res.error || 'unknown'), 'error');
      })
      .catch(function(err) { showToast('Error: ' + err.message, 'error'); });
  }

  /* ---- Run All Tests ---- */
  document.getElementById('runAllBtn').addEventListener('click', function() {
    var btn = this;
    btn.textContent = 'Running...';
    btn.disabled = true;
    fetch('/api/tests/run-all', { method: 'POST' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var rs = data.results || [];
        var p = rs.filter(function(r) { return r.status === 'pass'; }).length;
        var f = rs.filter(function(r) { return r.status === 'fail' || r.status === 'error'; }).length;
        var s = rs.filter(function(r) { return r.status === 'skipped'; }).length;
        showToast(p + ' passed, ' + f + ' failed, ' + s + ' skipped', f > 0 ? 'error' : 'success');
        btn.textContent = 'Run All Tests'; btn.disabled = false;
      })
      .catch(function(err) {
        showToast('Test run failed: ' + err.message, 'error');
        btn.textContent = 'Run All Tests'; btn.disabled = false;
      });
  });

  /* ---- Refresh ---- */
  document.getElementById('refreshBtn').addEventListener('click', function() {
    tbody.innerHTML = '<tr><td colspan="35" class="loading">Refreshing...</td></tr>';
    loadData().then(function(games) { allGames = games; filterAndRender(); });
  });

  /* ---- Launch Game ---- */
  window._launchGame = function(gameId, gameName) {
    fetch('/launch/' + gameId)
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.status === 'launched') {
          showToast('Launched ' + gameName, 'success');
        } else if (res.status === 'embed') {
          window.open(res.embedUrl, '_blank');
          showToast('Opened ' + gameName + ' in new tab', 'info');
        } else if (res.status === 'placeholder') {
          showToast(gameName + ' — manual launch required', 'info');
        } else {
          showToast('Launched ' + gameName, 'success');
        }
      })
      .catch(function(err) {
        showToast('Failed to launch ' + gameName + ': ' + err.message, 'error');
      });
  };

  /* ---- Column Resize ---- */
  function initColumnResize() {
    var ths = document.querySelectorAll('#sortRow th');
    for (var i = 0; i < ths.length; i++) {
      var handle = document.createElement('div');
      handle.className = 'th-resize-handle';
      ths[i].appendChild(handle);
      handle.addEventListener('mousedown', (function(th) {
        return function(e) {
          e.preventDefault();
          e.stopPropagation();
          var startX = e.pageX;
          var startW = th.offsetWidth;
          this.classList.add('active');
          var self = this;
          function onMove(ev) { th.style.width = Math.max(28, startW + ev.pageX - startX) + 'px'; }
          function onUp() {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            self.classList.remove('active');
          }
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        };
      })(ths[i]));
    }
  }

  /* ---- Toast ---- */
  function showToast(msg, type) {
    return window.Lumina.toast(msg, type);
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.className = (type || 'info') + ' show';
    setTimeout(function() { t.classList.remove('show'); }, 4000);
  }
  /* toasts go through Lumina.toast (js/core/lumina-core.js) */

  /* ---- Package Modal ---- */
  var pkgModalEl = document.getElementById('pkgModal');
  var pkgModalBody = document.getElementById('pkgModalBody');

  window._openPkgModal = function(gameId) {
    var game = null;
    for (var i = 0; i < allGames.length; i++) {
      if (allGames[i].id === gameId) { game = allGames[i]; break; }
    }
    if (!game) return;
    pkgModalGameId = gameId;
    pkgModalSelected = (game.sharedAssetPackages || []).slice();
    document.getElementById('pkgModalTitle').textContent = 'Manage Packages — ' + (game.name || gameId);
    renderPkgModal();
    pkgModalEl.classList.add('open');
  };

  function renderPkgModal() {
    if (allPackages.length === 0) {
      pkgModalBody.innerHTML = '<div class="pkg-empty">No packages defined yet.<br>Add packages to <code>shared_assets/packages.json</code> to get started.</div>';
      return;
    }
    var h = '';
    allPackages.forEach(function(pkg) {
      var sel = pkgModalSelected.indexOf(pkg.id) !== -1;
      h += '<div class="pkg-row' + (sel ? ' selected' : '') + '" data-pkg="' + esc(pkg.id) + '">';
      h += '<div class="pkg-check">' + (sel ? '\u2714' : '') + '</div>';
      h += '<div class="pkg-info">';
      h += '<div class="pkg-name">' + esc(pkg.name) + '</div>';
      if (pkg.description) h += '<div class="pkg-desc">' + esc(pkg.description) + '</div>';
      h += '<div class="pkg-meta">';
      h += '<span>' + pkg.assetCount + ' assets</span>';
      if (pkg.dimension) h += '<span>' + esc(pkg.dimension) + '</span>';
      if (pkg.theme) h += '<span>' + esc(pkg.theme) + '</span>';
      if (pkg.category) h += '<span>' + esc(pkg.category) + '</span>';
      h += '</div></div></div>';
    });
    pkgModalBody.innerHTML = h;
  }

  pkgModalBody.addEventListener('click', function(e) {
    var row = e.target.closest('.pkg-row');
    if (!row) return;
    var pkgId = row.getAttribute('data-pkg');
    var idx = pkgModalSelected.indexOf(pkgId);
    if (idx !== -1) pkgModalSelected.splice(idx, 1);
    else pkgModalSelected.push(pkgId);
    renderPkgModal();
  });

  function closePkgModal() {
    pkgModalEl.classList.remove('open');
    pkgModalGameId = null;
    pkgModalSelected = [];
  }

  document.getElementById('pkgModalClose').addEventListener('click', closePkgModal);
  document.getElementById('pkgModalCancel').addEventListener('click', closePkgModal);
  pkgModalEl.addEventListener('click', function(e) {
    if (e.target === pkgModalEl) closePkgModal();
  });
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && pkgModalEl.classList.contains('open')) closePkgModal();
  });

  document.getElementById('pkgModalSave').addEventListener('click', function() {
    if (!pkgModalGameId) return;
    var btn = this;
    btn.textContent = 'Saving...';
    btn.disabled = true;
    fetch('/api/games/' + pkgModalGameId + '/packages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packages: pkgModalSelected })
    }).then(function(r) { return r.json(); })
    .then(function(res) {
      if (res.status === 'updated') {
        showToast('Packages updated for ' + pkgModalGameId, 'success');
        // Refresh data
        Promise.all([loadData(), loadPackages()]).then(function(results) {
          allGames = results[0];
          allPackages = results[1];
          filterAndRender();
          renderMatrix();
        });
      } else {
        showToast('Error: ' + (res.error || 'unknown'), 'error');
      }
      closePkgModal();
      btn.textContent = 'Save Changes'; btn.disabled = false;
    }).catch(function(err) {
      showToast('Error: ' + err.message, 'error');
      btn.textContent = 'Save Changes'; btn.disabled = false;
    });
  });

  /* ---- Package Matrix ---- */
  var matrixSection = document.getElementById('matrixSection');
  var matrixContent = document.getElementById('matrixContent');

  document.getElementById('matrixBtn').addEventListener('click', function() {
    this.classList.toggle('active');
    matrixSection.classList.toggle('open');
    if (matrixSection.classList.contains('open')) renderMatrix();
  });

  function renderMatrix() {
    if (allPackages.length === 0) {
      matrixContent.innerHTML = '<div class="matrix-empty">No packages defined yet.</div>';
      return;
    }
    // Filter games that have at least one package subscription
    var subGames = allGames.filter(function(g) {
      return g.sharedAssetPackages && g.sharedAssetPackages.length > 0;
    });
    if (subGames.length === 0) {
      matrixContent.innerHTML = '<div class="matrix-empty">No games subscribed to packages yet.</div>';
      return;
    }
    var h = '<table class="matrix-table"><thead><tr><th>Game</th>';
    allPackages.forEach(function(pkg) {
      h += '<th title="' + esc(pkg.description || pkg.name) + '">' + esc(pkg.name) + '</th>';
    });
    h += '</tr></thead><tbody>';
    subGames.forEach(function(g) {
      h += '<tr><td>' + esc(g.name) + '</td>';
      allPackages.forEach(function(pkg) {
        var has = g.sharedAssetPackages.indexOf(pkg.id) !== -1;
        h += '<td><span class="matrix-dot ' + (has ? 'on' : 'off') + '"></span></td>';
      });
      h += '</tr>';
    });
    h += '</tbody></table>';
    matrixContent.innerHTML = h;
  }

  /* ---- Init ---- */
  console.log('[Dashboard] Initializing...');
  Promise.all([loadData(), loadPackages()]).then(function(results) {
    allGames = results[0];
    allPackages = results[1];
    console.log('[Dashboard] Init complete, rendering', allGames.length, 'games,', allPackages.length, 'packages');
    filterAndRender();
    updateSortUI();
    initColumnResize();
    initDockPanel();
    initColumnContextMenu();
  }).catch(function(err) {
    console.error('[Dashboard] Init error:', err);
  });

  /* ============================================================
     DOCK PANEL — Slot modules into the right side of dashboard
     ============================================================ */
  function initDockPanel() {
    var dockPanel = document.getElementById('dockPanel');
    var dockToggle = document.getElementById('dockToggleBtn');
    var dockResize = document.getElementById('dockResizeHandle');
    if (!dockPanel || !dockToggle) return;

    var dockSlots = []; // { mode, iframe } per occupied slot
    var maxSlots = 3;
    var DOCK_MODES = ['pipeline', 'claude', 'hunyuan', 'audio', 'kanban'];

    // Restore saved dock width
    var savedWidth = localStorage.getItem('lumina-dock-width');
    if (savedWidth) dockPanel.style.width = savedWidth + 'px';

    // Toggle dock panel
    dockToggle.addEventListener('click', function() {
      dockPanel.classList.toggle('open');
      dockToggle.classList.toggle('active', dockPanel.classList.contains('open'));
    });

    // Resize handle
    var resizing = false;
    dockResize.addEventListener('mousedown', function(e) {
      e.preventDefault();
      resizing = true;
      dockResize.classList.add('active');
      var startX = e.clientX;
      var startW = dockPanel.offsetWidth;
      function onMove(e2) {
        var diff = startX - e2.clientX;
        var newW = Math.max(280, Math.min(window.innerWidth * 0.6, startW + diff));
        dockPanel.style.width = newW + 'px';
      }
      function onUp() {
        resizing = false;
        dockResize.classList.remove('active');
        localStorage.setItem('lumina-dock-width', dockPanel.offsetWidth);
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    // Build slot HTML
    function renderSlots() {
      var html = '<div class="dock-resize-handle" id="dockResizeHandle"></div>';
      for (var i = 0; i < dockSlots.length; i++) {
        var s = dockSlots[i];
        html += '<div class="dock-slot" data-slot-idx="' + i + '">' +
          '<div class="dock-slot-header">' +
          '<span class="dock-slot-title">' + s.mode.toUpperCase() + '</span>' +
          '<button class="dock-slot-btn" data-action="popout" data-idx="' + i + '" title="Pop out to window">' +
          '<svg viewBox="0 0 12 12" width="10" height="10"><path d="M2 10V4h3V2H1v9h9V7H8v3H2z" fill="currentColor"/><path d="M7 1h4v4M11 1L6 6" stroke="currentColor" stroke-width="1.2" fill="none"/></svg>' +
          '</button>' +
          '<button class="dock-slot-btn close-btn" data-action="close" data-idx="' + i + '" title="Close">&times;</button>' +
          '</div>' +
          '<div class="dock-slot-content">' +
          '<iframe src="lumina%20dashboard.html?detach=' + s.mode + '&docked=true"></iframe>' +
          '</div>' +
          '</div>';
      }
      // Add empty slot if room
      if (dockSlots.length < maxSlots) {
        html += '<div class="dock-slot" data-slot-idx="' + dockSlots.length + '">' +
          '<div class="dock-slot-empty"><button class="dock-add-btn" data-slot="' + dockSlots.length + '">+ Add Module</button></div>' +
          '</div>';
      }
      dockPanel.innerHTML = html;
      wireSlotEvents();
      // Re-wire resize handle
      var newHandle = dockPanel.querySelector('.dock-resize-handle');
      if (newHandle) {
        newHandle.addEventListener('mousedown', function(e) {
          dockResize.dispatchEvent(new MouseEvent('mousedown', e));
        });
      }
    }

    function wireSlotEvents() {
      // Close / Popout buttons
      dockPanel.querySelectorAll('.dock-slot-btn').forEach(function(btn) {
        btn.addEventListener('click', function() {
          var idx = parseInt(btn.dataset.idx);
          var action = btn.dataset.action;
          if (action === 'close') {
            dockSlots.splice(idx, 1);
            renderSlots();
            if (dockSlots.length === 0) {
              dockPanel.classList.remove('open');
              dockToggle.classList.remove('active');
            }
          } else if (action === 'popout') {
            var mode = dockSlots[idx].mode;
            dockSlots.splice(idx, 1);
            renderSlots();
            window.open('lumina%20dashboard.html?detach=' + mode, 'lumina-detach-' + mode, 'width=1200,height=800');
            if (dockSlots.length === 0) {
              dockPanel.classList.remove('open');
              dockToggle.classList.remove('active');
            }
          }
        });
      });
      // Add buttons
      dockPanel.querySelectorAll('.dock-add-btn').forEach(function(btn) {
        btn.addEventListener('click', function(e) {
          showDockMenu(btn, parseInt(btn.dataset.slot));
        });
      });
    }

    function showDockMenu(anchor, slotIdx) {
      // Remove existing menu
      var old = document.querySelector('.dock-menu');
      if (old) old.remove();
      var menu = document.createElement('div');
      menu.className = 'dock-menu';
      var usedModes = dockSlots.map(function(s) { return s.mode; });
      var available = DOCK_MODES.filter(function(m) { return usedModes.indexOf(m) === -1; });
      if (available.length === 0) {
        menu.innerHTML = '<div class="dock-menu-item" style="color:#6a6450;cursor:default">All modules docked</div>';
      } else {
        for (var i = 0; i < available.length; i++) {
          var item = document.createElement('button');
          item.className = 'dock-menu-item';
          item.textContent = available[i].charAt(0).toUpperCase() + available[i].slice(1);
          item.dataset.mode = available[i];
          item.addEventListener('click', function() {
            var mode = this.dataset.mode;
            dockSlots.push({ mode: mode });
            menu.remove();
            renderSlots();
          });
          menu.appendChild(item);
        }
      }
      anchor.parentElement.appendChild(menu);
      // Close on outside click
      setTimeout(function() {
        document.addEventListener('click', function closer(e2) {
          if (!menu.contains(e2.target)) { menu.remove(); document.removeEventListener('click', closer); }
        });
      }, 0);
    }

    // Expose dock function for tab detach icons
    window.luminaDockTab = function(mode) {
      if (dockSlots.length >= maxSlots) return false;
      var usedModes = dockSlots.map(function(s) { return s.mode; });
      if (usedModes.indexOf(mode) !== -1) return false;
      dockSlots.push({ mode: mode });
      dockPanel.classList.add('open');
      dockToggle.classList.add('active');
      renderSlots();
      return true;
    };

    // Initial render
    renderSlots();
  }

  /* ============================================================
     COLUMN CONTEXT MENU — Right-click to hide, shift-click range
     ============================================================ */
  function initColumnContextMenu() {
    var sortRow = document.getElementById('sortRow');
    if (!sortRow) return;
    var headerCells = Array.from(sortRow.children);
    var hiddenCols = new Set();
    var rangeStart = -1;
    var styleEl = document.createElement('style');
    styleEl.id = 'col-hide-style';
    document.head.appendChild(styleEl);

    // Restore hidden columns from localStorage
    try {
      var saved = JSON.parse(localStorage.getItem('lumina-hidden-cols') || '[]');
      saved.forEach(function(idx) { hiddenCols.add(idx); });
      applyHiddenCols();
    } catch(e) {}

    function saveHiddenCols() {
      localStorage.setItem('lumina-hidden-cols', JSON.stringify(Array.from(hiddenCols)));
    }

    function applyHiddenCols() {
      // Build CSS rules for hidden columns (1-indexed for nth-child)
      var rules = '';
      hiddenCols.forEach(function(idx) {
        var n = idx + 1;
        rules += 'thead tr:nth-child(2) th:nth-child(' + n + '), tbody td:nth-child(' + n + ') { display: none; }\n';
      });
      styleEl.textContent = rules;
      // Update group header colspans
      updateGroupColspans();
    }

    function updateGroupColspans() {
      var groupRow = sortRow.previousElementSibling;
      if (!groupRow) return;
      // Define column ranges for each group (0-indexed in headerCells)
      var groups = [
        { start: 0, end: 5, th: 0 },    // static cols (colspan=6)
        { start: 6, end: 11, th: 1 },   // core-col (colspan=6)
        { start: 12, end: 17, th: 2 },  // feat-col (colspan=6)
        { start: 18, end: 20, th: 3 },  // prog-col (colspan=3)
        { start: 21, end: 25, th: 4 },  // comp-col (colspan=5)
        { start: 26, end: 30, th: 5 },  // cat-col (colspan=5)
        { start: 31, end: 34, th: 6 },  // track-col (colspan=4)
      ];
      var groupThs = groupRow.children;
      for (var g = 0; g < groups.length; g++) {
        var grp = groups[g];
        if (grp.th >= groupThs.length) continue;
        var visible = 0;
        for (var c = grp.start; c <= grp.end; c++) {
          if (!hiddenCols.has(c)) visible++;
        }
        groupThs[grp.th].colSpan = Math.max(1, visible);
        groupThs[grp.th].style.display = visible === 0 ? 'none' : '';
      }
    }

    // Shift-click for range selection
    sortRow.addEventListener('click', function(e) {
      if (!e.shiftKey) { clearRangeSelection(); return; }
      var th = e.target.closest('th');
      if (!th) return;
      var idx = headerCells.indexOf(th);
      if (idx < 0) return;
      e.preventDefault();
      e.stopPropagation();

      if (rangeStart < 0) {
        rangeStart = idx;
        th.classList.add('col-range-selected');
        // Also highlight column data cells
        highlightColumnRange(idx, idx);
      } else {
        var start = Math.min(rangeStart, idx);
        var end = Math.max(rangeStart, idx);
        clearRangeHighlight();
        highlightColumnRange(start, end);
      }
    }, true);

    function highlightColumnRange(start, end) {
      // Highlight header cells
      for (var i = start; i <= end; i++) {
        if (headerCells[i]) headerCells[i].classList.add('col-range-selected');
      }
      // Highlight data cells
      var rows = document.querySelectorAll('#tBody tr');
      rows.forEach(function(row) {
        var cells = row.children;
        for (var i = start; i <= end && i < cells.length; i++) {
          cells[i].classList.add('col-range-selected');
        }
      });
    }

    function clearRangeHighlight() {
      document.querySelectorAll('.col-range-selected').forEach(function(el) {
        el.classList.remove('col-range-selected');
      });
    }

    function clearRangeSelection() {
      rangeStart = -1;
      clearRangeHighlight();
    }

    // Right-click context menu
    sortRow.addEventListener('contextmenu', function(e) {
      var th = e.target.closest('th');
      if (!th) return;
      e.preventDefault();
      var idx = headerCells.indexOf(th);
      if (idx < 0) return;

      // Remove existing context menu
      var old = document.querySelector('.col-ctx-menu');
      if (old) old.remove();

      var menu = document.createElement('div');
      menu.className = 'col-ctx-menu';
      menu.style.left = e.clientX + 'px';
      menu.style.top = e.clientY + 'px';

      // Check if there's a range selection
      var selectedCols = [];
      var selectedThs = sortRow.querySelectorAll('.col-range-selected');
      selectedThs.forEach(function(selTh) {
        var si = headerCells.indexOf(selTh);
        if (si >= 0) selectedCols.push(si);
      });

      if (selectedCols.length > 1) {
        // Range selection mode
        var hideRange = document.createElement('button');
        hideRange.className = 'col-ctx-item';
        hideRange.textContent = 'Hide ' + selectedCols.length + ' selected columns';
        hideRange.addEventListener('click', function() {
          selectedCols.forEach(function(ci) { hiddenCols.add(ci); });
          applyHiddenCols();
          saveHiddenCols();
          clearRangeSelection();
          menu.remove();
        });
        menu.appendChild(hideRange);
      } else {
        // Single column mode
        var colName = th.textContent.replace(/[▲▼]/g, '').trim() || 'Column ' + (idx + 1);
        var hideCol = document.createElement('button');
        hideCol.className = 'col-ctx-item';
        hideCol.textContent = 'Hide "' + colName + '"';
        hideCol.addEventListener('click', function() {
          hiddenCols.add(idx);
          applyHiddenCols();
          saveHiddenCols();
          clearRangeSelection();
          menu.remove();
        });
        menu.appendChild(hideCol);
      }

      // Show all hidden columns option
      if (hiddenCols.size > 0) {
        var sep = document.createElement('div');
        sep.className = 'col-ctx-sep';
        menu.appendChild(sep);
        var showAll = document.createElement('button');
        showAll.className = 'col-ctx-item';
        showAll.textContent = 'Show all hidden columns (' + hiddenCols.size + ')';
        showAll.addEventListener('click', function() {
          hiddenCols.clear();
          applyHiddenCols();
          saveHiddenCols();
          clearRangeSelection();
          menu.remove();
        });
        menu.appendChild(showAll);
      }

      document.body.appendChild(menu);

      // Keep menu in viewport
      var rect = menu.getBoundingClientRect();
      if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 4) + 'px';
      if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 4) + 'px';

      // Close on outside click
      setTimeout(function() {
        document.addEventListener('click', function closer(e2) {
          if (!menu.contains(e2.target)) { menu.remove(); document.removeEventListener('click', closer); }
        });
      }, 0);
    });

    // Close context menu on scroll
    document.querySelector('.table-wrap').addEventListener('scroll', function() {
      var old = document.querySelector('.col-ctx-menu');
      if (old) old.remove();
    });
  }

})();
  }

  return { init: init };
})();
