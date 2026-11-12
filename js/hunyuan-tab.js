/* ============================================================
   hunyuan-tab.js — Hunyuan 3D Asset Browser Tab for LUMINA
   Features:
     - Folder tree browser (lazy-loaded from /api/browse)
     - Persistent tree state (expand/collapse preserved across clicks)
     - Quick-access shortcuts (Dev, Prod, Game Shortcuts)
     - Navigation roots (Project, Development)
     - 3D model preview (Three.js GLTFLoader)
     - Asset approval workflow (staging → shared_assets)
     - Model generation controls
   ============================================================ */

var HunyuanTab = (function () {
    'use strict';

    /* ---- Constants ---- */
    var STYLE_ID = 'hunyuan-tab-styles';
    var ROOT_ID = 'mode-hunyuan';

    var DEV_PATH = 'assets/models/hunyuan/dev';
    var PROD_PATH = 'assets/models/hunyuan/prod';
    var COMFYUI_OUTPUT_PATH = 'output';
    var CHARACTER_SHEET_PATH = 'Character Sheet';
    var CONCEPTS_UNAPPROVED_PATH = 'pipeline/concepts/unapproved';
    var CONCEPTS_APPROVED_PATH = 'pipeline/concepts/approved';

    var NAV_ROOTS = {
        'project':     { label: 'Project Root',  serverRoot: 'project' },
        'development': { label: 'Development',   serverRoot: 'development' },
        'comfyui':     { label: 'ComfyUI',       serverRoot: 'comfyui' }
    };

    /* ---- State ---- */
    var rootEl = null;
    var selectedFilePath = null;
    var selectedEntry = null;
    var treeCache = {};
    var expandedDirs = {};
    var loadingDirs = {};
    var treeSearchQuery = '';
    var currentNavRoot = 'project';
    var gamesList = [];
    var recentPaths = [];          // future: pinnable favorites
    var selectedPaths = {};        // multi-select: { path: entry } map
    var lastClickedPath = null;    // for shift-click range select
    var skeletonBuilt = false;
    var treeSortMode = 'name';     // 'name' or 'date'
    var showFavoritesOnly = false;  // filter to starred models only
    var treeTypeFilter = 'all';    // 'all', '.glb', '.obj', '.fbx', '.jpg', '.png', etc.

    /* ---- Camera memory (saved views per model path) ---- */
    var cameraMemory = {};         // { modelUrl: { pos: {x,y,z}, target: {x,y,z} } }

    /* ---- Model flags (polish / starred / games) — stored on disk in pipeline/model-flags.json ---- */
    var modelFlags = {};           // { "root:path": { polish, starred, games: [gameId] } }
    var conceptTags = {};          // { lowercase concept name: { games, starred } } — models inherit these
    function flagKey(path) { return currentNavRoot + ':' + path; }
    function getFlags(path) { return modelFlags[flagKey(path)] || {}; }
    function getConceptTagsFor(fileName) {
        var base = String(fileName || '').replace(/\.[^.]+$/, '').toLowerCase();
        return conceptTags[base] || conceptTags[base.replace(/_\d+$/, '')] || null;
    }
    function fetchFlags() {
        return fetch('/api/models/flags').then(function(r) { return r.json(); }).then(function(data) {
            modelFlags = data.models || {};
            conceptTags = data.conceptTags || {};
            return data;
        });
    }
    function loadModelFlags() {
        return fetchFlags().then(function() {
            return migrateLegacyFlags();
        }).catch(function() {});
    }
    /* One-time import of flags that used to live in this window's localStorage (Electron and browser each have their own) */
    function migrateLegacyFlags() {
        var raw = null;
        try { raw = localStorage.getItem('hy-model-flags'); } catch(e) {}
        var legacy = {};
        try { legacy = JSON.parse(raw || '{}'); } catch(e) {}
        if (!Object.keys(legacy).length) return;
        return fetch('/api/models/flags/migrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ legacy: legacy })
        }).then(function(r) { return r.json(); }).then(function(res) {
            if (!res.ok) return;
            try {
                localStorage.setItem('hy-model-flags-migrated', raw);
                localStorage.removeItem('hy-model-flags');
            } catch(e) {}
            if (res.imported) showToast('Moved ' + res.imported + ' starred/flagged model(s) to disk', 'success');
            return fetchFlags();
        });
    }
    function applyFlagChanges(key, changes) {
        var entry = modelFlags[key] || {};
        if (typeof changes.starred === 'boolean') entry.starred = changes.starred;
        if (typeof changes.polish === 'boolean') entry.polish = changes.polish;
        var games = entry.games || [];
        (changes.addGames || []).forEach(function(g) { if (games.indexOf(g) === -1) games.push(g); });
        if (changes.removeGames) games = games.filter(function(g) { return changes.removeGames.indexOf(g) === -1; });
        entry.games = games;
        if (!entry.starred && !entry.polish && !entry.games.length) delete modelFlags[key];
        else modelFlags[key] = entry;
    }
    /* Optimistic local update, then persist; refreshes collection views/counts afterwards */
    function updateFlags(keys, changes) {
        keys.forEach(function(k) { applyFlagChanges(k, changes); });
        var body = { keys: keys };
        for (var c in changes) body[c] = changes[c];
        return fetch('/api/models/flags', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }).then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }).then(function(data) {
            for (var k in data.models) {
                if (Object.keys(data.models[k]).length) modelFlags[k] = data.models[k];
                else delete modelFlags[k];
            }
            loadCollectionCounts();
            if (collection) refreshCollection();
        }).catch(function(err) {
            showToast('Could not save flags: ' + err.message, 'error');
        });
    }
    function toggleFlag(path, flag) {
        return toggleFlagKey(flagKey(path), flag);
    }
    function toggleFlagKey(key, flag) {
        var changes = {};
        changes[flag] = !(modelFlags[key] && modelFlags[key][flag]);
        return updateFlags([key], changes);
    }
    function getFlagIndicator(key) {
        var f = modelFlags[key];
        if (!f) return '';
        var out = '';
        if (f.polish) out += '<span class="hy-flag-polish" title="Needs Polish">+</span>';
        if (f.starred) out += '<span class="hy-flag-starred" title="Starred">\u2605</span>';
        return out;
    }
    function gameLabel(id) {
        for (var i = 0; i < gamesList.length; i++) {
            if (gamesList[i].id === id) return (gamesList[i].icon || '\uD83C\uDFAE') + ' ' + gamesList[i].name;
        }
        return id;
    }
    function renderGameSelect(id, placeholder, exclude) {
        var html = '<select class="hy-game-select" id="' + id + '"><option value="">' + escapeHtml(placeholder) + '</option>';
        var sorted = gamesList.slice().sort(function(a, b) { return a.name.localeCompare(b.name); });
        for (var i = 0; i < sorted.length; i++) {
            if (exclude && exclude.indexOf(sorted[i].id) !== -1) continue;
            html += '<option value="' + escapeHtml(sorted[i].id) + '">' + escapeHtml(sorted[i].name) + '</option>';
        }
        return html + '</select>';
    }

    /* ---- Collections: one game's models (or highlights) across every model folder ---- */
    var collection = null;         // null | { type: 'game'|'highlights'|'untagged', id, label }
    var collectionItems = [];      // [{ key, root, path, name, ext, size, mtime, type, games, starred }]
    var collectionCounts = {};     // { gameId: n, __starred: n, __untagged: n }
    var collectionLoading = false;
    var savedNavRoot = null;       // folder-view root to restore when leaving a collection

    function loadCollectionCounts() {
        return fetch('/api/models/collection').then(function(r) { return r.json(); }).then(function(d) {
            collectionCounts = d.counts || {};
            updateToolbar();
        }).catch(function() {});
    }
    function openCollection(type, id, label) {
        if (!collection) savedNavRoot = currentNavRoot;
        selectedPaths = {};
        updateMultiBar();
        collection = { type: type, id: id, label: label };
        collectionItems = [];
        collectionLoading = true;
        selectedEntry = null;
        selectedFilePath = null;
        updateToolbar();
        updateTree();
        updateViewer();
        updateDetail();
        return refreshCollection();
    }
    function refreshCollection() {
        if (!collection) return Promise.resolve();
        var q = collection.type === 'highlights' ? 'starred=1'
            : 'game=' + encodeURIComponent(collection.type === 'untagged' ? '__untagged' : collection.id);
        var requested = collection;
        return fetch('/api/models/collection?' + q).then(function(r) { return r.json(); }).then(function(d) {
            if (collection !== requested) return;
            collectionItems = d.items || [];
            collectionCounts = d.counts || collectionCounts;
            collectionLoading = false;
            updateToolbar();
            updateTree();
        }).catch(function() {
            collectionLoading = false;
            updateTree();
        });
    }
    function exitCollection() {
        if (!collection) return;
        collection = null;
        collectionItems = [];
        if (savedNavRoot) currentNavRoot = savedNavRoot;
        savedNavRoot = null;
        selectedEntry = null;
        selectedFilePath = null;
        updateToolbar();
        updateTree();
        updateViewer();
        updateDetail();
    }
    function onCollectionItemClick(key) {
        var item = null;
        for (var i = 0; i < collectionItems.length; i++) {
            if (collectionItems[i].key === key) { item = collectionItems[i]; break; }
        }
        if (!item) return;
        // File URLs, reveal, approve etc. resolve against the item's own root
        currentNavRoot = item.root;
        selectedFilePath = item.path;
        selectedEntry = item;
        updateTree();
        updateViewer();
        updateDetail();
    }
    function renderCollectionNodes() {
        if (collectionLoading) return '<div class="hy-tree-loading" style="padding-left:16px">Gathering models\u2026</div>';
        var query = treeSearchQuery.toLowerCase();
        var items = collectionItems.filter(function(it) {
            if (query && it.name.toLowerCase().indexOf(query) === -1) return false;
            if (treeTypeFilter !== 'all' && it.ext !== treeTypeFilter) return false;
            return true;
        });
        items.sort(function(a, b) {
            if (treeSortMode === 'date' && (a.mtime || '') !== (b.mtime || '')) return (a.mtime || '') > (b.mtime || '') ? -1 : 1;
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        });
        if (!items.length) {
            var msg = collection.type === 'highlights'
                ? 'No starred models yet.<br>Star a model (\u2605) in any folder or game and it shows up here.'
                : collection.type === 'untagged'
                    ? 'Every model is tagged to a game.'
                    : 'No models tagged for ' + escapeHtml(collection.label) + ' yet.<br>Tag a model in the detail panel (Games),<br>or Ctrl-click several in a folder and tag them together.';
            return '<div class="hy-collection-empty">' + msg + '</div>';
        }
        var html = '';
        var rootLabels = { comfyui: 'ComfyUI', project: 'Lumina', development: 'Dev' };
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            var isSel = selectedEntry && selectedEntry.key === it.key;
            var own = modelFlags[it.key] || {};
            html += '<div class="hy-tree-node model-file' + (isSel ? ' selected' : '') + '" data-ckey="' + escapeHtml(it.key) + '" title="' + escapeHtml(it.key) + '" style="padding-left:16px">';
            html += '<span class="hy-tree-icon">' + getFileIcon(it) + '</span>';
            html += '<span class="hy-tree-name">' + escapeHtml(it.name) + '</span>';
            html += '<span class="hy-tree-src">' + escapeHtml(rootLabels[it.root] || it.root) + '</span>';
            html += '<span class="hy-tree-star' + (own.starred ? ' active' : '') + '" data-star-key="' + escapeHtml(it.key) + '" title="Toggle favorite">\u2605</span>';
            html += getFlagIndicator(it.key);
            html += '<span class="hy-tree-meta">';
            if (it.size != null) html += '<span class="hy-tree-size">' + formatSize(it.size) + '</span>';
            if (it.mtime) html += '<span class="hy-tree-date">' + formatDateShort(it.mtime) + '</span>';
            html += '</span></div>';
        }
        return html;
    }

    /* ---- Compare tray ---- */
    var compareTray = [];          // array of { path, name, entry } for shift+click compare

    /* ---- DOM element references (stable across updates) ---- */
    var toolbarEl = null;
    var treeHeaderEl = null;
    var treeScrollEl = null;
    var viewerEl = null;
    var detailEl = null;

    /* ---- File type sets ---- */
    var MODEL_EXTS = ['.glb', '.gltf', '.fbx', '.obj', '.blend'];
    var IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'];
    var PREVIEWABLE_EXTS = ['.glb', '.gltf'];

    function isModel(ext) { return MODEL_EXTS.indexOf(ext) !== -1; }
    function isImage(ext) { return IMAGE_EXTS.indexOf(ext) !== -1; }
    function isPreviewable(ext) { return PREVIEWABLE_EXTS.indexOf(ext) !== -1; }

    /* Detect untextured variant files (e.g. goblinMale1_00001.glb or amaro_00001_.glb) */
    var UNTEXTURED_VARIANT_RE = /_0000\d+_?$/;
    function isUntexturedVariant(fileName) {
        var base = fileName.replace(/\.[^.]+$/, '');
        return UNTEXTURED_VARIANT_RE.test(base);
    }

    /* Given a textured model entry, find its untextured variant path */
    function getUntexturedVariantPath(entry) {
        if (!entry || entry.type !== 'file' || !isModel(entry.ext)) return null;
        var parts = entry.path.split('/');
        var dirPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
        var siblings = treeCache[dirPath] || [];
        var baseName = entry.name.replace(/\.[^.]+$/, '');
        for (var i = 0; i < siblings.length; i++) {
            var s = siblings[i];
            if (s.type !== 'file' || !isModel(s.ext)) continue;
            var sibBase = s.name.replace(/\.[^.]+$/, '');
            if (UNTEXTURED_VARIANT_RE.test(sibBase) && sibBase.replace(/_0000\d+_?$/, '') === baseName) {
                return s.path;
            }
        }
        return null;
    }

    /* Build a URL to serve a file, accounting for non-project browse roots */
    function buildFileUrl(filePath) {
        if (currentNavRoot === 'project') {
            return '/' + filePath;
        }
        return '/api/browse-file?root=' + encodeURIComponent(currentNavRoot) + '&path=' + encodeURIComponent(filePath);
    }

    /* ---- Three.js viewer state ---- */
    var threeScene = null;
    var threeCamera = null;
    var threeRenderer = null;
    var threeControls = null;
    var threeAnimId = null;
    var currentModelUrl = null;
    var loadedModel = null;
    var modelStats = null;         // { triangles, vertices, meshes } computed after load

    /* ---- View options ---- */
    var viewOpts = {
        showTextures: true,
        wireframe: false,
        showGrid: true,
        autoRotate: false,
        matcap: false
    };
    var gridHelper = null;
    var texturedModelUrl = null;      // URL of the textured (primary) GLB
    var untexturedVariantUrl = null;   // URL of the untextured variant GLB (if exists)
    var activeModelUrl = null;         // which one is currently loaded

    /* ============================================================
       STYLES
       ============================================================ */
    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        var s = document.createElement('style');
        s.id = STYLE_ID;
        s.textContent = [
            /* Root */
            '#hunyuan-browser { display: flex; flex-direction: column; height: 100%; font-family: "Segoe UI", system-ui, sans-serif; color: #e0dcd0; background: #12101e; }',

            /* Toolbar */
            '.hy-toolbar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: rgba(255,255,255,0.02); border-bottom: 1px solid rgba(255,255,255,0.06); flex-shrink: 0; flex-wrap: wrap; }',
            '.hy-toolbar-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.8px; color: #d4af37; margin-right: 8px; }',
            '.hy-toolbar-btn { display: flex; align-items: center; gap: 5px; padding: 5px 10px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 4px; color: #e0dcd0; font-size: 11px; cursor: pointer; transition: all 0.15s; font-family: inherit; }',
            '.hy-toolbar-btn:hover { background: rgba(212,175,55,0.1); border-color: rgba(212,175,55,0.3); color: #f0c850; }',
            '.hy-toolbar-btn.primary { background: rgba(212,175,55,0.12); border-color: rgba(212,175,55,0.3); color: #f0c850; }',
            '.hy-toolbar-btn.primary:hover { background: rgba(212,175,55,0.2); border-color: #d4af37; }',
            '.hy-toolbar-sep { width: 1px; height: 20px; background: rgba(255,255,255,0.06); margin: 0 4px; }',
            '.hy-toolbar-spacer { flex: 1; }',
            '.hy-toolbar-search { padding: 5px 8px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); border-radius: 4px; color: #e0dcd0; font-size: 12px; width: 180px; outline: none; font-family: inherit; }',
            '.hy-toolbar-search:focus { border-color: #d4af37; }',
            '.hy-toolbar-search::placeholder { color: #4a4540; }',

            /* Shortcut buttons */
            '.hy-shortcut { display: flex; align-items: center; gap: 5px; padding: 5px 10px; background: rgba(0,212,255,0.06); border: 1px solid rgba(0,212,255,0.18); border-radius: 4px; color: #00d4ff; font-size: 11px; cursor: pointer; transition: all 0.15s; font-family: inherit; font-weight: 600; }',
            '.hy-shortcut:hover { background: rgba(0,212,255,0.14); border-color: rgba(0,212,255,0.4); }',
            '.hy-shortcut.active { background: rgba(0,212,255,0.18); border-color: #00d4ff; box-shadow: 0 0 8px rgba(0,212,255,0.15); }',

            /* Dropdown */
            '.hy-dropdown { position: relative; display: inline-block; }',
            '.hy-dropdown-btn { display: flex; align-items: center; gap: 5px; padding: 5px 10px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 4px; color: #e0dcd0; font-size: 11px; cursor: pointer; transition: all 0.15s; font-family: inherit; white-space: nowrap; }',
            '.hy-dropdown-btn:hover { background: rgba(212,175,55,0.1); border-color: rgba(212,175,55,0.3); color: #f0c850; }',
            '.hy-dropdown-menu { display: none; position: absolute; top: calc(100% + 4px); left: 0; min-width: 220px; max-height: 360px; overflow-y: auto; background: #1a1830; border: 1px solid rgba(212,175,55,0.2); border-radius: 6px; box-shadow: 0 8px 32px rgba(0,0,0,0.6); z-index: 200; }',
            '.hy-dropdown-menu.open { display: block; }',
            '.hy-dropdown-menu::-webkit-scrollbar { width: 6px; }',
            '.hy-dropdown-menu::-webkit-scrollbar-track { background: transparent; }',
            '.hy-dropdown-menu::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.2); border-radius: 3px; }',
            '.hy-dropdown-item { display: flex; align-items: center; gap: 8px; padding: 8px 12px; cursor: pointer; transition: background 0.12s; font-size: 12px; color: #e0dcd0; }',
            '.hy-dropdown-item:hover { background: rgba(212,175,55,0.1); }',
            '.hy-dropdown-item.active { color: #f0c850; }',
            '.hy-dropdown-item-icon { width: 20px; text-align: center; font-size: 14px; flex-shrink: 0; }',
            '.hy-dropdown-item-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
            '.hy-dropdown-item-hint { font-size: 10px; color: #4a4540; margin-left: auto; padding-left: 8px; }',
            '.hy-dropdown-divider { border-top: 1px solid rgba(255,255,255,0.06); margin: 4px 0; }',

            /* 3-pane body */
            '.hy-panes { display: flex; flex: 1; min-height: 0; overflow: hidden; }',

            /* Left pane — folder tree */
            '.hy-tree-pane { width: 280px; min-width: 200px; border-right: 1px solid rgba(255,255,255,0.06); display: flex; flex-direction: column; flex-shrink: 0; transition: width 0.15s, min-width 0.15s, padding 0.15s, border 0.15s; }',
            '.hy-tree-pane.collapsed { width: 0px !important; min-width: 0px !important; overflow: hidden; border-right: none; }',
            /* Resizer handle between tree pane and viewer */
            '.hy-resizer { width: 5px; cursor: col-resize; background: transparent; flex-shrink: 0; position: relative; z-index: 10; }',
            '.hy-resizer:hover, .hy-resizer.dragging { background: rgba(212,175,55,0.3); }',
            '.hy-resizer::after { content: ""; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 1px; height: 40px; background: rgba(255,255,255,0.1); border-radius: 1px; }',
            '.hy-resizer:hover::after, .hy-resizer.dragging::after { background: rgba(212,175,55,0.5); }',
            '.hy-tree-header { display: flex; align-items: center; gap: 6px; padding: 8px 10px; background: rgba(255,255,255,0.015); border-bottom: 1px solid rgba(255,255,255,0.04); font-size: 10px; text-transform: uppercase; letter-spacing: 0.6px; color: #6a6450; font-weight: 600; flex-shrink: 0; position: relative; cursor: pointer; transition: color 0.15s; }',
            '.hy-tree-header:hover { color: #d4af37; }',
            '.hy-tree-header-arrow { font-size: 8px; margin-left: 4px; }',
            '.hy-tree-sort { display: flex; gap: 2px; margin-left: auto; }',
            '.hy-tree-sort-btn { padding: 2px 6px; font-size: 9px; font-weight: 600; letter-spacing: 0.5px; text-transform: uppercase; border: 1px solid rgba(255,255,255,0.08); border-radius: 3px; background: transparent; color: #6a6450; cursor: pointer; transition: all 0.15s; font-family: inherit; }',
            '.hy-tree-sort-btn:hover { color: #d4af37; border-color: rgba(212,175,55,0.3); }',
            '.hy-tree-sort-btn.active { color: #f0c850; background: rgba(212,175,55,0.12); border-color: rgba(212,175,55,0.3); }',
            /* Type filter bar */
            '.hy-filter-bar { display: flex; flex-wrap: wrap; gap: 3px; padding: 5px 8px; background: rgba(255,255,255,0.01); border-bottom: 1px solid rgba(255,255,255,0.04); flex-shrink: 0; }',
            '.hy-filter-pill { padding: 2px 7px; font-size: 9px; font-weight: 600; letter-spacing: 0.3px; text-transform: uppercase; border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; background: transparent; color: #6a6450; cursor: pointer; transition: all 0.15s; font-family: inherit; white-space: nowrap; }',
            '.hy-filter-pill:hover { color: #d4af37; border-color: rgba(212,175,55,0.3); }',
            '.hy-filter-pill.active { color: #f0c850; background: rgba(212,175,55,0.12); border-color: rgba(212,175,55,0.3); }',

            /* Related files in detail panel */
            '.hy-related-item { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 4px; cursor: pointer; transition: background 0.12s; font-size: 11px; }',
            '.hy-related-item:hover { background: rgba(255,255,255,0.04); }',
            '.hy-related-item-icon { font-size: 13px; flex-shrink: 0; width: 16px; text-align: center; }',
            '.hy-related-item-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e0dcd0; }',
            '.hy-related-item-size { font-size: 10px; color: #4a4540; flex-shrink: 0; }',
            '.hy-related-item-img { width: 100%; border-radius: 4px; margin-top: 4px; border: 1px solid rgba(255,255,255,0.06); cursor: pointer; }',

            '.hy-tree-scroll { flex: 1; overflow-y: auto; overflow-x: hidden; }',
            '.hy-tree-scroll::-webkit-scrollbar { width: 6px; }',
            '.hy-tree-scroll::-webkit-scrollbar-track { background: transparent; }',
            '.hy-tree-scroll::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.2); border-radius: 3px; }',

            /* Tree nodes */
            '.hy-tree-node { display: flex; align-items: center; gap: 4px; padding: 3px 8px; cursor: pointer; transition: background 0.12s; white-space: nowrap; font-size: 12px; user-select: none; min-height: 26px; }',
            '.hy-tree-node:hover { background: rgba(255,255,255,0.04); }',
            '.hy-tree-node.selected { background: rgba(212,175,55,0.14); }',
            '.hy-tree-node.multi-selected { background: rgba(0,212,255,0.12); outline: 1px solid rgba(0,212,255,0.25); outline-offset: -1px; }',
            '.hy-tree-node.multi-selected.selected { background: rgba(212,175,55,0.18); outline-color: rgba(212,175,55,0.4); }',

            /* Multi-select action bar */
            '.hy-multibar { display: flex; align-items: center; gap: 8px; padding: 6px 12px; background: rgba(0,212,255,0.06); border-top: 1px solid rgba(0,212,255,0.15); flex-shrink: 0; }',
            '.hy-multibar-count { font-size: 11px; color: #00d4ff; font-weight: 600; }',
            '.hy-multibar-btn { display: flex; align-items: center; gap: 4px; padding: 4px 10px; font-size: 11px; border-radius: 4px; cursor: pointer; border: 1px solid; transition: all 0.15s; font-family: inherit; }',
            '.hy-multibar-btn.delete { background: rgba(239,68,68,0.08); border-color: rgba(239,68,68,0.3); color: #ef4444; }',
            '.hy-multibar-btn.delete:hover { background: rgba(239,68,68,0.18); border-color: #ef4444; }',
            '.hy-multibar-btn.clear { background: rgba(255,255,255,0.03); border-color: rgba(255,255,255,0.08); color: #6a6450; }',
            '.hy-multibar-btn.clear:hover { background: rgba(255,255,255,0.06); color: #e0dcd0; }',

            /* Delete confirmation overlay */
            '.hy-confirm-overlay { position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.6); display: flex; align-items: center; justify-content: center; z-index: 9999; }',
            '.hy-confirm-box { background: #1e1c32; border: 1px solid rgba(239,68,68,0.3); border-radius: 8px; padding: 20px 24px; max-width: 420px; width: 90%; box-shadow: 0 12px 48px rgba(0,0,0,0.8); }',
            '.hy-confirm-title { font-size: 15px; font-weight: 700; color: #ef4444; margin-bottom: 8px; }',
            '.hy-confirm-msg { font-size: 12px; color: #e0dcd0; margin-bottom: 6px; line-height: 1.5; }',
            '.hy-confirm-list { max-height: 150px; overflow-y: auto; background: rgba(0,0,0,0.3); border-radius: 4px; padding: 6px 8px; margin-bottom: 12px; font-size: 11px; font-family: "Cascadia Code", "Consolas", monospace; color: #6a6450; }',
            '.hy-confirm-list div { padding: 2px 0; }',
            '.hy-confirm-actions { display: flex; gap: 8px; justify-content: flex-end; }',
            '.hy-confirm-btn { padding: 6px 16px; border-radius: 4px; font-size: 12px; cursor: pointer; border: 1px solid; font-family: inherit; transition: all 0.15s; }',
            '.hy-confirm-btn.cancel { background: rgba(255,255,255,0.03); border-color: rgba(255,255,255,0.1); color: #e0dcd0; }',
            '.hy-confirm-btn.cancel:hover { background: rgba(255,255,255,0.08); }',
            '.hy-confirm-btn.danger { background: rgba(239,68,68,0.15); border-color: rgba(239,68,68,0.5); color: #ef4444; font-weight: 600; }',
            '.hy-confirm-btn.danger:hover { background: rgba(239,68,68,0.3); border-color: #ef4444; }',
            '.hy-tree-node.model-file { color: #00d4ff; }',
            '.hy-tree-node.image-file { color: #a78bfa; }',
            '.hy-tree-arrow { width: 16px; font-size: 10px; color: #6a6450; text-align: center; flex-shrink: 0; transition: color 0.12s; }',
            '.hy-tree-node:hover .hy-tree-arrow { color: #d4af37; }',
            '.hy-tree-icon { font-size: 14px; flex-shrink: 0; width: 18px; text-align: center; }',
            '.hy-tree-name { flex: 1; overflow: hidden; text-overflow: ellipsis; }',
            '.hy-tree-meta { display: flex; gap: 6px; margin-left: auto; padding-left: 8px; flex-shrink: 0; align-items: center; }',
            '.hy-tree-size { font-size: 10px; color: #e0dcd0; flex-shrink: 0; font-family: "Comic Sans MS", "Comic Sans", cursive; }',
            '.hy-tree-date { font-size: 9px; color: #e0dcd0; flex-shrink: 0; min-width: 38px; text-align: right; font-family: "Comic Sans MS", "Comic Sans", cursive; }',
            '.hy-tree-badge { font-size: 9px; padding: 1px 5px; border-radius: 3px; background: rgba(0,212,255,0.12); color: #00d4ff; margin-left: 4px; flex-shrink: 0; font-weight: 600; }',
            '.hy-tree-loading { padding: 6px 8px; font-size: 11px; color: #4a4540; font-style: italic; }',

            /* Nav flash animation */
            '@keyframes hyNavFlash { 0%, 30% { background: rgba(0,212,255,0.2); } 100% { background: transparent; } }',
            '.hy-nav-flash { animation: hyNavFlash 1.5s ease-out; }',

            /* Center pane — viewer */
            '.hy-viewer { flex: 1; display: flex; flex-direction: column; background: #2a2a3a; position: relative; min-width: 0; }',
            '.hy-viewer-surface { flex: 1; display: flex; align-items: center; justify-content: center; position: relative; }',
            '.hy-viewer-empty { text-align: center; color: #a0a0a0; user-select: none; }',
            '.hy-viewer-empty-icon { font-size: 64px; margin-bottom: 12px; opacity: 0.4; }',
            '.hy-viewer-empty-text { font-size: 14px; }',
            '.hy-viewer-empty-sub { font-size: 12px; color: #808080; margin-top: 6px; }',
            '.hy-viewer-loading { position: absolute; top: 0; left: 0; right: 0; bottom: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; color: #d4af37; user-select: none; z-index: 5; background: #2a2a3a; }',
            '.hy-viewer-loading-text { font-size: 14px; color: #e0dcd0; }',
            '.hy-viewer-loading-sub { font-size: 12px; color: #6a6450; margin-top: 4px; }',
            '.hy-viewer-controls { padding: 6px 14px; text-align: center; font-size: 11px; color: #909090; border-top: 1px solid rgba(255,255,255,0.06); flex-shrink: 0; }',
            /* Image preview */
            '.hy-viewer-image { max-width: 90%; max-height: 90%; object-fit: contain; border-radius: 4px; box-shadow: 0 4px 24px rgba(0,0,0,0.5); }',

            /* Right pane — detail */
            '.hy-detail { width: 280px; min-width: 220px; border-left: 1px solid rgba(255,255,255,0.06); overflow-y: auto; flex-shrink: 0; }',
            '.hy-detail::-webkit-scrollbar { width: 6px; }',
            '.hy-detail::-webkit-scrollbar-track { background: transparent; }',
            '.hy-detail::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.2); border-radius: 3px; }',
            '.hy-detail-empty { display: flex; align-items: center; justify-content: center; height: 100%; color: #4a4540; font-size: 13px; text-align: center; padding: 20px; }',
            '.hy-detail-content { padding: 14px; transition: background-color 0.4s ease, border-color 0.4s ease; border-left: 3px solid transparent; }',
            '.hy-detail-content.starred { background: linear-gradient(135deg, rgba(212,175,55,0.08) 0%, rgba(212,175,55,0.02) 100%); border-left-color: #d4af37; animation: hy-star-glow 0.6s ease-out; }',
            '@keyframes hy-star-glow { 0% { background-color: rgba(212,175,55,0.2); } 100% { background-color: transparent; } }',
            '.hy-detail-title { font-size: 16px; font-weight: 700; color: #f0c850; margin: 0 0 4px 0; word-break: break-word; }',
            '.hy-detail-subtitle { font-size: 11px; color: #6a6450; margin-bottom: 12px; }',

            '.hy-detail-section { margin-bottom: 12px; }',
            '.hy-detail-section-title { font-size: 10px; text-transform: uppercase; letter-spacing: 0.7px; color: #6a6450; margin-bottom: 5px; font-weight: 600; }',
            '.hy-detail-row { display: flex; justify-content: space-between; align-items: center; padding: 3px 0; font-size: 12px; }',
            '.hy-detail-label { color: #6a6450; }',
            '.hy-detail-value { color: #e0dcd0; text-align: right; max-width: 55%; word-break: break-word; font-family: "Cascadia Code", "Consolas", monospace; font-size: 11px; }',
            '.hy-detail-path { font-size: 11px; color: #e0dcd0; word-break: break-all; font-family: "Cascadia Code", "Consolas", monospace; background: rgba(255,255,255,0.03); padding: 6px 8px; border-radius: 4px; border: 1px solid rgba(255,255,255,0.04); }',

            '.hy-detail-divider { border: none; border-top: 1px solid rgba(255,255,255,0.06); margin: 12px 0; }',

            /* Concept art preview in detail panel */
            '.hy-concept-art-wrapper { cursor: pointer; border-radius: 6px; overflow: hidden; border: 1px solid rgba(255,255,255,0.08); transition: border-color 0.15s; }',
            '.hy-concept-art-wrapper:hover { border-color: rgba(212,175,55,0.4); }',
            '.hy-concept-art-img { width: 100%; display: block; }',
            '.hy-concept-art-none { font-size: 11px; color: #6a6450; padding: 12px; text-align: center; }',

            /* Concept art comparison modal — side by side 2D + 3D */
            '.hy-compare-overlay { position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.9); z-index: 10000; display: flex; flex-direction: column; }',
            '.hy-compare-header { display: flex; align-items: center; justify-content: space-between; padding: 10px 20px; flex-shrink: 0; }',
            '.hy-compare-title { color: #e0dcd0; font-size: 14px; font-weight: 600; }',
            '.hy-compare-close { background: none; border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #8a84a0; font-size: 14px; padding: 4px 14px; cursor: pointer; font-family: inherit; transition: all 0.15s; }',
            '.hy-compare-close:hover { color: #e0dcd0; border-color: rgba(212,175,55,0.4); }',
            '.hy-compare-body { flex: 1; display: flex; gap: 2px; min-height: 0; padding: 0 20px 20px; }',
            '.hy-compare-panel { flex: 1; min-width: 0; border-radius: 8px; overflow: hidden; border: 1px solid rgba(255,255,255,0.08); position: relative; display: flex; align-items: center; justify-content: center; background: #12101f; }',
            '.hy-compare-panel img { max-width: 100%; max-height: 100%; object-fit: contain; }',
            '.hy-compare-panel canvas { width: 100% !important; height: 100% !important; display: block; }',
            '.hy-compare-panel-label { position: absolute; top: 8px; left: 10px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #6a6450; background: rgba(0,0,0,0.5); padding: 3px 8px; border-radius: 4px; z-index: 1; }',
            '.hy-compare-hint { position: absolute; bottom: 8px; left: 50%; transform: translateX(-50%); font-size: 10px; color: #4a4540; white-space: nowrap; }',

            /* Preview thumbnail in detail */
            '.hy-detail-preview { width: 100%; border-radius: 4px; margin-bottom: 12px; border: 1px solid rgba(255,255,255,0.06); }',

            /* View options toggles */
            '.hy-view-opts { display: flex; flex-direction: column; gap: 2px; }',
            '.hy-view-opt { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 4px; cursor: pointer; transition: background 0.12s; user-select: none; font-size: 12px; }',
            '.hy-view-opt:hover { background: rgba(255,255,255,0.03); }',
            '.hy-view-opt input[type="checkbox"] { appearance: none; -webkit-appearance: none; width: 14px; height: 14px; border: 1px solid rgba(255,255,255,0.15); border-radius: 3px; background: rgba(255,255,255,0.04); cursor: pointer; position: relative; flex-shrink: 0; transition: all 0.15s; }',
            '.hy-view-opt input[type="checkbox"]:checked { background: rgba(212,175,55,0.3); border-color: #d4af37; }',
            '.hy-view-opt input[type="checkbox"]:checked::after { content: ""; position: absolute; top: 1px; left: 4px; width: 4px; height: 7px; border: solid #f0c850; border-width: 0 2px 2px 0; transform: rotate(45deg); }',
            '.hy-view-opt-label { color: #e0dcd0; flex: 1; }',
            '.hy-view-opt-hint { font-size: 10px; color: #4a4540; }',

            /* Action buttons */
            '.hy-actions { display: flex; flex-direction: column; gap: 5px; }',
            '.hy-action-btn { display: flex; align-items: center; gap: 7px; padding: 7px 10px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.06); border-radius: 4px; color: #e0dcd0; font-size: 12px; cursor: pointer; transition: all 0.15s; font-family: inherit; }',
            '.hy-action-btn:hover { background: rgba(212,175,55,0.1); border-color: rgba(212,175,55,0.3); }',
            '.hy-action-btn-icon { font-size: 14px; width: 18px; text-align: center; flex-shrink: 0; }',
            '.hy-action-btn.approve-btn { border-color: rgba(34,197,94,0.3); color: #22c55e; }',
            '.hy-action-btn.approve-btn:hover { background: rgba(34,197,94,0.15); border-color: #22c55e; }',
            '.hy-action-btn.generate-btn { border-color: rgba(167,139,250,0.3); color: #a78bfa; }',
            '.hy-action-btn.generate-btn:hover { background: rgba(167,139,250,0.15); border-color: #a78bfa; }',
            '.hy-action-btn.delete-btn { border-color: rgba(239,68,68,0.3); color: #ef4444; }',
            '.hy-action-btn.delete-btn:hover { background: rgba(239,68,68,0.15); border-color: #ef4444; }',

            /* Flag buttons */
            '.hy-flag-row { display: flex; gap: 6px; margin-bottom: 8px; }',
            '.hy-flag-btn { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 10px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.1); background: transparent; color: #8a8570; cursor: pointer; font-size: 12px; font-family: inherit; transition: all 0.15s; }',
            '.hy-flag-btn:hover { background: rgba(255,255,255,0.04); }',
            '.hy-flag-btn.polish-btn .hy-flag-icon { color: #22c55e; font-size: 16px; font-weight: bold; }',
            '.hy-flag-btn.starred-btn .hy-flag-icon { color: #d4af37; font-size: 15px; }',
            '.hy-flag-btn.active { border-color: rgba(212,175,55,0.4); background: rgba(212,175,55,0.08); color: #e0dcd0; }',
            '.hy-flag-btn.polish-btn.active { border-color: rgba(34,197,94,0.4); background: rgba(34,197,94,0.08); }',
            '.hy-flag-btn.starred-btn.active { border-color: rgba(212,175,55,0.4); background: rgba(212,175,55,0.1); }',

            /* Flag indicators in tree */
            '.hy-flag-polish { color: #22c55e; font-size: 13px; font-weight: bold; margin-left: 3px; flex-shrink: 0; }',
            '.hy-flag-starred { color: #d4af37; font-size: 11px; margin-left: 2px; flex-shrink: 0; }',
            '.hy-tree-star { font-size: 10px; color: rgba(255,255,255,0.1); cursor: pointer; margin-left: 2px; flex-shrink: 0; transition: color 0.15s; }',
            '.hy-tree-star:hover { color: rgba(212,175,55,0.5); }',
            '.hy-tree-star.active { color: #d4af37; }',
            '.hy-action-btn.gold-btn { border-color: rgba(212,175,55,0.25); color: #f0c850; }',
            '.hy-action-btn.gold-btn:hover { background: rgba(212,175,55,0.15); border-color: #d4af37; }',

            /* Toast notifications */
            '.hy-toast { position: fixed; bottom: 60px; right: 20px; padding: 10px 18px; border-radius: 6px; font-size: 13px; z-index: 9999; animation: hyToastIn 0.3s ease; pointer-events: none; }',
            '.hy-toast.success { background: rgba(34,197,94,0.9); color: #fff; }',
            '.hy-toast.error { background: rgba(239,68,68,0.9); color: #fff; }',
            '.hy-toast.info { background: rgba(212,175,55,0.9); color: #0a0a12; }',
            '@keyframes hyToastIn { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }',

            /* Compare tray */
            '.hy-compare-tray { position: absolute; bottom: 28px; left: 0; right: 0; background: rgba(18,16,30,0.95); border-top: 1px solid rgba(212,175,55,0.2); z-index: 20; backdrop-filter: blur(8px); }',
            '.hy-compare-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid rgba(255,255,255,0.04); }',
            '.hy-compare-label { font-size: 11px; font-weight: 600; color: #d4af37; letter-spacing: 0.5px; text-transform: uppercase; }',
            '.hy-compare-clear { background: none; border: 1px solid rgba(255,255,255,0.08); border-radius: 3px; color: #6a6450; font-size: 10px; cursor: pointer; padding: 2px 8px; font-family: inherit; transition: all 0.15s; }',
            '.hy-compare-clear:hover { color: #ef4444; border-color: rgba(239,68,68,0.3); }',
            '.hy-compare-items { display: flex; gap: 8px; padding: 8px 12px; overflow-x: auto; }',
            '.hy-compare-items::-webkit-scrollbar { height: 4px; }',
            '.hy-compare-items::-webkit-scrollbar-thumb { background: rgba(212,175,55,0.2); border-radius: 2px; }',
            '.hy-compare-item { position: relative; width: 80px; min-width: 80px; cursor: pointer; border-radius: 6px; border: 1px solid rgba(255,255,255,0.08); background: rgba(255,255,255,0.02); padding: 4px; transition: all 0.15s; text-align: center; }',
            '.hy-compare-item:hover { border-color: rgba(212,175,55,0.3); background: rgba(212,175,55,0.06); }',
            '.hy-compare-item.active { border-color: #d4af37; background: rgba(212,175,55,0.12); box-shadow: 0 0 10px rgba(212,175,55,0.15); }',
            '.hy-compare-thumb { width: 100%; height: 56px; object-fit: contain; border-radius: 4px; display: block; }',
            '.hy-compare-fallback { width: 100%; height: 56px; display: flex; align-items: center; justify-content: center; font-size: 24px; opacity: 0.3; }',
            '.hy-compare-name { font-size: 9px; color: #a09880; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
            '.hy-compare-remove { position: absolute; top: 2px; right: 2px; width: 16px; height: 16px; border-radius: 50%; background: rgba(0,0,0,0.6); border: none; color: #888; font-size: 9px; cursor: pointer; display: flex; align-items: center; justify-content: center; opacity: 0; transition: opacity 0.15s; padding: 0; line-height: 1; }',
            '.hy-compare-item:hover .hy-compare-remove { opacity: 1; }',
            '.hy-compare-remove:hover { color: #ef4444; background: rgba(0,0,0,0.8); }',

            /* Collections / game tags */
            '.hy-shortcut-gold { color: #d4af37; }',
            '.hy-shortcut-gold.active { background: rgba(212,175,55,0.16); border-color: #d4af37; box-shadow: 0 0 8px rgba(212,175,55,0.15); }',
            '.hy-shortcut-count { background: rgba(212,175,55,0.2); border-radius: 8px; padding: 0 5px; font-size: 9px; margin-left: 3px; }',
            '.hy-dropdown-btn.active { border-color: #d4af37; color: #f0c850; }',
            '.hy-dropdown-item.dim { color: #7a7468; }',
            '.hy-collection-exit { margin-left: 4px; cursor: pointer; color: #8a8478; font-size: 11px; padding: 0 4px; border-radius: 3px; }',
            '.hy-collection-exit:hover { color: #ef4444; background: rgba(239,68,68,0.1); }',
            '.hy-collection-empty { padding: 24px 16px; font-size: 12px; color: #6a6450; line-height: 1.7; text-align: center; }',
            '.hy-tree-src { font-size: 9px; color: #5a5448; border: 1px solid rgba(255,255,255,0.06); border-radius: 3px; padding: 0 4px; margin-left: 6px; flex-shrink: 0; }',
            '.hy-game-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }',
            '.hy-game-tag { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; padding: 3px 8px; border-radius: 10px; background: rgba(212,175,55,0.12); border: 1px solid rgba(212,175,55,0.4); color: #f0c850; }',
            '.hy-game-tag.inherited { background: transparent; border-style: dashed; color: #a09880; }',
            '.hy-game-tag-x { cursor: pointer; color: #8a8478; font-size: 9px; }',
            '.hy-game-tag-x:hover { color: #ef4444; }',
            '.hy-game-tag-empty { font-size: 11px; color: #5a5448; }',
            '.hy-game-select { width: 100%; margin-top: 4px; background: #1a1828; border: 1px solid rgba(255,255,255,0.1); border-radius: 5px; color: #c0bab0; font-size: 11px; padding: 5px 6px; font-family: inherit; cursor: pointer; }',
            '.hy-game-select:hover, .hy-game-select:focus { border-color: #d4af37; outline: none; }',

            /* Compare tray highlight in tree */
            '.hy-tree-node.in-compare { border-left: 2px solid #d4af37; }',

            ''
        ].join('\n');
        document.head.appendChild(s);
    }

    /* ============================================================
       HELPERS
       ============================================================ */
    function escapeHtml(str) {
        if (!str) return '';
        var div = document.createElement('div');
        div.appendChild(document.createTextNode(str));
        return div.innerHTML;
    }

    function formatSize(bytes) {
        if (bytes == null) return '';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / 1048576).toFixed(1) + ' MB';
    }

    function formatNumber(n) {
        if (n == null) return '—';
        return Math.round(n).toLocaleString();
    }

    function formatDate(iso) {
        if (!iso) return '\u2014';
        var d = new Date(iso);
        var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        return months[d.getMonth()] + ' ' + d.getDate() + ' ' +
            String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function formatDateShort(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        var now = new Date();
        var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        // If today, show time only
        if (d.toDateString() === now.toDateString()) {
            return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        }
        // If this year, show Mon DD
        if (d.getFullYear() === now.getFullYear()) {
            return months[d.getMonth()] + ' ' + d.getDate();
        }
        // Otherwise Mon DD YY
        return months[d.getMonth()] + ' ' + d.getDate() + ' \'' + String(d.getFullYear()).slice(2);
    }

    function getFileIcon(entry) {
        if (entry.type === 'dir') return '\uD83D\uDCC1';
        var ext = entry.ext || '';
        if (isModel(ext)) return '\uD83D\uDD37';
        if (isImage(ext)) return '\uD83D\uDDBC\uFE0F';
        if (ext === '.json') return '\uD83D\uDCCB';
        if (ext === '.md') return '\uD83D\uDCDD';
        if (ext === '.js') return '\uD83D\uDFE8';
        return '\uD83D\uDCC4';
    }

    function showToast(message, type) {
        var existing = document.querySelector('.hy-toast');
        if (existing) existing.remove();
        var toast = document.createElement('div');
        toast.className = 'hy-toast ' + (type || 'info');
        toast.textContent = message;
        document.body.appendChild(toast);
        setTimeout(function() { toast.remove(); }, 2500);
    }

    function closeAllDropdowns() {
        if (!rootEl) return;
        var menus = document.querySelectorAll('.hy-dropdown-menu.open');
        for (var i = 0; i < menus.length; i++) {
            menus[i].classList.remove('open');
        }
    }

    function toggleDropdown(menuEl) {
        if (!menuEl) return;
        var wasOpen = menuEl.classList.contains('open');
        closeAllDropdowns();
        if (!wasOpen) {
            menuEl.classList.add('open');
        }
    }

    /* ============================================================
       VIEW OPTIONS
       ============================================================ */
    function renderViewToggle(key, label, hint) {
        var checked = viewOpts[key] ? ' checked' : '';
        return '<label class="hy-view-opt">' +
            '<input type="checkbox" data-viewopt="' + key + '"' + checked + '>' +
            '<span class="hy-view-opt-label">' + escapeHtml(label) + '</span>' +
            '<span class="hy-view-opt-hint">' + escapeHtml(hint) + '</span>' +
            '</label>';
    }

    function applyViewOptions() {
        if (!loadedModel || !threeScene) return;
        var THREE = window.THREE;

        /* If an untextured variant GLB exists, swap the actual model file
           instead of just stripping materials — gives better results */
        if (untexturedVariantUrl) {
            var desiredUrl = viewOpts.showTextures ? texturedModelUrl : untexturedVariantUrl;
            if (desiredUrl !== activeModelUrl) {
                swapModel(desiredUrl);
                return; // swapModel will re-call applyViewOptions after load
            }
        }

        loadedModel.traverse(function(obj) {
            if (!obj.isMesh) return;

            if (obj.material) {
                var mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                for (var i = 0; i < mats.length; i++) {
                    mats[i].wireframe = viewOpts.wireframe;
                }
            }

            if (viewOpts.matcap) {
                if (!obj.userData._origMaterial) {
                    obj.userData._origMaterial = obj.material;
                }
                if (!obj.userData._clayMaterial) {
                    obj.userData._clayMaterial = new THREE.MeshStandardMaterial({
                        color: 0xb0a090,
                        roughness: 0.7,
                        metalness: 0.1,
                        wireframe: viewOpts.wireframe
                    });
                }
                obj.material = obj.userData._clayMaterial;
                obj.material.wireframe = viewOpts.wireframe;
            } else if (!viewOpts.showTextures && !untexturedVariantUrl) {
                /* Fallback: strip textures from material if no variant file exists */
                if (!obj.userData._origMaterial) {
                    obj.userData._origMaterial = obj.material;
                }
                if (!obj.userData._untexturedMaterial) {
                    var orig = obj.userData._origMaterial;
                    var cloned = orig.clone();
                    cloned.map = null;
                    cloned.normalMap = null;
                    cloned.roughnessMap = null;
                    cloned.metalnessMap = null;
                    cloned.aoMap = null;
                    cloned.emissiveMap = null;
                    cloned.needsUpdate = true;
                    obj.userData._untexturedMaterial = cloned;
                }
                obj.material = obj.userData._untexturedMaterial;
                obj.material.wireframe = viewOpts.wireframe;
            } else {
                if (obj.userData._origMaterial) {
                    obj.material = obj.userData._origMaterial;
                    obj.material.wireframe = viewOpts.wireframe;
                }
            }
        });

        if (gridHelper) {
            gridHelper.visible = viewOpts.showGrid;
        }

        if (threeControls) {
            threeControls.autoRotate = viewOpts.autoRotate;
            threeControls.autoRotateSpeed = 2.0;
        }
    }

    /* Swap the loaded model in-place (preserves camera, lights, grid) */
    function swapModel(newUrl) {
        if (!threeScene || typeof window.THREE === 'undefined') return;
        var THREE = window.THREE;

        // Remove old model
        if (loadedModel) {
            threeScene.remove(loadedModel);
            loadedModel.traverse(function(obj) {
                if (obj.isMesh) {
                    if (obj.geometry) obj.geometry.dispose();
                    if (obj.material) {
                        var mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                        mats.forEach(function(m) { m.dispose(); });
                    }
                }
            });
            loadedModel = null;
        }

        var loader = new THREE.GLTFLoader();
        loader.load(newUrl, function(gltf) {
            loadedModel = gltf.scene;
            threeScene.add(loadedModel);

            loadedModel.traverse(function(obj) {
                if (obj.isMesh && obj.material) {
                    obj.userData._origMaterial = obj.material;
                }
            });

            // Fit camera to new model
            var box = new THREE.Box3().setFromObject(loadedModel);
            var center = box.getCenter(new THREE.Vector3());
            var size = box.getSize(new THREE.Vector3());
            var maxDim = Math.max(size.x, size.y, size.z);

            var saved = cameraMemory[newUrl];
            if (saved) {
                threeCamera.position.set(saved.pos.x, saved.pos.y, saved.pos.z);
                threeControls.target.set(saved.target.x, saved.target.y, saved.target.z);
            } else {
                var dist = maxDim * 3.0;
                threeCamera.position.set(
                    center.x + dist * 0.25,
                    center.y + dist * 0.3,
                    center.z + dist * 0.85
                );
                threeControls.target.copy(center);
            }
            threeControls.update();

            activeModelUrl = newUrl;

            // Recompute stats
            var stats = { triangles: 0, vertices: 0, meshes: 0 };
            loadedModel.traverse(function(obj) {
                if (obj.isMesh && obj.geometry) {
                    stats.meshes++;
                    var geo = obj.geometry;
                    if (geo.index) {
                        stats.triangles += geo.index.count / 3;
                    } else if (geo.attributes.position) {
                        stats.triangles += geo.attributes.position.count / 3;
                    }
                    if (geo.attributes.position) {
                        stats.vertices += geo.attributes.position.count;
                    }
                }
            });
            modelStats = stats;

            // Apply remaining view options (wireframe, matcap, grid, etc.)
            applyViewOptions();
        }, undefined, function(err) {
            console.error('[HunyuanTab] Variant model load error:', err);
        });
    }

    /* ============================================================
       API CALLS
       ============================================================ */
    function loadDirectory(dirPath) {
        if (treeCache[dirPath] !== undefined) return Promise.resolve(treeCache[dirPath]);
        if (loadingDirs[dirPath]) return Promise.resolve(null);

        loadingDirs[dirPath] = true;
        var rootConfig = NAV_ROOTS[currentNavRoot] || NAV_ROOTS['project'];
        var serverRoot = rootConfig.serverRoot || 'project';

        return fetch('/api/browse?dir=' + encodeURIComponent(dirPath) + '&root=' + encodeURIComponent(serverRoot))
            .then(function(r) { return r.json(); })
            .then(function(data) {
                treeCache[dirPath] = data.entries || [];
                delete loadingDirs[dirPath];
                return treeCache[dirPath];
            })
            .catch(function(err) {
                console.error('[HunyuanTab] Browse error:', err);
                delete loadingDirs[dirPath];
                treeCache[dirPath] = [];
                return [];
            });
    }

    function loadGames() {
        fetch('/api/games')
            .then(function(r) { return r.json(); })
            .then(function(data) {
                gamesList = Array.isArray(data) ? data : [];
                updateToolbar();
            })
            .catch(function() {
                gamesList = [];
            });
    }

    function approveAsset(filePath) {
        return fetch('/api/assets/approve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sourcePath: filePath, targetDir: 'shared_assets/3d' })
        })
        .then(function(r) { return r.json(); })
        .then(function(data) {
            if (data.status === 'approved') {
                showToast('Approved: ' + data.destination, 'success');
            } else {
                showToast('Error: ' + (data.error || 'Unknown'), 'error');
            }
            return data;
        })
        .catch(function(err) {
            showToast('Approve failed: ' + err.message, 'error');
        });
    }

    function revealInExplorer(filePath) {
        fetch('/api/open-path', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: filePath })
        }).catch(function() {});
    }

    function rebuildIndex() {
        showToast('Rebuilding 3D index...', 'info');
        fetch('/api/assets/rebuild-3d-index', { method: 'POST' })
            .then(function(r) { return r.json(); })
            .then(function(data) {
                showToast('Index rebuilt: ' + (data.assetCount || 0) + ' assets', 'success');
            })
            .catch(function(err) {
                showToast('Rebuild failed: ' + err.message, 'error');
            });
    }

    /* ============================================================
       NAVIGATION
       ============================================================ */
    function navigateToPath(targetPath, navRoot) {
        if (collection) exitCollection();
        // Switch root if needed
        if (navRoot && navRoot !== currentNavRoot) {
            switchRoot(navRoot);
        }

        // Clear search filter
        treeSearchQuery = '';
        var searchEl = document.getElementById('hy-tree-search');
        if (searchEl) searchEl.value = '';

        // Build list of parent directories to expand
        var parts = targetPath.split('/').filter(Boolean);
        var chain = loadDirectory('');

        for (var i = 0; i < parts.length; i++) {
            (function(idx) {
                var dirPath = parts.slice(0, idx + 1).join('/');
                chain = chain.then(function() {
                    expandedDirs[dirPath] = true;
                    return loadDirectory(dirPath);
                });
            })(i);
        }

        chain.then(function() {
            var entry = findEntryByPath(targetPath);
            selectedFilePath = targetPath;
            selectedEntry = entry;

            // Track in recents
            addRecent(targetPath);

            updateTree();
            updateViewer();
            updateDetail();

            // Scroll target into view with flash
            setTimeout(function() {
                scrollToPath(targetPath);
            }, 60);
        }).catch(function(err) {
            console.error('[HunyuanTab] Navigate error:', err);
            showToast('Could not navigate to: ' + targetPath, 'error');
        });
    }

    function switchRoot(newRoot) {
        if (collection) exitCollection();
        if (newRoot === currentNavRoot) return;
        currentNavRoot = newRoot;
        treeCache = {};
        expandedDirs = {};
        loadingDirs = {};
        selectedFilePath = null;
        selectedEntry = null;

        // Load root and update
        loadDirectory('').then(function() {
            updateTreeHeader();
            updateTree();
            updateViewer();
            updateDetail();
        });
    }

    function scrollToPath(targetPath) {
        if (!treeScrollEl) return;
        var escaped = CSS.escape(targetPath);
        var node = treeScrollEl.querySelector('[data-dir="' + escaped + '"], [data-file="' + escaped + '"]');
        if (node) {
            node.scrollIntoView({ block: 'center', behavior: 'smooth' });
            node.classList.add('hy-nav-flash');
            setTimeout(function() { node.classList.remove('hy-nav-flash'); }, 1500);
        }
    }

    function addRecent(pathStr) {
        var idx = recentPaths.indexOf(pathStr);
        if (idx !== -1) recentPaths.splice(idx, 1);
        recentPaths.unshift(pathStr);
        if (recentPaths.length > 10) recentPaths.length = 10;
    }

    /* ============================================================
       TREE — Toggle / Select (refactored for targeted updates)
       ============================================================ */
    function onDirClick(dirPath) {
        var entry = findEntryByPath(dirPath);

        // Select the directory
        selectedFilePath = dirPath;
        selectedEntry = entry;

        // Toggle expand/collapse
        if (expandedDirs[dirPath]) {
            delete expandedDirs[dirPath];
        } else {
            expandedDirs[dirPath] = true;
            if (!treeCache[dirPath]) {
                loadDirectory(dirPath).then(function() {
                    updateTree();
                });
            }
        }

        updateTree();
        updateViewer();
        updateDetail();
    }

    function onFileClick(filePath) {
        var entry = findEntryByPath(filePath);
        selectedFilePath = filePath;
        selectedEntry = entry;

        // Only update highlight + viewer + detail — NOT the tree
        updateTreeHighlight();
        updateViewer();
        updateDetail();
    }

    function findEntryByPath(targetPath) {
        // Walk the tree cache to find the entry
        var parts = targetPath.split('/');
        var dirPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
        var entries = treeCache[dirPath];
        if (entries) {
            for (var i = 0; i < entries.length; i++) {
                if (entries[i].path === targetPath) return entries[i];
            }
        }
        // Also check root
        entries = treeCache[''];
        if (entries) {
            for (var j = 0; j < entries.length; j++) {
                if (entries[j].path === targetPath) return entries[j];
            }
        }
        // Synthetic entry for directories not yet loaded
        return { name: parts[parts.length - 1] || targetPath, type: 'dir', path: targetPath, ext: null, size: null, mtime: null };
    }

    function approveAllInDir(dirPath) {
        var entries = treeCache[dirPath] || [];
        var models = entries.filter(function(e) { return e.type === 'file' && isModel(e.ext) && !isUntexturedVariant(e.name); });
        if (models.length === 0) {
            showToast('No models to approve', 'error');
            return;
        }

        var completed = 0;
        var errors = 0;
        models.forEach(function(model) {
            approveAsset(model.path).then(function(data) {
                completed++;
                if (data && data.error) errors++;
                if (completed === models.length) {
                    showToast('Approved ' + (completed - errors) + '/' + models.length + ' models', errors > 0 ? 'error' : 'success');
                }
            });
        });
    }

    /* ============================================================
       MULTI-SELECT HELPERS
       ============================================================ */
    function getMultiSelectCount() {
        return Object.keys(selectedPaths).length;
    }

    function clearMultiSelect() {
        selectedPaths = {};
        lastClickedPath = null;
        updateTree();
        updateMultiBar();
        updateDetail();
    }

    function isDeletablePath(p) {
        if (!p) return false;
        // Allow deletion from assets/ and output/ (ComfyUI generated models)
        return p.indexOf('assets/') === 0 || p.indexOf('output/') === 0;
    }

    function getAllVisiblePaths() {
        // Collect all visible file/dir paths in order from tree
        var paths = [];
        function walk(dir) {
            var entries = treeCache[dir] || [];
            for (var i = 0; i < entries.length; i++) {
                paths.push(entries[i].path);
                if (entries[i].type === 'dir' && expandedDirs[entries[i].path]) {
                    walk(entries[i].path);
                }
            }
        }
        walk('');
        return paths;
    }

    function handleMultiSelectClick(path, entry, ev) {
        if (ev.ctrlKey || ev.metaKey) {
            // Toggle individual selection
            if (selectedPaths[path]) {
                delete selectedPaths[path];
            } else {
                selectedPaths[path] = entry;
            }
            lastClickedPath = path;
        } else if (ev.shiftKey && lastClickedPath) {
            // Range select
            var allPaths = getAllVisiblePaths();
            var idxA = allPaths.indexOf(lastClickedPath);
            var idxB = allPaths.indexOf(path);
            if (idxA !== -1 && idxB !== -1) {
                var start = Math.min(idxA, idxB);
                var end = Math.max(idxA, idxB);
                for (var i = start; i <= end; i++) {
                    var p = allPaths[i];
                    var e = findEntryByPath(p);
                    if (e) selectedPaths[p] = e;
                }
            }
        } else {
            // Normal click — clear multi-select, do normal selection
            return false;
        }
        // Update highlight & bar
        updateTree();
        updateMultiBar();
        updateDetail();
        return true;
    }

    function updateMultiBar() {
        var barEl = document.getElementById('hy-multibar');
        var count = getMultiSelectCount();
        if (!barEl && count > 0) {
            // Insert bar at bottom of tree pane
            var pane = document.getElementById('hy-tree-pane');
            if (pane) {
                var bar = document.createElement('div');
                bar.className = 'hy-multibar';
                bar.id = 'hy-multibar';
                pane.appendChild(bar);
                barEl = bar;
            }
        }
        if (barEl) {
            if (count === 0) {
                barEl.remove();
                return;
            }
            var canDelete = Object.keys(selectedPaths).every(function(p) { return isDeletablePath(p); });
            var html = '<span class="hy-multibar-count">' + count + ' selected</span>';
            if (canDelete) {
                html += '<button class="hy-multibar-btn delete" id="hy-multi-delete">\uD83D\uDDD1 Delete</button>';
            }
            html += '<button class="hy-multibar-btn clear" id="hy-multi-clear">\u2715 Clear</button>';
            barEl.innerHTML = html;

            var delBtn = document.getElementById('hy-multi-delete');
            if (delBtn) delBtn.addEventListener('click', function(ev) {
                ev.stopPropagation();
                var paths = Object.keys(selectedPaths);
                confirmDelete(paths);
            });
            var clearBtn = document.getElementById('hy-multi-clear');
            if (clearBtn) clearBtn.addEventListener('click', function(ev) {
                ev.stopPropagation();
                clearMultiSelect();
            });
        }
    }

    /* ============================================================
       DELETE — Confirmation + API call
       ============================================================ */
    function confirmDelete(paths) {
        if (!paths || paths.length === 0) return;

        // Build confirmation dialog
        var overlay = document.createElement('div');
        overlay.className = 'hy-confirm-overlay';
        var box = document.createElement('div');
        box.className = 'hy-confirm-box';

        var title = paths.length === 1 ? 'Delete File' : 'Delete ' + paths.length + ' Items';
        var msg = paths.length === 1
            ? 'Are you sure you want to delete this file? This cannot be undone.'
            : 'Are you sure you want to delete these ' + paths.length + ' items? This cannot be undone.';

        var listHtml = '';
        for (var i = 0; i < paths.length && i < 20; i++) {
            listHtml += '<div>' + escapeHtml(paths[i]) + '</div>';
        }
        if (paths.length > 20) {
            listHtml += '<div>... and ' + (paths.length - 20) + ' more</div>';
        }

        box.innerHTML =
            '<div class="hy-confirm-title">' + title + '</div>' +
            '<div class="hy-confirm-msg">' + msg + '</div>' +
            '<div class="hy-confirm-list">' + listHtml + '</div>' +
            '<div class="hy-confirm-actions">' +
                '<button class="hy-confirm-btn cancel" id="hy-del-cancel">Cancel</button>' +
                '<button class="hy-confirm-btn danger" id="hy-del-confirm">Delete</button>' +
            '</div>';

        overlay.appendChild(box);
        document.body.appendChild(overlay);

        // Close on overlay click (outside box)
        overlay.addEventListener('click', function(ev) {
            if (ev.target === overlay) overlay.remove();
        });

        document.getElementById('hy-del-cancel').addEventListener('click', function() {
            overlay.remove();
        });

        document.getElementById('hy-del-confirm').addEventListener('click', function() {
            overlay.remove();
            executeDelete(paths);
        });
    }

    function executeDelete(paths) {
        fetch('/api/assets/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paths: paths, root: currentNavRoot })
        })
        .then(function(r) { return r.json(); })
        .then(function(data) {
            if (data.deleted > 0) {
                showToast('Deleted ' + data.deleted + ' item(s)', 'success');
            }
            if (data.errors > 0) {
                showToast(data.errors + ' item(s) failed to delete', 'error');
            }

            // Clear selection for deleted items
            paths.forEach(function(p) {
                delete selectedPaths[p];
                if (selectedFilePath === p) {
                    selectedFilePath = null;
                    selectedEntry = null;
                }
            });

            // Refresh affected parent directories in tree cache
            var parentDirs = {};
            paths.forEach(function(p) {
                var parts = p.split('/');
                var parent = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
                parentDirs[parent] = true;
            });

            var chain = Promise.resolve();
            Object.keys(parentDirs).forEach(function(dir) {
                chain = chain.then(function() {
                    delete treeCache[dir];
                    return loadDirectory(dir);
                });
            });
            chain.then(function() {
                updateTree();
                updateMultiBar();
                updateViewer();
                updateDetail();
            });
        })
        .catch(function(err) {
            showToast('Delete failed: ' + err.message, 'error');
        });
    }

    /* ============================================================
       TARGETED UPDATE FUNCTIONS
       ============================================================ */
    function updateToolbar() {
        if (!toolbarEl) return;
        toolbarEl.innerHTML = renderToolbarHTML();
        bindToolbarEvents();
    }

    function updateTreeHeader() {
        if (!treeHeaderEl) return;
        treeHeaderEl.innerHTML = renderTreeHeaderHTML();
        bindTreeHeaderEvents();
    }

    function updateFilterBar() {
        var barEl = document.getElementById('hy-filter-bar');
        if (!barEl) return;
        var filters = [
            { key: 'all', label: 'All' },
            { key: '.glb', label: 'GLB' },
            { key: '.gltf', label: 'GLTF' },
            { key: '.obj', label: 'OBJ' },
            { key: '.fbx', label: 'FBX' },
            { key: '.jpg', label: 'JPG' },
            { key: '.png', label: 'PNG' },
            { key: '.mtl', label: 'MTL' },
            { key: '.blend', label: 'Blend' }
        ];
        var html = '';
        for (var i = 0; i < filters.length; i++) {
            var f = filters[i];
            html += '<button class="hy-filter-pill' + (treeTypeFilter === f.key ? ' active' : '') + '" data-filter="' + f.key + '">' + f.label + '</button>';
        }
        barEl.innerHTML = html;

        // Bind filter clicks
        var pills = barEl.querySelectorAll('.hy-filter-pill');
        for (var j = 0; j < pills.length; j++) {
            (function(pill) {
                pill.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var filter = this.getAttribute('data-filter');
                    treeTypeFilter = filter;
                    updateFilterBar();
                    updateTree();
                });
            })(pills[j]);
        }
    }

    function updateTree() {
        if (!treeScrollEl) return;
        var scrollTop = treeScrollEl.scrollTop;
        treeScrollEl.innerHTML = collection ? renderCollectionNodes() : renderTreeNodes('', 0);
        treeScrollEl.scrollTop = scrollTop;
        bindTreeEvents();
        updateTreeHeader();
        updateFilterBar();
    }

    function updateTreeHighlight() {
        if (!treeScrollEl) return;
        var nodes = treeScrollEl.querySelectorAll('.hy-tree-node');
        for (var i = 0; i < nodes.length; i++) {
            var node = nodes[i];
            var nodePath = node.getAttribute('data-dir') || node.getAttribute('data-file');
            if (nodePath === selectedFilePath) {
                node.classList.add('selected');
            } else {
                node.classList.remove('selected');
            }
        }
    }

    function updateViewer() {
        if (!viewerEl) return;

        var needsThree = selectedEntry && selectedEntry.type === 'file' && isPreviewable(selectedEntry.ext);
        var newModelUrl = needsThree ? buildFileUrl(selectedEntry.path) : null;

        // Same model already displayed — keep the Three.js scene intact
        if (needsThree && newModelUrl === currentModelUrl && threeRenderer) {
            return;
        }

        // Dispose existing Three.js before rebuilding
        disposeThree();
        viewerEl.innerHTML = renderViewerHTML();

        if (needsThree) {
            initThreeViewer(selectedEntry);
        }
    }

    function updateDetail() {
        if (!detailEl) return;
        detailEl.innerHTML = renderDetailHTML();
        bindDetailEvents();
    }

    /* ============================================================
       RENDER — Toolbar
       ============================================================ */
    function renderToolbarHTML() {
        var html = '<div class="hy-toolbar">';
        html += '<span class="hy-toolbar-title">3D Asset Browser</span>';
        html += '<div class="hy-toolbar-sep"></div>';

        // Utility buttons
        html += '<button class="hy-toolbar-btn" id="hy-btn-rebuild" title="Rescan all model directories">';
        html += '\u21BB Rebuild Index</button>';
        html += '<button class="hy-toolbar-btn" id="hy-btn-toggle-tree" title="Toggle folder panel">';
        html += '<span style="font-size:14px;">&#9776;</span></button>';
        html += '<button class="hy-toolbar-btn primary" id="hy-btn-refresh" title="Refresh folder tree">';
        html += '\u21BB Refresh</button>';
        html += '<div class="hy-toolbar-sep"></div>';

        // Shortcut buttons
        var devActive = selectedFilePath && selectedFilePath.indexOf(DEV_PATH) === 0;
        var prodActive = selectedFilePath && selectedFilePath.indexOf(PROD_PATH) === 0;
        html += '<button class="hy-shortcut' + (devActive ? ' active' : '') + '" id="hy-btn-dev" title="Navigate to assets/models/hunyuan/dev">';
        html += '\uD83D\uDCC2 Dev</button>';
        html += '<button class="hy-shortcut' + (prodActive ? ' active' : '') + '" id="hy-btn-prod" title="Navigate to assets/models/hunyuan/prod">';
        html += '\uD83D\uDCC2 Prod</button>';
        var outputActive = !collection && currentNavRoot === 'comfyui';
        html += '<button class="hy-shortcut' + (outputActive ? ' active' : '') + '" id="hy-btn-output" title="Navigate to ComfyUI-Hunyuan output">';
        html += '\uD83D\uDCE4 Output</button>';
        html += '<div class="hy-toolbar-sep"></div>';

        // 2D Art shortcuts
        var charSheetActive = currentNavRoot === 'development' && selectedFilePath && selectedFilePath.indexOf(CHARACTER_SHEET_PATH) === 0;
        html += '<button class="hy-shortcut' + (charSheetActive ? ' active' : '') + '" id="hy-btn-charsheet" title="Navigate to Character Sheet (Z:\\Development\\Character Sheet)">';
        html += '\uD83C\uDFA8 Character Art</button>';
        var conceptsActive = selectedFilePath && selectedFilePath.indexOf(CONCEPTS_UNAPPROVED_PATH) === 0;
        html += '<button class="hy-shortcut' + (conceptsActive ? ' active' : '') + '" id="hy-btn-concepts" title="Navigate to pipeline concept art (pending review)">';
        html += '\uD83D\uDDBC Unapproved</button>';
        var prerenderActive = selectedFilePath && selectedFilePath.indexOf(CONCEPTS_APPROVED_PATH) === 0;
        html += '<button class="hy-shortcut' + (prerenderActive ? ' active' : '') + '" id="hy-btn-prerender" title="Navigate to curated concept art (ready for 3D)">';
        html += '\u2705 Approved</button>';
        html += '<div class="hy-toolbar-sep"></div>';

        // Highlights — starred models from every folder and game
        var hlActive = collection && collection.type === 'highlights';
        html += '<button class="hy-shortcut hy-shortcut-gold' + (hlActive ? ' active' : '') + '" id="hy-btn-highlights" title="Starred models from every game and folder">';
        html += '\u2605 Highlights' + (collectionCounts.__starred ? ' <span class="hy-shortcut-count">' + collectionCounts.__starred + '</span>' : '') + '</button>';

        // Games dropdown — filter models by game tag
        var gameActive = collection && collection.type !== 'highlights';
        html += '<div class="hy-dropdown">';
        html += '<button class="hy-dropdown-btn' + (gameActive ? ' active' : '') + '" id="hy-game-dropdown-btn">';
        html += '\uD83C\uDFAE ' + (gameActive ? escapeHtml(collection.label) : 'Games') + ' \u25BE</button>';
        html += '<div class="hy-dropdown-menu" id="hy-game-menu">';
        if (collection) {
            html += '<div class="hy-dropdown-item" data-collection="exit">';
            html += '<span class="hy-dropdown-item-icon">\uD83D\uDCC1</span><span class="hy-dropdown-item-name">Back to folders</span></div>';
            html += '<div class="hy-dropdown-divider"></div>';
        }
        html += '<div class="hy-dropdown-item" data-collection="untagged">';
        html += '<span class="hy-dropdown-item-icon">\u25CC</span><span class="hy-dropdown-item-name">Untagged models</span>';
        html += '<span class="hy-dropdown-item-hint">' + (collectionCounts.__untagged || 0) + '</span></div>';
        html += '<div class="hy-dropdown-divider"></div>';
        if (gamesList.length > 0) {
            // Games with tagged models first, then the rest alphabetically
            var sortedGames = gamesList.slice().sort(function(a, b) {
                var ca = collectionCounts[a.id] || 0, cb = collectionCounts[b.id] || 0;
                if ((ca > 0) !== (cb > 0)) return ca > 0 ? -1 : 1;
                return a.name.localeCompare(b.name);
            });
            for (var i = 0; i < sortedGames.length; i++) {
                var g = sortedGames[i];
                var gc = collectionCounts[g.id] || 0;
                var isActiveGame = gameActive && collection.id === g.id;
                html += '<div class="hy-dropdown-item' + (isActiveGame ? ' active' : '') + (gc ? '' : ' dim') + '" data-collection="game" data-game-id="' + escapeHtml(g.id) + '" data-game-name="' + escapeHtml(g.name) + '">';
                html += '<span class="hy-dropdown-item-icon">' + (g.icon || '\uD83C\uDFAE') + '</span>';
                html += '<span class="hy-dropdown-item-name">' + escapeHtml(g.name) + '</span>';
                html += '<span class="hy-dropdown-item-hint">' + (gc || '') + '</span>';
                html += '</div>';
            }
        } else {
            html += '<div class="hy-dropdown-item" style="color:#6a6450; cursor:default;">Loading games\u2026</div>';
        }
        html += '</div></div>';

        html += '<div class="hy-toolbar-spacer"></div>';
        html += '<input type="text" class="hy-toolbar-search" id="hy-tree-search" placeholder="Filter tree\u2026" value="' + escapeHtml(treeSearchQuery) + '">';
        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Tree Header (with root selector)
       ============================================================ */
    function renderTreeHeaderHTML() {
        var rootLabel = (NAV_ROOTS[savedNavRoot || currentNavRoot] || NAV_ROOTS['project']).label;
        var html = '';
        if (collection) {
            html += '<span style="display:flex; align-items:center; gap:6px; color:#f0c850;">';
            html += (collection.type === 'highlights' ? '\u2605 ' : '\uD83C\uDFAE ') + escapeHtml(collection.label.toUpperCase());
            html += ' <span class="hy-tree-badge">' + (collectionLoading ? '\u2026' : collectionItems.length) + '</span>';
            html += '<span class="hy-collection-exit" id="hy-collection-exit" title="Back to folders">\u2715</span>';
            html += '</span>';
        } else {
            html += '<span style="display:flex; align-items:center; gap:6px;">';
            html += '\uD83D\uDCC1 ' + escapeHtml(rootLabel.toUpperCase());
            html += '<span class="hy-tree-header-arrow">\u25BE</span>';
            html += '</span>';
        }
        html += '<div class="hy-tree-sort">';
        html += '<button class="hy-tree-sort-btn' + (treeSortMode === 'name' ? ' active' : '') + '" data-sort="name" title="Sort by name">Name</button>';
        html += '<button class="hy-tree-sort-btn' + (treeSortMode === 'date' ? ' active' : '') + '" data-sort="date" title="Sort by last updated">Date</button>';
        html += '<button class="hy-tree-sort-btn' + (showFavoritesOnly ? ' active' : '') + '" id="hy-fav-filter" title="Show favorites only" style="color:' + (showFavoritesOnly ? '#d4af37' : '#6a6450') + '">\u2605</button>';
        html += '</div>';
        html += '<div class="hy-dropdown-menu" id="hy-root-menu">';

        var roots = Object.keys(NAV_ROOTS);
        for (var i = 0; i < roots.length; i++) {
            var key = roots[i];
            var r = NAV_ROOTS[key];
            var active = key === currentNavRoot ? ' active' : '';
            html += '<div class="hy-dropdown-item' + active + '" data-root="' + escapeHtml(key) + '">';
            html += '<span class="hy-dropdown-item-icon">\uD83D\uDCC1</span>';
            html += '<span class="hy-dropdown-item-name">' + escapeHtml(r.label) + '</span>';
            if (key === currentNavRoot) {
                html += '<span class="hy-dropdown-item-hint">\u2713</span>';
            }
            html += '</div>';
        }
        // Quick nav items
        html += '<div class="hy-dropdown-divider"></div>';
        html += '<div class="hy-dropdown-item" data-nav="shared_assets">';
        html += '<span class="hy-dropdown-item-icon">\uD83D\uDCE6</span>';
        html += '<span class="hy-dropdown-item-name">Shared Assets</span>';
        html += '</div>';

        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Folder Tree (Left Pane Scroll Content)
       ============================================================ */
    function countModelsInDir(entries) {
        if (!entries) return 0;
        var count = 0;
        for (var i = 0; i < entries.length; i++) {
            if (entries[i].type === 'file' && isModel(entries[i].ext) && !isUntexturedVariant(entries[i].name)) count++;
        }
        return count;
    }

    function sortTreeEntries(entries) {
        var sorted = entries.slice();
        sorted.sort(function(a, b) {
            // Dirs always before files
            if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
            if (treeSortMode === 'date') {
                // Most recent first
                var ma = a.mtime || '';
                var mb = b.mtime || '';
                if (ma !== mb) return ma > mb ? -1 : 1;
            }
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        });
        return sorted;
    }

    function renderTreeNodes(dirPath, depth) {
        var entries = treeCache[dirPath];
        if (!entries) {
            if (loadingDirs[dirPath]) {
                return '<div class="hy-tree-loading" style="padding-left:' + (depth * 16 + 28) + 'px">Loading\u2026</div>';
            }
            return '';
        }

        var html = '';
        var query = treeSearchQuery.toLowerCase();
        var sorted = sortTreeEntries(entries);

        for (var i = 0; i < sorted.length; i++) {
            var e = sorted[i];

            // Hide untextured variant files (shown via Show Textures toggle instead)
            if (e.type === 'file' && isUntexturedVariant(e.name)) continue;

            // Filter by search
            if (query && e.name.toLowerCase().indexOf(query) === -1 && e.type === 'file') continue;

            // Filter by type
            if (treeTypeFilter !== 'all' && e.type === 'file') {
                if (e.ext !== treeTypeFilter) continue;
            }

            // Filter favorites only
            if (showFavoritesOnly && e.type === 'file') {
                var fl = getFlags(e.path);
                if (!fl.starred) continue;
            }

            var indent = depth * 16;
            var isExp = expandedDirs[e.path];
            var isSel = e.path === selectedFilePath;
            var isMulti = !!selectedPaths[e.path];

            if (e.type === 'dir') {
                var arrow = isExp ? '\u25BE' : '\u25B8';
                var childModelCount = treeCache[e.path] ? countModelsInDir(treeCache[e.path]) : 0;
                html += '<div class="hy-tree-node' + (isSel ? ' selected' : '') + (isMulti ? ' multi-selected' : '') + '" data-dir="' + escapeHtml(e.path) + '" style="padding-left:' + indent + 'px">';
                html += '<span class="hy-tree-arrow">' + arrow + '</span>';
                html += '<span class="hy-tree-icon">' + (isExp ? '\uD83D\uDCC2' : '\uD83D\uDCC1') + '</span>';
                html += '<span class="hy-tree-name">' + escapeHtml(e.name) + '</span>';
                if (childModelCount > 0) {
                    html += '<span class="hy-tree-badge">' + childModelCount + '</span>';
                }
                html += '</div>';

                if (isExp) {
                    html += renderTreeNodes(e.path, depth + 1);
                }
            } else {
                var cls = 'hy-tree-node';
                if (isSel) cls += ' selected';
                if (isMulti) cls += ' multi-selected';
                if (isModel(e.ext)) cls += ' model-file';
                if (isImage(e.ext)) cls += ' image-file';
                // Mark items in compare tray
                for (var ci = 0; ci < compareTray.length; ci++) {
                    if (compareTray[ci].path === e.path) { cls += ' in-compare'; break; }
                }

                html += '<div class="' + cls + '" data-file="' + escapeHtml(e.path) + '" style="padding-left:' + (indent + 16) + 'px">';
                html += '<span class="hy-tree-icon">' + getFileIcon(e) + '</span>';
                html += '<span class="hy-tree-name">' + escapeHtml(e.name) + '</span>';
                var isStarred = getFlags(e.path).starred;
                html += '<span class="hy-tree-star' + (isStarred ? ' active' : '') + '" data-star-key="' + escapeHtml(flagKey(e.path)) + '" title="Toggle favorite">\u2605</span>';
                html += getFlagIndicator(flagKey(e.path));
                html += '<span class="hy-tree-meta">';
                if (e.size != null) {
                    html += '<span class="hy-tree-size">' + formatSize(e.size) + '</span>';
                }
                if (e.mtime) {
                    html += '<span class="hy-tree-date">' + formatDateShort(e.mtime) + '</span>';
                }
                html += '</span>';
                html += '</div>';
            }
        }

        return html;
    }

    /* ============================================================
       RENDER — 3D Viewer (Center Pane Content)
       ============================================================ */
    function renderViewerHTML() {
        var html = '<div class="hy-viewer-surface" id="hy-viewer-surface">';

        if (!selectedEntry) {
            html += '<div class="hy-viewer-empty">';
            html += '<div class="hy-viewer-empty-icon">';
            html += '<svg width="64" height="64" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">';
            html += '<path d="M32 8L56 20V44L32 56L8 44V20L32 8Z" stroke="#909090" stroke-width="1.5" fill="none" stroke-linejoin="round"/>';
            html += '<path d="M32 8L32 56" stroke="#909090" stroke-width="1" stroke-dasharray="3 3"/>';
            html += '<path d="M8 20L32 32L56 20" stroke="#909090" stroke-width="1" stroke-dasharray="3 3"/>';
            html += '</svg>';
            html += '</div>';
            html += '<div class="hy-viewer-empty-text">Select a file to preview</div>';
            html += '<div class="hy-viewer-empty-sub">Click any .glb or .gltf model in the tree</div>';
            html += '</div>';
        } else if (selectedEntry.type === 'file' && isPreviewable(selectedEntry.ext)) {
            html += '<div id="hy-three-container" style="width:100%;height:100%;"></div>';
            html += '<div class="hy-viewer-loading" id="hy-viewer-loading">';
            html += '<div class="hy-viewer-loading-text">Loading 3D model\u2026</div>';
            html += '<div class="hy-viewer-loading-sub">' + escapeHtml(selectedEntry.name) + '</div>';
            html += '</div>';
        } else if (selectedEntry.type === 'file' && isImage(selectedEntry.ext)) {
            html += '<img class="hy-viewer-image" src="' + buildFileUrl(selectedEntry.path) + '" alt="' + escapeHtml(selectedEntry.name) + '">';
        } else if (selectedEntry.type === 'dir') {
            var dirEntries = treeCache[selectedEntry.path] || [];
            var modelCount = countModelsInDir(dirEntries);
            html += '<div class="hy-viewer-empty">';
            html += '<div class="hy-viewer-empty-icon">\uD83D\uDCC2</div>';
            html += '<div class="hy-viewer-empty-text">' + escapeHtml(selectedEntry.name) + '</div>';
            html += '<div class="hy-viewer-empty-sub">' + dirEntries.length + ' items' + (modelCount > 0 ? ' \u00B7 ' + modelCount + ' models' : '') + '</div>';
            html += '</div>';
        } else {
            html += '<div class="hy-viewer-empty">';
            html += '<div class="hy-viewer-empty-icon">' + getFileIcon(selectedEntry) + '</div>';
            html += '<div class="hy-viewer-empty-text">' + escapeHtml(selectedEntry.name) + '</div>';
            html += '<div class="hy-viewer-empty-sub">' + (selectedEntry.ext || '').toUpperCase() + ' \u00B7 ' + formatSize(selectedEntry.size) + '</div>';
            html += '</div>';
        }

        html += '</div>';
        html += '<div class="hy-viewer-controls">Drag to rotate \u00B7 Scroll to zoom \u00B7 Shift+drag to pan \u00B7 Shift+click file to compare</div>';
        return html;
    }

    /* ============================================================
       RENDER — Detail Panel (Right Pane Content)
       ============================================================ */
    function renderMultiSelectDetailHTML() {
        var paths = Object.keys(selectedPaths);
        var files = paths.filter(function(p) { var e = selectedPaths[p]; return e && e.type === 'file'; });
        var dirs = paths.filter(function(p) { var e = selectedPaths[p]; return e && e.type === 'dir'; });
        var totalSize = 0;
        files.forEach(function(p) { var e = selectedPaths[p]; if (e && e.size) totalSize += e.size; });
        var canDelete = paths.every(function(p) { return isDeletablePath(p); });

        var html = '<div class="hy-detail-content">';
        html += '<div class="hy-detail-title" style="color:#00d4ff;">' + paths.length + ' Items Selected</div>';
        html += '<div class="hy-detail-subtitle">' + files.length + ' file(s), ' + dirs.length + ' folder(s)</div>';

        html += '<div class="hy-detail-section">';
        html += '<div class="hy-detail-section-title">Selection Info</div>';
        html += '<div class="hy-detail-row"><span class="hy-detail-label">Total Size</span><span class="hy-detail-value">' + formatSize(totalSize) + '</span></div>';
        html += '</div>';

        html += '<div class="hy-detail-section">';
        html += '<div class="hy-detail-section-title">Selected Items</div>';
        for (var i = 0; i < paths.length && i < 15; i++) {
            var name = paths[i].split('/').pop();
            var icon = selectedPaths[paths[i]] && selectedPaths[paths[i]].type === 'dir' ? '\uD83D\uDCC1' : '\uD83D\uDCCE';
            html += '<div style="font-size:11px;padding:2px 0;color:#e0dcd0;">' + icon + ' ' + escapeHtml(name) + '</div>';
        }
        if (paths.length > 15) {
            html += '<div style="font-size:11px;padding:2px 0;color:#6a6450;">... and ' + (paths.length - 15) + ' more</div>';
        }
        html += '</div>';

        var modelCount = selectedModelKeys().length;
        if (modelCount > 0) {
            html += '<hr class="hy-detail-divider">';
            html += '<div class="hy-detail-section">';
            html += '<div class="hy-detail-section-title">Tag ' + modelCount + ' Model(s)</div>';
            html += renderGameSelect('hy-multi-add-game', '+ Add all to game\u2026');
            html += renderGameSelect('hy-multi-remove-game', '\u2212 Remove all from game\u2026');
            html += '<div class="hy-flag-row" style="margin-top:6px;">';
            html += '<button class="hy-flag-btn starred-btn" data-action="multi-star"><span class="hy-flag-icon">\u2605</span> Star all</button>';
            html += '<button class="hy-flag-btn" data-action="multi-unstar">\u2606 Unstar all</button>';
            html += '</div>';
            html += '</div>';
        }

        html += '<hr class="hy-detail-divider">';
        html += '<div class="hy-detail-section">';
        if (canDelete) {
            html += '<button class="hy-action-btn delete-btn" data-action="delete-selected"><span class="hy-action-btn-icon">\uD83D\uDDD1</span>Delete ' + paths.length + ' Item(s)</button>';
        } else {
            html += '<div style="font-size:11px;color:#6a6450;padding:4px 0;">Delete is only available for items within assets/</div>';
        }
        html += '<button class="hy-action-btn" data-action="clear-selection"><span class="hy-action-btn-icon">\u2715</span>Clear Selection</button>';
        html += '</div>';
        html += '</div>';
        return html;
    }

    function selectedModelKeys() {
        return Object.keys(selectedPaths).filter(function(p) {
            var e = selectedPaths[p];
            return e && e.type === 'file' && isModel(e.ext);
        }).map(flagKey);
    }

    function getRelatedFiles(entry) {
        if (!entry || entry.type !== 'file') return [];
        // Get the base name (without extension) and find siblings with same prefix
        var parts = entry.path.split('/');
        var dirPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
        var siblings = treeCache[dirPath] || [];
        var baseName = entry.name.replace(/\.[^.]+$/, ''); // strip extension

        var related = [];
        for (var i = 0; i < siblings.length; i++) {
            var s = siblings[i];
            if (s.path === entry.path) continue; // skip self
            if (s.type === 'dir') continue;
            var sibBase = s.name.replace(/\.[^.]+$/, '');
            // Match: same base name, or sibling starts with base name (e.g., bandit_metallic.jpg for bandit.glb)
            if (sibBase === baseName || sibBase.indexOf(baseName + '_') === 0 || sibBase.indexOf(baseName + '.') === 0) {
                // Skip untextured variants — handled by Show Textures toggle
                if (isUntexturedVariant(s.name)) continue;
                related.push(s);
            }
        }
        return related;
    }

    function renderDetailHTML() {
        var multiCount = getMultiSelectCount();
        if (multiCount > 0) {
            return renderMultiSelectDetailHTML();
        }
        if (!selectedEntry) {
            return '<div class="hy-detail-empty">Select a file or folder<br>to view details</div>';
        }

        var e = selectedEntry;
        var isStarred = getFlags(e.path).starred;
        var html = '<div class="hy-detail-content' + (isStarred ? ' starred' : '') + '">';

        /* Title */
        html += '<div class="hy-detail-title">' + escapeHtml(e.name) + '</div>';
        html += '<div class="hy-detail-subtitle">' + escapeHtml(e.path) + '</div>';

        /* File info */
        html += '<div class="hy-detail-section">';
        html += '<div class="hy-detail-section-title">File Info</div>';

        if (e.type === 'file') {
            html += '<div class="hy-detail-row"><span class="hy-detail-label">Type</span><span class="hy-detail-value">' + escapeHtml((e.ext || '').toUpperCase().replace('.', '')) + '</span></div>';
            html += '<div class="hy-detail-row"><span class="hy-detail-label">Size</span><span class="hy-detail-value">' + formatSize(e.size) + '</span></div>';
            if (e.mtime) {
                html += '<div class="hy-detail-row"><span class="hy-detail-label">Modified</span><span class="hy-detail-value">' + formatDate(e.mtime) + '</span></div>';
            }
            html += '<div class="hy-detail-row"><span class="hy-detail-label">3D Model</span><span class="hy-detail-value">' + (isModel(e.ext) ? '<span style="color:#22c55e">Yes</span>' : 'No') + '</span></div>';
            html += '<div class="hy-detail-row"><span class="hy-detail-label">Previewable</span><span class="hy-detail-value">' + (isPreviewable(e.ext) ? '<span style="color:#22c55e">Yes</span>' : '<span style="color:#6a6450">No</span>') + '</span></div>';

            // Geometry stats — shown when model is loaded
            if (isPreviewable(e.ext) && modelStats) {
                html += '</div>';
                html += '<div class="hy-detail-section">';
                html += '<div class="hy-detail-section-title">Geometry</div>';
                html += '<div class="hy-detail-row"><span class="hy-detail-label">Triangles</span><span class="hy-detail-value">' + formatNumber(modelStats.triangles) + '</span></div>';
                html += '<div class="hy-detail-row"><span class="hy-detail-label">Vertices</span><span class="hy-detail-value">' + formatNumber(modelStats.vertices) + '</span></div>';
                html += '<div class="hy-detail-row"><span class="hy-detail-label">Meshes</span><span class="hy-detail-value">' + formatNumber(modelStats.meshes) + '</span></div>';
            }
        } else {
            var dirEntries = treeCache[e.path] || [];
            html += '<div class="hy-detail-row"><span class="hy-detail-label">Type</span><span class="hy-detail-value">Directory</span></div>';
            html += '<div class="hy-detail-row"><span class="hy-detail-label">Items</span><span class="hy-detail-value">' + dirEntries.length + '</span></div>';
            html += '<div class="hy-detail-row"><span class="hy-detail-label">Models</span><span class="hy-detail-value">' + countModelsInDir(dirEntries) + '</span></div>';
        }
        html += '</div>';

        /* Path */
        html += '<div class="hy-detail-section">';
        html += '<div class="hy-detail-section-title">Path</div>';
        html += '<div class="hy-detail-path">' + escapeHtml(e.path) + '</div>';
        html += '</div>';

        /* Concept Art — show the original 2D art used to generate this 3D model */
        if (e.type === 'file' && isModel(e.ext)) {
            var conceptBase = e.name.replace(/\.[^.]+$/, '').replace(/_1$/, '').replace(/_\d{5}_?$/, '');
            var conceptUrl = '/api/pipeline/concepts/find-art?name=' + encodeURIComponent(conceptBase);
            html += '<hr class="hy-detail-divider">';
            html += '<div class="hy-detail-section">';
            html += '<div class="hy-detail-section-title">Concept Art</div>';
            html += '<div class="hy-concept-art-wrapper" title="Click for full size">';
            html += '<img class="hy-concept-art-img" src="' + conceptUrl + '" alt="' + escapeHtml(conceptBase) + '" data-concept-name="' + escapeHtml(conceptBase) + '" onerror="this.parentNode.innerHTML=\'<div class=hy-concept-art-none>No concept art found for ' + escapeHtml(conceptBase) + '</div>\'" />';
            html += '</div>';
            html += '</div>';
        }

        /* Related Files — show sibling files with same base name */
        if (e.type === 'file') {
            var related = getRelatedFiles(e);
            if (related.length > 0) {
                html += '<hr class="hy-detail-divider">';
                html += '<div class="hy-detail-section">';
                html += '<div class="hy-detail-section-title">Related Files (' + related.length + ')</div>';
                var totalRelatedSize = 0;
                for (var ri = 0; ri < related.length; ri++) {
                    var rf = related[ri];
                    if (rf.size) totalRelatedSize += rf.size;
                    var rfIcon = getFileIcon(rf);
                    var rfColor = isModel(rf.ext) ? '#00d4ff' : isImage(rf.ext) ? '#a78bfa' : '#e0dcd0';
                    html += '<div class="hy-related-item" data-related-path="' + escapeHtml(rf.path) + '" title="' + escapeHtml(rf.path) + '">';
                    html += '<span class="hy-related-item-icon">' + rfIcon + '</span>';
                    html += '<span class="hy-related-item-name" style="color:' + rfColor + ';">' + escapeHtml(rf.name) + '</span>';
                    html += '<span class="hy-related-item-size">' + formatSize(rf.size) + '</span>';
                    html += '</div>';
                }
                html += '<div class="hy-detail-row" style="margin-top:6px;"><span class="hy-detail-label">Total Related</span><span class="hy-detail-value">' + formatSize(totalRelatedSize) + '</span></div>';
                html += '</div>';
            }
        }

        /* View Options — only for previewable 3D models */
        if (e.type === 'file' && isPreviewable(e.ext)) {
            html += '<hr class="hy-detail-divider">';
            html += '<div class="hy-detail-section">';
            html += '<div class="hy-detail-section-title">View Options</div>';
            html += '<div class="hy-view-opts">';
            html += renderViewToggle('showTextures', 'Show Textures', 'Display embedded textures & materials');
            html += renderViewToggle('wireframe', 'Wireframe', 'Overlay wireframe on model');
            html += renderViewToggle('showGrid', 'Show Grid', 'Toggle ground grid');
            html += renderViewToggle('autoRotate', 'Auto-Rotate', 'Slowly spin the model');
            html += renderViewToggle('matcap', 'Clay / Matcap', 'Override with neutral clay material');
            html += '</div>';
            html += '</div>';
        }

        /* Flags — model files only */
        if (e.type === 'file' && isModel(e.ext)) {
            var fl = getFlags(e.path);
            html += '<hr class="hy-detail-divider">';
            html += '<div class="hy-detail-section">';
            html += '<div class="hy-detail-section-title">Flags</div>';
            html += '<div class="hy-flag-row">';
            html += '<button class="hy-flag-btn polish-btn' + (fl.polish ? ' active' : '') + '" data-action="flag-polish"><span class="hy-flag-icon">+</span> Needs Polish</button>';
            html += '<button class="hy-flag-btn starred-btn' + (fl.starred ? ' active' : '') + '" data-action="flag-starred"><span class="hy-flag-icon">\u2605</span> Starred</button>';
            html += '</div>';

            /* Games — own tags (removable) + tags inherited from the concept art */
            var ownGames = fl.games || [];
            var ct = getConceptTagsFor(e.name);
            var inheritedGames = ((ct && ct.games) || []).filter(function(g) { return ownGames.indexOf(g) === -1; });
            html += '<div class="hy-detail-section-title" style="margin-top:12px;">Games</div>';
            html += '<div class="hy-game-tags">';
            for (var og = 0; og < ownGames.length; og++) {
                html += '<span class="hy-game-tag">' + escapeHtml(gameLabel(ownGames[og])) +
                    '<span class="hy-game-tag-x" data-remove-game="' + escapeHtml(ownGames[og]) + '" title="Remove tag">\u2715</span></span>';
            }
            for (var ig = 0; ig < inheritedGames.length; ig++) {
                html += '<span class="hy-game-tag inherited" title="Tagged on the concept art">' + escapeHtml(gameLabel(inheritedGames[ig])) + ' \u00B7 concept</span>';
            }
            if (!ownGames.length && !inheritedGames.length) html += '<span class="hy-game-tag-empty">Not tagged \u2014 library only</span>';
            html += '</div>';
            html += renderGameSelect('hy-add-game', '+ Add to game\u2026', ownGames.concat(inheritedGames));
            html += '</div>';
        }

        html += '<hr class="hy-detail-divider">';

        /* Actions */
        html += '<div class="hy-detail-section">';
        html += '<div class="hy-detail-section-title">Actions</div>';
        html += '<div class="hy-actions">';

        /* Reveal in Explorer */
        html += '<button class="hy-action-btn" data-action="reveal"><span class="hy-action-btn-icon">\uD83D\uDCC2</span>Reveal in Explorer</button>';

        /* Copy path */
        html += '<button class="hy-action-btn" data-action="copy-path"><span class="hy-action-btn-icon">\uD83D\uDCCE</span>Copy Path</button>';

        /* Model-specific actions */
        if (e.type === 'file' && isModel(e.ext)) {
            html += '<hr class="hy-detail-divider">';
            html += '<button class="hy-action-btn approve-btn" data-action="approve"><span class="hy-action-btn-icon">\u2705</span>Approve to Shared Assets</button>';
        }

        /* Directory-specific actions */
        if (e.type === 'dir') {
            html += '<hr class="hy-detail-divider">';
            var dirModels = treeCache[e.path] ? treeCache[e.path].filter(function(x) { return x.type === 'file' && isModel(x.ext); }) : [];
            if (dirModels.length > 0) {
                html += '<button class="hy-action-btn approve-btn" data-action="approve-all"><span class="hy-action-btn-icon">\u2705</span>Approve All Models (' + dirModels.length + ')</button>';
            }
            html += '<button class="hy-action-btn generate-btn" data-action="generate-folder"><span class="hy-action-btn-icon">\u2728</span>Generate Models (Folder)</button>';
        }

        /* Generate single */
        if (e.type === 'file') {
            html += '<button class="hy-action-btn generate-btn" data-action="generate-single"><span class="hy-action-btn-icon">\u2728</span>Generate Model</button>';
        }

        /* Delete — only for items within assets/ */
        if (isDeletablePath(e.path)) {
            html += '<hr class="hy-detail-divider">';
            html += '<button class="hy-action-btn delete-btn" data-action="delete"><span class="hy-action-btn-icon">\uD83D\uDDD1</span>Delete' + (e.type === 'dir' ? ' Folder' : '') + '</button>';
        }

        html += '</div>';
        html += '</div>';
        html += '</div>';

        return html;
    }

    /* ============================================================
       EVENT BINDING — split by pane for targeted updates
       ============================================================ */
    function bindToolbarEvents() {
        var rebuildBtn = document.getElementById('hy-btn-rebuild');
        if (rebuildBtn) rebuildBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            rebuildIndex();
        });

        // Toggle folder tree panel
        var toggleTreeBtn = document.getElementById('hy-btn-toggle-tree');
        if (toggleTreeBtn) toggleTreeBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            var pane = document.getElementById('hy-tree-pane');
            var resizer = document.getElementById('hy-resizer');
            if (pane) {
                pane.classList.toggle('collapsed');
                if (resizer) resizer.style.display = pane.classList.contains('collapsed') ? 'none' : '';
            }
        });

        var refreshBtn = document.getElementById('hy-btn-refresh');
        if (refreshBtn) refreshBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            if (collection) {
                fetchFlags().then(refreshCollection);
                return;
            }
            // Preserve expandedDirs so open folders stay open after refresh
            var savedExpanded = Object.keys(expandedDirs).filter(function(k) { return expandedDirs[k]; });
            treeCache = {};
            loadingDirs = {};
            // Reload root, then re-expand all previously open directories
            loadDirectory('').then(function() {
                if (savedExpanded.length === 0) { updateTree(); return; }
                // Sort by depth so parents load before children
                savedExpanded.sort(function(a, b) { return a.split('/').length - b.split('/').length; });
                var chain = Promise.resolve();
                savedExpanded.forEach(function(dir) {
                    chain = chain.then(function() {
                        expandedDirs[dir] = true;
                        return loadDirectory(dir);
                    });
                });
                chain.then(function() { updateTree(); });
            });
        });

        // Dev shortcut
        var devBtn = document.getElementById('hy-btn-dev');
        if (devBtn) devBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            navigateToPath(DEV_PATH, 'project');
        });

        // Prod shortcut
        var prodBtn = document.getElementById('hy-btn-prod');
        if (prodBtn) prodBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            navigateToPath(PROD_PATH, 'project');
        });

        // Output shortcut (ComfyUI) — auto-filter to GLB + sort by date
        var outputBtn = document.getElementById('hy-btn-output');
        if (outputBtn) outputBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            treeTypeFilter = '.glb';
            treeSortMode = 'date';
            updateFilterBar();
            navigateToPath(COMFYUI_OUTPUT_PATH, 'comfyui');
        });

        // Character Sheet shortcut (Z:\Development\Character Sheet)
        var charSheetBtn = document.getElementById('hy-btn-charsheet');
        if (charSheetBtn) charSheetBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            navigateToPath(CHARACTER_SHEET_PATH, 'development');
        });

        // Concepts output shortcut (pipeline/concepts/output)
        var conceptsBtn = document.getElementById('hy-btn-concepts');
        if (conceptsBtn) conceptsBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            navigateToPath(CONCEPTS_UNAPPROVED_PATH, 'project');
        });

        // Pre-render shortcut (pipeline/concepts/pre-render)
        var prerenderBtn = document.getElementById('hy-btn-prerender');
        if (prerenderBtn) prerenderBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            navigateToPath(CONCEPTS_APPROVED_PATH, 'project');
        });

        // Game shortcuts dropdown toggle
        var gameDropBtn = document.getElementById('hy-game-dropdown-btn');
        var gameMenu = document.getElementById('hy-game-menu');
        if (gameDropBtn && gameMenu) {
            gameDropBtn.addEventListener('click', function(ev) {
                ev.stopPropagation();
                toggleDropdown(gameMenu);
            });
        }

        // Game dropdown items — open a game collection, untagged list, or go back to folders
        if (gameMenu) {
            var gameItems = gameMenu.querySelectorAll('[data-collection]');
            for (var i = 0; i < gameItems.length; i++) {
                (function(item) {
                    item.addEventListener('click', function(ev) {
                        ev.stopPropagation();
                        var kind = this.getAttribute('data-collection');
                        closeAllDropdowns();
                        if (kind === 'exit') exitCollection();
                        else if (kind === 'untagged') openCollection('untagged', null, 'Untagged');
                        else openCollection('game', this.getAttribute('data-game-id'), this.getAttribute('data-game-name'));
                    });
                })(gameItems[i]);
            }
        }

        var highlightsBtn = document.getElementById('hy-btn-highlights');
        if (highlightsBtn) highlightsBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            if (collection && collection.type === 'highlights') exitCollection();
            else openCollection('highlights', null, 'Highlights');
        });

        // Search
        var searchEl = document.getElementById('hy-tree-search');
        if (searchEl) {
            searchEl.addEventListener('input', function() {
                treeSearchQuery = this.value;
                updateTree();
                // Re-focus search after tree update
                var newSearch = document.getElementById('hy-tree-search');
                if (newSearch) {
                    newSearch.focus();
                    newSearch.setSelectionRange(newSearch.value.length, newSearch.value.length);
                }
            });
        }
    }

    function bindTreeHeaderEvents() {
        if (!treeHeaderEl) return;

        var rootMenu = document.getElementById('hy-root-menu');
        treeHeaderEl.addEventListener('click', function(ev) {
            ev.stopPropagation();
            if (ev.target.closest('#hy-collection-exit')) {
                exitCollection();
                return;
            }
            /* Favorites filter toggle */
            if (ev.target.id === 'hy-fav-filter' || ev.target.closest('#hy-fav-filter')) {
                showFavoritesOnly = !showFavoritesOnly;
                updateTree();
                /* Re-render header to update button state */
                if (treeHeaderEl) treeHeaderEl.innerHTML = renderTreeHeaderHTML();
                bindTreeHeaderEvents();
                return;
            }
            var sortBtn = ev.target.closest('.hy-tree-sort-btn');
            if (sortBtn) {
                var mode = sortBtn.getAttribute('data-sort');
                if (mode && mode !== treeSortMode) {
                    treeSortMode = mode;
                    updateTree();
                }
                return;
            }
            if (rootMenu) toggleDropdown(rootMenu);
        });

        if (rootMenu) {
            // Root selection items
            var rootItems = rootMenu.querySelectorAll('[data-root]');
            for (var i = 0; i < rootItems.length; i++) {
                (function(item) {
                    item.addEventListener('click', function(ev) {
                        ev.stopPropagation();
                        var root = this.getAttribute('data-root');
                        closeAllDropdowns();
                        switchRoot(root);
                    });
                })(rootItems[i]);
            }

            // Navigation items
            var navItems = rootMenu.querySelectorAll('[data-nav]');
            for (var j = 0; j < navItems.length; j++) {
                (function(item) {
                    item.addEventListener('click', function(ev) {
                        ev.stopPropagation();
                        var nav = this.getAttribute('data-nav');
                        closeAllDropdowns();
                        navigateToPath(nav, 'project');
                    });
                })(navItems[j]);
            }
        }
    }

    function bindTreeEvents() {
        if (!treeScrollEl) return;

        /* Directory clicks — toggle expand/collapse + select (with multi-select) */
        var dirNodes = treeScrollEl.querySelectorAll('[data-dir]');
        for (var i = 0; i < dirNodes.length; i++) {
            (function(node) {
                node.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var dirPath = this.getAttribute('data-dir');
                    var entry = findEntryByPath(dirPath);
                    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
                        handleMultiSelectClick(dirPath, entry, ev);
                        return;
                    }
                    // Normal click — clear multi-select
                    if (getMultiSelectCount() > 0) {
                        selectedPaths = {};
                        updateMultiBar();
                    }
                    lastClickedPath = dirPath;
                    onDirClick(dirPath);
                });
            })(dirNodes[i]);
        }

        /* File clicks — select only (with multi-select / compare tray) */
        var fileNodes = treeScrollEl.querySelectorAll('[data-file]');
        for (var j = 0; j < fileNodes.length; j++) {
            (function(node) {
                node.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var filePath = this.getAttribute('data-file');
                    var entry = findEntryByPath(filePath);
                    // Shift+click on previewable models → add to compare tray
                    if (ev.shiftKey && entry && entry.type === 'file' && isPreviewable(entry.ext)) {
                        toggleCompareTray(filePath, entry);
                        return;
                    }
                    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
                        handleMultiSelectClick(filePath, entry, ev);
                        return;
                    }
                    // Normal click — clear multi-select
                    if (getMultiSelectCount() > 0) {
                        selectedPaths = {};
                        updateMultiBar();
                    }
                    lastClickedPath = filePath;
                    onFileClick(filePath);
                });
            })(fileNodes[j]);
        }

        /* Collection rows (game / highlights view) */
        var collectionNodes = treeScrollEl.querySelectorAll('[data-ckey]');
        for (var ck = 0; ck < collectionNodes.length; ck++) {
            (function(node) {
                node.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    onCollectionItemClick(this.getAttribute('data-ckey'));
                });
            })(collectionNodes[ck]);
        }

        /* Inline star toggle on file items */
        var starBtns = treeScrollEl.querySelectorAll('.hy-tree-star');
        for (var si = 0; si < starBtns.length; si++) {
            (function(star) {
                star.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var starKey = this.getAttribute('data-star-key');
                    if (starKey) {
                        toggleFlagKey(starKey, 'starred');
                        updateTree();
                        if (selectedEntry && starKey === flagKey(selectedEntry.path)) updateDetail();
                    }
                });
            })(starBtns[si]);
        }
    }

    function bindDetailEvents() {
        if (!detailEl) return;

        /* Action buttons (includes flag buttons) */
        var actionBtns = detailEl.querySelectorAll('.hy-action-btn, .hy-flag-btn');
        for (var b = 0; b < actionBtns.length; b++) {
            (function(btn) {
                btn.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var action = this.getAttribute('data-action');
                    if (!selectedEntry && getMultiSelectCount() === 0) return;

                    if (action === 'reveal') {
                        revealInExplorer(selectedEntry.path);
                    } else if (action === 'copy-path') {
                        if (navigator.clipboard) {
                            navigator.clipboard.writeText(selectedEntry.path).then(function() {
                                showToast('Path copied', 'success');
                            }).catch(function() {});
                        }
                    } else if (action === 'approve') {
                        approveAsset(selectedEntry.path);
                    } else if (action === 'approve-all') {
                        approveAllInDir(selectedEntry.path);
                    } else if (action === 'generate-folder') {
                        showToast('Generation queued for: ' + selectedEntry.name, 'info');
                    } else if (action === 'generate-single') {
                        showToast('Generation queued for: ' + selectedEntry.name, 'info');
                    } else if (action === 'flag-polish') {
                        toggleFlag(selectedEntry.path, 'polish');
                        updateDetail();
                        updateTree();
                    } else if (action === 'flag-starred') {
                        toggleFlag(selectedEntry.path, 'starred');
                        updateDetail();
                        updateTree();
                    } else if (action === 'multi-star' || action === 'multi-unstar') {
                        updateFlags(selectedModelKeys(), { starred: action === 'multi-star' });
                        updateTree();
                    } else if (action === 'delete') {
                        confirmDelete([selectedEntry.path]);
                    } else if (action === 'delete-selected') {
                        confirmDelete(Object.keys(selectedPaths));
                    } else if (action === 'clear-selection') {
                        clearMultiSelect();
                    }
                });
            })(actionBtns[b]);
        }

        /* Game tagging — single model */
        var addGameSel = detailEl.querySelector('#hy-add-game');
        if (addGameSel) addGameSel.addEventListener('change', function() {
            if (!this.value || !selectedEntry) return;
            updateFlags([flagKey(selectedEntry.path)], { addGames: [this.value] }).then(updateDetail);
            updateDetail();
        });
        var removeGameBtns = detailEl.querySelectorAll('[data-remove-game]');
        for (var rg = 0; rg < removeGameBtns.length; rg++) {
            (function(btn) {
                btn.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    if (!selectedEntry) return;
                    updateFlags([flagKey(selectedEntry.path)], { removeGames: [this.getAttribute('data-remove-game')] }).then(updateDetail);
                    updateDetail();
                });
            })(removeGameBtns[rg]);
        }

        /* Game tagging — multi-select (bulk) */
        var multiAdd = detailEl.querySelector('#hy-multi-add-game');
        if (multiAdd) multiAdd.addEventListener('change', function() {
            if (!this.value) return;
            var keys = selectedModelKeys();
            var label = gameLabel(this.value);
            updateFlags(keys, { addGames: [this.value] }).then(function() {
                showToast('Tagged ' + keys.length + ' model(s) \u2192 ' + label, 'success');
                updateTree();
            });
            this.value = '';
        });
        var multiRemove = detailEl.querySelector('#hy-multi-remove-game');
        if (multiRemove) multiRemove.addEventListener('change', function() {
            if (!this.value) return;
            var keys = selectedModelKeys();
            var label = gameLabel(this.value);
            updateFlags(keys, { removeGames: [this.value] }).then(function() {
                showToast('Removed ' + label + ' from ' + keys.length + ' model(s)', 'success');
            });
            this.value = '';
        });

        /* View option checkboxes — apply WITHOUT re-render to preserve Three.js */
        var viewCheckboxes = detailEl.querySelectorAll('[data-viewopt]');
        for (var v = 0; v < viewCheckboxes.length; v++) {
            (function(cb) {
                cb.addEventListener('change', function() {
                    var key = this.getAttribute('data-viewopt');
                    viewOpts[key] = this.checked;
                    applyViewOptions();
                });
            })(viewCheckboxes[v]);
        }

        /* Related file clicks — navigate to that file */
        var relatedItems = detailEl.querySelectorAll('[data-related-path]');
        for (var r = 0; r < relatedItems.length; r++) {
            (function(item) {
                item.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var filePath = this.getAttribute('data-related-path');
                    if (filePath) onFileClick(filePath);
                });
            })(relatedItems[r]);
        }

        /* Concept art click → open side-by-side comparison */
        var conceptArt = detailEl.querySelector('.hy-concept-art-wrapper');
        if (conceptArt) {
            conceptArt.addEventListener('click', function(ev) {
                ev.stopPropagation();
                var img = conceptArt.querySelector('.hy-concept-art-img');
                if (!img || !img.naturalWidth) return;
                var conceptName = img.getAttribute('data-concept-name') || '';
                var modelUrl = selectedEntry ? buildFileUrl(selectedEntry.path) : null;
                openComparisonModal(img.src, modelUrl, conceptName);
            });
        }
    }

    /** Side-by-side 2D concept art + interactive 3D model comparison modal */
    function openComparisonModal(conceptSrc, modelUrl, label) {
        var overlay = document.createElement('div');
        overlay.className = 'hy-compare-overlay';
        overlay.innerHTML =
            '<div class="hy-compare-header">' +
                '<div class="hy-compare-title">' + (label || 'Comparison') + '</div>' +
                '<button class="hy-compare-close">ESC to Close</button>' +
            '</div>' +
            '<div class="hy-compare-body">' +
                '<div class="hy-compare-panel">' +
                    '<div class="hy-compare-panel-label">2D Concept</div>' +
                    '<img src="' + conceptSrc + '" alt="Concept Art" />' +
                '</div>' +
                '<div class="hy-compare-panel" id="hy-compare-3d">' +
                    '<div class="hy-compare-panel-label">3D Model</div>' +
                    '<div class="hy-compare-hint">Drag to rotate &middot; Scroll to zoom</div>' +
                '</div>' +
            '</div>';

        document.body.appendChild(overlay);

        // Close handlers
        var closeModal = function() {
            if (cmpAnimId) cancelAnimationFrame(cmpAnimId);
            if (cmpRenderer) { cmpRenderer.dispose(); cmpRenderer = null; }
            if (cmpControls) { cmpControls.dispose(); cmpControls = null; }
            overlay.remove();
        };
        overlay.querySelector('.hy-compare-close').addEventListener('click', closeModal);
        overlay.addEventListener('click', function(e) {
            if (e.target === overlay) closeModal();
        });
        var onKey = function(e) {
            if (e.key === 'Escape') { closeModal(); document.removeEventListener('keydown', onKey); }
        };
        document.addEventListener('keydown', onKey);

        // Build 3D viewer in the right panel
        if (!modelUrl || typeof window.THREE === 'undefined') return;
        var container = document.getElementById('hy-compare-3d');
        if (!container) return;
        var cmpScene, cmpCamera, cmpRenderer, cmpControls, cmpAnimId;

        // Wait a frame for layout
        requestAnimationFrame(function() {
            var T = window.THREE;
            var w = container.clientWidth;
            var h = container.clientHeight;
            if (w < 10 || h < 10) return;

            cmpScene = new T.Scene();
            cmpScene.background = new T.Color(0x2a2a3a);
            cmpCamera = new T.PerspectiveCamera(45, w / h, 0.01, 1000);
            cmpCamera.position.set(0, 1.5, 3);
            cmpRenderer = new T.WebGLRenderer({ antialias: true });
            cmpRenderer.setSize(w, h);
            cmpRenderer.setPixelRatio(window.devicePixelRatio);
            if (cmpRenderer.outputColorSpace !== undefined) cmpRenderer.outputColorSpace = T.SRGBColorSpace;
            else cmpRenderer.outputEncoding = T.sRGBEncoding;
            cmpRenderer.toneMapping = T.ACESFilmicToneMapping;
            cmpRenderer.toneMappingExposure = 1.5;
            container.appendChild(cmpRenderer.domElement);

            cmpControls = new T.OrbitControls(cmpCamera, cmpRenderer.domElement);
            cmpControls.enableDamping = true;
            cmpControls.dampingFactor = 0.08;
            cmpControls.target.set(0, 0.5, 0);

            cmpScene.add(new T.AmbientLight(0xffffff, 0.9));
            var d1 = new T.DirectionalLight(0xffffff, 1.4); d1.position.set(3, 5, 4); cmpScene.add(d1);
            var d2 = new T.DirectionalLight(0xc8c8ff, 0.5); d2.position.set(-3, 2, -4); cmpScene.add(d2);
            var grid = new T.GridHelper(10, 20, 0x4a4a5a, 0x3a3a4a); cmpScene.add(grid);

            var loader = new T.GLTFLoader();
            loader.load(modelUrl, function(gltf) {
                var model = gltf.scene;
                cmpScene.add(model);
                var box = new T.Box3().setFromObject(model);
                var center = box.getCenter(new T.Vector3());
                var size = box.getSize(new T.Vector3());
                var maxDim = Math.max(size.x, size.y, size.z);
                var dist = maxDim * 1.8;
                cmpCamera.position.set(center.x, center.y + maxDim * 0.3, center.z + dist);
                cmpControls.target.copy(center);
                cmpControls.update();
            });

            function animate() {
                cmpAnimId = requestAnimationFrame(animate);
                cmpControls.update();
                cmpRenderer.render(cmpScene, cmpCamera);
            }
            animate();
        });
    }

    /* ============================================================
       THREE.JS VIEWER
       ============================================================ */
    function initThreeViewer(entry) {
        var modelUrl = buildFileUrl(entry.path);
        if (modelUrl === currentModelUrl) return;
        currentModelUrl = modelUrl;

        // Track textured/untextured variant paths
        texturedModelUrl = modelUrl;
        var variantPath = getUntexturedVariantPath(entry);
        untexturedVariantUrl = variantPath ? buildFileUrl(variantPath) : null;
        activeModelUrl = viewOpts.showTextures ? texturedModelUrl : (untexturedVariantUrl || texturedModelUrl);

        disposeThree();

        var container = document.getElementById('hy-three-container');
        if (!container) return;

        if (typeof window.THREE === 'undefined') {
            loadThreeJS(function() { buildScene(container, activeModelUrl); });
        } else {
            buildScene(container, activeModelUrl);
        }
    }

    function loadThreeJS(callback) {
        var base = 'https://cdn.jsdelivr.net/npm/three@0.137.0/';
        var script1 = document.createElement('script');
        script1.src = base + 'build/three.min.js';
        script1.onload = function() {
            var script2 = document.createElement('script');
            script2.src = base + 'examples/js/controls/OrbitControls.js';
            script2.onload = function() {
                var script3 = document.createElement('script');
                script3.src = base + 'examples/js/loaders/GLTFLoader.js';
                script3.onload = callback;
                document.head.appendChild(script3);
            };
            document.head.appendChild(script2);
        };
        document.head.appendChild(script1);
    }

    function buildScene(container, modelUrl) {
        var THREE = window.THREE;
        var w = container.clientWidth;
        var h = container.clientHeight;

        threeScene = new THREE.Scene();
        threeScene.background = new THREE.Color(0x2a2a3a);

        threeCamera = new THREE.PerspectiveCamera(45, w / h, 0.01, 1000);
        threeCamera.position.set(0, 1.5, 3);

        threeRenderer = new THREE.WebGLRenderer({ antialias: true });
        threeRenderer.setSize(w, h);
        threeRenderer.setPixelRatio(window.devicePixelRatio);
        if (threeRenderer.outputColorSpace !== undefined) {
            threeRenderer.outputColorSpace = THREE.SRGBColorSpace;
        } else {
            threeRenderer.outputEncoding = THREE.sRGBEncoding;
        }
        threeRenderer.toneMapping = THREE.ACESFilmicToneMapping;
        threeRenderer.toneMappingExposure = 1.5;
        container.appendChild(threeRenderer.domElement);

        threeControls = new THREE.OrbitControls(threeCamera, threeRenderer.domElement);
        threeControls.enableDamping = true;
        threeControls.dampingFactor = 0.08;
        threeControls.target.set(0, 0.5, 0);

        // Lighting — brighter to match Blender-style viewport
        threeScene.add(new THREE.AmbientLight(0xffffff, 0.9));
        var dir1 = new THREE.DirectionalLight(0xffffff, 1.4);
        dir1.position.set(3, 5, 4);
        threeScene.add(dir1);
        var dir2 = new THREE.DirectionalLight(0xc8c8ff, 0.5);
        dir2.position.set(-3, 2, -4);
        threeScene.add(dir2);

        // Grid — lighter lines on mid-grey background
        gridHelper = new THREE.GridHelper(10, 20, 0x4a4a5a, 0x3a3a4a);
        gridHelper.visible = viewOpts.showGrid;
        threeScene.add(gridHelper);

        // Auto-rotate
        threeControls.autoRotate = viewOpts.autoRotate;
        threeControls.autoRotateSpeed = 2.0;

        // Load model
        var loader = new THREE.GLTFLoader();
        loader.load(modelUrl, function(gltf) {
            loadedModel = gltf.scene;
            threeScene.add(loadedModel);

            loadedModel.traverse(function(obj) {
                if (obj.isMesh && obj.material) {
                    obj.userData._origMaterial = obj.material;
                }
            });

            var box = new THREE.Box3().setFromObject(loadedModel);
            var center = box.getCenter(new THREE.Vector3());
            var size = box.getSize(new THREE.Vector3());
            var maxDim = Math.max(size.x, size.y, size.z);

            // Check for saved camera position
            var saved = cameraMemory[modelUrl];
            if (saved) {
                threeCamera.position.set(saved.pos.x, saved.pos.y, saved.pos.z);
                threeControls.target.set(saved.target.x, saved.target.y, saved.target.z);
            } else {
                // Front-left view (camera on right), zoomed out
                var dist = maxDim * 3.0;
                threeCamera.position.set(
                    center.x + dist * 0.25,     // offset right (view front-left)
                    center.y + dist * 0.3,     // slightly above
                    center.z + dist * 0.85     // in front
                );
                threeControls.target.copy(center);
            }
            threeControls.update();

            applyViewOptions();

            // Compute geometry stats
            var stats = { triangles: 0, vertices: 0, meshes: 0 };
            loadedModel.traverse(function(obj) {
                if (obj.isMesh && obj.geometry) {
                    stats.meshes++;
                    var geo = obj.geometry;
                    if (geo.index) {
                        stats.triangles += geo.index.count / 3;
                    } else if (geo.attributes.position) {
                        stats.triangles += geo.attributes.position.count / 3;
                    }
                    if (geo.attributes.position) {
                        stats.vertices += geo.attributes.position.count;
                    }
                }
            });
            modelStats = stats;
            updateDetail();

            var loading = document.getElementById('hy-viewer-loading');
            if (loading) loading.style.display = 'none';
        }, undefined, function(err) {
            console.error('[HunyuanTab] Model load error:', err);
            var loading = document.getElementById('hy-viewer-loading');
            if (loading) {
                loading.querySelector('.hy-viewer-loading-text').textContent = 'Failed to load model';
                loading.querySelector('.hy-viewer-loading-sub').textContent = String(err);
            }
        });

        function animate() {
            threeAnimId = requestAnimationFrame(animate);
            threeControls.update();
            threeRenderer.render(threeScene, threeCamera);
        }
        animate();

        var resizeObs = new ResizeObserver(function() {
            var nw = container.clientWidth;
            var nh = container.clientHeight;
            if (nw > 0 && nh > 0 && threeRenderer) {
                threeCamera.aspect = nw / nh;
                threeCamera.updateProjectionMatrix();
                threeRenderer.setSize(nw, nh);
            }
        });
        resizeObs.observe(container);
    }

    function disposeThree() {
        // Save camera position for this model before disposing
        if (currentModelUrl && threeCamera && threeControls) {
            cameraMemory[currentModelUrl] = {
                pos: { x: threeCamera.position.x, y: threeCamera.position.y, z: threeCamera.position.z },
                target: { x: threeControls.target.x, y: threeControls.target.y, z: threeControls.target.z }
            };
        }
        if (threeAnimId) { cancelAnimationFrame(threeAnimId); threeAnimId = null; }
        if (threeRenderer) {
            threeRenderer.dispose();
            var canvas = threeRenderer.domElement;
            if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
            threeRenderer = null;
        }
        if (threeScene) {
            threeScene.traverse(function(obj) {
                if (obj.geometry) obj.geometry.dispose();
                if (obj.material) {
                    if (Array.isArray(obj.material)) {
                        obj.material.forEach(function(m) { m.dispose(); });
                    } else {
                        obj.material.dispose();
                    }
                }
            });
            threeScene = null;
        }
        threeCamera = null;
        threeControls = null;
        currentModelUrl = null;
        loadedModel = null;
        modelStats = null;
        gridHelper = null;
    }

    /* ============================================================
       COMPARE TRAY — Shift+click to add models for comparison
       ============================================================ */
    function toggleCompareTray(filePath, entry) {
        var idx = -1;
        for (var i = 0; i < compareTray.length; i++) {
            if (compareTray[i].path === filePath) { idx = i; break; }
        }
        if (idx !== -1) {
            compareTray.splice(idx, 1);
        } else {
            compareTray.push({ path: filePath, name: entry.name, entry: entry });
        }
        updateCompareTrayUI();
        updateTreeHighlight();
    }

    function clearCompareTray() {
        compareTray = [];
        updateCompareTrayUI();
        updateTreeHighlight();
    }

    function updateCompareTrayUI() {
        var existing = document.getElementById('hy-compare-tray');
        if (compareTray.length === 0) {
            if (existing) existing.remove();
            return;
        }

        if (!existing) {
            existing = document.createElement('div');
            existing.id = 'hy-compare-tray';
            existing.className = 'hy-compare-tray';
            var viewerPane = document.getElementById('hy-viewer-el');
            if (viewerPane) viewerPane.appendChild(existing);
        }

        var html = '<div class="hy-compare-header">';
        html += '<span class="hy-compare-label">Compare (' + compareTray.length + ')</span>';
        html += '<button class="hy-compare-clear" id="hy-compare-clear-btn">\u2715 Clear</button>';
        html += '</div>';
        html += '<div class="hy-compare-items">';
        for (var i = 0; i < compareTray.length; i++) {
            var item = compareTray[i];
            var thumbUrl = buildFileUrl(item.path + '.png');
            var isActive = selectedFilePath === item.path;
            html += '<div class="hy-compare-item' + (isActive ? ' active' : '') + '" data-compare-path="' + escapeHtml(item.path) + '" title="' + escapeHtml(item.name) + '">';
            html += '<img class="hy-compare-thumb" src="' + thumbUrl + '" onerror="this.style.display=\'none\';this.nextSibling.style.display=\'flex\'">';
            html += '<div class="hy-compare-fallback" style="display:none">\uD83D\uDDBC</div>';
            html += '<div class="hy-compare-name">' + escapeHtml(item.name.replace(/\.[^.]+$/, '')) + '</div>';
            html += '<button class="hy-compare-remove" data-compare-remove="' + escapeHtml(item.path) + '">\u2715</button>';
            html += '</div>';
        }
        html += '</div>';
        existing.innerHTML = html;

        // Bind events
        var clearBtn = document.getElementById('hy-compare-clear-btn');
        if (clearBtn) clearBtn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            clearCompareTray();
        });

        var items = existing.querySelectorAll('[data-compare-path]');
        for (var j = 0; j < items.length; j++) {
            (function(el) {
                el.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    if (ev.target.closest('[data-compare-remove]')) return;
                    var path = this.getAttribute('data-compare-path');
                    onFileClick(path);
                    updateCompareTrayUI();
                });
            })(items[j]);
        }

        var removeBtns = existing.querySelectorAll('[data-compare-remove]');
        for (var k = 0; k < removeBtns.length; k++) {
            (function(btn) {
                btn.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var path = this.getAttribute('data-compare-remove');
                    var entry = findEntryByPath(path);
                    if (entry) toggleCompareTray(path, entry);
                });
            })(removeBtns[k]);
        }
    }

    /* ============================================================
       INIT — Build skeleton once, then targeted updates
       ============================================================ */
    function init() {
        rootEl = document.getElementById(ROOT_ID);
        if (!rootEl) return;

        injectStyles();

        // Build the stable skeleton — pane containers persist across updates
        rootEl.innerHTML =
            '<div id="hunyuan-browser">' +
                '<div id="hy-toolbar-container"></div>' +
                '<div class="hy-panes">' +
                    '<div class="hy-tree-pane" id="hy-tree-pane">' +
                        '<div class="hy-tree-header" id="hy-tree-header-el"></div>' +
                        '<div class="hy-filter-bar" id="hy-filter-bar"></div>' +
                        '<div class="hy-tree-scroll" id="hy-tree-scroll"></div>' +
                    '</div>' +
                    '<div class="hy-resizer" id="hy-resizer"></div>' +
                    '<div class="hy-viewer" id="hy-viewer-el"></div>' +
                    '<div class="hy-detail" id="hy-detail-el"></div>' +
                '</div>' +
            '</div>';

        // Cache stable DOM references
        toolbarEl = document.getElementById('hy-toolbar-container');
        treeHeaderEl = document.getElementById('hy-tree-header-el');
        treeScrollEl = document.getElementById('hy-tree-scroll');
        viewerEl = document.getElementById('hy-viewer-el');
        detailEl = document.getElementById('hy-detail-el');

        skeletonBuilt = true;

        // --- Resizer drag logic ---
        var treePaneEl = document.getElementById('hy-tree-pane');
        var resizerEl = document.getElementById('hy-resizer');
        if (resizerEl && treePaneEl) {
            var dragging = false;
            var startX = 0;
            var startW = 0;
            resizerEl.addEventListener('mousedown', function(e) {
                e.preventDefault();
                dragging = true;
                startX = e.clientX;
                startW = treePaneEl.offsetWidth;
                resizerEl.classList.add('dragging');
                // Disable transition during drag
                treePaneEl.style.transition = 'none';
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
            });
            document.addEventListener('mousemove', function(e) {
                if (!dragging) return;
                var newW = startW + (e.clientX - startX);
                if (newW < 150) newW = 150;
                if (newW > 600) newW = 600;
                treePaneEl.style.width = newW + 'px';
            });
            document.addEventListener('mouseup', function() {
                if (!dragging) return;
                dragging = false;
                resizerEl.classList.remove('dragging');
                treePaneEl.style.transition = '';
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            });
        }

        // Load game list for shortcuts dropdown, then disk-stored flags + per-game counts
        loadGames();
        loadModelFlags().then(function() {
            updateTree();
            loadCollectionCounts();
        });

        // Initial toolbar render
        updateToolbar();
        updateTreeHeader();
        updateFilterBar();
        updateViewer();
        updateDetail();

        // Load root directory, then auto-expand assets/models/hunyuan
        loadDirectory('').then(function() {
            expandedDirs['assets'] = true;
            return loadDirectory('assets');
        }).then(function() {
            expandedDirs['assets/models'] = true;
            return loadDirectory('assets/models');
        }).then(function() {
            expandedDirs['assets/models/hunyuan'] = true;
            return loadDirectory('assets/models/hunyuan');
        }).then(function() {
            updateTree();
        }).catch(function() {
            updateTree();
        });

        // Close all dropdowns when clicking outside
        document.addEventListener('click', function(ev) {
            if (!ev.target.closest('.hy-dropdown') && !ev.target.closest('.hy-tree-header')) {
                closeAllDropdowns();
            }
        });
    }

    return { init: init };
})();
