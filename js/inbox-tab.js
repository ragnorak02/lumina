/* ============================================================
   inbox-tab.js — Art Inbox for LUMINA Pipeline
   Save concept art (e.g. ChatGPT downloads) into pipeline/inbox/,
   then sort it here: rename, tag games, pick a category, star,
   and send it into the concept pipeline.
   Features:
     - Thumbnail list of inbox images (auto-refreshes while visible)
     - Large preview of the selected image
     - Sort panel: name, games (multi-tag), category, star
     - Send to Review / Approve for 3D / Reject
     - Keyboard: arrows navigate, 1-9 toggle games, S star,
       Enter send, Shift+Enter approve, Delete reject
   ============================================================ */

window.ArtInbox = (function () {
    'use strict';

    var STYLE_ID = 'art-inbox-styles';
    var POLL_MS = 5000;
    var RECENT_KEY = 'lumina-inbox-recent-games';

    var CATEGORY_LABELS = {
        characters: 'Character', enemies: 'Enemy', creatures: 'Creature', weapons: 'Weapon',
        props: 'Prop', environment: 'Environment', vehicles: 'Vehicle', effects: 'Effect',
        ui: 'UI', uncategorized: 'Other'
    };

    /* ---- State ---- */
    var containerEl = null;
    var rootEl = null;
    var visible = false;
    var keyboardBound = false;
    var pollTimer = null;
    var busy = false;

    var inboxDir = '';
    var images = [];
    var categories = Object.keys(CATEGORY_LABELS);
    var gamesList = [];
    var selectedIndex = 0;
    var gameFilter = '';

    // Sort choices — games/category stay selected between images for fast batch sorting
    var selGames = [];
    var selCategory = 'characters';
    var selStarred = false;
    var nameValue = '';

    /* ---- Helpers ---- */
    function esc(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function formatSize(bytes) {
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function formatDate(iso) {
        var d = new Date(iso);
        return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
            d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    }

    /** ChatGPT downloads have meaningless names — only suggest a name if the file already has a real one */
    function suggestName(filename) {
        var base = filename.replace(/\.[^.]+$/, '');
        if (/^chatgpt image/i.test(base) || /^image[\s_-]*\d*$/i.test(base) || /^[0-9a-f-]{20,}$/i.test(base)) return '';
        return base.replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]/g, '');
    }

    function showToast(msg, type) {
        var el = document.createElement('div');
        el.className = 'ib-toast' + (type === 'error' ? ' ib-toast-error' : '');
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(function () { el.classList.add('ib-toast-show'); }, 10);
        setTimeout(function () {
            el.classList.remove('ib-toast-show');
            setTimeout(function () { el.remove(); }, 300);
        }, 2600);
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

    function current() {
        return images[selectedIndex] || null;
    }

    /* ---- Data ---- */
    function fetchGames() {
        return fetch('/api/games').then(function (r) { return r.json(); }).then(function (data) {
            var arr = Array.isArray(data) ? data : (data.games || []);
            gamesList = arr.map(function (g) {
                return { id: g.id || g.folder || g.name, name: g.name || g.id, icon: g.icon || '🎮' };
            });
        }).catch(function () { gamesList = []; });
    }

    function loadInbox(keepSelection) {
        var prevFile = current() ? current().filename : null;
        return fetch('/api/pipeline/inbox').then(function (r) { return r.json(); }).then(function (data) {
            var oldCount = images.length;
            var oldKey = images.map(function (i) { return i.filename; }).join('|');
            images = data.images || [];
            inboxDir = data.dir || inboxDir;
            if (data.categories) categories = data.categories;

            var newKey = images.map(function (i) { return i.filename; }).join('|');
            if (keepSelection && prevFile) {
                var idx = images.findIndex(function (i) { return i.filename === prevFile; });
                selectedIndex = idx !== -1 ? idx : Math.min(selectedIndex, Math.max(0, images.length - 1));
            } else {
                selectedIndex = Math.min(selectedIndex, Math.max(0, images.length - 1));
            }
            updateCountBadge();
            // Skip re-render on unchanged polls so typing in the name field isn't interrupted
            if (newKey !== oldKey || oldCount !== images.length) {
                if (!keepSelection || current() && current().filename !== prevFile) resetNameFor(current());
                render();
            }
        }).catch(function () {});
    }

    function updateCountBadge() {
        var badge = document.getElementById('pl-inbox-count');
        if (!badge) return;
        badge.textContent = images.length;
        badge.style.display = images.length > 0 ? '' : 'none';
    }

    /** Fetch count only (used by the Pipeline toolbar while the Inbox view is hidden) */
    function refreshCount() {
        return fetch('/api/pipeline/inbox').then(function (r) { return r.json(); }).then(function (data) {
            if (!visible) images = data.images || [];
            updateCountBadge();
        }).catch(function () {});
    }

    function resetNameFor(img) {
        nameValue = img ? suggestName(img.filename) : '';
        selStarred = false;
    }

    function sortCurrent(dest) {
        var img = current();
        if (!img || busy) return;
        var nameInput = rootEl.querySelector('#ib-name');
        if (nameInput) nameValue = nameInput.value.trim();
        if (dest !== 'rejected' && !nameValue) {
            showToast('Give it a name first — it becomes the 3D model name', 'error');
            if (nameInput) nameInput.focus();
            return;
        }
        if (dest !== 'rejected' && selGames.length === 0) {
            if (!confirmNoGame()) return;
        }
        busy = true;
        fetch('/api/pipeline/inbox/sort', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                file: img.filename,
                name: nameValue || img.filename.replace(/\.[^.]+$/, ''),
                games: selGames,
                category: selCategory,
                starred: selStarred,
                dest: dest
            })
        }).then(function (r) {
            return r.json().then(function (data) {
                if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
                return data;
            });
        }).then(function (data) {
            if (selGames.length) saveRecentGames(selGames);
            var label = dest === 'approved' ? 'Approved for 3D' : dest === 'rejected' ? 'Rejected' : 'Sent to Concept Review';
            showToast(label + ': ' + data.filename);
            images.splice(selectedIndex, 1);
            if (selectedIndex >= images.length) selectedIndex = Math.max(0, images.length - 1);
            resetNameFor(current());
            updateCountBadge();
            render();
            focusName();
        }).catch(function (err) {
            showToast(err.message, 'error');
        }).then(function () { busy = false; });
    }

    // Untagged art lands in the library — warn once per session so it isn't accidental
    var noGameWarned = false;
    function confirmNoGame() {
        if (noGameWarned) return true;
        noGameWarned = true;
        showToast('No game tagged — press again to send it to the library untagged', 'error');
        return false;
    }

    /* ---- Styles ---- */
    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        var css = '';
        css += '.ib-root { display:flex; height:100%; min-height:0; background:#0a0a12; color:#e0dce8; font-family:"Segoe UI",system-ui,-apple-system,sans-serif; }';
        css += '.ib-left { width:280px; flex-shrink:0; display:flex; flex-direction:column; border-right:1px solid rgba(255,255,255,0.06); min-height:0; }';
        css += '.ib-left-head { padding:10px 12px; border-bottom:1px solid rgba(255,255,255,0.06); display:flex; flex-direction:column; gap:8px; }';
        css += '.ib-title { font-size:11px; font-weight:700; letter-spacing:0.12em; color:#d4af37; text-transform:uppercase; display:flex; align-items:center; gap:8px; }';
        css += '.ib-title .ib-count { background:rgba(212,175,55,0.15); color:#d4af37; border-radius:8px; padding:1px 7px; font-size:10px; letter-spacing:0; }';
        css += '.ib-path { font-family:Consolas,monospace; font-size:10px; color:#6a6450; word-break:break-all; cursor:pointer; }';
        css += '.ib-path:hover { color:#d4af37; }';
        css += '.ib-head-btns { display:flex; gap:6px; }';
        css += '.ib-btn { background:rgba(21,19,38,0.9); border:1px solid rgba(255,255,255,0.08); border-radius:6px; padding:6px 10px; font-family:inherit; font-size:11px; font-weight:600; color:#8a84a0; cursor:pointer; transition:all 0.15s; }';
        css += '.ib-btn:hover { border-color:#d4af37; color:#d4af37; }';
        css += '.ib-list { flex:1; overflow-y:auto; padding:8px; display:grid; grid-template-columns:1fr 1fr; gap:8px; align-content:start; }';
        css += '.ib-thumb { position:relative; aspect-ratio:1; border-radius:6px; overflow:hidden; border:2px solid transparent; background:#151326; cursor:pointer; }';
        css += '.ib-thumb img { width:100%; height:100%; object-fit:contain; display:block; }';
        css += '.ib-thumb:hover { border-color:rgba(212,175,55,0.35); }';
        css += '.ib-thumb.selected { border-color:#d4af37; box-shadow:0 0 0 1px #d4af37; }';
        css += '.ib-thumb-date { position:absolute; left:0; right:0; bottom:0; padding:2px 6px; font-size:9px; color:#bdb7c9; background:rgba(10,10,18,0.8); }';
        css += '.ib-center { flex:1; min-width:0; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:20px; gap:10px; position:relative; }';
        css += '.ib-preview { max-width:100%; max-height:calc(100% - 40px); object-fit:contain; border-radius:6px; background:#f4f4f4; }';
        css += '.ib-preview-meta { font-size:11px; color:#6a6450; font-family:Consolas,monospace; }';
        css += '.ib-nav { position:absolute; top:50%; transform:translateY(-50%); background:rgba(21,19,38,0.8); border:1px solid rgba(255,255,255,0.08); color:#8a84a0; width:34px; height:34px; border-radius:50%; cursor:pointer; font-size:16px; }';
        css += '.ib-nav:hover { color:#d4af37; border-color:#d4af37; }';
        css += '.ib-nav.prev { left:12px; } .ib-nav.next { right:12px; }';
        css += '.ib-empty { display:flex; flex-direction:column; align-items:center; gap:12px; color:#8a84a0; font-size:13px; text-align:center; max-width:460px; line-height:1.6; }';
        css += '.ib-empty code { font-family:Consolas,monospace; color:#d4af37; background:rgba(212,175,55,0.08); padding:2px 6px; border-radius:4px; user-select:all; }';
        css += '.ib-empty-icon { font-size:42px; opacity:0.6; }';
        css += '.ib-right { width:320px; flex-shrink:0; border-left:1px solid rgba(255,255,255,0.06); display:flex; flex-direction:column; min-height:0; }';
        css += '.ib-panel { flex:1; overflow-y:auto; padding:14px; display:flex; flex-direction:column; gap:16px; }';
        css += '.ib-section-label { font-size:10px; font-weight:700; letter-spacing:0.12em; color:#6a6450; text-transform:uppercase; margin-bottom:6px; display:flex; justify-content:space-between; }';
        css += '.ib-section-label span { letter-spacing:0; text-transform:none; font-weight:400; }';
        css += '.ib-input { width:100%; box-sizing:border-box; background:#151326; border:1px solid rgba(255,255,255,0.1); border-radius:6px; padding:8px 10px; color:#e0dce8; font-family:Consolas,monospace; font-size:13px; outline:none; }';
        css += '.ib-input:focus { border-color:#d4af37; }';
        css += '.ib-input.small { font-family:inherit; font-size:11px; padding:5px 8px; margin-bottom:6px; }';
        css += '.ib-hint { font-size:10px; color:#6a6450; margin-top:4px; }';
        css += '.ib-chips { display:flex; flex-wrap:wrap; gap:5px; }';
        css += '.ib-games { max-height:220px; overflow-y:auto; }';
        css += '.ib-chip { display:inline-flex; align-items:center; gap:5px; background:rgba(21,19,38,0.9); border:1px solid rgba(255,255,255,0.08); border-radius:12px; padding:4px 10px; font-size:11px; color:#8a84a0; cursor:pointer; transition:all 0.12s; user-select:none; }';
        css += '.ib-chip:hover { border-color:rgba(212,175,55,0.4); color:#e0dce8; }';
        css += '.ib-chip.active { background:rgba(212,175,55,0.14); border-color:#d4af37; color:#f0c850; }';
        css += '.ib-chip .ib-key { font-family:Consolas,monospace; font-size:9px; color:#6a6450; }';
        css += '.ib-chip.active .ib-key { color:#d4af37; }';
        css += '.ib-star { width:100%; text-align:left; }';
        css += '.ib-star.active { border-color:#d4af37; color:#d4af37; background:rgba(212,175,55,0.1); }';
        css += '.ib-actions { padding:14px; border-top:1px solid rgba(255,255,255,0.06); display:flex; flex-direction:column; gap:6px; }';
        css += '.ib-action { width:100%; padding:9px 12px; border-radius:6px; font-family:inherit; font-size:12px; font-weight:600; cursor:pointer; display:flex; justify-content:space-between; align-items:center; border:1px solid; transition:all 0.15s; }';
        css += '.ib-action kbd { font-family:Consolas,monospace; font-size:9px; opacity:0.7; }';
        css += '.ib-action.send { background:rgba(212,175,55,0.15); border-color:#d4af37; color:#f0c850; }';
        css += '.ib-action.send:hover { background:rgba(212,175,55,0.25); }';
        css += '.ib-action.approve { background:rgba(34,197,94,0.08); border-color:rgba(34,197,94,0.4); color:#4ade80; }';
        css += '.ib-action.approve:hover { background:rgba(34,197,94,0.16); }';
        css += '.ib-action.reject { background:transparent; border-color:rgba(239,68,68,0.3); color:#f87171; }';
        css += '.ib-action.reject:hover { background:rgba(239,68,68,0.1); }';
        css += '.ib-action:disabled { opacity:0.35; cursor:default; }';
        css += '.ib-keys { font-size:10px; color:#6a6450; line-height:1.6; }';
        css += '.ib-toast { position:fixed; bottom:24px; left:50%; transform:translateX(-50%) translateY(20px); background:#151326; border:1px solid #d4af37; color:#f0c850; padding:8px 16px; border-radius:6px; font-size:12px; opacity:0; transition:all 0.25s; z-index:10000; pointer-events:none; }';
        css += '.ib-toast.ib-toast-error { border-color:#ef4444; color:#f87171; }';
        css += '.ib-toast-show { opacity:1; transform:translateX(-50%) translateY(0); }';
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = css;
        document.head.appendChild(style);
    }

    /* ---- Render ---- */
    function render() {
        if (!rootEl) return;
        var img = current();
        var refocusName = document.activeElement && document.activeElement.id === 'ib-name';
        var html = '<div class="ib-root">';

        // Left — inbox list
        html += '<div class="ib-left"><div class="ib-left-head">';
        html += '<div class="ib-title">Art Inbox <span class="ib-count">' + images.length + '</span></div>';
        html += '<div class="ib-path" id="ib-path" title="Click to open in Explorer">' + esc(inboxDir) + '</div>';
        html += '<div class="ib-head-btns">';
        html += '<button class="ib-btn" id="ib-open">📂 Open Folder</button>';
        html += '<button class="ib-btn" id="ib-refresh">↻ Refresh</button>';
        html += '</div></div>';
        html += '<div class="ib-list">';
        for (var i = 0; i < images.length; i++) {
            html += '<div class="ib-thumb' + (i === selectedIndex ? ' selected' : '') + '" data-idx="' + i + '" title="' + esc(images[i].filename) + '">';
            html += '<img loading="lazy" src="' + esc(images[i].url) + '" alt="">';
            html += '<div class="ib-thumb-date">' + esc(formatDate(images[i].modified)) + '</div></div>';
        }
        html += '</div></div>';

        // Center — preview
        html += '<div class="ib-center">';
        if (img) {
            html += '<img class="ib-preview" src="' + esc(img.url) + '" alt="">';
            html += '<div class="ib-preview-meta">' + esc(img.filename) + ' · ' + formatSize(img.size) +
                ' · ' + (selectedIndex + 1) + ' of ' + images.length + '</div>';
            if (images.length > 1) {
                html += '<button class="ib-nav prev" data-nav="-1" title="Previous (←)">‹</button>';
                html += '<button class="ib-nav next" data-nav="1" title="Next (→)">›</button>';
            }
        } else {
            html += '<div class="ib-empty"><div class="ib-empty-icon">📥</div>';
            html += '<div><b>Inbox is empty.</b></div>';
            html += '<div>Save your ChatGPT art into<br><code>' + esc(inboxDir || 'pipeline\\inbox') + '</code><br>' +
                'It shows up here automatically — then name it, tag the game, and send it into the pipeline.</div>';
            html += '<button class="ib-btn" id="ib-open-empty">📂 Open Inbox Folder</button></div>';
        }
        html += '</div>';

        // Right — sort panel
        var disabled = img ? '' : ' disabled';
        html += '<div class="ib-right"><div class="ib-panel">';

        html += '<div><div class="ib-section-label">Name</div>';
        html += '<input class="ib-input" id="ib-name" placeholder="e.g. princessKnight1" value="' + esc(nameValue) + '"' + disabled + ' spellcheck="false" autocomplete="off">';
        html += '<div class="ib-hint">Becomes the file and 3D model name. Letters, numbers, _ and -.</div></div>';

        var games = orderedGames();
        html += '<div><div class="ib-section-label">Games <span>' + (selGames.length ? selGames.length + ' tagged' : 'none → library') + '</span></div>';
        html += '<input class="ib-input small" id="ib-game-filter" placeholder="Filter games…" value="' + esc(gameFilter) + '">';
        html += '<div class="ib-chips ib-games">';
        for (var g = 0; g < games.length; g++) {
            var on = selGames.indexOf(games[g].id) !== -1;
            html += '<div class="ib-chip' + (on ? ' active' : '') + '" data-game="' + esc(games[g].id) + '">';
            if (g < 9) html += '<span class="ib-key">' + (g + 1) + '</span>';
            html += esc(games[g].icon) + ' ' + esc(games[g].name) + '</div>';
        }
        if (!games.length) html += '<div class="ib-hint">No games match.</div>';
        html += '</div></div>';

        html += '<div><div class="ib-section-label">Category</div><div class="ib-chips">';
        for (var c = 0; c < categories.length; c++) {
            html += '<div class="ib-chip' + (categories[c] === selCategory ? ' active' : '') + '" data-category="' + esc(categories[c]) + '">' +
                esc(CATEGORY_LABELS[categories[c]] || categories[c]) + '</div>';
        }
        html += '</div></div>';

        html += '<div><button class="ib-btn ib-star' + (selStarred ? ' active' : '') + '" id="ib-star"' + disabled + '>' +
            (selStarred ? '★' : '☆') + ' Highlight (star) <span class="ib-key" style="float:right">S</span></button></div>';

        html += '<div class="ib-keys">← → browse · 1–9 toggle game · S star<br>Games and category stay selected for the next image.</div>';
        html += '</div>';

        html += '<div class="ib-actions">';
        html += '<button class="ib-action send" data-dest="unapproved"' + disabled + '>Send to Concept Review <kbd>Enter</kbd></button>';
        html += '<button class="ib-action approve" data-dest="approved"' + disabled + '>Approve for 3D <kbd>Shift+Enter</kbd></button>';
        html += '<button class="ib-action reject" data-dest="rejected"' + disabled + '>Reject <kbd>Del</kbd></button>';
        html += '</div></div>';

        html += '</div>';
        rootEl.innerHTML = html;
        wireEvents();
        if (refocusName) focusName();
        var sel = rootEl.querySelector('.ib-thumb.selected');
        if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
    }

    function focusName() {
        var input = rootEl && rootEl.querySelector('#ib-name');
        if (input && !input.disabled) input.focus();
    }

    function select(idx) {
        if (idx < 0 || idx >= images.length || idx === selectedIndex) return;
        selectedIndex = idx;
        resetNameFor(current());
        render();
    }

    function toggleGame(id) {
        var i = selGames.indexOf(id);
        if (i === -1) selGames.push(id); else selGames.splice(i, 1);
        captureName();
        render();
    }

    function captureName() {
        var input = rootEl && rootEl.querySelector('#ib-name');
        if (input) nameValue = input.value;
    }

    function openFolder() {
        fetch('/api/pipeline/inbox/open', { method: 'POST' }).catch(function () {});
    }

    /* ---- Events ---- */
    function wireEvents() {
        rootEl.querySelectorAll('.ib-thumb').forEach(function (el) {
            el.addEventListener('click', function () { captureName(); select(parseInt(el.getAttribute('data-idx'), 10)); });
        });
        rootEl.querySelectorAll('.ib-nav').forEach(function (el) {
            el.addEventListener('click', function () { select(selectedIndex + parseInt(el.getAttribute('data-nav'), 10)); });
        });
        rootEl.querySelectorAll('[data-game]').forEach(function (el) {
            el.addEventListener('click', function () { toggleGame(el.getAttribute('data-game')); });
        });
        rootEl.querySelectorAll('[data-category]').forEach(function (el) {
            el.addEventListener('click', function () { selCategory = el.getAttribute('data-category'); captureName(); render(); });
        });
        rootEl.querySelectorAll('.ib-action').forEach(function (el) {
            el.addEventListener('click', function () { sortCurrent(el.getAttribute('data-dest')); });
        });

        var star = rootEl.querySelector('#ib-star');
        if (star) star.addEventListener('click', function () { selStarred = !selStarred; captureName(); render(); });

        var nameInput = rootEl.querySelector('#ib-name');
        if (nameInput) nameInput.addEventListener('input', function () { nameValue = nameInput.value; });

        var filter = rootEl.querySelector('#ib-game-filter');
        if (filter) {
            filter.addEventListener('input', function () {
                gameFilter = filter.value;
                captureName();
                var pos = filter.selectionStart;
                render();
                var f2 = rootEl.querySelector('#ib-game-filter');
                if (f2) { f2.focus(); f2.setSelectionRange(pos, pos); }
            });
        }

        ['#ib-open', '#ib-open-empty', '#ib-path'].forEach(function (sel) {
            var el = rootEl.querySelector(sel);
            if (el) el.addEventListener('click', openFolder);
        });
        var refresh = rootEl.querySelector('#ib-refresh');
        if (refresh) refresh.addEventListener('click', function () { captureName(); loadInbox(true).then(render); });
    }

    function handleKeyDown(e) {
        if (!visible || !rootEl) return;
        var tag = e.target && e.target.tagName;
        var typing = tag === 'INPUT' || tag === 'TEXTAREA';

        if (e.key === 'Enter') {
            if (e.target && e.target.id === 'ib-game-filter') return;
            e.preventDefault();
            sortCurrent(e.shiftKey ? 'approved' : 'unapproved');
            return;
        }
        if (e.key === 'Escape' && typing) { e.target.blur(); return; }
        if (typing) return;

        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); select(selectedIndex - 1); }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); select(selectedIndex + 1); }
        else if (e.key === 'Delete') { e.preventDefault(); sortCurrent('rejected'); }
        else if (e.key === 's' || e.key === 'S') { selStarred = !selStarred; render(); }
        else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); focusName(); }
        else if (/^[1-9]$/.test(e.key)) {
            var g = orderedGames()[parseInt(e.key, 10) - 1];
            if (g) toggleGame(g.id);
        }
    }

    /* ---- Public API ---- */
    function init(containerId) {
        containerEl = document.getElementById(containerId);
        if (!containerEl) return;
        injectStyles();
        containerEl.innerHTML = '';
        rootEl = document.createElement('div');
        rootEl.style.height = '100%';
        containerEl.appendChild(rootEl);
        if (!keyboardBound) {
            document.addEventListener('keydown', handleKeyDown);
            keyboardBound = true;
        }
        render();
        Promise.all([fetchGames(), loadInbox(false)]).then(function () {
            resetNameFor(current());
            render();
            focusName();
        });
    }

    function show() {
        visible = true;
        if (containerEl) containerEl.style.display = '';
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(function () { if (!busy) loadInbox(true); }, POLL_MS);
    }

    function hide() {
        visible = false;
        if (containerEl) containerEl.style.display = 'none';
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    return {
        init: init,
        show: show,
        hide: hide,
        refreshCount: refreshCount
    };
})();
