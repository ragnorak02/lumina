/* ============================================================
   audio-tab.js — Audio library tab for LUMINA
   3 panes: library list (search, category/format/game filters,
   sort) · player (real <audio> playback, decoded waveform,
   scrub, volume, loop) · detail (file info, games, actions).
   Data: GET /api/audio, streams via /api/audio/file?id=
   ============================================================ */

var AudioTab = (function () {
    'use strict';

    var L = window.Lumina;
    var esc = L.esc;

    var CATEGORIES = [
        { id: 'all', label: 'All' },
        { id: 'music', label: 'Music' },
        { id: 'sfx', label: 'SFX' },
        { id: 'ambient', label: 'Ambient' },
        { id: 'ui', label: 'UI' },
        { id: 'other', label: 'Other' }
    ];
    var CAT_COLOR = { music: '--c-purple', sfx: '--c-orange', ambient: '--c-teal', ui: '--c-blue', other: '--c-slate' };
    var CAT_LABEL = { music: 'Music', sfx: 'SFX', ambient: 'Ambient', ui: 'UI', other: 'Other' };
    var MAX_DECODE_BYTES = 30 * 1024 * 1024;
    var PEAK_BUCKETS = 600;
    var PREFS_KEY = 'lumina-audio-prefs';

    /* ---- State ---- */
    var root = null;
    var els = {};
    var files = [];
    var scannedAt = null;
    var loadState = 'idle';        // idle | loading | ready | error
    var loadError = '';
    var gameNames = {};            // gameId -> display name
    var selectedId = null;
    var filters = { q: '', category: 'all', format: '', game: '', sort: 'name' };
    var prefs = { volume: 0.8, loop: false };
    var audio = null;
    var peaksCache = {};           // id -> Float32Array | 'big' | 'error'
    var decoding = {};             // id -> true while decoding
    var audioCtx = null;
    var rafId = null;
    var hoverX = null;
    var visible = false;
    var unbindKeys = null;

    /* ---- Prefs (per-viewer convenience) ---- */
    function loadPrefs() {
        try {
            var p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
            if (typeof p.volume === 'number') prefs.volume = Math.max(0, Math.min(1, p.volume));
            if (typeof p.loop === 'boolean') prefs.loop = p.loop;
            if (p.sort) filters.sort = p.sort;
        } catch (e) {}
    }
    function savePrefs() {
        try { localStorage.setItem(PREFS_KEY, JSON.stringify({ volume: prefs.volume, loop: prefs.loop, sort: filters.sort })); } catch (e) {}
    }

    /* ---- Helpers ---- */
    function fmtDur(s) {
        if (s === null || s === undefined || isNaN(s) || !isFinite(s)) return '—';
        s = Math.max(0, s);
        var m = Math.floor(s / 60), sec = s - m * 60;
        if (s < 10) return m + ':' + (sec < 10 ? '0' : '') + sec.toFixed(1);
        return m + ':' + (Math.floor(sec) < 10 ? '0' : '') + Math.floor(sec);
    }
    function byId(id) {
        for (var i = 0; i < files.length; i++) if (files[i].id === id) return files[i];
        return null;
    }
    function gameName(id) { return gameNames[id] || id; }
    function displayName(f) { return f.name.replace(/\.[^.]+$/, ''); }
    function sourceLabel(f) { return f.root === 'shared' ? 'Shared assets' : gameName(f.game); }
    function q(sel) { return root.querySelector(sel); }

    function filtered() {
        var needle = filters.q.trim().toLowerCase();
        var out = files.filter(function (f) {
            if (filters.category !== 'all' && f.category !== filters.category) return false;
            if (filters.format && f.format !== filters.format) return false;
            if (filters.game === '__shared' && f.root !== 'shared') return false;
            if (filters.game && filters.game !== '__shared' && f.game !== filters.game) return false;
            if (needle && (f.name + ' ' + f.path + ' ' + sourceLabel(f)).toLowerCase().indexOf(needle) === -1) return false;
            return true;
        });
        var s = filters.sort;
        out.sort(function (a, b) {
            if (s === 'recent') return (b.mtime || '').localeCompare(a.mtime || '');
            if (s === 'size') return (b.size || 0) - (a.size || 0);
            if (s === 'duration') return (b.duration || 0) - (a.duration || 0);
            if (s === 'game') {
                var c = sourceLabel(a).localeCompare(sourceLabel(b));
                if (c) return c;
            }
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        });
        return out;
    }

    /* ============================================================
       SKELETON
       ============================================================ */
    function buildSkeleton(container) {
        root = document.createElement('div');
        root.className = 'au-app';
        root.innerHTML =
            '<section class="l-card au-list-card" aria-label="Audio library">' +
                '<div class="l-card-head">' +
                    '<h2 class="l-card-title">Library</h2>' +
                    '<span class="l-pill au-count">…</span>' +
                    '<span class="shell-spacer"></span>' +
                    '<button type="button" class="l-icon-btn sm ghost au-refresh" title="Rescan audio folders" aria-label="Rescan audio folders">' + L.icon('refresh', 16) + '</button>' +
                '</div>' +
                '<div class="au-filters">' +
                    '<label class="l-search au-search">' + L.icon('search', 16) +
                        '<input type="search" placeholder="Search name, path, game…" aria-label="Search audio"></label>' +
                    '<div class="au-cats" role="group" aria-label="Category"></div>' +
                    '<div class="au-selects">' +
                        '<select class="l-select au-format" aria-label="Format"></select>' +
                        '<select class="l-select au-game" aria-label="Game"></select>' +
                        '<select class="l-select au-sort" aria-label="Sort">' +
                            '<option value="name">Name</option>' +
                            '<option value="game">Game</option>' +
                            '<option value="recent">Recently changed</option>' +
                            '<option value="duration">Longest</option>' +
                            '<option value="size">Largest</option>' +
                        '</select>' +
                    '</div>' +
                '</div>' +
                '<div class="au-list" role="listbox" aria-label="Audio files" tabindex="0"></div>' +
            '</section>' +
            '<section class="l-card au-player-card" aria-label="Player">' +
                '<div class="l-card-head">' +
                    '<h2 class="l-card-title">Player</h2>' +
                    '<span class="shell-spacer"></span>' +
                    '<span class="au-hint">Space play · ↑↓ select · ←→ seek</span>' +
                '</div>' +
                '<div class="l-card-body au-player"></div>' +
            '</section>' +
            '<section class="l-card au-detail-card" aria-label="Details">' +
                '<div class="l-card-head"><h2 class="l-card-title">Details</h2></div>' +
                '<div class="l-card-body au-detail"></div>' +
            '</section>';
        container.appendChild(root);

        els.count = q('.au-count');
        els.search = q('.au-search input');
        els.cats = q('.au-cats');
        els.format = q('.au-format');
        els.game = q('.au-game');
        els.sort = q('.au-sort');
        els.list = q('.au-list');
        els.player = q('.au-player');
        els.detail = q('.au-detail');

        els.sort.value = filters.sort;

        els.search.addEventListener('input', function () { filters.q = this.value; renderList(); });
        els.format.addEventListener('change', function () { filters.format = this.value; renderList(); });
        els.game.addEventListener('change', function () { filters.game = this.value; renderList(); });
        els.sort.addEventListener('change', function () { filters.sort = this.value; savePrefs(); renderList(); });
        els.cats.addEventListener('click', function (e) {
            var b = e.target.closest('[data-cat]');
            if (!b) return;
            filters.category = b.getAttribute('data-cat');
            renderCats();
            renderList();
        });
        q('.au-refresh').addEventListener('click', function () { load(true, this); });

        els.list.addEventListener('click', function (e) {
            var retry = e.target.closest('[data-retry]');
            if (retry) { load(true); return; }
            var playBtn = e.target.closest('[data-play]');
            var row = e.target.closest('[data-id]');
            if (!row) return;
            var id = row.getAttribute('data-id');
            if (playBtn) {
                if (id === selectedId && audio && !audio.paused) { audio.pause(); return; }
                select(id, { play: true });
            } else {
                select(id, { play: audio && !audio.paused });
            }
        });
        els.list.addEventListener('dblclick', function (e) {
            var row = e.target.closest('[data-id]');
            if (row) select(row.getAttribute('data-id'), { play: true });
        });

        els.player.addEventListener('click', onPlayerClick);
        els.player.addEventListener('input', onPlayerInput);
        els.detail.addEventListener('click', onDetailClick);
    }

    /* ============================================================
       DATA
       ============================================================ */
    function load(force, btn) {
        loadState = 'loading';
        renderList();
        var p = L.api('/api/audio' + (force ? '?refresh=1' : ''), { silent: true })
            .then(function (d) {
                files = (d && d.files) || [];
                scannedAt = d && d.scannedAt;
                loadState = 'ready';
                if (selectedId && !byId(selectedId)) selectedId = null;
                renderFilterOptions();
                renderList();
                renderPlayer();
                renderDetail();
                if (force) L.toast('Audio library rescanned — ' + files.length + ' file' + (files.length === 1 ? '' : 's'), 'ok');
            })
            .catch(function (err) {
                loadState = 'error';
                loadError = err.status === 404 ? 'The audio API is not available on this server yet.' : err.message;
                renderList();
            });
        if (btn) L.busy(btn, p);
        return p;
    }

    function loadGameNames() {
        L.store.games().then(function (list) {
            (Array.isArray(list) ? list : []).forEach(function (g) { gameNames[g.id] = g.name || g.id; });
            renderFilterOptions();
            renderList();
            renderDetail();
        }).catch(function () {});
    }

    /* ============================================================
       LIST PANE
       ============================================================ */
    function renderCats() {
        var counts = { all: files.length };
        files.forEach(function (f) { counts[f.category] = (counts[f.category] || 0) + 1; });
        els.cats.innerHTML = CATEGORIES.map(function (c) {
            var n = counts[c.id] || 0;
            if (c.id !== 'all' && !n && filters.category !== c.id) return '';
            return '<button type="button" class="l-chip' + (filters.category === c.id ? ' is-active' : '') + '" data-cat="' + c.id + '" aria-pressed="' + (filters.category === c.id) + '">' +
                (c.id !== 'all' ? '<span class="au-cat-dot" style="background:var(' + CAT_COLOR[c.id] + ')"></span>' : '') +
                esc(c.label) + ' <span class="au-chip-n">' + n + '</span></button>';
        }).join('');
    }

    function renderFilterOptions() {
        renderCats();
        var formats = {}, games = {}, hasShared = false;
        files.forEach(function (f) {
            formats[f.format] = (formats[f.format] || 0) + 1;
            if (f.root === 'shared') hasShared = true;
            else if (f.game) games[f.game] = (games[f.game] || 0) + 1;
        });
        els.format.innerHTML = '<option value="">All formats</option>' + Object.keys(formats).sort().map(function (k) {
            return '<option value="' + esc(k) + '">' + esc(k.toUpperCase()) + ' (' + formats[k] + ')</option>';
        }).join('');
        if (filters.format && !formats[filters.format]) filters.format = '';
        els.format.value = filters.format;

        var gameIds = Object.keys(games).sort(function (a, b) { return gameName(a).localeCompare(gameName(b)); });
        els.game.innerHTML = '<option value="">All sources</option>' +
            (hasShared ? '<option value="__shared">Shared assets</option>' : '') +
            gameIds.map(function (g) { return '<option value="' + esc(g) + '">' + esc(gameName(g)) + ' (' + games[g] + ')</option>'; }).join('');
        if (filters.game && filters.game !== '__shared' && !games[filters.game]) filters.game = '';
        els.game.value = filters.game;
    }

    function renderList() {
        if (!root) return;
        if (loadState === 'loading' && !files.length) {
            els.count.textContent = '…';
            var sk = '';
            for (var i = 0; i < 8; i++) sk += '<div class="au-row is-skel"><span class="l-skeleton au-sk-ico"></span><span class="au-row-main"><span class="l-skeleton" style="width:' + (50 + (i * 13) % 40) + '%"></span><span class="l-skeleton" style="width:35%"></span></span></div>';
            els.list.innerHTML = sk;
            return;
        }
        if (loadState === 'error') {
            els.count.textContent = '—';
            els.list.innerHTML = '<div class="l-empty"><h3>Could not load the audio library</h3><p>' + esc(loadError) + '</p>' +
                '<button type="button" class="l-btn sm" data-retry>' + L.icon('refresh', 14) + 'Try again</button></div>';
            return;
        }
        var list = filtered();
        els.count.textContent = list.length === files.length ? files.length + ' files' : list.length + ' of ' + files.length;
        if (!files.length) {
            els.list.innerHTML = '<div class="l-empty">' + L.icon('music', 32) + '<h3>No audio files yet</h3>' +
                '<p>Lumina looks in <code>shared_assets/audio/</code> and each game folder (audio, sounds, music, sfx…) for .wav, .ogg, .mp3, .flac and .m4a files.</p>' +
                '<button type="button" class="l-btn sm" data-retry>' + L.icon('refresh', 14) + 'Rescan</button></div>';
            return;
        }
        if (!list.length) {
            els.list.innerHTML = '<div class="l-empty"><h3>No matches</h3><p>Try a different search or clear the filters.</p></div>';
            return;
        }
        var playingId = audio && !audio.paused ? selectedId : null;
        els.list.innerHTML = list.map(function (f) {
            var sel = f.id === selectedId;
            var playing = f.id === playingId;
            return '<div class="au-row' + (sel ? ' is-selected' : '') + '" role="option" aria-selected="' + sel + '" data-id="' + esc(f.id) + '" title="' + esc(f.path) + '">' +
                '<button type="button" class="au-row-play" data-play aria-label="' + (playing ? 'Pause ' : 'Play ') + esc(displayName(f)) + '" style="--cat:var(' + CAT_COLOR[f.category] + ')">' +
                    (playing ? '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>' : L.icon('play', 14)) +
                '</button>' +
                '<span class="au-row-main">' +
                    '<span class="au-row-name">' + esc(displayName(f)) + '</span>' +
                    '<span class="au-row-sub">' + esc(sourceLabel(f)) + ' · ' + esc(CAT_LABEL[f.category]) + ' · ' + esc(f.format.toUpperCase()) + '</span>' +
                '</span>' +
                '<span class="au-row-meta"><span>' + fmtDur(f.duration) + '</span><span>' + L.fmt.bytes(f.size) + '</span></span>' +
            '</div>';
        }).join('');
    }

    function updateListSelection() {
        var rows = els.list.querySelectorAll('.au-row[data-id]');
        var playingId = audio && !audio.paused ? selectedId : null;
        for (var i = 0; i < rows.length; i++) {
            var id = rows[i].getAttribute('data-id');
            var on = id === selectedId;
            rows[i].classList.toggle('is-selected', on);
            rows[i].setAttribute('aria-selected', String(on));
            var btn = rows[i].querySelector('.au-row-play');
            var shouldPause = id === playingId;
            if (btn && btn.getAttribute('data-state') !== String(shouldPause)) {
                btn.setAttribute('data-state', String(shouldPause));
                var f = byId(id);
                if (f) btn.setAttribute('aria-label', (shouldPause ? 'Pause ' : 'Play ') + displayName(f));
                btn.innerHTML = shouldPause ? '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>' : L.icon('play', 14);
            }
        }
    }

    function scrollSelectedIntoView() {
        var row = els.list.querySelector('.au-row.is-selected');
        if (row) row.scrollIntoView({ block: 'nearest' });
    }

    /* ============================================================
       SELECTION + PLAYBACK
       ============================================================ */
    function ensureAudio() {
        if (audio) return audio;
        audio = new Audio();
        audio.preload = 'metadata';
        audio.volume = prefs.volume;
        audio.loop = prefs.loop;
        audio.addEventListener('play', function () { updateTransport(); updateListSelection(); startRaf(); });
        audio.addEventListener('pause', function () { updateTransport(); updateListSelection(); stopRaf(); drawWave(); });
        audio.addEventListener('ended', function () { updateTransport(); updateListSelection(); stopRaf(); drawWave(); });
        audio.addEventListener('loadedmetadata', function () {
            var f = byId(selectedId);
            if (f && (!f.duration || Math.abs(f.duration - audio.duration) > 0.2) && isFinite(audio.duration)) {
                f.duration = Math.round(audio.duration * 100) / 100;
                renderDetail();
            }
            updateTime();
        });
        audio.addEventListener('timeupdate', function () { if (!rafId) { updateTime(); drawWave(); } });
        audio.addEventListener('error', function () {
            if (!audio.getAttribute('src')) return;
            var f = byId(selectedId);
            L.toast('Could not play ' + (f ? f.name : 'file') + (audio.error && audio.error.code === 4 ? ' — format not supported by this browser' : ''), 'bad');
            updateTransport();
        });
        return audio;
    }

    function select(id, opts) {
        opts = opts || {};
        var f = byId(id);
        if (!f) return;
        var changed = id !== selectedId;
        selectedId = id;
        var a = ensureAudio();
        if (changed) {
            a.pause();
            a.src = '/api/audio/file?id=' + encodeURIComponent(id);
            a.load();
            renderPlayer();
            renderDetail();
            ensurePeaks(f);
        }
        if (opts.play) playNow();
        updateListSelection();
        scrollSelectedIntoView();
    }

    function playNow() {
        if (!audio || !selectedId) return;
        if (audio.ended) audio.currentTime = 0;
        var p = audio.play();
        if (p && p.catch) p.catch(function (err) {
            if (err && err.name === 'AbortError') return;
            if (err && err.name === 'NotAllowedError') L.toast('Click play to start audio', 'info');
        });
    }

    function togglePlay() {
        if (!selectedId) {
            var first = filtered()[0];
            if (first) select(first.id, { play: true });
            return;
        }
        if (audio.paused) playNow(); else audio.pause();
    }

    function stop() {
        if (!audio) return;
        audio.pause();
        try { audio.currentTime = 0; } catch (e) {}
        updateTime();
        drawWave();
    }

    function seekBy(sec) {
        if (!audio || !selectedId || !isFinite(audio.duration)) return;
        audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + sec));
        updateTime();
        drawWave();
    }

    function step(dir) {
        var list = filtered();
        if (!list.length) return;
        var i = -1;
        for (var k = 0; k < list.length; k++) if (list[k].id === selectedId) { i = k; break; }
        var n = i === -1 ? (dir > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + dir));
        select(list[n].id, { play: audio && !audio.paused });
    }

    /* ============================================================
       PLAYER PANE
       ============================================================ */
    function renderPlayer() {
        var f = byId(selectedId);
        if (!f) {
            els.player.innerHTML = '<div class="l-empty au-player-empty">' + L.icon('music', 36) +
                '<h3>' + (files.length ? 'Pick a sound' : 'Nothing to play') + '</h3>' +
                '<p>' + (files.length ? 'Select a file in the library — Space plays it, ↑/↓ moves through the list.' : 'Add audio to a game or shared_assets/audio and rescan.') + '</p></div>';
            return;
        }
        var color = 'var(' + CAT_COLOR[f.category] + ')';
        els.player.innerHTML =
            '<div class="au-now">' +
                '<span class="au-now-badge" style="--cat:' + color + '">' + L.icon('music', 22) + '</span>' +
                '<div class="au-now-text">' +
                    '<div class="au-now-name">' + esc(displayName(f)) + '</div>' +
                    '<div class="au-now-sub">' + esc(sourceLabel(f)) + ' · ' + esc(f.format.toUpperCase()) + ' · ' + L.fmt.bytes(f.size) + '</div>' +
                '</div>' +
                '<span class="l-pill" style="color:' + color + '">' + esc(CAT_LABEL[f.category]) + '</span>' +
            '</div>' +
            '<div class="au-wave" title="Click to seek">' +
                '<canvas class="au-wave-canvas" aria-label="Waveform — click to seek"></canvas>' +
                '<div class="au-wave-note" hidden></div>' +
            '</div>' +
            '<input type="range" class="au-scrub" min="0" max="1000" value="0" step="1" aria-label="Position">' +
            '<div class="au-time l-num"><span class="au-cur">0:00</span><span class="au-dur">' + fmtDur(f.duration) + '</span></div>' +
            '<div class="au-transport">' +
                '<button type="button" class="l-icon-btn" data-act="prev" title="Previous (↑)" aria-label="Previous">' + skipIcon(true) + '</button>' +
                '<button type="button" class="l-icon-btn" data-act="stop" title="Stop" aria-label="Stop"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg></button>' +
                '<button type="button" class="l-btn primary au-play" data-act="play" aria-label="Play">' + L.icon('play', 18) + '<span>Play</span></button>' +
                '<button type="button" class="l-icon-btn" data-act="next" title="Next (↓)" aria-label="Next">' + skipIcon(false) + '</button>' +
                '<button type="button" class="l-icon-btn au-loop" data-act="loop" title="Loop" aria-label="Loop" aria-pressed="' + prefs.loop + '">' + L.icon('refresh', 16) + '</button>' +
                '<span class="shell-spacer"></span>' +
                '<label class="au-vol" title="Volume">' + volIcon() +
                    '<input type="range" class="au-vol-range" min="0" max="100" value="' + Math.round(prefs.volume * 100) + '" aria-label="Volume">' +
                    '<span class="au-vol-n l-num">' + Math.round(prefs.volume * 100) + '%</span></label>' +
            '</div>';

        var wave = els.player.querySelector('.au-wave');
        var canvas = els.player.querySelector('.au-wave-canvas');
        wave.addEventListener('mousemove', function (e) {
            var r = canvas.getBoundingClientRect();
            hoverX = (e.clientX - r.left) / r.width;
            if (!rafId) drawWave();
        });
        wave.addEventListener('mouseleave', function () { hoverX = null; if (!rafId) drawWave(); });
        wave.addEventListener('click', function (e) {
            if (!audio || !isFinite(audio.duration)) return;
            var r = canvas.getBoundingClientRect();
            audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * audio.duration;
            updateTime();
            drawWave();
        });
        updateTransport();
        updateTime();
        updateWaveNote();
        drawWave();
    }

    function skipIcon(back) {
        return '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">' +
            (back ? '<path d="M6 5h2.5v14H6zM19 5v14L9 12z"/>' : '<path d="M15.5 5H18v14h-2.5zM5 5v14l10-7z"/>') + '</svg>';
    }
    function volIcon() {
        return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>';
    }

    function onPlayerClick(e) {
        var b = e.target.closest('[data-act]');
        if (!b) return;
        var act = b.getAttribute('data-act');
        if (act === 'play') togglePlay();
        else if (act === 'stop') stop();
        else if (act === 'prev') step(-1);
        else if (act === 'next') step(1);
        else if (act === 'loop') {
            prefs.loop = !prefs.loop;
            if (audio) audio.loop = prefs.loop;
            b.setAttribute('aria-pressed', String(prefs.loop));
            savePrefs();
        }
    }

    function onPlayerInput(e) {
        if (e.target.classList.contains('au-scrub')) {
            if (audio && isFinite(audio.duration)) {
                audio.currentTime = (Number(e.target.value) / 1000) * audio.duration;
                updateTime(true);
                drawWave();
            }
        } else if (e.target.classList.contains('au-vol-range')) {
            prefs.volume = Number(e.target.value) / 100;
            if (audio) audio.volume = prefs.volume;
            var n = els.player.querySelector('.au-vol-n');
            if (n) n.textContent = Math.round(prefs.volume * 100) + '%';
            savePrefs();
        }
    }

    function updateTransport() {
        var b = els.player && els.player.querySelector('.au-play');
        if (!b) return;
        var playing = audio && !audio.paused;
        b.innerHTML = playing
            ? '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg><span>Pause</span>'
            : L.icon('play', 18) + '<span>Play</span>';
        b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }

    function updateTime(fromScrub) {
        if (!els.player) return;
        var cur = els.player.querySelector('.au-cur');
        var dur = els.player.querySelector('.au-dur');
        var scrub = els.player.querySelector('.au-scrub');
        if (!cur || !audio) return;
        var d = isFinite(audio.duration) ? audio.duration : null;
        cur.textContent = fmtDur(audio.currentTime || 0);
        if (d) dur.textContent = fmtDur(d);
        if (scrub && !fromScrub) scrub.value = d ? Math.round((audio.currentTime / d) * 1000) : 0;
    }

    function startRaf() {
        if (rafId || !visible) return;
        var loop = function () {
            rafId = requestAnimationFrame(loop);
            updateTime();
            drawWave();
        };
        rafId = requestAnimationFrame(loop);
    }
    function stopRaf() {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = null;
    }

    /* ---- Waveform ---- */
    function ensurePeaks(f) {
        if (peaksCache[f.id] || decoding[f.id]) return;
        if (f.size > MAX_DECODE_BYTES) { peaksCache[f.id] = 'big'; updateWaveNote(); return; }
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) { peaksCache[f.id] = 'error'; updateWaveNote(); return; }
        decoding[f.id] = true;
        updateWaveNote();
        fetch('/api/audio/file?id=' + encodeURIComponent(f.id))
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
            .then(function (buf) {
                if (!audioCtx) audioCtx = new Ctx();
                return new Promise(function (resolve, reject) {
                    var p = audioCtx.decodeAudioData(buf, resolve, reject);
                    if (p && p.then) p.then(resolve, reject);
                });
            })
            .then(function (decoded) { peaksCache[f.id] = computePeaks(decoded); })
            .catch(function () { peaksCache[f.id] = 'error'; })
            .then(function () {
                delete decoding[f.id];
                if (f.id === selectedId) { updateWaveNote(); drawWave(); }
            });
    }

    function computePeaks(buffer) {
        var n = PEAK_BUCKETS;
        var peaks = new Float32Array(n);
        var chans = [];
        for (var c = 0; c < Math.min(buffer.numberOfChannels, 2); c++) chans.push(buffer.getChannelData(c));
        var len = buffer.length;
        var per = Math.max(1, Math.floor(len / n));
        var stride = Math.max(1, Math.floor(per / 64));   // sample within bucket for speed
        var max = 0;
        for (var i = 0; i < n; i++) {
            var start = i * per, end = Math.min(len, start + per), m = 0;
            for (var ch = 0; ch < chans.length; ch++) {
                var d = chans[ch];
                for (var j = start; j < end; j += stride) {
                    var v = d[j] < 0 ? -d[j] : d[j];
                    if (v > m) m = v;
                }
            }
            peaks[i] = m;
            if (m > max) max = m;
        }
        if (max > 0) for (var k = 0; k < n; k++) peaks[k] /= max;
        return peaks;
    }

    function updateWaveNote() {
        var note = els.player && els.player.querySelector('.au-wave-note');
        if (!note) return;
        var p = peaksCache[selectedId];
        var text = '';
        if (decoding[selectedId]) text = 'Reading waveform…';
        else if (p === 'big') text = 'Large file — waveform skipped';
        else if (p === 'error') text = 'Waveform unavailable for this file';
        note.textContent = text;
        note.hidden = !text;
    }

    function drawWave() {
        if (!visible || !els.player) return;
        var canvas = els.player.querySelector('.au-wave-canvas');
        if (!canvas) return;
        var dpr = window.devicePixelRatio || 1;
        var w = canvas.clientWidth, h = canvas.clientHeight;
        if (!w || !h) return;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        var g = canvas.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);

        var t = L.theme.token;
        var cPlayed = t('--accent') || 'blue';
        var cRest = t('--line-strong') || 'gray';
        var cHead = t('--text') || 'black';
        var cHover = t('--faint') || 'gray';

        var progress = 0;
        if (audio && isFinite(audio.duration) && audio.duration > 0) progress = audio.currentTime / audio.duration;
        var px = progress * w;
        var mid = h / 2;
        var peaks = peaksCache[selectedId];

        if (peaks && typeof peaks !== 'string') {
            var barW = 3, gap = 1.5;
            var count = Math.max(1, Math.floor(w / (barW + gap)));
            for (var i = 0; i < count; i++) {
                var pi = Math.floor((i / count) * peaks.length);
                var amp = Math.max(0.02, peaks[pi]);
                var bh = Math.max(2, amp * (h - 8));
                var x = i * (barW + gap);
                g.fillStyle = x + barW / 2 <= px ? cPlayed : cRest;
                roundRect(g, x, mid - bh / 2, barW, bh, 1.5);
            }
        } else {
            // Plain progress bar when no waveform is available (yet)
            g.fillStyle = cRest;
            roundRect(g, 0, mid - 3, w, 6, 3);
            g.fillStyle = cPlayed;
            roundRect(g, 0, mid - 3, Math.max(0, px), 6, 3);
        }
        if (hoverX !== null) {
            g.fillStyle = cHover;
            g.fillRect(Math.round(hoverX * w), 0, 1, h);
        }
        if (selectedId) {
            g.fillStyle = cHead;
            g.fillRect(Math.max(0, Math.min(w - 2, Math.round(px) - 1)), 0, 2, h);
        }
    }

    function roundRect(g, x, y, w, h, r) {
        if (w <= 0 || h <= 0) return;
        r = Math.min(r, w / 2, h / 2);
        g.beginPath();
        g.moveTo(x + r, y);
        g.arcTo(x + w, y, x + w, y + h, r);
        g.arcTo(x + w, y + h, x, y + h, r);
        g.arcTo(x, y + h, x, y, r);
        g.arcTo(x, y, x + w, y, r);
        g.closePath();
        g.fill();
    }

    /* ============================================================
       DETAIL PANE
       ============================================================ */
    function renderDetail() {
        if (!els.detail) return;
        var f = byId(selectedId);
        if (!f) {
            if (loadState === 'ready') {
                var counts = {};
                files.forEach(function (x) { counts[x.category] = (counts[x.category] || 0) + 1; });
                var total = files.reduce(function (s, x) { return s + (x.size || 0); }, 0);
                var games = {};
                files.forEach(function (x) { if (x.game) games[x.game] = 1; });
                els.detail.innerHTML =
                    '<dl class="au-dl">' +
                        row('Files', String(files.length)) +
                        row('Total size', L.fmt.bytes(total)) +
                        row('Games with audio', String(Object.keys(games).length)) +
                        Object.keys(CAT_LABEL).filter(function (c) { return counts[c]; }).map(function (c) { return row(CAT_LABEL[c], String(counts[c])); }).join('') +
                        row('Scanned', scannedAt ? L.fmt.relTime(scannedAt) : '—') +
                    '</dl>' +
                    '<p class="au-detail-hint">Select a file to see where it lives and which games use it.</p>';
            } else {
                els.detail.innerHTML = '<div class="l-skeleton" style="height:18px;margin-bottom:10px"></div><div class="l-skeleton" style="height:18px;width:70%"></div>';
            }
            return;
        }
        var chips = (f.usedIn || []).map(function (g) {
            return '<button type="button" class="l-chip" data-game="' + esc(g) + '" title="Open in Games">' + L.icon('gamepad', 14) + esc(gameName(g)) + '</button>';
        }).join('');
        els.detail.innerHTML =
            '<div class="au-detail-name">' + esc(f.name) + '</div>' +
            '<div class="au-path" title="' + esc(f.path) + '">' + esc(f.path) + '</div>' +
            '<dl class="au-dl">' +
                row('Format', f.format.toUpperCase()) +
                row('Size', L.fmt.bytes(f.size)) +
                row('Duration', fmtDur(f.duration)) +
                row('Category', CAT_LABEL[f.category]) +
                row('Source', f.root === 'shared' ? 'Shared assets' : 'Game folder') +
                row('Modified', L.fmt.dateTime(f.mtime)) +
            '</dl>' +
            '<div class="l-label au-sec">Used in</div>' +
            '<div class="au-chips">' + (chips || '<span class="au-muted">Not used by any game yet</span>') + '</div>' +
            '<div class="au-actions">' +
                '<button type="button" class="l-btn" data-detail="reveal">' + L.icon('folder', 16) + 'Reveal in Explorer</button>' +
                '<button type="button" class="l-btn ghost" data-detail="copy">' + L.icon('code', 16) + 'Copy path</button>' +
            '</div>';
    }

    function row(label, value) {
        return '<div class="au-dl-row"><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>';
    }

    function onDetailClick(e) {
        var g = e.target.closest('[data-game]');
        if (g) {
            var id = g.getAttribute('data-game');
            L.tabs.show('games');
            location.hash = 'games/' + id;
            return;
        }
        var b = e.target.closest('[data-detail]');
        if (!b) return;
        var f = byId(selectedId);
        if (!f) return;
        if (b.getAttribute('data-detail') === 'reveal') {
            L.busy(b, L.api('/api/audio/reveal', { method: 'POST', body: { id: f.id }, errorPrefix: 'Reveal' }).catch(function () {}));
        } else {
            copyText(f.path).then(function () { L.toast('Path copied', 'ok'); }, function () { L.toast('Could not copy path', 'bad'); });
        }
    }

    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
        return new Promise(function (resolve, reject) {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            var ok = false;
            try { ok = document.execCommand('copy'); } catch (err) {}
            document.body.removeChild(ta);
            if (ok) resolve(); else reject(new Error('copy failed'));
        });
    }

    /* ============================================================
       INPUT: keyboard + gamepad
       ============================================================ */
    function onKey(e) {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        var k = e.key;
        if (k === ' ' || k === 'Spacebar') {
            if (e.target && e.target.closest && e.target.closest('button')) return; // let buttons handle Space
            e.preventDefault(); togglePlay();
        } else if (k === 'ArrowDown') { e.preventDefault(); step(1); }
        else if (k === 'ArrowUp') { e.preventDefault(); step(-1); }
        else if (k === 'ArrowRight' || k === 'ArrowLeft') {
            if (e.target && e.target.type === 'range') return;
            e.preventDefault();
            var d = audio && isFinite(audio.duration) ? audio.duration : 0;
            var amt = d && d < 20 ? 1 : 5;
            seekBy(k === 'ArrowRight' ? amt : -amt);
        } else if (k === 'Enter' && selectedId) { e.preventDefault(); select(selectedId, { play: true }); }
    }

    function onPad(e) {
        if (!e.detail || e.detail.tab !== 'audio') return;
        var b = e.detail.button;
        if (b === 'A') togglePlay();
        else if (b === 'down') step(1);
        else if (b === 'up') step(-1);
        else if (b === 'right') seekBy(5);
        else if (b === 'left') seekBy(-5);
        else if (b === 'X') stop();
    }

    function onResize() { if (visible) drawWave(); }

    /* ============================================================
       LIFECYCLE
       ============================================================ */
    function init(container) {
        if (root) return;
        loadPrefs();
        buildSkeleton(container || document.getElementById('mode-audio'));
        unbindKeys = L.hotkeys.bind('audio', onKey);
        document.addEventListener('lumina:pad', onPad);
        window.addEventListener('resize', onResize);
        L.theme.onChange(function () { drawWave(); });
        renderPlayer();
        renderDetail();
        loadGameNames();
        load(false);
    }

    function onShow() {
        visible = true;
        if (loadState === 'error') load(false);
        drawWave();
        if (audio && !audio.paused) startRaf();
    }

    function onHide() {
        visible = false;
        if (audio && !audio.paused) audio.pause();
        stopRaf();
    }

    return { init: init, onShow: onShow, onHide: onHide };
})();
