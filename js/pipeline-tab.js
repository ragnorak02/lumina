/* ============================================================
   pipeline-tab.js — Pipeline & Kanban Tabs for LUMINA
   Features:
     - Kanban board with drag-and-drop between pipeline stages
     - Summary bar with stage counts (inline toggle)
     - Toolbar: add asset, open concepts folder, filter, refresh
     - Asset detail modal with edit, history, delete
     - Concept Review and HunYuan sub-views in Pipeline tab
   Renders Pipeline into #mode-pipeline, Kanban into #mode-kanban.
   ============================================================ */

var PipelineTab = (function () {
    'use strict';

    /* ---- Constants ---- */
    var STYLE_ID = 'pipeline-tab-styles';
    var ROOT_ID = 'mode-pipeline';

    var STAGES = [
        'concept', 'curated', 'queued', 'converting', 'raw',
        'modeling', 'rigging', 'review', 'approved', 'synced'
    ];

    var STAGE_LABELS = {
        concept: 'Concept',
        curated: 'Curated',
        queued: 'Queued',
        converting: 'Converting',
        raw: 'Raw',
        modeling: 'Modeling',
        rigging: 'Rigging',
        review: 'Review',
        approved: 'Approved',
        synced: 'Synced'
    };

    var STAGE_COLORS = {
        concept: '#a78bfa',
        curated: '#c084fc',
        queued: '#eab308',
        converting: '#f97316',
        raw: '#ef4444',
        modeling: '#00d4ff',
        rigging: '#06b6d4',
        review: '#d4af37',
        approved: '#22c55e',
        synced: '#10b981'
    };

    var CATEGORIES = [
        'characters', 'weapons', 'enemies', 'environment',
        'props', 'vehicles', 'effects', 'ui', 'uncategorized'
    ];

    var CATEGORY_COLORS = {
        characters: '#a78bfa',
        weapons: '#ef4444',
        enemies: '#f97316',
        environment: '#22c55e',
        props: '#eab308',
        vehicles: '#06b6d4',
        effects: '#c084fc',
        ui: '#00d4ff',
        uncategorized: '#6a6450'
    };

    var PRIORITY_LABELS = { 1: 'High', 2: 'Medium', 3: 'Low' };
    var PRIORITY_COLORS = { 1: '#ef4444', 2: '#eab308', 3: '#6a6450' };

    /* ---- State ---- */
    var rootEl = null;
    var kanbanRootEl = null;
    var assets = [];
    var stageCounts = {};
    var totalCount = 0;
    var filterCategory = '';
    var filterGame = '';
    var knownGames = [];
    var selectedAsset = null;
    var dragAssetId = null;
    var addModalOpen = false;
    var detailModalOpen = false;
    var currentView = 'concepts';   // 'inbox', 'concepts' or 'hunyuan'
    var summaryVisible = false;
    var currentActiveRoot = null;
    var currentRenderFn = null;

    /* ---- Helpers ---- */
    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function timeAgo(isoStr) {
        if (!isoStr) return '--';
        var now = Date.now();
        var then = new Date(isoStr).getTime();
        var diff = now - then;
        if (diff < 0) return 'just now';
        var mins = Math.floor(diff / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + 'm ago';
        var hours = Math.floor(mins / 60);
        if (hours < 24) return hours + 'h ago';
        var days = Math.floor(hours / 24);
        if (days < 30) return days + 'd ago';
        return Math.floor(days / 30) + 'mo ago';
    }

    function timeInStage(asset) {
        if (!asset || !asset.history || asset.history.length === 0) return '--';
        var last = asset.history[asset.history.length - 1];
        return timeAgo(last.at);
    }

    function apiFetch(url, opts) {
        opts = opts || {};
        return fetch(url, opts).then(function (r) {
            if (!r.ok) {
                return r.json().then(function (err) {
                    throw new Error(err.error || 'Request failed');
                });
            }
            return r.json();
        });
    }

    /* ---- Toast ---- */
    function showToast(msg, type) {
        var el = document.createElement('div');
        el.className = 'pl-toast' + (type === 'error' ? ' pl-toast-error' : '');
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(function () { el.classList.add('pl-toast-show'); }, 10);
        setTimeout(function () {
            el.classList.remove('pl-toast-show');
            setTimeout(function () { el.remove(); }, 300);
        }, 2500);
    }

    /* ============================================================
       DATA LOADING
       ============================================================ */
    function loadData() {
        return Promise.all([
            apiFetch('/api/pipeline'),
            apiFetch('/api/pipeline/stats')
        ]).then(function (results) {
            var pipelineData = results[0];
            var statsData = results[1];

            assets = pipelineData.assets || [];
            stageCounts = statsData.counts || {};
            totalCount = statsData.total || 0;

            // Extract unique games for filter
            var gameSet = {};
            for (var i = 0; i < assets.length; i++) {
                if (assets[i].targetGame) gameSet[assets[i].targetGame] = true;
            }
            knownGames = Object.keys(gameSet).sort();
        }).catch(function (err) {
            console.error('[PipelineTab] Load error:', err);
            assets = [];
            stageCounts = {};
            totalCount = 0;
        });
    }

    /* ============================================================
       STYLES
       ============================================================ */
    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        var s = document.createElement('style');
        s.id = STYLE_ID;
        s.textContent =
            /* Root layout */
            '#pipeline-tab-root {' +
                'display: flex; flex-direction: column; height: 100%;' +
                'font-family: "Segoe UI", Tahoma, Geneva, Verdana, sans-serif;' +
                'color: #e0dcd0;' +
            '}' +

            /* Summary bar */
            '.pl-summary {' +
                'display: flex; align-items: center; gap: 4px;' +
                'padding: 8px 14px; flex-shrink: 0;' +
                'border-bottom: 1px solid rgba(255,255,255,0.06);' +
                'overflow-x: auto;' +
            '}' +
            '.pl-summary-stage {' +
                'display: flex; align-items: center; gap: 5px;' +
                'font-size: 0.6rem; font-weight: 600;' +
                'text-transform: uppercase; letter-spacing: 0.04em;' +
                'padding: 4px 8px; border-radius: 4px;' +
                'background: rgba(255,255,255,0.03);' +
                'white-space: nowrap;' +
            '}' +
            '.pl-summary-count {' +
                'font-size: 0.7rem; font-weight: 700;' +
            '}' +
            '.pl-summary-arrow {' +
                'color: #3a3530; font-size: 0.65rem;' +
            '}' +
            '.pl-summary-total {' +
                'margin-left: auto; font-size: 0.65rem; font-weight: 600;' +
                'color: #d4af37; padding: 4px 10px;' +
                'background: rgba(212,175,55,0.08); border-radius: 4px;' +
                'white-space: nowrap;' +
            '}' +

            /* Toolbar */
            '.pl-toolbar {' +
                'display: flex; align-items: center; gap: 8px;' +
                'padding: 8px 14px; flex-shrink: 0;' +
                'border-bottom: 1px solid rgba(255,255,255,0.06);' +
            '}' +
            '.pl-btn {' +
                'font-size: 0.6rem; font-weight: 600;' +
                'padding: 5px 12px; border: 1px solid rgba(255,255,255,0.08);' +
                'border-radius: 4px; background: rgba(255,255,255,0.04);' +
                'color: #e0dcd0; cursor: pointer;' +
                'transition: border-color 0.15s, background 0.15s;' +
                'white-space: nowrap;' +
            '}' +
            '.pl-btn:hover {' +
                'border-color: rgba(212,175,55,0.4);' +
                'background: rgba(212,175,55,0.08);' +
            '}' +
            '.pl-btn.primary {' +
                'border-color: rgba(212,175,55,0.3); color: #d4af37;' +
            '}' +
            '.pl-btn.summary-active {' +
                'border-color: rgba(212,175,55,0.4);' +
                'background: rgba(212,175,55,0.12);' +
                'color: #f0c850;' +
            '}' +
            '.pl-select {' +
                'font-size: 0.6rem; font-weight: 600;' +
                'padding: 5px 8px; border: 1px solid rgba(255,255,255,0.08);' +
                'border-radius: 4px; background: rgba(255,255,255,0.04);' +
                'color: #e0dcd0; cursor: pointer; outline: none;' +
                '-webkit-appearance: none; appearance: none;' +
            '}' +
            '.pl-select option { background: #0d1117; color: #e0dcd0; }' +
            '.pl-toolbar-spacer { flex: 1; }' +

            /* View toggle */
            '.pl-view-toggle {' +
                'display: flex; gap: 1px; border-radius: 5px; overflow: hidden;' +
                'border: 1px solid rgba(255,255,255,0.08);' +
            '}' +
            '.pl-view-btn {' +
                'font-size: 0.6rem; font-weight: 600; text-transform: uppercase;' +
                'letter-spacing: 0.04em; padding: 5px 12px;' +
                'background: rgba(255,255,255,0.03); color: #6a6450;' +
                'border: none; cursor: pointer; transition: all 0.15s;' +
                'font-family: inherit;' +
            '}' +
            '.pl-view-btn:hover { color: #b8b0a0; background: rgba(255,255,255,0.06); }' +
            '.pl-view-btn.active {' +
                'color: #f0c850; background: rgba(240,200,80,0.1);' +
            '}' +

            /* Art inbox container */
            '#pl-inbox-container {' +
                'flex: 1; min-height: 0; display: none; flex-direction: column;' +
            '}' +
            '#pl-inbox-container.visible { display: flex; }' +
            '.pl-inbox-count {' +
                'background: #d4af37; color: #0a0a12; border-radius: 8px; padding: 0 6px;' +
                'font-size: 9px; font-weight: 700; margin-left: 4px;' +
            '}' +

            /* Concept reviewer container */
            '#pl-concept-container {' +
                'flex: 1; min-height: 0; display: none; flex-direction: column;' +
            '}' +
            '#pl-concept-container.visible { display: flex; }' +

            '#pl-hunyuan-container {' +
                'flex: 1; min-height: 0; display: none; flex-direction: column;' +
            '}' +
            '#pl-hunyuan-container.visible { display: flex; }' +

            /* Kanban board */
            '.pl-board {' +
                'flex: 1; display: flex; gap: 0; overflow-x: auto;' +
                'min-height: 0; padding: 0 0 0 0;' +
            '}' +
            '.pl-board::-webkit-scrollbar { height: 6px; }' +
            '.pl-board::-webkit-scrollbar-track { background: transparent; }' +
            '.pl-board::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.15); border-radius: 3px; }' +

            /* Kanban column */
            '.pl-col {' +
                'flex: 0 0 170px; display: flex; flex-direction: column;' +
                'border-right: 1px solid rgba(255,255,255,0.04);' +
                'min-height: 0;' +
            '}' +
            '.pl-col.drag-over { background: rgba(212,175,55,0.04); }' +
            '.pl-col-header {' +
                'display: flex; align-items: center; justify-content: space-between;' +
                'padding: 8px 10px; flex-shrink: 0;' +
                'border-bottom: 1px solid rgba(255,255,255,0.04);' +
            '}' +
            '.pl-col-title {' +
                'font-size: 0.6rem; font-weight: 700;' +
                'text-transform: uppercase; letter-spacing: 0.06em;' +
            '}' +
            '.pl-col-count {' +
                'font-size: 0.55rem; font-weight: 700;' +
                'padding: 1px 6px; border-radius: 8px;' +
                'background: rgba(255,255,255,0.06);' +
            '}' +
            '.pl-col-body {' +
                'flex: 1; overflow-y: auto; padding: 6px 6px;' +
                'display: flex; flex-direction: column; gap: 4px;' +
                'min-height: 60px;' +
            '}' +
            '.pl-col-body::-webkit-scrollbar { width: 3px; }' +
            '.pl-col-body::-webkit-scrollbar-track { background: transparent; }' +
            '.pl-col-body::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.15); border-radius: 2px; }' +

            /* Asset card */
            '.pl-card {' +
                'background: rgba(255,255,255,0.025);' +
                'border: 1px solid rgba(255,255,255,0.06);' +
                'border-radius: 5px; padding: 7px 8px;' +
                'cursor: pointer;' +
                'transition: border-color 0.15s, background 0.15s, opacity 0.15s, transform 0.15s;' +
            '}' +
            '.pl-card:hover {' +
                'border-color: rgba(212,175,55,0.3);' +
                'background: rgba(255,255,255,0.04);' +
            '}' +
            '.pl-card.dragging { opacity: 0.4; transform: scale(0.96); }' +
            '.pl-card-name {' +
                'font-size: 0.65rem; font-weight: 600; color: #e0dcd0;' +
                'white-space: nowrap; overflow: hidden; text-overflow: ellipsis;' +
                'margin-bottom: 3px;' +
            '}' +
            '.pl-card-meta {' +
                'display: flex; align-items: center; gap: 4px; flex-wrap: wrap;' +
            '}' +
            '.pl-badge {' +
                'font-size: 0.5rem; font-weight: 700;' +
                'text-transform: uppercase; letter-spacing: 0.04em;' +
                'padding: 1px 5px; border-radius: 3px;' +
                'white-space: nowrap;' +
            '}' +
            '.pl-card-time {' +
                'font-size: 0.48rem; color: #6a6450;' +
                'margin-top: 3px;' +
            '}' +
            '.pl-card-game {' +
                'font-size: 0.5rem; color: #6a6450;' +
                'white-space: nowrap; overflow: hidden; text-overflow: ellipsis;' +
                'margin-top: 2px;' +
            '}' +
            '.pl-priority-dot {' +
                'width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;' +
            '}' +

            /* Drop placeholder */
            '.pl-drop-placeholder {' +
                'border: 1px dashed rgba(212,175,55,0.3);' +
                'border-radius: 5px; min-height: 30px;' +
                'background: rgba(212,175,55,0.04);' +
                'margin: 2px 0;' +
            '}' +

            /* Modal overlay */
            '.pl-overlay {' +
                'position: fixed; top: 0; left: 0; right: 0; bottom: 0;' +
                'background: rgba(0,0,0,0.65); z-index: 5000;' +
                'display: flex; align-items: center; justify-content: center;' +
            '}' +
            '.pl-modal {' +
                'background: #12101f; border: 1px solid rgba(255,255,255,0.08);' +
                'border-radius: 8px; padding: 20px 24px;' +
                'min-width: 380px; max-width: 520px; width: 90%;' +
                'max-height: 85vh; overflow-y: auto;' +
                'box-shadow: 0 12px 40px rgba(0,0,0,0.6);' +
            '}' +
            '.pl-modal::-webkit-scrollbar { width: 4px; }' +
            '.pl-modal::-webkit-scrollbar-track { background: transparent; }' +
            '.pl-modal::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.2); border-radius: 2px; }' +
            '.pl-modal-title {' +
                'font-size: 0.85rem; font-weight: 700; color: #e0dcd0;' +
                'margin-bottom: 14px;' +
            '}' +
            '.pl-form-group {' +
                'margin-bottom: 10px;' +
            '}' +
            '.pl-form-label {' +
                'display: block; font-size: 0.55rem; font-weight: 600;' +
                'text-transform: uppercase; letter-spacing: 0.06em;' +
                'color: #6a6450; margin-bottom: 4px;' +
            '}' +
            '.pl-form-input {' +
                'width: 100%; font-size: 0.7rem; font-family: inherit;' +
                'padding: 6px 10px; border: 1px solid rgba(255,255,255,0.08);' +
                'border-radius: 4px; background: rgba(255,255,255,0.04);' +
                'color: #e0dcd0; outline: none;' +
                'transition: border-color 0.15s;' +
            '}' +
            '.pl-form-input:focus { border-color: rgba(212,175,55,0.4); }' +
            '.pl-form-textarea {' +
                'width: 100%; font-size: 0.7rem; font-family: inherit;' +
                'padding: 6px 10px; border: 1px solid rgba(255,255,255,0.08);' +
                'border-radius: 4px; background: rgba(255,255,255,0.04);' +
                'color: #e0dcd0; outline: none; resize: vertical;' +
                'min-height: 50px;' +
                'transition: border-color 0.15s;' +
            '}' +
            '.pl-form-textarea:focus { border-color: rgba(212,175,55,0.4); }' +
            '.pl-form-select {' +
                'width: 100%; font-size: 0.7rem; font-family: inherit;' +
                'padding: 6px 10px; border: 1px solid rgba(255,255,255,0.08);' +
                'border-radius: 4px; background: rgba(255,255,255,0.04);' +
                'color: #e0dcd0; outline: none;' +
                '-webkit-appearance: none; appearance: none;' +
            '}' +
            '.pl-form-select option { background: #12101f; color: #e0dcd0; }' +
            '.pl-modal-actions {' +
                'display: flex; gap: 8px; justify-content: flex-end;' +
                'margin-top: 16px;' +
            '}' +

            /* Detail modal sections */
            '.pl-detail-section {' +
                'margin-bottom: 14px;' +
            '}' +
            '.pl-detail-section-title {' +
                'font-size: 0.55rem; font-weight: 600;' +
                'text-transform: uppercase; letter-spacing: 0.08em;' +
                'color: #6a6450; margin-bottom: 6px;' +
            '}' +
            '.pl-detail-row {' +
                'display: flex; justify-content: space-between; align-items: center;' +
                'font-size: 0.65rem; padding: 3px 0;' +
            '}' +
            '.pl-detail-row-label { color: #6a6450; }' +
            '.pl-detail-row-value { color: #e0dcd0; font-weight: 500; }' +

            /* History timeline */
            '.pl-history {' +
                'display: flex; flex-direction: column; gap: 0;' +
            '}' +
            '.pl-history-item {' +
                'display: flex; gap: 8px; font-size: 0.6rem;' +
                'padding: 5px 0;' +
                'border-left: 2px solid rgba(255,255,255,0.06);' +
                'padding-left: 10px; margin-left: 4px;' +
            '}' +
            '.pl-history-item:last-child { border-left-color: #d4af37; }' +
            '.pl-history-time { color: #6a6450; white-space: nowrap; min-width: 70px; }' +
            '.pl-history-change { color: #e0dcd0; }' +
            '.pl-history-note { color: #6a6450; font-style: italic; margin-left: 4px; }' +

            /* Delete confirm */
            '.pl-delete-zone {' +
                'margin-top: 12px; padding-top: 12px;' +
                'border-top: 1px solid rgba(255,255,255,0.06);' +
            '}' +
            '.pl-btn-danger {' +
                'font-size: 0.6rem; font-weight: 600;' +
                'padding: 5px 12px; border: 1px solid rgba(239,68,68,0.3);' +
                'border-radius: 4px; background: rgba(239,68,68,0.08);' +
                'color: #ef4444; cursor: pointer;' +
                'transition: background 0.15s;' +
            '}' +
            '.pl-btn-danger:hover { background: rgba(239,68,68,0.15); }' +

            /* Empty column hint */
            '.pl-col-empty {' +
                'font-size: 0.55rem; color: #3a3530;' +
                'text-align: center; padding: 14px 6px;' +
            '}' +

            /* Toast */
            '.pl-toast {' +
                'position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%) translateY(20px);' +
                'background: #1a1830; border: 1px solid rgba(212,175,55,0.2);' +
                'color: #e0dcd0; font-size: 0.7rem; font-weight: 500;' +
                'padding: 8px 18px; border-radius: 6px;' +
                'z-index: 9999; opacity: 0;' +
                'transition: opacity 0.25s, transform 0.25s;' +
                'pointer-events: none;' +
            '}' +
            '.pl-toast-show { opacity: 1; transform: translateX(-50%) translateY(0); }' +
            '.pl-toast-error { border-color: rgba(239,68,68,0.3); color: #ef4444; }';

        document.head.appendChild(s);
    }

    /* ============================================================
       RENDER — Summary Bar
       ============================================================ */
    function renderSummary() {
        var html = '<div class="pl-summary">';

        for (var i = 0; i < STAGES.length; i++) {
            var st = STAGES[i];
            var count = stageCounts[st] || 0;
            if (i > 0) {
                html += '<span class="pl-summary-arrow">\u2192</span>';
            }
            html += '<div class="pl-summary-stage">' +
                '<span style="color:' + STAGE_COLORS[st] + '">' + STAGE_LABELS[st] + '</span>' +
                '<span class="pl-summary-count" style="color:' + STAGE_COLORS[st] + '">' + count + '</span>' +
                '</div>';
        }

        html += '<span class="pl-summary-total">' + totalCount + ' Total</span>';
        html += '</div>';
        return html;
    }

    function updateShellSummary() {
        // Summary is now shown inline via toggle button — shell bar no longer used
    }

    function clearShellSummary() {
        var shellSummary = document.getElementById('shell-pipeline-summary');
        if (shellSummary) shellSummary.innerHTML = '';
    }

    /* ============================================================
       RENDER — Toolbar (Pipeline tab — Concept Review + HunYuan)
       ============================================================ */
    function renderToolbar() {
        var html = '<div class="pl-toolbar">';

        // Sub-view toggle (concept review + generated/hunyuan)
        html += '<div class="pl-view-toggle">';
        html += '<button class="pl-view-btn' + (currentView === 'inbox' ? ' active' : '') + '" data-view="inbox">Inbox <span class="pl-inbox-count" id="pl-inbox-count" style="display:none"></span></button>';
        html += '<button class="pl-view-btn' + (currentView === 'concepts' ? ' active' : '') + '" data-view="concepts">Concept Review</button>';
        html += '<button class="pl-view-btn' + (currentView === 'hunyuan' ? ' active' : '') + '" data-view="hunyuan">Generated</button>';
        html += '</div>';

        html += '<button class="pl-btn" id="pl-refresh-btn">\u21BB Refresh</button>';
        html += '<button class="pl-btn' + (summaryVisible ? ' summary-active' : '') + '" id="pl-summary-btn">\u2261 Summary</button>';

        html += '</div>';

        // Inline summary (collapsible)
        if (summaryVisible) {
            html += renderSummary();
        }

        return html;
    }

    /* ============================================================
       RENDER — Toolbar (Kanban tab)
       ============================================================ */
    function renderKanbanToolbar() {
        var html = '<div class="pl-toolbar">';

        html += '<button class="pl-btn" id="pl-kb-refresh-btn">\u21BB Refresh</button>';
        html += '<button class="pl-btn' + (summaryVisible ? ' summary-active' : '') + '" id="pl-kb-summary-btn">\u2261 Summary</button>';
        html += '<button class="pl-btn primary" id="pl-kb-add-btn">+ Add Asset</button>';
        html += '<button class="pl-btn" id="pl-kb-open-concepts">Open Concepts</button>';

        // Category filter
        html += '<select class="pl-select" id="pl-kb-filter-cat">';
        html += '<option value=""' + (filterCategory === '' ? ' selected' : '') + '>All Categories</option>';
        for (var i = 0; i < CATEGORIES.length; i++) {
            var c = CATEGORIES[i];
            var sel = filterCategory === c ? ' selected' : '';
            html += '<option value="' + c + '"' + sel + '>' + c.charAt(0).toUpperCase() + c.slice(1) + '</option>';
        }
        html += '</select>';

        // Game filter
        html += '<select class="pl-select" id="pl-kb-filter-game">';
        html += '<option value=""' + (filterGame === '' ? ' selected' : '') + '>All Games</option>';
        for (var g = 0; g < knownGames.length; g++) {
            var gm = knownGames[g];
            var gsel = filterGame === gm ? ' selected' : '';
            html += '<option value="' + escapeHtml(gm) + '"' + gsel + '>' + escapeHtml(gm) + '</option>';
        }
        html += '</select>';

        html += '</div>';

        // Inline summary (collapsible)
        if (summaryVisible) {
            html += renderSummary();
        }

        return html;
    }

    /* ============================================================
       RENDER — Asset Card
       ============================================================ */
    function renderCard(asset) {
        var catColor = CATEGORY_COLORS[asset.category] || '#6a6450';
        var prioColor = PRIORITY_COLORS[asset.priority] || '#6a6450';

        var html = '<div class="pl-card" draggable="true" data-asset-id="' + escapeHtml(asset.id) + '">';
        html += '<div class="pl-card-name" title="' + escapeHtml(asset.name) + '">' + escapeHtml(asset.name) + '</div>';
        html += '<div class="pl-card-meta">';
        html += '<span class="pl-priority-dot" style="background:' + prioColor + '" title="' + PRIORITY_LABELS[asset.priority] + ' priority"></span>';
        html += '<span class="pl-badge" style="color:' + catColor + '; background:' + catColor + '18">' + escapeHtml(asset.category) + '</span>';
        html += '</div>';
        if (asset.targetGame) {
            html += '<div class="pl-card-game">' + escapeHtml(asset.targetGame) + '</div>';
        }
        html += '<div class="pl-card-time">' + timeInStage(asset) + '</div>';
        html += '</div>';

        return html;
    }

    /* ============================================================
       RENDER — Kanban Board
       ============================================================ */
    function renderBoard() {
        // Filter assets
        var filtered = assets;
        if (filterCategory) {
            filtered = filtered.filter(function (a) { return a.category === filterCategory; });
        }
        if (filterGame) {
            filtered = filtered.filter(function (a) { return a.targetGame === filterGame; });
        }

        // Group by stage
        var grouped = {};
        for (var i = 0; i < STAGES.length; i++) grouped[STAGES[i]] = [];
        for (var j = 0; j < filtered.length; j++) {
            var stage = filtered[j].stage;
            if (grouped[stage]) {
                grouped[stage].push(filtered[j]);
            }
        }

        // Sort within each group: highest priority first, then name
        for (var s = 0; s < STAGES.length; s++) {
            grouped[STAGES[s]].sort(function (a, b) {
                if (a.priority !== b.priority) return a.priority - b.priority;
                return (a.name || '').localeCompare(b.name || '');
            });
        }

        var html = '<div class="pl-board">';
        for (var k = 0; k < STAGES.length; k++) {
            var st = STAGES[k];
            var items = grouped[st];
            var colColor = STAGE_COLORS[st];

            html += '<div class="pl-col" data-stage="' + st + '">';
            html += '<div class="pl-col-header">';
            html += '<span class="pl-col-title" style="color:' + colColor + '">' + STAGE_LABELS[st] + '</span>';
            html += '<span class="pl-col-count" style="color:' + colColor + '">' + items.length + '</span>';
            html += '</div>';
            html += '<div class="pl-col-body" data-stage="' + st + '">';

            if (items.length === 0) {
                html += '<div class="pl-col-empty">No assets</div>';
            } else {
                for (var m = 0; m < items.length; m++) {
                    html += renderCard(items[m]);
                }
            }

            html += '</div></div>';
        }
        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Add Asset Modal
       ============================================================ */
    function renderAddModal() {
        if (!addModalOpen) return '';

        var html = '<div class="pl-overlay" id="pl-overlay-add">';
        html += '<div class="pl-modal">';
        html += '<div class="pl-modal-title">Add New Asset</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">ID (slug)</label>';
        html += '<input class="pl-form-input" id="pl-add-id" placeholder="e.g. dragon-sword-01" />';
        html += '</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">Name</label>';
        html += '<input class="pl-form-input" id="pl-add-name" placeholder="Dragon Sword" />';
        html += '</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">Category</label>';
        html += '<select class="pl-form-select" id="pl-add-category">';
        for (var i = 0; i < CATEGORIES.length; i++) {
            html += '<option value="' + CATEGORIES[i] + '">' + CATEGORIES[i].charAt(0).toUpperCase() + CATEGORIES[i].slice(1) + '</option>';
        }
        html += '</select>';
        html += '</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">Priority</label>';
        html += '<select class="pl-form-select" id="pl-add-priority">';
        html += '<option value="1">1 - High</option>';
        html += '<option value="2" selected>2 - Medium</option>';
        html += '<option value="3">3 - Low</option>';
        html += '</select>';
        html += '</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">Target Game</label>';
        html += '<input class="pl-form-input" id="pl-add-game" placeholder="e.g. projectRagnorak" />';
        html += '</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">Concept Prompt</label>';
        html += '<textarea class="pl-form-textarea" id="pl-add-prompt" placeholder="Describe the asset concept..." rows="3"></textarea>';
        html += '</div>';

        html += '<div class="pl-modal-actions">';
        html += '<button class="pl-btn" id="pl-add-cancel">Cancel</button>';
        html += '<button class="pl-btn primary" id="pl-add-save">Create</button>';
        html += '</div>';

        html += '</div></div>';
        return html;
    }

    /* ============================================================
       RENDER — Detail Modal
       ============================================================ */
    function renderDetailModal() {
        if (!detailModalOpen || !selectedAsset) return '';
        var a = selectedAsset;
        var catColor = CATEGORY_COLORS[a.category] || '#6a6450';
        var prioColor = PRIORITY_COLORS[a.priority] || '#6a6450';
        var stageColor = STAGE_COLORS[a.stage] || '#6a6450';

        var html = '<div class="pl-overlay" id="pl-overlay-detail">';
        html += '<div class="pl-modal">';

        // Header
        html += '<div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:14px;">';
        html += '<div>';
        html += '<div class="pl-modal-title" style="margin-bottom:2px">' + escapeHtml(a.name) + '</div>';
        html += '<span style="font-size:0.55rem; color:#6a6450">' + escapeHtml(a.id) + '</span>';
        html += '</div>';
        html += '<span class="pl-badge" style="color:' + stageColor + '; background:' + stageColor + '18; font-size:0.6rem; padding:3px 8px;">' + STAGE_LABELS[a.stage] + '</span>';
        html += '</div>';

        // Info
        html += '<div class="pl-detail-section">';
        html += '<div class="pl-detail-section-title">Details</div>';
        html += '<div class="pl-detail-row"><span class="pl-detail-row-label">Category</span>';
        html += '<span class="pl-detail-row-value" style="color:' + catColor + '">' + escapeHtml(a.category) + '</span></div>';
        html += '<div class="pl-detail-row"><span class="pl-detail-row-label">Priority</span>';
        html += '<span class="pl-detail-row-value" style="color:' + prioColor + '">' + PRIORITY_LABELS[a.priority] + '</span></div>';
        html += '<div class="pl-detail-row"><span class="pl-detail-row-label">Target Game</span>';
        html += '<span class="pl-detail-row-value">' + escapeHtml(a.targetGame || 'None') + '</span></div>';
        html += '<div class="pl-detail-row"><span class="pl-detail-row-label">Time in Stage</span>';
        html += '<span class="pl-detail-row-value">' + timeInStage(a) + '</span></div>';
        html += '</div>';

        // Concept
        if (a.conceptPrompt || a.conceptSource) {
            html += '<div class="pl-detail-section">';
            html += '<div class="pl-detail-section-title">Concept</div>';
            if (a.conceptPrompt) {
                html += '<div style="font-size:0.6rem; color:rgba(224,220,208,0.7); margin-bottom:4px;">' + escapeHtml(a.conceptPrompt) + '</div>';
            }
            if (a.conceptSource) {
                html += '<div style="font-size:0.55rem; color:#6a6450;">Source: ' + escapeHtml(a.conceptSource) + '</div>';
            }
            html += '</div>';
        }

        // Editable fields
        html += '<div class="pl-detail-section">';
        html += '<div class="pl-detail-section-title">Edit</div>';

        html += '<div class="pl-form-group">';
        html += '<label class="pl-form-label">Notes</label>';
        html += '<textarea class="pl-form-textarea" id="pl-detail-notes" rows="2">' + escapeHtml(a.notes || '') + '</textarea>';
        html += '</div>';

        html += '<div class="pl-form-group" style="display:flex; gap:8px;">';

        html += '<div style="flex:1;">';
        html += '<label class="pl-form-label">Priority</label>';
        html += '<select class="pl-form-select" id="pl-detail-priority">';
        html += '<option value="1"' + (a.priority === 1 ? ' selected' : '') + '>1 - High</option>';
        html += '<option value="2"' + (a.priority === 2 ? ' selected' : '') + '>2 - Medium</option>';
        html += '<option value="3"' + (a.priority === 3 ? ' selected' : '') + '>3 - Low</option>';
        html += '</select>';
        html += '</div>';

        html += '<div style="flex:1;">';
        html += '<label class="pl-form-label">Target Game</label>';
        html += '<input class="pl-form-input" id="pl-detail-game" value="' + escapeHtml(a.targetGame || '') + '" />';
        html += '</div>';

        html += '</div>';

        html += '<div class="pl-modal-actions" style="justify-content:flex-start; margin-top:8px;">';
        html += '<button class="pl-btn primary" id="pl-detail-save">Save Changes</button>';
        html += '</div>';
        html += '</div>';

        // History timeline
        if (a.history && a.history.length > 0) {
            html += '<div class="pl-detail-section">';
            html += '<div class="pl-detail-section-title">Stage History</div>';
            html += '<div class="pl-history">';
            for (var i = 0; i < a.history.length; i++) {
                var h = a.history[i];
                var fromLabel = h.from ? STAGE_LABELS[h.from] || h.from : 'Created';
                var toLabel = STAGE_LABELS[h.to] || h.to;
                html += '<div class="pl-history-item">';
                html += '<span class="pl-history-time">' + timeAgo(h.at) + '</span>';
                html += '<span class="pl-history-change">' + fromLabel + ' \u2192 ' + toLabel + '</span>';
                if (h.note) {
                    html += '<span class="pl-history-note">' + escapeHtml(h.note) + '</span>';
                }
                html += '</div>';
            }
            html += '</div></div>';
        }

        // Delete zone
        html += '<div class="pl-delete-zone">';
        html += '<button class="pl-btn-danger" id="pl-detail-delete">Delete Asset</button>';
        html += '</div>';

        // Close button
        html += '<div class="pl-modal-actions">';
        html += '<button class="pl-btn" id="pl-detail-close">Close</button>';
        html += '</div>';

        html += '</div></div>';
        return html;
    }

    /* ============================================================
       RENDER — Pipeline tab layout (Concept Review + HunYuan)
       ============================================================ */
    function render() {
        if (!rootEl) return;
        currentActiveRoot = rootEl;
        currentRenderFn = render;

        // Pipeline tab only has inbox, concepts and hunyuan views
        if (currentView !== 'inbox' && currentView !== 'concepts' && currentView !== 'hunyuan') {
            currentView = 'concepts';
        }

        var html = '<div id="pipeline-tab-root">';
        html += renderToolbar();

        // Art inbox container
        html += '<div id="pl-inbox-container"' + (currentView === 'inbox' ? ' class="visible"' : '') + '></div>';

        // Concept reviewer container
        html += '<div id="pl-concept-container"' + (currentView === 'concepts' ? ' class="visible"' : '') + '></div>';

        // HunYuan 3D browser container (content reparented from #mode-hunyuan)
        html += '<div id="pl-hunyuan-container"' + (currentView === 'hunyuan' ? ' class="visible"' : '') + '></div>';

        html += '</div>';

        rootEl.innerHTML = html;
        wireEvents();
        initSubViews();
    }

    function initSubViews() {
        // Art Inbox
        if (typeof window.ArtInbox !== 'undefined') {
            if (currentView === 'inbox') {
                window.ArtInbox.init('pl-inbox-container');
                window.ArtInbox.show();
            } else {
                window.ArtInbox.hide();
                window.ArtInbox.refreshCount();
            }
        }

        // Concept Reviewer
        if (typeof window.ConceptReviewer !== 'undefined') {
            var conceptContainer = document.getElementById('pl-concept-container');
            if (conceptContainer) {
                if (currentView === 'concepts') {
                    conceptContainer.classList.add('visible');
                    window.ConceptReviewer.init('pl-concept-container');
                    window.ConceptReviewer.show();
                } else {
                    conceptContainer.classList.remove('visible');
                    window.ConceptReviewer.hide();
                }
            }
        }

        // HunYuan 3D Browser — reparent from standalone tab
        initHunyuanView();
    }

    /**
     * Reparent the HunYuan browser content into the Pipeline tab's container.
     * When the HunYuan view is active, we move the children of #mode-hunyuan
     * into #pl-hunyuan-container. When switching away, we move them back.
     * This avoids duplicating 11K lines of code and Three.js state.
     */
    function initHunyuanView() {
        var plContainer = document.getElementById('pl-hunyuan-container');
        var standaloneContainer = document.getElementById('mode-hunyuan');
        if (!plContainer || !standaloneContainer) return;

        if (currentView === 'hunyuan') {
            plContainer.classList.add('visible');
            // Move HunYuan content into Pipeline tab
            moveChildren(standaloneContainer, plContainer);
            // Trigger resize so Three.js canvas adapts to new container size
            triggerHunyuanResize();
        } else {
            plContainer.classList.remove('visible');
            // Move content back to standalone tab
            if (plContainer.children.length > 0) {
                moveChildren(plContainer, standaloneContainer);
            }
        }
    }

    function moveChildren(from, to) {
        while (from.firstChild) {
            to.appendChild(from.firstChild);
        }
    }

    function triggerHunyuanResize() {
        // Three.js renderers listen for window resize to update canvas dimensions
        // Dispatch a resize event after a brief delay to let the DOM settle
        setTimeout(function () {
            window.dispatchEvent(new Event('resize'));
        }, 100);
    }

    function switchView(view) {
        if (view === currentView) return;
        // Before switching away from hunyuan, move content back
        if (currentView === 'hunyuan') {
            var plContainer = document.getElementById('pl-hunyuan-container');
            var standaloneContainer = document.getElementById('mode-hunyuan');
            if (plContainer && standaloneContainer && plContainer.children.length > 0) {
                moveChildren(plContainer, standaloneContainer);
            }
        }
        currentView = view;
        render();
    }

    /* ============================================================
       RENDER — Kanban Tab (standalone top-level tab)
       ============================================================ */
    function renderKanbanView() {
        if (!kanbanRootEl) return;
        currentActiveRoot = kanbanRootEl;
        currentRenderFn = renderKanbanView;

        var html = '<div id="pipeline-tab-root">';
        html += renderKanbanToolbar();
        html += renderBoard();
        html += '</div>';

        html += renderAddModal();
        html += renderDetailModal();

        kanbanRootEl.innerHTML = html;
        wireKanbanEvents();
    }

    /* ============================================================
       EVENT WIRING — Pipeline Toolbar
       ============================================================ */
    function wireToolbarEvents() {
        // View toggle buttons (concepts + hunyuan)
        var viewBtns = document.querySelectorAll('.pl-view-btn');
        viewBtns.forEach(function (btn) {
            btn.addEventListener('click', function () {
                var view = btn.getAttribute('data-view');
                if (view) switchView(view);
            });
        });

        // Summary toggle
        var summaryBtn = document.getElementById('pl-summary-btn');
        if (summaryBtn) {
            summaryBtn.addEventListener('click', function () {
                summaryVisible = !summaryVisible;
                render();
            });
        }

        var refreshBtn = document.getElementById('pl-refresh-btn');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', function () {
                loadData().then(function () { render(); });
            });
        }
    }

    /* ============================================================
       EVENT WIRING — Kanban Toolbar
       ============================================================ */
    function wireKanbanToolbarEvents() {
        var refreshBtn = document.getElementById('pl-kb-refresh-btn');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', function () {
                loadData().then(function () { renderKanbanView(); });
            });
        }

        var summaryBtn = document.getElementById('pl-kb-summary-btn');
        if (summaryBtn) {
            summaryBtn.addEventListener('click', function () {
                summaryVisible = !summaryVisible;
                renderKanbanView();
            });
        }

        var addBtn = document.getElementById('pl-kb-add-btn');
        if (addBtn) {
            addBtn.addEventListener('click', function () {
                addModalOpen = true;
                renderKanbanView();
            });
        }

        var openConcepts = document.getElementById('pl-kb-open-concepts');
        if (openConcepts) {
            openConcepts.addEventListener('click', function () {
                fetch('/api/open-path', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ filePath: 'Z:\\Development\\lumina\\pipeline\\concepts\\unapproved' })
                }).catch(function () {});
            });
        }

        var filterCat = document.getElementById('pl-kb-filter-cat');
        if (filterCat) {
            filterCat.addEventListener('change', function () {
                filterCategory = this.value;
                renderKanbanView();
            });
        }

        var filterGameEl = document.getElementById('pl-kb-filter-game');
        if (filterGameEl) {
            filterGameEl.addEventListener('change', function () {
                filterGame = this.value;
                renderKanbanView();
            });
        }
    }

    /* ============================================================
       EVENT WIRING — Drag and Drop
       ============================================================ */
    function wireDragEvents() {
        var cards = currentActiveRoot.querySelectorAll('.pl-card');
        for (var i = 0; i < cards.length; i++) {
            (function (card) {
                card.addEventListener('dragstart', function (e) {
                    dragAssetId = card.getAttribute('data-asset-id');
                    card.classList.add('dragging');
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', dragAssetId);
                });
                card.addEventListener('dragend', function () {
                    card.classList.remove('dragging');
                    dragAssetId = null;
                    // Remove all drag-over states
                    var cols = currentActiveRoot.querySelectorAll('.pl-col');
                    for (var c = 0; c < cols.length; c++) {
                        cols[c].classList.remove('drag-over');
                    }
                    // Remove placeholders
                    var phs = currentActiveRoot.querySelectorAll('.pl-drop-placeholder');
                    for (var p = 0; p < phs.length; p++) phs[p].remove();
                });
            })(cards[i]);
        }

        // Column drop zones
        var colBodies = currentActiveRoot.querySelectorAll('.pl-col-body');
        for (var j = 0; j < colBodies.length; j++) {
            (function (colBody) {
                colBody.addEventListener('dragover', function (e) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    var col = colBody.closest('.pl-col');
                    if (col) col.classList.add('drag-over');

                    // Show placeholder if not already present
                    if (!colBody.querySelector('.pl-drop-placeholder')) {
                        var ph = document.createElement('div');
                        ph.className = 'pl-drop-placeholder';
                        colBody.appendChild(ph);
                    }
                });

                colBody.addEventListener('dragleave', function (e) {
                    // Only remove if leaving the column entirely
                    if (!colBody.contains(e.relatedTarget)) {
                        var col = colBody.closest('.pl-col');
                        if (col) col.classList.remove('drag-over');
                        var ph = colBody.querySelector('.pl-drop-placeholder');
                        if (ph) ph.remove();
                    }
                });

                colBody.addEventListener('drop', function (e) {
                    e.preventDefault();
                    var assetId = e.dataTransfer.getData('text/plain');
                    var newStage = colBody.getAttribute('data-stage');

                    // Clean up visual state
                    var col = colBody.closest('.pl-col');
                    if (col) col.classList.remove('drag-over');
                    var ph = colBody.querySelector('.pl-drop-placeholder');
                    if (ph) ph.remove();

                    if (!assetId || !newStage) return;

                    // Find asset and check if stage actually changed
                    var asset = null;
                    for (var a = 0; a < assets.length; a++) {
                        if (assets[a].id === assetId) { asset = assets[a]; break; }
                    }
                    if (!asset || asset.stage === newStage) return;

                    // Optimistic update
                    var oldStage = asset.stage;
                    asset.stage = newStage;
                    if (!asset.history) asset.history = [];
                    asset.history.push({ from: oldStage, to: newStage, at: new Date().toISOString() });

                    // Update counts optimistically
                    if (stageCounts[oldStage] !== undefined) stageCounts[oldStage]--;
                    if (stageCounts[newStage] !== undefined) stageCounts[newStage]++;

                    currentRenderFn();

                    // Persist to server
                    apiFetch('/api/pipeline/' + encodeURIComponent(assetId), {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ stage: newStage })
                    }).then(function () {
                        showToast(asset.name + ' moved to ' + STAGE_LABELS[newStage]);
                    }).catch(function (err) {
                        showToast('Failed to move: ' + err.message, 'error');
                        // Revert and reload
                        loadData().then(function () { currentRenderFn(); });
                    });
                });
            })(colBodies[j]);
        }
    }

    /* ============================================================
       EVENT WIRING — Card clicks (open detail)
       ============================================================ */
    function wireCardClickEvents() {
        var cards = currentActiveRoot.querySelectorAll('.pl-card');
        for (var i = 0; i < cards.length; i++) {
            (function (card) {
                card.addEventListener('click', function (e) {
                    // Ignore if this was a drag
                    if (dragAssetId) return;

                    var assetId = card.getAttribute('data-asset-id');
                    // Fetch full detail from server
                    apiFetch('/api/pipeline/' + encodeURIComponent(assetId)).then(function (asset) {
                        selectedAsset = asset;
                        detailModalOpen = true;
                        currentRenderFn();
                    }).catch(function (err) {
                        showToast('Failed to load asset: ' + err.message, 'error');
                    });
                });
            })(cards[i]);
        }
    }

    /* ============================================================
       EVENT WIRING — Add Modal
       ============================================================ */
    function wireAddModalEvents() {
        var overlay = document.getElementById('pl-overlay-add');
        if (!overlay) return;

        // Close on overlay click
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) {
                addModalOpen = false;
                currentRenderFn();
            }
        });

        var cancelBtn = document.getElementById('pl-add-cancel');
        if (cancelBtn) {
            cancelBtn.addEventListener('click', function () {
                addModalOpen = false;
                currentRenderFn();
            });
        }

        var saveBtn = document.getElementById('pl-add-save');
        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                var id = (document.getElementById('pl-add-id').value || '').trim();
                var name = (document.getElementById('pl-add-name').value || '').trim();
                var category = document.getElementById('pl-add-category').value;
                var priority = parseInt(document.getElementById('pl-add-priority').value, 10);
                var targetGame = (document.getElementById('pl-add-game').value || '').trim();
                var conceptPrompt = (document.getElementById('pl-add-prompt').value || '').trim();

                if (!id || !name) {
                    showToast('ID and Name are required', 'error');
                    return;
                }

                apiFetch('/api/pipeline', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        id: id,
                        name: name,
                        category: category,
                        priority: priority,
                        targetGame: targetGame || null,
                        conceptPrompt: conceptPrompt || null
                    })
                }).then(function () {
                    addModalOpen = false;
                    showToast('Asset "' + name + '" created');
                    return loadData();
                }).then(function () {
                    currentRenderFn();
                }).catch(function (err) {
                    showToast('Failed: ' + err.message, 'error');
                });
            });
        }
    }

    /* ============================================================
       EVENT WIRING — Detail Modal
       ============================================================ */
    function wireDetailModalEvents() {
        var overlay = document.getElementById('pl-overlay-detail');
        if (!overlay) return;

        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) {
                detailModalOpen = false;
                selectedAsset = null;
                currentRenderFn();
            }
        });

        var closeBtn = document.getElementById('pl-detail-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', function () {
                detailModalOpen = false;
                selectedAsset = null;
                currentRenderFn();
            });
        }

        var saveBtn = document.getElementById('pl-detail-save');
        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                if (!selectedAsset) return;
                var notes = (document.getElementById('pl-detail-notes').value || '').trim();
                var priority = parseInt(document.getElementById('pl-detail-priority').value, 10);
                var targetGame = (document.getElementById('pl-detail-game').value || '').trim();

                apiFetch('/api/pipeline/' + encodeURIComponent(selectedAsset.id), {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        notes: notes || null,
                        priority: priority,
                        targetGame: targetGame || null
                    })
                }).then(function (updated) {
                    selectedAsset = updated;
                    showToast('Asset updated');
                    return loadData();
                }).then(function () {
                    currentRenderFn();
                }).catch(function (err) {
                    showToast('Save failed: ' + err.message, 'error');
                });
            });
        }

        var deleteBtn = document.getElementById('pl-detail-delete');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', function () {
                if (!selectedAsset) return;
                var assetName = selectedAsset.name;
                var confirmed = confirm('Delete "' + assetName + '"? This cannot be undone.');
                if (!confirmed) return;

                apiFetch('/api/pipeline/' + encodeURIComponent(selectedAsset.id), {
                    method: 'DELETE'
                }).then(function () {
                    detailModalOpen = false;
                    selectedAsset = null;
                    showToast('Deleted "' + assetName + '"');
                    return loadData();
                }).then(function () {
                    currentRenderFn();
                }).catch(function (err) {
                    showToast('Delete failed: ' + err.message, 'error');
                });
            });
        }
    }

    /* ============================================================
       EVENT WIRING — Master (Pipeline tab)
       ============================================================ */
    function wireEvents() {
        wireToolbarEvents();
        // Pipeline tab has no kanban board — no drag/card events needed
    }

    /* ============================================================
       EVENT WIRING — Master (Kanban tab)
       ============================================================ */
    function wireKanbanEvents() {
        wireKanbanToolbarEvents();
        wireDragEvents();
        wireCardClickEvents();
        wireAddModalEvents();
        wireDetailModalEvents();
    }

    /* ============================================================
       INIT — Pipeline tab
       ============================================================ */
    function init() {
        rootEl = document.getElementById(ROOT_ID);
        if (!rootEl) return;

        injectStyles();

        // Show loading state
        rootEl.innerHTML = '<div id="pipeline-tab-root" style="display:flex;align-items:center;justify-content:center;height:100%;color:#6a6450;font-size:0.75rem;">Loading pipeline...</div>';

        loadData().then(function () {
            render();
        });
    }

    /* ============================================================
       INIT — Kanban tab (standalone top-level tab)
       ============================================================ */
    function initKanban() {
        kanbanRootEl = document.getElementById('mode-kanban');
        if (!kanbanRootEl) return;

        // Styles may already be injected by pipeline init
        if (!document.getElementById(STYLE_ID)) injectStyles();

        kanbanRootEl.innerHTML = '<div id="pipeline-tab-root" style="display:flex;align-items:center;justify-content:center;height:100%;color:#6a6450;font-size:0.75rem;">Loading kanban...</div>';

        // Data may already be loaded by pipeline tab
        if (assets.length > 0) {
            renderKanbanView();
        } else {
            loadData().then(function () {
                renderKanbanView();
            });
        }
    }

    /* ---- Public API ---- */
    return {
        init: init,
        initKanban: initKanban,
        renderKanbanView: renderKanbanView,
        updateShellSummary: updateShellSummary,
        clearShellSummary: clearShellSummary
    };

})();
