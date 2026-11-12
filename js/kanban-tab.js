/* ============================================================
   kanban-tab.js — task board (window.KanbanTab)

   4 columns (Queued / In progress / Done / Failed), drag to move
   and reorder, drop a Claude session onto a task to assign it,
   inline quick-add per column, detail aside, active sessions strip.
   Data: /api/claude/tasks (+ shared SSE for agents).
   Styles: css/tabs/kanban.css (theme tokens only).
   ============================================================ */
var KanbanTab = (function () {
  'use strict';
  var L = window.Lumina;
  var esc = L.esc;

  var COLUMNS = [
    { id: 'queued', label: 'Queued', tone: '' },
    { id: 'in_progress', label: 'In progress', tone: 'warn' },
    { id: 'done', label: 'Done', tone: 'ok' },
    { id: 'failed', label: 'Failed', tone: 'bad' }
  ];
  var TYPES = [
    { id: 'claude', label: 'Claude' },
    { id: 'hunyuan', label: 'Hunyuan' },
    { id: 'chatgpt', label: 'ChatGPT' },
    { id: 'comfyui', label: 'ComfyUI' },
    { id: 'blender', label: 'Blender' },
    { id: 'manual', label: 'Manual' },
    { id: 'other', label: 'Other' }
  ];
  var STATES = {
    running: ['ok', 'Running'], active: ['ok', 'Running'], waiting_input: ['warn', 'Needs input'],
    waiting_permission: ['warn', 'Needs approval'], inactive: ['', 'Idle'], idle: ['', 'Idle'],
    stalled: ['bad', 'Stalled'], ended: ['', 'Ended'], terminated: ['', 'Ended'], unknown: ['', 'Starting']
  };
  var MIME_TASK = 'application/x-lumina-task';
  var MIME_AGENT = 'application/x-lumina-agent';

  var root = null, els = {};
  var tasks = null;            // null = loading
  var loadError = null;
  var agents = [];
  var projects = [];           // [{id, name}]
  var selectedId = null;
  var localOrder = {};         // taskId -> order (until the server stores `order`)
  var dragging = null;         // { kind: 'task'|'agent', id }
  var pendingRender = false;
  var agentSig = '';
  var offs = [];

  /* ---------- Storage ---------- */
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function loadOrder() { try { localOrder = JSON.parse(lsGet('kb-order') || '{}') || {}; } catch (e) { localOrder = {}; } }
  function saveOrder() {
    // Forget ids that no longer exist
    if (Array.isArray(tasks)) {
      var ids = {};
      tasks.forEach(function (t) { ids[t.id] = true; });
      Object.keys(localOrder).forEach(function (k) { if (!ids[k]) delete localOrder[k]; });
    }
    lsSet('kb-order', JSON.stringify(localOrder));
  }

  /* ---------- Helpers ---------- */
  function api(path, opts) { return L.api('/api/claude' + path, opts); }
  function typeOf(id) { return TYPES.filter(function (t) { return t.id === id; })[0] || TYPES[0]; }
  function colOf(id) { return COLUMNS.filter(function (c) { return c.id === id; })[0] || COLUMNS[0]; }
  function stateOf(a) { return STATES[a.attentionState] || STATES[a.status] || STATES.unknown; }
  function agentByPid(pid) { return agents.filter(function (a) { return a.pid === pid; })[0] || null; }
  function liveAgents() { return agents.filter(function (a) { return a.status !== 'terminated' && (a.cwd || a.sessionFile || !/\.exe$/i.test(a.name || '')); }); }
  function projectName(id) {
    if (!id) return '';
    var p = projects.filter(function (x) { return x.id === id; })[0];
    return p ? p.name : id;
  }
  function orderOf(t) {
    if (typeof t.order === 'number') return t.order;
    if (typeof localOrder[t.id] === 'number') return localOrder[t.id];
    return Date.parse(t.createdAt || 0) || 0;
  }
  function columnTasks(colId, excludeId) {
    return (tasks || []).filter(function (t) { return (t.status || 'queued') === colId && t.id !== excludeId; })
      .sort(function (a, b) { return orderOf(a) - orderOf(b); });
  }
  function typeBadge(type) {
    var t = typeOf(type);
    if (t.id === 'claude') return '<span class="l-pill claude kb-type">' + L.icon('claude', 14) + 'Claude</span>';
    return '<span class="l-pill kb-type kb-type-' + t.id + '">' + esc(t.label) + '</span>';
  }

  /* ---------- Render ---------- */
  function buildShell() {
    root.innerHTML =
      '<div class="kb-root">' +
        '<div class="kb-head">' +
          '<h2 class="l-card-title">Task board</h2>' +
          '<span class="kb-meta" data-ref="meta"></span>' +
          '<span class="shell-spacer"></span>' +
          '<label class="l-search kb-search">' + L.icon('search', 16) + '<span class="l-sr">Filter tasks</span><input type="search" data-ref="filter" placeholder="Filter tasks…"></label>' +
          '<button type="button" class="l-icon-btn" data-act="refresh" title="Reload tasks and sessions" aria-label="Reload tasks and sessions">' + L.icon('refresh', 18) + '</button>' +
          '<button type="button" class="l-btn primary" data-act="add">' + L.icon('plus', 16) + 'Add task</button>' +
        '</div>' +
        '<div class="kb-wrap">' +
          '<div class="kb-board" data-ref="board"></div>' +
          '<aside class="l-card kb-detail" data-ref="detail" aria-label="Task details"></aside>' +
        '</div>' +
        '<section class="l-card kb-agents" aria-label="Active Claude sessions">' +
          '<div class="l-card-head plain"><h2 class="l-card-title">Active sessions</h2><span class="l-pill" data-ref="agentCount">0</span>' +
          '<span class="kb-hint">Drag a session onto a task to assign it</span></div>' +
          '<div class="l-card-body kb-agents-grid" data-ref="agents"></div>' +
        '</section>' +
      '</div>';
    els = {};
    root.querySelectorAll('[data-ref]').forEach(function (el) { els[el.getAttribute('data-ref')] = el; });
    root.addEventListener('click', onClick);
    root.addEventListener('dblclick', onDblClick);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('submit', onSubmit);
    root.addEventListener('dragstart', onDragStart);
    root.addEventListener('dragend', onDragEnd);
    root.addEventListener('dragover', onDragOver);
    root.addEventListener('dragleave', onDragLeave);
    root.addEventListener('drop', onDrop);
    els.filter.addEventListener('input', renderBoard);
  }

  function render() {
    if (!root) return;
    if (dragging) { pendingRender = true; return; }
    renderBoard();
    renderDetail();
    renderAgents();
  }

  function renderBoard() {
    if (!els.board) return;
    var live = liveAgents().length;
    if (tasks === null) {
      els.meta.textContent = 'Loading…';
      els.board.innerHTML = COLUMNS.map(function (c) {
        return '<section class="l-card kb-col"><div class="kb-col-head"><span class="l-dot ' + c.tone + '"></span><span class="kb-col-label">' + c.label + '</span></div>' +
          '<div class="kb-col-body"><div class="l-skeleton" style="height:64px"></div><div class="l-skeleton" style="height:64px"></div></div></section>';
      }).join('');
      return;
    }
    if (loadError) {
      els.meta.textContent = '';
      els.board.innerHTML = '<div class="l-card l-empty kb-error"><h3>Could not load tasks</h3><p>' + esc(loadError) + '</p><button type="button" class="l-btn" data-act="refresh">Try again</button></div>';
      return;
    }
    els.meta.textContent = tasks.length + ' task' + (tasks.length === 1 ? '' : 's') + ' · ' + live + ' session' + (live === 1 ? '' : 's');
    var q = (els.filter.value || '').trim().toLowerCase();

    // Keep column scroll + quick-add drafts across re-renders
    var keep = {};
    els.board.querySelectorAll('.kb-col').forEach(function (c) {
      var id = c.getAttribute('data-col');
      var body = c.querySelector('.kb-col-body');
      var input = c.querySelector('.kb-quick input');
      keep[id] = { scroll: body ? body.scrollTop : 0, draft: input ? input.value : '', focused: input && document.activeElement === input };
    });

    els.board.innerHTML = COLUMNS.map(function (c) {
      var all = columnTasks(c.id);
      var items = q ? all.filter(function (t) {
        return (t.title + ' ' + (t.description || '') + ' ' + projectName(t.projectId)).toLowerCase().indexOf(q) >= 0;
      }) : all;
      return '<section class="l-card kb-col" data-col="' + c.id + '" aria-label="' + c.label + '">' +
        '<div class="kb-col-head"><span class="l-dot ' + c.tone + '"></span><span class="kb-col-label">' + c.label + '</span>' +
          '<span class="l-pill kb-count">' + (q ? items.length + '/' : '') + all.length + '</span></div>' +
        '<div class="kb-col-body" data-drop-col="' + c.id + '">' +
          (items.length ? items.map(taskCard).join('') : '<div class="kb-col-empty">' + (q ? 'No matches' : 'Drop tasks here') + '</div>') +
        '</div>' +
        '<form class="kb-quick" data-col="' + c.id + '" autocomplete="off">' +
          '<label class="l-sr" for="kb-quick-' + c.id + '">Add a task to ' + c.label + '</label>' +
          '<input class="l-input" id="kb-quick-' + c.id + '" placeholder="+ Add a task" maxlength="200">' +
        '</form>' +
      '</section>';
    }).join('');

    els.board.querySelectorAll('.kb-col').forEach(function (c) {
      var k = keep[c.getAttribute('data-col')];
      if (!k) return;
      var body = c.querySelector('.kb-col-body');
      var input = c.querySelector('.kb-quick input');
      if (body) body.scrollTop = k.scroll;
      if (input) { input.value = k.draft; if (k.focused) input.focus(); }
    });
  }

  function taskCard(t) {
    var a = t.agentPid ? agentByPid(t.agentPid) : null;
    var st = a ? stateOf(a) : null;
    var proj = projectName(t.projectId);
    return '<article class="kb-task' + (t.id === selectedId ? ' is-selected' : '') + '" draggable="true" tabindex="0" data-task-id="' + esc(t.id) + '" aria-label="' + esc(t.title) + '">' +
      '<div class="kb-task-top">' + typeBadge(t.agentType) +
        (proj ? '<span class="l-pill kb-proj" title="Project">' + esc(proj) + '</span>' : '') +
        '<span class="kb-task-actions">' +
          '<button type="button" class="l-icon-btn sm ghost" data-act="edit" title="Edit task" aria-label="Edit ' + esc(t.title) + '">' + L.icon('edit', 15) + '</button>' +
          '<button type="button" class="l-icon-btn sm ghost kb-del" data-act="delete" title="Delete task" aria-label="Delete ' + esc(t.title) + '">' + L.icon('trash', 15) + '</button>' +
        '</span>' +
      '</div>' +
      '<div class="kb-task-title">' + esc(t.title) + '</div>' +
      (t.description ? '<div class="kb-task-desc">' + esc(t.description) + '</div>' : '') +
      (t.agentPid ? '<div class="kb-task-agent">' + L.icon('claude', 14) + '<span>' + esc(a ? a.name : 'PID ' + t.agentPid) + '</span>' +
        '<span class="l-dot ' + (st ? st[0] : '') + '"></span><span class="kb-task-agent-st">' + esc(st ? st[1] : 'Not running') + '</span></div>' : '') +
    '</article>';
  }

  function renderDetail() {
    if (!els.detail) return;
    var t = selectedId && tasks ? tasks.filter(function (x) { return x.id === selectedId; })[0] : null;
    if (!t) {
      selectedId = null;
      els.detail.innerHTML = '<div class="l-empty kb-detail-empty">' + L.icon('board', 28) + '<p>Select a task to see its details.</p></div>';
      return;
    }
    var a = t.agentPid ? agentByPid(t.agentPid) : null;
    var col = colOf(t.status);
    els.detail.innerHTML =
      '<div class="l-card-head"><h3 class="kb-detail-title">' + esc(t.title) + '</h3></div>' +
      '<div class="l-card-body kb-detail-body">' +
        '<div class="kb-detail-tags">' + typeBadge(t.agentType) + '<span class="l-pill ' + col.tone + '"><span class="l-dot ' + col.tone + '"></span>' + col.label + '</span></div>' +
        (t.description ? '<div><div class="l-label">Description</div><p class="kb-detail-desc">' + esc(t.description) + '</p></div>' : '') +
        '<div><div class="l-label">Project</div><div class="kb-detail-val">' + esc(projectName(t.projectId) || 'None') + '</div></div>' +
        '<div><div class="l-label">Assigned session</div>' +
          (t.agentPid ? '<div class="kb-detail-agent">' + L.icon('claude', 16) + '<span>' + esc(a ? a.name : 'PID ' + t.agentPid) + '</span><span class="l-dot ' + (a ? stateOf(a)[0] : '') + '"></span><span class="kb-task-agent-st">' + esc(a ? stateOf(a)[1] : 'Not running') + '</span></div>'
            : '<div class="kb-detail-val l-muted">Unassigned</div>') +
        '</div>' +
        '<div><div class="l-label">Created</div><div class="kb-detail-val">' + esc(L.fmt.dateTime(t.createdAt)) + '</div></div>' +
        (t.updatedAt ? '<div><div class="l-label">Updated</div><div class="kb-detail-val">' + esc(L.fmt.relTime(t.updatedAt)) + '</div></div>' : '') +
      '</div>' +
      '<div class="l-card-foot kb-detail-foot">' +
        '<button type="button" class="l-btn sm" data-act="edit" data-id="' + esc(t.id) + '">' + L.icon('edit', 15) + 'Edit</button>' +
        (t.agentPid ? '<button type="button" class="l-btn sm" data-act="unassign" data-id="' + esc(t.id) + '">Unassign</button>' : '') +
        '<span class="shell-spacer"></span>' +
        '<button type="button" class="l-btn sm danger" data-act="delete" data-id="' + esc(t.id) + '">' + L.icon('trash', 15) + 'Delete</button>' +
      '</div>';
  }

  function renderAgents() {
    if (!els.agents) return;
    var list = liveAgents();
    els.agentCount.textContent = String(list.length);
    if (!list.length) {
      els.agents.innerHTML = '<div class="l-empty kb-agents-empty"><p>No Claude sessions running.</p></div>';
      return;
    }
    els.agents.innerHTML = list.map(function (a) {
      var st = stateOf(a);
      var out = a.lastOutput ? String(a.lastOutput).replace(/\s+/g, ' ') : '';
      return '<div class="kb-agent' + (st[0] === 'warn' ? ' is-attn' : '') + '" draggable="true" data-agent-pid="' + a.pid + '" title="' + esc(a.cwd || a.name) + '">' +
        '<div class="kb-agent-top"><span class="kb-agent-badge">' + L.icon('claude', 16) + '</span><span class="kb-agent-name">' + esc(a.name || 'PID ' + a.pid) + '</span>' +
          '<span class="l-dot ' + st[0] + '"></span></div>' +
        (out ? '<div class="kb-agent-out">' + esc(out.length > 120 ? out.slice(-120) : out) + '</div>' : '') +
        '<div class="kb-agent-meta"><span>' + esc(st[1]) + '</span><span>' + esc(a.started ? 'started ' + L.fmt.relTime(a.started) : '') + '</span></div>' +
      '</div>';
    }).join('');
  }

  /* ---------- Data ---------- */
  function loadTasks() {
    return api('/tasks', { silent: true }).then(function (data) {
      loadError = null;
      tasks = Array.isArray(data) ? data : [];
      return maybeSeed();
    }).catch(function (err) {
      if (tasks === null) tasks = [];
      loadError = err.message;
    }).then(render);
  }

  function maybeSeed() {
    if (tasks.length || lsGet('kb-seeded')) { lsSet('kb-seeded', '1'); return; }
    lsSet('kb-seeded', '1');
    return api('/tasks', { method: 'POST', silent: true, body: { title: 'Welcome to the task board', description: 'Drag tasks between columns to change their status, or within a column to reorder. Drop a Claude session onto a task to assign it.' } })
      .then(function (r) { if (r && r.task) tasks.push(r.task); })
      .catch(function () {});
  }

  function loadAgents() {
    return api('/agents', { silent: true }).then(function (d) { setAgents(d); }).catch(function () {});
  }
  function setAgents(data) {
    var list = Array.isArray(data) ? data : (data && Array.isArray(data.agents) ? data.agents : null);
    if (!list) return;
    agents = list;
    var sig = list.map(function (a) { return a.pid + ':' + a.attentionState + ':' + a.name + ':' + a.status; }).join('|');
    if (sig === agentSig) return;
    agentSig = sig;
    if (root && tasks !== null) render();
  }

  function loadProjects() {
    return L.store.projects().then(function (d) {
      projects = ((d && d.projects) || []).filter(function (p) { return !p.hidden && !p.duplicateOf; })
        .map(function (p) { return { id: p.id, name: p.name || p.id, pinned: !!p.pinned, cat: p.category }; });
    }).catch(function () {
      return L.store.games().then(function (g) {
        var arr = Array.isArray(g) ? g : ((g && g.games) || []);
        projects = arr.map(function (x) { return { id: x.id, name: x.name || x.id, pinned: false, cat: 'game' }; });
      }).catch(function () { projects = []; });
    }).then(function () {
      projects.sort(function (a, b) {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      if (root && tasks !== null) render();
    });
  }

  function findTask(id) { return (tasks || []).filter(function (t) { return t.id === id; })[0] || null; }

  function replaceTask(t) {
    if (!t) return;
    var i = (tasks || []).findIndex(function (x) { return x.id === t.id; });
    if (i >= 0) tasks[i] = t; else tasks.push(t);
  }

  function updateTask(id, changes, msg) {
    var t = findTask(id);
    if (!t) return Promise.resolve();
    var before = JSON.parse(JSON.stringify(t));
    Object.keys(changes).forEach(function (k) { t[k] = changes[k]; }); // optimistic
    render();
    return api('/tasks/' + encodeURIComponent(id), { method: 'PUT', body: changes, errorPrefix: 'Update task' }).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || 'Update failed');
      if (r && r.task) {
        // Server may not store every field yet (e.g. order) — keep ours
        var keepOrder = changes.order;
        replaceTask(r.task);
        if (typeof keepOrder === 'number' && typeof r.task.order !== 'number') localOrder[id] = keepOrder;
      }
      if (msg) L.toast(msg, 'ok');
    }).catch(function () {
      replaceTask(before);
    }).then(function () { saveOrder(); render(); });
  }

  function createTask(body, msg) {
    return api('/tasks', { method: 'POST', body: body, errorPrefix: 'Create task' }).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || 'Create failed');
      if (r && r.task) replaceTask(r.task);
      if (msg) L.toast(msg, 'ok');
      render();
      return r && r.task;
    }).catch(function () { return null; });
  }

  function deleteTask(id) {
    var t = findTask(id);
    if (!t) return;
    L.confirm('Delete “' + t.title + '”?', { title: 'Delete task?', okLabel: 'Delete', danger: true }).then(function (ok) {
      if (!ok) return;
      var copy = JSON.parse(JSON.stringify(t));
      var savedOrder = orderOf(t);
      api('/tasks/' + encodeURIComponent(id), { method: 'DELETE', errorPrefix: 'Delete task' }).then(function (r) {
        if (r && r.ok === false) throw new Error(r.error || 'Delete failed');
        tasks = tasks.filter(function (x) { return x.id !== id; });
        if (selectedId === id) selectedId = null;
        saveOrder();
        render();
        L.toast('Deleted “' + copy.title + '”', 'info', {
          duration: 7000,
          action: { label: 'Undo', onClick: function () { restoreTask(copy, savedOrder); } }
        });
      }).catch(function () {});
    });
  }

  function restoreTask(copy, order) {
    var body = { title: copy.title, description: copy.description, status: copy.status, agentType: copy.agentType, projectId: copy.projectId, agentPid: copy.agentPid, order: order };
    createTask(body).then(function (t) {
      if (!t) return;
      if (typeof t.order !== 'number') { localOrder[t.id] = order; saveOrder(); }
      selectedId = t.id;
      render();
      L.toast('Restored “' + t.title + '”', 'ok');
    });
  }

  /* ---------- Task form ---------- */
  function openForm(task, defaults) {
    var isEdit = !!task;
    var t = task || Object.assign({ title: '', description: '', status: 'queued', agentType: 'claude', projectId: null, agentPid: null }, defaults || {});
    var projOpts = '<option value="">No project</option>' + projects.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (t.projectId === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
    }).join('');
    if (t.projectId && !projects.some(function (p) { return p.id === t.projectId; })) projOpts += '<option value="' + esc(t.projectId) + '" selected>' + esc(t.projectId) + '</option>';
    var typeOpts = TYPES.map(function (x) { return '<option value="' + x.id + '"' + (t.agentType === x.id ? ' selected' : '') + '>' + x.label + '</option>'; }).join('');
    var statusOpts = COLUMNS.map(function (c) { return '<option value="' + c.id + '"' + (t.status === c.id ? ' selected' : '') + '>' + c.label + '</option>'; }).join('');
    var agentOpts = '<option value="">Unassigned</option>' + liveAgents().map(function (a) {
      return '<option value="' + a.pid + '"' + (t.agentPid === a.pid ? ' selected' : '') + '>' + esc(a.name || 'PID ' + a.pid) + ' (PID ' + a.pid + ')</option>';
    }).join('');
    if (t.agentPid && !agentByPid(t.agentPid)) agentOpts += '<option value="' + t.agentPid + '" selected>PID ' + t.agentPid + ' (not running)</option>';

    var form = document.createElement('form');
    form.className = 'kb-form';
    form.setAttribute('autocomplete', 'off');
    form.innerHTML =
      '<label class="l-field">Title<input class="l-input" name="title" required maxlength="200" value="' + esc(t.title) + '" placeholder="What needs to be done?" autofocus></label>' +
      '<label class="l-field">Description<textarea class="l-textarea" name="description" rows="4" placeholder="Optional details">' + esc(t.description || '') + '</textarea></label>' +
      '<label class="l-field">Project<select class="l-select" name="projectId">' + projOpts + '</select></label>' +
      '<div class="kb-form-row">' +
        '<label class="l-field">Type<select class="l-select" name="agentType">' + typeOpts + '</select></label>' +
        '<label class="l-field">Status<select class="l-select" name="status">' + statusOpts + '</select></label>' +
      '</div>' +
      '<label class="l-field">Assigned session<select class="l-select" name="agentPid">' + agentOpts + '</select></label>' +
      '<p class="kb-form-err" role="alert" hidden>Give the task a title.</p>';

    var modal;
    function save() {
      var fd = new FormData(form);
      var title = String(fd.get('title') || '').trim();
      if (!title) { form.querySelector('.kb-form-err').hidden = false; form.querySelector('[name="title"]').focus(); return false; }
      var body = {
        title: title,
        description: String(fd.get('description') || '').trim(),
        projectId: fd.get('projectId') || null,
        agentType: fd.get('agentType') || 'claude',
        status: fd.get('status') || 'queued',
        agentPid: fd.get('agentPid') ? Number(fd.get('agentPid')) : null
      };
      if (isEdit) {
        if (body.status !== task.status) body.order = Date.now(); // land at the bottom of the new column
        updateTask(task.id, body, 'Task saved');
      } else {
        createTask(body, 'Task created').then(function (nt) { if (nt) { selectedId = nt.id; render(); } });
      }
      return true;
    }
    form.addEventListener('submit', function (e) { e.preventDefault(); if (save()) modal.close(); });
    form.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (save()) modal.close(); }
    });
    var actions = [];
    if (isEdit) actions.push({ label: 'Delete', kind: 'danger', onClick: function () { setTimeout(function () { deleteTask(task.id); }, 0); } });
    actions.push({ label: 'Cancel', kind: 'ghost' });
    actions.push({ label: isEdit ? 'Save' : 'Create task', kind: 'primary', onClick: function () { return save() ? undefined : false; } });
    modal = L.modal({ title: isEdit ? 'Edit task' : 'New task', body: form, actions: actions });
    if (isEdit) modal.el.querySelector('.l-modal-foot .danger').classList.add('kb-foot-left');
  }

  /* ---------- Events ---------- */
  function cardId(el) { var c = el.closest('.kb-task'); return c ? c.getAttribute('data-task-id') : null; }

  function onClick(e) {
    var b = e.target.closest('[data-act]');
    if (b && root.contains(b)) {
      var act = b.getAttribute('data-act');
      var id = b.getAttribute('data-id') || cardId(b);
      e.stopPropagation();
      if (act === 'add') return openForm(null);
      if (act === 'refresh') return L.busy(b, Promise.all([loadTasks(), loadAgents()]));
      if (act === 'edit' && findTask(id)) return openForm(findTask(id));
      if (act === 'delete') return deleteTask(id);
      if (act === 'unassign') return updateTask(id, { agentPid: null }, 'Session unassigned');
      return;
    }
    var card = e.target.closest('.kb-task');
    if (card) {
      var tid = card.getAttribute('data-task-id');
      selectedId = selectedId === tid ? null : tid;
      els.board.querySelectorAll('.kb-task').forEach(function (c) { c.classList.toggle('is-selected', c.getAttribute('data-task-id') === selectedId); });
      renderDetail();
    }
  }

  function onDblClick(e) {
    if (e.target.closest('[data-act]')) return;
    var id = cardId(e.target);
    if (id && findTask(id)) openForm(findTask(id));
  }

  function onKeydown(e) {
    var card = e.target.closest && e.target.closest('.kb-task');
    if (!card || e.target !== card) return;
    var id = card.getAttribute('data-task-id');
    if (e.key === 'Enter') { e.preventDefault(); openForm(findTask(id)); }
    else if (e.key === ' ') { e.preventDefault(); card.click(); }
    else if (e.key === 'Delete') { e.preventDefault(); deleteTask(id); }
    else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      // Keyboard move between columns
      e.preventDefault();
      var t = findTask(id);
      var i = COLUMNS.findIndex(function (c) { return c.id === t.status; }) + (e.key === 'ArrowRight' ? 1 : -1);
      if (i < 0 || i >= COLUMNS.length) return;
      var target = COLUMNS[i].id;
      var last = columnTasks(target, id).pop();
      updateTask(id, { status: target, order: last ? orderOf(last) + 1000 : Date.now() }).then(function () {
        var n = els.board.querySelector('.kb-task[data-task-id="' + id + '"]');
        if (n) n.focus();
      });
    }
  }

  function onSubmit(e) {
    var form = e.target.closest('.kb-quick');
    if (!form) return;
    e.preventDefault();
    var input = form.querySelector('input');
    var title = input.value.trim();
    if (!title) return;
    var col = form.getAttribute('data-col');
    input.value = '';
    createTask({ title: title, status: col, agentType: 'claude' }).then(function (t) {
      if (!t) { input.value = title; return; }
      var again = els.board.querySelector('.kb-quick[data-col="' + col + '"] input');
      if (again) again.focus();
    });
  }

  /* ---------- Drag & drop ---------- */
  function onDragStart(e) {
    var card = e.target.closest && e.target.closest('.kb-task');
    var agent = e.target.closest && e.target.closest('.kb-agent');
    if (card) {
      dragging = { kind: 'task', id: card.getAttribute('data-task-id') };
      e.dataTransfer.setData(MIME_TASK, dragging.id);
      e.dataTransfer.setData('text/plain', findTask(dragging.id) ? findTask(dragging.id).title : '');
      e.dataTransfer.effectAllowed = 'move';
      setTimeout(function () { card.classList.add('is-dragging'); }, 0);
    } else if (agent) {
      dragging = { kind: 'agent', id: Number(agent.getAttribute('data-agent-pid')) };
      e.dataTransfer.setData(MIME_AGENT, String(dragging.id));
      e.dataTransfer.effectAllowed = 'link';
      root.classList.add('kb-agent-dragging');
    }
  }

  function clearDropMarks() {
    root.querySelectorAll('.kb-drop-line').forEach(function (n) { n.remove(); });
    root.querySelectorAll('.is-drop-target, .is-assign-target').forEach(function (n) { n.classList.remove('is-drop-target', 'is-assign-target'); });
  }

  function finishDrag() {
    root.querySelectorAll('.is-dragging').forEach(function (n) { n.classList.remove('is-dragging'); });
    root.classList.remove('kb-agent-dragging');
    clearDropMarks();
    dragging = null;
  }
  function onDragEnd() {
    finishDrag();
    if (pendingRender) { pendingRender = false; render(); }
  }

  // Index in the (visible) column list where the dragged task would land
  function dropIndex(body, y) {
    var cards = Array.prototype.filter.call(body.querySelectorAll('.kb-task'), function (c) { return !dragging || c.getAttribute('data-task-id') !== dragging.id; });
    for (var i = 0; i < cards.length; i++) {
      var r = cards[i].getBoundingClientRect();
      if (y < r.top + r.height / 2) return { index: i, before: cards[i] };
    }
    return { index: cards.length, before: null };
  }

  function onDragOver(e) {
    if (!dragging) return;
    if (dragging.kind === 'agent') {
      var card = e.target.closest('.kb-task');
      clearDropMarks();
      if (card) { e.preventDefault(); e.dataTransfer.dropEffect = 'link'; card.classList.add('is-assign-target'); }
      return;
    }
    var body = e.target.closest('.kb-col-body');
    if (!body) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    var pos = dropIndex(body, e.clientY);
    var line = root.querySelector('.kb-drop-line');
    if (!line) { line = document.createElement('div'); line.className = 'kb-drop-line'; }
    root.querySelectorAll('.is-drop-target').forEach(function (n) { if (n !== body) n.classList.remove('is-drop-target'); });
    body.classList.add('is-drop-target');
    var empty = body.querySelector('.kb-col-empty');
    if (empty) empty.hidden = true;
    if (pos.before) { if (line.nextSibling !== pos.before) body.insertBefore(line, pos.before); }
    else if (line.parentNode !== body || line.nextSibling) body.appendChild(line);
  }

  function onDragLeave(e) {
    var body = e.target.closest && e.target.closest('.kb-col-body');
    if (body && !body.contains(e.relatedTarget)) {
      body.classList.remove('is-drop-target');
      var line = body.querySelector('.kb-drop-line');
      if (line) line.remove();
      var empty = body.querySelector('.kb-col-empty');
      if (empty) empty.hidden = false;
    }
    var card = e.target.closest && e.target.closest('.kb-task');
    if (card && !card.contains(e.relatedTarget)) card.classList.remove('is-assign-target');
  }

  function onDrop(e) {
    if (!dragging) return;
    var d = dragging;
    // The source node may be replaced by the next render, so its dragend
    // would never reach us: clean up here and render once afterwards.
    pendingRender = false;
    if (d.kind === 'agent') {
      var card = e.target.closest('.kb-task');
      finishDrag();
      if (!card) return;
      e.preventDefault();
      var tid = card.getAttribute('data-task-id');
      var a = agentByPid(d.id);
      api('/tasks/' + encodeURIComponent(tid) + '/assign', { method: 'POST', body: { agentPid: d.id }, errorPrefix: 'Assign' }).then(function (r) {
        if (r && r.task) replaceTask(r.task);
        L.toast('Assigned ' + (a ? a.name : 'session') + ' to “' + (findTask(tid) || {}).title + '”', 'ok');
      }).catch(function () {}).then(render);
      return;
    }
    var body = e.target.closest('.kb-col-body');
    if (!body) return;
    e.preventDefault();
    var col = body.getAttribute('data-drop-col');
    var pos = dropIndex(body, e.clientY);
    var t = findTask(d.id);
    finishDrag();
    if (!t) { render(); return; }
    // Neighbours in the full (unfiltered) column order
    var list = columnTasks(col, t.id);
    var prev, next;
    if (pos.before) {
      next = findTask(pos.before.getAttribute('data-task-id'));
      var ni = list.indexOf(next);
      prev = ni > 0 ? list[ni - 1] : null;
    } else {
      // after the last visible card
      var vis = Array.prototype.filter.call(body.querySelectorAll('.kb-task'), function (c) { return c.getAttribute('data-task-id') !== t.id; });
      prev = vis.length ? findTask(vis[vis.length - 1].getAttribute('data-task-id')) : (list.length ? list[list.length - 1] : null);
      var pi = list.indexOf(prev);
      next = pi >= 0 && pi < list.length - 1 ? list[pi + 1] : null;
    }
    var order;
    if (prev && next) order = (orderOf(prev) + orderOf(next)) / 2;
    else if (prev) order = orderOf(prev) + 1000;
    else if (next) order = orderOf(next) - 1000;
    else order = Date.now();
    var sameCol = (t.status || 'queued') === col;
    if (sameCol && orderOf(t) === order) { render(); return; }
    localOrder[t.id] = order;
    saveOrder();
    var changes = { order: order };
    if (!sameCol) changes.status = col;
    updateTask(t.id, changes, sameCol ? null : 'Moved to ' + colOf(col).label);
  }

  /* ---------- Lifecycle ---------- */
  function init(container) {
    root = container || document.getElementById('mode-kanban');
    if (!root) return;
    loadOrder();
    buildShell();
    render();
    offs.push(L.sse.on('agents-updated', setAgents));
    loadProjects();
    loadAgents();
    loadTasks();
  }

  var firstShow = true;
  function onShow() {
    if (!root) return;
    if (firstShow) { firstShow = false; return; }
    loadTasks();
    loadProjects();
  }

  function onHide() {
    if (dragging) onDragEnd();
  }

  return { init: init, onShow: onShow, onHide: onHide };
})();
