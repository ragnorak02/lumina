/* ============================================================
   hunyuan-tab.js — Hunyuan 3D asset browser for LUMINA

   Layout (all inside one root element, .hy-app, so the Pipeline
   tab can borrow it for its "Generated" view):
     toolbar card  location · collections · filter · queue · overflow menu
     tree card     lazy folder tree (/api/browse), resizable
     center card   three.js viewer (r137) or thumbnail grid
     detail pane   .l-card sections: info, view options, games,
                   concept art, related files, actions

   Data: /api/browse, /api/browse-file, /api/models/*, /api/assets/*,
         /api/pipeline/generate*, /api/open-path
   ============================================================ */

var HunyuanTab = (function () {
    'use strict';

    var L = window.Lumina;
    var esc = L.esc;

    /* ---- Constants ---- */
    var PATHS = {
        hunyuan: 'assets/models/hunyuan',
        dev: 'assets/models/hunyuan/dev',
        prod: 'assets/models/hunyuan/prod',
        output: 'output',
        charSheet: 'Character Sheet',
        unapproved: 'pipeline/concepts/unapproved',
        approved: 'pipeline/concepts/approved',
        shared: 'shared_assets'
    };
    var ROOTS = {
        project: 'Lumina project',
        development: 'Development',
        comfyui: 'ComfyUI-Hunyuan'
    };
    var ROOT_SHORT = { project: 'Lumina', development: 'Dev', comfyui: 'ComfyUI' };
    var LOCATIONS = [
        { id: 'root:project', group: 'Roots', label: 'Lumina project', root: 'project', path: '' },
        { id: 'root:development', group: 'Roots', label: 'Development folder', root: 'development', path: '' },
        { id: 'root:comfyui', group: 'Roots', label: 'ComfyUI-Hunyuan', root: 'comfyui', path: '' },
        { id: 'hunyuan', group: 'Models', label: 'Hunyuan models', root: 'project', path: PATHS.hunyuan },
        { id: 'dev', group: 'Models', label: 'Models — dev', root: 'project', path: PATHS.dev },
        { id: 'prod', group: 'Models', label: 'Models — prod', root: 'project', path: PATHS.prod },
        { id: 'output', group: 'Models', label: 'ComfyUI output (newest GLB)', root: 'comfyui', path: PATHS.output, filter: '.glb', sort: 'date' },
        { id: 'shared', group: 'Models', label: 'Shared assets', root: 'project', path: PATHS.shared },
        { id: 'charsheet', group: 'Concept art', label: 'Character art', root: 'development', path: PATHS.charSheet },
        { id: 'unapproved', group: 'Concept art', label: 'Concepts — unapproved', root: 'project', path: PATHS.unapproved },
        { id: 'approved', group: 'Concept art', label: 'Concepts — approved (ready for 3D)', root: 'project', path: PATHS.approved }
    ];
    var TYPE_FILTERS = [
        ['all', 'All types'], ['models', 'All models'], ['images', 'All images'],
        ['.glb', 'GLB'], ['.gltf', 'GLTF'], ['.obj', 'OBJ'], ['.fbx', 'FBX'], ['.blend', 'Blend'],
        ['.png', 'PNG'], ['.jpg', 'JPG'], ['.mtl', 'MTL']
    ];
    var MODEL_EXTS = ['.glb', '.gltf', '.fbx', '.obj', '.blend'];
    var IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'];
    var PREVIEWABLE_EXTS = ['.glb', '.gltf'];
    var UNTEXTURED_VARIANT_RE = /_0000\d+_?$/;
    var LS_WIDTH = 'lumina-hy-tree-width';
    var LS_PREFS = 'lumina-hy-prefs';
    var DEFAULT_FACE_PRESETS = { npc: 20000, player: 85000 };

    function isModel(ext) { return MODEL_EXTS.indexOf(ext) !== -1; }
    function isImage(ext) { return IMAGE_EXTS.indexOf(ext) !== -1; }
    function isPreviewable(ext) { return PREVIEWABLE_EXTS.indexOf(ext) !== -1; }
    function baseName(name) { return String(name || '').replace(/\.[^.]+$/, ''); }
    function isUntexturedVariant(name) { return UNTEXTURED_VARIANT_RE.test(baseName(name)); }
    function parentOf(p) { var i = p.lastIndexOf('/'); return i === -1 ? '' : p.slice(0, i); }

    /* ---- State ---- */
    var root = null;               // .hy-app
    var els = {};
    var navRoot = 'project';
    var treeCache = {};            // dir -> [entry]   (entries carry .root)
    var dirErrors = {};
    var expanded = {};
    var loadingDirs = {};
    var selected = null;           // entry { name, type, path, ext, size, mtime, root }
    var multi = {};                // path -> entry
    var lastClicked = null;
    var search = '';
    var sortMode = 'name';
    var favOnly = false;
    var typeFilter = 'all';
    var viewMode = 'viewer';       // viewer | grid
    var gridDir = PATHS.hunyuan;
    var treeCollapsed = false;
    var gamesList = [];
    var modelFlags = {};
    var conceptTags = {};
    var collection = null;         // { type: 'game'|'highlights'|'untagged', id, label }
    var collectionItems = [];
    var collectionCounts = {};
    var collectionLoading = false;
    var savedNavRoot = null;
    var compareTray = [];
    var visible = false;
    var hostTab = 'hunyuan';
    var queue = { running: 0, pending: 0, offline: false, checked: false };
    var stopQueuePoll = null;
    var facePresets = null;

    /* ---- three.js state ---- */
    var three = {
        T: null, scene: null, camera: null, renderer: null, controls: null, grid: null,
        model: null, url: null, texturedUrl: null, untexturedUrl: null, activeUrl: null,
        stats: null, raf: null, ro: null, token: 0, entryKey: null
    };
    var cameraMemory = {};
    var viewOpts = { showTextures: true, wireframe: false, showGrid: true, autoRotate: false, matcap: false };

    /* ============================================================
       HELPERS
       ============================================================ */
    function rootOf(entry) { return (entry && entry.root) || navRoot; }
    function keyOf(entry) { return rootOf(entry) + ':' + entry.path; }
    function flagsOf(entry) { return modelFlags[keyOf(entry)] || {}; }
    function fileUrl(path, rootKey) {
        rootKey = rootKey || navRoot;
        if (rootKey === 'project') return '/' + path.split('/').map(encodeURIComponent).join('/');
        return '/api/browse-file?root=' + encodeURIComponent(rootKey) + '&path=' + encodeURIComponent(path);
    }
    function entryUrl(entry) { return fileUrl(entry.path, rootOf(entry)); }
    function fmtDateShort(iso) {
        if (!iso) return '';
        var d = new Date(iso), now = new Date();
        if (d.toDateString() === now.toDateString()) return L.fmt.time(d);
        if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
        return d.toLocaleDateString([], { month: 'short', year: '2-digit' });
    }
    function fmtNum(n) { return n === null || n === undefined ? '—' : Math.round(n).toLocaleString(); }
    function conceptTagsFor(fileName) {
        var b = baseName(fileName).toLowerCase();
        return conceptTags[b] || conceptTags[b.replace(/_\d+$/, '')] || null;
    }
    function gameLabel(id) {
        for (var i = 0; i < gamesList.length; i++) if (gamesList[i].id === id) return gamesList[i].name;
        return id;
    }
    function fileIcon(entry, size) {
        size = size || 16;
        if (entry.type === 'dir') return L.icon('folder', size);
        if (isModel(entry.ext)) return L.icon('cube', size);
        if (isImage(entry.ext)) return L.icon('camera', size);
        return L.icon('code', size);
    }
    function kindClass(entry) {
        if (entry.type === 'dir') return 'is-dir';
        if (isModel(entry.ext)) return 'is-model';
        if (isImage(entry.ext)) return 'is-image';
        return 'is-file';
    }
    function isDeletable(entry) {
        var p = entry && entry.path;
        return !!p && (p.indexOf('assets/') === 0 || p.indexOf('output/') === 0);
    }
    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
        return new Promise(function (resolve, reject) {
            var ta = document.createElement('textarea');
            ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.select();
            var ok = false;
            try { ok = document.execCommand('copy'); } catch (e) {}
            document.body.removeChild(ta);
            if (ok) resolve(); else reject(new Error('copy failed'));
        });
    }
    function loadPrefs() {
        try {
            var p = JSON.parse(localStorage.getItem(LS_PREFS) || '{}');
            if (p.viewMode === 'grid' || p.viewMode === 'viewer') viewMode = p.viewMode;
            if (typeof p.treeCollapsed === 'boolean') treeCollapsed = p.treeCollapsed;
            if (p.viewOpts) for (var k in viewOpts) if (typeof p.viewOpts[k] === 'boolean') viewOpts[k] = p.viewOpts[k];
        } catch (e) {}
    }
    function savePrefs() {
        try { localStorage.setItem(LS_PREFS, JSON.stringify({ viewMode: viewMode, treeCollapsed: treeCollapsed, viewOpts: viewOpts })); } catch (e) {}
    }
    function q(sel) { return root.querySelector(sel); }

    /* Entries visible under the current filters (files only; dirs always pass) */
    function passesFilters(e) {
        if (e.type === 'dir') return true;
        if (isUntexturedVariant(e.name)) return false;
        if (search && e.name.toLowerCase().indexOf(search.toLowerCase()) === -1) return false;
        if (typeFilter === 'models' && !isModel(e.ext)) return false;
        if (typeFilter === 'images' && !isImage(e.ext)) return false;
        if (typeFilter.charAt(0) === '.' && e.ext !== typeFilter && !(typeFilter === '.jpg' && e.ext === '.jpeg')) return false;
        if (favOnly && !flagsOf(e).starred) return false;
        return true;
    }
    function sortEntries(entries) {
        return entries.slice().sort(function (a, b) {
            if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
            if (sortMode === 'date' && (a.mtime || '') !== (b.mtime || '')) return (a.mtime || '') > (b.mtime || '') ? -1 : 1;
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        });
    }
    function countModels(entries) {
        var n = 0;
        (entries || []).forEach(function (e) { if (e.type === 'file' && isModel(e.ext) && !isUntexturedVariant(e.name)) n++; });
        return n;
    }
    function previewPathFor(entry) {
        // Hunyuan writes <model>.glb.png next to each model
        if (rootOf(entry) !== navRoot) return null;
        var sibs = treeCache[parentOf(entry.path)];
        if (!sibs) return null;
        var want = entry.name + '.png';
        for (var i = 0; i < sibs.length; i++) if (sibs[i].name === want) return sibs[i].path;
        return null;
    }
    function isModelPreview(entry, sibs) {
        if (entry.type !== 'file' || !/\.png$/i.test(entry.name)) return false;
        var modelName = entry.name.slice(0, -4);
        if (!isModel(String(modelName.match(/\.[^.]+$/) || '').toLowerCase())) return false;
        return (sibs || []).some(function (s) { return s.name === modelName; });
    }
    function findEntry(path) {
        var sibs = treeCache[parentOf(path)] || [];
        for (var i = 0; i < sibs.length; i++) if (sibs[i].path === path) return sibs[i];
        var parts = path.split('/');
        return { name: parts[parts.length - 1] || ROOTS[navRoot], type: 'dir', path: path, ext: null, size: null, mtime: null, root: navRoot };
    }
    function untexturedVariantOf(entry) {
        if (!entry || entry.type !== 'file' || !isModel(entry.ext) || rootOf(entry) !== navRoot) return null;
        var sibs = treeCache[parentOf(entry.path)] || [];
        var b = baseName(entry.name);
        for (var i = 0; i < sibs.length; i++) {
            var s = sibs[i];
            if (s.type !== 'file' || !isModel(s.ext)) continue;
            var sb = baseName(s.name);
            if (UNTEXTURED_VARIANT_RE.test(sb) && sb.replace(UNTEXTURED_VARIANT_RE, '') === b) return s.path;
        }
        return null;
    }
    function relatedFiles(entry) {
        if (!entry || entry.type !== 'file' || rootOf(entry) !== navRoot) return [];
        var sibs = treeCache[parentOf(entry.path)] || [];
        var b = baseName(entry.name);
        return sibs.filter(function (s) {
            if (s.path === entry.path || s.type === 'dir' || isUntexturedVariant(s.name)) return false;
            var sb = baseName(s.name);
            return sb === b || sb.indexOf(b + '_') === 0 || sb.indexOf(b + '.') === 0 || s.name === entry.name + '.png';
        });
    }

    /* ---- Generation eligibility (POST /api/pipeline/generate needs an image in pipeline/concepts/approved) ---- */
    var GEN_HINT = 'Generation uses approved concept art — pick an image in pipeline/concepts/approved.';
    function isApprovedConcept(entry) {
        return !!entry && rootOf(entry) === 'project' && entry.type === 'file' && isImage(entry.ext) &&
            parentOf(entry.path) === PATHS.approved && !/\.glb\.png$/i.test(entry.name);
    }
    function approvedImagesIn(dirEntry) {
        if (!dirEntry || dirEntry.type !== 'dir' || rootOf(dirEntry) !== 'project' || dirEntry.path !== PATHS.approved) return [];
        return (treeCache[dirEntry.path] || []).filter(isApprovedConcept);
    }

    /* ============================================================
       API
       ============================================================ */
    function loadDirectory(dir) {
        if (treeCache[dir] !== undefined) return Promise.resolve(treeCache[dir]);
        if (loadingDirs[dir]) return loadingDirs[dir];
        var rootKey = navRoot;
        var p = L.api('/api/browse?dir=' + encodeURIComponent(dir) + '&root=' + encodeURIComponent(rootKey), { silent: true })
            .then(function (d) {
                if (rootKey !== navRoot) return [];
                treeCache[dir] = (d.entries || []).map(function (e) { e.root = rootKey; return e; });
                delete dirErrors[dir];
                return treeCache[dir];
            })
            .catch(function (err) {
                if (rootKey !== navRoot) return [];
                treeCache[dir] = [];
                dirErrors[dir] = err.message;
                return [];
            })
            .then(function (r) { delete loadingDirs[dir]; return r; });
        loadingDirs[dir] = p;
        return p;
    }

    function fetchFlags() {
        return L.api('/api/models/flags', { silent: true }).then(function (d) {
            modelFlags = d.models || {};
            conceptTags = d.conceptTags || {};
        });
    }
    function loadModelFlags() {
        return fetchFlags().then(migrateLegacyFlags).catch(function () {});
    }
    /* One-time import of flags that used to live in this window's localStorage */
    function migrateLegacyFlags() {
        var raw = null, legacy = {};
        try { raw = localStorage.getItem('hy-model-flags'); legacy = JSON.parse(raw || '{}'); } catch (e) {}
        if (!legacy || !Object.keys(legacy).length) return;
        return L.api('/api/models/flags/migrate', { method: 'POST', body: { legacy: legacy }, silent: true }).then(function (res) {
            if (!res.ok) return;
            try { localStorage.setItem('hy-model-flags-migrated', raw); localStorage.removeItem('hy-model-flags'); } catch (e) {}
            if (res.imported) L.toast('Moved ' + res.imported + ' starred/flagged model(s) to disk', 'ok');
            return fetchFlags();
        });
    }
    function applyFlagChanges(key, changes) {
        var entry = modelFlags[key] || {};
        if (typeof changes.starred === 'boolean') entry.starred = changes.starred;
        if (typeof changes.polish === 'boolean') entry.polish = changes.polish;
        var games = entry.games || [];
        (changes.addGames || []).forEach(function (g) { if (games.indexOf(g) === -1) games.push(g); });
        if (changes.removeGames) games = games.filter(function (g) { return changes.removeGames.indexOf(g) === -1; });
        entry.games = games;
        if (!entry.starred && !entry.polish && !entry.games.length) delete modelFlags[key];
        else modelFlags[key] = entry;
    }
    /* Optimistic local update, then persist. Never re-renders the toolbar's inputs. */
    function updateFlags(keys, changes) {
        keys.forEach(function (k) { applyFlagChanges(k, changes); });
        refreshTree(); updateDetail(); if (viewMode === 'grid') renderGrid();
        var body = { keys: keys };
        for (var c in changes) body[c] = changes[c];
        return L.api('/api/models/flags', { method: 'PUT', body: body, errorPrefix: 'Could not save flags' }).then(function (d) {
            for (var k in d.models) {
                if (Object.keys(d.models[k]).length) modelFlags[k] = d.models[k]; else delete modelFlags[k];
            }
            loadCollectionCounts();
            if (collection) refreshCollection();
        }).catch(function () {});
    }
    function toggleFlag(key, flag) {
        var ch = {};
        ch[flag] = !(modelFlags[key] && modelFlags[key][flag]);
        return updateFlags([key], ch);
    }

    function loadGames() {
        return L.store.games().then(function (list) {
            gamesList = (Array.isArray(list) ? list : []).slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
            updateToolbar();
            updateDetail();
        }).catch(function () { gamesList = []; });
    }

    /* ============================================================
       COLLECTIONS (one game's models / highlights across every folder)
       ============================================================ */
    function loadCollectionCounts() {
        return L.api('/api/models/collection', { silent: true }).then(function (d) {
            collectionCounts = d.counts || {};
            updateToolbar();
        }).catch(function () {});
    }
    function openCollection(type, id, label) {
        if (!collection) savedNavRoot = navRoot;
        multi = {};
        collection = { type: type, id: id, label: label };
        collectionItems = [];
        collectionLoading = true;
        selected = null;
        afterNav();
        return refreshCollection();
    }
    function refreshCollection() {
        if (!collection) return Promise.resolve();
        var qs = collection.type === 'highlights' ? 'starred=1'
            : 'game=' + encodeURIComponent(collection.type === 'untagged' ? '__untagged' : collection.id);
        var requested = collection;
        return L.api('/api/models/collection?' + qs, { silent: true }).then(function (d) {
            if (collection !== requested) return;
            collectionItems = (d.items || []).map(function (it) { it.type = 'file'; return it; });
            collectionCounts = d.counts || collectionCounts;
            collectionLoading = false;
            updateToolbar(); refreshTree(); if (viewMode === 'grid') renderGrid();
        }).catch(function (err) {
            if (collection !== requested) return;
            collectionLoading = false;
            collectionItems = [];
            dirErrors.__collection = err.message;
            refreshTree(); if (viewMode === 'grid') renderGrid();
        });
    }
    function exitCollection() {
        if (!collection) return;
        collection = null;
        collectionItems = [];
        if (savedNavRoot) navRoot = savedNavRoot;
        savedNavRoot = null;
        selected = null;
        afterNav();
    }
    function filteredCollection() {
        return collectionItems.filter(passesFilters).sort(function (a, b) {
            if (sortMode === 'date' && (a.mtime || '') !== (b.mtime || '')) return (a.mtime || '') > (b.mtime || '') ? -1 : 1;
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        });
    }

    /* ============================================================
       NAVIGATION
       ============================================================ */
    function switchRoot(newRoot) {
        if (collection) { collection = null; collectionItems = []; savedNavRoot = null; }
        if (newRoot === navRoot) return Promise.resolve();
        navRoot = newRoot;
        treeCache = {}; expanded = {}; loadingDirs = {}; dirErrors = {};
        selected = null; multi = {};
        gridDir = '';
        return loadDirectory('').then(afterNav);
    }

    function navigateTo(path, rootKey, opts) {
        opts = opts || {};
        if (collection) { collection = null; collectionItems = []; savedNavRoot = null; }
        var chain = rootKey && rootKey !== navRoot ? switchRoot(rootKey) : Promise.resolve();
        if (opts.filter) typeFilter = opts.filter;
        if (opts.sort) sortMode = opts.sort;
        search = '';
        if (els.filter) els.filter.value = '';
        var parts = path.split('/').filter(Boolean);
        chain = chain.then(function () { return loadDirectory(''); });
        parts.forEach(function (_, i) {
            var dir = parts.slice(0, i + 1).join('/');
            chain = chain.then(function () { expanded[dir] = true; return loadDirectory(dir); });
        });
        return chain.then(function () {
            selected = path ? findEntry(path) : null;
            gridDir = path;
            afterNav();
            setTimeout(function () { scrollToPath(path); }, 40);
        }).catch(function () { L.toast('Could not open ' + path, 'bad'); });
    }

    function afterNav() {
        updateToolbar();
        updateTreeHead();
        refreshTree();
        updateCenter();
        updateDetail();
        updateMultiBar();
    }

    function scrollToPath(path) {
        if (!els.treeScroll || !path) return;
        var node = els.treeScroll.querySelector('[data-path="' + CSS.escape(path) + '"]');
        if (!node) return;
        node.scrollIntoView({ block: 'center' });
        node.classList.add('is-flash');
        setTimeout(function () { node.classList.remove('is-flash'); }, 1200);
    }

    function selectEntry(entry) {
        selected = entry;
        if (entry && !collection) gridDir = entry.type === 'dir' ? entry.path : parentOf(entry.path);
        updateTreeHighlight();
        updateTreeHead();
        updateToolbar();
        updateCenter();
        updateDetail();
    }

    function toggleDir(path) {
        if (expanded[path]) { delete expanded[path]; refreshTree(); return; }
        expanded[path] = true;
        refreshTree();
        if (treeCache[path] === undefined) loadDirectory(path).then(function () {
            refreshTree();
            if (selected && selected.path === path) { updateDetail(); updateCenter(); }
        });
    }

    function refreshAll() {
        if (collection) return fetchFlags().then(refreshCollection);
        var open = Object.keys(expanded).filter(function (k) { return expanded[k]; })
            .sort(function (a, b) { return a.split('/').length - b.split('/').length; });
        treeCache = {}; loadingDirs = {}; dirErrors = {};
        refreshTree();
        var chain = loadDirectory('');
        open.forEach(function (d) { chain = chain.then(function () { return loadDirectory(d); }); });
        if (gridDir && open.indexOf(gridDir) === -1) chain = chain.then(function () { return loadDirectory(gridDir); });
        return chain.then(function () {
            if (selected) selected = selected.type === 'dir' ? findEntry(selected.path) : (findEntry(selected.path) || selected);
            refreshTree(); updateCenter(); updateDetail();
            loadCollectionCounts();
        });
    }

    /* ============================================================
       SKELETON (built once; every update below is targeted)
       ============================================================ */
    function buildSkeleton(container) {
        root = document.createElement('div');
        root.className = 'hy-app';
        root.innerHTML =
            '<div class="l-card hy-toolbar" role="toolbar" aria-label="3D asset browser">' +
                '<span class="hy-tb-title">' + L.icon('cube', 18) + '<span>3D Assets</span></span>' +
                '<select class="l-select hy-loc" aria-label="Location"></select>' +
                '<div class="l-seg hy-coll" role="group" aria-label="Collections">' +
                    '<button type="button" data-coll="folders">Folders</button>' +
                    '<button type="button" data-coll="highlights">★ Highlights <span class="hy-coll-n"></span></button>' +
                '</div>' +
                '<select class="l-select hy-game-coll" aria-label="Game collection"></select>' +
                '<label class="l-search hy-filter">' + L.icon('search', 16) + '<input type="search" placeholder="Filter files…" aria-label="Filter files"></label>' +
                '<span class="l-pill hy-queue" hidden></span>' +
                '<span class="shell-spacer"></span>' +
                '<button type="button" class="l-icon-btn hy-more" title="More actions" aria-label="More actions">' + L.icon('more', 18) + '</button>' +
            '</div>' +
            '<div class="hy-body">' +
                '<section class="l-card hy-tree" aria-label="Folders">' +
                    '<div class="hy-tree-head">' +
                        '<div class="hy-tree-title"></div>' +
                        '<div class="hy-tree-tools">' +
                            '<div class="l-seg hy-sort" role="group" aria-label="Sort">' +
                                '<button type="button" data-sort="name">Name</button>' +
                                '<button type="button" data-sort="date">Newest</button>' +
                            '</div>' +
                            '<button type="button" class="l-icon-btn sm hy-fav" title="Starred models only" aria-label="Starred models only" aria-pressed="false">★</button>' +
                            '<select class="l-select hy-type" aria-label="File type"></select>' +
                        '</div>' +
                    '</div>' +
                    '<div class="hy-tree-scroll" role="tree" tabindex="0"></div>' +
                    '<div class="hy-multibar" hidden></div>' +
                '</section>' +
                '<div class="hy-resizer" role="separator" aria-orientation="vertical" aria-label="Resize folder pane" title="Drag to resize · double-click to reset"></div>' +
                '<section class="l-card hy-center" aria-label="Preview">' +
                    '<div class="hy-center-head">' +
                        '<div class="hy-crumbs"></div>' +
                        '<span class="shell-spacer"></span>' +
                        '<div class="l-seg hy-view" role="group" aria-label="View">' +
                            '<button type="button" data-view="viewer">' + L.icon('cube', 14) + ' Viewer</button>' +
                            '<button type="button" data-view="grid">' + L.icon('grid', 14) + ' Grid</button>' +
                        '</div>' +
                    '</div>' +
                    '<div class="hy-stage">' +
                        '<div class="hy-three-host"></div>' +
                        '<div class="hy-overlay"></div>' +
                        '<div class="hy-compare-tray" hidden></div>' +
                    '</div>' +
                    '<div class="hy-grid" hidden></div>' +
                    '<div class="hy-center-foot">Drag to rotate · Scroll to zoom · Shift+drag to pan · Shift+click a model to add it to Compare</div>' +
                '</section>' +
                '<aside class="hy-detail" aria-label="Details"></aside>' +
            '</div>';
        container.appendChild(root);

        els.loc = q('.hy-loc');
        els.coll = q('.hy-coll');
        els.collN = q('.hy-coll-n');
        els.gameColl = q('.hy-game-coll');
        els.filter = q('.hy-filter input');
        els.queue = q('.hy-queue');
        els.more = q('.hy-more');
        els.tree = q('.hy-tree');
        els.treeTitle = q('.hy-tree-title');
        els.sort = q('.hy-sort');
        els.fav = q('.hy-fav');
        els.type = q('.hy-type');
        els.treeScroll = q('.hy-tree-scroll');
        els.multibar = q('.hy-multibar');
        els.resizer = q('.hy-resizer');
        els.center = q('.hy-center');
        els.crumbs = q('.hy-crumbs');
        els.view = q('.hy-view');
        els.stage = q('.hy-stage');
        els.host = q('.hy-three-host');
        els.overlay = q('.hy-overlay');
        els.tray = q('.hy-compare-tray');
        els.grid = q('.hy-grid');
        els.foot = q('.hy-center-foot');
        els.detail = q('.hy-detail');

        // Location options (static)
        var groups = {}, html = '<option value="" disabled>Collection view</option>';
        LOCATIONS.forEach(function (l) { (groups[l.group] = groups[l.group] || []).push(l); });
        Object.keys(groups).forEach(function (g) {
            html += '<optgroup label="' + esc(g) + '">' + groups[g].map(function (l) {
                return '<option value="' + esc(l.id) + '">' + esc(l.label) + '</option>';
            }).join('') + '</optgroup>';
        });
        els.loc.innerHTML = html;
        els.type.innerHTML = TYPE_FILTERS.map(function (t) { return '<option value="' + t[0] + '">' + esc(t[1]) + '</option>'; }).join('');

        // Restore the folder pane width
        var w = 0;
        try { w = parseInt(localStorage.getItem(LS_WIDTH), 10) || 0; } catch (e) {}
        if (w >= 200 && w <= 640) els.tree.style.width = w + 'px';
        applyTreeCollapsed();

        bindStaticEvents();
    }

    function applyTreeCollapsed() {
        els.tree.hidden = treeCollapsed;
        els.resizer.hidden = treeCollapsed;
    }

    /* ============================================================
       EVENTS — bound exactly once, delegated
       ============================================================ */
    function bindStaticEvents() {
        els.loc.addEventListener('change', function () {
            var loc = LOCATIONS.filter(function (l) { return l.id === els.loc.value; })[0];
            if (!loc) return;
            if (!loc.path) {
                if (collection) { collection = null; collectionItems = []; savedNavRoot = null; }
                if (loc.root !== navRoot) switchRoot(loc.root);
                else { selected = null; gridDir = ''; afterNav(); }
            } else {
                navigateTo(loc.path, loc.root, { filter: loc.filter, sort: loc.sort });
            }
        });
        els.coll.addEventListener('click', function (e) {
            var b = e.target.closest('[data-coll]');
            if (!b) return;
            if (b.getAttribute('data-coll') === 'folders') exitCollection();
            else if (!(collection && collection.type === 'highlights')) openCollection('highlights', null, 'Highlights');
        });
        els.gameColl.addEventListener('change', function () {
            var v = els.gameColl.value;
            if (!v) { exitCollection(); return; }
            if (v === '__untagged') openCollection('untagged', null, 'Untagged models');
            else openCollection('game', v, gameLabel(v));
        });
        els.filter.addEventListener('input', function () {
            search = els.filter.value;
            refreshTree();
            if (viewMode === 'grid') renderGrid();
        });
        els.more.addEventListener('click', function () {
            L.menu(els.more, [
                { label: 'Refresh folders', icon: 'refresh', onClick: function () { refreshAll().then(function () { L.toast('Folders refreshed', 'ok'); }); } },
                { label: 'Rebuild 3D asset index', icon: 'nodes', onClick: rebuildIndex },
                '-',
                { label: treeCollapsed ? 'Show folder pane' : 'Hide folder pane', icon: 'folder', onClick: function () {
                    treeCollapsed = !treeCollapsed; applyTreeCollapsed(); savePrefs();
                } },
                { label: 'Reveal current folder', icon: 'external', disabled: !!collection, onClick: function () {
                    reveal({ root: navRoot, path: gridDir || '' });
                } },
                { label: 'Clear compare tray', icon: 'close', disabled: !compareTray.length, onClick: function () { compareTray = []; updateTray(); updateTreeHighlight(); } }
            ]);
        });
        els.queue.addEventListener('click', function () { checkQueue(true); });

        // Tree tools
        els.sort.addEventListener('click', function (e) {
            var b = e.target.closest('[data-sort]');
            if (!b) return;
            sortMode = b.getAttribute('data-sort');
            updateTreeHead(); refreshTree(); if (viewMode === 'grid') renderGrid();
        });
        els.fav.addEventListener('click', function () {
            favOnly = !favOnly;
            updateTreeHead(); refreshTree(); if (viewMode === 'grid') renderGrid();
        });
        els.type.addEventListener('change', function () {
            typeFilter = els.type.value;
            refreshTree(); if (viewMode === 'grid') renderGrid();
        });
        els.treeTitle.addEventListener('click', function (e) {
            if (e.target.closest('[data-exit]')) exitCollection();
            else if (e.target.closest('[data-root-up]')) { selected = null; gridDir = ''; afterNav(); }
        });

        // Tree rows
        els.treeScroll.addEventListener('click', onTreeClick);
        els.treeScroll.addEventListener('dblclick', function (e) {
            var node = e.target.closest('.hy-node[data-path]');
            if (!node || node.getAttribute('data-kind') === 'dir') return;
            if (viewMode === 'grid') setViewMode('viewer');
        });
        els.multibar.addEventListener('click', function (e) {
            var b = e.target.closest('[data-multi]');
            if (!b) return;
            if (b.getAttribute('data-multi') === 'clear') clearMulti();
            else confirmDelete(Object.keys(multi).map(function (p) { return multi[p]; }));
        });

        // Resizer
        bindResizer();

        // Center
        els.view.addEventListener('click', function (e) {
            var b = e.target.closest('[data-view]');
            if (b) setViewMode(b.getAttribute('data-view'));
        });
        els.crumbs.addEventListener('click', function (e) {
            var c = e.target.closest('[data-crumb]');
            if (!c) return;
            var path = c.getAttribute('data-crumb');
            if (collection) return;
            navigateTo(path, navRoot);
        });
        els.overlay.addEventListener('click', function (e) {
            var b = e.target.closest('[data-ov]');
            if (!b) return;
            var act = b.getAttribute('data-ov');
            if (act === 'retry') { three.url = null; updateCenter(); }
            else if (act === 'grid') setViewMode('grid');
        });
        els.grid.addEventListener('click', onGridClick);
        els.grid.addEventListener('dblclick', onGridDblClick);
        els.grid.addEventListener('error', function (e) {
            var img = e.target;
            if (!img || img.tagName !== 'IMG') return;
            var thumb = img.closest('.hy-tile-thumb');
            if (thumb) thumb.innerHTML = '<span class="hy-tile-ico">' + (thumb.getAttribute('data-fallback') === 'image' ? L.icon('camera', 28) : L.icon('cube', 28)) + '</span>';
        }, true);
        els.tray.addEventListener('click', function (e) {
            var rm = e.target.closest('[data-tray-remove]');
            if (rm) {
                var p = rm.getAttribute('data-tray-remove');
                compareTray = compareTray.filter(function (t) { return t.key !== p; });
                updateTray(); updateTreeHighlight();
                return;
            }
            if (e.target.closest('[data-tray-clear]')) { compareTray = []; updateTray(); updateTreeHighlight(); return; }
            var it = e.target.closest('[data-tray]');
            if (it) {
                var key = it.getAttribute('data-tray');
                var item = compareTray.filter(function (t) { return t.key === key; })[0];
                if (item) { selectEntry(item.entry); updateTray(); }
            }
        });

        // Detail (delegated; re-rendered with innerHTML)
        els.detail.addEventListener('click', onDetailClick);
        els.detail.addEventListener('change', onDetailChange);

        // Keyboard + gamepad (only while the Hunyuan tab is the visible tab)
        // Pipeline's "Generated" view borrows this UI, so listen there too (only while shown)
        L.hotkeys.bind('hunyuan', onKey);
        L.hotkeys.bind('pipeline', onKey);
        document.addEventListener('lumina:pad', onPad);
        L.theme.onChange(applyThemeToScene);
        window.addEventListener('resize', resizeRenderer);
    }

    function bindResizer() {
        var startX = 0, startW = 0, dragging = false;
        els.resizer.addEventListener('pointerdown', function (e) {
            dragging = true;
            startX = e.clientX;
            startW = els.tree.getBoundingClientRect().width;
            els.resizer.setPointerCapture(e.pointerId);
            els.resizer.classList.add('is-dragging');
            root.classList.add('is-resizing');
            e.preventDefault();
        });
        els.resizer.addEventListener('pointermove', function (e) {
            if (!dragging) return;
            var w = Math.max(200, Math.min(640, startW + e.clientX - startX));
            els.tree.style.width = w + 'px';
        });
        function end() {
            if (!dragging) return;
            dragging = false;
            els.resizer.classList.remove('is-dragging');
            root.classList.remove('is-resizing');
            try { localStorage.setItem(LS_WIDTH, String(Math.round(els.tree.getBoundingClientRect().width))); } catch (e) {}
        }
        els.resizer.addEventListener('pointerup', end);
        els.resizer.addEventListener('pointercancel', end);
        els.resizer.addEventListener('dblclick', function () {
            els.tree.style.width = '';
            try { localStorage.removeItem(LS_WIDTH); } catch (e) {}
        });
        els.resizer.addEventListener('keydown', function (e) {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            var w = Math.max(200, Math.min(640, els.tree.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 20 : -20)));
            els.tree.style.width = w + 'px';
            try { localStorage.setItem(LS_WIDTH, String(Math.round(w))); } catch (err) {}
        });
        els.resizer.tabIndex = 0;
    }

    /* ============================================================
       TOOLBAR (values only — the filter input is never re-rendered)
       ============================================================ */
    function currentLocationId() {
        if (collection) return '';
        var path = selected ? selected.path : gridDir;
        var best = 'root:' + navRoot, bestLen = -1;
        LOCATIONS.forEach(function (l) {
            if (l.root !== navRoot || !l.path) return;
            if ((path === l.path || path.indexOf(l.path + '/') === 0) && l.path.length > bestLen) { best = l.id; bestLen = l.path.length; }
        });
        return best;
    }
    var lastGameOptsSig = '';
    function updateToolbar() {
        if (!root) return;
        els.loc.value = currentLocationId();
        var btns = els.coll.querySelectorAll('[data-coll]');
        for (var i = 0; i < btns.length; i++) {
            var c = btns[i].getAttribute('data-coll');
            btns[i].setAttribute('aria-pressed', String(c === 'folders' ? !collection : !!(collection && collection.type === 'highlights')));
        }
        els.collN.textContent = collectionCounts.__starred ? String(collectionCounts.__starred) : '';

        // Game collections: games with tagged models first
        var sorted = gamesList.slice().sort(function (a, b) {
            var ca = collectionCounts[a.id] || 0, cb = collectionCounts[b.id] || 0;
            if ((ca > 0) !== (cb > 0)) return ca > 0 ? -1 : 1;
            return String(a.name).localeCompare(String(b.name));
        });
        var sig = JSON.stringify([sorted.map(function (g) { return g.id + (collectionCounts[g.id] || 0); }), collectionCounts.__untagged || 0]);
        if (sig !== lastGameOptsSig) {
            lastGameOptsSig = sig;
            var html = '<option value="">Game collections…</option>' +
                '<option value="__untagged">Untagged models (' + (collectionCounts.__untagged || 0) + ')</option>';
            var tagged = sorted.filter(function (g) { return collectionCounts[g.id]; });
            var rest = sorted.filter(function (g) { return !collectionCounts[g.id]; });
            if (tagged.length) html += '<optgroup label="Tagged">' + tagged.map(gameOpt).join('') + '</optgroup>';
            if (rest.length) html += '<optgroup label="' + (tagged.length ? 'No models yet' : 'Games') + '">' + rest.map(gameOpt).join('') + '</optgroup>';
            els.gameColl.innerHTML = html;
        }
        els.gameColl.value = collection && collection.type === 'game' ? collection.id : collection && collection.type === 'untagged' ? '__untagged' : '';
    }
    function gameOpt(g) {
        var n = collectionCounts[g.id] || 0;
        return '<option value="' + esc(g.id) + '">' + esc(g.name) + (n ? ' (' + n + ')' : '') + '</option>';
    }

    function rebuildIndex() {
        var stop = L.toast('Rebuilding 3D index…', 'info', { duration: 20000 });
        L.api('/api/assets/rebuild-3d-index', { method: 'POST', errorPrefix: 'Rebuild failed' }).then(function (d) {
            stop();
            L.toast('Index rebuilt: ' + (d.assetCount || 0) + ' assets', 'ok');
        }).catch(function () { stop(); });
    }

    function reveal(target) {
        return L.api('/api/open-path', { method: 'POST', body: { root: target.root, path: target.path }, errorPrefix: 'Reveal failed' }).catch(function () {});
    }

    /* ============================================================
       TREE
       ============================================================ */
    function updateTreeHead() {
        if (!root) return;
        var html;
        if (collection) {
            html = '<span class="hy-tree-label is-coll">' + (collection.type === 'highlights' ? '★' : L.icon('gamepad', 16)) +
                '<span>' + esc(collection.label) + '</span>' +
                '<span class="l-pill accent">' + (collectionLoading ? '…' : collectionItems.length) + '</span></span>' +
                '<button type="button" class="l-btn sm ghost" data-exit>' + L.icon('close', 14) + 'Folders</button>';
        } else {
            html = '<button type="button" class="hy-tree-label" data-root-up title="Show the root of ' + esc(ROOTS[navRoot]) + '">' +
                L.icon('folder', 16) + '<span>' + esc(ROOTS[navRoot]) + '</span></button>';
        }
        els.treeTitle.innerHTML = html;
        var sb = els.sort.querySelectorAll('[data-sort]');
        for (var i = 0; i < sb.length; i++) sb[i].setAttribute('aria-pressed', String(sb[i].getAttribute('data-sort') === sortMode));
        els.fav.setAttribute('aria-pressed', String(favOnly));
        els.fav.classList.toggle('is-on', favOnly);
        els.type.value = typeFilter;
    }

    function refreshTree() {
        if (!root) return;
        var st = els.treeScroll.scrollTop;
        if (collection) els.treeScroll.innerHTML = renderCollectionNodes();
        else if (treeCache[''] === undefined) els.treeScroll.innerHTML = skeletonRows(10);
        else {
            var html = renderNodes('', 0);
            if (!html) html = dirErrors['']
                ? '<div class="l-empty"><h3>Folder unavailable</h3><p>' + esc(dirErrors['']) + '</p></div>'
                : '<div class="l-empty"><p>Nothing here' + (search || typeFilter !== 'all' || favOnly ? ' matches the filters' : '') + '.</p></div>';
            els.treeScroll.innerHTML = html;
        }
        els.treeScroll.scrollTop = st;
        updateTreeHead();
    }

    function skeletonRows(n) {
        var h = '';
        for (var i = 0; i < n; i++) h += '<div class="hy-node is-skel" style="--depth:' + (i % 3) + '"><span class="l-skeleton" style="width:' + (40 + (i * 17) % 45) + '%"></span></div>';
        return h;
    }

    function renderNodes(dir, depth) {
        var entries = treeCache[dir];
        if (entries === undefined) return loadingDirs[dir] ? '<div class="hy-node is-loading" style="--depth:' + depth + '"><span class="l-skeleton" style="width:50%"></span></div>' : '';
        if (dirErrors[dir] && dir) return '<div class="hy-node is-note" style="--depth:' + depth + '">' + esc(dirErrors[dir]) + '</div>';
        var html = '';
        sortEntries(entries).forEach(function (e) {
            if (!passesFilters(e)) return;
            html += renderNode(e, depth);
            if (e.type === 'dir' && expanded[e.path]) html += renderNodes(e.path, depth + 1);
        });
        return html;
    }

    function renderNode(e, depth, opts) {
        opts = opts || {};
        var isSel = selected && selected.path === e.path && rootOf(selected) === rootOf(e);
        var cls = 'hy-node ' + kindClass(e) + (isSel ? ' is-selected' : '') + (multi[e.path] ? ' is-multi' : '');
        var key = keyOf(e);
        if (compareTray.some(function (t) { return t.key === key; })) cls += ' in-compare';
        var isDir = e.type === 'dir';
        var h = '<div class="' + cls + '" role="treeitem" style="--depth:' + depth + '"' +
            (opts.ckey ? ' data-ckey="' + esc(opts.ckey) + '"' : ' data-path="' + esc(e.path) + '"') +
            ' data-kind="' + (isDir ? 'dir' : 'file') + '"' +
            (isDir ? ' aria-expanded="' + !!expanded[e.path] + '"' : '') +
            ' title="' + esc(opts.ckey || e.path) + '">';
        h += '<span class="hy-node-arrow">' + (isDir ? L.icon('chevron', 14) : '') + '</span>';
        h += '<span class="hy-node-ico">' + fileIcon(e, 16) + '</span>';
        h += '<span class="hy-node-name">' + esc(e.name) + '</span>';
        if (opts.src) h += '<span class="hy-node-src">' + esc(opts.src) + '</span>';
        if (isDir) {
            var n = treeCache[e.path] ? countModels(treeCache[e.path]) : 0;
            if (n) h += '<span class="hy-node-badge" title="' + n + ' model(s)">' + n + '</span>';
        } else if (isModel(e.ext)) {
            var f = modelFlags[key] || {};
            if (f.polish) h += '<span class="hy-node-flag" title="Needs polish">+</span>';
            h += '<button type="button" class="hy-star' + (f.starred ? ' is-on' : '') + '" data-star="' + esc(key) + '" title="' + (f.starred ? 'Unstar' : 'Star') + '" aria-label="' + (f.starred ? 'Unstar ' : 'Star ') + esc(e.name) + '">★</button>';
        }
        if (!isDir) {
            h += '<span class="hy-node-meta">';
            if (e.size !== null && e.size !== undefined) h += '<span>' + L.fmt.bytes(e.size) + '</span>';
            if (e.mtime) h += '<span>' + esc(fmtDateShort(e.mtime)) + '</span>';
            h += '</span>';
        }
        return h + '</div>';
    }

    function renderCollectionNodes() {
        if (collectionLoading) return skeletonRows(8);
        if (dirErrors.__collection && !collectionItems.length) {
            return '<div class="l-empty"><h3>Could not gather models</h3><p>' + esc(dirErrors.__collection) + '</p></div>';
        }
        var items = filteredCollection();
        if (!items.length) {
            var msg = collection.type === 'highlights'
                ? 'No starred models yet. Star a model (★) in any folder and it shows up here.'
                : collection.type === 'untagged' ? 'Every model is tagged to a game.'
                : 'No models tagged for ' + esc(collection.label) + ' yet. Tag a model under Games in the detail pane, or Ctrl-click several and tag them together.';
            return '<div class="l-empty"><p>' + msg + '</p></div>';
        }
        return items.map(function (it) { return renderNode(it, 0, { ckey: it.key, src: ROOT_SHORT[it.root] || it.root }); }).join('');
    }

    function updateTreeHighlight() {
        if (!root) return;
        var nodes = els.treeScroll.querySelectorAll('.hy-node[data-path], .hy-node[data-ckey]');
        var selKey = selected ? keyOf(selected) : null;
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var ck = n.getAttribute('data-ckey');
            var p = n.getAttribute('data-path');
            var key = ck || (navRoot + ':' + p);
            n.classList.toggle('is-selected', key === selKey);
            n.classList.toggle('is-multi', !!(p && multi[p]));
            n.classList.toggle('in-compare', compareTray.some(function (t) { return t.key === key; }));
        }
    }

    function onTreeClick(e) {
        var star = e.target.closest('[data-star]');
        if (star) { e.stopPropagation(); toggleFlag(star.getAttribute('data-star'), 'starred'); return; }
        var node = e.target.closest('.hy-node');
        if (!node || node.classList.contains('is-skel')) return;
        var ck = node.getAttribute('data-ckey');
        if (ck) {
            var item = collectionItems.filter(function (x) { return x.key === ck; })[0];
            if (!item) return;
            if (e.shiftKey && isPreviewable(item.ext)) { toggleCompare(item); return; }
            selectEntry(item);
            return;
        }
        var path = node.getAttribute('data-path');
        if (path === null) return;
        var entry = findEntry(path);
        var isDir = node.getAttribute('data-kind') === 'dir';
        if (!isDir && e.shiftKey && isPreviewable(entry.ext)) { toggleCompare(entry); return; }
        if (e.ctrlKey || e.metaKey || e.shiftKey) { multiClick(path, entry, e); return; }
        if (Object.keys(multi).length) { multi = {}; updateMultiBar(); }
        lastClicked = path;
        if (isDir) toggleDir(path);
        selectEntry(entry);
    }

    /* ---- Multi-select ---- */
    function visiblePaths() {
        var out = [];
        (function walk(dir) {
            sortEntries(treeCache[dir] || []).forEach(function (e) {
                if (!passesFilters(e)) return;
                out.push(e.path);
                if (e.type === 'dir' && expanded[e.path]) walk(e.path);
            });
        })('');
        return out;
    }
    function multiClick(path, entry, ev) {
        if (ev.ctrlKey || ev.metaKey) {
            if (multi[path]) delete multi[path]; else multi[path] = entry;
            lastClicked = path;
        } else if (ev.shiftKey && lastClicked) {
            var all = visiblePaths();
            var a = all.indexOf(lastClicked), b = all.indexOf(path);
            if (a !== -1 && b !== -1) {
                for (var i = Math.min(a, b); i <= Math.max(a, b); i++) multi[all[i]] = findEntry(all[i]);
            }
        }
        updateTreeHighlight();
        updateMultiBar();
        updateDetail();
        if (viewMode === 'grid') renderGrid();
    }
    function clearMulti() {
        multi = {}; lastClicked = null;
        updateTreeHighlight(); updateMultiBar(); updateDetail();
        if (viewMode === 'grid') renderGrid();
    }
    function multiEntries() { return Object.keys(multi).map(function (p) { return multi[p]; }); }
    function updateMultiBar() {
        if (!root) return;
        var list = multiEntries();
        els.multibar.hidden = !list.length;
        if (!list.length) { els.multibar.innerHTML = ''; return; }
        var canDelete = list.every(isDeletable);
        els.multibar.innerHTML = '<span class="hy-multi-n">' + list.length + ' selected</span><span class="shell-spacer"></span>' +
            (canDelete ? '<button type="button" class="l-btn sm danger" data-multi="delete">' + L.icon('trash', 14) + 'Delete</button>' : '') +
            '<button type="button" class="l-btn sm ghost" data-multi="clear">' + L.icon('close', 14) + 'Clear</button>';
    }

    /* ---- Compare tray ---- */
    function toggleCompare(entry) {
        var key = keyOf(entry);
        var i = -1;
        compareTray.forEach(function (t, k) { if (t.key === key) i = k; });
        if (i !== -1) compareTray.splice(i, 1);
        else compareTray.push({ key: key, entry: entry });
        updateTray();
        updateTreeHighlight();
    }
    function updateTray() {
        if (!root) return;
        els.tray.hidden = !compareTray.length || viewMode !== 'viewer';
        if (!compareTray.length) { els.tray.innerHTML = ''; return; }
        var selKey = selected ? keyOf(selected) : null;
        els.tray.innerHTML = '<div class="hy-tray-head"><span class="l-label">Compare (' + compareTray.length + ')</span><span class="shell-spacer"></span>' +
            '<button type="button" class="l-btn sm ghost" data-tray-clear>' + L.icon('close', 14) + 'Clear</button></div>' +
            '<div class="hy-tray-items">' + compareTray.map(function (t) {
                var e = t.entry;
                return '<div class="hy-tray-item' + (t.key === selKey ? ' is-active' : '') + '" data-tray="' + esc(t.key) + '" title="' + esc(e.name) + '" role="button" tabindex="0">' +
                    '<span class="hy-tile-thumb" data-fallback="model"><img alt="" loading="lazy" src="' + esc(fileUrl(e.path + '.png', rootOf(e))) + '" onerror="this.replaceWith(document.createTextNode(\'\'))"></span>' +
                    '<span class="hy-tray-name">' + esc(baseName(e.name)) + '</span>' +
                    '<button type="button" class="hy-tray-x" data-tray-remove="' + esc(t.key) + '" aria-label="Remove from compare">' + L.icon('close', 12) + '</button>' +
                '</div>';
            }).join('') + '</div>';
    }

    /* ============================================================
       CENTER — viewer / grid
       ============================================================ */
    function setViewMode(mode) {
        if (mode !== 'viewer' && mode !== 'grid') return;
        viewMode = mode;
        savePrefs();
        updateCenter();
    }

    function updateCrumbs() {
        var html;
        if (collection) {
            html = '<span class="hy-crumb is-current">' + esc(collection.label) + '</span>';
        } else {
            var path = viewMode === 'grid' ? gridDir : (selected ? selected.path : gridDir);
            var parts = (path || '').split('/').filter(Boolean);
            html = '<button type="button" class="hy-crumb" data-crumb="">' + esc(ROOT_SHORT[navRoot]) + '</button>';
            parts.forEach(function (p, i) {
                var sub = parts.slice(0, i + 1).join('/');
                var last = i === parts.length - 1;
                html += '<span class="hy-crumb-sep">/</span>' + (last
                    ? '<span class="hy-crumb is-current">' + esc(p) + '</span>'
                    : '<button type="button" class="hy-crumb" data-crumb="' + esc(sub) + '">' + esc(p) + '</button>');
            });
        }
        els.crumbs.innerHTML = html;
    }

    function updateCenter() {
        if (!root) return;
        var vb = els.view.querySelectorAll('[data-view]');
        for (var i = 0; i < vb.length; i++) vb[i].setAttribute('aria-pressed', String(vb[i].getAttribute('data-view') === viewMode));
        updateCrumbs();
        if (viewMode === 'grid') {
            els.stage.hidden = true;
            els.grid.hidden = false;
            els.foot.textContent = 'Click to select · Double-click a folder to open it, a model to view it · Ctrl-click to multi-select';
            stopLoop();
            renderGrid();
            return;
        }
        els.grid.hidden = true;
        els.stage.hidden = false;
        els.foot.textContent = 'Drag to rotate · Scroll to zoom · Shift+drag to pan · Shift+click a model to add it to Compare';
        updateTray();

        var e = selected;
        if (e && e.type === 'file' && isPreviewable(e.ext)) { showModel(e); return; }
        hideModel();
        if (!e) {
            setOverlay('<div class="l-empty">' + L.icon('cube', 40) + '<h3>Select a model to preview</h3><p>Pick a .glb or .gltf file in the folder tree, or switch to Grid to browse thumbnails.</p>' +
                '<button type="button" class="l-btn sm" data-ov="grid">' + L.icon('grid', 14) + 'Open grid</button></div>');
        } else if (e.type === 'file' && isImage(e.ext)) {
            setOverlay('<img class="hy-image" alt="' + esc(e.name) + '" src="' + esc(entryUrl(e)) + '">', 'is-image');
        } else if (e.type === 'dir') {
            var entries = treeCache[e.path];
            var n = countModels(entries);
            setOverlay('<div class="l-empty">' + L.icon('folder', 40) + '<h3>' + esc(e.name) + '</h3><p>' +
                (entries === undefined ? 'Loading…' : entries.length + ' item' + (entries.length === 1 ? '' : 's') + (n ? ' · ' + n + ' model' + (n === 1 ? '' : 's') : '')) + '</p>' +
                '<button type="button" class="l-btn sm" data-ov="grid">' + L.icon('grid', 14) + 'Show as grid</button></div>');
        } else {
            setOverlay('<div class="l-empty">' + fileIcon(e, 40) + '<h3>' + esc(e.name) + '</h3><p>' + esc((e.ext || '').toUpperCase().replace('.', '')) + ' · ' + L.fmt.bytes(e.size) +
                (isModel(e.ext) ? ' · only GLB/GLTF can be previewed here' : '') + '</p></div>');
        }
    }

    function setOverlay(html, cls) {
        els.overlay.className = 'hy-overlay' + (cls ? ' ' + cls : '');
        els.overlay.innerHTML = html || '';
        els.overlay.hidden = !html;
    }

    /* ---- Grid ---- */
    function gridItems() {
        if (collection) return { items: filteredCollection(), loading: collectionLoading };
        var entries = treeCache[gridDir];
        if (entries === undefined) {
            loadDirectory(gridDir).then(function () { if (viewMode === 'grid') renderGrid(); refreshTree(); });
            return { items: [], loading: true };
        }
        var items = sortEntries(entries).filter(function (e) { return passesFilters(e) && !isModelPreview(e, entries); });
        return { items: items, loading: false, error: dirErrors[gridDir] };
    }

    function renderGrid() {
        if (!root || viewMode !== 'grid') return;
        updateCrumbs();
        var r = gridItems();
        if (r.loading) {
            var sk = '';
            for (var i = 0; i < 12; i++) sk += '<div class="hy-tile is-skel"><span class="l-skeleton hy-tile-thumb"></span><span class="l-skeleton" style="height:12px;width:70%"></span></div>';
            els.grid.innerHTML = '<div class="hy-grid-inner">' + sk + '</div>';
            return;
        }
        if (r.error) { els.grid.innerHTML = '<div class="l-empty"><h3>Folder unavailable</h3><p>' + esc(r.error) + '</p></div>'; return; }
        if (!r.items.length) {
            els.grid.innerHTML = '<div class="l-empty">' + L.icon('grid', 36) + '<h3>Nothing to show</h3><p>' +
                (search || typeFilter !== 'all' || favOnly ? 'No files match the current filters.' : 'This folder is empty.') + '</p></div>';
            return;
        }
        var selKey = selected ? keyOf(selected) : null;
        var up = !collection && gridDir ? '<button type="button" class="hy-tile is-up" data-up title="Up one folder"><span class="hy-tile-thumb"><span class="hy-tile-ico">' + L.icon('folder', 28) + '</span></span><span class="hy-tile-name">..</span><span class="hy-tile-meta">Up</span></button>' : '';
        els.grid.innerHTML = '<div class="hy-grid-inner">' + up + r.items.map(function (e) {
            var key = keyOf(e);
            var cls = 'hy-tile ' + kindClass(e) + (key === selKey ? ' is-selected' : '') + (!collection && multi[e.path] ? ' is-multi' : '');
            var thumb;
            if (e.type === 'dir') {
                var n = treeCache[e.path] ? countModels(treeCache[e.path]) : null;
                thumb = '<span class="hy-tile-thumb"><span class="hy-tile-ico">' + L.icon('folder', 32) + '</span>' + (n ? '<span class="hy-tile-badge">' + n + '</span>' : '') + '</span>';
            } else if (isImage(e.ext)) {
                thumb = '<span class="hy-tile-thumb" data-fallback="image"><img alt="" loading="lazy" src="' + esc(entryUrl(e)) + '"></span>';
            } else if (isModel(e.ext)) {
                var pv = collection ? e.path + '.png' : previewPathFor(e);
                thumb = '<span class="hy-tile-thumb" data-fallback="model">' + (pv ? '<img alt="" loading="lazy" src="' + esc(fileUrl(pv, rootOf(e))) + '">' : '<span class="hy-tile-ico">' + L.icon('cube', 32) + '</span>') + '</span>';
            } else {
                thumb = '<span class="hy-tile-thumb"><span class="hy-tile-ico">' + fileIcon(e, 28) + '</span></span>';
            }
            var f = isModel(e.ext) ? flagsOf(e) : {};
            var meta = e.type === 'dir' ? 'Folder' : ((e.ext || '').replace('.', '').toUpperCase() + (e.size !== null && e.size !== undefined ? ' · ' + L.fmt.bytes(e.size) : ''));
            if (collection) meta = (ROOT_SHORT[e.root] || e.root) + ' · ' + meta;
            return '<button type="button" class="' + cls + '" data-key="' + esc(key) + '" data-path="' + esc(e.path) + '" title="' + esc(e.path) + '">' + thumb +
                '<span class="hy-tile-name">' + (f.starred ? '<span class="hy-tile-star">★</span>' : '') + esc(e.name) + '</span>' +
                '<span class="hy-tile-meta">' + esc(meta) + '</span></button>';
        }).join('') + '</div>';
    }

    function gridEntryFrom(tile) {
        var key = tile.getAttribute('data-key');
        if (collection) return collectionItems.filter(function (x) { return x.key === key; })[0] || null;
        return findEntry(tile.getAttribute('data-path'));
    }
    function onGridClick(e) {
        var tile = e.target.closest('.hy-tile');
        if (!tile || tile.classList.contains('is-skel')) return;
        if (tile.hasAttribute('data-up')) { openFolder(parentOf(gridDir)); return; }
        var entry = gridEntryFrom(tile);
        if (!entry) return;
        if (!collection && (e.ctrlKey || e.metaKey)) { multiClick(entry.path, entry, e); return; }
        if (!collection && e.shiftKey && entry.type === 'file' && isPreviewable(entry.ext)) { toggleCompare(entry); renderGrid(); return; }
        if (Object.keys(multi).length) { multi = {}; updateMultiBar(); }
        selected = entry;
        updateTreeHighlight(); updateToolbar(); updateDetail();
        var tiles = els.grid.querySelectorAll('.hy-tile');
        for (var i = 0; i < tiles.length; i++) tiles[i].classList.toggle('is-selected', tiles[i] === tile);
    }
    function onGridDblClick(e) {
        var tile = e.target.closest('.hy-tile');
        if (!tile || tile.hasAttribute('data-up') || tile.classList.contains('is-skel')) return;
        var entry = gridEntryFrom(tile);
        if (!entry) return;
        if (entry.type === 'dir') openFolder(entry.path);
        else { selected = entry; setViewMode('viewer'); updateDetail(); }
    }
    function openFolder(path) {
        // Expand the folder (and its parents) in the tree and show it in the grid
        var parts = path.split('/').filter(Boolean);
        parts.forEach(function (_, i) { expanded[parts.slice(0, i + 1).join('/')] = true; });
        gridDir = path;
        selected = path ? findEntry(path) : null;
        loadDirectory(path).then(function () {
            refreshTree(); updateToolbar(); updateDetail(); renderGrid();
            scrollToPath(path);
        });
        renderGrid();
    }

    /* ============================================================
       THREE.JS VIEWER — one renderer for the tab's lifetime
       ============================================================ */
    function parseColor(v) {
        v = String(v || '').trim();
        var m;
        if ((m = /^#([0-9a-f]{3})$/i.exec(v))) return { r: parseInt(m[1][0] + m[1][0], 16), g: parseInt(m[1][1] + m[1][1], 16), b: parseInt(m[1][2] + m[1][2], 16), a: 1 };
        if ((m = /^#([0-9a-f]{6})$/i.exec(v))) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16), a: 1 };
        if ((m = /^rgba?\(([^)]+)\)$/i.exec(v))) {
            var p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
            return { r: p[0] || 0, g: p[1] || 0, b: p[2] || 0, a: p.length > 3 ? p[3] : 1 };
        }
        return null;
    }
    function tokenHex(name, over, fallback) {
        var c = parseColor(L.theme.token(name)) || parseColor(fallback) || { r: 128, g: 128, b: 128, a: 1 };
        var bg = over || { r: 255, g: 255, b: 255 };
        var r = Math.round(c.r * c.a + bg.r * (1 - c.a));
        var g = Math.round(c.g * c.a + bg.g * (1 - c.a));
        var b = Math.round(c.b * c.a + bg.b * (1 - c.a));
        return { int: (r << 16) | (g << 8) | b, rgb: { r: r, g: g, b: b } };
    }
    function sceneColors() {
        var bg = tokenHex('--panel-3', null, '#e5e7eb');
        return {
            bg: bg.int,
            center: tokenHex('--faint', bg.rgb, '#8a9199').int,
            line: tokenHex('--line-strong', bg.rgb, '#c0c4c9').int
        };
    }
    function applyThemeToScene() {
        if (!three.scene || !three.T) return;
        var T = three.T, c = sceneColors();
        three.scene.background = new T.Color(c.bg);
        if (three.grid) {
            three.scene.remove(three.grid);
            three.grid.geometry.dispose();
            three.grid.material.dispose();
        }
        three.grid = new T.GridHelper(10, 20, c.center, c.line);
        three.grid.visible = viewOpts.showGrid;
        three.scene.add(three.grid);
        updateCompareTheme();
    }

    function ensureRenderer(T) {
        if (three.renderer) return true;
        three.T = T;
        var w = els.host.clientWidth || 640, h = els.host.clientHeight || 480;
        var renderer;
        try {
            renderer = new T.WebGLRenderer({ antialias: true });
        } catch (err) {
            return false;
        }
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        renderer.setSize(w, h);
        renderer.outputEncoding = T.sRGBEncoding;
        renderer.toneMapping = T.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.5;
        els.host.appendChild(renderer.domElement);
        three.renderer = renderer;
        three.scene = new T.Scene();
        three.camera = new T.PerspectiveCamera(45, w / h, 0.01, 1000);
        three.camera.position.set(0, 1.5, 3);
        three.controls = new T.OrbitControls(three.camera, renderer.domElement);
        three.controls.enableDamping = true;
        three.controls.dampingFactor = 0.08;
        three.controls.target.set(0, 0.5, 0);
        three.controls.autoRotate = viewOpts.autoRotate;
        three.controls.autoRotateSpeed = 2.0;
        three.scene.add(new T.AmbientLight(0xffffff, 0.9));
        var d1 = new T.DirectionalLight(0xffffff, 1.4); d1.position.set(3, 5, 4); three.scene.add(d1);
        var d2 = new T.DirectionalLight(0xc8c8ff, 0.5); d2.position.set(-3, 2, -4); three.scene.add(d2);
        applyThemeToScene();
        three.ro = new ResizeObserver(resizeRenderer);
        three.ro.observe(els.host);
        renderer.domElement.addEventListener('webglcontextlost', function (ev) {
            ev.preventDefault();
            stopLoop();
            setOverlay('<div class="l-empty"><h3>3D view was reset by the graphics driver</h3><button type="button" class="l-btn sm" data-ov="retry">' + L.icon('refresh', 14) + 'Reload model</button></div>');
        });
        renderer.domElement.addEventListener('webglcontextrestored', function () { three.url = null; updateCenter(); });
        return true;
    }

    function resizeRenderer() {
        if (!three.renderer || !els.host) return;
        var w = els.host.clientWidth, h = els.host.clientHeight;
        if (w < 2 || h < 2) return;
        three.camera.aspect = w / h;
        three.camera.updateProjectionMatrix();
        three.renderer.setSize(w, h);
        if (!three.raf && three.model) three.renderer.render(three.scene, three.camera);
    }

    function startLoop() {
        if (three.raf || !visible || viewMode !== 'viewer' || !three.renderer) return;
        var tick = function () {
            three.raf = requestAnimationFrame(tick);
            three.controls.update();
            three.renderer.render(three.scene, three.camera);
        };
        three.raf = requestAnimationFrame(tick);
    }
    function stopLoop() {
        if (three.raf) cancelAnimationFrame(three.raf);
        three.raf = null;
    }

    function disposeObject(obj) {
        if (!obj) return;
        var seen = [];
        function dm(m) {
            if (!m || seen.indexOf(m) !== -1) return;
            seen.push(m);
            for (var k in m) { var v = m[k]; if (v && v.isTexture) v.dispose(); }
            m.dispose();
        }
        obj.traverse(function (o) {
            if (!o.isMesh) return;
            if (o.geometry) o.geometry.dispose();
            [o.material, o.userData._origMaterial, o.userData._clayMaterial, o.userData._untexturedMaterial].forEach(function (m) {
                if (Array.isArray(m)) m.forEach(dm); else dm(m);
            });
        });
    }

    function hideModel() {
        els.host.hidden = true;
        stopLoop();
    }

    function showModel(entry) {
        var url = entryUrl(entry);
        els.host.hidden = false;
        if (three.url === url && three.renderer) {
            if (three.model) setOverlay('');
            startLoop();
            return;
        }
        rememberCamera();
        three.url = url;
        three.entryKey = keyOf(entry);
        three.texturedUrl = url;
        var variant = untexturedVariantOf(entry);
        three.untexturedUrl = variant ? fileUrl(variant, rootOf(entry)) : null;
        var target = viewOpts.showTextures ? url : (three.untexturedUrl || url);
        three.stats = null;
        loadingOverlay(entry.name, null);
        L.loadThree().then(function (T) {
            if (three.url !== url) return;
            if (!ensureRenderer(T)) {
                setOverlay('<div class="l-empty"><h3>WebGL is not available</h3><p>The 3D viewer needs WebGL. Try reloading the window.</p></div>');
                return;
            }
            resizeRenderer();
            loadModel(target, entry.name, false);
            startLoop();
        }).catch(function (err) {
            if (three.url !== url) return;
            three.url = null;
            setOverlay('<div class="l-empty"><h3>Could not load the 3D viewer</h3><p>' + esc(err.message) + ' — check the internet connection (three.js loads from a CDN).</p>' +
                '<button type="button" class="l-btn sm" data-ov="retry">' + L.icon('refresh', 14) + 'Try again</button></div>');
        });
    }

    function loadingOverlay(name, pct) {
        setOverlay('<div class="hy-loading"><span class="l-skeleton hy-loading-bar"></span><div class="hy-loading-text">Loading ' + esc(name) +
            (pct !== null && pct !== undefined ? ' — ' + pct + '%' : '…') + '</div></div>', 'is-loading');
    }

    function loadModel(url, name, keepCamera) {
        var T = three.T;
        var token = ++three.token;
        if (three.model) {
            three.scene.remove(three.model);
            disposeObject(three.model);
            three.model = null;
        }
        var loader = new T.GLTFLoader();
        var lastPct = -1;
        loader.load(url, function (gltf) {
            if (token !== three.token) { disposeObject(gltf.scene); return; }
            var model = gltf.scene;
            three.model = model;
            three.activeUrl = url;
            three.scene.add(model);
            model.traverse(function (o) { if (o.isMesh && o.material) o.userData._origMaterial = o.material; });
            if (!keepCamera) fitCamera(model, three.texturedUrl);
            three.stats = computeStats(model);
            applyViewOptions();
            setOverlay('');
            updateDetail();
        }, function (xhr) {
            if (token !== three.token || !xhr.lengthComputable) return;
            var pct = Math.round((xhr.loaded / xhr.total) * 100);
            if (pct !== lastPct && pct % 5 === 0) { lastPct = pct; loadingOverlay(name, pct); }
        }, function (err) {
            if (token !== three.token) return;
            three.url = null;
            setOverlay('<div class="l-empty"><h3>Could not load ' + esc(name) + '</h3><p>' + esc((err && err.message) || String(err)) + '</p>' +
                '<button type="button" class="l-btn sm" data-ov="retry">' + L.icon('refresh', 14) + 'Try again</button></div>');
        });
    }

    function fitCamera(model, memKey) {
        var T = three.T;
        var saved = cameraMemory[memKey];
        if (saved) {
            three.camera.position.set(saved.pos.x, saved.pos.y, saved.pos.z);
            three.controls.target.set(saved.target.x, saved.target.y, saved.target.z);
        } else {
            var box = new T.Box3().setFromObject(model);
            var center = box.getCenter(new T.Vector3());
            var size = box.getSize(new T.Vector3());
            var dist = Math.max(size.x, size.y, size.z) * 3.0 || 3;
            three.camera.position.set(center.x + dist * 0.25, center.y + dist * 0.3, center.z + dist * 0.85);
            three.controls.target.copy(center);
        }
        three.controls.update();
    }

    function rememberCamera() {
        if (!three.camera || !three.texturedUrl || !three.model) return;
        cameraMemory[three.texturedUrl] = {
            pos: { x: three.camera.position.x, y: three.camera.position.y, z: three.camera.position.z },
            target: { x: three.controls.target.x, y: three.controls.target.y, z: three.controls.target.z }
        };
    }

    function computeStats(model) {
        var s = { triangles: 0, vertices: 0, meshes: 0 };
        model.traverse(function (o) {
            if (!o.isMesh || !o.geometry) return;
            s.meshes++;
            var g = o.geometry, pos = g.attributes.position;
            s.triangles += g.index ? g.index.count / 3 : (pos ? pos.count / 3 : 0);
            if (pos) s.vertices += pos.count;
        });
        return s;
    }

    function applyViewOptions() {
        if (three.controls) three.controls.autoRotate = viewOpts.autoRotate;
        if (three.grid) three.grid.visible = viewOpts.showGrid;
        if (!three.model) return;
        var T = three.T;
        // A real untextured variant file beats stripping maps
        if (three.untexturedUrl) {
            var want = viewOpts.showTextures ? three.texturedUrl : three.untexturedUrl;
            if (want !== three.activeUrl) {
                var label = want === three.texturedUrl ? 'textured model' : 'untextured variant';
                loadingOverlay(label, null);
                loadModel(want, label, true);
                return;
            }
        }
        three.model.traverse(function (o) {
            if (!o.isMesh) return;
            var ud = o.userData;
            if (!ud._origMaterial) ud._origMaterial = o.material;
            if (viewOpts.matcap) {
                if (!ud._clayMaterial) ud._clayMaterial = new T.MeshStandardMaterial({ color: 0xb0a090, roughness: 0.7, metalness: 0.1 });
                o.material = ud._clayMaterial;
            } else if (!viewOpts.showTextures && !three.untexturedUrl) {
                if (!ud._untexturedMaterial) {
                    var orig = Array.isArray(ud._origMaterial) ? ud._origMaterial[0] : ud._origMaterial;
                    var m = orig.clone();
                    m.map = null; m.normalMap = null; m.roughnessMap = null; m.metalnessMap = null; m.aoMap = null; m.emissiveMap = null;
                    m.needsUpdate = true;
                    ud._untexturedMaterial = m;
                }
                o.material = ud._untexturedMaterial;
            } else {
                o.material = ud._origMaterial;
            }
            (Array.isArray(o.material) ? o.material : [o.material]).forEach(function (m) { m.wireframe = viewOpts.wireframe; });
        });
    }

    /* ---- Concept art vs model comparison (Lumina.modal) ---- */
    var cmp = null;
    function updateCompareTheme() {
        if (cmp && cmp.scene && three.T) cmp.scene.background = new three.T.Color(sceneColors().bg);
    }
    function openComparison(conceptSrc, entry, label) {
        var body = document.createElement('div');
        body.className = 'hy-cmp';
        body.innerHTML =
            '<div class="hy-cmp-panel"><span class="hy-cmp-label">2D concept</span><img alt="Concept art" src="' + esc(conceptSrc) + '"></div>' +
            '<div class="hy-cmp-panel hy-cmp-3d"><span class="hy-cmp-label">3D model</span><span class="hy-cmp-hint">Drag to rotate · Scroll to zoom</span></div>';
        var state = { raf: null, renderer: null, controls: null, scene: null, model: null, ro: null };
        cmp = state;
        L.modal({
            title: 'Compare — ' + label,
            body: body,
            wide: true,
            onClose: function () {
                if (state.raf) cancelAnimationFrame(state.raf);
                if (state.ro) state.ro.disconnect();
                if (state.controls) state.controls.dispose();
                if (state.model) disposeObject(state.model);
                if (state.renderer) {
                    state.renderer.dispose();
                    state.renderer.forceContextLoss();
                    if (state.renderer.domElement.parentNode) state.renderer.domElement.parentNode.removeChild(state.renderer.domElement);
                }
                state.closed = true;
                if (cmp === state) cmp = null;
            }
        });
        var host = body.querySelector('.hy-cmp-3d');
        L.loadThree().then(function (T) {
            if (state.closed) return;
            requestAnimationFrame(function () {
                if (state.closed) return;
                var w = host.clientWidth || 400, h = host.clientHeight || 400;
                var renderer = new T.WebGLRenderer({ antialias: true });
                renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
                renderer.setSize(w, h);
                renderer.outputEncoding = T.sRGBEncoding;
                renderer.toneMapping = T.ACESFilmicToneMapping;
                renderer.toneMappingExposure = 1.5;
                host.appendChild(renderer.domElement);
                state.renderer = renderer;
                var scene = state.scene = new T.Scene();
                scene.background = new T.Color(sceneColors().bg);
                var camera = new T.PerspectiveCamera(45, w / h, 0.01, 1000);
                camera.position.set(0, 1.5, 3);
                var controls = state.controls = new T.OrbitControls(camera, renderer.domElement);
                controls.enableDamping = true;
                controls.dampingFactor = 0.08;
                scene.add(new T.AmbientLight(0xffffff, 0.9));
                var d1 = new T.DirectionalLight(0xffffff, 1.4); d1.position.set(3, 5, 4); scene.add(d1);
                var d2 = new T.DirectionalLight(0xc8c8ff, 0.5); d2.position.set(-3, 2, -4); scene.add(d2);
                state.ro = new ResizeObserver(function () {
                    var nw = host.clientWidth, nh = host.clientHeight;
                    if (nw > 1 && nh > 1) { camera.aspect = nw / nh; camera.updateProjectionMatrix(); renderer.setSize(nw, nh); }
                });
                state.ro.observe(host);
                new T.GLTFLoader().load(entryUrl(entry), function (gltf) {
                    if (state.closed) { disposeObject(gltf.scene); return; }
                    state.model = gltf.scene;
                    scene.add(gltf.scene);
                    var box = new T.Box3().setFromObject(gltf.scene);
                    var c = box.getCenter(new T.Vector3()), s = box.getSize(new T.Vector3());
                    var m = Math.max(s.x, s.y, s.z) || 1;
                    camera.position.set(c.x, c.y + m * 0.3, c.z + m * 1.8);
                    controls.target.copy(c);
                    controls.update();
                }, undefined, function () {
                    host.insertAdjacentHTML('beforeend', '<div class="hy-cmp-err">Could not load the model</div>');
                });
                (function tick() {
                    if (state.closed) return;
                    state.raf = requestAnimationFrame(tick);
                    controls.update();
                    renderer.render(scene, camera);
                })();
            });
        }).catch(function (err) {
            host.insertAdjacentHTML('beforeend', '<div class="hy-cmp-err">3D viewer unavailable: ' + esc(err.message) + '</div>');
        });
    }

    /* ============================================================
       DETAIL PANE — .l-card sections, delegated events
       ============================================================ */
    function section(title, body, extraCls) {
        return '<section class="l-card hy-sec' + (extraCls ? ' ' + extraCls : '') + '"><div class="hy-sec-head"><h3 class="l-label">' + esc(title) + '</h3></div><div class="hy-sec-body">' + body + '</div></section>';
    }
    function drow(label, value, raw) {
        return '<div class="hy-row"><span>' + esc(label) + '</span><b>' + (raw ? value : esc(value)) + '</b></div>';
    }
    function gameSelect(attr, placeholder, exclude) {
        return '<select class="l-select hy-game-sel" ' + attr + '><option value="">' + esc(placeholder) + '</option>' +
            gamesList.filter(function (g) { return !exclude || exclude.indexOf(g.id) === -1; })
                .map(function (g) { return '<option value="' + esc(g.id) + '">' + esc(g.name) + '</option>'; }).join('') + '</select>';
    }
    function genButton(label, enabled, action) {
        var btn = '<button type="button" class="l-btn hy-gen-btn"' + (enabled ? ' data-act="' + action + '"' : ' disabled aria-disabled="true"') + '>' + L.icon('nodes', 16) + esc(label) + '</button>';
        return enabled ? btn : '<span class="hy-gen-wrap" title="' + esc(GEN_HINT) + '">' + btn + '</span><p class="hy-hint">' + esc(GEN_HINT) + '</p>';
    }

    function updateDetail() {
        if (!root) return;
        var st = els.detail.scrollTop;
        els.detail.innerHTML = renderDetail();
        els.detail.scrollTop = st;
    }

    function renderDetail() {
        var list = multiEntries();
        if (list.length) return renderMultiDetail(list);
        var e = selected;
        if (!e) {
            return section('Details', '<div class="l-empty hy-detail-empty"><p>Select a file or folder to see its details, view options and actions.</p></div>');
        }
        var html = '';
        var isFile = e.type === 'file';
        var model = isFile && isModel(e.ext);
        var fl = model ? flagsOf(e) : {};

        // Info
        var info = '<div class="hy-name">' + esc(e.name) + '</div><div class="hy-path">' + esc((ROOT_SHORT[rootOf(e)] || '') + ' / ' + e.path) + '</div>';
        if (isFile) {
            info += drow('Type', (e.ext || '').replace('.', '').toUpperCase() || '—') + drow('Size', L.fmt.bytes(e.size)) + (e.mtime ? drow('Modified', L.fmt.dateTime(e.mtime)) : '');
            if (isPreviewable(e.ext) && three.stats && three.entryKey === keyOf(e)) {
                info += drow('Triangles', fmtNum(three.stats.triangles)) + drow('Vertices', fmtNum(three.stats.vertices)) + drow('Meshes', fmtNum(three.stats.meshes));
            }
        } else {
            var de = treeCache[e.path];
            info += drow('Type', 'Folder') + drow('Items', de === undefined ? '…' : String(de.length)) + drow('Models', de === undefined ? '…' : String(countModels(de)));
        }
        if (model) {
            info += '<div class="hy-flags">' +
                '<button type="button" class="l-btn sm hy-flag' + (fl.starred ? ' is-on' : '') + '" data-act="star" aria-pressed="' + !!fl.starred + '">★ ' + (fl.starred ? 'Starred' : 'Star') + '</button>' +
                '<button type="button" class="l-btn sm hy-flag is-polish' + (fl.polish ? ' is-on' : '') + '" data-act="polish" aria-pressed="' + !!fl.polish + '">+ Needs polish</button>' +
            '</div>';
        }
        html += section('Info', info, fl.starred ? 'is-starred' : '');

        // View options
        if (isFile && isPreviewable(e.ext)) {
            html += section('View options',
                viewCheck('showTextures', 'Show textures', three.untexturedUrl && three.entryKey === keyOf(e) ? 'Swaps to the untextured file' : 'Embedded textures & materials') +
                viewCheck('wireframe', 'Wireframe', 'Show mesh edges') +
                viewCheck('showGrid', 'Grid', 'Ground grid') +
                viewCheck('autoRotate', 'Auto-rotate', 'Turntable') +
                viewCheck('matcap', 'Clay', 'Neutral material for form'));
        }

        // Games
        if (model) {
            var own = fl.games || [];
            var ct = conceptTagsFor(e.name);
            var inherited = ((ct && ct.games) || []).filter(function (g) { return own.indexOf(g) === -1; });
            var tags = own.map(function (g) {
                return '<span class="l-chip hy-tag">' + esc(gameLabel(g)) + '<button type="button" class="hy-tag-x" data-remove-game="' + esc(g) + '" aria-label="Remove ' + esc(gameLabel(g)) + '">' + L.icon('close', 12) + '</button></span>';
            }).concat(inherited.map(function (g) {
                return '<span class="l-chip hy-tag is-inherited" title="Tagged on the concept art">' + esc(gameLabel(g)) + ' · concept</span>';
            })).join('');
            html += section('Games', '<div class="hy-tags">' + (tags || '<span class="hy-hint">Not tagged — library only</span>') + '</div>' +
                gameSelect('data-add-game', '+ Add to game…', own.concat(inherited)));
        }

        // Concept art
        if (model) {
            var cb = baseName(e.name).replace(/_1$/, '').replace(/_\d{5}_?$/, '');
            html += section('Concept art', '<button type="button" class="hy-concept" data-act="compare" data-concept="' + esc(cb) + '" title="Compare with the 3D model">' +
                '<img alt="Concept art for ' + esc(cb) + '" src="/api/pipeline/concepts/find-art?name=' + encodeURIComponent(cb) + '" onerror="this.parentNode.outerHTML=\'<p class=&quot;hy-hint&quot;>No concept art found for this model.</p>\'"></button>' +
                '<p class="hy-hint">Click to compare side by side.</p>');
        }

        // Related files
        var rel = relatedFiles(e);
        if (rel.length) {
            html += section('Related files (' + rel.length + ')', rel.map(function (r) {
                return '<button type="button" class="hy-rel ' + kindClass(r) + '" data-related="' + esc(r.path) + '" title="' + esc(r.path) + '">' +
                    '<span class="hy-node-ico">' + fileIcon(r, 16) + '</span><span class="hy-rel-name">' + esc(r.name) + '</span><span class="hy-rel-size">' + L.fmt.bytes(r.size) + '</span></button>';
            }).join(''));
        }

        // Actions
        var acts = '<button type="button" class="l-btn" data-act="reveal">' + L.icon('folder', 16) + 'Reveal in Explorer</button>' +
            '<button type="button" class="l-btn ghost" data-act="copy">' + L.icon('code', 16) + 'Copy path</button>';
        if (model) {
            acts += rootOf(e) === 'project'
                ? '<button type="button" class="l-btn" data-act="approve">' + L.icon('check', 16) + 'Approve to shared assets</button>'
                : '<span title="Approval copies from the Lumina project folder only"><button type="button" class="l-btn" disabled>' + L.icon('check', 16) + 'Approve to shared assets</button></span>';
        }
        if (e.type === 'dir') {
            acts += '<button type="button" class="l-btn" data-act="grid">' + L.icon('grid', 16) + 'Show as grid</button>';
            var dirModels = (treeCache[e.path] || []).filter(function (x) { return x.type === 'file' && isModel(x.ext) && !isUntexturedVariant(x.name); });
            if (dirModels.length && rootOf(e) === 'project') acts += '<button type="button" class="l-btn" data-act="approve-all">' + L.icon('check', 16) + 'Approve all models (' + dirModels.length + ')</button>';
            var imgs = approvedImagesIn(e);
            acts += genButton(imgs.length ? 'Generate models (' + imgs.length + ')' : 'Generate models', imgs.length > 0, 'gen-folder');
        } else {
            acts += genButton('Generate 3D model', isApprovedConcept(e), 'gen-file');
        }
        if (isDeletable(e)) acts += '<button type="button" class="l-btn danger" data-act="delete">' + L.icon('trash', 16) + 'Delete' + (e.type === 'dir' ? ' folder' : '') + '</button>';
        html += section('Actions', '<div class="hy-actions">' + acts + '</div>');
        return html;
    }

    function viewCheck(key, label, hint) {
        return '<label class="l-check hy-opt"><input type="checkbox" data-viewopt="' + key + '"' + (viewOpts[key] ? ' checked' : '') + '>' +
            '<span class="hy-opt-text"><span>' + esc(label) + '</span><small>' + esc(hint) + '</small></span></label>';
    }

    function renderMultiDetail(list) {
        var files = list.filter(function (x) { return x.type === 'file'; });
        var total = files.reduce(function (s, x) { return s + (x.size || 0); }, 0);
        var models = selectedModelKeys();
        var concepts = list.filter(isApprovedConcept);
        var html = section(list.length + ' items selected',
            drow('Files', String(files.length)) + drow('Folders', String(list.length - files.length)) + drow('Total size', L.fmt.bytes(total)) +
            '<ul class="hy-multi-list">' + list.slice(0, 12).map(function (x) { return '<li>' + esc(x.name) + '</li>'; }).join('') +
            (list.length > 12 ? '<li class="hy-hint">… and ' + (list.length - 12) + ' more</li>' : '') + '</ul>');
        if (models.length) {
            html += section('Tag ' + models.length + ' model' + (models.length === 1 ? '' : 's'),
                gameSelect('data-multi-add', '+ Add all to game…') + gameSelect('data-multi-remove', '− Remove all from game…') +
                '<div class="hy-flags"><button type="button" class="l-btn sm" data-act="multi-star">★ Star all</button><button type="button" class="l-btn sm ghost" data-act="multi-unstar">☆ Unstar all</button></div>');
        }
        var acts = genButton(concepts.length ? 'Generate models (' + concepts.length + ')' : 'Generate models', concepts.length > 0 && concepts.length === list.length, 'gen-multi');
        if (list.every(isDeletable)) acts += '<button type="button" class="l-btn danger" data-act="delete-multi">' + L.icon('trash', 16) + 'Delete ' + list.length + ' item(s)</button>';
        acts += '<button type="button" class="l-btn ghost" data-act="clear-multi">' + L.icon('close', 16) + 'Clear selection</button>';
        return html + section('Actions', '<div class="hy-actions">' + acts + '</div>');
    }
    function selectedModelKeys() {
        return multiEntries().filter(function (x) { return x.type === 'file' && isModel(x.ext); }).map(keyOf);
    }

    function onDetailClick(ev) {
        var rm = ev.target.closest('[data-remove-game]');
        if (rm && selected) { updateFlags([keyOf(selected)], { removeGames: [rm.getAttribute('data-remove-game')] }); return; }
        var rel = ev.target.closest('[data-related]');
        if (rel) { selectEntry(findEntry(rel.getAttribute('data-related'))); return; }
        var b = ev.target.closest('[data-act]');
        if (!b || b.disabled) return;
        var act = b.getAttribute('data-act');
        var e = selected;
        switch (act) {
            case 'star': if (e) toggleFlag(keyOf(e), 'starred'); break;
            case 'polish': if (e) toggleFlag(keyOf(e), 'polish'); break;
            case 'reveal': if (e) L.busy(b, reveal({ root: rootOf(e), path: e.path })); break;
            case 'copy':
                if (e) copyText(e.path).then(function () { L.toast('Path copied', 'ok'); }, function () { L.toast('Could not copy', 'bad'); });
                break;
            case 'approve': if (e) L.busy(b, approve(e.path).then(function (d) { if (d) L.toast('Approved → ' + d.destination, 'ok'); })); break;
            case 'approve-all': if (e) approveAll(e, b); break;
            case 'grid': setViewMode('grid'); break;
            case 'compare': {
                var img = b.querySelector('img');
                if (img && img.naturalWidth && e) openComparison(img.src, e, b.getAttribute('data-concept') || e.name);
                break;
            }
            case 'gen-file': if (e) openGenerate([e.name]); break;
            case 'gen-folder': if (e) openGenerate(approvedImagesIn(e).map(function (x) { return x.name; })); break;
            case 'gen-multi': openGenerate(multiEntries().filter(isApprovedConcept).map(function (x) { return x.name; })); break;
            case 'delete': if (e) confirmDelete([e]); break;
            case 'delete-multi': confirmDelete(multiEntries()); break;
            case 'clear-multi': clearMulti(); break;
            case 'multi-star': updateFlags(selectedModelKeys(), { starred: true }); break;
            case 'multi-unstar': updateFlags(selectedModelKeys(), { starred: false }); break;
        }
    }

    function onDetailChange(ev) {
        var t = ev.target;
        if (t.hasAttribute('data-viewopt')) {
            viewOpts[t.getAttribute('data-viewopt')] = t.checked;
            savePrefs();
            applyViewOptions();
            return;
        }
        if (!t.value) return;
        var g = t.value, label = gameLabel(g);
        if (t.hasAttribute('data-add-game') && selected) updateFlags([keyOf(selected)], { addGames: [g] });
        else if (t.hasAttribute('data-multi-add')) {
            var keys = selectedModelKeys();
            updateFlags(keys, { addGames: [g] }).then(function () { L.toast('Tagged ' + keys.length + ' model(s) → ' + label, 'ok'); });
        } else if (t.hasAttribute('data-multi-remove')) {
            var k2 = selectedModelKeys();
            updateFlags(k2, { removeGames: [g] }).then(function () { L.toast('Removed ' + label + ' from ' + k2.length + ' model(s)', 'ok'); });
        }
        t.value = '';
    }

    /* ---- Approve / delete ---- */
    function approve(path) {
        return L.api('/api/assets/approve', { method: 'POST', body: { sourcePath: path, targetDir: 'shared_assets/3d' }, errorPrefix: 'Approve failed' })
            .catch(function () { return null; });
    }
    function approveAll(dirEntry, btn) {
        var models = (treeCache[dirEntry.path] || []).filter(function (x) { return x.type === 'file' && isModel(x.ext) && !isUntexturedVariant(x.name); });
        if (!models.length) { L.toast('No models to approve', 'warn'); return; }
        L.confirm('Copy ' + models.length + ' model(s) from ' + dirEntry.name + ' to shared_assets/3d?', { okLabel: 'Approve all' }).then(function (ok) {
            if (!ok) return;
            L.busy(btn, Promise.all(models.map(function (m) { return approve(m.path); })).then(function (res) {
                var good = res.filter(Boolean).length;
                L.toast('Approved ' + good + '/' + models.length + ' models', good === models.length ? 'ok' : 'warn');
            }));
        });
    }
    function confirmDelete(entries) {
        if (!entries.length) return;
        var body = '<p style="margin:0 0 10px">' + (entries.length === 1 ? 'Delete this ' + (entries[0].type === 'dir' ? 'folder' : 'file') : 'Delete these ' + entries.length + ' items') + '? This cannot be undone.</p>' +
            '<ul class="hy-del-list">' + entries.slice(0, 20).map(function (x) { return '<li>' + esc(x.path) + '</li>'; }).join('') +
            (entries.length > 20 ? '<li>… and ' + (entries.length - 20) + ' more</li>' : '') + '</ul>';
        L.modal({
            title: entries.length === 1 ? 'Delete ' + entries[0].name : 'Delete ' + entries.length + ' items',
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Delete', kind: 'danger', onClick: function () { executeDelete(entries); } }
            ]
        });
    }
    function executeDelete(entries) {
        var rootKey = rootOf(entries[0]);
        var paths = entries.map(function (x) { return x.path; });
        L.api('/api/assets/delete', { method: 'POST', body: { paths: paths, root: rootKey }, errorPrefix: 'Delete failed' }).then(function (d) {
            if (d.deleted) L.toast('Deleted ' + d.deleted + ' item(s)', 'ok');
            if (d.errors) L.toast(d.errors + ' item(s) could not be deleted', 'bad');
            paths.forEach(function (p) { delete multi[p]; if (selected && selected.path === p) selected = null; });
            var parents = {};
            paths.forEach(function (p) { parents[parentOf(p)] = true; });
            var chain = Promise.resolve();
            Object.keys(parents).forEach(function (dir) { chain = chain.then(function () { delete treeCache[dir]; return loadDirectory(dir); }); });
            return chain.then(function () { afterNav(); if (collection) refreshCollection(); });
        }).catch(function () {});
    }

    /* ============================================================
       GENERATION — POST /api/pipeline/generate (ComfyUI) + queue
       ============================================================ */
    function openGenerate(files) {
        files = (files || []).filter(Boolean);
        if (!files.length) { L.toast(GEN_HINT, 'warn'); return; }
        var body = document.createElement('div');
        body.className = 'hy-gen';
        body.innerHTML = '<div class="l-skeleton" style="height:44px;margin-bottom:8px"></div><div class="l-skeleton" style="height:44px;width:80%"></div><p class="hy-hint">Resolving model names…</p>';
        var assignments = null;
        var m = L.modal({
            title: 'Generate ' + files.length + ' 3D model' + (files.length === 1 ? '' : 's'),
            body: body,
            wide: files.length > 3,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Queue in ComfyUI', kind: 'primary', close: false, onClick: function () { submit(); return false; } }
            ]
        });
        var submitBtn = m.el.querySelector('.l-modal-foot .primary');
        submitBtn.disabled = true;

        Promise.all([
            L.api('/api/pipeline/generate/resolve-names', { method: 'POST', body: { files: files }, errorPrefix: 'Could not resolve model names' }),
            facePresets ? Promise.resolve({ presets: facePresets }) : L.api('/api/pipeline/generate/presets', { silent: true }).catch(function () { return { presets: DEFAULT_FACE_PRESETS }; })
        ]).then(function (res) {
            assignments = res[0].assignments || [];
            facePresets = res[1].presets || DEFAULT_FACE_PRESETS;
            var npc = facePresets.npc || 20000, player = facePresets.player || 85000;
            body.innerHTML =
                '<p class="hy-hint" style="margin-top:0">Each approved concept image is uploaded to ComfyUI and queued with the Hunyuan character workflow. The image then moves to pipeline/concepts/generated.</p>' +
                '<div class="l-table-wrap hy-gen-table"><table class="l-table"><thead><tr><th>Concept</th><th>Model name</th></tr></thead><tbody>' +
                assignments.map(function (a, i) {
                    return '<tr><td><span class="hy-gen-concept"><img alt="" src="' + esc(fileUrl(PATHS.approved + '/' + a.file, 'project')) + '"><span>' + esc(a.file) + '</span></span></td>' +
                        '<td><input class="l-input hy-gen-name" data-i="' + i + '" value="' + esc(a.modelName) + '" aria-label="Model name for ' + esc(a.file) + '" spellcheck="false"></td></tr>';
                }).join('') + '</tbody></table></div>' +
                '<div class="hy-gen-opts"><label class="l-field">Face count<select class="l-select hy-gen-preset">' +
                    '<option value="' + npc + '">NPC — ' + npc.toLocaleString() + ' faces</option>' +
                    '<option value="' + player + '">Player character — ' + player.toLocaleString() + ' faces</option>' +
                    '<option value="custom">Custom…</option></select></label>' +
                '<label class="l-field hy-gen-custom" hidden>Custom faces<input type="number" class="l-input" min="1000" max="200000" step="1000" value="' + npc + '"></label></div>';
            var preset = body.querySelector('.hy-gen-preset');
            preset.addEventListener('change', function () { body.querySelector('.hy-gen-custom').hidden = preset.value !== 'custom'; });
            submitBtn.disabled = !assignments.length;
        }).catch(function (err) {
            body.innerHTML = '<div class="l-empty"><h3>Could not prepare generation</h3><p>' + esc(err.message) + '</p></div>';
        });

        function submit() {
            if (!assignments || !assignments.length) return;
            var preset = body.querySelector('.hy-gen-preset').value;
            var faceCount = preset === 'custom' ? parseInt(body.querySelector('.hy-gen-custom input').value, 10) || 20000 : parseInt(preset, 10);
            var jobs = assignments.map(function (a, i) {
                var input = body.querySelector('.hy-gen-name[data-i="' + i + '"]');
                return { modelName: ((input && input.value) || a.modelName).trim(), faceCount: faceCount, imageFile: a.file };
            });
            if (jobs.some(function (j) { return !/^[A-Za-z0-9_\-]+$/.test(j.modelName); })) {
                L.toast('Model names may only contain letters, numbers, - and _', 'warn');
                return;
            }
            submitBtn.disabled = true;
            submitBtn.textContent = 'Queuing…';
            runJobs(jobs).then(function (r) {
                m.close();
                if (r.ok) L.toast(r.ok + ' model' + (r.ok === 1 ? '' : 's') + ' queued in ComfyUI', 'ok');
                if (r.failed) L.toast(r.failed + ' job(s) failed: ' + r.lastError, 'bad');
                if (r.ok) {
                    // The concept images moved to pipeline/concepts/generated
                    delete treeCache[PATHS.approved];
                    if (navRoot === 'project') loadDirectory(PATHS.approved).then(function () { refreshTree(); updateDetail(); if (viewMode === 'grid') renderGrid(); });
                    queue.pending += r.ok;
                    queue.offline = false;
                    renderQueue();
                    startQueuePoll(true);
                }
            });
        }
    }

    function runJobs(jobs) {
        var res = { ok: 0, failed: 0, lastError: '' };
        return jobs.reduce(function (chain, job) {
            return chain.then(function () {
                return L.api('/api/pipeline/generate', { method: 'POST', body: job, silent: true })
                    .then(function () { res.ok++; })
                    .catch(function (err) { res.failed++; res.lastError = job.imageFile + ' — ' + err.message; });
            });
        }, Promise.resolve()).then(function () { return res; });
    }

    function startQueuePoll(immediate) {
        if (stopQueuePoll) stopQueuePoll();
        stopQueuePoll = L.poll(hostTab, function () { checkQueue(false); }, 4000, { immediate: !!immediate });
    }
    function checkQueue(manual) {
        return L.api('/api/pipeline/generate/queue', { silent: true }).then(function (d) {
            var running = (d.queue_running || []).length, pending = (d.queue_pending || []).length;
            var hadJobs = queue.running + queue.pending > 0;
            queue = { running: running, pending: pending, offline: false, checked: true };
            renderQueue();
            if (running + pending === 0) {
                if (stopQueuePoll) { stopQueuePoll(); stopQueuePoll = null; }
                if (hadJobs) L.toast('ComfyUI queue finished — new models land in ComfyUI output', 'ok', {
                    action: { label: 'Open output', onClick: function () { var l = LOCATIONS.filter(function (x) { return x.id === 'output'; })[0]; navigateTo(l.path, l.root, { filter: l.filter, sort: l.sort }); } }
                });
            } else if (!stopQueuePoll) {
                startQueuePoll(false);
            }
        }).catch(function () {
            queue = { running: 0, pending: 0, offline: true, checked: true };
            renderQueue(manual);
            if (stopQueuePoll) { stopQueuePoll(); stopQueuePoll = null; }
            if (manual) L.toast('ComfyUI is not reachable', 'warn');
        });
    }
    function renderQueue(showOffline) {
        if (!els.queue) return;
        var n = queue.running + queue.pending;
        if (n) {
            els.queue.hidden = false;
            els.queue.className = 'l-pill accent hy-queue';
            els.queue.innerHTML = '<span class="l-dot accent hy-pulse"></span>Generating · ' + queue.running + ' running' + (queue.pending ? ' · ' + queue.pending + ' queued' : '');
            els.queue.title = 'ComfyUI queue — click to refresh';
        } else if (queue.offline && showOffline) {
            els.queue.hidden = false;
            els.queue.className = 'l-pill warn hy-queue';
            els.queue.innerHTML = '<span class="l-dot warn"></span>ComfyUI offline';
            els.queue.title = 'Click to check again';
        } else {
            els.queue.hidden = true;
        }
    }

    /* ============================================================
       KEYBOARD + GAMEPAD
       ============================================================ */
    function moveSelection(dir) {
        if (viewMode === 'grid') {
            var tiles = Array.prototype.slice.call(els.grid.querySelectorAll('.hy-tile:not(.is-skel):not(.is-up)'));
            if (!tiles.length) return;
            var cur = tiles.findIndex(function (t) { return t.classList.contains('is-selected'); });
            var next = tiles[Math.max(0, Math.min(tiles.length - 1, cur === -1 ? 0 : cur + dir))];
            next.click();
            next.scrollIntoView({ block: 'nearest' });
            return;
        }
        var nodes = Array.prototype.slice.call(els.treeScroll.querySelectorAll('.hy-node[data-path], .hy-node[data-ckey]'));
        if (!nodes.length) return;
        var i = nodes.findIndex(function (n) { return n.classList.contains('is-selected'); });
        var n2 = nodes[Math.max(0, Math.min(nodes.length - 1, i === -1 ? 0 : i + dir))];
        var ck = n2.getAttribute('data-ckey');
        if (ck) selectEntry(collectionItems.filter(function (x) { return x.key === ck; })[0]);
        else selectEntry(findEntry(n2.getAttribute('data-path')));
        n2 = els.treeScroll.querySelector('.hy-node.is-selected');
        if (n2) n2.scrollIntoView({ block: 'nearest' });
    }
    function activate() {
        if (!selected) return;
        if (selected.type === 'dir') {
            if (viewMode === 'grid') openFolder(selected.path); else toggleDir(selected.path);
        } else if (viewMode === 'grid') setViewMode('viewer');
    }
    function isShown() { return visible && root && root.offsetParent !== null; }
    function onKey(e) {
        if (!isShown()) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target && e.target.closest && e.target.closest('canvas')) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); moveSelection(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); moveSelection(-1); }
        else if (e.key === 'Enter' && !(e.target && e.target.closest && e.target.closest('button'))) { e.preventDefault(); activate(); }
        else if (e.key === 'g' || e.key === 'G') setViewMode(viewMode === 'grid' ? 'viewer' : 'grid');
    }
    function onPad(e) {
        if (!e.detail || (e.detail.tab !== 'hunyuan' && e.detail.tab !== 'pipeline') || !isShown()) return;
        var b = e.detail.button;
        if (b === 'down' || b === 'right') moveSelection(1);
        else if (b === 'up' || b === 'left') moveSelection(-1);
        else if (b === 'A') activate();
        else if (b === 'X') setViewMode(viewMode === 'grid' ? 'viewer' : 'grid');
    }

    /* ============================================================
       LIFECYCLE
       ============================================================ */
    function init(container) {
        if (root) return;
        loadPrefs();
        buildSkeleton(container || document.getElementById('mode-hunyuan'));
        afterNav();
        loadGames();
        loadModelFlags().then(function () { refreshTree(); updateDetail(); loadCollectionCounts(); });
        // Open assets/models/hunyuan on first load
        loadDirectory('')
            .then(function () { expanded.assets = true; return loadDirectory('assets'); })
            .then(function () { expanded['assets/models'] = true; return loadDirectory('assets/models'); })
            .then(function () { expanded[PATHS.hunyuan] = true; return loadDirectory(PATHS.hunyuan); })
            .then(function () { refreshTree(); if (viewMode === 'grid') renderGrid(); })
            .catch(function () { refreshTree(); });
    }

    function onShow() {
        if (!root) return;
        visible = true;
        hostTab = L.tabs.current() || 'hunyuan';
        resizeRenderer();
        if (viewMode === 'viewer' && selected && selected.type === 'file' && isPreviewable(selected.ext)) startLoop();
        // Resume queue polling where we are now shown (Hunyuan tab or Pipeline → Generated)
        if (stopQueuePoll) { stopQueuePoll(); stopQueuePoll = null; }
        if (!queue.checked || queue.running + queue.pending > 0) checkQueue(false);
    }

    function onHide() {
        visible = false;
        rememberCamera();
        stopLoop();
        if (stopQueuePoll) { stopQueuePoll(); stopQueuePoll = null; }
        L.closeMenu && L.closeMenu();
    }

    function refresh() { return root ? refreshAll() : Promise.resolve(); }

    return { init: init, onShow: onShow, onHide: onHide, refresh: refresh };
})();
