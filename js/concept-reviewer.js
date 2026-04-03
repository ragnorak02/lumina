/* ============================================================
   concept-reviewer.js — Concept Art Reviewer for LUMINA Pipeline
   Features:
     - Thumbnail grid of concept art images
     - Folder tabs (Pending Review / Curated / Rejected)
     - Multi-select (click, Ctrl+click, Shift+click)
     - Lightbox full-size preview with keyboard nav
     - Approve / Reject workflow with API calls
     - Toast notifications and status bar
   ============================================================ */

window.ConceptReviewer = (function () {
    'use strict';

    /* ---- Constants ---- */
    var STYLE_ID = 'concept-reviewer-styles';
    var API_BASE = '/api/pipeline/concepts';
    var FOLDERS = {
        __starred:    { key: '__starred',   label: 'True Template', color: '#f59e0b', virtual: true },
        __all:        { key: '__all',       label: 'All',           color: '#8b5cf6', virtual: true },
        unapproved:   { key: 'unapproved', label: 'Unapproved',    color: '#eab308' },
        approved:     { key: 'approved',    label: 'Approved',       color: '#22c55e' },
        generated:    { key: 'generated',   label: 'Generated',     color: '#00c8ff' },
        rejected:     { key: 'rejected',    label: 'Rejected',      color: '#ef4444' }
    };
    var FOLDER_PATHS = {
        unapproved:   'pipeline/concepts/unapproved',
        approved:     'pipeline/concepts/approved',
        generated:    'pipeline/concepts/generated',
        rejected:     'pipeline/concepts/rejected'
    };

    /* ---- State ---- */
    var containerEl = null;
    var rootEl = null;
    var currentFolder = 'unapproved';
    var images = [];
    var counts = { __starred: 0, __all: 0, unapproved: 0, approved: 0, generated: 0, rejected: 0 };
    var selectedSet = {};       // { filename: true }
    var lastClickedIndex = -1;  // for shift+click range select
    var displayOrder = [];      // flat array of images in grouped display order
    var lightboxOpen = false;
    var lightboxIndex = -1;
    var loading = false;
    var visible = false;
    var filterClass = '';       // e.g. 'warrior', 'bandit', 'pirate'
    var filterGender = '';      // 'Male' or 'Female'
    var sortMode = 'date-desc'; // 'group' (grouped rows) | 'name-asc' | 'name-desc' | 'date-desc' (default) | 'date-asc'
    var hoverPreviewEl = null;   // floating hover preview element
    var contextMenuEl = null;    // right-click context menu element
    var metadata = {};           // { [filename]: { starred, games, packages, farthestStage } }
    var conceptPackages = {};    // { [pkgId]: { id, name, color, created } }
    var gamesList = [];          // from /api/games
    var threeLoaded = false;     // Three.js scripts loaded
    var threeLoading = false;    // currently loading scripts
    var hoverScene = null;       // shared Three.js hover scene
    var hoverCamera = null;
    var hoverRenderer = null;
    var hoverControls = null;
    var hoverAnimId = null;
    var hoverModel = null;       // currently loaded model in hover preview

    /**
     * Parse camelCase filenames like "warriorFemale1.png" into { className, gender, number }
     */
    function parseFilename(filename) {
        var base = filename.replace(/\.[^.]+$/, ''); // strip extension
        var match = base.match(/^([a-z]+?)(Male|Female)(\d+)$/i);
        if (!match) return { className: base, gender: '', number: 0 };
        return {
            className: match[1].toLowerCase(),
            gender: match[2],        // 'Male' or 'Female'
            number: parseInt(match[3]) || 0
        };
    }

    /**
     * Extract unique class names and genders from current images
     */
    function getFilterOptions() {
        var classes = {};
        var genders = {};
        for (var i = 0; i < images.length; i++) {
            var p = parseFilename(images[i].filename);
            if (p.className) classes[p.className] = true;
            if (p.gender) genders[p.gender] = true;
        }
        return {
            classes: Object.keys(classes).sort(),
            genders: Object.keys(genders).sort()
        };
    }

    /**
     * Get filtered image list based on current filters
     */
    function getFilteredImages() {
        var list = images;
        if (filterClass || filterGender) {
            list = list.filter(function (img) {
                var p = parseFilename(img.filename);
                if (filterClass && p.className !== filterClass) return false;
                if (filterGender && p.gender !== filterGender) return false;
                return true;
            });
        }
        // Apply sort — make a copy to avoid mutating original
        list = list.slice();
        if (sortMode === 'name-asc') {
            list.sort(function (a, b) { return a.filename.localeCompare(b.filename); });
        } else if (sortMode === 'name-desc') {
            list.sort(function (a, b) { return b.filename.localeCompare(a.filename); });
        } else if (sortMode === 'date-desc') {
            list.sort(function (a, b) { return (b.modified || '').localeCompare(a.modified || ''); });
        } else if (sortMode === 'date-asc') {
            list.sort(function (a, b) { return (a.modified || '').localeCompare(b.modified || ''); });
        } else {
            // 'group' mode — sort by name for consistent group ordering
            list.sort(function (a, b) { return a.filename.localeCompare(b.filename); });
        }
        return list;
    }

    /**
     * Group images by className+gender for row-based display
     */
    function groupImages(imageList) {
        var groups = {};
        var otherImages = [];

        for (var i = 0; i < imageList.length; i++) {
            var img = imageList[i];
            var p = parseFilename(img.filename);
            if (p.gender) {
                var key = p.className + p.gender;
                if (!groups[key]) {
                    groups[key] = {
                        key: key,
                        className: p.className,
                        gender: p.gender,
                        label: p.className.charAt(0).toUpperCase() + p.className.slice(1) + ' ' + p.gender,
                        images: []
                    };
                }
                groups[key].images.push(img);
            } else {
                otherImages.push(img);
            }
        }

        var sorted = Object.keys(groups).sort().map(function (k) { return groups[k]; });

        if (otherImages.length > 0) {
            sorted.push({
                key: '_other',
                className: '',
                gender: '',
                label: 'Other',
                images: otherImages
            });
        }

        return sorted;
    }

    /* ---- Helpers ---- */
    function esc(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function formatSize(bytes) {
        if (!bytes || bytes <= 0) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function formatDate(dateStr) {
        if (!dateStr) return '';
        var d = new Date(dateStr);
        if (isNaN(d.getTime())) return '';
        var now = new Date();
        var diff = now - d;
        if (diff < 60000) return 'Just now';
        if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
        if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
        if (diff < 604800000) return Math.floor(diff / 86400000) + 'd ago';
        return d.toLocaleDateString();
    }

    function selectedCount() {
        var n = 0;
        for (var k in selectedSet) {
            if (selectedSet.hasOwnProperty(k)) n++;
        }
        return n;
    }

    function selectedFiles() {
        var arr = [];
        for (var k in selectedSet) {
            if (selectedSet.hasOwnProperty(k)) arr.push(k);
        }
        return arr;
    }

    /* ---- Toast (reuses dashboard #toast if available, otherwise internal) ---- */
    var toastTimer = null;
    function showToast(msg, type) {
        var t = document.getElementById('toast');
        if (t) {
            t.textContent = msg;
            t.className = (type || 'info') + ' show';
            clearTimeout(toastTimer);
            toastTimer = setTimeout(function () { t.classList.remove('show'); }, 4000);
            return;
        }
        // Fallback: internal toast
        var ft = rootEl && rootEl.querySelector('.cr-toast');
        if (!ft) return;
        ft.textContent = msg;
        ft.className = 'cr-toast cr-toast-' + (type || 'info') + ' cr-toast-show';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { ft.classList.remove('cr-toast-show'); }, 4000);
    }

    /* ============================================================
       STYLES
       ============================================================ */
    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;

        var css = '';

        /* Root container */
        css += '.cr-root { display:flex; flex-direction:column; height:100%; background:#0a0a12; color:#e0dce8; font-family:"Segoe UI",system-ui,-apple-system,sans-serif; position:relative; }';

        /* Toolbar */
        css += '.cr-toolbar { display:flex; align-items:center; gap:8px; padding:10px 16px; border-bottom:1px solid rgba(255,255,255,0.06); background:rgba(10,10,18,0.95); flex-shrink:0; flex-wrap:wrap; }';
        css += '.cr-folder-tabs { display:flex; gap:2px; }';
        css += '.cr-folder-tab { background:none; border:1px solid rgba(255,255,255,0.08); border-radius:6px; padding:6px 14px; font-family:inherit; font-size:12px; font-weight:600; color:#6a6480; cursor:pointer; transition:all 0.2s; display:flex; align-items:center; gap:6px; }';
        css += '.cr-folder-tab:hover { color:#b8b0a0; border-color:rgba(255,255,255,0.15); background:rgba(255,255,255,0.03); }';
        css += '.cr-folder-tab.active { color:#f0c850; border-color:rgba(212,175,55,0.4); background:rgba(240,200,80,0.08); }';
        css += '.cr-folder-count { font-size:10px; padding:1px 6px; border-radius:10px; background:rgba(255,255,255,0.08); color:#8a84a0; font-weight:700; }';
        css += '.cr-folder-tab.active .cr-folder-count { background:rgba(212,175,55,0.2); color:#f0c850; }';
        css += '.cr-toolbar-sep { width:1px; height:24px; background:rgba(255,255,255,0.06); margin:0 4px; }';
        css += '.cr-toolbar-btn { background:rgba(21,19,38,0.9); border:1px solid rgba(255,255,255,0.08); border-radius:6px; padding:6px 12px; font-family:inherit; font-size:11px; font-weight:600; color:#8a84a0; cursor:pointer; transition:all 0.15s; text-transform:uppercase; letter-spacing:0.03em; }';
        css += '.cr-toolbar-btn:hover { border-color:#d4af37; color:#d4af37; }';
        css += '.cr-toolbar-btn:disabled { opacity:0.3; cursor:default; }';
        css += '.cr-toolbar-btn:disabled:hover { border-color:rgba(255,255,255,0.08); color:#8a84a0; }';
        css += '.cr-btn-approve { background:rgba(34,197,94,0.1); border-color:rgba(34,197,94,0.3); color:#22c55e; }';
        css += '.cr-btn-approve:hover:not(:disabled) { background:rgba(34,197,94,0.2); border-color:#22c55e; color:#22c55e; }';
        css += '.cr-btn-reject { background:rgba(239,68,68,0.1); border-color:rgba(239,68,68,0.3); color:#ef4444; }';
        css += '.cr-btn-reject:hover:not(:disabled) { background:rgba(239,68,68,0.2); border-color:#ef4444; color:#ef4444; }';
        css += '.cr-btn-moveback { background:rgba(168,85,247,0.1); border-color:rgba(168,85,247,0.3); color:#a855f7; }';
        css += '.cr-btn-moveback:hover:not(:disabled) { background:rgba(168,85,247,0.2); border-color:#a855f7; color:#a855f7; }';
        css += '.cr-btn-sync { background:rgba(0,200,255,0.1); border-color:rgba(0,200,255,0.3); color:#00c8ff; }';
        css += '.cr-btn-sync:hover:not(:disabled) { background:rgba(0,200,255,0.2); border-color:#00c8ff; color:#00c8ff; }';
        css += '.cr-toolbar-spacer { flex:1; }';

        /* Grid */
        css += '.cr-grid-wrap { flex:1; overflow-y:auto; padding:16px; min-height:0; }';
        css += '.cr-grid-wrap::-webkit-scrollbar { width:6px; }';
        css += '.cr-grid-wrap::-webkit-scrollbar-track { background:transparent; }';
        css += '.cr-grid-wrap::-webkit-scrollbar-thumb { background:rgba(212,175,55,0.15); border-radius:3px; }';
        css += '.cr-grid-wrap::-webkit-scrollbar-thumb:hover { background:rgba(212,175,55,0.3); }';
        css += '.cr-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(180px, 1fr)); gap:12px; }';

        /* Group headers */
        css += '.cr-group { margin-bottom:20px; }';
        css += '.cr-group-header { display:flex; align-items:center; gap:10px; padding:4px 0 8px; }';
        css += '.cr-group-check { width:18px; height:18px; cursor:pointer; accent-color:#d4af37; flex-shrink:0; }';
        css += '.cr-group-label { font-size:13px; font-weight:600; color:#b8b0a0; text-transform:capitalize; letter-spacing:0.02em; }';
        css += '.cr-group-count { font-size:11px; color:#6a6480; }';
        css += '.cr-group-selected { font-size:11px; color:#d4af37; font-weight:600; }';

        /* Sort buttons */
        css += '.cr-sort { display:flex; gap:2px; align-items:center; }';
        css += '.cr-sort-btn { padding:3px 8px; font-size:10px; font-weight:600; letter-spacing:0.5px; text-transform:uppercase; border:1px solid rgba(255,255,255,0.08); border-radius:4px; background:transparent; color:#6a6450; cursor:pointer; transition:all 0.15s; font-family:inherit; }';
        css += '.cr-sort-btn:hover { color:#d4af37; border-color:rgba(212,175,55,0.3); }';
        css += '.cr-sort-btn.active { color:#f0c850; background:rgba(212,175,55,0.12); border-color:rgba(212,175,55,0.3); }';

        /* Thumbnail card */
        css += '.cr-thumb { position:relative; border-radius:8px; overflow:hidden; border:2px solid rgba(255,255,255,0.06); background:#12101f; cursor:pointer; transition:all 0.2s; }';
        css += '.cr-thumb:hover { border-color:rgba(212,175,55,0.3); transform:translateY(-2px); box-shadow:0 4px 16px rgba(0,0,0,0.4); }';
        css += '.cr-thumb.selected { border-color:#c9a84c; box-shadow:0 0 0 1px #c9a84c, 0 4px 16px rgba(212,175,55,0.2); }';
        css += '.cr-thumb-img-wrap { width:100%; aspect-ratio:1/1; overflow:hidden; background:#0d0b18; position:relative; }';
        css += '.cr-thumb-img { width:100%; height:100%; object-fit:cover; display:block; transition:transform 0.3s; }';
        css += '.cr-thumb:hover .cr-thumb-img { transform:scale(1.05); }';

        /* Hover preview - enlarged floating card */
        css += '.cr-hover-preview { position:fixed; z-index:10000; pointer-events:none; border-radius:12px; overflow:hidden; background:#12101f; border:2px solid rgba(212,175,55,0.5); box-shadow:0 16px 64px rgba(0,0,0,0.85), 0 0 0 1px rgba(212,175,55,0.2); opacity:0; transition:opacity 0.15s ease; }';
        css += '.cr-hover-preview.visible { opacity:1; }';
        css += '.cr-hover-preview.has-3d { pointer-events:auto; }';
        css += '.cr-hover-preview img { width:100%; height:100%; object-fit:cover; display:block; }';
        css += '.cr-hover-preview .cr-hover-name { padding:6px 10px; font-size:13px; color:#e0dce8; font-weight:600; background:rgba(0,0,0,0.5); text-align:center; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }';
        css += '.cr-hover-split { display:flex; width:100%; height:100%; }';
        css += '.cr-hover-3d { flex:1; min-width:0; background:#2a2a3a; position:relative; }';
        css += '.cr-hover-3d canvas { width:100% !important; height:100% !important; display:block; }';
        css += '.cr-hover-2d { width:35%; flex-shrink:0; background:#0d0b18; display:flex; align-items:center; justify-content:center; border-left:1px solid rgba(255,255,255,0.08); }';
        css += '.cr-hover-2d img { max-width:100%; max-height:100%; object-fit:contain; }';

        /* Generated card — 3D model thumbnail / waiting state */
        css += '.cr-thumb-3d-wrap { width:100%; aspect-ratio:1/1; overflow:hidden; background:#2a2a3a; position:relative; display:flex; align-items:center; justify-content:center; }';
        css += '.cr-thumb-3d-wrap img { width:100%; height:100%; object-fit:cover; display:block; }';
        css += '.cr-waiting-overlay { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; background:rgba(13,11,24,0.7); }';
        css += '.cr-waiting-text { font-size:10px; color:#6a6480; text-transform:uppercase; letter-spacing:0.5px; font-weight:600; margin-top:6px; }';

        /* Flip card for generated tab */
        css += '.cr-thumb-img-wrap .cr-face { position:absolute; inset:0; backface-visibility:hidden; transition:opacity 0.35s ease; }';
        css += '.cr-thumb-img-wrap .cr-face img { width:100%; height:100%; object-fit:cover; display:block; }';
        css += '.cr-thumb-img-wrap .cr-face-back { opacity:0; }';
        css += '.cr-thumb-img-wrap.flipped .cr-face-front { opacity:0; }';
        css += '.cr-thumb-img-wrap.flipped .cr-face-back { opacity:1; }';
        css += '.cr-thumb-actions { position:absolute; top:6px; right:6px; display:flex; gap:4px; z-index:10; opacity:0; transition:opacity 0.15s; }';
        css += '.cr-thumb:hover .cr-thumb-actions { opacity:1; }';
        css += '.cr-thumb-action-btn { width:26px; height:26px; border-radius:5px; border:1px solid rgba(255,255,255,0.15); background:rgba(0,0,0,0.7); color:#b8b0a0; font-size:13px; cursor:pointer; display:flex; align-items:center; justify-content:center; transition:all 0.15s; padding:0; line-height:1; }';
        css += '.cr-thumb-action-btn:hover { background:rgba(212,175,55,0.25); border-color:rgba(212,175,55,0.4); color:#f0c850; }';
        css += '.cr-model-badge { position:absolute; bottom:6px; left:6px; background:rgba(0,200,255,0.15); border:1px solid rgba(0,200,255,0.3); color:#00c8ff; font-size:9px; font-weight:700; padding:2px 6px; border-radius:4px; text-transform:uppercase; letter-spacing:0.3px; z-index:10; }';
        css += '.cr-no-model-badge { position:absolute; bottom:6px; left:6px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); color:#6a6480; font-size:9px; font-weight:600; padding:2px 6px; border-radius:4px; text-transform:uppercase; letter-spacing:0.3px; z-index:10; }';

        /* Enlarged lightbox overlay for single card */
        css += '.cr-enlarged-overlay { position:fixed; inset:0; z-index:2000; background:rgba(0,0,0,0.88); display:flex; align-items:center; justify-content:center; gap:24px; padding:40px; }';
        css += '.cr-enlarged-card { max-width:480px; max-height:80vh; border-radius:12px; overflow:hidden; background:#12101f; border:2px solid rgba(212,175,55,0.3); box-shadow:0 12px 48px rgba(0,0,0,0.6); display:flex; flex-direction:column; }';
        css += '.cr-enlarged-img { width:100%; max-height:65vh; object-fit:contain; background:#0d0b18; }';
        css += '.cr-enlarged-info { padding:12px 16px; border-top:1px solid rgba(255,255,255,0.06); }';
        css += '.cr-enlarged-name { font-size:14px; color:#e0dce8; font-weight:600; margin-bottom:4px; }';
        css += '.cr-enlarged-meta { font-size:11px; color:#6a6480; }';
        css += '.cr-enlarged-close { position:fixed; top:16px; right:20px; background:none; border:none; color:#8a84a0; font-size:28px; cursor:pointer; z-index:2001; padding:4px 8px; transition:color 0.15s; }';
        css += '.cr-enlarged-close:hover { color:#e0dce8; }';
        css += '.cr-enlarged-tabs { display:flex; gap:4px; padding:8px 16px 0; }';
        css += '.cr-enlarged-tab { padding:4px 12px; font-size:11px; font-weight:600; border:1px solid rgba(255,255,255,0.08); border-radius:5px; background:transparent; color:#6a6450; cursor:pointer; transition:all 0.15s; font-family:inherit; text-transform:uppercase; letter-spacing:0.3px; }';
        css += '.cr-enlarged-tab.active { color:#f0c850; background:rgba(212,175,55,0.12); border-color:rgba(212,175,55,0.3); }';
        css += '.cr-enlarged-tab:hover { color:#d4af37; border-color:rgba(212,175,55,0.3); }';
        css += '.cr-thumb-info { padding:8px 10px; }';
        css += '.cr-thumb-name { font-size:11px; color:#e0dce8; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-weight:500; }';
        css += '.cr-thumb-meta { display:flex; justify-content:space-between; align-items:center; margin-top:3px; }';
        css += '.cr-thumb-size { font-size:10px; color:#6a6480; }';
        css += '.cr-thumb-date { font-size:10px; color:#6a6480; }';
        css += '.cr-thumb-check { position:absolute; top:8px; left:8px; width:22px; height:22px; border-radius:4px; border:2px solid rgba(255,255,255,0.35); background:rgba(0,0,0,0.6); display:flex; align-items:center; justify-content:center; font-size:13px; color:transparent; transition:all 0.15s; cursor:pointer; z-index:10; }';
        css += '.cr-thumb:hover .cr-thumb-check { border-color:rgba(255,255,255,0.55); background:rgba(0,0,0,0.7); }';
        css += '.cr-thumb.selected .cr-thumb-check { border-color:#c9a84c; background:rgba(201,168,76,0.3); color:#f0c850; }';

        /* Star and folder badges */
        css += '.cr-star-badge { position:absolute; top:8px; right:8px; color:#f59e0b; font-size:16px; z-index:10; text-shadow:0 1px 3px rgba(0,0,0,0.6); pointer-events:none; }';
        css += '.cr-folder-badge { font-size:9px; font-weight:700; text-transform:uppercase; letter-spacing:0.3px; }';
        css += '.cr-folder-tab.virtual { font-style:italic; }';

        /* Empty state */
        css += '.cr-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; color:#3a3530; padding:40px; text-align:center; }';
        css += '.cr-empty-icon { font-size:3rem; margin-bottom:12px; opacity:0.3; }';
        css += '.cr-empty h3 { font-size:1rem; font-weight:600; letter-spacing:0.1em; text-transform:uppercase; color:#4a4540; margin-bottom:6px; }';
        css += '.cr-empty p { font-size:12px; color:#3a3530; max-width:360px; line-height:1.5; }';
        css += '.cr-empty code { background:rgba(255,255,255,0.06); padding:2px 6px; border-radius:3px; font-size:11px; color:#6a6480; }';

        /* Loading */
        css += '.cr-loading { display:flex; align-items:center; justify-content:center; height:100%; color:#6a6480; font-size:13px; }';
        css += '.cr-loading-spinner { display:inline-block; width:18px; height:18px; border:2px solid rgba(212,175,55,0.2); border-top-color:#d4af37; border-radius:50%; margin-right:10px; animation:cr-spin 0.8s linear infinite; }';
        css += '@keyframes cr-spin { to { transform:rotate(360deg); } }';

        /* Context menu */
        css += '.cr-ctx-menu { position:fixed; z-index:3000; min-width:200px; background:#1a1730; border:1px solid rgba(255,255,255,0.12); border-radius:8px; box-shadow:0 8px 32px rgba(0,0,0,0.7); padding:4px 0; font-size:12px; font-family:inherit; }';
        css += '.cr-ctx-item { padding:7px 14px; color:#b8b0a0; cursor:pointer; display:flex; align-items:center; gap:8px; transition:background 0.1s; position:relative; white-space:nowrap; }';
        css += '.cr-ctx-item:hover { background:rgba(212,175,55,0.12); color:#f0c850; }';
        css += '.cr-ctx-item.disabled { opacity:0.35; pointer-events:none; }';
        css += '.cr-ctx-sep { height:1px; background:rgba(255,255,255,0.06); margin:4px 0; }';
        css += '.cr-ctx-arrow { margin-left:auto; font-size:10px; color:#6a6480; }';
        css += '.cr-ctx-check { width:14px; text-align:center; font-size:11px; }';
        css += '.cr-ctx-sub { position:fixed; min-width:180px; background:#1a1730; border:1px solid rgba(255,255,255,0.12); border-radius:8px; box-shadow:0 8px 32px rgba(0,0,0,0.7); padding:4px 0; font-size:12px; z-index:3001; font-family:inherit; }';
        css += '.cr-ctx-sub .cr-ctx-item { padding:6px 12px; }';

        /* Package creation modal */
        css += '.cr-pkg-modal { position:fixed; inset:0; z-index:3500; background:rgba(0,0,0,0.6); display:flex; align-items:center; justify-content:center; }';
        css += '.cr-pkg-dialog { background:#1a1730; border:1px solid rgba(212,175,55,0.3); border-radius:12px; padding:20px; min-width:320px; box-shadow:0 12px 48px rgba(0,0,0,0.6); }';
        css += '.cr-pkg-dialog h3 { margin:0 0 12px; font-size:14px; color:#e0dce8; font-weight:600; }';
        css += '.cr-pkg-dialog input { width:100%; padding:8px 10px; border-radius:6px; border:1px solid rgba(255,255,255,0.12); background:rgba(0,0,0,0.3); color:#e0dce8; font-size:13px; font-family:inherit; box-sizing:border-box; margin-bottom:12px; }';
        css += '.cr-pkg-colors { display:flex; gap:6px; margin-bottom:14px; }';
        css += '.cr-pkg-swatch { width:24px; height:24px; border-radius:50%; cursor:pointer; border:2px solid transparent; transition:border-color 0.15s; }';
        css += '.cr-pkg-swatch.active { border-color:#fff; }';
        css += '.cr-pkg-actions { display:flex; gap:8px; justify-content:flex-end; }';
        css += '.cr-pkg-actions button { padding:6px 16px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; border:1px solid; font-family:inherit; transition:all 0.15s; }';
        css += '.cr-pkg-btn-cancel { background:transparent; color:#8a84a0; border-color:rgba(255,255,255,0.1); }';
        css += '.cr-pkg-btn-create { background:rgba(212,175,55,0.15); color:#f0c850; border-color:rgba(212,175,55,0.3); }';
        css += '.cr-pkg-btn-create:hover { background:rgba(212,175,55,0.3); }';

        /* Lightbox metadata tags */
        css += '.cr-lightbox-meta-row { display:flex; align-items:center; gap:12px; padding:6px 24px; background:rgba(10,10,18,0.95); border-top:1px solid rgba(255,255,255,0.04); width:100%; flex-shrink:0; flex-wrap:wrap; }';
        css += '.cr-lightbox-stage { font-size:11px; color:#b8b0a0; display:flex; align-items:center; gap:5px; }';
        css += '.cr-lightbox-stage-dot { width:8px; height:8px; border-radius:50%; flex-shrink:0; }';
        css += '.cr-lightbox-tags { display:flex; gap:4px; flex-wrap:wrap; }';
        css += '.cr-lightbox-tag { font-size:10px; padding:2px 8px; border-radius:10px; border:1px solid rgba(255,255,255,0.15); color:#b8b0a0; }';
        css += '.cr-lightbox-tag.game { border-color:rgba(34,197,94,0.3); color:#22c55e; }';
        css += '.cr-lightbox-tag.pkg { border-color:rgba(167,139,250,0.3); color:#a78bfa; }';
        css += '.cr-lightbox-btn.star { background:rgba(245,158,11,0.15); color:#f59e0b; border-color:rgba(245,158,11,0.3); }';
        css += '.cr-lightbox-btn.star:hover { background:rgba(245,158,11,0.3); }';

        /* Status bar */
        css += '.cr-status { display:flex; align-items:center; gap:16px; padding:8px 16px; border-top:1px solid rgba(255,255,255,0.06); background:rgba(10,10,18,0.95); flex-shrink:0; font-size:11px; color:#6a6480; }';
        css += '.cr-status-item { display:flex; align-items:center; gap:4px; }';
        css += '.cr-status-dot { width:6px; height:6px; border-radius:50%; }';
        css += '.cr-status-dot.pending { background:#eab308; }';
        css += '.cr-status-dot.curated { background:#22c55e; }';
        css += '.cr-status-dot.generated { background:#00c8ff; }';
        css += '.cr-status-dot.rejected { background:#ef4444; }';
        css += '.cr-status-spacer { flex:1; }';
        css += '.cr-status-selection { color:#d4af37; font-weight:600; }';

        /* Lightbox overlay */
        css += '.cr-lightbox { position:fixed; inset:0; z-index:2000; background:rgba(0,0,0,0.3); display:none; flex-direction:column; align-items:center; justify-content:center; }';
        css += '.cr-lightbox.open { display:flex; }';
        css += '.cr-lightbox-close { position:absolute; top:16px; right:20px; background:none; border:none; color:#8a84a0; font-size:28px; cursor:pointer; z-index:2002; padding:4px 8px; transition:color 0.15s; }';
        css += '.cr-lightbox-close:hover { color:#e0dce8; }';
        css += '.cr-lightbox-img-wrap { flex:1; display:flex; align-items:center; justify-content:center; padding:60px 80px; min-height:0; max-width:100%; max-height:100%; }';
        css += '.cr-lightbox-img { max-width:100%; max-height:100%; object-fit:contain; border-radius:4px; box-shadow:0 8px 40px rgba(0,0,0,0.6); }';
        css += '.cr-lightbox-nav { position:absolute; top:50%; transform:translateY(-50%); background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); border-radius:50%; width:44px; height:44px; display:flex; align-items:center; justify-content:center; cursor:pointer; color:#8a84a0; font-size:20px; transition:all 0.15s; z-index:2001; }';
        css += '.cr-lightbox-nav:hover { background:rgba(212,175,55,0.15); border-color:rgba(212,175,55,0.3); color:#f0c850; }';
        css += '.cr-lightbox-prev { left:20px; }';
        css += '.cr-lightbox-next { right:20px; }';
        css += '.cr-lightbox-info { flex-shrink:0; padding:12px 24px; display:flex; align-items:center; gap:16px; background:rgba(10,10,18,0.9); border-top:1px solid rgba(255,255,255,0.06); width:100%; }';
        css += '.cr-lightbox-filename { font-size:13px; color:#e0dce8; font-weight:500; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }';
        css += '.cr-lightbox-filemeta { font-size:11px; color:#6a6480; margin-right:12px; }';
        css += '.cr-lightbox-counter { font-size:11px; color:#6a6480; margin-right:auto; }';
        css += '.cr-lightbox-actions { display:flex; gap:8px; }';
        css += '.cr-lightbox-btn { padding:6px 16px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; border:1px solid; transition:all 0.15s; font-family:inherit; }';
        css += '.cr-lightbox-btn.approve { background:rgba(34,197,94,0.15); color:#22c55e; border-color:rgba(34,197,94,0.3); }';
        css += '.cr-lightbox-btn.approve:hover { background:rgba(34,197,94,0.3); border-color:#22c55e; }';
        css += '.cr-lightbox-btn.reject { background:rgba(239,68,68,0.15); color:#ef4444; border-color:rgba(239,68,68,0.3); }';
        css += '.cr-lightbox-btn.reject:hover { background:rgba(239,68,68,0.3); border-color:#ef4444; }';

        /* Reject note modal */
        css += '.cr-reject-modal { position:fixed; inset:0; z-index:2100; background:rgba(0,0,0,0.7); display:none; align-items:center; justify-content:center; }';
        css += '.cr-reject-modal.open { display:flex; }';
        css += '.cr-reject-box { background:#12101f; border:1px solid #2a2545; border-radius:10px; width:400px; max-width:90vw; box-shadow:0 8px 32px rgba(0,0,0,0.6); }';
        css += '.cr-reject-header { display:flex; align-items:center; justify-content:space-between; padding:14px 18px; border-bottom:1px solid #2a2545; }';
        css += '.cr-reject-header h3 { color:#ef4444; font-size:14px; font-weight:600; }';
        css += '.cr-reject-close { background:none; border:none; color:#6a6480; font-size:18px; cursor:pointer; padding:2px 6px; }';
        css += '.cr-reject-close:hover { color:#e0dce8; }';
        css += '.cr-reject-body { padding:14px 18px; }';
        css += '.cr-reject-body label { display:block; font-size:12px; color:#8a84a0; margin-bottom:6px; }';
        css += '.cr-reject-body textarea { width:100%; height:70px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); border-radius:6px; color:#e0dce8; padding:8px 10px; font-family:inherit; font-size:12px; resize:vertical; outline:none; }';
        css += '.cr-reject-body textarea:focus { border-color:#d4af37; }';
        css += '.cr-reject-body .cr-reject-files { font-size:11px; color:#6a6480; margin-bottom:10px; }';
        css += '.cr-reject-footer { display:flex; gap:8px; justify-content:flex-end; padding:12px 18px; border-top:1px solid #2a2545; }';
        css += '.cr-reject-footer button { padding:6px 16px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; border:1px solid; transition:all 0.15s; font-family:inherit; }';
        css += '.cr-reject-cancel { background:#151326; border-color:#2a2545; color:#8a84a0; }';
        css += '.cr-reject-cancel:hover { border-color:#d4af37; color:#d4af37; }';
        css += '.cr-reject-confirm { background:rgba(239,68,68,0.15); border-color:rgba(239,68,68,0.3); color:#ef4444; }';
        css += '.cr-reject-confirm:hover { background:rgba(239,68,68,0.3); border-color:#ef4444; }';

        /* Generate button & modal */
        css += '.cr-btn-generate { background:rgba(0,200,255,0.1); border-color:rgba(0,200,255,0.3); color:#00c8ff; }';
        css += '.cr-btn-generate:hover:not(:disabled) { background:rgba(0,200,255,0.2); border-color:#00c8ff; }';
        css += '.cr-generate-modal { position:fixed; inset:0; z-index:2100; background:rgba(0,0,0,0.7); display:none; align-items:center; justify-content:center; }';
        css += '.cr-generate-modal.open { display:flex; }';
        css += '.cr-gen-box { background:#12101f; border:1px solid #2a2545; border-radius:10px; width:480px; max-width:90vw; box-shadow:0 8px 32px rgba(0,0,0,0.6); }';
        css += '.cr-gen-header { display:flex; align-items:center; justify-content:space-between; padding:14px 18px; border-bottom:1px solid #2a2545; }';
        css += '.cr-gen-header h3 { color:#00c8ff; font-size:14px; font-weight:600; }';
        css += '.cr-gen-close { background:none; border:none; color:#6a6480; font-size:18px; cursor:pointer; padding:2px 6px; }';
        css += '.cr-gen-close:hover { color:#e0dce8; }';
        css += '.cr-gen-body { padding:14px 18px; display:flex; flex-direction:column; gap:12px; }';
        css += '.cr-gen-row { display:flex; flex-direction:column; gap:4px; }';
        css += '.cr-gen-row label { font-size:12px; color:#8a84a0; font-weight:600; }';
        css += '.cr-gen-row input, .cr-gen-row select { background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); border-radius:6px; color:#e0dce8; padding:8px 10px; font-family:inherit; font-size:12px; outline:none; }';
        css += '.cr-gen-row input:focus, .cr-gen-row select:focus { border-color:#d4af37; }';
        css += '.cr-gen-row select { cursor:pointer; }';
        css += '.cr-gen-row .cr-gen-hint { font-size:10px; color:#4a4560; }';
        css += '.cr-gen-preview { display:flex; gap:8px; flex-wrap:wrap; padding:0 18px 10px; }';
        css += '.cr-gen-preview-img { width:60px; height:60px; border-radius:6px; object-fit:cover; border:1px solid #2a2545; }';
        css += '.cr-gen-footer { display:flex; gap:8px; justify-content:flex-end; padding:12px 18px; border-top:1px solid #2a2545; }';
        css += '.cr-gen-footer button { padding:6px 16px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; border:1px solid; transition:all 0.15s; font-family:inherit; }';
        css += '.cr-gen-cancel { background:#151326; border-color:#2a2545; color:#8a84a0; }';
        css += '.cr-gen-cancel:hover { border-color:#d4af37; color:#d4af37; }';
        css += '.cr-gen-confirm { background:rgba(0,200,255,0.15); border-color:rgba(0,200,255,0.3); color:#00c8ff; }';
        css += '.cr-gen-confirm:hover { background:rgba(0,200,255,0.3); border-color:#00c8ff; }';
        css += '.cr-gen-confirm:disabled { opacity:0.4; cursor:default; }';

        /* Internal toast fallback */
        css += '.cr-toast { position:fixed; top:12px; right:12px; z-index:2200; padding:10px 18px; border-radius:8px; font-size:13px; font-weight:600; opacity:0; transform:translateX(100%); transition:all 0.3s; pointer-events:none; max-width:380px; }';
        css += '.cr-toast-show { opacity:1; transform:translateX(0); pointer-events:auto; }';
        css += '.cr-toast-success { background:rgba(34,197,94,0.92); color:#fff; }';
        css += '.cr-toast-error { background:rgba(239,68,68,0.92); color:#fff; }';
        css += '.cr-toast-info { background:rgba(0,212,255,0.92); color:#fff; }';

        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = css;
        document.head.appendChild(style);
    }

    /* ============================================================
       API
       ============================================================ */
    function fetchImages(folder) {
        return fetch(API_BASE + '?folder=' + encodeURIComponent(folder))
            .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            });
    }

    function approveFiles(files) {
        return fetch(API_BASE + '/approve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: files })
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
    }

    function rejectFiles(files, note) {
        return fetch(API_BASE + '/reject', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: files, note: note || '' })
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
    }

    function moveFiles(files, fromFolder, toFolder) {
        return fetch(API_BASE + '/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: files, from: fromFolder, to: toFolder })
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
    }

    function openFolder(folderKey) {
        var p = FOLDER_PATHS[folderKey];
        if (!p) return;
        fetch('/api/open-path', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filePath: p })
        }).catch(function () {});
    }

    function fetchAllImages() {
        return fetch(API_BASE + '/all').then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
    }

    function fetchGamesList() {
        return fetch('/api/games').then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }).then(function (data) {
            gamesList = (data.games || data || []);
        }).catch(function () { gamesList = []; });
    }

    function updateImageMeta(filename, updates) {
        return fetch(API_BASE + '/metadata/' + encodeURIComponent(filename), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updates)
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }).then(function (data) {
            if (data.metadata) metadata[filename] = data.metadata;
            return data;
        });
    }

    function moveFiles(files, from, to) {
        return fetch(API_BASE + '/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: files, from: from, to: to })
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
    }

    function createPackage(name, color) {
        return fetch(API_BASE + '/packages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name, color: color || '#a78bfa' })
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }).then(function (data) {
            if (data.package) conceptPackages[data.package.id] = data.package;
            return data;
        });
    }

    /* ============================================================
       THREE.JS 3D VIEWER (for hover preview on generated cards)
       ============================================================ */
    function ensureThreeJS(cb) {
        if (threeLoaded) { cb(); return; }
        if (threeLoading) {
            var poll = setInterval(function () {
                if (threeLoaded) { clearInterval(poll); cb(); }
            }, 100);
            return;
        }
        threeLoading = true;
        var base = 'https://cdn.jsdelivr.net/npm/three@0.137.0/';
        var s1 = document.createElement('script');
        s1.src = base + 'build/three.min.js';
        s1.onload = function () {
            var s2 = document.createElement('script');
            s2.src = base + 'examples/js/controls/OrbitControls.js';
            s2.onload = function () {
                var s3 = document.createElement('script');
                s3.src = base + 'examples/js/loaders/GLTFLoader.js';
                s3.onload = function () { threeLoaded = true; threeLoading = false; cb(); };
                document.head.appendChild(s3);
            };
            document.head.appendChild(s2);
        };
        document.head.appendChild(s1);
    }

    function buildModelUrl(modelFile) {
        return '/api/browse-file?root=project&path=' + encodeURIComponent('assets/models/hunyuan/comfyui-output/' + modelFile);
    }

    function initHoverScene(container) {
        var THREE = window.THREE;
        var w = container.clientWidth;
        var h = container.clientHeight;
        if (w < 10 || h < 10) return;

        hoverScene = new THREE.Scene();
        hoverScene.background = new THREE.Color(0x2a2a3a);

        hoverCamera = new THREE.PerspectiveCamera(45, w / h, 0.01, 1000);
        hoverCamera.position.set(0, 1.5, 3);

        hoverRenderer = new THREE.WebGLRenderer({ antialias: true });
        hoverRenderer.setSize(w, h);
        hoverRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        hoverRenderer.outputColorSpace = THREE.SRGBColorSpace;
        hoverRenderer.toneMapping = THREE.ACESFilmicToneMapping;
        hoverRenderer.toneMappingExposure = 1.5;
        container.appendChild(hoverRenderer.domElement);

        hoverControls = new THREE.OrbitControls(hoverCamera, hoverRenderer.domElement);
        hoverControls.enableDamping = true;
        hoverControls.dampingFactor = 0.08;
        hoverControls.target.set(0, 0.5, 0);
        hoverControls.autoRotate = true;
        hoverControls.autoRotateSpeed = 3.0;

        // Lighting
        hoverScene.add(new THREE.AmbientLight(0xffffff, 0.9));
        var d1 = new THREE.DirectionalLight(0xffffff, 1.4);
        d1.position.set(3, 5, 4);
        hoverScene.add(d1);
        var d2 = new THREE.DirectionalLight(0xc8c8ff, 0.5);
        d2.position.set(-3, 2, -4);
        hoverScene.add(d2);

        // Grid
        var grid = new THREE.GridHelper(10, 20, 0x4a4a5a, 0x3a3a4a);
        hoverScene.add(grid);

        function animate() {
            hoverAnimId = requestAnimationFrame(animate);
            if (hoverControls) hoverControls.update();
            if (hoverRenderer && hoverScene && hoverCamera) {
                hoverRenderer.render(hoverScene, hoverCamera);
            }
        }
        animate();
    }

    function loadHoverModel(modelFile) {
        if (!hoverScene) return;
        var THREE = window.THREE;
        // Remove previous model
        if (hoverModel) { hoverScene.remove(hoverModel); hoverModel = null; }

        var loader = new THREE.GLTFLoader();
        loader.load(buildModelUrl(modelFile), function (gltf) {
            hoverModel = gltf.scene;
            hoverScene.add(hoverModel);

            // Auto-fit camera
            var box = new THREE.Box3().setFromObject(hoverModel);
            var center = box.getCenter(new THREE.Vector3());
            var size = box.getSize(new THREE.Vector3());
            var maxDim = Math.max(size.x, size.y, size.z);
            var dist = maxDim * 2.5;
            hoverCamera.position.set(center.x + dist * 0.25, center.y + dist * 0.3, center.z + dist * 0.85);
            hoverControls.target.copy(center);
            hoverControls.update();
        }, undefined, function (err) {
            console.warn('[ConceptReviewer] Model load error:', err);
        });
    }

    function destroyHoverScene() {
        if (hoverAnimId) { cancelAnimationFrame(hoverAnimId); hoverAnimId = null; }
        if (hoverModel && hoverScene) { hoverScene.remove(hoverModel); hoverModel = null; }
        if (hoverRenderer) { hoverRenderer.dispose(); hoverRenderer = null; }
        if (hoverControls) { hoverControls.dispose(); hoverControls = null; }
        hoverScene = null;
        hoverCamera = null;
    }

    /* ============================================================
       DATA LOADING
       ============================================================ */
    function storeCounts(data) {
        if (data.counts) {
            counts.__starred = data.counts.__starred || 0;
            counts.__all = data.counts.__all || 0;
            counts.unapproved = data.counts.unapproved || 0;
            counts.approved = data.counts.approved || 0;
            counts.generated = data.counts.generated || 0;
            counts.rejected = data.counts.rejected || 0;
        }
        if (data.packages) conceptPackages = data.packages;
        // Cache per-image metadata
        var imgs = data.images || [];
        for (var i = 0; i < imgs.length; i++) {
            var im = imgs[i];
            metadata[im.filename] = {
                starred: im.starred || false,
                games: im.games || [],
                packages: im.packages || [],
                farthestStage: im.farthestStage || im.folder || 'unapproved'
            };
        }
    }

    function loadFolder(folder, cb) {
        loading = true;
        renderGrid();
        var isVirtual = folder === '__starred' || folder === '__all';
        var promise = isVirtual ? fetchAllImages() : fetchImages(folder);
        promise.then(function (data) {
            var allImgs = data.images || [];
            storeCounts(data);
            if (folder === '__starred') {
                images = allImgs.filter(function (im) { return im.starred; });
            } else {
                images = allImgs;
            }
            selectedSet = {};
            lastClickedIndex = -1;
            loading = false;
            renderToolbar();
            renderGrid();
            renderStatus();
            if (cb) cb();
        }).catch(function (err) {
            console.error('[ConceptReviewer] Load error:', err);
            images = [];
            loading = false;
            renderGrid();
            renderStatus();
            showToast('Failed to load images: ' + err.message, 'error');
            if (cb) cb();
        });
    }

    /* ============================================================
       RENDER: FULL LAYOUT
       ============================================================ */
    function render() {
        if (!rootEl) return;
        rootEl.innerHTML = '';
        rootEl.className = 'cr-root';

        // Toolbar
        var toolbar = document.createElement('div');
        toolbar.className = 'cr-toolbar';
        toolbar.id = 'cr-toolbar';
        rootEl.appendChild(toolbar);

        // Grid wrap
        var gridWrap = document.createElement('div');
        gridWrap.className = 'cr-grid-wrap';
        gridWrap.id = 'cr-grid-wrap';
        rootEl.appendChild(gridWrap);

        // Status bar
        var status = document.createElement('div');
        status.className = 'cr-status';
        status.id = 'cr-status';
        rootEl.appendChild(status);

        // Lightbox
        var lightbox = document.createElement('div');
        lightbox.className = 'cr-lightbox';
        lightbox.id = 'cr-lightbox';
        rootEl.appendChild(lightbox);

        // Reject modal
        var rejectModal = document.createElement('div');
        rejectModal.className = 'cr-reject-modal';
        rejectModal.id = 'cr-reject-modal';
        rootEl.appendChild(rejectModal);

        // Generate modal
        var generateModal = document.createElement('div');
        generateModal.className = 'cr-generate-modal';
        generateModal.id = 'cr-generate-modal';
        rootEl.appendChild(generateModal);

        // Internal toast fallback
        var toast = document.createElement('div');
        toast.className = 'cr-toast';
        rootEl.appendChild(toast);

        renderToolbar();
        renderStatus();
        loadFolder(currentFolder);
    }

    /* ============================================================
       RENDER: TOOLBAR
       ============================================================ */
    function renderToolbar() {
        var el = rootEl.querySelector('#cr-toolbar');
        if (!el) return;

        var h = '';
        var filtered = getFilteredImages();
        var opts = getFilterOptions();

        // Refresh (far left)
        h += '<button class="cr-toolbar-btn" data-action="refresh" title="Refresh">';
        h += '\u21BB Refresh';
        h += '</button>';

        h += '<span class="cr-toolbar-sep"></span>';

        // Folder tabs
        h += '<div class="cr-folder-tabs">';
        var folderKeys = ['__starred', '__all', 'unapproved', 'approved', 'rejected'];
        for (var i = 0; i < folderKeys.length; i++) {
            var fk = folderKeys[i];
            var fi = FOLDERS[fk];
            var isActive = currentFolder === fk;
            var c = counts[fk] || 0;
            h += '<button class="cr-folder-tab' + (isActive ? ' active' : '') + (fi.virtual ? ' virtual' : '') + '" data-folder="' + fk + '">';
            h += esc(fi.label);
            h += ' <span class="cr-folder-count">' + c + '</span>';
            h += '</button>';
        }
        h += '</div>';

        h += '<span class="cr-toolbar-sep"></span>';

        // Class filter dropdown
        h += '<select class="cr-toolbar-select" id="cr-filter-class">';
        h += '<option value="">All Classes</option>';
        for (var ci = 0; ci < opts.classes.length; ci++) {
            var cls = opts.classes[ci];
            h += '<option value="' + esc(cls) + '"' + (filterClass === cls ? ' selected' : '') + '>';
            h += cls.charAt(0).toUpperCase() + cls.slice(1);
            h += '</option>';
        }
        h += '</select>';

        // Gender filter dropdown
        h += '<select class="cr-toolbar-select" id="cr-filter-gender">';
        h += '<option value="">All Genders</option>';
        for (var gi = 0; gi < opts.genders.length; gi++) {
            var gnd = opts.genders[gi];
            h += '<option value="' + esc(gnd) + '"' + (filterGender === gnd ? ' selected' : '') + '>' + gnd + '</option>';
        }
        h += '</select>';

        // Filtered count
        if (filterClass || filterGender) {
            h += '<span style="font-size:11px;color:#8a84a0;">' + filtered.length + '/' + images.length + '</span>';
        }

        h += '<span class="cr-toolbar-sep"></span>';

        // Sort buttons (cycle: off → asc → desc → off)
        var nameActive = sortMode === 'name-asc' || sortMode === 'name-desc';
        var dateActive = sortMode === 'date-desc' || sortMode === 'date-asc';
        var nameArrow = sortMode === 'name-asc' ? ' \u25B2' : sortMode === 'name-desc' ? ' \u25BC' : '';
        var dateArrow = sortMode === 'date-desc' ? ' \u25BC' : sortMode === 'date-asc' ? ' \u25B2' : '';
        h += '<div class="cr-sort">';
        h += '<button class="cr-sort-btn' + (nameActive ? ' active' : '') + '" data-sort="name" title="Sort by name (click to toggle direction)">Name' + nameArrow + '</button>';
        h += '<button class="cr-sort-btn' + (dateActive ? ' active' : '') + '" data-sort="date" title="Sort by date (click to toggle direction)">Date' + dateArrow + '</button>';
        h += '</div>';

        h += '<span class="cr-toolbar-sep"></span>';

        // Select actions
        h += '<button class="cr-toolbar-btn" data-action="select-all">Select All</button>';
        h += '<button class="cr-toolbar-btn" data-action="deselect-all">Deselect</button>';

        h += '<span class="cr-toolbar-sep"></span>';

        // Approve / Reject (only in unapproved folder)
        var sc = selectedCount();
        var canAct = currentFolder === 'unapproved' && sc > 0;
        h += '<button class="cr-toolbar-btn cr-btn-approve" data-action="approve"' + (canAct ? '' : ' disabled') + '>';
        h += 'Approve' + (sc > 0 ? ' (' + sc + ')' : '');
        h += '</button>';
        h += '<button class="cr-toolbar-btn cr-btn-reject" data-action="reject"' + (canAct ? '' : ' disabled') + '>';
        h += 'Reject' + (sc > 0 ? ' (' + sc + ')' : '');
        h += '</button>';

        // Move Back (available in generated, approved, rejected)
        var moveBackTarget = currentFolder === 'generated' ? 'approved'
            : currentFolder === 'approved' ? 'unapproved'
            : currentFolder === 'rejected' ? 'unapproved'
            : '';
        var canMoveBack = moveBackTarget && sc > 0;
        if (moveBackTarget) {
            h += '<button class="cr-toolbar-btn cr-btn-moveback" data-action="move-back"' + (canMoveBack ? '' : ' disabled') + ' title="Move back to ' + moveBackTarget + '">';
            h += '\u21A9 Move Back' + (sc > 0 ? ' (' + sc + ')' : '');
            h += '</button>';
        }

        // Generate 3D (only in approved folder with selection)
        var canGenerate = currentFolder === 'approved' && sc > 0;
        h += '<button class="cr-toolbar-btn cr-btn-generate" data-action="generate"' + (canGenerate ? '' : ' disabled') + ' title="Send selected images to ComfyUI for 3D generation">';
        h += '\uD83D\uDCA0 Generate 3D' + (sc > 0 && currentFolder === 'approved' ? ' (' + sc + ')' : '');
        h += '</button>';

        // Sync Models (only in generated folder)
        if (currentFolder === 'generated') {
            h += '<button class="cr-toolbar-btn cr-btn-sync" data-action="sync-models" title="Organize into subfolders and copy matching 3D models from ComfyUI output">';
            h += '\u21BB Sync Models';
            h += '</button>';
        }

        h += '<span class="cr-toolbar-spacer"></span>';

        // Open folder (not on virtual tabs)
        if (!FOLDERS[currentFolder] || !FOLDERS[currentFolder].virtual) {
            h += '<button class="cr-toolbar-btn" data-action="open-folder" title="Open folder in Explorer">';
            h += '\uD83D\uDCC2 Open Folder';
            h += '</button>';
        }

        el.innerHTML = h;

        // Bind events
        el.querySelectorAll('.cr-folder-tab').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var f = btn.getAttribute('data-folder');
                if (f !== currentFolder) {
                    currentFolder = f;
                    loadFolder(currentFolder);
                }
            });
        });

        el.querySelectorAll('.cr-toolbar-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var action = btn.getAttribute('data-action');
                if (!action) return;
                if (action === 'select-all') doSelectAll();
                else if (action === 'deselect-all') doDeselectAll();
                else if (action === 'approve') doApprove();
                else if (action === 'reject') openRejectModal();
                else if (action === 'move-back') doMoveBack();
                else if (action === 'generate') openGenerateModal();
                else if (action === 'sync-models') doSyncModels();
                else if (action === 'open-folder') openFolder(currentFolder);
                else if (action === 'refresh') loadFolder(currentFolder);
            });
        });

        // Filter dropdowns
        var classSelect = document.getElementById('cr-filter-class');
        if (classSelect) {
            classSelect.addEventListener('change', function () {
                filterClass = classSelect.value;
                selectedSet = {};
                lastClickedIndex = -1;
                renderToolbar();
                renderGrid();
                renderStatus();
            });
        }
        var genderSelect = document.getElementById('cr-filter-gender');
        if (genderSelect) {
            genderSelect.addEventListener('change', function () {
                filterGender = genderSelect.value;
                selectedSet = {};
                lastClickedIndex = -1;
                renderToolbar();
                renderGrid();
                renderStatus();
            });
        }

        // Sort buttons — cycle: group → asc → desc → group
        el.querySelectorAll('.cr-sort-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var which = btn.getAttribute('data-sort');
                if (which === 'name') {
                    if (sortMode === 'name-asc') sortMode = 'name-desc';
                    else if (sortMode === 'name-desc') sortMode = 'group';
                    else sortMode = 'name-asc';
                } else if (which === 'date') {
                    if (sortMode === 'date-desc') sortMode = 'date-asc';
                    else if (sortMode === 'date-asc') sortMode = 'group';
                    else sortMode = 'date-desc';
                }
                renderToolbar();
                renderGrid();
            });
        });
    }

    /* ============================================================
       RENDER: GRID
       ============================================================ */
    function renderGrid() {
        var el = rootEl.querySelector('#cr-grid-wrap');
        if (!el) return;

        if (loading) {
            el.innerHTML = '<div class="cr-loading"><span class="cr-loading-spinner"></span> Loading images...</div>';
            return;
        }

        var displayImages = getFilteredImages();
        displayOrder = []; // reset flat display order

        if (displayImages.length === 0) {
            var emptyMsg = '';
            if (images.length === 0) {
                if (currentFolder === 'unapproved') {
                    emptyMsg = '<div class="cr-empty">'
                        + '<div class="cr-empty-icon">\uD83C\uDFA8</div>'
                        + '<h3>No Pending Concepts</h3>'
                        + '<p>Drop concept art images into<br><code>pipeline/concepts/unapproved/</code><br>to get started with review.</p>'
                        + '</div>';
                } else if (currentFolder === 'approved') {
                    emptyMsg = '<div class="cr-empty">'
                        + '<div class="cr-empty-icon">\u2714</div>'
                        + '<h3>No Approved Concepts</h3>'
                        + '<p>Approved concepts will appear here, ready for 3D conversion.</p>'
                        + '</div>';
                } else {
                    emptyMsg = '<div class="cr-empty">'
                        + '<div class="cr-empty-icon">\u2716</div>'
                        + '<h3>Empty</h3>'
                        + '<p>No images in this folder yet.</p>'
                        + '</div>';
                }
            } else {
                emptyMsg = '<div class="cr-empty">'
                    + '<div class="cr-empty-icon">\uD83D\uDD0D</div>'
                    + '<h3>No Matches</h3>'
                    + '<p>No images match the current filter. Try changing the class or gender filter.</p>'
                    + '</div>';
            }
            el.innerHTML = emptyMsg;
            return;
        }

        var h = '';
        var isGrouped = sortMode === 'group';

        function renderThumbCard(img) {
            var flatIdx = displayOrder.length;
            displayOrder.push(img);
            var isSelected = !!selectedSet[img.filename];
            var imgFolder = img.folder || currentFolder;
            var conceptUrl = API_BASE + '/image?folder=' + encodeURIComponent(imgFolder) + '&file=' + encodeURIComponent(img.filename);
            var isGenerated = imgFolder === 'generated';
            var isVirtual = currentFolder === '__starred' || currentFolder === '__all';
            var imgMeta = metadata[img.filename] || { starred: false, games: [], packages: [] };
            var card = '';
            card += '<div class="cr-thumb' + (isSelected ? ' selected' : '') + '" data-index="' + flatIdx + '" data-filename="' + esc(img.filename) + '" data-folder="' + esc(imgFolder) + '">';
            card += '<div class="cr-thumb-check">\u2713</div>';

            // Star badge
            if (imgMeta.starred) {
                card += '<span class="cr-star-badge">\u2605</span>';
            }

            if (isGenerated && img.hasModel) {
                // Show 3D model thumbnail (not 2D art)
                var modelThumbUrl = API_BASE + '/model-thumb?file=' + encodeURIComponent(img.modelFile);
                card += '<div class="cr-thumb-3d-wrap" data-model="' + esc(img.modelFile) + '">';
                if (img.hasModelThumb) {
                    card += '<img src="' + esc(modelThumbUrl) + '" alt="' + esc(img.modelFile) + '" loading="lazy">';
                } else {
                    card += '<img src="' + esc(conceptUrl) + '" alt="' + esc(img.filename) + '" loading="lazy">';
                }
                card += '<span class="cr-model-badge">3D</span>';
                card += '</div>';
            } else if (isGenerated) {
                // No model yet — show 2D art with waiting overlay
                card += '<div class="cr-thumb-3d-wrap">';
                card += '<img src="' + esc(conceptUrl) + '" alt="' + esc(img.filename) + '" loading="lazy">';
                card += '<div class="cr-waiting-overlay">';
                card += '<span class="cr-waiting-text">Waiting to Generate</span>';
                card += '</div>';
                card += '</div>';
            } else {
                card += '<div class="cr-thumb-img-wrap">';
                card += '<img class="cr-thumb-img" src="' + esc(conceptUrl) + '" alt="' + esc(img.filename) + '" loading="lazy">';
                card += '</div>';
            }

            card += '<div class="cr-thumb-info">';
            card += '<div class="cr-thumb-name" title="' + esc(img.filename) + '">' + esc(img.filename) + '</div>';
            card += '<div class="cr-thumb-meta">';
            card += '<span class="cr-thumb-size">' + formatSize(img.size) + '</span>';
            // Folder badge on virtual tabs
            if (isVirtual && imgFolder) {
                var fi = FOLDERS[imgFolder];
                card += '<span class="cr-folder-badge" style="color:' + (fi ? fi.color : '#6a6480') + '">' + (fi ? fi.label : imgFolder) + '</span>';
            } else {
                card += '<span class="cr-thumb-date">' + formatDate(img.modified) + '</span>';
            }
            card += '</div>';
            card += '</div>';
            card += '</div>';
            return card;
        }

        if (isGrouped) {
            // Grouped view — rows with checkboxes
            var groups = groupImages(displayImages);
            for (var g = 0; g < groups.length; g++) {
                var group = groups[g];
                var groupSelectedCount = 0;
                for (var gi = 0; gi < group.images.length; gi++) {
                    if (selectedSet[group.images[gi].filename]) groupSelectedCount++;
                }
                var allSelected = groupSelectedCount === group.images.length && group.images.length > 0;

                h += '<div class="cr-group" data-group="' + esc(group.key) + '">';
                h += '<div class="cr-group-header">';
                h += '<input type="checkbox" class="cr-group-check" data-group="' + esc(group.key) + '"' + (allSelected ? ' checked' : '') + '>';
                h += '<span class="cr-group-label">' + esc(group.label) + '</span>';
                h += '<span class="cr-group-count">' + group.images.length + ' image' + (group.images.length !== 1 ? 's' : '') + '</span>';
                if (groupSelectedCount > 0 && groupSelectedCount < group.images.length) {
                    h += '<span class="cr-group-selected">' + groupSelectedCount + ' selected</span>';
                }
                h += '</div>';
                h += '<div class="cr-grid">';
                for (var i = 0; i < group.images.length; i++) {
                    h += renderThumbCard(group.images[i]);
                }
                h += '</div>';
                h += '</div>';
            }
        } else {
            // Flat view — single grid, sorted by name or date
            h += '<div class="cr-grid">';
            for (var fi = 0; fi < displayImages.length; fi++) {
                h += renderThumbCard(displayImages[fi]);
            }
            h += '</div>';
        }

        el.innerHTML = h;

        // Bind thumb click events
        el.querySelectorAll('.cr-thumb').forEach(function (thumb) {
            thumb.addEventListener('click', function (e) {
                // Ignore clicks on action buttons
                if (e.target.closest('.cr-thumb-action-btn')) return;
                var idx = parseInt(thumb.getAttribute('data-index'), 10);
                // Single click always toggles selection (shift for range)
                handleThumbClick(idx, e);
            });
            thumb.addEventListener('dblclick', function (e) {
                if (e.target.closest('.cr-thumb-action-btn')) return;
                e.preventDefault();
                var idx = parseInt(thumb.getAttribute('data-index'), 10);
                openLightbox(idx);
            });

            // Hover preview — positioned beside the card (not overlapping) to prevent flicker
            thumb.addEventListener('mouseenter', function () {
                if (!hoverPreviewEl) return;
                var idx = parseInt(thumb.getAttribute('data-index'), 10);
                var hoverImg = (idx >= 0 && idx < displayOrder.length) ? displayOrder[idx] : null;
                var imgEl = thumb.querySelector('.cr-thumb-img, .cr-thumb-3d-wrap img');
                var nameEl = thumb.querySelector('.cr-thumb-name');
                if (!imgEl) return;
                var hoverFolder = hoverImg ? (hoverImg.folder || currentFolder) : currentFolder;
                var has3D = hoverImg && hoverImg.hasModel && hoverImg.modelFile;
                var thumbRect = thumb.getBoundingClientRect();
                var gap = 8; // gap between card and preview

                if (has3D) {
                    // 3D model hover: side-by-side (3D viewer + 2D concept)
                    var previewW = Math.min(700, window.innerWidth * 0.55);
                    var previewH = Math.min(450, window.innerHeight * 0.55);

                    // Place to the right of the card; flip left if not enough space
                    var left = thumbRect.right + gap;
                    if (left + previewW > window.innerWidth - 8) {
                        left = thumbRect.left - previewW - gap;
                    }
                    if (left < 8) left = 8;
                    // Vertically center on the card
                    var top = thumbRect.top + thumbRect.height / 2 - previewH / 2;
                    if (top < 8) top = 8;
                    if (top + previewH > window.innerHeight - 8) top = window.innerHeight - 8 - previewH;

                    var conceptUrl = API_BASE + '/image?folder=' + encodeURIComponent(hoverFolder) + '&file=' + encodeURIComponent(hoverImg.filename);
                    hoverPreviewEl.innerHTML = '<div class="cr-hover-split">'
                        + '<div class="cr-hover-3d" id="cr-hover-3d-container"></div>'
                        + '<div class="cr-hover-2d"><img src="' + esc(conceptUrl) + '" alt="concept"></div>'
                        + '</div>'
                        + '<div class="cr-hover-name">' + esc(nameEl ? nameEl.textContent : '') + '</div>';
                    hoverPreviewEl.style.width = previewW + 'px';
                    hoverPreviewEl.style.height = previewH + 'px';
                    hoverPreviewEl.style.left = left + 'px';
                    hoverPreviewEl.style.top = top + 'px';
                    hoverPreviewEl.classList.add('visible', 'has-3d');

                    // Init Three.js viewer
                    ensureThreeJS(function () {
                        var container3d = document.getElementById('cr-hover-3d-container');
                        if (!container3d || !hoverPreviewEl.classList.contains('visible')) return;
                        destroyHoverScene();
                        initHoverScene(container3d);
                        loadHoverModel(hoverImg.modelFile);
                    });
                } else {
                    // Standard 2D hover preview — positioned beside the card
                    var previewW2 = thumbRect.width * 2;
                    var previewH2 = thumbRect.height * 2;
                    var maxW = window.innerWidth * 0.5;
                    var maxH = window.innerHeight * 0.7;
                    if (previewW2 > maxW) { previewH2 *= maxW / previewW2; previewW2 = maxW; }
                    if (previewH2 > maxH) { previewW2 *= maxH / previewH2; previewH2 = maxH; }

                    // Place to the right; flip left if needed
                    var left2 = thumbRect.right + gap;
                    if (left2 + previewW2 > window.innerWidth - 8) {
                        left2 = thumbRect.left - previewW2 - gap;
                    }
                    if (left2 < 8) left2 = 8;
                    var top2 = thumbRect.top + thumbRect.height / 2 - previewH2 / 2;
                    if (top2 < 8) top2 = 8;
                    if (top2 + previewH2 > window.innerHeight - 8) top2 = window.innerHeight - 8 - previewH2;

                    hoverPreviewEl.innerHTML = '<img src="" alt=""><div class="cr-hover-name"></div>';
                    hoverPreviewEl.style.width = previewW2 + 'px';
                    hoverPreviewEl.style.height = previewH2 + 'px';
                    hoverPreviewEl.style.left = left2 + 'px';
                    hoverPreviewEl.style.top = top2 + 'px';
                    hoverPreviewEl.querySelector('img').src = imgEl.src;
                    hoverPreviewEl.querySelector('.cr-hover-name').textContent = nameEl ? nameEl.textContent : '';
                    hoverPreviewEl.classList.remove('has-3d');
                    hoverPreviewEl.classList.add('visible');
                }
            });
            thumb.addEventListener('mouseleave', function (e) {
                // Don't close if mouse moved into the 3D preview (it needs pointer events)
                if (hoverPreviewEl && hoverPreviewEl.classList.contains('has-3d')) {
                    var related = e.relatedTarget;
                    if (related && (related === hoverPreviewEl || hoverPreviewEl.contains(related))) {
                        return; // mouse entered the 3D preview, keep it open
                    }
                }
                if (hoverPreviewEl) {
                    hoverPreviewEl.classList.remove('visible', 'has-3d');
                    destroyHoverScene();
                }
            });

            // Right-click context menu
            thumb.addEventListener('contextmenu', function (e) {
                e.preventDefault();
                if (hoverPreviewEl) hoverPreviewEl.classList.remove('visible');
                var idx = parseInt(thumb.getAttribute('data-index'), 10);
                if (idx >= 0 && idx < displayOrder.length) {
                    showContextMenu(e, displayOrder[idx]);
                }
            });
        });

        // Bind flip + enlarge action buttons
        el.querySelectorAll('.cr-thumb-action-btn').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                var action = btn.getAttribute('data-action');
                var thumb = btn.closest('.cr-thumb');
                if (action === 'flip') {
                    var wrap = thumb.querySelector('.cr-thumb-img-wrap');
                    if (wrap) wrap.classList.toggle('flipped');
                } else if (action === 'enlarge') {
                    var idx = parseInt(thumb.getAttribute('data-index'), 10);
                    openEnlargedView(idx);
                }
            });
        });

        // Bind group checkbox events (only in grouped mode)
        el.querySelectorAll('.cr-group-check').forEach(function (cb) {
            cb.addEventListener('change', function () {
                var groupKey = cb.getAttribute('data-group');
                toggleGroupSelection(groupKey, cb.checked);
            });
        });
    }

    /* ============================================================
       RENDER: STATUS BAR
       ============================================================ */
    function renderStatus() {
        var el = rootEl.querySelector('#cr-status');
        if (!el) return;

        var h = '';
        h += '<span class="cr-status-item"><span class="cr-status-dot pending"></span> ' + (counts.unapproved || 0) + ' unapproved</span>';
        h += '<span class="cr-status-item"><span class="cr-status-dot curated"></span> ' + (counts.approved || 0) + ' approved</span>';
        h += '<span class="cr-status-item"><span class="cr-status-dot generated"></span> ' + (counts.generated || 0) + ' generated</span>';
        h += '<span class="cr-status-item"><span class="cr-status-dot rejected"></span> ' + (counts.rejected || 0) + ' rejected</span>';
        h += '<span class="cr-status-spacer"></span>';

        var sc = selectedCount();
        if (sc > 0) {
            h += '<span class="cr-status-selection">' + sc + ' selected</span>';
        }

        el.innerHTML = h;
    }

    /* ============================================================
       SELECTION
       ============================================================ */
    function handleThumbClick(index, e) {
        if (index < 0 || index >= displayOrder.length) return;
        var filename = displayOrder[index].filename;

        if (e.shiftKey && lastClickedIndex >= 0) {
            // Range select
            var start = Math.min(lastClickedIndex, index);
            var end = Math.max(lastClickedIndex, index);
            for (var i = start; i <= end; i++) {
                selectedSet[displayOrder[i].filename] = true;
            }
        } else {
            // Toggle single (plain click or Ctrl+click)
            if (selectedSet[filename]) {
                delete selectedSet[filename];
            } else {
                selectedSet[filename] = true;
            }
        }

        lastClickedIndex = index;
        updateThumbSelections();
        updateGroupCheckboxes();
        renderToolbar();
        renderStatus();
    }

    function updateThumbSelections() {
        var el = rootEl.querySelector('#cr-grid-wrap');
        if (!el) return;
        el.querySelectorAll('.cr-thumb').forEach(function (thumb) {
            var fn = thumb.getAttribute('data-filename');
            thumb.classList.toggle('selected', !!selectedSet[fn]);
        });
    }

    function doSelectAll() {
        selectedSet = {};
        var filtered = getFilteredImages();
        for (var i = 0; i < filtered.length; i++) {
            selectedSet[filtered[i].filename] = true;
        }
        lastClickedIndex = displayOrder.length - 1;
        updateThumbSelections();
        updateGroupCheckboxes();
        renderToolbar();
        renderStatus();
    }

    function doDeselectAll() {
        selectedSet = {};
        lastClickedIndex = -1;
        updateThumbSelections();
        updateGroupCheckboxes();
        renderToolbar();
        renderStatus();
    }

    function toggleGroupSelection(groupKey, select) {
        var filtered = getFilteredImages();
        var groups = groupImages(filtered);
        for (var g = 0; g < groups.length; g++) {
            if (groups[g].key === groupKey) {
                for (var i = 0; i < groups[g].images.length; i++) {
                    if (select) {
                        selectedSet[groups[g].images[i].filename] = true;
                    } else {
                        delete selectedSet[groups[g].images[i].filename];
                    }
                }
                break;
            }
        }
        updateThumbSelections();
        updateGroupCheckboxes();
        renderToolbar();
        renderStatus();
    }

    function updateGroupCheckboxes() {
        var el = rootEl ? rootEl.querySelector('#cr-grid-wrap') : null;
        if (!el) return;
        el.querySelectorAll('.cr-group-check').forEach(function (cb) {
            var groupKey = cb.getAttribute('data-group');
            var groupEl = el.querySelector('.cr-group[data-group="' + groupKey + '"]');
            if (!groupEl) return;
            var thumbs = groupEl.querySelectorAll('.cr-thumb');
            var total = thumbs.length;
            var selected = 0;
            thumbs.forEach(function (t) {
                if (selectedSet[t.getAttribute('data-filename')]) selected++;
            });
            cb.checked = selected === total && total > 0;
            cb.indeterminate = selected > 0 && selected < total;
        });
    }

    /* ============================================================
       APPROVE / REJECT ACTIONS
       ============================================================ */
    function doApprove(files) {
        var toApprove = files || selectedFiles();
        if (toApprove.length === 0) return;

        approveFiles(toApprove).then(function (res) {
            showToast(toApprove.length + ' image' + (toApprove.length > 1 ? 's' : '') + ' approved', 'success');
            // If in lightbox, close or advance
            if (lightboxOpen) {
                closeLightbox();
            }
            loadFolder(currentFolder);
        }).catch(function (err) {
            showToast('Approve failed: ' + err.message, 'error');
        });
    }

    function doSyncModels() {
        showToast('Syncing models from ComfyUI output...', 'info');
        fetch(API_BASE + '/sync-models', { method: 'POST' })
            .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            })
            .then(function (data) {
                var msg = 'Sync complete: ' + data.migrated + ' migrated, ' +
                    data.modelsCopied + ' models copied, ' +
                    data.modelsFound + ' with models / ' + data.totalConcepts + ' total';
                showToast(msg, 'success');
                loadFolder(currentFolder);
            })
            .catch(function (err) {
                showToast('Sync failed: ' + err.message, 'error');
            });
    }

    function doMoveBack(files) {
        var toMove = files || selectedFiles();
        if (toMove.length === 0) return;

        var targetFolder = currentFolder === 'generated' ? 'approved'
            : currentFolder === 'approved' ? 'unapproved'
            : currentFolder === 'rejected' ? 'unapproved'
            : '';
        if (!targetFolder) return;

        moveFiles(toMove, currentFolder, targetFolder).then(function () {
            showToast(toMove.length + ' image' + (toMove.length > 1 ? 's' : '') + ' moved to ' + targetFolder, 'success');
            if (lightboxOpen) closeLightbox();
            loadFolder(currentFolder);
        }).catch(function (err) {
            showToast('Move failed: ' + err.message, 'error');
        });
    }

    function openRejectModal(files) {
        var toReject = files || selectedFiles();
        if (toReject.length === 0) return;

        var modal = rootEl.querySelector('#cr-reject-modal');
        if (!modal) return;

        var h = '<div class="cr-reject-box">';
        h += '<div class="cr-reject-header">';
        h += '<h3>Reject ' + toReject.length + ' Image' + (toReject.length > 1 ? 's' : '') + '</h3>';
        h += '<button class="cr-reject-close" data-action="close">&times;</button>';
        h += '</div>';
        h += '<div class="cr-reject-body">';
        h += '<div class="cr-reject-files">' + toReject.map(esc).join(', ') + '</div>';
        h += '<label>Rejection note (optional):</label>';
        h += '<textarea id="cr-reject-note" placeholder="Reason for rejection..."></textarea>';
        h += '</div>';
        h += '<div class="cr-reject-footer">';
        h += '<button class="cr-reject-cancel" data-action="close">Cancel</button>';
        h += '<button class="cr-reject-confirm" data-action="confirm">Reject</button>';
        h += '</div>';
        h += '</div>';

        modal.innerHTML = h;
        modal.classList.add('open');

        // Store files for confirm
        modal._rejectFiles = toReject;

        modal.querySelector('.cr-reject-close').addEventListener('click', function () {
            modal.classList.remove('open');
        });
        modal.querySelector('.cr-reject-cancel').addEventListener('click', function () {
            modal.classList.remove('open');
        });
        modal.querySelector('.cr-reject-confirm').addEventListener('click', function () {
            var note = (document.getElementById('cr-reject-note') || {}).value || '';
            doReject(modal._rejectFiles, note);
            modal.classList.remove('open');
        });

        // Focus textarea
        setTimeout(function () {
            var ta = document.getElementById('cr-reject-note');
            if (ta) ta.focus();
        }, 100);
    }

    function doReject(files, note) {
        if (!files || files.length === 0) return;

        rejectFiles(files, note).then(function () {
            showToast(files.length + ' image' + (files.length > 1 ? 's' : '') + ' rejected', 'info');
            if (lightboxOpen) {
                closeLightbox();
            }
            loadFolder(currentFolder);
        }).catch(function (err) {
            showToast('Reject failed: ' + err.message, 'error');
        });
    }

    /* ============================================================
       GENERATE 3D
       ============================================================ */
    function openGenerateModal() {
        var files = selectedFiles();
        if (files.length === 0) return;

        var modal = rootEl.querySelector('#cr-generate-modal');
        if (!modal) return;

        // Show loading state while resolving names
        modal.innerHTML = '<div class="cr-gen-box">' +
            '<div class="cr-gen-header"><h3>\uD83D\uDCA0 Generate 3D Models</h3>' +
            '<button class="cr-gen-close" data-action="close">&times;</button></div>' +
            '<div class="cr-gen-body" style="padding:30px;text-align:center;color:#6a6480;">' +
            '<span class="cr-loading-spinner" style="display:inline-block;"></span> Resolving model names\u2026</div></div>';
        modal.classList.add('open');

        modal.querySelector('.cr-gen-close').addEventListener('click', function () {
            modal.classList.remove('open');
        });

        // Fetch auto-assigned names from server
        fetch('/api/pipeline/generate/resolve-names', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: files })
        }).then(function (r) {
            if (!r.ok) return r.json().then(function (d) { throw new Error(d.error || 'HTTP ' + r.status); });
            return r.json();
        }).then(function (data) {
            renderGenerateModalContent(modal, data.assignments);
        }).catch(function (err) {
            showToast('Failed to resolve names: ' + err.message, 'error');
            modal.classList.remove('open');
        });
    }

    function renderGenerateModalContent(modal, assignments) {
        var h = '<div class="cr-gen-box">';
        h += '<div class="cr-gen-header">';
        h += '<h3>\uD83D\uDCA0 Generate ' + assignments.length + ' Model' + (assignments.length > 1 ? 's' : '') + '</h3>';
        h += '<button class="cr-gen-close" data-action="close">&times;</button>';
        h += '</div>';

        // Assignment table — shows concept image → auto-assigned model name
        h += '<div class="cr-gen-body" style="max-height:400px;overflow-y:auto;padding:10px 18px;">';
        h += '<table style="width:100%;border-collapse:collapse;font-size:12px;">';
        h += '<tr style="border-bottom:1px solid #2a2545;color:#6a6480;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">';
        h += '<th style="text-align:left;padding:6px 8px;">Concept</th>';
        h += '<th style="text-align:left;padding:6px 8px;">Model Name</th>';
        h += '</tr>';
        for (var i = 0; i < assignments.length; i++) {
            var a = assignments[i];
            var imgUrl = API_BASE + '/image?folder=approved&file=' + encodeURIComponent(a.file);
            h += '<tr style="border-bottom:1px solid rgba(255,255,255,0.04);">';
            h += '<td style="padding:6px 8px;">';
            h += '<div style="display:flex;align-items:center;gap:8px;">';
            h += '<img src="' + esc(imgUrl) + '" style="width:36px;height:36px;border-radius:4px;object-fit:cover;border:1px solid #2a2545;">';
            h += '<span style="color:#8a84a0;font-size:11px;">' + esc(a.file) + '</span>';
            h += '</div>';
            h += '</td>';
            h += '<td style="padding:6px 8px;color:#00c8ff;font-weight:600;font-family:\'Consolas\',monospace;font-size:12px;">' + esc(a.modelName) + '</td>';
            h += '</tr>';
        }
        h += '</table>';
        h += '</div>';

        // Face count preset
        h += '<div style="padding:10px 18px 4px;">';
        h += '<div class="cr-gen-row">';
        h += '<label>Face Count Preset</label>';
        h += '<select id="cr-gen-preset">';
        h += '<option value="20000" selected>NPC (20,000 faces)</option>';
        h += '<option value="85000">Player Character (85,000 faces)</option>';
        h += '<option value="custom">Custom\u2026</option>';
        h += '</select>';
        h += '</div>';
        h += '<div class="cr-gen-row" id="cr-gen-custom-row" style="display:none;margin-top:8px;">';
        h += '<label>Custom Face Count</label>';
        h += '<input type="number" id="cr-gen-custom-faces" value="20000" min="1000" max="200000" step="1000">';
        h += '</div>';
        h += '</div>';

        h += '<div class="cr-gen-footer">';
        h += '<button class="cr-gen-cancel" data-action="close">Cancel</button>';
        h += '<button class="cr-gen-confirm" id="cr-gen-submit">\uD83D\uDE80 Generate ' + assignments.length + ' Model' + (assignments.length > 1 ? 's' : '') + '</button>';
        h += '</div>';
        h += '</div>';

        modal.innerHTML = h;

        // Preset dropdown toggle for custom
        var presetSelect = document.getElementById('cr-gen-preset');
        var customRow = document.getElementById('cr-gen-custom-row');
        if (presetSelect && customRow) {
            presetSelect.addEventListener('change', function () {
                customRow.style.display = presetSelect.value === 'custom' ? '' : 'none';
            });
        }

        // Close handlers
        modal.querySelector('.cr-gen-close').addEventListener('click', function () {
            modal.classList.remove('open');
        });
        modal.querySelector('.cr-gen-cancel').addEventListener('click', function () {
            modal.classList.remove('open');
        });

        // Submit handler
        document.getElementById('cr-gen-submit').addEventListener('click', function () {
            var preset = presetSelect ? presetSelect.value : '20000';
            var faceCount = preset === 'custom'
                ? parseInt((document.getElementById('cr-gen-custom-faces') || {}).value) || 20000
                : parseInt(preset);

            var submitBtn = document.getElementById('cr-gen-submit');
            if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Sending\u2026'; }

            doGenerate(assignments, faceCount, function () {
                modal.classList.remove('open');
            });
        });
    }

    function doGenerate(assignments, faceCount, onDone) {
        var pending = assignments.slice();
        var completed = 0;
        var errors = 0;

        function next() {
            if (pending.length === 0) {
                if (errors === 0) {
                    showToast(completed + ' model' + (completed > 1 ? 's' : '') + ' queued in ComfyUI', 'success');
                } else {
                    showToast(completed + ' queued, ' + errors + ' failed', 'error');
                }
                if (onDone) onDone();
                return;
            }

            var item = pending.shift();

            fetch('/api/pipeline/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    modelName: item.modelName,
                    faceCount: faceCount,
                    imageFile: item.file
                })
            }).then(function (r) {
                if (!r.ok) return r.json().then(function (d) { throw new Error(d.error || 'HTTP ' + r.status); });
                return r.json();
            }).then(function () {
                completed++;
                showToast('Queued: ' + item.modelName + ' (' + faceCount.toLocaleString() + ' faces)', 'success');
                next();
            }).catch(function (err) {
                errors++;
                showToast('Failed: ' + item.file + ' \u2014 ' + err.message, 'error');
                next();
            });
        }

        next();
    }

    /* ============================================================
       ENLARGED VIEW (single card — 2D/3D toggle)
       ============================================================ */
    function openEnlargedView(index) {
        if (index < 0 || index >= displayOrder.length) return;
        var img = displayOrder[index];
        var imgFolder = img.folder || currentFolder;
        var conceptUrl = API_BASE + '/image?folder=' + encodeURIComponent(imgFolder) + '&file=' + encodeURIComponent(img.filename);
        var hasModel = img.hasModel && img.modelFile;
        var modelThumbUrl = hasModel ? (API_BASE + '/model-thumb?file=' + encodeURIComponent(img.modelFile)) : '';
        var showingModel = hasModel && img.hasModelThumb; // start on 3D if thumb available

        var overlay = document.createElement('div');
        overlay.className = 'cr-enlarged-overlay';

        function renderContent(show3d) {
            var imgSrc = show3d && img.hasModelThumb ? modelThumbUrl : conceptUrl;
            var label = show3d ? img.modelFile : img.filename;
            var h = '';
            h += '<button class="cr-enlarged-close">&times;</button>';
            h += '<div class="cr-enlarged-card">';
            if (hasModel) {
                h += '<div class="cr-enlarged-tabs">';
                h += '<button class="cr-enlarged-tab' + (show3d ? ' active' : '') + '" data-view="3d">3D Model</button>';
                h += '<button class="cr-enlarged-tab' + (!show3d ? ' active' : '') + '" data-view="2d">2D Concept</button>';
                h += '</div>';
            }
            h += '<img class="cr-enlarged-img" src="' + esc(imgSrc) + '" alt="' + esc(label) + '">';
            h += '<div class="cr-enlarged-info">';
            h += '<div class="cr-enlarged-name">' + esc(label) + '</div>';
            h += '<div class="cr-enlarged-meta">' + formatSize(img.size) + ' &middot; ' + formatDate(img.modified);
            if (hasModel && img.modelSize) h += ' &middot; Model: ' + formatSize(img.modelSize);
            h += '</div>';
            h += '</div>';
            h += '</div>';
            overlay.innerHTML = h;

            overlay.querySelector('.cr-enlarged-close').addEventListener('click', function () {
                overlay.remove();
            });
            if (hasModel) {
                overlay.querySelectorAll('.cr-enlarged-tab').forEach(function (tab) {
                    tab.addEventListener('click', function () {
                        renderContent(tab.getAttribute('data-view') === '3d');
                    });
                });
            }
        }

        renderContent(showingModel);
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) overlay.remove();
        });
        document.body.appendChild(overlay);

        // Escape to close
        function onKey(e) {
            if (e.key === 'Escape') { overlay.remove(); document.removeEventListener('keydown', onKey); }
        }
        document.addEventListener('keydown', onKey);
    }

    /* ============================================================
       LIGHTBOX
       ============================================================ */
    function openLightbox(index) {
        if (index < 0 || index >= displayOrder.length) return;
        lightboxIndex = index;
        lightboxOpen = true;
        renderLightbox();
    }

    function closeLightbox() {
        lightboxOpen = false;
        lightboxIndex = -1;
        var el = rootEl.querySelector('#cr-lightbox');
        if (el) el.classList.remove('open');
    }

    function lightboxNav(dir) {
        if (!lightboxOpen || displayOrder.length === 0) return;
        lightboxIndex += dir;
        if (lightboxIndex < 0) lightboxIndex = displayOrder.length - 1;
        if (lightboxIndex >= displayOrder.length) lightboxIndex = 0;
        renderLightbox();
    }

    function renderLightbox() {
        var el = rootEl.querySelector('#cr-lightbox');
        if (!el) return;
        if (!lightboxOpen || lightboxIndex < 0 || lightboxIndex >= displayOrder.length) {
            el.classList.remove('open');
            return;
        }

        var img = displayOrder[lightboxIndex];
        var imgFolder = img.folder || currentFolder;
        var imgUrl = API_BASE + '/image?folder=' + encodeURIComponent(imgFolder) + '&file=' + encodeURIComponent(img.filename);
        var isOutputFolder = imgFolder === 'unapproved';

        var h = '';
        h += '<button class="cr-lightbox-close" data-action="close">&times;</button>';

        // Nav buttons
        if (displayOrder.length > 1) {
            h += '<button class="cr-lightbox-nav cr-lightbox-prev" data-action="prev">&#8249;</button>';
            h += '<button class="cr-lightbox-nav cr-lightbox-next" data-action="next">&#8250;</button>';
        }

        // Image
        h += '<div class="cr-lightbox-img-wrap">';
        h += '<img class="cr-lightbox-img" src="' + esc(imgUrl) + '" alt="' + esc(img.filename) + '">';
        h += '</div>';

        // Info bar
        h += '<div class="cr-lightbox-info">';
        h += '<span class="cr-lightbox-filename">' + esc(img.filename) + '</span>';
        h += '<span class="cr-lightbox-filemeta">' + formatSize(img.size) + '</span>';
        h += '<span class="cr-lightbox-counter">' + (lightboxIndex + 1) + ' / ' + displayOrder.length + '</span>';

        if (isOutputFolder) {
            h += '<div class="cr-lightbox-actions">';
            h += '<button class="cr-lightbox-btn approve" data-action="lb-approve" title="Enter">Approve</button>';
            h += '<button class="cr-lightbox-btn reject" data-action="lb-reject" title="Delete">Reject</button>';
            h += '</div>';
        }
        h += '</div>';

        // Metadata row — stage, star, games, packages
        var imgMeta = metadata[img.filename] || { starred: false, games: [], packages: [], farthestStage: imgFolder };
        var folderInfo = FOLDERS[imgFolder] || {};
        h += '<div class="cr-lightbox-meta-row">';
        // Current stage
        h += '<span class="cr-lightbox-stage">';
        h += '<span class="cr-lightbox-stage-dot" style="background:' + (folderInfo.color || '#6a6480') + '"></span>';
        h += (folderInfo.label || imgFolder);
        if (imgMeta.farthestStage && imgMeta.farthestStage !== imgFolder) {
            h += ' <span style="color:#6a6480">(farthest: ' + esc(imgMeta.farthestStage) + ')</span>';
        }
        h += '</span>';
        // Star toggle
        h += '<button class="cr-lightbox-btn star" data-action="lb-star">';
        h += (imgMeta.starred ? '\u2605 Starred' : '\u2606 Star');
        h += '</button>';
        // Game tags
        if (imgMeta.games && imgMeta.games.length > 0) {
            h += '<span class="cr-lightbox-tags">';
            for (var tg = 0; tg < imgMeta.games.length; tg++) {
                h += '<span class="cr-lightbox-tag game">' + esc(imgMeta.games[tg]) + '</span>';
            }
            h += '</span>';
        }
        // Package tags
        if (imgMeta.packages && imgMeta.packages.length > 0) {
            h += '<span class="cr-lightbox-tags">';
            for (var tp = 0; tp < imgMeta.packages.length; tp++) {
                var pkId = imgMeta.packages[tp];
                var pkObj = conceptPackages[pkId];
                h += '<span class="cr-lightbox-tag pkg" style="border-color:' + (pkObj ? pkObj.color + '50' : 'rgba(167,139,250,0.3)') + ';color:' + (pkObj ? pkObj.color : '#a78bfa') + '">' + esc(pkObj ? pkObj.name : pkId) + '</span>';
            }
            h += '</span>';
        }
        h += '</div>';

        el.innerHTML = h;
        el.classList.add('open');

        // Bind lightbox events
        el.querySelector('.cr-lightbox-close').addEventListener('click', closeLightbox);
        el.addEventListener('click', function (e) {
            if (e.target === el) closeLightbox();
        });

        var prevBtn = el.querySelector('.cr-lightbox-prev');
        var nextBtn = el.querySelector('.cr-lightbox-next');
        if (prevBtn) prevBtn.addEventListener('click', function (e) { e.stopPropagation(); lightboxNav(-1); });
        if (nextBtn) nextBtn.addEventListener('click', function (e) { e.stopPropagation(); lightboxNav(1); });

        var approveBtn = el.querySelector('[data-action="lb-approve"]');
        var rejectBtn = el.querySelector('[data-action="lb-reject"]');
        if (approveBtn) approveBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            doApprove([img.filename]);
        });
        if (rejectBtn) rejectBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            openRejectModal([img.filename]);
        });

        var starBtn = el.querySelector('[data-action="lb-star"]');
        if (starBtn) starBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            var wasStarred = imgMeta.starred;
            updateImageMeta(img.filename, { starred: !wasStarred }).then(function () {
                showToast(wasStarred ? 'Unstarred' : 'Starred \u2605', 'success');
                renderLightbox();
            });
        });
    }

    /* ============================================================
       CONTEXT MENU
       ============================================================ */
    function hideContextMenu() {
        if (contextMenuEl) contextMenuEl.style.display = 'none';
        // Remove any open submenus
        document.querySelectorAll('.cr-ctx-sub').forEach(function (s) { s.remove(); });
    }

    function showContextMenu(e, img) {
        e.preventDefault();
        hideContextMenu();
        if (!contextMenuEl) {
            contextMenuEl = document.createElement('div');
            contextMenuEl.className = 'cr-ctx-menu';
            document.body.appendChild(contextMenuEl);
        }

        var imgFolder = img.folder || currentFolder;
        var imgMeta = metadata[img.filename] || { starred: false, games: [], packages: [] };
        var isStarred = imgMeta.starred;

        var h = '';
        // Star / Unstar
        h += '<div class="cr-ctx-item" data-action="star">';
        h += '<span class="cr-ctx-check">' + (isStarred ? '\u2605' : '\u2606') + '</span>';
        h += (isStarred ? 'Unstar' : 'Star');
        h += '</div>';

        // Copy Image
        h += '<div class="cr-ctx-item" data-action="copy-image">';
        h += '<span class="cr-ctx-check">\uD83D\uDCCB</span>Copy Image';
        h += '</div>';

        h += '<div class="cr-ctx-sep"></div>';

        // Move to (submenu)
        h += '<div class="cr-ctx-item" data-action="move-sub">';
        h += '<span class="cr-ctx-check">\u21E8</span>Move to';
        h += '<span class="cr-ctx-arrow">\u25B6</span>';
        h += '</div>';

        h += '<div class="cr-ctx-sep"></div>';

        // Assign to Game (submenu)
        h += '<div class="cr-ctx-item" data-action="game-sub">';
        h += '<span class="cr-ctx-check">\uD83C\uDFAE</span>Assign to Game';
        h += '<span class="cr-ctx-arrow">\u25B6</span>';
        h += '</div>';

        // Assign to Package (submenu)
        h += '<div class="cr-ctx-item" data-action="pkg-sub">';
        h += '<span class="cr-ctx-check">\uD83D\uDCE6</span>Assign to Package';
        h += '<span class="cr-ctx-arrow">\u25B6</span>';
        h += '</div>';

        contextMenuEl.innerHTML = h;
        contextMenuEl.style.display = 'block';

        // Position: clamp to viewport
        var mw = contextMenuEl.offsetWidth;
        var mh = contextMenuEl.offsetHeight;
        var left = e.clientX;
        var top = e.clientY;
        if (left + mw > window.innerWidth - 8) left = window.innerWidth - 8 - mw;
        if (top + mh > window.innerHeight - 8) top = window.innerHeight - 8 - mh;
        if (left < 4) left = 4;
        if (top < 4) top = 4;
        contextMenuEl.style.left = left + 'px';
        contextMenuEl.style.top = top + 'px';

        // Bind actions
        contextMenuEl.querySelectorAll('.cr-ctx-item').forEach(function (item) {
            var action = item.getAttribute('data-action');

            item.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (action === 'star') {
                    updateImageMeta(img.filename, { starred: !isStarred }).then(function () {
                        hideContextMenu();
                        showToast(isStarred ? 'Unstarred' : 'Starred \u2605', 'success');
                        loadFolder(currentFolder);
                    });
                } else if (action === 'copy-image') {
                    hideContextMenu();
                    var copyUrl = API_BASE + '/image?folder=' + encodeURIComponent(imgFolder) + '&file=' + encodeURIComponent(img.filename);
                    fetch(copyUrl).then(function (r) { return r.blob(); }).then(function (blob) {
                        return navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                    }).then(function () {
                        showToast('Image copied to clipboard', 'success');
                    }).catch(function (err) {
                        showToast('Copy failed: ' + err.message, 'error');
                    });
                }
            });

            // Submenu hover handlers
            if (action === 'move-sub' || action === 'game-sub' || action === 'pkg-sub') {
                item.addEventListener('mouseenter', function () {
                    document.querySelectorAll('.cr-ctx-sub').forEach(function (s) { s.remove(); });
                    var sub = document.createElement('div');
                    sub.className = 'cr-ctx-sub';
                    var sh = '';

                    if (action === 'move-sub') {
                        var moveFolders = ['unapproved', 'approved', 'rejected'];
                        for (var mi = 0; mi < moveFolders.length; mi++) {
                            var mf = moveFolders[mi];
                            if (mf === imgFolder) continue;
                            var mfi = FOLDERS[mf];
                            sh += '<div class="cr-ctx-item" data-move="' + mf + '" style="color:' + mfi.color + '">' + mfi.label + '</div>';
                        }
                    } else if (action === 'game-sub') {
                        if (gamesList.length === 0) {
                            sh += '<div class="cr-ctx-item disabled">No games found</div>';
                        }
                        for (var gi = 0; gi < gamesList.length; gi++) {
                            var g = gamesList[gi];
                            var gName = g.name || g.id || g;
                            var gId = g.id || gName;
                            var assigned = imgMeta.games && imgMeta.games.indexOf(gId) !== -1;
                            sh += '<div class="cr-ctx-item" data-game="' + esc(gId) + '">';
                            sh += '<span class="cr-ctx-check" style="color:#22c55e">' + (assigned ? '\u2713' : '') + '</span>';
                            sh += esc(gName);
                            sh += '</div>';
                        }
                    } else if (action === 'pkg-sub') {
                        var pkgKeys = Object.keys(conceptPackages);
                        for (var pi = 0; pi < pkgKeys.length; pi++) {
                            var pk = conceptPackages[pkgKeys[pi]];
                            var inPkg = imgMeta.packages && imgMeta.packages.indexOf(pk.id) !== -1;
                            sh += '<div class="cr-ctx-item" data-pkg="' + esc(pk.id) + '">';
                            sh += '<span class="cr-ctx-check" style="color:' + (pk.color || '#a78bfa') + '">' + (inPkg ? '\u2713' : '') + '</span>';
                            sh += esc(pk.name);
                            sh += '</div>';
                        }
                        sh += '<div class="cr-ctx-sep"></div>';
                        sh += '<div class="cr-ctx-item" data-pkg-create="1">+ Create New...</div>';
                    }

                    sub.innerHTML = sh;
                    document.body.appendChild(sub);

                    // Position submenu to the right
                    var parentRect = item.getBoundingClientRect();
                    var subLeft = parentRect.right + 2;
                    var subTop = parentRect.top;
                    if (subLeft + sub.offsetWidth > window.innerWidth - 8) subLeft = parentRect.left - sub.offsetWidth - 2;
                    if (subTop + sub.offsetHeight > window.innerHeight - 8) subTop = window.innerHeight - 8 - sub.offsetHeight;
                    sub.style.left = subLeft + 'px';
                    sub.style.top = subTop + 'px';

                    // Bind submenu actions
                    sub.querySelectorAll('.cr-ctx-item').forEach(function (si) {
                        si.addEventListener('click', function (sev) {
                            sev.stopPropagation();
                            var moveTarget = si.getAttribute('data-move');
                            var gameTarget = si.getAttribute('data-game');
                            var pkgTarget = si.getAttribute('data-pkg');
                            var pkgCreate = si.getAttribute('data-pkg-create');

                            if (moveTarget) {
                                hideContextMenu();
                                moveFiles([img.filename], imgFolder, moveTarget).then(function () {
                                    showToast('Moved to ' + FOLDERS[moveTarget].label, 'success');
                                    loadFolder(currentFolder);
                                }).catch(function (err) { showToast('Move failed: ' + err.message, 'error'); });
                            } else if (gameTarget) {
                                var gList = (imgMeta.games || []).slice();
                                var gIdx = gList.indexOf(gameTarget);
                                if (gIdx !== -1) gList.splice(gIdx, 1); else gList.push(gameTarget);
                                hideContextMenu();
                                updateImageMeta(img.filename, { games: gList }).then(function () {
                                    showToast('Game assignment updated', 'success');
                                    loadFolder(currentFolder);
                                });
                            } else if (pkgTarget) {
                                var pList = (imgMeta.packages || []).slice();
                                var pIdx = pList.indexOf(pkgTarget);
                                if (pIdx !== -1) pList.splice(pIdx, 1); else pList.push(pkgTarget);
                                hideContextMenu();
                                updateImageMeta(img.filename, { packages: pList }).then(function () {
                                    showToast('Package assignment updated', 'success');
                                    loadFolder(currentFolder);
                                });
                            } else if (pkgCreate) {
                                hideContextMenu();
                                openPackageCreateModal(img);
                            }
                        });
                    });
                });
            }
        });
    }

    function openPackageCreateModal(imgToAssign) {
        var colors = ['#a78bfa','#f59e0b','#22c55e','#ef4444','#3b82f6','#ec4899','#14b8a6','#f97316'];
        var selectedColor = colors[0];
        var overlay = document.createElement('div');
        overlay.className = 'cr-pkg-modal';
        var h = '<div class="cr-pkg-dialog">';
        h += '<h3>Create Package</h3>';
        h += '<input type="text" class="cr-pkg-name" placeholder="Package name (e.g. 3D Fantasy Stylized)" autofocus>';
        h += '<div class="cr-pkg-colors">';
        for (var ci = 0; ci < colors.length; ci++) {
            h += '<div class="cr-pkg-swatch' + (ci === 0 ? ' active' : '') + '" data-color="' + colors[ci] + '" style="background:' + colors[ci] + '"></div>';
        }
        h += '</div>';
        h += '<div class="cr-pkg-actions">';
        h += '<button class="cr-pkg-btn-cancel">Cancel</button>';
        h += '<button class="cr-pkg-btn-create">Create</button>';
        h += '</div>';
        h += '</div>';
        overlay.innerHTML = h;
        document.body.appendChild(overlay);

        var nameInput = overlay.querySelector('.cr-pkg-name');
        nameInput.focus();

        overlay.querySelectorAll('.cr-pkg-swatch').forEach(function (sw) {
            sw.addEventListener('click', function () {
                overlay.querySelectorAll('.cr-pkg-swatch').forEach(function (s) { s.classList.remove('active'); });
                sw.classList.add('active');
                selectedColor = sw.getAttribute('data-color');
            });
        });

        overlay.querySelector('.cr-pkg-btn-cancel').addEventListener('click', function () { overlay.remove(); });
        overlay.addEventListener('click', function (ev) { if (ev.target === overlay) overlay.remove(); });

        overlay.querySelector('.cr-pkg-btn-create').addEventListener('click', function () {
            var name = nameInput.value.trim();
            if (!name) { nameInput.style.borderColor = '#ef4444'; return; }
            createPackage(name, selectedColor).then(function (data) {
                overlay.remove();
                showToast('Package "' + name + '" created', 'success');
                // Auto-assign image if provided
                if (imgToAssign && data.package) {
                    var pList = (metadata[imgToAssign.filename] && metadata[imgToAssign.filename].packages || []).slice();
                    pList.push(data.package.id);
                    updateImageMeta(imgToAssign.filename, { packages: pList }).then(function () {
                        loadFolder(currentFolder);
                    });
                }
            }).catch(function (err) {
                showToast('Failed: ' + err.message, 'error');
            });
        });

        nameInput.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') overlay.querySelector('.cr-pkg-btn-create').click();
            if (ev.key === 'Escape') overlay.remove();
        });
    }

    /* ============================================================
       KEYBOARD HANDLING
       ============================================================ */
    function handleKeyDown(e) {
        if (!visible) return;

        // Reject modal open -- let it handle itself
        var rejectModal = rootEl && rootEl.querySelector('#cr-reject-modal');
        if (rejectModal && rejectModal.classList.contains('open')) {
            if (e.key === 'Escape') {
                rejectModal.classList.remove('open');
                e.preventDefault();
            }
            return;
        }

        if (lightboxOpen) {
            if (e.key === 'Escape') {
                closeLightbox();
                e.preventDefault();
            } else if (e.key === 'ArrowLeft') {
                lightboxNav(-1);
                e.preventDefault();
            } else if (e.key === 'ArrowRight') {
                lightboxNav(1);
                e.preventDefault();
            } else if (e.key === 'Enter' && currentFolder === 'unapproved') {
                var img = displayOrder[lightboxIndex];
                if (img) doApprove([img.filename]);
                e.preventDefault();
            } else if ((e.key === 'Delete' || e.key === 'Backspace') && currentFolder === 'unapproved') {
                var img2 = displayOrder[lightboxIndex];
                if (img2) openRejectModal([img2.filename]);
                e.preventDefault();
            }
            return;
        }

        // Grid-level shortcuts
        if (e.key === 'Escape') {
            doDeselectAll();
            e.preventDefault();
        } else if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            doSelectAll();
        }
    }

    /* ============================================================
       PUBLIC API
       ============================================================ */
    var keyboardBound = false;

    function init(containerId) {
        var container = document.getElementById(containerId);
        if (!container) {
            console.warn('[ConceptReviewer] Container not found:', containerId);
            return;
        }
        containerEl = container;

        injectStyles();

        // Clear any previous content (handles re-init after pipeline re-render)
        containerEl.innerHTML = '';

        // Create the root element inside the container
        rootEl = document.createElement('div');
        rootEl.style.height = '100%';
        containerEl.appendChild(rootEl);

        // Create hover preview element (reused across renders)
        if (!hoverPreviewEl) {
            hoverPreviewEl = document.createElement('div');
            hoverPreviewEl.className = 'cr-hover-preview';
            hoverPreviewEl.innerHTML = '<img src="" alt=""><div class="cr-hover-name"></div>';
            document.body.appendChild(hoverPreviewEl);
            // Close 3D preview when mouse leaves the preview panel itself
            hoverPreviewEl.addEventListener('mouseleave', function (e) {
                if (!hoverPreviewEl.classList.contains('has-3d')) return;
                // Check if mouse went back to a thumb card — if so, let that thumb's mouseenter handle it
                var related = e.relatedTarget;
                if (related && related.closest && related.closest('.cr-thumb')) return;
                hoverPreviewEl.classList.remove('visible', 'has-3d');
                destroyHoverScene();
            });
        }

        // Bind keyboard and context menu dismiss only once
        if (!keyboardBound) {
            document.addEventListener('keydown', handleKeyDown);
            document.addEventListener('click', function () { hideContextMenu(); });
            document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hideContextMenu(); });
            keyboardBound = true;
        }

        // Fetch games list for context menu
        fetchGamesList();

        render();
    }

    function show() {
        visible = true;
        if (containerEl) containerEl.style.display = '';
        // Refresh on show
        if (rootEl) loadFolder(currentFolder);
    }

    function hide() {
        visible = false;
        if (containerEl) containerEl.style.display = 'none';
        if (lightboxOpen) closeLightbox();
    }

    function refresh() {
        if (rootEl) loadFolder(currentFolder);
    }

    return {
        init: init,
        show: show,
        hide: hide,
        refresh: refresh
    };

})();
