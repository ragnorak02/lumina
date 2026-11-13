/* ============================================================
   pipeline-tab.js — Pipeline tab (window.PipelineTab)

   Four sub-views behind one segmented toolbar:
     Inbox           js/inbox-tab.js        (window.ArtInbox)
     Concept Review  js/concept-reviewer.js (window.ConceptReviewer)
     Generated       borrows the Hunyuan browser DOM from #mode-hunyuan
     Models          js/tabs/models-board.js (window.ModelsBoard)

   Deep link: #pipeline/inbox | #pipeline/concepts | #pipeline/generated | #pipeline/models
   The last sub-view is remembered (localStorage 'lumina-pipeline-sub').
   Keyboard: one Lumina.hotkeys binding, dispatched to the visible sub-view.
   ============================================================ */

var PipelineTab = (function () {
    'use strict';

    var L = window.Lumina;
    var TAB = 'pipeline';
    var SUB_KEY = 'lumina-pipeline-sub';
    var SUBS = ['inbox', 'concepts', 'generated', 'models'];
    var SUB_ALIASES = { review: 'concepts', concept: 'concepts', 'concept-review': 'concepts', hunyuan: 'generated', board: 'models', model: 'models' };
    var SUB_LABELS = { inbox: 'Inbox', concepts: 'Concept Review', generated: 'Generated', models: 'Models' };

    var STAGES = ['concept', 'curated', 'queued', 'converting', 'raw', 'modeling', 'rigging', 'review', 'approved', 'synced'];
    var STAGE_LABELS = {
        concept: 'Concept', curated: 'Curated', queued: 'Queued', converting: 'Converting', raw: 'Raw',
        modeling: 'Modeling', rigging: 'Rigging', review: 'Review', approved: 'Approved', synced: 'Synced'
    };

    var HINTS = {
        inbox: [['← →', 'browse'], ['Enter', 'send to review'], ['Shift+Enter', 'approve for 3D'], ['Del', 'reject'],
                ['1–9', 'toggle game'], ['S', 'star'], ['N', 'name'], ['Esc', 'leave field']],
        concepts: [['Click', 'select'], ['Shift+Click', 'range'], ['Ctrl+A', 'select all'], ['Esc', 'deselect / close'],
                   ['Enter', 'open / approve'], ['Del', 'reject'], ['← →', 'preview nav'], ['S', 'star']],
        generated: [],
        models: [['← → ↑ ↓', 'move between cards'], ['Enter', 'open'], ['Esc', 'close'], ['← →', 'switch run (detail)'],
                 ['S', 'star (detail)'], ['/', 'search'], ['N', 'new from concept']]
    };

    /* ---- State ---- */
    var rootEl = null;
    var els = {};
    var currentSub = 'concepts';
    var activeSub = null;          // sub-view whose resources are currently "entered"
    var summaryOpen = false;
    var inited = { inbox: false, concepts: false, models: false };
    var hunyuanBorrowed = false;

    function loadSub() {
        try { var s = localStorage.getItem(SUB_KEY); if (SUBS.indexOf(s) !== -1) return s; } catch (e) {}
        return 'concepts';
    }
    function saveSub(s) { try { localStorage.setItem(SUB_KEY, s); } catch (e) {} }
    function normSub(s) {
        s = (s || '').toLowerCase();
        s = SUB_ALIASES[s] || s;
        return SUBS.indexOf(s) !== -1 ? s : null;
    }
    function hashSub() {
        var parts = (location.hash || '').replace(/^#/, '').split('/');
        return parts[0] === TAB ? normSub(parts[1]) : null;
    }
    function writeHash() {
        if (L.isDetached || L.tabs.current() !== TAB) return;
        try { history.replaceState(null, '', '#' + TAB + '/' + currentSub); } catch (e) {}
    }

    /* ============================================================
       RENDER (once) — toolbar card, summary, three view hosts, hints
       ============================================================ */
    function build() {
        rootEl.innerHTML =
            '<div class="pl-root">' +
              '<div class="l-card pl-bar">' +
                '<div class="pl-bar-row">' +
                  '<div class="l-seg" role="tablist" aria-label="Pipeline view">' +
                    SUBS.map(function (s) {
                        return '<button type="button" role="tab" data-sub="' + s + '" aria-pressed="false">' +
                            L.esc(SUB_LABELS[s]) +
                            (s === 'inbox' ? ' <span class="l-badge pl-inbox-badge" id="pl-inbox-count" hidden></span>' : '') +
                            '</button>';
                    }).join('') +
                  '</div>' +
                  '<span class="pl-spacer"></span>' +
                  '<button type="button" class="l-btn sm ghost" id="pl-summary-btn" aria-pressed="false" aria-controls="pl-summary">' +
                    L.icon('board', 16) + '<span>Summary</span></button>' +
                  '<button type="button" class="l-btn sm" id="pl-refresh-btn">' + L.icon('refresh', 16) + '<span>Refresh</span></button>' +
                '</div>' +
                '<div class="pl-summary" id="pl-summary" hidden></div>' +
              '</div>' +
              '<section class="pl-view" id="pl-inbox-container" data-view="inbox" hidden></section>' +
              '<section class="pl-view" id="pl-concept-container" data-view="concepts" hidden></section>' +
              '<section class="pl-view l-card pl-generated" id="pl-hunyuan-container" data-view="generated" hidden></section>' +
              '<section class="pl-view" id="pl-models-container" data-view="models" hidden></section>' +
              '<div class="pl-hints" id="pl-hints" aria-label="Keyboard shortcuts"></div>' +
            '</div>';

        els.seg = rootEl.querySelector('.l-seg');
        els.summaryBtn = rootEl.querySelector('#pl-summary-btn');
        els.refreshBtn = rootEl.querySelector('#pl-refresh-btn');
        els.summary = rootEl.querySelector('#pl-summary');
        els.badge = rootEl.querySelector('#pl-inbox-count');
        els.hints = rootEl.querySelector('#pl-hints');
        els.views = {
            inbox: rootEl.querySelector('#pl-inbox-container'),
            concepts: rootEl.querySelector('#pl-concept-container'),
            generated: rootEl.querySelector('#pl-hunyuan-container'),
            models: rootEl.querySelector('#pl-models-container')
        };

        els.seg.addEventListener('click', function (e) {
            var b = e.target.closest('[data-sub]');
            if (b) switchSub(b.getAttribute('data-sub'));
        });
        els.summaryBtn.addEventListener('click', toggleSummary);
        els.refreshBtn.addEventListener('click', function () { refresh(els.refreshBtn); });
    }

    function renderSeg() {
        els.seg.querySelectorAll('[data-sub]').forEach(function (b) {
            var on = b.getAttribute('data-sub') === currentSub;
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
    }

    function renderHints() {
        var list = HINTS[currentSub] || [];
        els.hints.hidden = !list.length;
        els.hints.innerHTML = list.map(function (h) {
            return '<span><kbd>' + L.esc(h[0]) + '</kbd> ' + L.esc(h[1]) + '</span>';
        }).join('');
    }

    function setInboxCount(n) {
        n = n || 0;
        if (els.badge) {
            els.badge.hidden = !n;
            els.badge.textContent = n > 99 ? '99+' : String(n);
        }
        if (L.tabs.setBadge) L.tabs.setBadge(TAB, n);
    }

    /* ============================================================
       SUMMARY — stage counts (asset tracker) + concept folder counts
       ============================================================ */
    function toggleSummary() {
        summaryOpen = !summaryOpen;
        els.summaryBtn.setAttribute('aria-pressed', summaryOpen ? 'true' : 'false');
        els.summary.hidden = !summaryOpen;
        if (summaryOpen) loadSummary();
    }

    function loadSummary() {
        if (!summaryOpen) return Promise.resolve();
        els.summary.innerHTML = '<div class="l-skeleton pl-summary-skel"></div>';
        return Promise.all([
            L.api('/api/pipeline/stats', { silent: true }).catch(function (e) { return { error: e.message }; }),
            L.api('/api/pipeline/concepts?folder=unapproved', { silent: true }).catch(function (e) { return { error: e.message }; })
        ]).then(function (r) {
            var stats = r[0] || {}, concepts = r[1] || {};
            if (stats.error && concepts.error) {
                els.summary.innerHTML = '<div class="pl-summary-msg">Summary unavailable: ' + L.esc(stats.error) + '</div>';
                return;
            }
            var c = concepts.counts || {};
            var h = '<div class="pl-summary-group"><span class="l-label">Concepts</span>';
            [['unapproved', 'Unapproved', 'warn'], ['approved', 'Approved', 'ok'], ['generated', 'Generated', 'accent'], ['rejected', 'Rejected', 'bad']].forEach(function (f) {
                h += '<span class="l-pill ' + f[2] + '">' + L.esc(f[1]) + ' <b class="l-num">' + (c[f[0]] || 0) + '</b></span>';
            });
            h += '<span class="l-pill">Starred <b class="l-num">' + (c.__starred || 0) + '</b></span></div>';
            var counts = stats.counts || {};
            h += '<div class="pl-summary-group"><span class="l-label">Asset stages</span>';
            STAGES.forEach(function (s) {
                var n = counts[s] || 0;
                h += '<span class="l-pill' + (n ? ' accent' : '') + '">' + L.esc(STAGE_LABELS[s]) + ' <b class="l-num">' + n + '</b></span>';
            });
            h += '<span class="l-pill">Total <b class="l-num">' + (stats.total || 0) + '</b></span></div>';
            els.summary.innerHTML = h;
        });
    }

    /* ============================================================
       SUB-VIEW LIFECYCLE
       ============================================================ */
    function enterSub(sub) {
        if (activeSub === sub) return;
        if (activeSub) leaveSub();
        activeSub = sub;
        SUBS.forEach(function (s) { els.views[s].hidden = s !== sub; });

        if (sub === 'inbox' && window.ArtInbox) {
            if (!inited.inbox) { inited.inbox = true; window.ArtInbox.init(els.views.inbox, { onCount: setInboxCount }); }
            window.ArtInbox.show();
        } else if (sub === 'concepts' && window.ConceptReviewer) {
            if (!inited.concepts) { inited.concepts = true; window.ConceptReviewer.init(els.views.concepts); }
            window.ConceptReviewer.show();
        } else if (sub === 'generated') {
            borrowHunyuan();
        } else if (sub === 'models' && window.ModelsBoard) {
            if (!inited.models) { inited.models = true; window.ModelsBoard.init(els.views.models); }
            window.ModelsBoard.onShow();
        }
    }

    function leaveSub() {
        var sub = activeSub;
        activeSub = null;
        if (sub === 'inbox' && window.ArtInbox) window.ArtInbox.hide();
        else if (sub === 'concepts' && window.ConceptReviewer) window.ConceptReviewer.hide();
        else if (sub === 'generated') returnHunyuan();
        else if (sub === 'models' && window.ModelsBoard) window.ModelsBoard.onHide();
    }

    function switchSub(sub) {
        sub = normSub(sub);
        if (!sub) return;
        currentSub = sub;
        saveSub(sub);
        renderSeg();
        renderHints();
        enterSub(sub);
        writeHash();
    }

    /* ---- Generated: borrow the Hunyuan browser DOM ---- */
    function hunyuanHome() { return document.getElementById('mode-hunyuan'); }

    function borrowHunyuan() {
        var home = hunyuanHome();
        var host = els.views.generated;
        if (!home || !host) return;
        var hy = L.tabs.get('hunyuan');
        if (hy && !hy.inited && window.HunyuanTab && window.HunyuanTab.init) {
            hy.inited = true;
            try { window.HunyuanTab.init(home); } catch (e) { console.error('[PipelineTab] Hunyuan init', e); }
        }
        // Drop any previous "unavailable" message, then move the Hunyuan children in
        var empty = host.querySelector('.pl-generated-empty');
        if (empty) host.removeChild(empty);
        while (home.firstChild) host.appendChild(home.firstChild);
        hunyuanBorrowed = true;
        if (!host.firstChild) {
            host.innerHTML = '<div class="l-empty pl-generated-empty"><h3>Hunyuan browser unavailable</h3>' +
                '<p>The 3D asset browser did not load. Open the Hunyuan tab to retry.</p></div>';
        }
        if (window.HunyuanTab && typeof window.HunyuanTab.onShow === 'function') {
            try { window.HunyuanTab.onShow(host); } catch (e) { console.error(e); }
        }
        // three.js canvases size themselves on window resize
        setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 60);
    }

    function returnHunyuan() {
        var home = hunyuanHome();
        var host = els.views.generated;
        if (!home || !host || !hunyuanBorrowed) return;
        if (window.HunyuanTab && typeof window.HunyuanTab.onHide === 'function') {
            try { window.HunyuanTab.onHide(); } catch (e) { console.error(e); }
        }
        var empty = host.querySelector('.pl-generated-empty');
        if (empty) host.removeChild(empty);
        while (host.firstChild) home.appendChild(host.firstChild);
        hunyuanBorrowed = false;
    }

    /* ---- Refresh: never re-renders the host of the borrowed Hunyuan DOM ---- */
    function refresh(btn) {
        var jobs = [loadSummary()];
        if (currentSub === 'inbox' && window.ArtInbox) jobs.push(window.ArtInbox.refresh());
        else if (window.ArtInbox) jobs.push(window.ArtInbox.refreshCount());
        if (currentSub === 'concepts' && window.ConceptReviewer) jobs.push(window.ConceptReviewer.refresh());
        if (currentSub === 'models' && window.ModelsBoard) jobs.push(window.ModelsBoard.refresh());
        if (currentSub === 'generated') {
            if (window.HunyuanTab && typeof window.HunyuanTab.refresh === 'function') jobs.push(window.HunyuanTab.refresh());
            else {
                var b = els.views.generated.querySelector('#hy-btn-refresh');
                if (b) b.click();
            }
        }
        return L.busy(btn, Promise.all(jobs.map(function (p) { return Promise.resolve(p).catch(function () {}); })));
    }

    /* ---- Keyboard: one binding for the whole tab, routed by sub-view ---- */
    function onKey(e) {
        if (!rootEl || L.tabs.current() !== TAB) return;
        if (currentSub === 'inbox' && window.ArtInbox && window.ArtInbox.handleKey) window.ArtInbox.handleKey(e);
        else if (currentSub === 'concepts' && window.ConceptReviewer && window.ConceptReviewer.handleKey) window.ConceptReviewer.handleKey(e);
        else if (currentSub === 'models' && window.ModelsBoard && window.ModelsBoard.handleKey) window.ModelsBoard.handleKey(e);
    }

    function onHashChange() {
        if (L.tabs.current() !== TAB) return;
        var s = hashSub();
        if (s && s !== currentSub) switchSub(s);
    }

    /* ============================================================
       MODULE CONTRACT
       ============================================================ */
    function init(container) {
        rootEl = container || document.getElementById('mode-pipeline');
        if (!rootEl) return;
        currentSub = hashSub() || loadSub();
        build();
        renderSeg();
        renderHints();
        L.hotkeys.bind(TAB, onKey, { allowTyping: true });
        // tabs.show rewrites the hash to '#pipeline' after onShow — put the sub-view back
        L.tabs.onChange(function (id) { if (id === TAB) writeHash(); });
        window.addEventListener('hashchange', onHashChange);
        document.addEventListener('lumina:pad', function (e) {
            if (!e.detail || e.detail.tab !== TAB) return;
            var i = SUBS.indexOf(currentSub);
            if (e.detail.button === 'X') switchSub(SUBS[(i + 1) % SUBS.length]);
        });
    }

    function onShow() {
        if (!rootEl) return;
        var s = hashSub();
        if (s) { currentSub = s; saveSub(s); }
        renderSeg();
        renderHints();
        enterSub(currentSub);
        if (currentSub !== 'inbox' && window.ArtInbox) window.ArtInbox.refreshCount();
        if (summaryOpen) loadSummary();
    }

    function onHide() {
        // Release sub-view resources; Generated hands the Hunyuan DOM back to #mode-hunyuan
        if (activeSub) leaveSub();
    }

    return {
        init: init,
        onShow: onShow,
        onHide: onHide,
        show: function (sub) { if (L.tabs.current() !== TAB) L.tabs.show(TAB); switchSub(sub); },
        /** Open the Models board, optionally on one model's detail */
        showModel: function (id) {
            if (L.tabs.current() !== TAB) L.tabs.show(TAB);
            switchSub('models');
            if (id && window.ModelsBoard && window.ModelsBoard.open) window.ModelsBoard.open(id);
        },
        currentSub: function () { return currentSub; },
        setInboxCount: setInboxCount
    };
})();
