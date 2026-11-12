/* ============================================================
   inbox-tab.js — Art Inbox (window.ArtInbox), Pipeline sub-view
   Save concept art (e.g. ChatGPT downloads) into pipeline/inbox/,
   then sort it here: name it, tag games, pick a category, star,
   and send it into the concept pipeline.

   Owned by PipelineTab: init(el, {onCount}), show(), hide(),
   refresh(), refreshCount(), handleKey(e) (routed from the single
   Lumina.hotkeys binding of the Pipeline tab).
   Keyboard: arrows browse, Enter send, Shift+Enter approve, Delete
   reject, 1-9 toggle games, S star, N focus name, Esc leave field.

   Note: the server has no "move back to inbox" route, so a sort
   cannot be undone from here (the file is renamed on the way out).
   ============================================================ */

window.ArtInbox = (function () {
    'use strict';

    var L = window.Lumina;
    var POLL_MS = 5000;
    var RECENT_KEY = 'lumina-inbox-recent-games';
    var DEST_LABELS = { unapproved: 'Concept Review', approved: 'Approved for 3D', rejected: 'Rejected' };
    var DEST_DIRS = { unapproved: 'pipeline/concepts/unapproved', approved: 'pipeline/concepts/approved', rejected: 'pipeline/concepts/rejected' };
    var CATEGORY_LABELS = {
        characters: 'Character', enemies: 'Enemy', creatures: 'Creature', weapons: 'Weapon',
        props: 'Prop', environment: 'Environment', vehicles: 'Vehicle', effects: 'Effect',
        ui: 'UI', uncategorized: 'Other'
    };

    /* ---- State ---- */
    var rootEl = null;
    var els = {};
    var opts = {};
    var visible = false;
    var stopPoll = null;
    var busy = false;
    var loaded = false;
    var loadError = null;

    var inboxDir = '';
    var images = [];
    var listKey = '';
    var categories = Object.keys(CATEGORY_LABELS);
    var gamesList = [];
    var selectedIndex = 0;
    var gameFilter = '';

    // Sort choices — games/category stay selected between images for fast batch sorting
    var selGames = [];
    var selCategory = 'characters';
    var selStarred = false;
    var nameValue = '';
    var noGameConfirmed = false;

    /* ---- Helpers ---- */
    /** ChatGPT downloads have meaningless names — only suggest a name if the file already has a real one */
    function suggestName(filename) {
        var base = filename.replace(/\.[^.]+$/, '');
        if (/^chatgpt image/i.test(base) || /^image[\s_-]*\d*$/i.test(base) || /^[0-9a-f-]{20,}$/i.test(base)) return '';
        return sanitize(base);
    }
    /** Mirrors the server's rename rule in POST /api/pipeline/inbox/sort */
    function sanitize(name) {
        return String(name || '').trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]/g, '');
    }
    function extOf(filename) {
        var m = /\.[^.]+$/.exec(filename || '');
        return m ? m[0].toLowerCase() : '';
    }
    function finalName(img) {
        if (!img) return '';
        var base = sanitize(nameValue);
        return base ? base + extOf(img.filename) : '';
    }

    function loadRecentGames() {
        try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; }
    }
    function saveRecentGames(ids) {
        var recent = loadRecentGames().filter(function (id) { return ids.indexOf(id) === -1; });
        recent = ids.concat(recent).slice(0, 12);
        try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent)); } catch (e) {}
    }

    /** Games ordered: recently used first, then alphabetical; filtered by the search box */
    function orderedGames() {
        var recent = loadRecentGames();
        var list = gamesList.slice().sort(function (a, b) {
            var ra = recent.indexOf(a.id), rb = recent.indexOf(b.id);
            if (ra !== -1 || rb !== -1) {
                if (ra === -1) return 1;
                if (rb === -1) return -1;
                return ra - rb;
            }
            return a.name.localeCompare(b.name);
        });
        if (gameFilter) {
            var q = gameFilter.toLowerCase();
            list = list.filter(function (g) {
                return g.name.toLowerCase().indexOf(q) !== -1 || g.id.toLowerCase().indexOf(q) !== -1;
            });
        }
        return list;
    }

    function current() { return images[selectedIndex] || null; }

    function emitCount(n) {
        if (opts.onCount) opts.onCount(n);
        else if (window.PipelineTab && window.PipelineTab.setInboxCount) window.PipelineTab.setInboxCount(n);
    }

    /* ---- Data ---- */
    function fetchGames() {
        return L.store.games().then(function (data) {
            var arr = Array.isArray(data) ? data : (data && data.games) || [];
            gamesList = arr.map(function (g) {
                return { id: g.id || g.folder || g.name, name: g.name || g.id, icon: g.icon || '' };
            });
        }).catch(function () { gamesList = []; });
    }

    function loadInbox(keepSelection) {
        var prevFile = current() ? current().filename : null;
        return L.api('/api/pipeline/inbox', { silent: true }).then(function (data) {
            loaded = true;
            loadError = null;
            images = data.images || [];
            inboxDir = data.dir || inboxDir;
            if (data.categories) categories = data.categories;
            emitCount(images.length);

            var newKey = images.map(function (i) { return i.filename + '|' + i.modified; }).join('/');
            if (newKey === listKey) return;              // unchanged poll — leave the DOM (and typing) alone
            listKey = newKey;
            var idx = prevFile ? images.findIndex(function (i) { return i.filename === prevFile; }) : -1;
            if (keepSelection && idx !== -1) {
                selectedIndex = idx;
                renderList();
                renderPreview();
            } else {
                selectedIndex = Math.min(idx !== -1 ? idx : selectedIndex, Math.max(0, images.length - 1));
                resetNameFor(current());
                renderAll();
            }
        }).catch(function (err) {
            loadError = err.message;
            if (!loaded) renderAll();
        });
    }

    /** Count only — used while the Inbox view is hidden */
    function refreshCount() {
        return L.api('/api/pipeline/inbox', { silent: true }).then(function (data) {
            emitCount((data.images || []).length);
        }).catch(function () {});
    }

    function resetNameFor(img) {
        nameValue = img ? suggestName(img.filename) : '';
        selStarred = false;
    }

    function sortCurrent(dest) {
        var img = current();
        if (!img || busy) return;
        captureName();
        var target = finalName(img);
        if (dest !== 'rejected' && !target) {
            L.toast('Give it a name first — it becomes the 3D model name', 'warn');
            focusName();
            return;
        }
        var go = function () { doSort(img, dest, target); };
        if (dest !== 'rejected' && selGames.length === 0 && !noGameConfirmed) {
            L.confirm('No game is tagged, so "' + target + '" goes to the shared library untagged. Send it anyway?',
                { title: 'No game tagged', okLabel: 'Send untagged' }).then(function (ok) {
                if (ok) { noGameConfirmed = true; go(); } else focusName();
            });
            return;
        }
        go();
    }

    function doSort(img, dest, target) {
        busy = true;
        setActionsDisabled(true);
        L.api('/api/pipeline/inbox/sort', {
            method: 'POST',
            body: {
                file: img.filename,
                name: sanitize(nameValue) || img.filename.replace(/\.[^.]+$/, ''),
                games: selGames.slice(),
                category: selCategory,
                starred: selStarred,
                dest: dest
            },
            errorPrefix: 'Sort failed'
        }).then(function (data) {
            if (selGames.length) saveRecentGames(selGames);
            L.toast(DEST_LABELS[dest] + ': ' + (data.filename || target || img.filename) + ' → ' + DEST_DIRS[dest], dest === 'rejected' ? 'info' : 'ok');
            var i = images.findIndex(function (x) { return x.filename === img.filename; });
            if (i !== -1) images.splice(i, 1);
            listKey = images.map(function (x) { return x.filename + '|' + x.modified; }).join('/');
            if (selectedIndex >= images.length) selectedIndex = Math.max(0, images.length - 1);
            emitCount(images.length);
            resetNameFor(current());
            renderAll();
            focusName();
        }).catch(function () {
            // Lumina.api already toasted the error
        }).then(function () {
            busy = false;
            setActionsDisabled(!current());
        });
    }

    /* ---- Render: skeleton once, then targeted updates ---- */
    function build() {
        rootEl.innerHTML =
            '<div class="ib-root">' +
              '<div class="l-card ib-left">' +
                '<div class="l-card-head ib-head">' +
                  '<h2 class="l-card-title">Art Inbox</h2><span class="l-pill accent l-num" id="ib-count">0</span>' +
                  '<span class="pl-spacer"></span>' +
                  '<button type="button" class="l-icon-btn sm" id="ib-open" title="Open inbox folder in Explorer" aria-label="Open inbox folder">' + L.icon('folder', 16) + '</button>' +
                '</div>' +
                '<button type="button" class="ib-path" id="ib-path" title="Open in Explorer"></button>' +
                '<div class="ib-list" id="ib-list" role="listbox" aria-label="Inbox images"></div>' +
              '</div>' +
              '<div class="l-card ib-center" id="ib-center"></div>' +
              '<div class="l-card ib-right">' +
                '<div class="ib-panel">' +
                  '<label class="l-field">Name' +
                    '<input class="l-input ib-name" id="ib-name" placeholder="e.g. princessKnight1" spellcheck="false" autocomplete="off">' +
                  '</label>' +
                  '<div class="ib-dest" id="ib-dest"></div>' +
                  '<div class="ib-section">' +
                    '<div class="ib-section-head"><span class="l-label">Games</span><span class="ib-sub" id="ib-games-count"></span></div>' +
                    '<label class="l-search ib-filter">' + L.icon('search', 16) +
                      '<input id="ib-game-filter" placeholder="Filter games" autocomplete="off" aria-label="Filter games"></label>' +
                    '<div class="ib-chips ib-games" id="ib-games"></div>' +
                  '</div>' +
                  '<div class="ib-section">' +
                    '<div class="ib-section-head"><span class="l-label">Category</span></div>' +
                    '<div class="ib-chips" id="ib-cats"></div>' +
                  '</div>' +
                  '<button type="button" class="l-chip ib-star" id="ib-star" aria-pressed="false"></button>' +
                  '<p class="ib-note">Games and category stay selected for the next image. The server has no "move back to inbox", so sorting can\'t be undone here — fix mistakes in Concept Review.</p>' +
                '</div>' +
                '<div class="ib-actions">' +
                  '<button type="button" class="l-btn primary ib-action" data-dest="unapproved"><span>Send to Concept Review</span><kbd>Enter</kbd></button>' +
                  '<button type="button" class="l-btn ib-action ib-approve" data-dest="approved"><span>Approve for 3D</span><kbd>Shift+Enter</kbd></button>' +
                  '<button type="button" class="l-btn danger ib-action" data-dest="rejected"><span>Reject</span><kbd>Del</kbd></button>' +
                '</div>' +
              '</div>' +
            '</div>';

        els = {
            count: rootEl.querySelector('#ib-count'),
            path: rootEl.querySelector('#ib-path'),
            list: rootEl.querySelector('#ib-list'),
            center: rootEl.querySelector('#ib-center'),
            name: rootEl.querySelector('#ib-name'),
            dest: rootEl.querySelector('#ib-dest'),
            gamesCount: rootEl.querySelector('#ib-games-count'),
            filter: rootEl.querySelector('#ib-game-filter'),
            games: rootEl.querySelector('#ib-games'),
            cats: rootEl.querySelector('#ib-cats'),
            star: rootEl.querySelector('#ib-star'),
            actions: rootEl.querySelectorAll('.ib-action')
        };

        // Delegated events — bound once
        els.list.addEventListener('click', function (e) {
            var t = e.target.closest('[data-idx]');
            if (t) { captureName(); select(parseInt(t.getAttribute('data-idx'), 10)); }
        });
        els.center.addEventListener('click', function (e) {
            var n = e.target.closest('[data-nav]');
            if (n) select(selectedIndex + parseInt(n.getAttribute('data-nav'), 10));
            if (e.target.closest('[data-open]')) openFolder();
        });
        els.games.addEventListener('click', function (e) {
            var c = e.target.closest('[data-game]');
            if (c) toggleGame(c.getAttribute('data-game'));
        });
        els.cats.addEventListener('click', function (e) {
            var c = e.target.closest('[data-category]');
            if (!c) return;
            selCategory = c.getAttribute('data-category');
            els.cats.querySelectorAll('[data-category]').forEach(function (x) {
                x.setAttribute('aria-pressed', x === c ? 'true' : 'false');
            });
        });
        els.star.addEventListener('click', toggleStar);
        els.name.addEventListener('input', function () { nameValue = els.name.value; renderDest(); });
        els.filter.addEventListener('input', function () { gameFilter = els.filter.value; renderGames(); });
        els.actions.forEach(function (b) {
            b.addEventListener('click', function () { sortCurrent(b.getAttribute('data-dest')); });
        });
        rootEl.querySelector('#ib-open').addEventListener('click', openFolder);
        els.path.addEventListener('click', openFolder);
    }

    function renderAll() {
        if (!rootEl) return;
        renderList();
        renderPreview();
        renderPanel();
    }

    function renderList() {
        els.count.textContent = images.length;
        els.path.textContent = inboxDir || 'pipeline/inbox';
        if (!loaded) {
            var sk = '';
            for (var s = 0; s < 6; s++) sk += '<div class="l-skeleton ib-thumb-skel"></div>';
            els.list.innerHTML = sk;
            return;
        }
        var h = '';
        for (var i = 0; i < images.length; i++) {
            var img = images[i];
            h += '<button type="button" role="option" class="ib-thumb pl-checker' + (i === selectedIndex ? ' selected' : '') + '" data-idx="' + i + '"' +
                ' aria-selected="' + (i === selectedIndex) + '" title="' + L.esc(img.filename) + '">' +
                '<img loading="lazy" src="' + L.esc(img.url) + '" alt="">' +
                '<span class="ib-thumb-date">' + L.esc(L.fmt.dateTime(img.modified)) + '</span></button>';
        }
        els.list.innerHTML = h;
        var sel = els.list.querySelector('.ib-thumb.selected');
        if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
    }

    function markSelected() {
        els.list.querySelectorAll('.ib-thumb').forEach(function (t) {
            var on = parseInt(t.getAttribute('data-idx'), 10) === selectedIndex;
            t.classList.toggle('selected', on);
            t.setAttribute('aria-selected', on ? 'true' : 'false');
            if (on && t.scrollIntoView) t.scrollIntoView({ block: 'nearest' });
        });
    }

    function renderPreview() {
        var img = current();
        var h = '';
        if (!loaded && !loadError) {
            h = '<div class="l-skeleton ib-preview-skel"></div>';
        } else if (loadError && !images.length) {
            h = '<div class="l-empty"><h3>Couldn\'t read the inbox</h3><p>' + L.esc(loadError) + '</p>' +
                '<button type="button" class="l-btn sm" data-retry>' + L.icon('refresh', 16) + 'Retry</button></div>';
        } else if (img) {
            h += '<div class="ib-stage pl-checker"><img class="ib-preview" src="' + L.esc(img.url) + '" alt="' + L.esc(img.filename) + '"></div>';
            h += '<div class="ib-preview-meta"><span class="ib-mono">' + L.esc(img.filename) + '</span>' +
                '<span>' + L.esc(L.fmt.bytes(img.size)) + '</span><span class="l-num">' + (selectedIndex + 1) + ' of ' + images.length + '</span></div>';
            if (images.length > 1) {
                h += '<button type="button" class="l-icon-btn ib-nav prev" data-nav="-1" title="Previous (←)" aria-label="Previous image">' +
                    '<span class="ib-chev-l">' + L.icon('chevron', 18) + '</span></button>';
                h += '<button type="button" class="l-icon-btn ib-nav next" data-nav="1" title="Next (→)" aria-label="Next image">' +
                    '<span class="ib-chev-r">' + L.icon('chevron', 18) + '</span></button>';
            }
        } else {
            h = '<div class="l-empty"><h3>Inbox is empty</h3>' +
                '<p>Save your ChatGPT art into <code class="ib-code">' + L.esc(inboxDir || 'pipeline\\inbox') + '</code>. ' +
                'It shows up here automatically — then name it, tag the game, and send it into the pipeline.</p>' +
                '<button type="button" class="l-btn sm" data-open>' + L.icon('folder', 16) + 'Open inbox folder</button></div>';
        }
        els.center.innerHTML = h;
        var retry = els.center.querySelector('[data-retry]');
        if (retry) retry.addEventListener('click', function () { loadInbox(true); });
    }

    function renderPanel() {
        var img = current();
        var dis = !img;
        if (document.activeElement !== els.name) els.name.value = nameValue;
        els.name.disabled = dis;
        els.star.disabled = dis;
        renderDest();
        renderGames();
        renderCats();
        renderStar();
        setActionsDisabled(dis || busy);
    }

    function renderDest() {
        var img = current();
        if (!img) { els.dest.innerHTML = ''; return; }
        var fn = finalName(img);
        els.dest.innerHTML = fn
            ? 'Saves as <b class="ib-mono">' + L.esc(fn) + '</b>' +
              (sanitize(nameValue) !== nameValue.trim() ? ' <span class="ib-sub">(spaces → _, other symbols dropped)</span>' : '')
            : '<span class="ib-warn">Needs a name — letters, numbers, _ and - become the file and 3D model name.</span>';
    }

    function renderGames() {
        var games = orderedGames();
        var h = '';
        for (var g = 0; g < games.length; g++) {
            var on = selGames.indexOf(games[g].id) !== -1;
            h += '<button type="button" class="l-chip ib-chip" data-game="' + L.esc(games[g].id) + '" aria-pressed="' + on + '">' +
                (g < 9 ? '<kbd>' + (g + 1) + '</kbd>' : '') +
                (games[g].icon ? '<span aria-hidden="true">' + L.esc(games[g].icon) + '</span>' : '') +
                L.esc(games[g].name) + '</button>';
        }
        if (!games.length) h = '<span class="ib-sub">' + (gamesList.length ? 'No games match.' : 'No games found.') + '</span>';
        els.games.innerHTML = h;
        renderGamesCount();
    }

    function renderGamesCount() {
        els.gamesCount.textContent = selGames.length ? selGames.length + ' tagged' : 'none → library';
    }

    function renderCats() {
        els.cats.innerHTML = categories.map(function (c) {
            return '<button type="button" class="l-chip" data-category="' + L.esc(c) + '" aria-pressed="' + (c === selCategory) + '">' +
                L.esc(CATEGORY_LABELS[c] || c) + '</button>';
        }).join('');
    }

    function renderStar() {
        els.star.setAttribute('aria-pressed', selStarred ? 'true' : 'false');
        els.star.innerHTML = '<span aria-hidden="true">' + (selStarred ? '★' : '☆') + '</span> Highlight (star) <kbd>S</kbd>';
    }

    function setActionsDisabled(d) {
        if (!els.actions) return;
        els.actions.forEach(function (b) { b.disabled = !!d; });
    }

    function focusName() {
        if (els.name && !els.name.disabled && visible) els.name.focus();
    }

    function captureName() { if (els.name) nameValue = els.name.value; }

    function select(idx) {
        if (idx < 0 || idx >= images.length || idx === selectedIndex) return;
        selectedIndex = idx;
        resetNameFor(current());
        markSelected();
        renderPreview();
        els.name.value = nameValue;
        renderDest();
        renderStar();
    }

    // Toggling a chip only touches that chip — thumbnails and preview stay put
    function toggleGame(id) {
        var i = selGames.indexOf(id);
        if (i === -1) selGames.push(id); else selGames.splice(i, 1);
        var on = i === -1;
        els.games.querySelectorAll('[data-game]').forEach(function (c) {
            if (c.getAttribute('data-game') === id) c.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        renderGamesCount();
    }

    function toggleStar() {
        if (!current()) return;
        selStarred = !selStarred;
        renderStar();
    }

    function openFolder() {
        L.api('/api/pipeline/inbox/open', { method: 'POST', body: {}, errorPrefix: 'Open folder' }).catch(function () {});
    }

    /* ---- Keyboard (called by PipelineTab only while Inbox is the visible sub-view) ---- */
    function handleKey(e) {
        if (!visible || !rootEl) return;
        if (e.defaultPrevented) return;
        if (L.isTyping(e)) {
            // Only our own fields; never react to inputs elsewhere
            if (!rootEl.contains(e.target)) return;
            if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); }
            else if (e.key === 'Enter' && e.target === els.name && !e.isComposing) {
                e.preventDefault();
                sortCurrent(e.shiftKey ? 'approved' : 'unapproved');
            }
            return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        var onButton = e.target && e.target.closest && e.target.closest('button, a, [role="button"]');
        if (e.key === 'Enter') {
            if (onButton) return;                         // let the focused button do its own thing
            e.preventDefault();
            sortCurrent(e.shiftKey ? 'approved' : 'unapproved');
        }
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); select(selectedIndex - 1); }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); select(selectedIndex + 1); }
        else if (e.key === 'Delete') { e.preventDefault(); sortCurrent('rejected'); }
        else if (e.key === 's' || e.key === 'S') { e.preventDefault(); toggleStar(); }
        else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); focusName(); }
        else if (/^[1-9]$/.test(e.key)) {
            var g = orderedGames()[parseInt(e.key, 10) - 1];
            if (g) { e.preventDefault(); toggleGame(g.id); }
        }
    }

    /* ---- Public API ---- */
    function init(container, options) {
        rootEl = typeof container === 'string' ? document.getElementById(container) : container;
        if (!rootEl) return;
        opts = options || {};
        build();
        renderAll();
        Promise.all([fetchGames(), loadInbox(false)]).then(function () {
            resetNameFor(current());
            renderAll();
            focusName();
        });
    }

    function show() {
        visible = true;
        if (stopPoll) stopPoll();
        // Lumina.poll pauses while the tab/window is hidden; we also stop it when the sub-view is left
        stopPoll = L.poll('pipeline', function () { if (!busy && visible) loadInbox(true); }, POLL_MS, { immediate: false });
        if (loaded) loadInbox(true);
    }

    function hide() {
        visible = false;
        if (stopPoll) { stopPoll(); stopPoll = null; }
    }

    function refresh() {
        captureName();
        return fetchGames().then(function () { renderGames(); return loadInbox(true); });
    }

    return {
        init: init,
        show: show,
        hide: hide,
        refresh: refresh,
        refreshCount: refreshCount,
        handleKey: handleKey
    };
})();
