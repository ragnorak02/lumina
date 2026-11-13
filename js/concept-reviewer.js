/* ============================================================
   concept-reviewer.js — Concept Review (window.ConceptReviewer),
   a Pipeline sub-view.
     - Folder tabs: True Template (starred) / All / Unapproved /
       Approved / Generated / Rejected
     - Class + gender filters, Group / Name / Date sort
     - Multi-select (click, Shift+click range, Ctrl+A)
     - Approve / Reject / Move back / Generate 3D / Sync models,
       one toast per batch with Undo where the server can move back
     - Lightbox preview, hover preview (one shared WebGL renderer
       for 3D models), right-click menu via Lumina.menu

   Owned by PipelineTab: init(el), show(), hide(), refresh(),
   handleKey(e) (routed from the Pipeline tab's single
   Lumina.hotkeys binding, so it never fires on other tabs).
   ============================================================ */

window.ConceptReviewer = (function () {
    'use strict';

    var L = window.Lumina;
    var API_BASE = '/api/pipeline/concepts';
    var FOLDERS = {
        __starred:  { label: 'True Template', pill: 'warn', virtual: true },
        __all:      { label: 'All',           pill: '',     virtual: true },
        unapproved: { label: 'Unapproved',    pill: 'warn' },
        approved:   { label: 'Approved',      pill: 'ok' },
        generated:  { label: 'Generated',     pill: 'accent' },
        rejected:   { label: 'Rejected',      pill: 'bad' }
    };
    var FOLDER_ORDER = ['__starred', '__all', 'unapproved', 'approved', 'generated', 'rejected'];
    var FOLDER_PATHS = {
        unapproved: 'pipeline/concepts/unapproved',
        approved:   'pipeline/concepts/approved',
        generated:  'pipeline/concepts/generated',
        rejected:   'pipeline/concepts/rejected'
    };
    var MOVE_BACK = { generated: 'approved', approved: 'unapproved', rejected: 'unapproved' };
    var PACKAGE_COLORS = ['purple', 'gold', 'green', 'red', 'blue', 'teal', 'orange', 'slate'];

    /* ---- State ---- */
    var rootEl = null;
    var els = {};
    var visible = false;
    var currentFolder = 'unapproved';
    var images = [];
    var counts = { __starred: 0, __all: 0, unapproved: 0, approved: 0, generated: 0, rejected: 0 };
    var selectedSet = {};
    var lastClickedIndex = -1;
    var displayOrder = [];
    var loading = false;
    var loadError = null;
    var loadSeq = 0;
    var filterClass = '';
    var filterGender = '';
    var sortMode = 'date-desc';     // 'group' | 'name-asc' | 'name-desc' | 'date-desc' | 'date-asc'
    var metadata = {};              // { [filename]: { starred, games, packages, farthestStage } }
    var conceptPackages = {};       // { [pkgId]: { id, name, color } }
    var gamesList = [];
    var lightboxIndex = -1;
    var lightboxShow3d = false;

    /* ---- Filename parsing: "warriorFemale1.png" → { className, gender, number } ---- */
    function parseFilename(filename) {
        var base = filename.replace(/\.[^.]+$/, '');
        var match = base.match(/^([a-z]+?)(Male|Female)(\d+)$/i);
        if (!match) return { className: base, gender: '', number: 0 };
        return { className: match[1].toLowerCase(), gender: match[2], number: parseInt(match[3], 10) || 0 };
    }

    function getFilterOptions() {
        var classes = {}, genders = {};
        images.forEach(function (img) {
            var p = parseFilename(img.filename);
            if (p.gender && p.className) classes[p.className] = true;
            if (p.gender) genders[p.gender] = true;
        });
        return { classes: Object.keys(classes).sort(), genders: Object.keys(genders).sort() };
    }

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
        list = list.slice();
        if (sortMode === 'name-desc') list.sort(function (a, b) { return b.filename.localeCompare(a.filename); });
        else if (sortMode === 'date-desc') list.sort(function (a, b) { return (b.modified || '').localeCompare(a.modified || ''); });
        else if (sortMode === 'date-asc') list.sort(function (a, b) { return (a.modified || '').localeCompare(b.modified || ''); });
        else list.sort(function (a, b) { return a.filename.localeCompare(b.filename); });
        return list;
    }

    function groupImages(list) {
        var groups = {}, other = [];
        list.forEach(function (img) {
            var p = parseFilename(img.filename);
            if (!p.gender) { other.push(img); return; }
            var key = p.className + p.gender;
            if (!groups[key]) {
                groups[key] = { key: key, label: p.className.charAt(0).toUpperCase() + p.className.slice(1) + ' ' + p.gender, images: [] };
            }
            groups[key].images.push(img);
        });
        var sorted = Object.keys(groups).sort().map(function (k) { return groups[k]; });
        if (other.length) sorted.push({ key: '_other', label: 'Other', images: other });
        return sorted;
    }

    function selectedFiles() { return Object.keys(selectedSet); }
    function selectedCount() { return selectedFiles().length; }
    function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
    function imgFolderOf(img) { return img.folder || currentFolder; }
    function imageUrl(img) {
        return API_BASE + '/image?folder=' + encodeURIComponent(imgFolderOf(img)) + '&file=' + encodeURIComponent(img.filename);
    }
    function modelThumbUrl(img) { return API_BASE + '/model-thumb?file=' + encodeURIComponent(img.modelFile); }
    function pkgColor(pk) {
        if (!pk || !pk.color) return 'var(--c-purple)';
        return /^var\(--c-[a-z]+\)$/.test(pk.color) || /^#[0-9a-f]{3,8}$/i.test(pk.color) ? pk.color : 'var(--c-purple)';
    }
    function okFiles(res) {
        return ((res && res.results) || []).filter(function (r) { return r.ok; }).map(function (r) { return r.file; });
    }

    /* ============================================================
       API
       ============================================================ */
    function postJson(path, body, prefix) {
        return L.api(API_BASE + path, { method: 'POST', body: body, errorPrefix: prefix });
    }
    function moveFiles(files, from, to) {
        return postJson('/move', { files: files, from: from, to: to }, 'Move failed');
    }
    function updateImageMeta(filename, updates) {
        return L.api(API_BASE + '/metadata/' + encodeURIComponent(filename), { method: 'PUT', body: updates, errorPrefix: 'Update failed' })
            .then(function (data) { if (data.metadata) metadata[filename] = data.metadata; return data; });
    }
    function openFolder(folderKey) {
        var p = FOLDER_PATHS[folderKey];
        if (!p) return;
        L.api('/api/open-path', { method: 'POST', body: { path: p, root: 'project' }, errorPrefix: 'Open folder' }).catch(function () {});
    }
    function fetchGamesList() {
        return L.store.games().then(function (data) {
            gamesList = Array.isArray(data) ? data : (data && data.games) || [];
        }).catch(function () { gamesList = []; });
    }

    /** Offer an Undo toast that moves the files back where they came from */
    function undoToast(message, files, from, to, type) {
        if (!files.length) return;
        L.toast(message, type || 'ok', {
            duration: 7000,
            action: {
                label: 'Undo',
                onClick: function () {
                    moveFiles(files, to, from).then(function (res) {
                        var n = okFiles(res).length;
                        L.toast(n === files.length ? 'Undone' : 'Undo moved ' + n + ' of ' + files.length, n === files.length ? 'info' : 'warn');
                        loadFolder(currentFolder);
                    }).catch(function () {});
                }
            }
        });
    }

    /* ============================================================
       DATA
       ============================================================ */
    function storeCounts(data) {
        var c = data.counts || {};
        Object.keys(counts).forEach(function (k) { counts[k] = c[k] || 0; });
        if (data.packages) conceptPackages = data.packages;
        (data.images || []).forEach(function (im) {
            metadata[im.filename] = {
                starred: !!im.starred,
                games: im.games || [],
                packages: im.packages || [],
                farthestStage: im.farthestStage || im.folder || 'unapproved'
            };
        });
    }

    function loadFolder(folder) {
        var seq = ++loadSeq;
        loading = true;
        loadError = null;
        renderGrid();
        var isVirtual = FOLDERS[folder] && FOLDERS[folder].virtual;
        var p = L.api(isVirtual ? API_BASE + '/all' : API_BASE + '?folder=' + encodeURIComponent(folder), { silent: true });
        return p.then(function (data) {
            if (seq !== loadSeq) return;
            storeCounts(data);
            var all = data.images || [];
            images = folder === '__starred' ? all.filter(function (im) { return im.starred; }) : all;
            // Keep only selections that still exist
            var still = {};
            images.forEach(function (im) { if (selectedSet[im.filename]) still[im.filename] = true; });
            selectedSet = still;
            lastClickedIndex = -1;
            loading = false;
            renderAll();
        }).catch(function (err) {
            if (seq !== loadSeq) return;
            images = [];
            loading = false;
            loadError = err.message;
            renderAll();
        });
    }

    /* ============================================================
       BUILD (once) — head, action bar, grid, status, lightbox, hover
       ============================================================ */
    function build() {
        rootEl.innerHTML =
            '<div class="l-card cr-root">' +
              '<div class="cr-head">' +
                '<div class="l-seg cr-folders" id="cr-folders" role="tablist" aria-label="Concept folders"></div>' +
                '<span class="pl-spacer"></span>' +
                '<div class="cr-filters">' +
                  '<select class="l-select cr-select" id="cr-filter-class" aria-label="Filter by class"></select>' +
                  '<select class="l-select cr-select" id="cr-filter-gender" aria-label="Filter by gender"></select>' +
                '</div>' +
                '<div class="l-seg cr-sort" id="cr-sort" aria-label="Sort"></div>' +
                '<button type="button" class="l-icon-btn" id="cr-more" title="More actions" aria-label="More actions">' + L.icon('more', 18) + '</button>' +
              '</div>' +
              '<div class="cr-actionbar" id="cr-actionbar"></div>' +
              '<div class="cr-grid-wrap" id="cr-grid-wrap"></div>' +
              '<div class="cr-status" id="cr-status"></div>' +
            '</div>' +
            '<div class="cr-hover" id="cr-hover" aria-hidden="true"></div>' +
            '<div class="cr-lightbox" id="cr-lightbox" role="dialog" aria-modal="true" aria-label="Image preview" tabindex="-1" hidden>' +
              '<button type="button" class="l-icon-btn cr-lb-close" data-lb="close" aria-label="Close preview">' + L.icon('close', 18) + '</button>' +
              '<button type="button" class="l-icon-btn cr-lb-nav prev" data-lb="prev" aria-label="Previous"><span class="cr-chev-l">' + L.icon('chevron', 20) + '</span></button>' +
              '<button type="button" class="l-icon-btn cr-lb-nav next" data-lb="next" aria-label="Next"><span class="cr-chev-r">' + L.icon('chevron', 20) + '</span></button>' +
              '<div class="cr-lb-stage" data-lb="backdrop"><img class="cr-lb-img pl-checker" alt=""></div>' +
              '<div class="l-card cr-lb-bar" id="cr-lb-bar"></div>' +
            '</div>';

        els = {
            folders: rootEl.querySelector('#cr-folders'),
            cls: rootEl.querySelector('#cr-filter-class'),
            gender: rootEl.querySelector('#cr-filter-gender'),
            sort: rootEl.querySelector('#cr-sort'),
            more: rootEl.querySelector('#cr-more'),
            actionbar: rootEl.querySelector('#cr-actionbar'),
            grid: rootEl.querySelector('#cr-grid-wrap'),
            status: rootEl.querySelector('#cr-status'),
            hover: rootEl.querySelector('#cr-hover'),
            lightbox: rootEl.querySelector('#cr-lightbox'),
            lbImg: rootEl.querySelector('.cr-lb-img'),
            lbBar: rootEl.querySelector('#cr-lb-bar')
        };

        els.folders.addEventListener('click', function (e) {
            var b = e.target.closest('[data-folder]');
            if (!b) return;
            var f = b.getAttribute('data-folder');
            if (f === currentFolder) return;
            currentFolder = f;
            selectedSet = {};
            filterClass = filterGender = '';
            renderHead();
            loadFolder(f);
        });
        els.cls.addEventListener('change', function () { filterClass = els.cls.value; onFilterChange(); });
        els.gender.addEventListener('change', function () { filterGender = els.gender.value; onFilterChange(); });
        els.sort.addEventListener('click', function (e) {
            var b = e.target.closest('[data-sort]');
            if (!b) return;
            var w = b.getAttribute('data-sort');
            if (w === 'group') sortMode = 'group';
            else if (w === 'name') sortMode = sortMode === 'name-asc' ? 'name-desc' : 'name-asc';
            else sortMode = sortMode === 'date-desc' ? 'date-asc' : 'date-desc';
            renderSort();
            renderGrid();
        });
        els.more.addEventListener('click', function () { openMoreMenu(els.more); });
        els.actionbar.addEventListener('click', function (e) {
            var b = e.target.closest('[data-action]');
            if (b) runAction(b.getAttribute('data-action'), b);
        });

        // Grid — delegated, bound once
        els.grid.addEventListener('click', function (e) {
            if (e.target.closest('[data-retry]')) { loadFolder(currentFolder); return; }
            if (e.target.closest('.cr-group-check')) return;
            var t = e.target.closest('.cr-thumb');
            if (t) handleThumbClick(parseInt(t.getAttribute('data-index'), 10), e);
        });
        els.grid.addEventListener('dblclick', function (e) {
            var t = e.target.closest('.cr-thumb');
            if (!t) return;
            e.preventDefault();
            openLightbox(parseInt(t.getAttribute('data-index'), 10));
        });
        els.grid.addEventListener('change', function (e) {
            var cb = e.target.closest('.cr-group-check');
            if (cb) toggleGroupSelection(cb.getAttribute('data-group'), cb.checked);
        });
        els.grid.addEventListener('contextmenu', function (e) {
            var t = e.target.closest('.cr-thumb');
            if (!t) return;
            e.preventDefault();
            hideHover();
            var img = displayOrder[parseInt(t.getAttribute('data-index'), 10)];
            if (img) showContextMenu(e.clientX, e.clientY, img);
        });
        els.grid.addEventListener('mouseover', function (e) {
            var t = e.target.closest('.cr-thumb');
            if (t && t !== hoverThumb) scheduleHover(t);
        });
        els.grid.addEventListener('mouseout', function (e) {
            var t = e.target.closest('.cr-thumb');
            if (!t) return;
            var to = e.relatedTarget;
            if (to && (t.contains(to) || els.hover.contains(to))) return;
            hideHover();
        });
        els.grid.addEventListener('scroll', hideHover, { passive: true });
        els.hover.addEventListener('mouseleave', function (e) {
            var to = e.relatedTarget;
            if (to && to.closest && to.closest('.cr-thumb')) return;
            hideHover();
        });

        // Lightbox — delegated, bound once (no per-render listeners)
        els.lightbox.addEventListener('click', function (e) {
            var a = e.target.closest('[data-lb]');
            if (!a) return;
            var act = a.getAttribute('data-lb');
            if (act === 'backdrop' && e.target !== a) return;   // clicks on the image itself don't close
            e.stopPropagation();
            if (act === 'close' || act === 'backdrop') closeLightbox();
            else if (act === 'prev') lightboxNav(-1);
            else if (act === 'next') lightboxNav(1);
            else if (act === 'approve') { var i1 = displayOrder[lightboxIndex]; if (i1) doApprove([i1.filename]); }
            else if (act === 'reject') { var i2 = displayOrder[lightboxIndex]; if (i2) openRejectModal([i2.filename]); }
            else if (act === 'star') toggleStar(displayOrder[lightboxIndex]);
            else if (act === 'view2d') { lightboxShow3d = false; renderLightbox(); }
            else if (act === 'view3d') { lightboxShow3d = true; renderLightbox(); }
        });

        L.theme.onChange(function () { if (hover3d.scene && window.THREE) hover3d.scene.background = new window.THREE.Color(themeColor('--panel-3', '#1c222b')); });
    }

    function onFilterChange() {
        selectedSet = {};
        lastClickedIndex = -1;
        renderGrid();
        renderActionBar();
        renderStatus();
    }

    /* ============================================================
       RENDER
       ============================================================ */
    function renderAll() {
        renderHead();
        renderActionBar();
        renderGrid();
        renderStatus();
        if (lightboxIndex >= 0) {
            if (lightboxIndex >= displayOrder.length) closeLightbox(); else renderLightbox();
        }
    }

    function renderHead() {
        els.folders.innerHTML = FOLDER_ORDER.map(function (fk) {
            var on = fk === currentFolder;
            return '<button type="button" role="tab" data-folder="' + fk + '" aria-pressed="' + on + '" aria-selected="' + on + '">' +
                (fk === '__starred' ? '<span aria-hidden="true">★</span> ' : '') + L.esc(FOLDERS[fk].label) +
                ' <span class="cr-count l-num">' + (counts[fk] || 0) + '</span></button>';
        }).join('');

        var opts = getFilterOptions();
        if (filterClass && opts.classes.indexOf(filterClass) === -1) filterClass = '';
        if (filterGender && opts.genders.indexOf(filterGender) === -1) filterGender = '';
        els.cls.innerHTML = '<option value="">All classes</option>' + opts.classes.map(function (c) {
            return '<option value="' + L.esc(c) + '"' + (c === filterClass ? ' selected' : '') + '>' + L.esc(c.charAt(0).toUpperCase() + c.slice(1)) + '</option>';
        }).join('');
        els.gender.innerHTML = '<option value="">All genders</option>' + opts.genders.map(function (g) {
            return '<option value="' + L.esc(g) + '"' + (g === filterGender ? ' selected' : '') + '>' + L.esc(g) + '</option>';
        }).join('');
        els.cls.disabled = !opts.classes.length;
        els.gender.disabled = !opts.genders.length;
        renderSort();
    }

    function renderSort() {
        var nameArrow = sortMode === 'name-asc' ? ' ↑' : sortMode === 'name-desc' ? ' ↓' : '';
        var dateArrow = sortMode === 'date-asc' ? ' ↑' : sortMode === 'date-desc' ? ' ↓' : '';
        els.sort.innerHTML =
            '<button type="button" data-sort="group" aria-pressed="' + (sortMode === 'group') + '" title="Group by class and gender">Group</button>' +
            '<button type="button" data-sort="name" aria-pressed="' + (nameArrow !== '') + '" title="Sort by name (click again to reverse)">Name' + nameArrow + '</button>' +
            '<button type="button" data-sort="date" aria-pressed="' + (dateArrow !== '') + '" title="Sort by date (click again to reverse)">Date' + dateArrow + '</button>';
    }

    function renderActionBar() {
        var sc = selectedCount();
        var f = currentFolder;
        var n = sc ? ' (' + sc + ')' : '';
        var dis = sc ? '' : ' disabled';
        var h = '<span class="cr-selinfo">' + (sc ? '<b class="l-num">' + sc + '</b> selected' : 'Click to select · Shift+click for a range') + '</span>';
        if (sc) h += '<button type="button" class="l-btn sm ghost" data-action="deselect">Clear</button>';
        h += '<span class="pl-spacer"></span>';
        if (f === 'unapproved') {
            h += '<button type="button" class="l-btn sm primary" data-action="approve"' + dis + '>' + L.icon('check', 16) + 'Approve' + n + '</button>';
            h += '<button type="button" class="l-btn sm danger" data-action="reject"' + dis + '>' + L.icon('close', 16) + 'Reject' + n + '</button>';
        }
        if (f === 'approved') {
            h += '<button type="button" class="l-btn sm primary" data-action="generate"' + dis + ' title="Send selected images to ComfyUI for 3D generation">' + L.icon('cube', 16) + 'Generate 3D' + n + '</button>';
        }
        if (MOVE_BACK[f]) {
            h += '<button type="button" class="l-btn sm" data-action="move-back"' + dis + ' title="Move back to ' + L.esc(FOLDERS[MOVE_BACK[f]].label) + '">Move back' + n + '</button>';
        }
        if (f === 'generated') {
            h += '<button type="button" class="l-btn sm" data-action="sync-models" title="Organize into subfolders and copy matching 3D models from ComfyUI output">' + L.icon('refresh', 16) + 'Sync models</button>';
            h += '<button type="button" class="l-btn sm" data-action="view-models" title="Runs, approval and game assignment live on the Models board">' + L.icon('board', 16) + 'View in Models</button>';
        }
        els.actionbar.innerHTML = h;
    }

    function renderStatus() {
        var dots = [['unapproved', 'warn'], ['approved', 'ok'], ['generated', 'accent'], ['rejected', 'bad']];
        els.status.innerHTML = dots.map(function (d) {
            return '<span class="cr-stat"><span class="l-dot ' + d[1] + '"></span><b class="l-num">' + (counts[d[0]] || 0) + '</b> ' + d[0] + '</span>';
        }).join('') + '<span class="pl-spacer"></span>' +
            (filterClass || filterGender ? '<span class="cr-stat">' + getFilteredImages().length + ' of ' + images.length + ' shown</span>' : '');
    }

    function renderGrid() {
        if (loading && !images.length) {
            var sk = '<div class="cr-grid">';
            for (var s = 0; s < 12; s++) sk += '<div class="l-skeleton cr-skel"></div>';
            els.grid.innerHTML = sk + '</div>';
            return;
        }
        if (loadError) {
            els.grid.innerHTML = '<div class="l-empty"><h3>Couldn\'t load concept art</h3><p>' + L.esc(loadError) + '</p>' +
                '<button type="button" class="l-btn sm" data-retry>' + L.icon('refresh', 16) + 'Retry</button></div>';
            displayOrder = [];
            return;
        }
        var list = getFilteredImages();
        displayOrder = [];
        if (!list.length) {
            var title, msg;
            if (images.length) { title = 'No matches'; msg = 'No images match the current class or gender filter.'; }
            else if (currentFolder === 'unapproved') { title = 'No concepts waiting'; msg = 'Sort art from the Inbox, or drop images into pipeline/concepts/unapproved/.'; }
            else if (currentFolder === 'approved') { title = 'Nothing approved yet'; msg = 'Approved concepts appear here, ready for 3D generation.'; }
            else if (currentFolder === 'generated') { title = 'No generated concepts'; msg = 'Concepts sent to 3D generation appear here with their models.'; }
            else if (currentFolder === '__starred') { title = 'No true templates'; msg = 'Star an image (right-click or S in the preview) to mark it as a template.'; }
            else { title = 'Empty'; msg = 'No images in this folder yet.'; }
            els.grid.innerHTML = '<div class="l-empty"><h3>' + L.esc(title) + '</h3><p>' + L.esc(msg) + '</p></div>';
            return;
        }

        var h = '';
        if (sortMode === 'group') {
            groupImages(list).forEach(function (group) {
                var nSel = group.images.filter(function (im) { return selectedSet[im.filename]; }).length;
                h += '<div class="cr-group" data-group="' + L.esc(group.key) + '">' +
                    '<div class="cr-group-head"><label class="l-check"><input type="checkbox" class="cr-group-check" data-group="' + L.esc(group.key) + '"' +
                    (nSel === group.images.length ? ' checked' : '') + '><span class="cr-group-label">' + L.esc(group.label) + '</span></label>' +
                    '<span class="cr-sub">' + plural(group.images.length, 'image') + '</span></div><div class="cr-grid">';
                group.images.forEach(function (im) { h += thumbHtml(im); });
                h += '</div></div>';
            });
        } else {
            h += '<div class="cr-grid">';
            list.forEach(function (im) { h += thumbHtml(im); });
            h += '</div>';
        }
        els.grid.innerHTML = h;
        updateGroupCheckboxes();
    }

    function thumbHtml(img) {
        var idx = displayOrder.length;
        displayOrder.push(img);
        var sel = !!selectedSet[img.filename];
        var folder = imgFolderOf(img);
        var meta = metadata[img.filename] || {};
        var isVirtual = FOLDERS[currentFolder].virtual;
        var src = folder === 'generated' && img.hasModel && img.hasModelThumb ? modelThumbUrl(img) : imageUrl(img);
        var h = '<div class="cr-thumb' + (sel ? ' selected' : '') + '" tabindex="0" role="button" aria-pressed="' + sel + '"' +
            ' data-index="' + idx + '" data-filename="' + L.esc(img.filename) + '">' +
            '<div class="cr-img pl-checker"><img src="' + L.esc(src) + '" alt="' + L.esc(img.filename) + '" loading="lazy">';
        if (folder === 'generated') {
            h += img.hasModel ? '<span class="l-pill accent cr-badge">3D</span>'
                : '<span class="cr-waiting">Waiting to generate</span>';
        }
        h += '</div><span class="cr-check" aria-hidden="true">' + L.icon('check', 14, { stroke: 3 }) + '</span>';
        if (meta.starred) h += '<span class="cr-star" title="True template" aria-label="Starred">★</span>';
        h += '<div class="cr-info"><div class="cr-name" title="' + L.esc(img.filename) + '">' + L.esc(img.filename) + '</div><div class="cr-meta">' +
            '<span>' + L.esc(L.fmt.bytes(img.size)) + '</span>' +
            (isVirtual && FOLDERS[folder]
                ? '<span class="l-pill ' + FOLDERS[folder].pill + ' cr-folder-pill">' + L.esc(FOLDERS[folder].label) + '</span>'
                : '<span>' + L.esc(L.fmt.relTime(img.modified)) + '</span>') +
            '</div></div></div>';
        return h;
    }

    /* ============================================================
       SELECTION
       ============================================================ */
    function handleThumbClick(index, e) {
        if (index < 0 || index >= displayOrder.length) return;
        var fn = displayOrder[index].filename;
        if (e.shiftKey && lastClickedIndex >= 0) {
            var a = Math.min(lastClickedIndex, index), b = Math.max(lastClickedIndex, index);
            for (var i = a; i <= b; i++) selectedSet[displayOrder[i].filename] = true;
        } else if (selectedSet[fn]) delete selectedSet[fn];
        else selectedSet[fn] = true;
        lastClickedIndex = index;
        selectionChanged();
    }

    function selectionChanged() {
        els.grid.querySelectorAll('.cr-thumb').forEach(function (t) {
            var on = !!selectedSet[t.getAttribute('data-filename')];
            t.classList.toggle('selected', on);
            t.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        updateGroupCheckboxes();
        renderActionBar();
        renderStatus();
    }

    function doSelectAll() {
        selectedSet = {};
        getFilteredImages().forEach(function (im) { selectedSet[im.filename] = true; });
        lastClickedIndex = displayOrder.length - 1;
        selectionChanged();
    }

    function doDeselectAll() {
        selectedSet = {};
        lastClickedIndex = -1;
        selectionChanged();
    }

    function toggleGroupSelection(key, on) {
        groupImages(getFilteredImages()).forEach(function (g) {
            if (g.key !== key) return;
            g.images.forEach(function (im) { if (on) selectedSet[im.filename] = true; else delete selectedSet[im.filename]; });
        });
        selectionChanged();
    }

    function updateGroupCheckboxes() {
        els.grid.querySelectorAll('.cr-group').forEach(function (g) {
            var cb = g.querySelector('.cr-group-check');
            var thumbs = g.querySelectorAll('.cr-thumb');
            var n = 0;
            thumbs.forEach(function (t) { if (selectedSet[t.getAttribute('data-filename')]) n++; });
            cb.checked = n === thumbs.length && n > 0;
            cb.indeterminate = n > 0 && n < thumbs.length;
        });
    }

    /* ============================================================
       ACTIONS — one toast per batch
       ============================================================ */
    function runAction(action, btn) {
        if (action === 'deselect') doDeselectAll();
        else if (action === 'select-all') doSelectAll();
        else if (action === 'approve') doApprove(null, btn);
        else if (action === 'reject') openRejectModal();
        else if (action === 'move-back') doMoveBack(null, btn);
        else if (action === 'generate') openGenerateModal();
        else if (action === 'sync-models') doSyncModels(btn);
        else if (action === 'open-folder') openFolder(currentFolder);
        else if (action === 'refresh') loadFolder(currentFolder);
        else if (action === 'view-models') viewInModels();
    }

    /** Hand over to Pipeline › Models (optionally on one model's detail) */
    function viewInModels(id) {
        if (window.PipelineTab && window.PipelineTab.showModel) window.PipelineTab.showModel(id || null);
    }
    function modelIdOf(img) { return img.subfolder || String(img.filename || '').replace(/\.[^.]+$/, ''); }

    function openMoreMenu(anchor) {
        var isVirtual = FOLDERS[currentFolder].virtual;
        var items = [
            { label: 'Select all (Ctrl+A)', icon: 'check', onClick: doSelectAll },
            { label: 'Clear selection', icon: 'close', onClick: doDeselectAll, disabled: !selectedCount() },
            '-',
            { label: 'Refresh', icon: 'refresh', onClick: function () { loadFolder(currentFolder); } }
        ];
        if (!isVirtual) items.push({ label: 'Open ' + FOLDERS[currentFolder].label + ' folder', icon: 'folder', onClick: function () { openFolder(currentFolder); } });
        if (currentFolder === 'generated') items.push({ label: 'Sync models from ComfyUI', icon: 'cube', onClick: function () { doSyncModels(); } });
        L.menu(anchor, items);
    }

    function doApprove(files, btn) {
        var list = files || selectedFiles();
        if (!list.length) return;
        L.busy(btn, postJson('/approve', { files: list }, 'Approve failed').then(function (res) {
            var ok = okFiles(res);
            var failed = list.length - ok.length;
            if (failed) L.toast(plural(ok.length, 'image') + ' approved, ' + failed + ' failed', 'warn');
            if (ok.length) undoToast(plural(ok.length, 'image') + ' approved', ok, 'unapproved', 'approved');
            closeLightbox();
            ok.forEach(function (f) { delete selectedSet[f]; });
            loadFolder(currentFolder);
        }).catch(function () {}));
    }

    function doReject(files, note) {
        if (!files || !files.length) return;
        postJson('/reject', { files: files, note: note || '' }, 'Reject failed').then(function (res) {
            var ok = okFiles(res);
            var failed = files.length - ok.length;
            if (failed) L.toast(plural(ok.length, 'image') + ' rejected, ' + failed + ' failed', 'warn');
            if (ok.length) undoToast(plural(ok.length, 'image') + ' rejected', ok, 'unapproved', 'rejected', 'info');
            closeLightbox();
            ok.forEach(function (f) { delete selectedSet[f]; });
            loadFolder(currentFolder);
        }).catch(function () {});
    }

    function doMoveBack(files, btn) {
        var list = files || selectedFiles();
        var target = MOVE_BACK[currentFolder];
        if (!list.length || !target) return;
        moveTo(list, currentFolder, target, btn);
    }

    function moveTo(list, from, to, btn) {
        return L.busy(btn, moveFiles(list, from, to).then(function (res) {
            var ok = okFiles(res);
            var failed = list.length - ok.length;
            if (failed) L.toast(plural(ok.length, 'image') + ' moved, ' + failed + ' failed', 'warn');
            if (ok.length) undoToast(plural(ok.length, 'image') + ' moved to ' + FOLDERS[to].label, ok, from, to);
            closeLightbox();
            ok.forEach(function (f) { delete selectedSet[f]; });
            loadFolder(currentFolder);
        }).catch(function () {}));
    }

    function doSyncModels(btn) {
        L.busy(btn, postJson('/sync-models', {}, 'Sync failed').then(function (d) {
            L.toast('Sync complete: ' + (d.migrated || 0) + ' migrated, ' + (d.modelsCopied || 0) + ' models copied, ' +
                (d.modelsFound || 0) + ' with models / ' + (d.totalConcepts || 0) + ' total', 'ok');
            loadFolder(currentFolder);
        }).catch(function () {}));
    }

    function openRejectModal(files) {
        var list = files || selectedFiles();
        if (!list.length) return;
        var body = document.createElement('div');
        body.className = 'cr-modal-body';
        body.innerHTML =
            '<p class="cr-files">' + L.esc(list.slice(0, 8).join(', ')) + (list.length > 8 ? ' and ' + (list.length - 8) + ' more' : '') + '</p>' +
            '<label class="l-field">Rejection note (optional)<textarea class="l-textarea" rows="3" placeholder="Reason for rejection"></textarea></label>';
        var ta = body.querySelector('textarea');
        var m = L.modal({
            title: 'Reject ' + plural(list.length, 'image'),
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Reject', kind: 'danger', onClick: function () { doReject(list, ta.value); } }
            ]
        });
        ta.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); m.close(); doReject(list, ta.value); }
        });
    }

    /* ---- Generate 3D ---- */
    function openGenerateModal() {
        var files = selectedFiles();
        if (!files.length) return;
        var body = document.createElement('div');
        body.className = 'cr-modal-body';
        body.innerHTML = '<div class="l-skeleton cr-gen-skel"></div><p class="cr-sub">Resolving model names…</p>';
        var m = L.modal({ title: 'Generate 3D models', body: body, wide: true });
        L.api('/api/pipeline/generate/resolve-names', { method: 'POST', body: { files: files }, errorPrefix: 'Resolve names' }).then(function (data) {
            if (!m.el.isConnected) return;
            m.close();
            showGenerateForm(data.assignments || []);
        }).catch(function () { m.close(); });
    }

    function showGenerateForm(assignments) {
        if (!assignments.length) { L.toast('Nothing to generate', 'warn'); return; }
        var body = document.createElement('div');
        body.className = 'cr-modal-body';
        var rows = assignments.map(function (a) {
            var url = API_BASE + '/image?folder=approved&file=' + encodeURIComponent(a.file);
            return '<tr><td><div class="cr-gen-file"><img class="pl-checker" src="' + L.esc(url) + '" alt="">' + L.esc(a.file) + '</div></td>' +
                '<td class="ib-mono cr-gen-name">' + L.esc(a.modelName) + '</td></tr>';
        }).join('');
        body.innerHTML =
            '<div class="l-table-wrap cr-gen-table"><table class="l-table"><thead><tr><th>Concept</th><th>Model name</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
            '<div class="cr-gen-opts">' +
              '<label class="l-field">Face count preset<select class="l-select" id="cr-gen-preset">' +
                '<option value="20000" selected>NPC (20,000 faces)</option>' +
                '<option value="85000">Player character (85,000 faces)</option>' +
                '<option value="custom">Custom…</option></select></label>' +
              '<label class="l-field" id="cr-gen-custom-row" hidden>Custom face count' +
                '<input class="l-input" type="number" id="cr-gen-custom" value="20000" min="1000" max="200000" step="1000"></label>' +
            '</div>';
        var preset = body.querySelector('#cr-gen-preset');
        var customRow = body.querySelector('#cr-gen-custom-row');
        preset.addEventListener('change', function () { customRow.hidden = preset.value !== 'custom'; });
        var running = false;
        var m = L.modal({
            title: 'Generate ' + plural(assignments.length, 'model'),
            body: body,
            wide: true,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                {
                    label: 'Generate ' + plural(assignments.length, 'model'), kind: 'primary', onClick: function () {
                        if (running) return false;
                        running = true;
                        var faces = preset.value === 'custom' ? (parseInt(body.querySelector('#cr-gen-custom').value, 10) || 20000) : parseInt(preset.value, 10);
                        var btn = m.el.querySelector('.l-modal-foot .primary');
                        if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
                        doGenerate(assignments, faces).then(function () { m.close(); });
                        return false;
                    }
                }
            ]
        });
    }

    /** Queue jobs one by one; a single toast summarises the batch */
    function doGenerate(assignments, faceCount) {
        var queued = 0, failed = [];
        return assignments.reduce(function (p, item) {
            return p.then(function () {
                return L.api('/api/pipeline/generate', {
                    method: 'POST', silent: true,
                    body: { modelName: item.modelName, faceCount: faceCount, imageFile: item.file }
                }).then(function () { queued++; }).catch(function (err) { failed.push(item.file + ': ' + err.message); });
            });
        }, Promise.resolve()).then(function () {
            if (!failed.length) L.toast(plural(queued, 'model') + ' queued in ComfyUI (' + faceCount.toLocaleString() + ' faces)', 'ok', { action: { label: 'View in Models', onClick: function () { viewInModels(); } } });
            else L.toast(queued + ' queued, ' + failed.length + ' failed — ' + failed[0], 'bad', { duration: 9000 });
        });
    }

    /* ---- Star, games, packages ---- */
    function toggleStar(img) {
        if (!img) return;
        var was = !!(metadata[img.filename] && metadata[img.filename].starred);
        updateImageMeta(img.filename, { starred: !was }).then(function () {
            L.toast(was ? 'Unstarred ' + img.filename : 'Starred ' + img.filename + ' as a true template', 'ok');
            img.starred = !was;
            if (currentFolder === '__starred') loadFolder(currentFolder);
            else {
                var t = els.grid.querySelector('.cr-thumb[data-filename="' + cssEsc(img.filename) + '"]');
                if (t) {
                    var s = t.querySelector('.cr-star');
                    if (!was && !s) t.insertAdjacentHTML('beforeend', '<span class="cr-star" title="True template" aria-label="Starred">★</span>');
                    if (was && s) s.parentNode.removeChild(s);
                }
                if (lightboxIndex >= 0) renderLightbox();
                counts.__starred = Math.max(0, (counts.__starred || 0) + (was ? -1 : 1));
                renderHead();
            }
        }).catch(function () {});
    }
    function cssEsc(s) { return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/"/g, '\\"'); }

    function openGamesModal(img) {
        var chosen = ((metadata[img.filename] || {}).games || []).slice();
        var body = document.createElement('div');
        body.className = 'cr-modal-body';
        var games = gamesList.map(function (g) { return { id: g.id || g.name, name: g.name || g.id }; })
            .sort(function (a, b) { return a.name.localeCompare(b.name); });
        body.innerHTML = games.length
            ? '<div class="cr-chips">' + games.map(function (g) {
                return '<button type="button" class="l-chip" data-game="' + L.esc(g.id) + '" aria-pressed="' + (chosen.indexOf(g.id) !== -1) + '">' + L.esc(g.name) + '</button>';
            }).join('') + '</div>'
            : '<div class="l-empty"><p>No games found.</p></div>';
        body.addEventListener('click', function (e) {
            var c = e.target.closest('[data-game]');
            if (!c) return;
            var id = c.getAttribute('data-game');
            var i = chosen.indexOf(id);
            if (i === -1) chosen.push(id); else chosen.splice(i, 1);
            c.setAttribute('aria-pressed', i === -1 ? 'true' : 'false');
        });
        L.modal({
            title: 'Games for ' + img.filename,
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Save', kind: 'primary', onClick: function () {
                    updateImageMeta(img.filename, { games: chosen }).then(function () {
                        L.toast('Games updated for ' + img.filename, 'ok');
                        if (lightboxIndex >= 0) renderLightbox();
                    }).catch(function () {});
                } }
            ]
        });
    }

    function openPackagesModal(img) {
        var chosen = ((metadata[img.filename] || {}).packages || []).slice();
        var color = PACKAGE_COLORS[0];
        var body = document.createElement('div');
        body.className = 'cr-modal-body';
        function chipsHtml() {
            var keys = Object.keys(conceptPackages);
            if (!keys.length) return '<p class="cr-sub">No packages yet — create one below.</p>';
            return '<div class="cr-chips">' + keys.map(function (k) {
                var pk = conceptPackages[k];
                return '<button type="button" class="l-chip" data-pkg="' + L.esc(pk.id) + '" aria-pressed="' + (chosen.indexOf(pk.id) !== -1) + '">' +
                    '<span class="cr-swatch" style="background:' + pkgColor(pk) + '"></span>' + L.esc(pk.name) + '</button>';
            }).join('') + '</div>';
        }
        body.innerHTML =
            '<div class="cr-pkg-list">' + chipsHtml() + '</div>' +
            '<div class="cr-pkg-new"><span class="l-label">New package</span>' +
              '<div class="cr-pkg-row"><input class="l-input" placeholder="e.g. 3D Fantasy Stylized" aria-label="New package name">' +
              '<button type="button" class="l-btn sm" data-create>' + L.icon('plus', 16) + 'Create</button></div>' +
              '<div class="cr-swatches" role="radiogroup" aria-label="Package colour">' + PACKAGE_COLORS.map(function (c, i) {
                  return '<button type="button" class="cr-swatch-btn" role="radio" data-color="' + c + '" aria-checked="' + (i === 0) + '" aria-label="' + c + '" style="background:var(--c-' + c + ')"></button>';
              }).join('') + '</div>' +
            '</div>';
        var input = body.querySelector('input');
        function create() {
            var name = input.value.trim();
            if (!name) { input.focus(); return; }
            postJson('/packages', { name: name, color: 'var(--c-' + color + ')' }, 'Create package').then(function (data) {
                if (data.package) { conceptPackages[data.package.id] = data.package; chosen.push(data.package.id); }
                input.value = '';
                body.querySelector('.cr-pkg-list').innerHTML = chipsHtml();
            }).catch(function () {});
        }
        body.addEventListener('click', function (e) {
            var c = e.target.closest('[data-pkg]');
            if (c) {
                var id = c.getAttribute('data-pkg');
                var i = chosen.indexOf(id);
                if (i === -1) chosen.push(id); else chosen.splice(i, 1);
                c.setAttribute('aria-pressed', i === -1 ? 'true' : 'false');
            }
            var sw = e.target.closest('[data-color]');
            if (sw) {
                color = sw.getAttribute('data-color');
                body.querySelectorAll('[data-color]').forEach(function (x) { x.setAttribute('aria-checked', x === sw ? 'true' : 'false'); });
            }
            if (e.target.closest('[data-create]')) create();
        });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); create(); } });
        L.modal({
            title: 'Packages for ' + img.filename,
            body: body,
            actions: [
                { label: 'Cancel', kind: 'ghost' },
                { label: 'Save', kind: 'primary', onClick: function () {
                    updateImageMeta(img.filename, { packages: chosen }).then(function () {
                        L.toast('Packages updated for ' + img.filename, 'ok');
                        if (lightboxIndex >= 0) renderLightbox();
                    }).catch(function () {});
                } }
            ]
        });
    }

    function copyImage(img) {
        fetch(imageUrl(img)).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.blob();
        }).then(function (blob) {
            if (blob.type === 'image/png') return blob;
            // Clipboard only takes PNG — re-encode other formats
            return createImageBitmap(blob).then(function (bmp) {
                var c = document.createElement('canvas');
                c.width = bmp.width; c.height = bmp.height;
                c.getContext('2d').drawImage(bmp, 0, 0);
                return new Promise(function (res) { c.toBlob(res, 'image/png'); });
            });
        }).then(function (png) {
            return navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        }).then(function () {
            L.toast('Image copied to clipboard', 'ok');
        }).catch(function (err) {
            L.toast('Copy failed: ' + err.message, 'bad');
        });
    }

    /* ---- Context menu (Lumina.menu at the pointer) ---- */
    function showContextMenu(x, y, img) {
        var anchor = { getBoundingClientRect: function () { return { left: x, right: x, top: y, bottom: y, width: 0, height: 0 }; } };
        var folder = imgFolderOf(img);
        var meta = metadata[img.filename] || {};
        var idx = displayOrder.indexOf(img);
        var items = [
            { label: 'Preview', icon: 'eye', onClick: function () { openLightbox(idx); } },
            { label: meta.starred ? 'Unstar' : 'Star as true template', icon: 'pin', onClick: function () { toggleStar(img); } },
            { label: 'Copy image', icon: 'camera', onClick: function () { copyImage(img); } },
            '-'
        ];
        ['unapproved', 'approved', 'rejected'].forEach(function (f) {
            if (f === folder) return;
            items.push({ label: 'Move to ' + FOLDERS[f].label, icon: 'folder', disabled: !FOLDER_PATHS[folder], onClick: function () { moveTo([img.filename], folder, f); } });
        });
        items.push('-');
        if (folder === 'generated') items.push({ label: 'View in Models', icon: 'board', onClick: function () { viewInModels(modelIdOf(img)); } });
        items.push({ label: 'Assign games…', icon: 'gamepad', onClick: function () { openGamesModal(img); } });
        items.push({ label: 'Packages…', icon: 'board', onClick: function () { openPackagesModal(img); } });
        L.menu(anchor, items);
    }

    /* ============================================================
       HOVER PREVIEW — 2D enlarge, or 3D model with ONE reused renderer
       ============================================================ */
    var hoverThumb = null;
    var hoverTimer = null;
    var hoverToken = 0;
    var hover3d = { renderer: null, scene: null, camera: null, controls: null, model: null, anim: null };

    function themeColor(name, fallback) {
        var v = L.theme.token(name);
        return /^#[0-9a-f]{3,8}$/i.test(v) ? v : fallback;
    }

    function scheduleHover(thumb) {
        hoverThumb = thumb;
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(function () { showHover(thumb); }, 220);
    }

    function hideHover() {
        clearTimeout(hoverTimer);
        hoverThumb = null;
        hoverToken++;
        if (!els.hover) return;
        els.hover.classList.remove('visible', 'has-3d');
        stopHover3d();
    }

    function placeHover(rect, w, h) {
        var gap = 10;
        var left = rect.right + gap;
        if (left + w > window.innerWidth - 8) left = rect.left - w - gap;
        left = Math.max(8, left);
        var top = Math.min(Math.max(8, rect.top + rect.height / 2 - h / 2), window.innerHeight - 8 - h);
        els.hover.style.width = w + 'px';
        els.hover.style.height = h + 'px';
        els.hover.style.left = left + 'px';
        els.hover.style.top = Math.max(8, top) + 'px';
    }

    function showHover(thumb) {
        if (!visible || lightboxIndex >= 0 || thumb !== hoverThumb || !thumb.isConnected) return;
        var img = displayOrder[parseInt(thumb.getAttribute('data-index'), 10)];
        if (!img) return;
        var rect = thumb.getBoundingClientRect();
        var token = ++hoverToken;
        stopHover3d();
        if (img.hasModel && img.modelFile) {
            var w = Math.min(700, window.innerWidth * 0.55), h = Math.min(450, window.innerHeight * 0.55);
            els.hover.innerHTML = '<div class="cr-hover-split"><div class="cr-hover-3d"><div class="l-skeleton cr-hover-skel"></div></div>' +
                '<div class="cr-hover-2d pl-checker"><img src="' + L.esc(imageUrl(img)) + '" alt=""></div></div>' +
                '<div class="cr-hover-name">' + L.esc(img.filename) + '</div>';
            placeHover(rect, w, h);
            els.hover.classList.add('visible', 'has-3d');
            startHover3d(els.hover.querySelector('.cr-hover-3d'), img.modelFile, token);
        } else {
            var pw = rect.width * 2, ph = rect.height * 2;
            var mw = window.innerWidth * 0.5, mh = window.innerHeight * 0.7;
            if (pw > mw) { ph *= mw / pw; pw = mw; }
            if (ph > mh) { pw *= mh / ph; ph = mh; }
            els.hover.innerHTML = '<div class="cr-hover-img pl-checker"><img src="' + L.esc(imageUrl(img)) + '" alt=""></div>' +
                '<div class="cr-hover-name">' + L.esc(img.filename) + '</div>';
            placeHover(rect, pw, ph);
            els.hover.classList.remove('has-3d');
            els.hover.classList.add('visible');
        }
    }

    function ensureHover3d(THREE) {
        if (hover3d.renderer) return;
        var r = new THREE.WebGLRenderer({ antialias: true });
        r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        r.outputEncoding = THREE.sRGBEncoding;                  // r137 API (no outputColorSpace)
        r.toneMapping = THREE.ACESFilmicToneMapping;
        r.toneMappingExposure = 1.5;
        var scene = new THREE.Scene();
        scene.background = new THREE.Color(themeColor('--panel-3', '#1c222b'));
        var camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
        camera.position.set(0, 1.5, 3);
        var controls = new THREE.OrbitControls(camera, r.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.autoRotate = true;
        controls.autoRotateSpeed = 3.0;
        scene.add(new THREE.AmbientLight(0xffffff, 0.9));
        var d1 = new THREE.DirectionalLight(0xffffff, 1.4); d1.position.set(3, 5, 4); scene.add(d1);
        var d2 = new THREE.DirectionalLight(0xffffff, 0.5); d2.position.set(-3, 2, -4); scene.add(d2);
        scene.add(new THREE.GridHelper(10, 20, 0x666666, 0x444444));
        hover3d.renderer = r; hover3d.scene = scene; hover3d.camera = camera; hover3d.controls = controls;
    }

    function startHover3d(container, modelFile, token) {
        L.loadThree().then(function (THREE) {
            if (token !== hoverToken || !container.isConnected) return;
            ensureHover3d(THREE);
            var w = container.clientWidth, h = container.clientHeight;
            if (w < 10 || h < 10) return;
            container.innerHTML = '';
            container.appendChild(hover3d.renderer.domElement);
            hover3d.renderer.setSize(w, h);
            hover3d.camera.aspect = w / h;
            hover3d.camera.updateProjectionMatrix();
            if (!hover3d.anim) loop();
            var url = '/api/browse-file?root=project&path=' + encodeURIComponent('assets/models/hunyuan/comfyui-output/' + modelFile);
            new THREE.GLTFLoader().load(url, function (gltf) {
                if (token !== hoverToken) { disposeObject(gltf.scene); return; }
                clearHoverModel();
                hover3d.model = gltf.scene;
                hover3d.scene.add(gltf.scene);
                var box = new THREE.Box3().setFromObject(gltf.scene);
                var center = box.getCenter(new THREE.Vector3());
                var size = box.getSize(new THREE.Vector3());
                var dist = Math.max(size.x, size.y, size.z) * 2.5;
                hover3d.camera.position.set(center.x + dist * 0.25, center.y + dist * 0.3, center.z + dist * 0.85);
                hover3d.controls.target.copy(center);
                hover3d.controls.update();
            }, undefined, function (err) {
                console.warn('[ConceptReviewer] Model load error:', err);
                if (token === hoverToken) container.insertAdjacentHTML('beforeend', '<div class="cr-hover-err">Model failed to load</div>');
            });
        }).catch(function (err) {
            if (token === hoverToken) container.innerHTML = '<div class="cr-hover-err">' + L.esc(err.message) + '</div>';
        });
    }

    function loop() {
        hover3d.anim = requestAnimationFrame(loop);
        hover3d.controls.update();
        hover3d.renderer.render(hover3d.scene, hover3d.camera);
    }

    function disposeObject(obj) {
        obj.traverse(function (o) {
            if (o.geometry) o.geometry.dispose();
            if (o.material) {
                (Array.isArray(o.material) ? o.material : [o.material]).forEach(function (m) {
                    Object.keys(m).forEach(function (k) { if (m[k] && m[k].isTexture) m[k].dispose(); });
                    m.dispose();
                });
            }
        });
    }

    function clearHoverModel() {
        if (hover3d.model) {
            hover3d.scene.remove(hover3d.model);
            disposeObject(hover3d.model);
            hover3d.model = null;
        }
    }

    /** Stop drawing and detach the canvas; the renderer itself is kept for the next hover */
    function stopHover3d() {
        if (hover3d.anim) { cancelAnimationFrame(hover3d.anim); hover3d.anim = null; }
        if (!hover3d.renderer) return;
        clearHoverModel();
        var c = hover3d.renderer.domElement;
        if (c.parentNode) c.parentNode.removeChild(c);
    }

    /** Free the GPU context entirely (when the sub-view is hidden) */
    function disposeHover3d() {
        stopHover3d();
        if (!hover3d.renderer) return;
        hover3d.controls.dispose();
        hover3d.renderer.dispose();
        hover3d.renderer.forceContextLoss();
        hover3d = { renderer: null, scene: null, camera: null, controls: null, model: null, anim: null };
    }

    /* ============================================================
       LIGHTBOX (built once; content updated in place)
       ============================================================ */
    function openLightbox(index) {
        if (index < 0 || index >= displayOrder.length) return;
        hideHover();
        lightboxIndex = index;
        var img = displayOrder[index];
        lightboxShow3d = !!(img.hasModel && img.hasModelThumb);
        els.lightbox.hidden = false;
        renderLightbox();
        els.lightbox.focus();
    }

    function closeLightbox() {
        if (lightboxIndex < 0) return;
        lightboxIndex = -1;
        els.lightbox.hidden = true;
        var t = els.grid.querySelector('.cr-thumb:focus-within, .cr-thumb.selected');
        if (els.lightbox.contains(document.activeElement) && t) t.focus();
    }

    function lightboxNav(dir) {
        if (lightboxIndex < 0 || !displayOrder.length) return;
        lightboxIndex = (lightboxIndex + dir + displayOrder.length) % displayOrder.length;
        var img = displayOrder[lightboxIndex];
        lightboxShow3d = !!(img.hasModel && img.hasModelThumb);
        renderLightbox();
    }

    function renderLightbox() {
        var img = displayOrder[lightboxIndex];
        if (!img) { closeLightbox(); return; }
        var folder = imgFolderOf(img);
        var meta = metadata[img.filename] || {};
        var has3d = img.hasModel && img.hasModelThumb;
        var show3d = has3d && lightboxShow3d;
        els.lbImg.src = show3d ? modelThumbUrl(img) : imageUrl(img);
        els.lbImg.alt = img.filename;
        els.lightbox.querySelectorAll('.cr-lb-nav').forEach(function (b) { b.hidden = displayOrder.length < 2; });

        var h = '<div class="cr-lb-row">' +
            '<span class="cr-lb-name" title="' + L.esc(img.filename) + '">' + L.esc(show3d ? img.modelFile : img.filename) + '</span>' +
            '<span class="cr-sub">' + L.esc(L.fmt.bytes(img.size)) + (img.modelSize ? ' · model ' + L.esc(L.fmt.bytes(img.modelSize)) : '') + '</span>' +
            '<span class="cr-sub l-num">' + (lightboxIndex + 1) + ' / ' + displayOrder.length + '</span>' +
            '<span class="pl-spacer"></span>';
        if (has3d) {
            h += '<div class="l-seg"><button type="button" data-lb="view3d" aria-pressed="' + show3d + '">3D model</button>' +
                '<button type="button" data-lb="view2d" aria-pressed="' + !show3d + '">2D concept</button></div>';
        }
        h += '<button type="button" class="l-btn sm" data-lb="star" aria-pressed="' + !!meta.starred + '">' + (meta.starred ? '★ Starred' : '☆ Star') + ' <kbd>S</kbd></button>';
        if (folder === 'unapproved') {
            h += '<button type="button" class="l-btn sm primary" data-lb="approve">' + L.icon('check', 16) + 'Approve <kbd>Enter</kbd></button>';
            h += '<button type="button" class="l-btn sm danger" data-lb="reject">' + L.icon('close', 16) + 'Reject <kbd>Del</kbd></button>';
        }
        h += '</div><div class="cr-lb-row cr-lb-tags">' +
            '<span class="l-pill ' + (FOLDERS[folder] ? FOLDERS[folder].pill : '') + '">' + L.esc(FOLDERS[folder] ? FOLDERS[folder].label : folder) + '</span>';
        if (meta.farthestStage && meta.farthestStage !== folder) h += '<span class="cr-sub">farthest stage: ' + L.esc(meta.farthestStage) + '</span>';
        (meta.games || []).forEach(function (g) { h += '<span class="l-pill ok">' + L.esc(g) + '</span>'; });
        (meta.packages || []).forEach(function (id) {
            var pk = conceptPackages[id];
            h += '<span class="l-pill"><span class="cr-swatch" style="background:' + pkgColor(pk) + '"></span>' + L.esc(pk ? pk.name : id) + '</span>';
        });
        h += '</div>';
        els.lbBar.innerHTML = h;
    }

    /* ============================================================
       KEYBOARD — called by PipelineTab only while Concept Review is visible
       ============================================================ */
    function handleKey(e) {
        if (!visible || !rootEl || e.defaultPrevented) return;
        if (L.isTyping(e)) {
            // Never steal keys (incl. Ctrl+A) from text fields
            if (e.key === 'Escape' && rootEl.contains(e.target)) { e.preventDefault(); e.target.blur(); }
            return;
        }
        if (document.querySelector('.l-menu')) return;    // a popover menu owns the keyboard

        if (lightboxIndex >= 0) {
            var img = displayOrder[lightboxIndex];
            if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
            else if (e.key === 'ArrowLeft') { e.preventDefault(); lightboxNav(-1); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); lightboxNav(1); }
            else if (e.key === 'Enter' && img && imgFolderOf(img) === 'unapproved' && !e.target.closest('button')) { e.preventDefault(); doApprove([img.filename]); }
            else if ((e.key === 'Delete' || e.key === 'Backspace') && img && imgFolderOf(img) === 'unapproved') { e.preventDefault(); openRejectModal([img.filename]); }
            else if ((e.key === 's' || e.key === 'S') && !e.ctrlKey && !e.metaKey) { e.preventDefault(); toggleStar(img); }
            return;
        }

        var thumb = e.target && e.target.closest ? e.target.closest('.cr-thumb') : null;
        if (e.key === 'Escape') {
            if (selectedCount()) { e.preventDefault(); doDeselectAll(); }
        } else if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            doSelectAll();
        } else if (e.key === 'Enter' && thumb) {
            e.preventDefault();
            openLightbox(parseInt(thumb.getAttribute('data-index'), 10));
        } else if (e.key === ' ' && thumb) {
            e.preventDefault();
            handleThumbClick(parseInt(thumb.getAttribute('data-index'), 10), e);
        } else if (e.key === 'Delete' && currentFolder === 'unapproved' && selectedCount()) {
            e.preventDefault();
            openRejectModal();
        } else if ((e.key === 's' || e.key === 'S') && thumb && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            toggleStar(displayOrder[parseInt(thumb.getAttribute('data-index'), 10)]);
        }
    }

    /* ============================================================
       PUBLIC API
       ============================================================ */
    function init(container) {
        rootEl = typeof container === 'string' ? document.getElementById(container) : container;
        if (!rootEl) return;
        build();
        renderAll();
        fetchGamesList();
    }

    function show() {
        if (!rootEl) return;
        visible = true;
        loadFolder(currentFolder);
    }

    function hide() {
        visible = false;
        hideHover();
        disposeHover3d();
        closeLightbox();
        L.closeMenu && L.closeMenu();
    }

    function refresh() {
        if (!rootEl) return Promise.resolve();
        fetchGamesList();
        return loadFolder(currentFolder);
    }

    return {
        init: init,
        show: show,
        hide: hide,
        refresh: refresh,
        handleKey: handleKey
    };
})();
