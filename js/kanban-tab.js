/* ============================================================
   kanban-tab.js — Claude Tasks Kanban board for LUMINA
   Ported from ClaudeCount BoardView. Renders into #mode-kanban.
   4-column task board + Active Agents section below.
   ============================================================ */

var KanbanTab = (function () {
    'use strict';

    var COLUMNS = [
        { id: 'queued', label: 'Queued', color: '#8b949e' },
        { id: 'in_progress', label: 'In Progress', color: '#f0883e' },
        { id: 'done', label: 'Done', color: '#3fb950' },
        { id: 'failed', label: 'Failed', color: '#f85149' },
    ];

    var tasks = [];
    var agents = [];
    var containerEl = null;
    var eventSource = null;
    var refreshSpinning = false;
    var modalOpen = false;
    var selectedTaskId = null;

    /* ---- API ---- */
    function apiFetch(path, opts) {
        var o = opts || {};
        if (o.body && typeof o.body === 'object') {
            o.headers = o.headers || {};
            o.headers['Content-Type'] = 'application/json';
            o.body = JSON.stringify(o.body);
        }
        return fetch('/api/claude' + path, o).then(function (r) { return r.json(); });
    }

    function esc(s) { return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

    function formatTokens(n) {
        if (!n) return '0';
        if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
        if (n >= 1000) return Math.round(n / 1000) + 'K';
        return String(n);
    }

    function timeAgo(iso) {
        if (!iso) return '';
        var ms = Date.now() - new Date(iso).getTime();
        if (ms < 60000) return Math.round(ms / 1000) + 's';
        if (ms < 3600000) return Math.round(ms / 60000) + 'm';
        if (ms < 86400000) {
            var h = Math.floor(ms / 3600000);
            var m = Math.round((ms % 3600000) / 60000);
            return h + 'h ' + m + 'm';
        }
        return Math.round(ms / 86400000) + 'd';
    }

    function attentionColor(state) {
        var map = { running: '#22c55e', active: '#22c55e', waiting_input: '#f0883e', waiting_permission: '#eab308', inactive: '#8b949e', idle: '#eab308', stalled: '#ef4444', ended: '#6a6450', terminated: '#6a6450', unknown: '#6a6450' };
        return map[state] || '#6a6450';
    }

    function statusLabel(state) {
        var map = { running: 'Processing', active: 'Processing', waiting_input: 'Needs Input', waiting_permission: 'Needs Approval', inactive: 'Idle', idle: 'Idle', stalled: 'Stalled', ended: 'Ended', terminated: 'Ended', unknown: 'Unknown' };
        return map[state] || state || 'Unknown';
    }

    /* ============================================================
       STYLES
       ============================================================ */
    function injectStyles() {
        if (document.getElementById('kanban-tab-styles')) return;
        var s = document.createElement('style');
        s.id = 'kanban-tab-styles';
        s.textContent = [
            '#kanban-root { display:flex; flex-direction:column; height:100%; font-family:"Segoe UI",Tahoma,Geneva,Verdana,sans-serif; color:#c9d1d9; background:#0d1117; overflow:hidden; }',

            /* Board header */
            '.kb-header { display:flex; align-items:center; justify-content:space-between; padding:14px 16px 10px; flex-shrink:0; }',
            '.kb-title { font-size:18px; font-weight:600; color:#e6edf3; }',
            '.kb-meta { font-size:12px; color:#8b949e; }',

            /* Columns container — takes top half */
            '.kb-columns { display:flex; gap:12px; padding:0 16px 16px; flex:1; min-height:0; max-height:50vh; overflow-x:auto; }',

            /* Single column */
            '.kb-col { flex:1; min-width:200px; background:#161b22; border-radius:8px; padding:0; display:flex; flex-direction:column; overflow:hidden; }',
            '.kb-col-header { display:flex; align-items:center; gap:8px; padding:10px 12px; border-bottom:1px solid #21262d; }',
            '.kb-col-dot { width:8px; height:8px; border-radius:50%; flex-shrink:0; }',
            '.kb-col-label { font-size:12px; font-weight:600; flex:1; }',
            '.kb-col-count { font-size:11px; color:#8b949e; background:#21262d; padding:0 6px; border-radius:8px; }',
            '.kb-col-body { flex:1; overflow-y:auto; padding:8px; display:flex; flex-direction:column; gap:8px; min-height:60px; }',
            '.kb-col-body::-webkit-scrollbar { width:4px; }',
            '.kb-col-body::-webkit-scrollbar-thumb { background:rgba(139,148,158,0.2); border-radius:2px; }',
            '.kb-col-body.drag-over { background:rgba(56,139,253,0.06); }',
            '.kb-col-empty { text-align:center; color:#484f58; font-size:11px; padding:16px 8px; }',

            /* Task card */
            '.kb-task { background:#1c2128; border:1px solid #30363d; border-radius:6px; padding:10px; cursor:grab; transition:border-color 0.15s,transform 0.1s; }',
            '.kb-task:hover { border-color:#484f58; transform:translateY(-1px); }',
            '.kb-task.dragging { opacity:0.4; }',
            '.kb-task.agent-drag-over { border-color:#bc8cff; background:rgba(188,140,255,0.06); }',
            '.kb-task-header { display:flex; align-items:center; gap:6px; margin-bottom:4px; }',
            '.kb-badge { font-size:10px; padding:1px 6px; border-radius:3px; text-transform:uppercase; letter-spacing:0.5px; font-weight:600; }',
            '.kb-badge-claude { background:rgba(188,140,255,0.2); color:#bc8cff; }',
            '.kb-task-title { font-size:12px; font-weight:500; color:#e6edf3; }',
            '.kb-task-desc { font-size:11px; color:#8b949e; margin-top:4px; max-height:36px; overflow:hidden; }',
            '.kb-task-agent { font-size:10px; color:#bc8cff; margin-top:6px; display:flex; align-items:center; gap:4px; }',
            '.kb-task-agent-dot { width:5px; height:5px; border-radius:50%; background:#22c55e; }',

            /* Task card inline action buttons */
            '.kb-task-actions { display:flex; gap:3px; margin-left:auto; opacity:0.55; transition:opacity 0.15s; }',
            '.kb-task:hover .kb-task-actions { opacity:1; }',
            '.kb-task-btn { background:transparent; border:1px solid #30363d; border-radius:3px; color:#8b949e; width:20px; height:20px; padding:0; font-size:11px; cursor:pointer; line-height:1; display:flex; align-items:center; justify-content:center; }',
            '.kb-task-btn:hover { color:#c9d1d9; border-color:#484f58; background:rgba(56,139,253,0.08); }',
            '.kb-task-btn.danger:hover { color:#f85149; border-color:#f85149; background:rgba(248,81,73,0.1); }',

            /* Add task button */
            '.kb-add-btn { display:block; width:calc(100% - 16px); margin:4px 8px 8px; padding:8px; border:1px dashed #30363d; border-radius:6px; background:transparent; color:#8b949e; font-size:12px; cursor:pointer; text-align:center; transition:all 0.15s; }',
            '.kb-add-btn:hover { border-color:#484f58; background:rgba(56,139,253,0.06); color:#c9d1d9; }',
            '.kb-task.selected { border-color:#388bfd; background:rgba(56,139,253,0.08); }',

            /* Task detail panel (right side) */
            '.kb-detail { width:280px; flex-shrink:0; border-left:1px solid #21262d; padding:14px; overflow-y:auto; display:flex; flex-direction:column; gap:12px; }',
            '.kb-detail::-webkit-scrollbar { width:4px; }',
            '.kb-detail::-webkit-scrollbar-thumb { background:rgba(139,148,158,0.2); border-radius:2px; }',
            '.kb-detail-empty { display:flex; align-items:center; justify-content:center; height:100%; color:#484f58; font-size:12px; }',
            '.kb-detail-title { font-size:16px; font-weight:600; color:#e6edf3; }',
            '.kb-detail-desc { font-size:12px; color:#8b949e; line-height:1.5; }',
            '.kb-detail-section { font-size:11px; color:#484f58; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:4px; }',
            '.kb-detail-value { font-size:12px; color:#c9d1d9; }',
            '.kb-detail-agent { display:flex; align-items:center; gap:6px; padding:8px; background:#1c2128; border:1px solid #30363d; border-radius:6px; }',
            '.kb-detail-agent-name { font-size:12px; font-weight:500; }',
            '.kb-detail-btns { display:flex; gap:6px; margin-top:4px; }',
            '.kb-detail-btn { flex:1; padding:6px; border:1px solid #30363d; border-radius:6px; background:transparent; color:#c9d1d9; font-size:11px; cursor:pointer; text-align:center; }',
            '.kb-detail-btn:hover { background:#21262d; }',
            '.kb-detail-btn.danger { border-color:#f85149; color:#f85149; }',
            '.kb-detail-btn.danger:hover { background:rgba(248,81,73,0.1); }',

            /* Board layout with detail panel */
            '.kb-board-wrap { display:flex; flex:1; min-height:0; overflow:hidden; }',
            '.kb-board-main { flex:1; display:flex; flex-direction:column; min-height:0; overflow:hidden; }',

            /* Active Agents section — takes bottom half */
            '.kb-agents { border-top:1px solid #21262d; padding:12px 16px; flex:1; min-height:0; overflow-y:auto; }',
            '.kb-agents-header { display:flex; align-items:center; gap:8px; margin-bottom:10px; }',
            '.kb-agents-title { font-size:13px; font-weight:600; color:#8b949e; }',
            '.kb-agents-count { font-size:11px; background:#21262d; color:#8b949e; padding:0 6px; border-radius:8px; }',
            '.kb-agents-actions { margin-left:auto; display:flex; gap:4px; }',
            '.kb-agents-btn { background:none; border:1px solid #30363d; border-radius:4px; color:#8b949e; padding:3px 6px; font-size:11px; cursor:pointer; }',
            '.kb-agents-btn:hover { border-color:#484f58; color:#c9d1d9; }',
            '.kb-agents-btn.spinning svg { animation:kb-spin 1s linear infinite; }',
            '@keyframes kb-spin { from{transform:rotate(0deg);} to{transform:rotate(360deg);} }',

            /* Agent cards grid */
            '.kb-agents-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:8px; }',
            '.kb-agent { background:#161b22; border:1px solid #30363d; border-radius:8px; padding:12px; cursor:grab; transition:border-color 0.15s,transform 0.1s; }',
            '.kb-agent:hover { border-color:#484f58; transform:translateY(-1px); }',
            '.kb-agent.attention { border-color:#d29922; }',
            '.kb-agent-header { display:flex; align-items:center; gap:6px; margin-bottom:6px; }',
            '.kb-agent-name { flex:1; font-size:12px; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
            '.kb-agent-dot { width:6px; height:6px; border-radius:50%; flex-shrink:0; }',
            '.kb-agent-body { min-height:20px; padding:2px 0; }',
            '.kb-agent-output { font-size:11px; font-family:monospace; color:#8b949e; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
            '.kb-agent-meta { display:flex; justify-content:space-between; align-items:center; font-size:11px; color:#484f58; margin-top:4px; }',
            '.kb-agent-status { color:#8b949e; }',
            '.kb-agent-time { color:#484f58; }',

            /* Add task modal */
            '.kb-modal-overlay { position:absolute; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:200; }',
            '.kb-modal { background:#161b22; border:1px solid #30363d; border-radius:10px; padding:20px; width:380px; }',
            '.kb-modal-title { font-size:14px; font-weight:600; margin-bottom:14px; }',
            '.kb-modal-field { margin-bottom:10px; }',
            '.kb-modal-field label { display:block; font-size:11px; color:#8b949e; margin-bottom:4px; text-transform:uppercase; letter-spacing:0.5px; }',
            '.kb-modal-field input,.kb-modal-field textarea { width:100%; padding:8px 10px; border:1px solid #30363d; border-radius:6px; background:#0d1117; color:#c9d1d9; font-size:13px; font-family:inherit; }',
            '.kb-modal-field textarea { resize:vertical; min-height:60px; }',
            '.kb-modal-field input:focus,.kb-modal-field textarea:focus { outline:none; border-color:#388bfd; }',
            '.kb-modal-btns { display:flex; gap:8px; justify-content:flex-end; margin-top:14px; }',
            '.kb-modal-btn { padding:6px 14px; border-radius:6px; font-size:12px; font-weight:500; cursor:pointer; border:1px solid #30363d; }',
            '.kb-modal-btn.cancel { background:transparent; color:#c9d1d9; }',
            '.kb-modal-btn.cancel:hover { background:#21262d; }',
            '.kb-modal-btn.primary { background:#238636; border-color:#238636; color:#fff; }',
            '.kb-modal-btn.primary:hover { background:#2ea043; }',

            /* Toast */
            '.kb-toast { position:absolute; bottom:14px; left:50%; transform:translateX(-50%); padding:8px 16px; border-radius:6px; font-size:12px; font-weight:500; z-index:100; background:rgba(35,134,54,0.9); color:#fff; animation:kb-toast-in 0.2s; }',
            '@keyframes kb-toast-in { from{opacity:0;transform:translateX(-50%) translateY(10px);} to{opacity:1;transform:translateX(-50%) translateY(0);} }',
        ].join('\n');
        document.head.appendChild(s);
    }

    /* ============================================================
       RENDER
       ============================================================ */
    function render() {
        if (!containerEl) return;
        var activeCount = agents.filter(function (a) { return a.status === 'active'; }).length;

        var html = '<div id="kanban-root">';

        /* Header */
        html += '<div class="kb-header">';
        html += '<div class="kb-title">Board</div>';
        html += '<div class="kb-meta">' + activeCount + ' agent' + (activeCount !== 1 ? 's' : '') + '</div>';
        html += '</div>';

        /* Board wrap: columns+agents (left) + detail panel (right) */
        html += '<div class="kb-board-wrap">';
        html += '<div class="kb-board-main">';

        /* Columns */
        html += '<div class="kb-columns">';
        for (var c = 0; c < COLUMNS.length; c++) {
            var col = COLUMNS[c];
            var items = tasks.filter(function (t) { return t.status === col.id; });
            html += '<div class="kb-col">';
            html += '<div class="kb-col-header"><span class="kb-col-dot" style="background:' + col.color + '"></span><span class="kb-col-label">' + col.label + '</span><span class="kb-col-count">' + items.length + '</span></div>';
            html += '<div class="kb-col-body" data-drop-col="' + col.id + '">';
            if (items.length === 0) {
                html += '<div class="kb-col-empty">No tasks</div>';
            } else {
                for (var i = 0; i < items.length; i++) {
                    html += renderTaskCard(items[i]);
                }
            }
            html += '</div>';
            if (col.id === 'queued') {
                html += '<button class="kb-add-btn" id="kb-add-task">+ Add Task</button>';
            }
            html += '</div>';
        }
        html += '</div>';

        /* Active Agents */
        html += '<div class="kb-agents">';
        html += '<div class="kb-agents-header">';
        html += '<span class="kb-agents-title">Active Agents</span>';
        html += '<span class="kb-agents-count">' + activeCount + '</span>';
        html += '<div class="kb-agents-actions">';
        html += '<button class="kb-agents-btn' + (refreshSpinning ? ' spinning' : '') + '" id="kb-refresh-agents" title="Refresh"><svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 3a5 5 0 104.546 2.914.5.5 0 01.908-.418A6 6 0 118 2v1z"/><path d="M8 4.466V.534a.25.25 0 01.41-.192l2.36 1.966a.25.25 0 010 .384L8.41 4.658A.25.25 0 018 4.466z"/></svg></button>';
        html += '</div></div>';
        html += '<div class="kb-agents-grid">';
        var shownAgents = agents.filter(function (a) { return a.status !== 'terminated'; });
        if (shownAgents.length === 0) {
            html += '<div style="font-size:11px;color:#484f58;padding:8px;">No active agents detected</div>';
        }
        for (var ai = 0; ai < shownAgents.length; ai++) {
            html += renderAgentCard(shownAgents[ai]);
        }
        html += '</div></div>';

        html += '</div>'; /* end kb-board-main */

        /* Task detail panel */
        html += renderTaskDetail();

        html += '</div>'; /* end kb-board-wrap */
        html += '</div>';
        containerEl.innerHTML = html;
        wireEvents();
    }

    function renderTaskDetail() {
        var html = '<div class="kb-detail">';
        if (!selectedTaskId) {
            html += '<div class="kb-detail-empty">Click a task to view details</div>';
            html += '</div>';
            return html;
        }
        var task = tasks.find(function (t) { return t.id === selectedTaskId; });
        if (!task) {
            html += '<div class="kb-detail-empty">Task not found</div></div>';
            return html;
        }

        var agentType = getAgentType(task.agentType);
        var assignedAgent = task.agentPid ? agents.find(function (a) { return a.pid === task.agentPid; }) : null;
        var statusCol = COLUMNS.find(function (c) { return c.id === task.status; });

        html += '<div class="kb-detail-title">' + esc(task.title) + '</div>';
        html += '<span class="kb-badge" style="background:' + agentType.color + ';color:' + agentType.textColor + ';display:inline-block;margin-bottom:4px;">' + agentType.label + '</span>';

        html += '<div class="kb-detail-btns">';
        html += '<button class="kb-detail-btn" id="kb-detail-edit">Edit</button>';
        if (assignedAgent) html += '<button class="kb-detail-btn" id="kb-detail-unassign">Unassign</button>';
        html += '<button class="kb-detail-btn danger" id="kb-detail-delete">Delete</button>';
        html += '</div>';

        if (task.description) {
            html += '<div><div class="kb-detail-section">Description</div>';
            html += '<div class="kb-detail-desc">' + esc(task.description) + '</div></div>';
        }

        html += '<div><div class="kb-detail-section">Status</div>';
        html += '<div class="kb-detail-value" style="color:' + (statusCol ? statusCol.color : '#8b949e') + '">' + (statusCol ? statusCol.label : task.status) + '</div></div>';

        if (assignedAgent) {
            html += '<div><div class="kb-detail-section">Assigned Agent</div>';
            html += '<div class="kb-detail-agent">';
            html += '<span class="kb-agent-dot" style="background:' + attentionColor(assignedAgent.attentionState || assignedAgent.status) + '"></span>';
            html += '<span class="kb-detail-agent-name">' + esc(assignedAgent.name) + '</span>';
            html += '<span class="kb-badge kb-badge-claude" style="margin-left:auto;">CLAUDE</span>';
            html += '</div></div>';
        }

        html += '<div><div class="kb-detail-section">Created</div>';
        html += '<div class="kb-detail-value">' + (task.createdAt ? new Date(task.createdAt).toLocaleString() : '--') + '</div></div>';

        html += '</div>';
        return html;
    }

    var AGENT_TYPES = [
        { id: 'claude', label: 'CLAUDE', color: 'rgba(188,140,255,0.2)', textColor: '#bc8cff' },
        { id: 'hunyuan', label: 'HUNYUAN', color: 'rgba(0,212,255,0.2)', textColor: '#00d4ff' },
        { id: 'chatgpt', label: 'CHATGPT', color: 'rgba(34,197,94,0.2)', textColor: '#22c55e' },
        { id: 'comfyui', label: 'COMFYUI', color: 'rgba(240,136,62,0.2)', textColor: '#f0883e' },
        { id: 'blender', label: 'BLENDER', color: 'rgba(235,119,52,0.2)', textColor: '#eb7734' },
        { id: 'manual', label: 'MANUAL', color: 'rgba(139,148,158,0.2)', textColor: '#8b949e' },
        { id: 'other', label: 'OTHER', color: 'rgba(139,148,158,0.2)', textColor: '#8b949e' },
    ];

    function getAgentType(id) {
        for (var i = 0; i < AGENT_TYPES.length; i++) {
            if (AGENT_TYPES[i].id === id) return AGENT_TYPES[i];
        }
        return AGENT_TYPES[0]; /* default claude */
    }

    function renderTaskCard(task) {
        var assignedAgent = task.agentPid ? agents.find(function (a) { return a.pid === task.agentPid; }) : null;
        var agentType = getAgentType(task.agentType);
        var html = '<div class="kb-task' + (task.id === selectedTaskId ? ' selected' : '') + '" draggable="true" data-task-id="' + task.id + '">';
        html += '<div class="kb-task-header">';
        html += '<span class="kb-badge" style="background:' + agentType.color + ';color:' + agentType.textColor + '">' + agentType.label + '</span>';
        if (assignedAgent) {
            html += '<span class="kb-agent-dot" style="background:' + attentionColor(assignedAgent.attentionState || assignedAgent.status) + '"></span>';
        }
        html += '<div class="kb-task-actions">';
        html += '<button class="kb-task-btn" data-task-action="edit" title="Edit">✎</button>';
        html += '<button class="kb-task-btn danger" data-task-action="delete" title="Delete">×</button>';
        html += '</div>';
        html += '</div>';
        html += '<div class="kb-task-title">' + esc(task.title) + '</div>';
        if (task.description) {
            var desc = task.description.length > 80 ? task.description.substring(0, 80) + '...' : task.description;
            html += '<div class="kb-task-desc">' + esc(desc) + '</div>';
        }
        if (assignedAgent) {
            html += '<div class="kb-task-agent"><span class="kb-task-agent-dot" style="background:' + attentionColor(assignedAgent.attentionState || assignedAgent.status) + '"></span> ' + esc(assignedAgent.name) + '</div>';
        }
        html += '</div>';
        return html;
    }

    function renderAgentCard(a) {
        var sc = attentionColor(a.attentionState || a.status);
        var isAttention = a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission';
        var bodyText = '';
        if (a.lastOutput) {
            if (a.lastOutput.startsWith('Using:')) bodyText = a.lastOutput;
            else bodyText = a.lastOutput.length > 60 ? a.lastOutput.substring(0, 60) + '...' : a.lastOutput;
        }

        var html = '<div class="kb-agent' + (isAttention ? ' attention' : '') + '" draggable="true" data-agent-pid="' + a.pid + '">';
        html += '<div class="kb-agent-header">';
        html += '<span class="kb-agent-name">' + esc(a.name || 'Unknown') + '</span>';
        html += '<span class="kb-agent-dot" style="background:' + sc + '"></span>';
        html += '<span class="kb-badge kb-badge-claude">CLAUDE</span>';
        html += '</div>';
        html += '<div class="kb-agent-body">';
        if (bodyText) html += '<div class="kb-agent-output">' + esc(bodyText) + '</div>';
        html += '</div>';
        html += '<div class="kb-agent-meta">';
        html += '<span class="kb-agent-status">' + statusLabel(a.attentionState || a.status) + '</span>';
        html += '<span class="kb-agent-time">' + timeAgo(a.started) + '</span>';
        html += '</div>';
        html += '</div>';
        return html;
    }

    /* ============================================================
       EVENTS
       ============================================================ */
    function wireEvents() {
        /* Add task */
        var addBtn = document.getElementById('kb-add-task');
        if (addBtn) addBtn.addEventListener('click', showAddModal);

        /* Refresh agents */
        var refreshBtn = document.getElementById('kb-refresh-agents');
        if (refreshBtn) refreshBtn.addEventListener('click', function () {
            refreshSpinning = true;
            render();
            apiFetch('/refresh', { method: 'POST' }).then(function () { return loadData(); }).then(function () {
                refreshSpinning = false;
                render();
            });
        });

        /* Task: single-click to select, double-click to edit, drag to move */
        var taskEls = containerEl.querySelectorAll('.kb-task');
        for (var i = 0; i < taskEls.length; i++) {
            taskEls[i].addEventListener('click', function (e) {
                /* Inline action buttons handle their own events */
                var actionBtn = e.target.closest('[data-task-action]');
                if (actionBtn) {
                    e.stopPropagation();
                    var action = actionBtn.getAttribute('data-task-action');
                    var taskId = this.getAttribute('data-task-id');
                    var task = tasks.find(function (t) { return t.id === taskId; });
                    if (!task) return;
                    if (action === 'edit') {
                        showEditModal(task);
                    } else if (action === 'delete') {
                        apiFetch('/tasks/' + taskId, { method: 'DELETE' }).then(function () {
                            if (selectedTaskId === taskId) selectedTaskId = null;
                            loadData();
                            showToast('Task deleted');
                        });
                    }
                    return;
                }
                var tid = this.getAttribute('data-task-id');
                selectedTaskId = (selectedTaskId === tid) ? null : tid;
                render();
            });
            taskEls[i].addEventListener('dragstart', function (e) {
                e.dataTransfer.setData('task-id', this.getAttribute('data-task-id'));
                e.dataTransfer.effectAllowed = 'move';
                this.classList.add('dragging');
            });
            taskEls[i].addEventListener('dragend', function () { this.classList.remove('dragging'); });
            taskEls[i].addEventListener('dblclick', function (e) {
                if (e.target.closest('[data-task-action]')) return;
                e.stopPropagation();
                var taskId = this.getAttribute('data-task-id');
                var task = tasks.find(function (t) { return t.id === taskId; });
                if (task) showEditModal(task);
            });
            /* Task cards accept agent drops */
            taskEls[i].addEventListener('dragover', function (e) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                this.classList.add('agent-drag-over');
            });
            taskEls[i].addEventListener('dragleave', function () { this.classList.remove('agent-drag-over'); });
            taskEls[i].addEventListener('drop', function (e) {
                e.stopPropagation();
                e.preventDefault();
                this.classList.remove('agent-drag-over');
                var agentPid = e.dataTransfer.getData('agent-pid');
                var taskId = this.getAttribute('data-task-id');
                if (agentPid && taskId) {
                    apiFetch('/tasks/' + taskId + '/assign', { method: 'POST', body: { agentPid: parseInt(agentPid, 10) } }).then(function () { loadData(); });
                    showToast('Agent assigned to task');
                }
            });
        }

        /* Column drop zones (for moving tasks between columns) */
        var cols = containerEl.querySelectorAll('.kb-col-body');
        for (var j = 0; j < cols.length; j++) {
            cols[j].addEventListener('dragover', function (e) {
                e.preventDefault();
                this.classList.add('drag-over');
            });
            cols[j].addEventListener('dragleave', function () { this.classList.remove('drag-over'); });
            cols[j].addEventListener('drop', function (e) {
                e.preventDefault();
                this.classList.remove('drag-over');
                var taskId = e.dataTransfer.getData('task-id');
                var newStatus = this.getAttribute('data-drop-col');
                /* Only handle task moves, not agent drops */
                if (taskId && newStatus) {
                    apiFetch('/tasks/' + taskId, { method: 'PUT', body: { status: newStatus } }).then(function () { loadData(); });
                }
            });
        }

        /* Agent drag from Active Agents section */
        var agentEls = containerEl.querySelectorAll('.kb-agent');
        for (var k = 0; k < agentEls.length; k++) {
            agentEls[k].addEventListener('dragstart', function (e) {
                e.dataTransfer.setData('agent-pid', this.getAttribute('data-agent-pid'));
                e.dataTransfer.effectAllowed = 'copyMove';
            });
        }

        /* Detail panel buttons */
        var detailEdit = document.getElementById('kb-detail-edit');
        if (detailEdit) detailEdit.addEventListener('click', function () {
            var task = tasks.find(function (t) { return t.id === selectedTaskId; });
            if (task) showEditModal(task);
        });
        var detailDelete = document.getElementById('kb-detail-delete');
        if (detailDelete) detailDelete.addEventListener('click', function () {
            if (selectedTaskId) {
                apiFetch('/tasks/' + selectedTaskId, { method: 'DELETE' }).then(function () {
                    selectedTaskId = null;
                    loadData();
                    showToast('Task deleted');
                });
            }
        });
        var detailUnassign = document.getElementById('kb-detail-unassign');
        if (detailUnassign) detailUnassign.addEventListener('click', function () {
            if (selectedTaskId) {
                apiFetch('/tasks/' + selectedTaskId, { method: 'PUT', body: { agentPid: null } }).then(function () {
                    loadData();
                    showToast('Agent unassigned');
                });
            }
        });
    }

    /* ============================================================
       MODALS / TOASTS
       ============================================================ */
    function showAddModal() {
        modalOpen = true;
        var overlay = document.createElement('div');
        overlay.className = 'kb-modal-overlay';
        /* Use fixed positioning so it survives any innerHTML replacement */
        overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;';
        var typeOpts = '';
        for (var ti = 0; ti < AGENT_TYPES.length; ti++) {
            typeOpts += '<option value="' + AGENT_TYPES[ti].id + '">' + AGENT_TYPES[ti].label + '</option>';
        }
        overlay.innerHTML = '<div class="kb-modal">' +
            '<div class="kb-modal-title">Add Task</div>' +
            '<div class="kb-modal-field"><label>Title</label><input type="text" id="kb-task-title" placeholder="What needs to be done?" autofocus></div>' +
            '<div class="kb-modal-field"><label>Description</label><textarea id="kb-task-desc" placeholder="Optional details..."></textarea></div>' +
            '<div class="kb-modal-field"><label>Type</label><select id="kb-task-type" style="width:100%;padding:8px 10px;border:1px solid #30363d;border-radius:6px;background:#0d1117;color:#c9d1d9;font-size:13px;">' + typeOpts + '</select></div>' +
            '<div class="kb-modal-btns">' +
            '<button class="kb-modal-btn cancel" id="kb-modal-cancel">Cancel</button>' +
            '<button class="kb-modal-btn primary" id="kb-modal-create">Create</button>' +
            '</div></div>';
        /* Append to document.body so it's outside containerEl's innerHTML zone */
        document.body.appendChild(overlay);

        function closeModal() { modalOpen = false; if (overlay.parentNode) overlay.remove(); }

        document.getElementById('kb-modal-cancel').addEventListener('click', closeModal);
        document.getElementById('kb-modal-create').addEventListener('click', function () {
            var titleEl = document.getElementById('kb-task-title');
            var descEl = document.getElementById('kb-task-desc');
            if (!titleEl) return; /* safety: element was destroyed */
            var title = titleEl.value.trim();
            if (!title) return;
            var desc = descEl ? descEl.value.trim() : '';
            var typeEl = document.getElementById('kb-task-type');
            var agentType = typeEl ? typeEl.value : 'claude';
            closeModal();
            apiFetch('/tasks', { method: 'POST', body: { title: title, description: desc, agentType: agentType } }).then(function () {
                loadData();
                showToast('Task created');
            });
        });
        document.getElementById('kb-task-title').addEventListener('keydown', function (e) {
            if (e.key === 'Enter') document.getElementById('kb-modal-create').click();
        });
        /* Focus the title input after a tick (needed for autofocus in dynamic DOM) */
        setTimeout(function () { var el = document.getElementById('kb-task-title'); if (el) el.focus(); }, 50);
    }

    function showEditModal(task) {
        modalOpen = true;
        var overlay = document.createElement('div');
        overlay.className = 'kb-modal-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;';

        /* Build agent type options */
        var typeOptions = '';
        for (var t = 0; t < AGENT_TYPES.length; t++) {
            var at = AGENT_TYPES[t];
            typeOptions += '<option value="' + at.id + '"' + (task.agentType === at.id ? ' selected' : '') + '>' + at.label + '</option>';
        }

        /* Build agent assignment options */
        var agentOptions = '<option value="">None</option>';
        for (var ai = 0; ai < agents.length; ai++) {
            var a = agents[ai];
            if (a.status === 'terminated') continue;
            agentOptions += '<option value="' + a.pid + '"' + (task.agentPid === a.pid ? ' selected' : '') + '>' + esc(a.name || 'PID ' + a.pid) + '</option>';
        }

        /* Status options */
        var statusOptions = '';
        var statuses = [{ id: 'queued', label: 'Queued' }, { id: 'in_progress', label: 'In Progress' }, { id: 'done', label: 'Done' }, { id: 'failed', label: 'Failed' }];
        for (var si = 0; si < statuses.length; si++) {
            statusOptions += '<option value="' + statuses[si].id + '"' + (task.status === statuses[si].id ? ' selected' : '') + '>' + statuses[si].label + '</option>';
        }

        overlay.innerHTML = '<div class="kb-modal">' +
            '<div class="kb-modal-title">Edit Task</div>' +
            '<div class="kb-modal-field"><label>Title</label><input type="text" id="kb-edit-title" value="' + esc(task.title) + '"></div>' +
            '<div class="kb-modal-field"><label>Description</label><textarea id="kb-edit-desc">' + esc(task.description) + '</textarea></div>' +
            '<div style="display:flex;gap:10px;">' +
            '<div class="kb-modal-field" style="flex:1;"><label>Type</label><select id="kb-edit-type" style="width:100%;padding:8px 10px;border:1px solid #30363d;border-radius:6px;background:#0d1117;color:#c9d1d9;font-size:13px;">' + typeOptions + '</select></div>' +
            '<div class="kb-modal-field" style="flex:1;"><label>Status</label><select id="kb-edit-status" style="width:100%;padding:8px 10px;border:1px solid #30363d;border-radius:6px;background:#0d1117;color:#c9d1d9;font-size:13px;">' + statusOptions + '</select></div>' +
            '</div>' +
            '<div class="kb-modal-field"><label>Assigned Agent</label><select id="kb-edit-agent" style="width:100%;padding:8px 10px;border:1px solid #30363d;border-radius:6px;background:#0d1117;color:#c9d1d9;font-size:13px;">' + agentOptions + '</select></div>' +
            '<div class="kb-modal-btns">' +
            '<button class="kb-modal-btn" style="border-color:#f85149;color:#f85149;margin-right:auto;" id="kb-edit-delete">Delete</button>' +
            '<button class="kb-modal-btn cancel" id="kb-edit-cancel">Cancel</button>' +
            '<button class="kb-modal-btn primary" id="kb-edit-save">Save</button>' +
            '</div></div>';
        document.body.appendChild(overlay);

        function closeModal() { modalOpen = false; if (overlay.parentNode) overlay.remove(); }

        document.getElementById('kb-edit-cancel').addEventListener('click', closeModal);
        document.getElementById('kb-edit-save').addEventListener('click', function () {
            var title = document.getElementById('kb-edit-title').value.trim();
            if (!title) return;
            var changes = {
                title: title,
                description: document.getElementById('kb-edit-desc').value.trim(),
                agentType: document.getElementById('kb-edit-type').value,
                status: document.getElementById('kb-edit-status').value,
                agentPid: document.getElementById('kb-edit-agent').value ? parseInt(document.getElementById('kb-edit-agent').value, 10) : null,
            };
            closeModal();
            apiFetch('/tasks/' + task.id, { method: 'PUT', body: changes }).then(function () { loadData(); showToast('Task updated'); });
        });
        document.getElementById('kb-edit-delete').addEventListener('click', function () {
            closeModal();
            apiFetch('/tasks/' + task.id, { method: 'DELETE' }).then(function () { loadData(); showToast('Task deleted'); });
        });
        setTimeout(function () { var el = document.getElementById('kb-edit-title'); if (el) el.focus(); }, 50);
    }

    function showToast(msg) {
        var existing = containerEl.querySelector('.kb-toast');
        if (existing) existing.remove();
        var toast = document.createElement('div');
        toast.className = 'kb-toast';
        toast.textContent = msg;
        containerEl.appendChild(toast);
        setTimeout(function () { toast.remove(); }, 2500);
    }

    /* ============================================================
       DATA
       ============================================================ */
    function loadData() {
        return Promise.all([
            apiFetch('/tasks'),
            apiFetch('/agents'),
        ]).then(function (results) {
            if (Array.isArray(results[0])) tasks = results[0];
            if (Array.isArray(results[1])) agents = results[1];
            /* Seed a default task if board is empty on first load */
            if (tasks.length === 0) {
                return apiFetch('/tasks', { method: 'POST', body: { title: 'Welcome to the Task Board', description: 'Drag this task between columns. Drag an agent onto a task to assign it.' } }).then(function () {
                    return apiFetch('/tasks');
                }).then(function (t) {
                    if (Array.isArray(t)) tasks = t;
                    render();
                });
            }
            render();
        }).catch(function () {});
    }

    /* ============================================================
       SSE
       ============================================================ */
    function connectSSE() {
        if (eventSource) return;
        eventSource = new EventSource('/api/claude/events');
        eventSource.addEventListener('agents-updated', function (e) {
            try {
                var data = JSON.parse(e.data);
                if (data.agents && Array.isArray(data.agents)) {
                    agents = data.agents;
                    if (!modalOpen) render();
                }
            } catch {}
        });
    }

    /* ============================================================
       INIT
       ============================================================ */
    function init() {
        containerEl = document.getElementById('mode-kanban');
        if (!containerEl) return;
        containerEl.style.position = 'relative';

        injectStyles();
        containerEl.innerHTML = '<div id="kanban-root" style="display:flex;align-items:center;justify-content:center;height:100%;color:#8b949e;font-size:13px;">Loading board...</div>';

        loadData();
        connectSSE();
    }

    return { init: init };
})();
