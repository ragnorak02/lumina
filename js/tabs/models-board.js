/* ============================================================
   js/tabs/models-board.js — Models board (window.ModelsBoard),
   the 4th Pipeline sub-view ("Models").

   One folder per model in pipeline/concepts/generated/<id>/ with
   numbered runs (run-001…). Contract: docs/pipeline-contract.md.

     Board    Generating (queued + generating) · Review · Approved ·
              Rejected. Cards: concept thumb, run strip, status pill,
              run count, game chips. Search + category filter.
     Detail   Drawer over the board: concept art next to a three.js
              viewer (r137, one reused renderer), run switcher, actions
              (approve, rebuild, choose, delete run, reject/restore,
              variant, rename, star, games, sync, open folder, copy
              path), per-game status table, history.
     Live     Lumina.sse 'pipeline-updated' refreshes one card;
              Lumina.poll on /api/pipeline/jobs only while this view is
              visible and jobs are pending.

   Owned by PipelineTab: init(host), onShow(), onHide(), refresh(),
   handleKey(e) (routed from the Pipeline tab's single Lumina.hotkeys
   binding), open(id).
   ============================================================ */

window.ModelsBoard = (function () {
    'use strict';

    var L = window.Lumina;
    var TAB = 'pipeline';
    var API = '/api/pipeline/models';
    var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
    var FACE_PRESETS = [{ key: 'npc', label: 'NPC', faces: 20000 }, { key: 'player', label: 'Player', faces: 85000 }];
    var DEFAULT_CATEGORIES = ['characters', 'npcs', 'creatures', 'props', 'buildings', 'environment', 'foliage'];
    var COLUMNS = [
        { key: 'generating', label: 'Generating', statuses: ['queued', 'generating'], pill: 'accent' },
        { key: 'review',     label: 'Needs review',     statuses: ['review'],               pill: 'warn' },
        { key: 'approved',   label: 'Approved',   statuses: ['approved'],             pill: 'ok' },
        { key: 'rejected',   label: 'Pending delete',   statuses: ['rejected'],             pill: 'bad' }
    ];
    var STATUS_LABEL = { queued: 'Queued', generating: 'Generating', review: 'Needs review', approved: 'Approved', rejected: 'Pending delete' };
    var STATUS_PILL = { queued: 'accent', generating: 'accent', review: 'warn', approved: 'ok', rejected: 'bad' };
    var RUN_PILL = { queued: 'accent', generating: 'accent', done: 'ok', failed: 'bad' };
    var GAME_STATUS = {
        'not-synced':       { label: 'Not synced',       pill: '' },
        'in-sync':          { label: 'In sync',          pill: 'ok' },
        'update-available': { label: 'Update available', pill: 'warn' },
        'locally-modified': { label: 'Locally modified', pill: 'bad' }
    };

    /* ---- State ---- */
    var rootEl = null;
    var els = {};
    var visible = false;
    var dirty = true;               // reload on next show (SSE while hidden)
    var assets = [];
    var loading = false;
    var loadError = null;
    var loadSeq = 0;
    var q = '';
    var category = '';
    var focusId = null;             // card that keeps keyboard focus across renders
    var detail = null;              // { id, run, games: null|[...], gamesError, gamesLoading }
    var libGames = null;            // GET /api/pipeline/library/games (cached per show)
    var jobs = [];
    var stopJobPoll = null;
    var transport = null;           // test hook only (see _setTransport); null = real server

    /* ============================================================
       API — Lumina.api, or a test transport injected from outside
       ============================================================ */
    function api(path, opts) {
        opts = opts || {};
        if (!transport) return L.api(path, opts);
        return Promise.resolve().then(function () { return transport(path, opts); }).catch(function (err) {
            if (!opts.silent) L.toast((opts.errorPrefix ? opts.errorPrefix + ': ' : '') + err.message, 'bad');
            throw err;
        });
    }
    function mpath(id, rest) { return API + '/' + encodeURIComponent(id) + (rest || ''); }

    /* ============================================================
       HELPERS
       ============================================================ */
    var esc = L.esc;
    function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
    function cssEsc(s) { return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'); }
    function runsOf(a) { return (a && Array.isArray(a.runs)) ? a.runs : []; }
    function runNum(id) { var m = /(\d+)$/.exec(id || ''); return m ? m[1] : id; }
    function colOf(a) {
        for (var i = 0; i < COLUMNS.length; i++) if (COLUMNS[i].statuses.indexOf(a.status) !== -1) return COLUMNS[i].key;
        return 'review';
    }
    function findAsset(id) { for (var i = 0; i < assets.length; i++) if (assets[i].id === id) return assets[i]; return null; }
    function findRun(a, runId) { var r = runsOf(a); for (var i = 0; i < r.length; i++) if (r[i].id === runId) return r[i]; return null; }
    function inFlight(r) { return r && (r.status === 'queued' || r.status === 'generating'); }
    function fmtFaces(n) { return n ? (n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)) : '—'; }
    function displayName(a) { return a.name || a.id; }
    function gameName(id) {
        if (libGames) for (var i = 0; i < libGames.length; i++) if (libGames[i].id === id) return libGames[i].name || id;
        return id;
    }
    function defaultRun(a) {
        var r = runsOf(a);
        if (a.chosenRun && findRun(a, a.chosenRun)) return a.chosenRun;
        for (var i = r.length - 1; i >= 0; i--) if (r[i].status === 'done') return r[i].id;
        return r.length ? r[r.length - 1].id : null;
    }
    function assetRelDir(a) {
        if (a.relDir) return a.relDir;
        var where = a.location === 'rejected' || a.location === 'generated' ? a.location : (a.status === 'rejected' ? 'rejected' : 'generated');
        return 'pipeline/concepts/' + where + '/' + a.id;
    }
    function categories() {
        var set = {};
        DEFAULT_CATEGORIES.forEach(function (c) { set[c] = true; });
        assets.forEach(function (a) { if (a.category) set[a.category] = true; });
        return Object.keys(set).sort();
    }
    function runDuration(r) {
        var a = r.startedAt || r.queuedAt, b = r.finishedAt;
        if (!a || !b) return null;
        var ms = new Date(b).getTime() - new Date(a).getTime();
        return isNaN(ms) || ms < 0 ? null : ms;
    }
    function matches(a) {
        if (category && a.category !== category) return false;
        if (!q) return true;
        var hay = [a.id, a.name, a.category, a.variantOf].concat(a.games || []).join(' ').toLowerCase();
        return q.split(/\s+/).every(function (t) { return !t || hay.indexOf(t) !== -1; });
    }
    function sortAssets(list) {
        return list.slice().sort(function (x, y) {
            if (!!y.starred !== !!x.starred) return y.starred ? 1 : -1;
            return String(y.updatedAt || y.createdAt || '').localeCompare(String(x.updatedAt || x.createdAt || ''));
        });
    }
    function showJson(v) {
        if (v === undefined) return '—';
        if (typeof v === 'string') return v;
        try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
    }

    /* ============================================================
       DATA
       ============================================================ */
    /* "Delete all" in Pending delete: every rejected model folder moves to pipeline/trash (recoverable). */
    function purgeRejected() {
        var n = assets.filter(function (a) { return a.status === 'rejected'; }).length;
        if (!n) return;
        L.confirm('Move all ' + plural(n, 'model') + ' in Pending delete to pipeline/trash? They leave the board; the files can still be recovered from the trash folder.', { title: 'Delete all pending', okLabel: 'Delete ' + plural(n, 'model'), danger: true }).then(function (ok) {
            if (!ok) return;
            L.api('/api/pipeline/rejected/trash', { method: 'POST', body: {}, errorPrefix: 'Delete pending' }).then(function (r) {
                if (detail && r.moved && r.moved.indexOf(detail.id) !== -1) closeDetail();
                L.toast('Moved ' + plural(r.moved.length, 'model') + ' to pipeline/trash', 'ok');
                load();
            }).catch(function () {});
        });
    }

    function load() {
        var seq = ++loadSeq;
        loading = true;
        loadError = null;
        if (!assets.length) renderBoard();
        return api(API, { silent: true }).then(function (data) {
            if (seq !== loadSeq) return;
            assets = (data && data.assets) || [];
            loading = false;
            dirty = false;
            renderAll();
            syncJobPoll();
            if (detail) {
                if (findAsset(detail.id)) renderDetail(); else closeDetail();
            }
        }).catch(function (err) {
            if (seq !== loadSeq) return;
            loading = false;
            loadError = err.status === 404 ? 'The models API is not available on this server yet (' + err.message + ').' : err.message;
            renderAll();
        });
    }

    function loadLibGames(force) {
        if (libGames && !force) return Promise.resolve(libGames);
        return api('/api/pipeline/library/games', { silent: true }).then(function (d) {
            libGames = (d && d.games) || [];
            return libGames;
        });
    }

    /** Replace (or drop) one asset after a change; re-renders the board + detail */
    function upsert(a) {
        if (!a || !a.id) return;
        var found = false;
        assets = assets.map(function (x) { if (x.id === a.id) { found = true; return a; } return x; });
        if (!found) assets.push(a);
        renderAll();
        if (detail && detail.id === a.id) renderDetail();
        syncJobPoll();
    }
    function remove(id) {
        assets = assets.filter(function (x) { return x.id !== id; });
        renderAll();
        if (detail && detail.id === id) closeDetail();
    }
    function refreshAsset(id) {
        return api(mpath(id), { silent: true }).then(upsert).catch(function (err) {
            if (err.status === 404) remove(id);
        });
    }

    /* ---- Jobs: poll only while visible and something is pending ---- */
    function hasPending() {
        return assets.some(function (a) { return a.status === 'queued' || a.status === 'generating' || runsOf(a).some(inFlight); }) ||
            jobs.some(function (j) { return j.status === 'queued' || j.status === 'generating'; });
    }
    function syncJobPoll() {
        var want = visible && hasPending();
        if (want && !stopJobPoll) stopJobPoll = L.poll(TAB, pollJobs, 5000, { immediate: false });
        else if (!want && stopJobPoll) { stopJobPoll(); stopJobPoll = null; }
        renderJobsPill();
    }
    function pollJobs() {
        if (!visible) return;
        api('/api/pipeline/jobs', { silent: true }).then(function (d) {
            var next = (d && d.jobs) || [];
            var prev = {};
            jobs.forEach(function (j) { prev[j.assetId + '/' + j.run] = j.status; });
            var now = {};
            next.forEach(function (j) { now[j.assetId + '/' + j.run] = j.status; });
            var changed = {};
            Object.keys(prev).forEach(function (k) { if (prev[k] !== now[k]) changed[k.split('/')[0]] = true; });
            next.forEach(function (j) { if (prev[j.assetId + '/' + j.run] === undefined) changed[j.assetId] = true; });
            // Assets that show in-flight runs but have no job any more were collected
            assets.forEach(function (a) {
                runsOf(a).forEach(function (r) { if (inFlight(r) && now[a.id + '/' + r.id] === undefined) changed[a.id] = true; });
            });
            jobs = next;
            Object.keys(changed).forEach(refreshAsset);
            syncJobPoll();
        }).catch(function () { /* keep polling; the board still has its last state */ });
    }

    function onPipelineUpdated(data) {
        if (!rootEl) return;
        var id = data && data.id;
        if (!visible) { dirty = true; return; }
        if (id && ID_RE.test(id)) refreshAsset(id); else load();
    }

    /* ============================================================
       BUILD (once)
       ============================================================ */
    function build() {
        rootEl.innerHTML =
            '<div class="mb-root">' +
              '<div class="l-card mb-bar">' +
                '<label class="l-search mb-search">' + L.icon('search', 16) + '<span class="l-sr">Search models</span>' +
                  '<input type="search" id="mb-search" placeholder="Search models, ids, games" autocomplete="off" spellcheck="false"></label>' +
                '<select class="l-select mb-cat" id="mb-cat" aria-label="Filter by category"></select>' +
                '<span class="mb-counts" id="mb-counts"></span>' +
                '<span class="pl-spacer"></span>' +
                '<span class="l-pill accent mb-jobs" id="mb-jobs" hidden></span>' +
                '<button type="button" class="l-btn sm primary" id="mb-new">' + L.icon('plus', 16) + '<span>New from concept</span></button>' +
              '</div>' +
              '<div class="mb-board" id="mb-board" aria-label="Models board"></div>' +
              '<div class="mb-drawer-wrap" id="mb-drawer-wrap" hidden>' +
                '<div class="mb-drawer-backdrop" data-d="close"></div>' +
                '<aside class="l-card mb-drawer" id="mb-drawer" role="dialog" aria-label="Model detail" tabindex="-1">' +
                  '<div class="mb-d-head" id="mb-d-head"></div>' +
                  '<div class="mb-d-scroll">' +
                    '<div class="mb-d-media">' +
                      '<figure class="mb-d-concept pl-checker" id="mb-d-concept"></figure>' +
                      '<div class="mb-d-viewer" id="mb-d-viewer"><div class="mb-v-overlay" id="mb-v-overlay"></div>' +
                        '<button type="button" class="mb-v-grid" data-act="grid-toggle" aria-pressed="true" title="Show / hide the floor grid">Grid</button></div>' +
                    '</div>' +
                    '<div class="mb-d-runs" id="mb-d-runs" role="tablist" aria-label="Runs"></div>' +
                    '<div class="mb-d-runinfo" id="mb-d-runinfo"></div>' +
                    '<div class="mb-d-props" id="mb-d-props"></div>' +
                    '<div class="mb-d-actions" id="mb-d-actions"></div>' +
                    '<section class="mb-d-section"><div class="mb-d-section-head"><span class="l-label">Games</span><span class="pl-spacer"></span>' +
                      '<button type="button" class="l-btn sm ghost" data-act="games-refresh">' + L.icon('refresh', 14) + 'Refresh</button></div>' +
                      '<div id="mb-d-games"></div></section>' +
                    '<section class="mb-d-section"><div class="mb-d-section-head"><span class="l-label">History</span></div>' +
                      '<ol class="mb-d-history" id="mb-d-history"></ol></section>' +
                  '</div>' +
                '</aside>' +
              '</div>' +
            '</div>';

        els = {
            search: rootEl.querySelector('#mb-search'),
            cat: rootEl.querySelector('#mb-cat'),
            counts: rootEl.querySelector('#mb-counts'),
            jobs: rootEl.querySelector('#mb-jobs'),
            newBtn: rootEl.querySelector('#mb-new'),
            board: rootEl.querySelector('#mb-board'),
            wrap: rootEl.querySelector('#mb-drawer-wrap'),
            drawer: rootEl.querySelector('#mb-drawer'),
            head: rootEl.querySelector('#mb-d-head'),
            concept: rootEl.querySelector('#mb-d-concept'),
            viewer: rootEl.querySelector('#mb-d-viewer'),
            overlay: rootEl.querySelector('#mb-v-overlay'),
            runs: rootEl.querySelector('#mb-d-runs'),
            runinfo: rootEl.querySelector('#mb-d-runinfo'),
            props: rootEl.querySelector('#mb-d-props'),
            actions: rootEl.querySelector('#mb-d-actions'),
            games: rootEl.querySelector('#mb-d-games'),
            history: rootEl.querySelector('#mb-d-history')
        };

        els.search.addEventListener('input', function () { q = els.search.value.trim().toLowerCase(); renderBoard(); });
        els.cat.addEventListener('change', function () { category = els.cat.value; renderBoard(); });
        els.newBtn.addEventListener('click', openNewModal);

        els.board.addEventListener('click', function (e) {
            if (e.target.closest('[data-retry]')) { load(); return; }
            if (e.target.closest('[data-new]')) { openNewModal(); return; }
            if (e.target.closest('[data-purge]')) { purgeRejected(); return; }
            var c = e.target.closest('.mb-card');
            if (c) openDetail(c.getAttribute('data-id'));
        });
        els.board.addEventListener('focusin', function (e) {
            var c = e.target.closest('.mb-card');
            if (c) focusId = c.getAttribute('data-id');
        });

        els.wrap.addEventListener('change', function (e) {
            var p = e.target.closest('[data-prop]');
            if (p) saveProp(p.getAttribute('data-prop'), p.value);
        });
        els.wrap.addEventListener('keydown', function (e) {
            var p = e.target.closest('input[data-prop]');
            if (p && e.key === 'Enter') { e.preventDefault(); p.blur(); }
        });
        els.wrap.addEventListener('click', function (e) {
            var b = e.target.closest('[data-d], [data-act], [data-run]');
            if (!b || b.disabled) return;
            if (b.hasAttribute('data-run')) { selectRun(b.getAttribute('data-run')); return; }
            if (b.getAttribute('data-d') === 'close') { closeDetail(); return; }
            runAction(b.getAttribute('data-act'), b);
        });

        L.theme.onChange(function () { viewerTheme(); });
    }

    /* ============================================================
       RENDER — board
       ============================================================ */
    function renderAll() { renderBar(); renderBoard(); }

    function renderBar() {
        var cats = categories();
        if (category && cats.indexOf(category) === -1) cats.push(category);
        var counts = {};
        assets.forEach(function (a) { if (a.category) counts[a.category] = (counts[a.category] || 0) + 1; });
        els.cat.innerHTML = '<option value="">All categories (' + assets.length + ')</option>' + cats.map(function (c) {
            return '<option value="' + esc(c) + '"' + (c === category ? ' selected' : '') + '>' + esc(c.charAt(0).toUpperCase() + c.slice(1)) + ' (' + (counts[c] || 0) + ')</option>';
        }).join('');
        renderJobsPill();
    }

    function renderJobsPill() {
        if (!els.jobs) return;
        var n = 0;
        assets.forEach(function (a) { runsOf(a).forEach(function (r) { if (inFlight(r)) n++; }); });
        jobs.forEach(function (j) {
            var a = findAsset(j.assetId);
            if (!a || !findRun(a, j.run)) n++;
        });
        els.jobs.hidden = !n;
        els.jobs.innerHTML = '<span class="l-dot accent"></span>' + esc(plural(n, 'job')) + ' running';
    }

    /* Re-rendering rebuilds the columns; keep each column's scroll position (and the board's) across it. */
    function renderBoard() {
        if (!els.board) return;
        var keep = { board: els.board.scrollLeft, cols: {} };
        els.board.querySelectorAll('.mb-col[data-col] .mb-col-body').forEach(function (b) { keep.cols[b.parentNode.dataset.col] = b.scrollTop; });
        renderBoardNow();
        els.board.scrollLeft = keep.board;
        els.board.querySelectorAll('.mb-col[data-col] .mb-col-body').forEach(function (b) {
            var t = keep.cols[b.parentNode.dataset.col];
            if (t) b.scrollTop = t;
        });
    }
    function renderBoardNow() {
        if (!els.board) return;
        if (loading && !assets.length) {
            els.board.innerHTML = COLUMNS.map(function (c) {
                return '<section class="mb-col"><header class="mb-col-head"><span class="l-label">' + esc(c.label) + '</span></header>' +
                    '<div class="mb-col-body"><div class="l-skeleton mb-skel"></div><div class="l-skeleton mb-skel"></div></div></section>';
            }).join('');
            els.counts.textContent = '';
            return;
        }
        if (loadError) {
            els.board.innerHTML = '<div class="l-empty mb-wide"><h3>Couldn\'t load models</h3><p>' + esc(loadError) + '</p>' +
                '<button type="button" class="l-btn sm" data-retry>' + L.icon('refresh', 16) + 'Retry</button></div>';
            els.counts.textContent = '';
            return;
        }
        if (!assets.length) {
            els.board.innerHTML = '<div class="l-empty mb-wide"><h3>No models yet</h3>' +
                '<p>Pick an approved concept and send it to Hunyuan 3D. Each generate or rebuild becomes a numbered run in its own folder.</p>' +
                '<button type="button" class="l-btn sm primary" data-new>' + L.icon('plus', 16) + 'New from concept</button></div>';
            els.counts.textContent = '';
            return;
        }
        var ae = document.activeElement;
        var hadFocus = !!(ae && ae.classList && ae.classList.contains('mb-card') && els.board.contains(ae));
        var shown = sortAssets(assets.filter(matches));
        els.counts.textContent = shown.length === assets.length ? plural(assets.length, 'model') : shown.length + ' of ' + plural(assets.length, 'model');
        var byCol = {};
        COLUMNS.forEach(function (c) { byCol[c.key] = []; });
        shown.forEach(function (a) { byCol[colOf(a)].push(a); });
        els.board.innerHTML = COLUMNS.map(function (c) {
            var list = byCol[c.key];
            return '<section class="mb-col" data-col="' + c.key + '" aria-label="' + esc(c.label) + '">' +
                '<header class="mb-col-head"><span class="l-dot ' + c.pill + '"></span><span class="l-label">' + esc(c.label) + '</span>' +
                (c.key === 'rejected' && byCol.rejected.length ? '<button type="button" class="l-btn sm danger mb-purge" data-purge title="Move every model in Pending delete to pipeline/trash">' + L.icon('trash', 14) + 'Delete all</button>' : '') +
                '<span class="mb-col-count l-num">' + list.length + '</span></header>' +
                '<div class="mb-col-body">' +
                (list.length ? list.map(cardHtml).join('') : '<div class="mb-col-empty">' + (q || category ? 'No matches' : 'Empty') + '</div>') +
                '</div></section>';
        }).join('');
        if (hadFocus && focusId) {
            var f = els.board.querySelector('.mb-card[data-id="' + cssEsc(focusId) + '"]');
            if (f) f.focus({ preventScroll: true });
        }
    }

    function cardHtml(a) {
        var runs = runsOf(a);
        var strip = runs.slice(-6).map(function (r) {
            var chosen = a.chosenRun === r.id;
            var inner = r.previewUrl && r.status === 'done'
                ? '<img src="' + esc(r.previewUrl) + '" alt="" loading="lazy">'
                : '<span class="mb-run-ph">' + esc(runNum(r.id)) + '</span>';
            return '<span class="mb-run-thumb ' + esc(r.status || '') + (chosen ? ' chosen' : '') + '" title="' +
                esc(r.id + ' · ' + (r.status || '?') + (r.faceCount ? ' · ' + fmtFaces(r.faceCount) + ' faces' : '') + (chosen ? ' · chosen' : '')) + '">' + inner + '</span>';
        }).join('');
        var more = runs.length > 6 ? '<span class="mb-run-more">+' + (runs.length - 6) + '</span>' : '';
        var games = (a.games || []).map(function (g) { return '<span class="mb-game-chip">' + esc(gameName(g)) + '</span>'; }).join('');
        var flying = runs.filter(inFlight);
        return '<article class="mb-card" tabindex="0" role="button" data-id="' + esc(a.id) + '" aria-label="' + esc(displayName(a) + ', ' + (STATUS_LABEL[a.status] || a.status)) + '">' +
            '<div class="mb-card-top">' +
              '<div class="mb-card-thumb pl-checker">' + (a.conceptUrl ? '<img src="' + esc(a.conceptUrl) + '" alt="" loading="lazy">' : L.icon('cube', 28)) + '</div>' +
              '<div class="mb-card-main">' +
                '<div class="mb-card-name" title="' + esc(displayName(a)) + '">' + (a.starred ? '<span class="mb-star" aria-label="Starred">★</span>' : '') + esc(displayName(a)) + '</div>' +
                '<div class="mb-card-id">' + esc(a.id) + (a.variantOf ? ' · variant of ' + esc(a.variantOf) : '') + '</div>' +
                '<div class="mb-card-meta">' +
                  '<span class="l-pill ' + (STATUS_PILL[a.status] || '') + ' mb-pill">' + esc(STATUS_LABEL[a.status] || a.status || '?') + '</span>' +
                  '<span class="mb-sub">' + esc(plural(runs.length, 'run')) + '</span>' +
                  (a.approvedVersion ? '<span class="mb-sub">v' + esc(a.approvedVersion) + '</span>' : '') +
                  (a.category ? '<span class="mb-sub">' + esc(a.category) + '</span>' : '') +
                '</div>' +
              '</div>' +
            '</div>' +
            (flying.length ? '<div class="mb-card-progress"><span class="l-dot accent"></span>' + esc(flying.map(function (r) { return r.id + ' ' + r.status; }).join(', ')) + '</div>' : '') +
            (runs.length ? '<div class="mb-run-strip">' + strip + more + '</div>' : '') +
            (games ? '<div class="mb-card-games">' + games + '</div>' : '') +
            '</article>';
    }

    /* ============================================================
       DETAIL DRAWER
       ============================================================ */
    function openDetail(id, runId) {
        var a = findAsset(id);
        if (!a) return;
        focusId = id;
        detail = { id: id, run: runId && findRun(a, runId) ? runId : defaultRun(a), games: null, gamesError: null, gamesLoading: false };
        els.wrap.hidden = false;
        renderDetail();
        loadDetailGames();
        loadLibGames().then(function () { if (detail && detail.id === id) { renderDetailHead(); renderBoard(); } }).catch(function () {});
        els.drawer.focus({ preventScroll: true });
    }

    function closeDetail() {
        if (!detail) return;
        var id = detail.id;
        detail = null;
        els.wrap.hidden = true;
        viewerStop();
        var c = els.board.querySelector('.mb-card[data-id="' + cssEsc(id) + '"]');
        if (c) c.focus({ preventScroll: true });
    }

    function selectRun(runId) {
        if (!detail) return;
        var a = findAsset(detail.id);
        if (!a || !findRun(a, runId)) return;
        detail.run = runId;
        renderDetail();
        var b = els.runs.querySelector('[data-run="' + cssEsc(runId) + '"]');
        if (b) b.focus({ preventScroll: true });
    }

    function loadDetailGames() {
        if (!detail) return Promise.resolve();
        var id = detail.id;
        detail.gamesLoading = true;
        detail.gamesError = null;
        renderDetailGames();
        return api(mpath(id, '/games'), { silent: true }).then(function (d) {
            if (!detail || detail.id !== id) return;
            detail.games = (d && d.games) || [];
            detail.gamesLoading = false;
            renderDetailGames();
            renderDetailActions();
        }).catch(function (err) {
            if (!detail || detail.id !== id) return;
            detail.gamesLoading = false;
            detail.gamesError = err.message;
            renderDetailGames();
        });
    }

    function renderDetail() {
        var a = detail && findAsset(detail.id);
        if (!a) return;
        if (!findRun(a, detail.run)) detail.run = defaultRun(a);
        renderDetailHead();
        els.concept.innerHTML = a.conceptUrl
            ? '<img src="' + esc(a.conceptUrl) + '" alt="Concept art for ' + esc(displayName(a)) + '"><figcaption>Concept</figcaption>'
            : '<div class="l-empty"><p>No concept image</p></div>';
        renderDetailRuns(a);
        renderDetailProps(a);
        renderDetailActions();
        renderDetailGames();
        renderDetailHistory(a);
        updateViewer(a);
    }

    function renderDetailHead() {
        var a = detail && findAsset(detail.id);
        if (!a) return;
        els.head.innerHTML =
            '<button type="button" class="l-icon-btn sm ghost mb-star-btn" data-act="star" aria-pressed="' + !!a.starred + '" title="' + (a.starred ? 'Unstar' : 'Star') + ' (S)" aria-label="' + (a.starred ? 'Unstar' : 'Star') + '">' +
              '<span aria-hidden="true">' + (a.starred ? '★' : '☆') + '</span></button>' +
            '<div class="mb-d-title"><h2 title="' + esc(displayName(a)) + '">' + esc(displayName(a)) + '</h2>' +
              '<div class="mb-d-sub"><span class="mb-mono">' + esc(a.id) + '</span>' +
              (a.variantOf ? '<span>variant of <button type="button" class="mb-link" data-act="goto-source">' + esc(a.variantOf) + '</button></span>' : '') +
              (a.category ? '<span>' + esc(a.category) + '</span>' : '') +
              (a.approvedVersion ? '<span>library v' + esc(a.approvedVersion) + '</span>' : '') +
              (a.updatedAt ? '<span>updated ' + esc(L.fmt.relTime(a.updatedAt)) + '</span>' : '') +
              '</div></div>' +
            '<span class="l-pill ' + (STATUS_PILL[a.status] || '') + '">' + esc(STATUS_LABEL[a.status] || a.status) + '</span>' +
            '<button type="button" class="l-icon-btn sm ghost" data-act="rename" title="Rename" aria-label="Rename">' + L.icon('edit', 16) + '</button>' +
            '<button type="button" class="l-icon-btn sm ghost" data-d="close" title="Close (Esc)" aria-label="Close">' + L.icon('close', 16) + '</button>' +
            ((a.games || []).length ? '<div class="mb-d-gamechips">' + a.games.map(function (g) { return '<span class="mb-game-chip">' + esc(gameName(g)) + '</span>'; }).join('') + '</div>' : '');
    }

    function renderDetailRuns(a) {
        var runs = runsOf(a);
        if (!runs.length) {
            els.runs.innerHTML = '<span class="mb-sub">No runs yet — use Rebuild to queue run-001.</span>';
            return;
        }
        els.runs.innerHTML = runs.map(function (r) {
            var on = r.id === detail.run;
            return '<button type="button" role="tab" class="mb-run-btn ' + esc(r.status || '') + '" data-run="' + esc(r.id) + '" aria-selected="' + on + '" aria-pressed="' + on + '">' +
                '<span class="mb-run-btn-top">' + esc(r.id) + (a.chosenRun === r.id ? ' <span class="mb-chosen" title="Chosen run">✓</span>' : '') + '</span>' +
                '<span class="mb-run-btn-sub"><span class="l-dot ' + (RUN_PILL[r.status] || '') + '"></span>' + esc(r.status || '?') +
                ' · ' + esc(fmtFaces(r.faceCount)) + ' · ' + esc(L.fmt.relTime(r.finishedAt || r.startedAt || r.queuedAt)) + '</span></button>';
        }).join('');
        var r = findRun(a, detail.run);
        if (!r) { els.runinfo.innerHTML = ''; return; }
        var dur = runDuration(r);
        els.runinfo.innerHTML =
            '<span class="l-pill ' + (RUN_PILL[r.status] || '') + '">' + esc(r.status || '?') + '</span>' +
            '<span><b>' + esc(r.faceCount ? Number(r.faceCount).toLocaleString() : '—') + '</b> faces</span>' +
            '<span>queued ' + esc(L.fmt.dateTime(r.queuedAt)) + '</span>' +
            (r.finishedAt ? '<span>finished ' + esc(L.fmt.dateTime(r.finishedAt)) + '</span>' : '') +
            (dur !== null ? '<span>took ' + esc(L.fmt.duration(dur)) + '</span>' : '') +
            (r.seeds ? '<span class="mb-mono" title="Seeds">seed ' + esc(Object.keys(r.seeds).map(function (k) { return r.seeds[k]; }).join(' / ')) + '</span>' : '') +
            (r.error ? '<div class="mb-run-error">' + esc(r.error) + '</div>' : '');
    }

    /* Name + category, edited in place (saved on change; Approve uses them). */
    function renderDetailProps(a) {
        if (!els.props) return;
        if (els.props.contains(document.activeElement) && els.props.dataset.id === a.id) return; // keep what is being typed
        els.props.dataset.id = a.id;
        els.props.innerHTML =
            '<label class="l-field mb-prop-name">Name<input class="l-input" data-prop="name" maxlength="80" value="' + esc(displayName(a)) + '"></label>' +
            '<label class="l-field mb-prop-cat">Category<select class="l-select" data-prop="category">' + categoryOptions(a.category || 'characters') + '</select></label>' +
            '<span class="mb-sub mb-prop-hint">Approve uses this name and category' + (a.approvedVersion ? ' · library v' + esc(a.approvedVersion) : '') + '</span>';
    }
    function saveProp(field, value) {
        var a = detail && findAsset(detail.id);
        if (!a) return;
        var cur = field === 'name' ? displayName(a) : (a.category || 'characters');
        value = String(value || '').trim();
        if (!value || value === cur) { renderDetailProps(a); return; }
        var body = {}; body[field] = value;
        api(mpath(a.id), { method: 'PATCH', body: body, errorPrefix: 'Save ' + field }).then(function (res) {
            if (res) upsert(res); else refreshAsset(a.id);
            L.toast((field === 'name' ? 'Renamed to ' : 'Category set to ') + value, 'ok');
        }).catch(function () { renderDetailProps(a); });
    }

    function renderDetailActions() {
        var a = detail && findAsset(detail.id);
        if (!a) return;
        var r = findRun(a, detail.run);
        var rejected = a.status === 'rejected';
        var done = r && r.status === 'done';
        var h = '<div class="mb-act-row">';
        if (!rejected) {
            h += btn('approve', 'check', 'Approve this run', 'primary mb-approve-big', !done, done ? 'Copy this run into the library using the name and category below' : 'Pick a finished run first');
            h += btn('rebuild', 'refresh', 'Rebuild…', '', false, 'Queue a new run (keeps the old ones)');
            h += btn('choose', 'pin', a.chosenRun === (r && r.id) ? 'Chosen' : 'Choose', '', !done || a.chosenRun === r.id, 'Mark this run as the chosen one (no copy)');
            h += btn('delete-run', 'trash', 'Delete run', 'danger', !r || inFlight(r), r && inFlight(r) ? 'Wait for the run to finish' : 'Move this run to pipeline/trash');
        } else {
            h += btn('restore', 'refresh', 'Restore', 'primary', false, 'Move back to generated/');
        }
        h += '</div><div class="mb-act-row">';
        if (!rejected) {
            h += btn('games', 'gamepad', 'Games…', '', false, 'Choose which games use this model');
            var assigned = (detail.games || []).filter(function (g) { return g.assigned; }).length || (a.games || []).length;
            h += btn('sync', 'refresh', 'Sync to games', '', !assigned || !a.approvedVersion, !a.approvedVersion ? 'Approve a run first' : (!assigned ? 'Assign games first' : 'Copy the master into each game'));
            h += btn('variant', 'plus', 'Make variant', '', false, 'New asset from the same concept, e.g. knight_ragnorak');
            h += btn('reject', 'close', 'Reject', 'danger', false, 'Move the whole model to concepts/rejected');
        }
        h += btn('open-folder', 'folder', 'Open folder', 'ghost', false, assetRelDir(a));
        h += btn('copy-path', 'external', 'Copy path', 'ghost', false, assetRelDir(a));
        h += '</div>';
        els.actions.innerHTML = h;
    }
    function btn(act, icon, label, kind, disabled, title) {
        return '<button type="button" class="l-btn sm ' + (kind || '') + '" data-act="' + act + '"' + (disabled ? ' disabled' : '') +
            (title ? ' title="' + esc(title) + '"' : '') + '>' + L.icon(icon, 16) + '<span>' + esc(label) + '</span></button>';
    }

    function renderDetailGames() {
        if (!detail) return;
        if (detail.gamesLoading && !detail.games) { els.games.innerHTML = '<div class="l-skeleton mb-games-skel"></div>'; return; }
        if (detail.gamesError) {
            els.games.innerHTML = '<div class="mb-sub">Game status unavailable: ' + esc(detail.gamesError) + '</div>';
            return;
        }
        var list = detail.games || [];
        var shown = list.filter(function (g) { return g.assigned || g.status !== 'not-synced'; });
        if (!shown.length) {
            els.games.innerHTML = '<div class="mb-sub">Not assigned to any game. Use <b>Games…</b> to add it.</div>';
            return;
        }
        els.games.innerHTML = '<div class="l-table-wrap"><table class="l-table mb-games-table"><thead><tr><th>Game</th><th>Assigned</th><th>Status</th><th>Target</th></tr></thead><tbody>' +
            shown.map(function (g) {
                var st = GAME_STATUS[g.status] || { label: g.status || '—', pill: '' };
                return '<tr><td>' + esc(g.name || gameName(g.gameId)) + '</td><td>' + (g.assigned ? 'Yes' : 'No') + '</td>' +
                    '<td><span class="l-pill ' + st.pill + '">' + esc(st.label) + '</span></td>' +
                    '<td class="mb-mono mb-target" title="' + esc(g.targetPath || '') + '">' + esc(g.targetPath || '—') + '</td></tr>';
            }).join('') + '</tbody></table></div>';
    }

    function renderDetailHistory(a) {
        var h = (a.history || []).slice(-12).reverse();
        els.history.innerHTML = h.length ? h.map(function (e) {
            return '<li><span class="mb-h-when" title="' + esc(e.at || '') + '">' + esc(L.fmt.dateTime(e.at)) + '</span>' +
                '<span class="mb-h-event">' + esc(e.event || '') + '</span>' + (e.run ? '<span class="mb-mono">' + esc(e.run) + '</span>' : '') +
                (e.note ? '<span class="mb-h-note">' + esc(e.note) + '</span>' : '') + '</li>';
        }).join('') : '<li class="mb-sub">No history yet.</li>';
    }

    /* ============================================================
       3D VIEWER — one reused renderer; loop only while the drawer is open
       ============================================================ */
    var V = { T: null, renderer: null, scene: null, camera: null, controls: null, grid: null, model: null, raf: null, ro: null, url: null, token: 0 };

    function parseColor(s) {
        s = (s || '').trim();
        var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
        if (m) {
            var h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
            return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
        }
        m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/i.exec(s);
        if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
        return null;
    }
    /** Read a theme token from the viewer element (scoped tokens apply) and flatten alpha over `over` */
    function tokenInt(name, over, fallback) {
        var c = parseColor(getComputedStyle(els.viewer || document.documentElement).getPropertyValue(name)) || parseColor(fallback);
        var bg = over || { r: 255, g: 255, b: 255 };
        var r = Math.round(c.r * c.a + bg.r * (1 - c.a)), g = Math.round(c.g * c.a + bg.g * (1 - c.a)), b = Math.round(c.b * c.a + bg.b * (1 - c.a));
        return { int: (r << 16) | (g << 8) | b, rgb: { r: r, g: g, b: b } };
    }
    function viewerTheme() {
        if (!V.scene || !V.T) return;
        var bg = tokenInt('--panel-3', null, '#808080');
        V.scene.background = new V.T.Color(bg.int);
        if (V.grid) { V.scene.remove(V.grid); V.grid.geometry.dispose(); V.grid.material.dispose(); }
        V.grid = new V.T.GridHelper(10, 20, tokenInt('--faint', bg.rgb, '#888888').int, tokenInt('--line-strong', bg.rgb, '#999999').int);
        if (V.gridOff === undefined) { try { V.gridOff = localStorage.getItem('mb-grid-off') === '1'; } catch (e) { V.gridOff = false; } }
        V.grid.visible = !V.gridOff;
        syncGridBtn();
        V.scene.add(V.grid);
        viewerRenderOnce();
    }
    function setOverlay(html) {
        els.overlay.innerHTML = html || '';
        els.overlay.hidden = !html;
    }

    function updateViewer(a) {
        var r = findRun(a, detail.run);
        if (!r) { viewerShowModel(null); setOverlay('<div class="l-empty"><h3>No runs</h3><p>Rebuild to generate run-001.</p></div>'); return; }
        if (inFlight(r)) { viewerShowModel(null); setOverlay('<div class="l-empty"><span class="l-pill accent">' + esc(r.status) + '</span><p>' + esc(r.id) + ' is ' + esc(r.status) + ' in ComfyUI. It appears here when the collector picks it up.</p></div>'); return; }
        if (r.status === 'failed') { viewerShowModel(null); setOverlay('<div class="l-empty"><h3>' + esc(r.id) + ' failed</h3><p>' + esc(r.error || 'No error text') + '</p></div>'); return; }
        if (!r.modelUrl) { viewerShowModel(null); setOverlay('<div class="l-empty"><h3>No model file</h3><p>This run has no model.glb.</p></div>'); return; }
        viewerShowModel(r.modelUrl);
    }

    function viewerShowModel(url) {
        var token = ++V.token;
        if (!url) { clearModel(); V.url = null; viewerStopLoop(); return; }
        if (V.url === url && V.model) { setOverlay(''); viewerAttach(); return; }
        setOverlay('<div class="l-skeleton mb-v-skel"></div>');
        L.loadThree().then(function (T) {
            if (token !== V.token || !detail) return;
            if (!viewerEnsure(T)) { setOverlay('<div class="l-empty"><h3>WebGL unavailable</h3><p>This browser could not create a 3D context.</p></div>'); return; }
            viewerAttach();
            new T.GLTFLoader().load(url, function (gltf) {
                if (token !== V.token || !detail) { disposeObject(gltf.scene); return; }
                // Same model, another run: keep the exact camera so runs compare at the same angle
                var keep = V.model && V.modelAsset === detail.id
                    ? { pos: V.camera.position.clone(), tgt: V.controls.target.clone(), near: V.camera.near, far: V.camera.far } : null;
                clearModel();
                V.model = gltf.scene;
                V.url = url;
                V.scene.add(gltf.scene);
                V.modelAsset = detail.id;
                if (keep) {
                    V.camera.position.copy(keep.pos); V.controls.target.copy(keep.tgt);
                    V.camera.near = keep.near; V.camera.far = keep.far; V.camera.updateProjectionMatrix();
                    V.controls.update();
                } else fitCamera(T, gltf.scene);
                setOverlay('');
                viewerStartLoop();
            }, undefined, function (err) {
                if (token !== V.token) return;
                console.warn('[ModelsBoard] model load failed', err);
                setOverlay('<div class="l-empty"><h3>Model failed to load</h3><p>' + esc((err && err.message) || url) + '</p></div>');
            });
        }).catch(function (err) {
            if (token === V.token) setOverlay('<div class="l-empty"><h3>3D viewer unavailable</h3><p>' + esc(err.message) + '</p></div>');
        });
    }

    function viewerEnsure(T) {
        if (V.renderer) return true;
        var r;
        try { r = new T.WebGLRenderer({ antialias: true }); } catch (e) { return false; }
        V.T = T;
        r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        r.outputEncoding = T.sRGBEncoding;               // r137 API
        r.toneMapping = T.ACESFilmicToneMapping;
        r.toneMappingExposure = 1.5;
        V.renderer = r;
        V.scene = new T.Scene();
        V.camera = new T.PerspectiveCamera(45, 1, 0.01, 1000);
        V.camera.position.set(0, 1.5, 3);
        V.controls = new T.OrbitControls(V.camera, r.domElement);
        V.controls.enableDamping = true;
        V.controls.dampingFactor = 0.08;
        V.scene.add(new T.AmbientLight(0xffffff, 0.9));
        var d1 = new T.DirectionalLight(0xffffff, 1.4); d1.position.set(3, 5, 4); V.scene.add(d1);
        var d2 = new T.DirectionalLight(0xc8c8ff, 0.5); d2.position.set(-3, 2, -4); V.scene.add(d2);
        viewerTheme();
        V.ro = new ResizeObserver(viewerResize);
        r.domElement.addEventListener('webglcontextlost', function (ev) {
            ev.preventDefault();
            viewerStopLoop();
            V.url = null;
            setOverlay('<div class="l-empty"><h3>3D view was reset by the graphics driver</h3><p>Pick the run again to reload it.</p></div>');
        });
        return true;
    }
    function viewerAttach() {
        if (!V.renderer) return;
        var c = V.renderer.domElement;
        if (c.parentNode !== els.viewer) els.viewer.insertBefore(c, els.overlay);
        V.ro.disconnect();
        V.ro.observe(els.viewer);
        viewerResize();
        if (V.model) viewerStartLoop();
    }
    function viewerResize() {
        if (!V.renderer || !els.viewer) return;
        var w = els.viewer.clientWidth, h = els.viewer.clientHeight;
        if (w < 2 || h < 2) return;
        V.camera.aspect = w / h;
        V.camera.updateProjectionMatrix();
        V.renderer.setSize(w, h);
        viewerRenderOnce();
    }
    function viewerRenderOnce() { if (V.renderer && !V.raf) V.renderer.render(V.scene, V.camera); }
    function viewerStartLoop() {
        if (V.raf || !visible || !detail || !V.renderer) return;
        var tick = function () {
            V.raf = requestAnimationFrame(tick);
            V.controls.update();
            V.renderer.render(V.scene, V.camera);
        };
        V.raf = requestAnimationFrame(tick);
    }
    function viewerStopLoop() { if (V.raf) cancelAnimationFrame(V.raf); V.raf = null; }
    function fitCamera(T, obj) {
        var box = new T.Box3().setFromObject(obj);
        var center = box.getCenter(new T.Vector3());
        var size = box.getSize(new T.Vector3());
        var dist = Math.max(size.x, size.y, size.z, 0.001) * 2.2;
        V.camera.near = dist / 200; V.camera.far = dist * 200; V.camera.updateProjectionMatrix();
        V.camera.position.set(center.x + dist * 0.3, center.y + dist * 0.3, center.z + dist * 0.85);
        V.controls.target.copy(center);
        V.controls.update();
    }
    function disposeObject(obj) {
        if (!obj) return;
        obj.traverse(function (o) {
            if (o.geometry) o.geometry.dispose();
            if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(function (m) {
                for (var k in m) { if (m[k] && m[k].isTexture) m[k].dispose(); }
                m.dispose();
            });
        });
    }
    function clearModel() {
        if (V.model) { V.scene.remove(V.model); disposeObject(V.model); V.model = null; }
    }
    /** Drawer closed: stop drawing, free the model, keep the renderer for the next open */
    function viewerStop() {
        V.token++;
        viewerStopLoop();
        clearModel();
        V.url = null;
        if (V.ro) V.ro.disconnect();
        if (V.renderer && V.renderer.domElement.parentNode) V.renderer.domElement.parentNode.removeChild(V.renderer.domElement);
    }
    /** Sub-view hidden: free the GPU context entirely */
    function viewerDispose() {
        viewerStop();
        if (!V.renderer) return;
        if (V.grid) { V.grid.geometry.dispose(); V.grid.material.dispose(); }
        V.controls.dispose();
        V.renderer.dispose();
        V.renderer.forceContextLoss();
        V = { T: null, renderer: null, scene: null, camera: null, controls: null, grid: null, model: null, raf: null, ro: null, url: null, token: V.token + 1 };
    }

    /* ============================================================
       ACTIONS
       ============================================================ */
    function runAction(act, b) {
        var a = detail && findAsset(detail.id);
        if (!a) return;
        var r = findRun(a, detail.run);
        switch (act) {
            case 'approve': return doApprove(a, r);
            case 'grid-toggle': return toggleGrid();
            case 'rebuild': return openRebuildMenu(a, b);
            case 'choose': return doChoose(a, r, b);
            case 'delete-run': return doDeleteRun(a, r);
            case 'reject': return openRejectModal(a);
            case 'restore': return doRestore(a, b);
            case 'variant': return openVariantModal(a);
            case 'rename': return openRenameModal(a);
            case 'star': return doStar(a);
            case 'games': return openGamesModal(a);
            case 'sync': return openSyncModal(a);
            case 'open-folder': return doOpenFolder(a);
            case 'copy-path': return doCopyPath(a);
            case 'games-refresh': return loadDetailGames();
            case 'goto-source': if (findAsset(a.variantOf)) openDetail(a.variantOf); else L.toast('Source model ' + a.variantOf + ' is not on the board', 'warn'); return;
        }
    }

    function formBody(html) { var d = document.createElement('div'); d.className = 'mb-modal-body'; d.innerHTML = html; return d; }
    function setBusy(m, label) {
        var p = m.el.querySelector('.l-modal-foot .primary, .l-modal-foot .danger');
        if (p) { p.disabled = !!label; if (label) { p._label = p._label || p.textContent; p.textContent = label; } else if (p._label) p.textContent = p._label; }
    }
    function categoryOptions(sel) {
        var cats = categories();
        if (sel && cats.indexOf(sel) === -1) cats.push(sel);
        return cats.map(function (c) { return '<option value="' + esc(c) + '"' + (c === sel ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('');
    }
    function faceFields(def) {
        def = def || 20000;
        var isPreset = FACE_PRESETS.some(function (p) { return p.faces === def; });
        return '<label class="l-field">Face count<select class="l-select" data-f="preset">' +
            FACE_PRESETS.map(function (p) { return '<option value="' + p.faces + '"' + (p.faces === def ? ' selected' : '') + '>' + esc(p.label) + ' (' + p.faces.toLocaleString() + ' faces)</option>'; }).join('') +
            '<option value="custom"' + (isPreset ? '' : ' selected') + '>Custom…</option></select></label>' +
            '<label class="l-field" data-f="custom-row"' + (isPreset ? ' hidden' : '') + '>Custom face count' +
            '<input class="l-input" type="number" data-f="custom" value="' + esc(def) + '" min="1000" max="300000" step="1000"></label>';
    }
    function wireFaces(body) {
        var p = body.querySelector('[data-f="preset"]'), row = body.querySelector('[data-f="custom-row"]');
        p.addEventListener('change', function () { row.hidden = p.value !== 'custom'; });
        return function () {
            var v = p.value === 'custom' ? parseInt(body.querySelector('[data-f="custom"]').value, 10) : parseInt(p.value, 10);
            return v >= 1000 && v <= 300000 ? v : null;
        };
    }

    /* ---- Approve: one click with the panel's name + category; replacing an existing library version asks first ---- */
    function doApprove(a, r) {
        if (!r || r.status !== 'done') return;
        var go = function () {
            api(mpath(a.id, '/approve'), { method: 'POST', body: { run: r.id, category: a.category || 'characters', name: displayName(a) }, errorPrefix: 'Approve failed' }).then(function (res) {
                var lib = (res && res.library) || {};
                L.toast('Approved ' + displayName(a) + ' (' + r.id + ') → library v' + (lib.version || '?'), 'ok');
                if (res && res.asset) upsert(res.asset); else refreshAsset(a.id);
                closeDetail();
            }).catch(function () {});
        };
        if (a.approvedVersion) {
            L.confirm('The library already has ' + displayName(a) + ' v' + a.approvedVersion + (a.chosenRun ? ' (from ' + a.chosenRun + ')' : '') +
                '. Replace it with ' + r.id + ' as v' + (a.approvedVersion + 1) + '? Games using it will show "update available".',
                { title: 'Replace library version?', okLabel: 'Replace with ' + r.id }).then(function (ok) { if (ok) go(); });
        } else go();
    }
    function toggleGrid() {
        V.gridOff = !V.gridOff;
        try { localStorage.setItem('mb-grid-off', V.gridOff ? '1' : '0'); } catch (e) {}
        if (V.grid) V.grid.visible = !V.gridOff;
        syncGridBtn();
        viewerRenderOnce();
    }
    function syncGridBtn() {
        var b = els.viewer && els.viewer.querySelector('.mb-v-grid');
        if (b) { b.setAttribute('aria-pressed', V.gridOff ? 'false' : 'true'); b.classList.toggle('is-off', !!V.gridOff); }
    }

    /* ---- Approve (old modal, kept but unused) ---- */
    function openApproveModal(a, r) {
        if (!r || r.status !== 'done') return;
        var body = formBody(
            '<p class="mb-p">Copy <b class="mb-mono">' + esc(r.id) + '</b> of <b>' + esc(displayName(a)) + '</b> into the master library ' +
            '(<span class="mb-mono">shared_assets/3d/&lt;category&gt;/' + esc(a.id) + '/</span>) and rebuild the catalog.</p>' +
            (a.approvedVersion ? '<p class="mb-p mb-warn">The library already holds v' + esc(a.approvedVersion) + (a.chosenRun ? ' (from ' + esc(a.chosenRun) + ')' : '') +
                '. This replaces it as v' + esc(a.approvedVersion + 1) + '; every game that uses it will show “update available”.</p>' : '') +
            '<div class="mb-form-grid">' +
              '<label class="l-field">Category<select class="l-select" data-f="category">' + categoryOptions(a.category || 'characters') + '</select></label>' +
              '<label class="l-field">Display name<input class="l-input" data-f="name" value="' + esc(displayName(a)) + '" maxlength="80"></label>' +
            '</div>');
        var m = L.modal({
            title: 'Approve ' + r.id,
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Approve ' + r.id, kind: 'primary', onClick: function () {
                    setBusy(m, 'Approving…');
                    var cat = body.querySelector('[data-f="category"]').value;
                    var name = body.querySelector('[data-f="name"]').value.trim();
                    api(mpath(a.id, '/approve'), { method: 'POST', body: { run: r.id, category: cat, name: name || undefined }, errorPrefix: 'Approve failed' }).then(function (res) {
                        m.close();
                        var lib = (res && res.library) || {};
                        L.toast('Approved ' + r.id + ' → library v' + (lib.version || '?') + (lib.dir ? ' (' + lib.dir + ')' : ''), 'ok');
                        if (res && res.asset) upsert(res.asset); else refreshAsset(a.id);
                        loadDetailGames();
                    }).catch(function () { setBusy(m, null); });
                    return false;
                } }
            ]
        });
    }

    /* ---- Rebuild ---- */
    function openRebuildMenu(a, anchor) {
        L.menu(anchor, FACE_PRESETS.map(function (p) {
            return { label: p.label + ' — ' + p.faces.toLocaleString() + ' faces', icon: 'cube', onClick: function () { doGenerate(a, p.faces); } };
        }).concat(['-', { label: 'Custom face count…', icon: 'edit', onClick: function () { openCustomRebuild(a); } }]));
    }
    function openCustomRebuild(a) {
        var body = formBody('<p class="mb-p">Queue a new run for <b>' + esc(displayName(a)) + '</b>. Earlier runs are kept.</p>' + faceFields(a.faceCount || 20000));
        var read = wireFaces(body);
        L.modal({
            title: 'Rebuild ' + a.id,
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Queue run', kind: 'primary', onClick: function () {
                    var f = read();
                    if (!f) { L.toast('Face count must be between 1,000 and 300,000', 'warn'); return false; }
                    doGenerate(a, f);
                } }
            ]
        });
    }
    function doGenerate(a, faces) {
        api(mpath(a.id, '/generate'), { method: 'POST', body: { faceCount: faces }, errorPrefix: 'Rebuild failed' }).then(function (res) {
            var runs = runsOf(res);
            var last = runs.length ? runs[runs.length - 1].id : 'new run';
            L.toast('Queued ' + last + ' for ' + a.id + ' (' + faces.toLocaleString() + ' faces)', 'ok');
            upsert(res);
            if (detail && detail.id === a.id && runs.length) selectRun(last);
        }).catch(function () {});
    }

    /* ---- Choose / delete run ---- */
    function doChoose(a, r, b) {
        if (!r) return;
        L.busy(b, api(mpath(a.id, '/runs/' + encodeURIComponent(r.id) + '/choose'), { method: 'POST', body: {}, errorPrefix: 'Choose failed' }).then(function (res) {
            L.toast(r.id + ' is now the chosen run', 'ok');
            upsert(res);
        }).catch(function () {}));
    }
    function doDeleteRun(a, r) {
        if (!r) return;
        var chosenNote = a.chosenRun === r.id ? ' It is the chosen run.' : '';
        L.confirm('Move ' + r.id + ' of ' + a.id + ' to pipeline/trash? Nothing is hard-deleted.' + chosenNote, { title: 'Delete ' + r.id, okLabel: 'Delete run', danger: true }).then(function (ok) {
            if (!ok) return;
            api(mpath(a.id, '/runs/' + encodeURIComponent(r.id)), { method: 'DELETE', errorPrefix: 'Delete failed' }).then(function (res) {
                L.toast(r.id + ' moved to trash', 'ok');
                if (detail && detail.id === a.id) detail.run = null;
                upsert(res);
            }).catch(function () {});
        });
    }

    /* ---- Reject / restore ---- */
    function openRejectModal(a) {
        var body = formBody('<p class="mb-p">Move <b>' + esc(displayName(a)) + '</b> (all runs) to <span class="mb-mono">concepts/rejected/' + esc(a.id) + '/</span>. You can restore it later.</p>' +
            '<label class="l-field">Note (optional)<textarea class="l-textarea" rows="3" data-f="note" placeholder="Why was it rejected?"></textarea></label>');
        var m = L.modal({
            title: 'Reject ' + a.id,
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Reject', kind: 'danger', onClick: function () {
                    setBusy(m, 'Rejecting…');
                    api(mpath(a.id, '/reject'), { method: 'POST', body: { note: body.querySelector('[data-f="note"]').value.trim() }, errorPrefix: 'Reject failed' }).then(function () {
                        m.close();
                        L.toast(a.id + ' rejected', 'info', { action: { label: 'Undo', onClick: function () { doRestore(a); } } });
                        refreshAsset(a.id);
                    }).catch(function () { setBusy(m, null); });
                    return false;
                } }
            ]
        });
    }
    function doRestore(a, b) {
        L.busy(b, api(mpath(a.id, '/restore'), { method: 'POST', body: {}, errorPrefix: 'Restore failed' }).then(function (res) {
            L.toast(a.id + ' restored', 'ok');
            if (res && res.id) upsert(res); else refreshAsset(a.id);
        }).catch(function () {}));
    }

    /* ---- Variant / rename / star ---- */
    function openVariantModal(a) {
        var body = formBody('<p class="mb-p">A variant copies the concept into a new model with no runs, e.g. <span class="mb-mono">knight</span> → <span class="mb-mono">knight_ragnorak</span>. Per-game differences live in the library as variants, never as edits inside a game.</p>' +
            '<div class="mb-form-grid">' +
              '<label class="l-field">New id<input class="l-input mb-mono" data-f="id" value="' + esc(a.id + '_') + '" maxlength="64" spellcheck="false" autofocus></label>' +
              '<label class="l-field">Name (optional)<input class="l-input" data-f="name" maxlength="80"></label>' +
            '</div><p class="mb-hint" data-f="err">Letters, digits, _ and - only (max 64).</p>');
        var input = body.querySelector('[data-f="id"]');
        var err = body.querySelector('[data-f="err"]');
        function valid() {
            var v = input.value.trim();
            var bad = !ID_RE.test(v) ? 'Letters, digits, _ and - only (max 64).' : findAsset(v) ? 'A model with this id already exists.' : '';
            err.textContent = bad || 'Looks good.';
            err.classList.toggle('bad', !!bad);
            return bad ? null : v;
        }
        input.addEventListener('input', valid);
        setTimeout(function () { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 0);
        var m = L.modal({
            title: 'Make variant of ' + a.id,
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Create variant', kind: 'primary', onClick: function () {
                    var id = valid();
                    if (!id) { input.focus(); return false; }
                    setBusy(m, 'Creating…');
                    var name = body.querySelector('[data-f="name"]').value.trim();
                    api(mpath(a.id, '/variant'), { method: 'POST', body: { newId: id, name: name || undefined }, errorPrefix: 'Variant failed' }).then(function (res) {
                        m.close();
                        L.toast('Created variant ' + id, 'ok');
                        upsert(res);
                        openDetail(res.id || id);
                    }).catch(function () { setBusy(m, null); });
                    return false;
                } }
            ]
        });
    }
    function openRenameModal(a) {
        var body = formBody('<label class="l-field">Display name<input class="l-input" data-f="name" value="' + esc(displayName(a)) + '" maxlength="80" autofocus></label>' +
            '<p class="mb-hint">The id <span class="mb-mono">' + esc(a.id) + '</span> and folder stay the same.</p>');
        var input = body.querySelector('input');
        function save() {
            var v = input.value.trim();
            if (!v) { input.focus(); return false; }
            api(mpath(a.id), { method: 'PATCH', body: { name: v }, errorPrefix: 'Rename failed' }).then(function (res) { L.toast('Renamed to ' + v, 'ok'); upsert(res); }).catch(function () {});
        }
        var m = L.modal({ title: 'Rename ' + a.id, body: body, actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Save', kind: 'primary', onClick: save }] });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); if (save() !== false) m.close(); } });
    }
    function doStar(a) {
        api(mpath(a.id), { method: 'PATCH', body: { starred: !a.starred }, errorPrefix: 'Star failed' }).then(upsert).catch(function () {});
    }

    /* ---- Games… : checklist → dry run (planned edits) → confirm → save ---- */
    function openGamesModal(a) {
        var chosen = (a.games || []).slice();
        var body = formBody('<div class="l-skeleton mb-games-skel"></div>');
        var step = 'pick';
        var m = L.modal({
            title: 'Games for ' + displayName(a),
            body: body,
            wide: true,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Review changes', kind: 'primary', onClick: function () { next(); return false; } }
            ]
        });
        var primary = m.el.querySelector('.l-modal-foot .primary');
        var back = document.createElement('button');
        back.type = 'button'; back.className = 'l-btn ghost'; back.textContent = 'Back'; back.hidden = true;
        primary.parentNode.insertBefore(back, primary);
        back.addEventListener('click', function () { step = 'pick'; renderPick(); });

        function renderPick() {
            back.hidden = true;
            primary.disabled = !libGames;
            primary.textContent = 'Review changes';
            if (!libGames) return;
            if (!libGames.length) { body.innerHTML = '<div class="l-empty"><h3>No games found</h3><p>No game folders were discovered by asset_sync.</p></div>'; primary.disabled = true; return; }
            body.innerHTML = '<p class="mb-p">Each game gets one package (<span class="mb-mono">&lt;gameId&gt;-models</span>) in <span class="mb-mono">shared_assets/packages.json</span>. ' +
                'Lumina shows the planned <span class="mb-mono">game.config.json</span> edits before anything is written.</p>' +
                '<div class="mb-checklist">' + libGames.slice().sort(function (x, y) { return (x.name || x.id).localeCompare(y.name || y.id); }).map(function (g) {
                    return '<label class="l-check mb-check-row"><input type="checkbox" value="' + esc(g.id) + '"' + (chosen.indexOf(g.id) !== -1 ? ' checked' : '') + '>' +
                        '<span class="mb-check-name">' + esc(g.name || g.id) + '</span><span class="mb-mono mb-sub">' + esc(g.id) + '</span>' +
                        (g.sharedAssetsEnabled === false ? '<span class="l-pill warn">shared assets off</span>' : '') +
                        (g.targetDir ? '<span class="mb-sub mb-mono">' + esc(g.targetDir) + '</span>' : '') + '</label>';
                }).join('') + '</div>';
            body.querySelectorAll('input[type=checkbox]').forEach(function (cb) {
                cb.addEventListener('change', function () {
                    var i = chosen.indexOf(cb.value);
                    if (cb.checked && i === -1) chosen.push(cb.value);
                    if (!cb.checked && i !== -1) chosen.splice(i, 1);
                });
            });
        }
        function next() {
            if (step === 'pick') {
                primary.disabled = true;
                primary.textContent = 'Checking…';
                api(mpath(a.id, '/games'), { method: 'POST', body: { games: chosen, dryRun: true }, errorPrefix: 'Dry run failed' }).then(function (plan) {
                    if (!m.el.isConnected) return;
                    step = 'confirm';
                    renderPlan(plan || {});
                }).catch(function () { primary.disabled = false; primary.textContent = 'Review changes'; });
            } else if (step === 'confirm') {
                primary.disabled = true;
                primary.textContent = 'Saving…';
                api(mpath(a.id, '/games'), { method: 'POST', body: { games: chosen }, errorPrefix: 'Save failed' }).then(function (res) {
                    m.close();
                    var n = ((res && res.configEdits) || []).length;
                    L.toast('Games saved for ' + a.id + (n ? ' · ' + plural(n, 'game.config.json edit') : ''), 'ok');
                    refreshAsset(a.id);
                    loadDetailGames();
                }).catch(function () { primary.disabled = false; primary.textContent = 'Save'; });
            }
        }
        function renderPlan(plan) {
            back.hidden = false;
            primary.disabled = false;
            primary.textContent = 'Save';
            var edits = plan.configEdits || [];
            var pk = plan.packages || {};
            var pkKeys = Object.keys(pk);
            body.innerHTML =
                '<p class="mb-p">Assign <b>' + esc(a.id) + '</b> to ' + (chosen.length ? chosen.map(function (g) { return '<b>' + esc(gameName(g)) + '</b>'; }).join(', ') : '<b>no games</b>') + '.</p>' +
                '<div class="l-label mb-plan-label">Packages (shared_assets/packages.json)</div>' +
                (pkKeys.length ? '<ul class="mb-plan-list">' + pkKeys.map(function (k) {
                    var v = pk[k], assetsIn = v && (v.assets || v.include || v.items);
                    return '<li><span class="mb-mono">' + esc(k) + '</span>' + (Array.isArray(assetsIn) ? ' <span class="mb-sub">' + esc(plural(assetsIn.length, 'asset')) + '</span>' : '') + '</li>';
                }).join('') + '</ul>' : '<p class="mb-sub">No package changes.</p>') +
                '<div class="l-label mb-plan-label">game.config.json edits</div>' +
                (edits.length ? edits.map(function (e) {
                    return '<div class="mb-diff"><div class="mb-diff-head"><b>' + esc(gameName(e.gameId)) + '</b> <span class="mb-mono mb-sub">' + esc(e.file || '') + '</span></div>' +
                        '<div class="mb-diff-cols"><div><span class="mb-diff-tag bad">before</span><pre>' + esc(showJson(e.before)) + '</pre></div>' +
                        '<div><span class="mb-diff-tag ok">after</span><pre>' + esc(showJson(e.after)) + '</pre></div></div></div>';
                }).join('') : '<p class="mb-sub">No game.config.json changes needed — each game already subscribes to its package.</p>') +
                '<p class="mb-hint">Only <span class="mb-mono">sharedAssets.packages</span> is changed. Files are copied into games only when you run <b>Sync to games</b>.</p>';
        }

        loadLibGames().then(function () { if (m.el.isConnected) renderPick(); }).catch(function (err) {
            if (!m.el.isConnected) return;
            body.innerHTML = '<div class="l-empty"><h3>Couldn\'t load games</h3><p>' + esc(err.message) + '</p></div>';
            primary.disabled = true;
        });
    }

    /* ---- Sync to games: dry run → Execute (Force only for locally-modified games) ---- */
    function openSyncModal(a) {
        var status = (detail && detail.id === a.id && detail.games) || null;
        var body = formBody('<div class="l-skeleton mb-games-skel"></div><p class="mb-sub">Running a dry run…</p>');
        var m = L.modal({
            title: 'Sync ' + a.id + ' to games',
            body: body,
            wide: true,
            actions: [
                { label: 'Close', kind: 'ghost' },
                { label: 'Execute', kind: 'primary', onClick: function () { execute(); return false; } }
            ]
        });
        var primary = m.el.querySelector('.l-modal-foot .primary');
        primary.disabled = true;
        var gameIds = [], modified = [];

        var statusP = status ? Promise.resolve(status) : api(mpath(a.id, '/games'), { silent: true }).then(function (d) { return (d && d.games) || []; });
        statusP.then(function (st) {
            status = st;
            gameIds = st.filter(function (g) { return g.assigned; }).map(function (g) { return g.gameId; });
            if (!gameIds.length) gameIds = (a.games || []).slice();
            modified = st.filter(function (g) { return g.assigned && g.status === 'locally-modified'; }).map(function (g) { return g.gameId; });
            if (!gameIds.length) { body.innerHTML = '<div class="l-empty"><h3>No games assigned</h3><p>Use Games… first.</p></div>'; return null; }
            return api('/api/pipeline/library/sync', { method: 'POST', body: { games: gameIds, execute: false }, errorPrefix: 'Dry run failed' });
        }).then(function (res) {
            if (!res || !m.el.isConnected) return;
            body.innerHTML = '<p class="mb-p"><b>Dry run</b> — nothing has been copied yet.</p>' + syncResultHtml(res) +
                (modified.length
                    ? '<div class="mb-force"><label class="l-check"><input type="checkbox" data-f="force"><span>Force overwrite locally-modified copies in ' +
                      modified.map(function (g) { return '<b>' + esc(gameName(g)) + '</b>'; }).join(', ') + '</span></label>' +
                      '<p class="mb-hint mb-warn">Without Force these games are skipped. Force replaces the in-game edits with the library master.</p></div>'
                    : '');
            primary.disabled = false;
        }).catch(function (err) {
            if (!m.el.isConnected) return;
            body.innerHTML = '<div class="l-empty"><h3>Dry run failed</h3><p>' + esc(err.message) + '</p></div>';
        });

        function execute() {
            var forceBox = body.querySelector('[data-f="force"]');
            var force = !!(forceBox && forceBox.checked);
            var normal = gameIds.filter(function (g) { return modified.indexOf(g) === -1; });
            var calls = [];
            if (normal.length) calls.push(api('/api/pipeline/library/sync', { method: 'POST', body: { games: normal, execute: true, force: false }, errorPrefix: 'Sync failed' }));
            if (force && modified.length) calls.push(api('/api/pipeline/library/sync', { method: 'POST', body: { games: modified, execute: true, force: true }, errorPrefix: 'Forced sync failed' }));
            if (!calls.length) { L.toast('Nothing to sync — every assigned game is locally modified. Tick Force to overwrite.', 'warn'); return; }
            primary.disabled = true;
            primary.textContent = 'Syncing…';
            Promise.all(calls).then(function (results) {
                if (!m.el.isConnected) return;
                body.innerHTML = '<p class="mb-p"><b>Done.</b></p>' + results.map(syncResultHtml).join('') +
                    (modified.length && !force ? '<p class="mb-hint mb-warn">Skipped (locally modified): ' + esc(modified.map(gameName).join(', ')) + '</p>' : '');
                primary.hidden = true;
                L.toast('Synced ' + a.id + ' to ' + plural(normal.length + (force ? modified.length : 0), 'game'), 'ok');
                loadDetailGames();
            }).catch(function () { primary.disabled = false; primary.textContent = 'Execute'; });
        }
    }

    /** The sync result shape is "per-game results"; render whatever fields are there */
    function syncResultHtml(res) {
        var list = res && (res.results || res.games || res);
        var rows = [];
        if (Array.isArray(list)) rows = list.map(function (r) { return { id: r.gameId || r.id || r.game || '?', r: r }; });
        else if (list && typeof list === 'object') rows = Object.keys(list).filter(function (k) { return list[k] && typeof list[k] === 'object'; }).map(function (k) { return { id: k, r: list[k] }; });
        if (!rows.length) return '<pre class="mb-pre">' + esc(showJson(res)) + '</pre>';
        return '<div class="mb-sync-list">' + rows.map(function (row) {
            var r = row.r, facts = [], files = [];
            Object.keys(r).forEach(function (k) {
                if (k === 'gameId' || k === 'id' || k === 'game' || k === 'name') return;
                var v = r[k];
                if (typeof v === 'number') facts.push(esc(k) + ' <b class="l-num">' + v + '</b>');
                else if (typeof v === 'boolean') facts.push(esc(k) + ' <b>' + (v ? 'yes' : 'no') + '</b>');
                else if (typeof v === 'string' && v.length < 80) facts.push(esc(k) + ' <b>' + esc(v) + '</b>');
                else if (Array.isArray(v)) {
                    facts.push(esc(k) + ' <b class="l-num">' + v.length + '</b>');
                    v.slice(0, 4).forEach(function (it) { files.push(esc(k) + ': ' + esc(typeof it === 'string' ? it : (it.path || it.file || it.target || it.assetId || showJson(it)))); });
                }
            });
            var bad = r.ok === false || r.error;
            return '<div class="mb-sync-row' + (bad ? ' bad' : '') + '"><div class="mb-sync-head"><b>' + esc(r.name || gameName(row.id)) + '</b><span class="mb-mono mb-sub">' + esc(row.id) + '</span></div>' +
                '<div class="mb-sync-facts">' + (facts.join(' · ') || '<span class="mb-sub">no changes</span>') + '</div>' +
                (files.length ? '<ul class="mb-sync-files">' + files.map(function (f) { return '<li class="mb-mono">' + f + '</li>'; }).join('') + '</ul>' : '') + '</div>';
        }).join('') + '</div>';
    }

    /* ---- Folder / path ---- */
    function doOpenFolder(a) {
        api('/api/open-path', { method: 'POST', body: { path: assetRelDir(a), root: 'project' }, errorPrefix: 'Open folder' }).catch(function () {});
    }
    function doCopyPath(a) {
        var p = a.dir || assetRelDir(a);
        var done = function () { L.toast('Copied ' + p, 'ok'); };
        // Synchronous copy first (works inside the click gesture, never waits on a permission prompt)
        if (fallbackCopy(p)) { done(); return; }
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(p).then(done, function () { L.toast('Copy failed: ' + p, 'bad'); });
        else L.toast('Copy failed: ' + p, 'bad');
    }
    function fallbackCopy(text) {
        var ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', ''); ta.className = 'l-sr';
        document.body.appendChild(ta); ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta);
        return ok;
    }

    /* ---- New from concept (concepts/approved) ---- */
    function openNewModal() {
        var picked = null;
        var body = formBody('<div class="mb-pick-grid"><div class="l-skeleton mb-pick-skel"></div><div class="l-skeleton mb-pick-skel"></div><div class="l-skeleton mb-pick-skel"></div></div>');
        var m = L.modal({
            title: 'New model from concept',
            body: body,
            wide: true,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Create and queue run-001', kind: 'primary', onClick: function () { submit(); return false; } }
            ]
        });
        var primary = m.el.querySelector('.l-modal-foot .primary');
        primary.disabled = true;
        var readFaces = null;

        function idFrom(file) { return file.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64); }
        function render(images) {
            if (!images.length) {
                body.innerHTML = '<div class="l-empty"><h3>No approved concepts</h3><p>Approve concept art in Concept Review first; it lands in pipeline/concepts/approved/.</p></div>';
                return;
            }
            body.innerHTML =
                '<label class="l-search mb-pick-search">' + L.icon('search', 16) + '<span class="l-sr">Filter concepts</span><input type="search" data-f="filter" placeholder="Filter approved concepts" autocomplete="off"></label>' +
                '<div class="mb-pick-grid" role="listbox" aria-label="Approved concepts">' + images.map(function (im) {
                    var url = '/api/pipeline/concepts/image?folder=approved&file=' + encodeURIComponent(im.filename);
                    return '<button type="button" class="mb-pick" role="option" aria-selected="false" data-file="' + esc(im.filename) + '" title="' + esc(im.filename) + '">' +
                        '<span class="mb-pick-img pl-checker"><img src="' + esc(url) + '" alt="" loading="lazy"></span><span class="mb-pick-name">' + esc(im.filename) + '</span></button>';
                }).join('') + '</div>' +
                '<div class="mb-form-grid mb-new-fields">' +
                  '<label class="l-field">Model id<input class="l-input mb-mono" data-f="id" maxlength="64" spellcheck="false" placeholder="pick a concept"></label>' +
                  '<label class="l-field">Name (optional)<input class="l-input" data-f="name" maxlength="80"></label>' +
                  faceFields(20000) +
                '</div><p class="mb-hint" data-f="err">The concept image is moved into the new model folder.</p>';
            readFaces = wireFaces(body);
            var grid = body.querySelector('.mb-pick-grid');
            var idIn = body.querySelector('[data-f="id"]');
            grid.addEventListener('click', function (e) {
                var b = e.target.closest('.mb-pick');
                if (!b) return;
                picked = b.getAttribute('data-file');
                grid.querySelectorAll('.mb-pick').forEach(function (x) { x.setAttribute('aria-selected', x === b ? 'true' : 'false'); });
                idIn.value = idFrom(picked);
                validate();
            });
            idIn.addEventListener('input', validate);
            body.querySelector('[data-f="filter"]').addEventListener('input', function (e) {
                var t = e.target.value.trim().toLowerCase();
                grid.querySelectorAll('.mb-pick').forEach(function (x) { x.hidden = t && x.getAttribute('data-file').toLowerCase().indexOf(t) === -1; });
            });
        }
        function validate() {
            var err = body.querySelector('[data-f="err"]');
            var id = body.querySelector('[data-f="id"]').value.trim();
            var bad = !picked ? 'Pick a concept.' : !ID_RE.test(id) ? 'Id: letters, digits, _ and - only (max 64).' : findAsset(id) ? 'A model with this id already exists.' : '';
            err.textContent = bad || 'The concept image is moved into the new model folder.';
            err.classList.toggle('bad', !!bad);
            primary.disabled = !!bad;
            return !bad;
        }
        function submit() {
            if (!validate()) return;
            var faces = readFaces && readFaces();
            if (!faces) { L.toast('Face count must be between 1,000 and 300,000', 'warn'); return; }
            var id = body.querySelector('[data-f="id"]').value.trim();
            var name = body.querySelector('[data-f="name"]').value.trim();
            primary.disabled = true;
            primary.textContent = 'Queueing…';
            api(API, { method: 'POST', body: { fromConcept: picked, id: id, name: name || undefined, faceCount: faces }, errorPrefix: 'Create failed' }).then(function (res) {
                m.close();
                L.toast('Created ' + (res.id || id) + ' and queued run-001', 'ok');
                upsert(res);
                openDetail(res.id || id);
            }).catch(function () { primary.disabled = false; primary.textContent = 'Create and queue run-001'; });
        }
        api('/api/pipeline/concepts?folder=approved', { silent: true }).then(function (d) {
            if (m.el.isConnected) render((d && d.images) || []);
        }).catch(function (err) {
            if (m.el.isConnected) body.innerHTML = '<div class="l-empty"><h3>Couldn\'t load approved concepts</h3><p>' + esc(err.message) + '</p></div>';
        });
    }

    /* ============================================================
       KEYBOARD — routed from PipelineTab while Models is visible
       ============================================================ */
    function cardGrid() {
        return Array.prototype.map.call(els.board.querySelectorAll('.mb-col'), function (col) {
            return Array.prototype.slice.call(col.querySelectorAll('.mb-card'));
        });
    }
    function moveFocus(key) {
        var grid = cardGrid();
        var cur = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.mb-card') : null;
        var ci = -1, ri = -1;
        if (cur) grid.forEach(function (col, i) { var j = col.indexOf(cur); if (j !== -1) { ci = i; ri = j; } });
        if (ci === -1) {
            for (var s = 0; s < grid.length; s++) if (grid[s].length) { grid[s][0].focus(); return true; }
            return false;
        }
        if (key === 'ArrowUp' && ri > 0) grid[ci][ri - 1].focus();
        else if (key === 'ArrowDown' && ri < grid[ci].length - 1) grid[ci][ri + 1].focus();
        else if (key === 'ArrowLeft' || key === 'ArrowRight') {
            var d = key === 'ArrowLeft' ? -1 : 1;
            for (var c = ci + d; c >= 0 && c < grid.length; c += d) {
                if (grid[c].length) { grid[c][Math.min(ri, grid[c].length - 1)].focus(); break; }
            }
        }
        var f = document.activeElement;
        if (f && f.scrollIntoView && f.classList.contains('mb-card')) f.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return true;
    }

    function handleKey(e) {
        if (!visible || !rootEl || e.defaultPrevented) return;
        if (document.querySelector('.l-menu')) return;              // a popover menu owns the keyboard
        if (L.isTyping(e)) {
            if (e.key === 'Escape' && rootEl.contains(e.target)) { e.preventDefault(); e.target.blur(); }
            return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (detail) {
            if (e.key === 'Escape') { e.preventDefault(); closeDetail(); }
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                if (e.target && e.target.closest && e.target.closest('canvas')) return;
                var a = findAsset(detail.id), runs = runsOf(a);
                var i = runs.findIndex(function (r) { return r.id === detail.run; });
                var n = runs[i + (e.key === 'ArrowLeft' ? -1 : 1)];
                if (n) { e.preventDefault(); selectRun(n.id); }
            } else if (e.key === 's' || e.key === 'S') { e.preventDefault(); var sa = findAsset(detail.id); if (sa) doStar(sa); }
            return;
        }
        if (e.key === '/') { e.preventDefault(); els.search.focus(); return; }
        if (e.key === 'n' || e.key === 'N') { e.preventDefault(); openNewModal(); return; }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            if (moveFocus(e.key)) e.preventDefault();
            return;
        }
        var card = e.target && e.target.closest ? e.target.closest('.mb-card') : null;
        if ((e.key === 'Enter' || e.key === ' ') && card) { e.preventDefault(); openDetail(card.getAttribute('data-id')); }
    }

    /* ============================================================
       PUBLIC
       ============================================================ */
    var sseOff = null;
    function init(host) {
        rootEl = typeof host === 'string' ? document.getElementById(host) : host;
        if (!rootEl) return;
        build();
        renderAll();
        if (!sseOff) sseOff = L.sse.on('pipeline-updated', onPipelineUpdated);
    }
    function onShow() {
        if (!rootEl) return;
        visible = true;
        libGames = null;
        loadLibGames().then(function () { renderBoard(); if (detail) renderDetailHead(); }).catch(function () {});
        load();
        if (detail) { renderDetail(); loadDetailGames(); }
    }
    function onHide() {
        visible = false;
        if (stopJobPoll) { stopJobPoll(); stopJobPoll = null; }
        viewerDispose();
        L.closeMenu && L.closeMenu();
    }
    function refresh() {
        if (!rootEl) return Promise.resolve();
        var p = load();
        if (detail) loadDetailGames();
        return p;
    }
    /** Open a model's detail from elsewhere (Concept Review → "View in Models") */
    function open(id) {
        if (!rootEl) return;
        if (findAsset(id)) { openDetail(id); return; }
        load().then(function () {
            if (findAsset(id)) openDetail(id);
            else if (id) { els.search.value = id; q = id.toLowerCase(); renderBoard(); }
        });
    }

    return {
        init: init,
        onShow: onShow,
        onHide: onHide,
        refresh: refresh,
        handleKey: handleKey,
        open: open,
        // Test hook only: route API calls through fn(path, opts) → Promise (used by a scratch
        // mock during development; nothing in the app sets it). Pass null to restore the server.
        _setTransport: function (fn) { transport = typeof fn === 'function' ? fn : null; assets = []; libGames = null; jobs = []; dirty = true; if (visible) load(); }
    };
})();
