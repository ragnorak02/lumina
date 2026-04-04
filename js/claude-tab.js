/* ============================================================
   claude-tab.js — Claude Count tab for LUMINA
   Grid workspace with live chat panels, Kanban board,
   mobile linking, and JSONL conversation viewer.
   Self-contained module: renders into #mode-claude.
   ============================================================ */

var ClaudeTab = (function () {
    'use strict';

    /* ---- State ---- */
    var agents = [];
    var tasks = [];
    var selectedPid = null;
    var containerEl = null;
    var eventSource = null;
    var viewMode = localStorage.getItem('ct-view') || 'sessions';
    var logEntries = [];
    var logPid = null;
    var mobileStatus = null;
    var mobileToken = null;
    var toastTimer = null;

    /* Grid workspace state */
    var gridPanels = JSON.parse(localStorage.getItem('ct-grid-panels') || '[]');
    var gridLayout = localStorage.getItem('ct-grid-layout') || 'auto';
    var sessionPickerOpen = true;
    var panelLogs = {};
    var panelAutoScroll = {};
    var panelViewMode = {}; /* pid -> 'chat' | 'cli' */

    /* ---- API Helpers ---- */
    function apiFetch(path, opts) {
        var options = opts || {};
        if (options.body && typeof options.body === 'object') {
            options.headers = options.headers || {};
            options.headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(options.body);
        }
        return fetch('/api/claude' + path, options).then(function (r) { return r.json(); });
    }

    function escapeHtml(str) {
        return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function formatTokens(n) {
        if (!n) return '0';
        if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
        if (n >= 1000) return Math.round(n / 1000) + 'K';
        return String(n);
    }

    function formatTime(iso) {
        if (!iso) return '--';
        var d = new Date(iso);
        var h = d.getHours(), m = d.getMinutes();
        var ampm = h >= 12 ? 'PM' : 'AM';
        h = h % 12 || 12;
        return h + ':' + (m < 10 ? '0' : '') + m + ' ' + ampm;
    }

    function attentionColor(state) {
        var map = { running: '#22c55e', active: '#22c55e', waiting_input: '#f0883e', waiting_permission: '#eab308', inactive: '#8b949e', idle: '#eab308', stalled: '#ef4444', ended: '#6a6450', terminated: '#6a6450', unknown: '#6a6450' };
        return map[state] || '#6a6450';
    }

    function attentionLabel(state) {
        var map = { running: 'Running', active: 'Active', waiting_input: 'Needs Input', waiting_permission: 'Needs Approval', inactive: 'Idle', idle: 'Idle', stalled: 'Stalled', ended: 'Ended', terminated: 'Ended', unknown: 'Unknown' };
        return map[state] || state || 'Unknown';
    }

    function contextPercent(a) {
        if (!a.contextMax) return 0;
        var used = a.contextUsed || a.tokens || 0;
        return Math.min(100, Math.round((used / a.contextMax) * 100));
    }

    function contextBarColor(pct) {
        if (pct < 50) return '#22c55e';
        if (pct < 80) return '#d4af37';
        return '#ef4444';
    }

    function shortModel(m) {
        if (!m) return '';
        if (m.includes('opus')) return 'opus';
        if (m.includes('sonnet')) return 'sonnet';
        if (m.includes('haiku')) return 'haiku';
        return m.split('-').pop();
    }

    function showToast(msg, type) {
        var existing = containerEl.querySelector('.ct-toast');
        if (existing) existing.remove();
        var toast = document.createElement('div');
        toast.className = 'ct-toast ct-toast-' + (type || 'info');
        toast.textContent = msg;
        containerEl.appendChild(toast);
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toast.remove(); }, 3000);
    }

    function persistGrid() {
        localStorage.setItem('ct-grid-panels', JSON.stringify(gridPanels));
        localStorage.setItem('ct-grid-layout', gridLayout);
    }

    /* ---- Previous attention state for change detection ---- */
    var prevAttentionStates = {};

    /**
     * Update the Claude Count tab badge with attention count.
     * Flash/pulse when states change (session finishes, stalls, needs input).
     */
    var acknowledgedPids = {}; /* pid -> true when user has seen the attention state */

    function updateTabBadge() {
        var attentionStates = ['waiting_input', 'waiting_permission', 'stalled', 'inactive', 'ended'];
        var tabBtn = document.querySelector('.mode-tab[data-mode="claude"]');
        if (!tabBtn) return;

        /* If Claude Count tab is active and user has selected a session, mark it acknowledged */
        var isTabActive = tabBtn.classList.contains('active');
        if (isTabActive && selectedPid) {
            acknowledgedPids[selectedPid] = true;
        }

        /* Count only unacknowledged attention-needing agents */
        var needsAttention = agents.filter(function (a) {
            return attentionStates.indexOf(a.attentionState) >= 0 && !acknowledgedPids[a.pid];
        });
        var count = needsAttention.length;

        /* Clear acknowledgements when agent state changes back to running */
        for (var ci = 0; ci < agents.length; ci++) {
            if (agents[ci].attentionState === 'running') {
                delete acknowledgedPids[agents[ci].pid];
            }
        }

        /* Get or create badge element */
        var badge = tabBtn.querySelector('.ct-tab-badge');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'ct-tab-badge';
            tabBtn.insertBefore(badge, tabBtn.querySelector('.tab-detach'));
        }

        if (count > 0) {
            badge.textContent = count;
            badge.style.display = 'inline-flex';
        } else {
            badge.style.display = 'none';
        }

        /* Detect state changes — flash on new attention events */
        var changed = false;
        for (var i = 0; i < agents.length; i++) {
            var a = agents[i];
            var prev = prevAttentionStates[a.pid];
            if (prev && prev !== a.attentionState && attentionStates.indexOf(a.attentionState) >= 0 && !acknowledgedPids[a.pid]) {
                changed = true;
            }
            prevAttentionStates[a.pid] = a.attentionState;
        }

        if (changed) {
            badge.classList.remove('ct-badge-flash');
            void badge.offsetWidth;
            badge.classList.add('ct-badge-flash');
            tabBtn.classList.remove('ct-tab-flash');
            void tabBtn.offsetWidth;
            tabBtn.classList.add('ct-tab-flash');
        }
    }

    /* ============================================================
       STYLES
       ============================================================ */
    function injectStyles() {
        if (document.getElementById('claude-tab-styles')) return;
        var s = document.createElement('style');
        s.id = 'claude-tab-styles';
        s.textContent = [
            '#claude-tab-root { display:flex; flex-direction:column; height:100%; font-family:"Segoe UI",Tahoma,Geneva,Verdana,sans-serif; color:#e0dcd0; }',

            /* Tab badge + flash animations */
            '.ct-tab-badge { display:inline-flex; align-items:center; justify-content:center; min-width:16px; height:16px; padding:0 4px; border-radius:8px; background:#ef4444; color:#fff; font-size:10px; font-weight:700; margin-left:6px; vertical-align:middle; }',
            '.ct-badge-flash { animation:ct-flash-badge 2s ease-in-out; }',
            '.ct-tab-flash { animation:ct-flash-tab 2s ease-in-out; }',
            '@keyframes ct-flash-badge { 0%,100%{transform:scale(1);} 10%{transform:scale(1.4);} 20%{transform:scale(1);} 30%{transform:scale(1.3);} 40%{transform:scale(1);} 50%,70%{opacity:0.3;} 60%,80%{opacity:1;} }',
            '@keyframes ct-flash-tab { 0%,100%{box-shadow:none;} 10%,30%,50%{box-shadow:0 0 12px rgba(239,68,68,0.6);} 20%,40%{box-shadow:none;} }',

            /* Summary strip */
            '.ct-summary-strip { display:flex; gap:10px; padding:10px 14px; border-bottom:1px solid rgba(255,255,255,0.06); flex-shrink:0; }',
            '.ct-stat-card { flex:1; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:6px; padding:8px 12px; display:flex; flex-direction:column; gap:2px; }',
            '.ct-stat-label { font-size:0.6rem; text-transform:uppercase; letter-spacing:0.08em; color:#6a6450; }',
            '.ct-stat-value { font-size:1.1rem; font-weight:600; color:#d4af37; }',

            /* Sub-tab bar */
            '.ct-subtab-bar { display:flex; align-items:center; padding:0 14px; border-bottom:1px solid rgba(255,255,255,0.06); flex-shrink:0; }',
            '.ct-subtab-left { display:flex; }',
            '.ct-subtab { font-size:0.65rem; font-weight:600; padding:8px 14px; border:none; border-bottom:2px solid transparent; background:none; color:#6a6450; cursor:pointer; text-transform:uppercase; letter-spacing:0.06em; transition:color 0.15s,border-color 0.15s; }',
            '.ct-subtab:hover { color:#e0dcd0; }',
            '.ct-subtab.active { color:#d4af37; border-bottom-color:#d4af37; }',
            '.ct-subtab-right { margin-left:auto; display:flex; gap:4px; align-items:center; }',
            '.ct-layout-btn { font-size:0.55rem; padding:4px 8px; border:1px solid rgba(255,255,255,0.08); border-radius:3px; background:rgba(255,255,255,0.03); color:#6a6450; cursor:pointer; transition:all 0.15s; }',
            '.ct-layout-btn:hover { border-color:rgba(212,175,55,0.3); color:#e0dcd0; }',
            '.ct-layout-btn.active { color:#d4af37; border-color:rgba(212,175,55,0.3); background:rgba(212,175,55,0.08); }',

            /* Body */
            '.ct-body { flex:1; min-height:0; overflow:hidden; display:flex; }',
            '.ct-view { display:none; flex:1; overflow:hidden; }',
            '.ct-view.active { display:flex; flex-direction:column; }',

            /* Session picker */
            '.ct-picker { padding:6px 10px; border-bottom:1px solid rgba(255,255,255,0.06); flex-shrink:0; display:flex; align-items:center; gap:6px; overflow-x:auto; }',
            '.ct-picker::-webkit-scrollbar { height:3px; }',
            '.ct-picker::-webkit-scrollbar-thumb { background:rgba(212,175,55,0.2); border-radius:2px; }',
            '.ct-picker-label { font-size:0.55rem; text-transform:uppercase; letter-spacing:0.06em; color:#6a6450; font-weight:700; white-space:nowrap; }',
            '.ct-picker-chip { display:inline-flex; align-items:center; gap:5px; padding:4px 10px; border:1px solid rgba(255,255,255,0.08); border-radius:14px; font-size:0.6rem; cursor:pointer; white-space:nowrap; transition:all 0.15s; }',
            '.ct-picker-chip:hover { border-color:rgba(212,175,55,0.4); }',
            '.ct-picker-chip.in-grid { border-color:#d4af37; background:rgba(212,175,55,0.08); color:#d4af37; }',
            '.ct-picker-model { font-size:0.5rem; color:#00d4ff; }',

            /* Grid workspace */
            '.ct-workspace-wrap { flex:1; display:flex; min-height:0; overflow:hidden; }',
            '.ct-workspace { flex:1; display:grid; gap:6px; padding:6px; min-height:0; overflow:hidden; }',
            '.ct-workspace.layout-auto { grid-template-columns:repeat(auto-fill,minmax(400px,1fr)); grid-auto-rows:1fr; }',
            '.ct-workspace.layout-full { grid-template-columns:1fr; grid-template-rows:1fr; }',
            '.ct-workspace.layout-split-h { grid-template-columns:1fr 1fr; grid-template-rows:1fr; }',
            '.ct-workspace.layout-split-v { grid-template-columns:1fr; grid-template-rows:1fr 1fr; }',
            '.ct-workspace.layout-quad { grid-template-columns:1fr 1fr; grid-template-rows:1fr 1fr; }',
            '.ct-workspace.layout-triple { grid-template-columns:1fr 1fr 1fr; grid-template-rows:1fr; }',

            /* Workspace panel */
            '.ct-ws-panel { display:flex; flex-direction:column; background:rgba(255,255,255,0.02); border:1px solid rgba(255,255,255,0.06); border-radius:6px; overflow:hidden; min-height:0; }',
            '.ct-ws-panel.selected { border-color:#d4af37; }',
            '.ct-ws-panel.drag-over-panel { border-color:#388bfd; border-style:dashed; }',
            '.ct-ws-panel-header { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:8px 10px; border-bottom:1px solid rgba(255,255,255,0.06); background:rgba(255,255,255,0.02); flex-shrink:0; cursor:pointer; }',
            '.ct-ws-panel-header:hover { background:rgba(255,255,255,0.04); }',
            '.ct-ws-hrow1 { display:flex; align-items:center; gap:8px; width:100%; }',
            '.ct-ws-hname { font-size:0.75rem; font-weight:600; }',
            '.ct-ws-hmodel { font-size:0.5rem; color:#00d4ff; }',
            '.ct-ws-htokens { font-size:0.5rem; color:#d4af37; }',
            '.ct-ws-hbar { flex:1; max-width:200px; height:8px; background:rgba(255,255,255,0.06); border-radius:4px; overflow:hidden; }',
            '.ct-ws-hbar-fill { height:100%; border-radius:4px; transition:width 0.3s; }',
            '.ct-ws-hpct { font-size:0.5rem; color:#6a6450; }',
            '.ct-ws-hclose { margin-left:auto; cursor:pointer; color:#6a6450; font-size:0.65rem; padding:2px 6px; border:none; background:none; border-radius:3px; }',
            '.ct-ws-hclose:hover { color:#ef4444; background:rgba(239,68,68,0.1); }',
            /* Info row (selected panel only) */
            '.ct-ws-hinfo { display:flex; align-items:center; gap:12px; width:100%; font-size:0.55rem; color:#6a6450; padding:2px 0; }',
            '.ct-ws-hinfo-item { display:flex; gap:3px; }',
            '.ct-ws-hinfo-val { color:#e0dcd0; }',
            '.ct-ws-hinfo-status { font-weight:600; }',
            /* Action buttons row (selected panel only) */
            '.ct-ws-hactions { display:flex; align-items:center; gap:4px; width:100%; padding:2px 0; }',
            '.ct-ws-action-btn { font-size:0.55rem; padding:3px 10px; border:1px solid rgba(255,255,255,0.08); border-radius:3px; background:rgba(255,255,255,0.03); color:#e0dcd0; cursor:pointer; transition:all 0.15s; }',
            '.ct-ws-action-btn:hover { border-color:rgba(212,175,55,0.35); background:rgba(212,175,55,0.07); color:#f0c850; }',
            '.ct-ws-action-btn.primary { border-color:rgba(212,175,55,0.25); color:#d4af37; }',
            '.ct-ws-action-btn.danger { border-color:rgba(239,68,68,0.25); color:#ef4444; }',
            '.ct-ws-action-btn.danger:hover { background:rgba(239,68,68,0.1); }',

            /* Panel chat body */
            '.ct-ws-panel-body { flex:1; overflow-y:auto; padding:6px 8px; display:flex; flex-direction:column; gap:4px; min-height:0; }',
            '.ct-ws-panel-body::-webkit-scrollbar { width:4px; }',
            '.ct-ws-panel-body::-webkit-scrollbar-thumb { background:rgba(212,175,55,0.15); border-radius:2px; }',

            /* Chat entries (shared between workspace panels and logs view) */
            '.ct-chat-entry { border-radius:4px; padding:6px 8px; font-size:0.6rem; line-height:1.45; }',
            '.ct-chat-entry.user { background:rgba(0,212,255,0.06); border-left:2px solid #00d4ff; }',
            '.ct-chat-entry.assistant { background:rgba(212,175,55,0.04); border-left:2px solid rgba(212,175,55,0.3); }',
            '.ct-chat-role { font-size:0.5rem; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; margin-bottom:2px; }',
            '.ct-chat-role.user { color:#00d4ff; }',
            '.ct-chat-role.assistant { color:#d4af37; }',
            '.ct-chat-text { color:#e0dcd0; white-space:pre-wrap; word-break:break-word; max-height:120px; overflow:hidden; }',
            '.ct-chat-tools { margin-top:3px; }',
            '.ct-chat-tool { font-size:0.5rem; color:#a78bfa; padding:1px 5px; background:rgba(167,139,250,0.1); border-radius:3px; display:inline-block; margin:1px 3px 1px 0; }',
            '.ct-chat-time { font-size:0.45rem; color:#6a6450; float:right; }',

            /* Empty workspace */
            '.ct-ws-empty { display:flex; align-items:center; justify-content:center; height:100%; color:#6a6450; font-size:0.7rem; text-align:center; flex-direction:column; gap:8px; }',

            /* Detail panel (right sidebar) */
            '.ct-detail-col { width:300px; flex-shrink:0; display:flex; flex-direction:column; overflow-y:auto; padding:12px 14px; border-left:1px solid rgba(255,255,255,0.06); }',
            '.ct-detail-col::-webkit-scrollbar { width:4px; }',
            '.ct-detail-col::-webkit-scrollbar-thumb { background:rgba(212,175,55,0.2); border-radius:2px; }',
            '.ct-detail-empty { display:flex; align-items:center; justify-content:center; height:100%; color:#6a6450; font-size:0.7rem; text-align:center; }',
            '.ct-detail-name { font-size:1rem; font-weight:700; color:#e0dcd0; margin-bottom:2px; }',
            '.ct-detail-model { font-size:0.7rem; color:#00d4ff; margin-bottom:10px; }',
            '.ct-detail-section { margin-bottom:14px; }',
            '.ct-detail-section-title { font-size:0.6rem; text-transform:uppercase; letter-spacing:0.08em; color:#6a6450; margin-bottom:6px; }',
            '.ct-detail-row { display:flex; justify-content:space-between; align-items:center; font-size:0.7rem; padding:3px 0; }',
            '.ct-detail-row-label { color:#6a6450; }',
            '.ct-detail-row-value { color:#e0dcd0; font-weight:500; }',
            '.ct-context-bar-wrap { margin:8px 0 14px 0; }',
            '.ct-context-bar-label { display:flex; justify-content:space-between; font-size:0.65rem; color:#6a6450; margin-bottom:4px; }',
            '.ct-context-bar-track { width:100%; height:12px; background:rgba(255,255,255,0.06); border-radius:6px; overflow:hidden; }',
            '.ct-context-bar-fill { height:100%; border-radius:6px; transition:width 0.3s; }',

            /* CLI view */
            '.ct-cli-view { flex:1; overflow-y:auto; background:#0c0c0c; padding:8px; font-family:"Cascadia Mono","Consolas","Courier New",monospace; font-size:12px; line-height:1.5; color:#cccccc; }',
            '.ct-cli-view::-webkit-scrollbar { width:6px; }',
            '.ct-cli-view::-webkit-scrollbar-thumb { background:rgba(255,255,255,0.15); border-radius:3px; }',
            '.ct-cli-prompt { color:#22c55e; }',
            '.ct-cli-assistant { color:#d4af37; }',
            '.ct-cli-tool { color:#a78bfa; font-style:italic; }',
            '.ct-cli-separator { color:#333; margin:4px 0; }',
            '.ct-cli-timestamp { color:#555; font-size:10px; }',

            /* Board view */
            '.ct-board { display:flex; flex:1; overflow:hidden; }',
            '.ct-board-main { flex:1; display:flex; flex-direction:column; overflow:hidden; }',
            '.ct-board-columns { display:flex; flex:1; gap:10px; padding:10px; overflow-x:auto; min-height:0; }',
            '.ct-board-col { flex:1; min-width:200px; display:flex; flex-direction:column; background:rgba(255,255,255,0.02); border-radius:6px; overflow:hidden; }',
            '.ct-board-col-header { padding:8px 10px; font-size:0.65rem; font-weight:700; text-transform:uppercase; letter-spacing:0.08em; display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid rgba(255,255,255,0.06); }',
            '.ct-board-col-count { font-size:0.55rem; background:rgba(255,255,255,0.06); padding:1px 6px; border-radius:8px; color:#6a6450; font-weight:500; }',
            '.ct-board-col-body { flex:1; overflow-y:auto; padding:6px; display:flex; flex-direction:column; gap:6px; }',
            '.ct-board-col-body::-webkit-scrollbar { width:3px; }',
            '.ct-board-col-body::-webkit-scrollbar-thumb { background:rgba(212,175,55,0.15); border-radius:2px; }',
            '.ct-task-card { background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:5px; padding:8px; cursor:grab; transition:border-color 0.15s; }',
            '.ct-task-card:hover { border-color:rgba(212,175,55,0.3); }',
            '.ct-task-card.dragging { opacity:0.5; }',
            '.ct-task-title { font-size:0.7rem; font-weight:600; color:#e0dcd0; margin-bottom:3px; }',
            '.ct-task-desc { font-size:0.6rem; color:#6a6450; max-height:30px; overflow:hidden; }',
            '.ct-task-agent { font-size:0.55rem; color:#a78bfa; margin-top:4px; }',
            '.ct-board-add-btn { font-size:0.6rem; padding:6px; border:1px dashed rgba(255,255,255,0.1); border-radius:5px; background:none; color:#6a6450; cursor:pointer; text-align:center; margin:4px 6px; }',
            '.ct-board-add-btn:hover { border-color:rgba(212,175,55,0.3); color:#d4af37; }',
            '.ct-agents-section { border-top:1px solid rgba(255,255,255,0.06); padding:10px; flex-shrink:0; }',
            '.ct-agents-section-title { font-size:0.6rem; font-weight:700; text-transform:uppercase; letter-spacing:0.08em; color:#6a6450; margin-bottom:8px; display:flex; align-items:center; gap:6px; }',
            '.ct-agents-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:8px; }',
            '.ct-agent-mini { background:rgba(255,255,255,0.025); border:1px solid rgba(255,255,255,0.06); border-radius:5px; padding:8px; display:flex; align-items:center; gap:8px; font-size:0.65rem; }',

            /* Mobile view */
            '.ct-mobile-view { flex:1; overflow-y:auto; padding:14px; display:flex; flex-direction:column; gap:14px; }',
            '.ct-mobile-card { background:rgba(255,255,255,0.025); border:1px solid rgba(255,255,255,0.06); border-radius:6px; padding:14px; }',
            '.ct-mobile-card-title { font-size:0.7rem; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; color:#6a6450; margin-bottom:10px; }',
            '.ct-mobile-row { display:flex; align-items:center; gap:10px; margin-bottom:8px; font-size:0.7rem; }',
            '.ct-mobile-label { color:#6a6450; min-width:80px; }',
            '.ct-mobile-value { color:#e0dcd0; font-family:monospace; flex:1; }',
            '.ct-mobile-token { font-family:monospace; font-size:1.2rem; letter-spacing:4px; color:#d4af37; font-weight:700; }',
            '.ct-mobile-actions { display:flex; gap:6px; margin-top:10px; }',
            '.ct-mobile-status-dot { width:10px; height:10px; border-radius:50%; flex-shrink:0; }',
            '.ct-mobile-status-dot.on { background:#22c55e; }',
            '.ct-mobile-status-dot.off { background:#ef4444; }',

            /* Logs view */
            '.ct-logs-view { flex:1; display:flex; flex-direction:column; overflow:hidden; }',
            '.ct-logs-header { display:flex; align-items:center; gap:10px; padding:10px 14px; border-bottom:1px solid rgba(255,255,255,0.06); flex-shrink:0; }',
            '.ct-logs-select { font-size:0.65rem; padding:4px 8px; border:1px solid rgba(255,255,255,0.08); border-radius:4px; background:rgba(255,255,255,0.04); color:#e0dcd0; }',
            '.ct-logs-body { flex:1; overflow-y:auto; padding:10px 14px; display:flex; flex-direction:column; gap:8px; }',
            '.ct-logs-body::-webkit-scrollbar { width:4px; }',
            '.ct-logs-body::-webkit-scrollbar-thumb { background:rgba(212,175,55,0.2); border-radius:2px; }',
            '.ct-log-entry { border-radius:5px; padding:8px 10px; font-size:0.65rem; line-height:1.5; }',
            '.ct-log-entry.user { background:rgba(0,212,255,0.06); border-left:3px solid #00d4ff; }',
            '.ct-log-entry.assistant { background:rgba(212,175,55,0.04); border-left:3px solid rgba(212,175,55,0.3); }',
            '.ct-log-role { font-size:0.55rem; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; margin-bottom:4px; }',
            '.ct-log-role.user { color:#00d4ff; }',
            '.ct-log-role.assistant { color:#d4af37; }',
            '.ct-log-text { color:#e0dcd0; white-space:pre-wrap; word-break:break-word; }',
            '.ct-log-tools { margin-top:6px; }',
            '.ct-log-tool { font-size:0.55rem; color:#a78bfa; padding:2px 6px; background:rgba(167,139,250,0.1); border-radius:3px; display:inline-block; margin:2px 4px 2px 0; }',
            '.ct-log-time { font-size:0.5rem; color:#6a6450; float:right; }',
            '.ct-log-empty { text-align:center; color:#6a6450; padding:40px; font-size:0.7rem; }',

            /* Status dot */
            '.ct-status-dot { width:6px; height:6px; border-radius:50%; display:inline-block; }',
            '.ct-status-dot.pulse { animation:ct-pulse 1.5s infinite; }',
            '@keyframes ct-pulse { 0%,100%{opacity:1;} 50%{opacity:0.3;} }',

            /* Toast, Confirm, Modal */
            '.ct-toast { position:absolute; bottom:14px; left:50%; transform:translateX(-50%); padding:8px 16px; border-radius:6px; font-size:0.65rem; font-weight:600; z-index:100; animation:ct-toast-in 0.2s; }',
            '.ct-toast-info { background:rgba(212,175,55,0.9); color:#000; }',
            '.ct-toast-error { background:rgba(239,68,68,0.9); color:#fff; }',
            '.ct-toast-success { background:rgba(34,197,94,0.9); color:#000; }',
            '@keyframes ct-toast-in { from{opacity:0;transform:translateX(-50%) translateY(10px);} to{opacity:1;transform:translateX(-50%) translateY(0);} }',
            '.ct-confirm { position:absolute; inset:0; background:rgba(0,0,0,0.6); display:flex; align-items:center; justify-content:center; z-index:200; }',
            '.ct-confirm-box { background:#1a1f2e; border:1px solid rgba(255,255,255,0.1); border-radius:8px; padding:20px; max-width:320px; text-align:center; }',
            '.ct-confirm-msg { font-size:0.75rem; margin-bottom:14px; }',
            '.ct-confirm-btns { display:flex; gap:8px; justify-content:center; }',
            '.ct-modal { position:absolute; inset:0; background:rgba(0,0,0,0.6); display:flex; align-items:center; justify-content:center; z-index:200; }',
            '.ct-modal-box { background:#1a1f2e; border:1px solid rgba(255,255,255,0.1); border-radius:8px; padding:20px; min-width:300px; }',
            '.ct-modal-title { font-size:0.8rem; font-weight:700; margin-bottom:12px; }',
            '.ct-modal-field { margin-bottom:10px; }',
            '.ct-modal-field label { display:block; font-size:0.6rem; color:#6a6450; margin-bottom:4px; text-transform:uppercase; }',
            '.ct-modal-field input,.ct-modal-field textarea,.ct-modal-field select { width:100%; padding:6px 8px; border:1px solid rgba(255,255,255,0.08); border-radius:4px; background:rgba(255,255,255,0.04); color:#e0dcd0; font-size:0.7rem; font-family:inherit; }',
            '.ct-modal-field textarea { resize:vertical; min-height:60px; }',
            '.ct-modal-btns { display:flex; gap:8px; justify-content:flex-end; margin-top:12px; }',

            /* Ctrl button */
            '.ct-ctrl-btn { font-size:0.6rem; font-weight:600; padding:5px 12px; border:1px solid rgba(255,255,255,0.08); border-radius:4px; background:rgba(255,255,255,0.04); color:#e0dcd0; cursor:pointer; transition:all 0.15s; }',
            '.ct-ctrl-btn:hover { border-color:rgba(212,175,55,0.4); background:rgba(212,175,55,0.08); }',
            '.ct-ctrl-btn.primary { border-color:rgba(212,175,55,0.3); color:#d4af37; }',
            '.ct-ctrl-btn.danger { border-color:rgba(239,68,68,0.3); color:#ef4444; }',
            '.ct-ctrl-btn.danger:hover { background:rgba(239,68,68,0.1); }',
        ].join('\n');
        document.head.appendChild(s);
    }

    /* ============================================================
       RENDER — Summary Strip
       ============================================================ */
    function renderSummaryStrip() {
        var active = agents.filter(function (a) { return a.status === 'active'; }).length;
        var totalTokens = agents.reduce(function (s, a) { return s + (a.tokens || 0); }, 0);
        var pending = agents.filter(function (a) { return a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission'; }).length;
        var today = new Date().toDateString();
        var completed = agents.filter(function (a) { return a.status === 'terminated' && a.terminatedAt && new Date(a.terminatedAt).toDateString() === today; }).length;

        return '<div class="ct-summary-strip">' +
            '<div class="ct-stat-card"><span class="ct-stat-label">Active Sessions</span><span class="ct-stat-value">' + active + '</span></div>' +
            '<div class="ct-stat-card"><span class="ct-stat-label">Total Tokens</span><span class="ct-stat-value">' + formatTokens(totalTokens) + '</span></div>' +
            '<div class="ct-stat-card"><span class="ct-stat-label">Pending Input</span><span class="ct-stat-value">' + pending + '</span></div>' +
            '<div class="ct-stat-card"><span class="ct-stat-label">Completed Today</span><span class="ct-stat-value">' + completed + '</span></div>' +
            '</div>';
    }

    /* ============================================================
       RENDER — Sub-tab bar with layout presets and action buttons
       ============================================================ */
    function renderSubtabBar() {
        var tabs = [
            { key: 'sessions', label: 'Sessions' },
            { key: 'mobile', label: 'Mobile' },
        ];
        var html = '<div class="ct-subtab-bar"><div class="ct-subtab-left">';
        for (var i = 0; i < tabs.length; i++) {
            html += '<button class="ct-subtab' + (viewMode === tabs[i].key ? ' active' : '') + '" data-view="' + tabs[i].key + '">' + tabs[i].label + '</button>';
        }
        if (viewMode === 'sessions') {
            /* Controls right after tabs */
            html += '<span style="width:1px;height:16px;background:rgba(255,255,255,0.1);margin:0 8px;"></span>';
            html += '<button class="ct-ctrl-btn primary" id="ct-refresh-all" style="font-size:0.55rem;padding:3px 10px;">Refresh</button>';
            html += '<button class="ct-ctrl-btn" id="ct-new-session" style="font-size:0.55rem;padding:3px 10px;">New Session</button>';
            html += '<span style="width:1px;height:16px;background:rgba(255,255,255,0.1);margin:0 6px;"></span>';
            html += '<button class="ct-layout-btn' + (sessionPickerOpen ? ' active' : '') + '" id="ct-toggle-picker" title="Toggle session picker">&#9776;</button>';
            var presets = [
                { key: 'auto', label: 'Auto' },
                { key: 'full', label: '1' },
                { key: 'split-h', label: '1|1' },
                { key: 'quad', label: '2x2' },
                { key: 'triple', label: '3' },
            ];
            for (var p = 0; p < presets.length; p++) {
                html += '<button class="ct-layout-btn' + (gridLayout === presets[p].key ? ' active' : '') + '" data-grid-layout="' + presets[p].key + '" title="' + presets[p].label + ' layout">' + presets[p].label + '</button>';
            }
        }
        html += '</div></div>';
        return html;
    }

    /* ============================================================
       RENDER — Chat entries (shared renderer)
       ============================================================ */
    function renderChatEntries(entries, maxEntries) {
        var show = entries.slice(-(maxEntries || 50));
        var html = '';
        for (var i = 0; i < show.length; i++) {
            var e = show[i];
            html += '<div class="ct-chat-entry ' + e.type + '">';
            html += '<span class="ct-chat-role ' + e.type + '">' + e.type.toUpperCase() + '</span>';
            if (e.timestamp) html += '<span class="ct-chat-time">' + formatTime(e.timestamp) + '</span>';
            if (e.text) html += '<div class="ct-chat-text">' + escapeHtml(e.text) + '</div>';
            if (e.tools && e.tools.length > 0) {
                html += '<div class="ct-chat-tools">';
                for (var k = 0; k < e.tools.length; k++) {
                    var toolName = typeof e.tools[k] === 'string' ? e.tools[k] : (e.tools[k].name || 'unknown');
                    html += '<span class="ct-chat-tool">' + escapeHtml(toolName) + '</span>';
                }
                html += '</div>';
            }
            html += '</div>';
        }
        return html;
    }

    /* ============================================================
       RENDER — CLI View (terminal-style)
       ============================================================ */
    function renderCliEntries(entries) {
        var show = entries.slice(-100);
        var html = '';
        for (var i = 0; i < show.length; i++) {
            var e = show[i];
            if (e.type === 'user') {
                html += '<div style="margin:6px 0 2px;"><span class="ct-cli-timestamp">' + formatTime(e.timestamp) + '</span></div>';
                html += '<span class="ct-cli-prompt">&gt; </span>' + escapeHtml(e.text) + '\n';
            } else if (e.type === 'assistant') {
                html += '<div style="margin:6px 0 2px;"><span class="ct-cli-timestamp">' + formatTime(e.timestamp) + '</span></div>';
                if (e.tools && e.tools.length > 0) {
                    for (var t = 0; t < e.tools.length; t++) {
                        var tn = typeof e.tools[t] === 'string' ? e.tools[t] : (e.tools[t].name || 'unknown');
                        html += '<span class="ct-cli-tool">  ' + escapeHtml(tn) + '</span>\n';
                    }
                }
                if (e.text) {
                    html += '<span class="ct-cli-assistant">' + escapeHtml(e.text) + '</span>\n';
                }
                html += '<div class="ct-cli-separator">────────────────────────────────</div>';
            }
        }
        return html;
    }

    /* ============================================================
       RENDER — Session Picker (horizontal chip bar)
       ============================================================ */
    function renderSessionPicker() {
        if (!sessionPickerOpen) return '';
        var html = '<div class="ct-picker">';
        html += '<span class="ct-picker-label">Add:</span>';
        for (var i = 0; i < agents.length; i++) {
            var a = agents[i];
            var inGrid = gridPanels.indexOf(a.pid) >= 0;
            var sc = attentionColor(a.attentionState || a.status);
            html += '<div class="ct-picker-chip' + (inGrid ? ' in-grid' : '') + '" data-picker-pid="' + a.pid + '">';
            html += '<span class="ct-status-dot" style="background:' + sc + '"></span>';
            html += '<span>' + escapeHtml(a.name || 'PID ' + a.pid) + '</span>';
            if (a.model) html += '<span class="ct-picker-model">' + shortModel(a.model) + '</span>';
            html += '</div>';
        }
        if (agents.length === 0) html += '<span style="font-size:0.6rem;color:#6a6450;">No agents detected</span>';
        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Workspace Panel (single session with chat log)
       ============================================================ */
    function renderWorkspacePanel(a) {
        var pct = contextPercent(a);
        var sc = attentionColor(a.attentionState || a.status);
        var isSelected = a.pid === selectedPid;
        var isAttention = a.attentionState === 'waiting_input' || a.attentionState === 'waiting_permission';

        var html = '<div class="ct-ws-panel' + (isSelected ? ' selected' : '') + '" data-ws-pid="' + a.pid + '">';

        /* Header — draggable, clickable to select */
        html += '<div class="ct-ws-panel-header" draggable="true" data-ws-select="' + a.pid + '" data-drag-pid="' + a.pid + '">';

        /* Row 1: name, model, tokens, context bar, close */
        html += '<div class="ct-ws-hrow1">';
        html += '<span class="ct-status-dot' + (isAttention ? ' pulse' : '') + '" style="background:' + sc + '"></span>';
        html += '<span class="ct-ws-hname">' + escapeHtml(a.name || 'Unknown') + '</span>';
        if (a.model) html += '<span class="ct-ws-hmodel">' + shortModel(a.model) + '</span>';
        html += '<span class="ct-ws-htokens">' + formatTokens(a.contextUsed || a.tokens) + '</span>';
        html += '<div class="ct-ws-hbar"><div class="ct-ws-hbar-fill" style="width:' + pct + '%;background:' + contextBarColor(pct) + '"></div></div>';
        html += '<span class="ct-ws-hpct">' + pct + '%</span>';
        html += '<button class="ct-ws-hclose" data-ws-close="' + a.pid + '" title="Remove panel">&times;</button>';
        html += '</div>';

        /* Row 2 (selected only): action buttons */
        if (isSelected) {
            html += '<div class="ct-ws-hactions">';
            html += '<button class="ct-ws-action-btn primary" data-action="focus" title="Bring terminal window to foreground">Focus</button>';
            var isCli = panelViewMode[a.pid] === 'cli';
            html += '<button class="ct-ws-action-btn' + (isCli ? ' primary' : '') + '" data-action="toggle-cli" title="Toggle CLI terminal view">CLI View</button>';
            html += '<button class="ct-ws-action-btn" data-action="terminal" title="Open cmd in working directory">Terminal</button>';
            html += '<button class="ct-ws-action-btn" data-action="refresh" title="Force re-scan agents">Refresh</button>';
            html += '<button class="ct-ws-action-btn danger" data-action="exit" title="Kill this Claude process">Exit</button>';
            html += '</div>';
        }

        html += '</div>'; /* end header */

        /* Body — Chat view or CLI view */
        var isCli = panelViewMode[a.pid] === 'cli';
        var logs = panelLogs[a.pid];
        if (isCli) {
            html += '<div class="ct-cli-view" data-panel-pid="' + a.pid + '">';
            if (logs && logs.length > 0) {
                html += renderCliEntries(logs);
            } else {
                html += '<span style="color:#555;">Waiting for conversation data...</span>';
            }
            html += '</div>';
        } else {
            html += '<div class="ct-ws-panel-body" data-panel-pid="' + a.pid + '">';
            if (logs && logs.length > 0) {
                html += renderChatEntries(logs, 100);
            } else {
                html += '<div style="text-align:center;color:#6a6450;padding:20px;font-size:0.6rem;">Loading conversation...</div>';
            }
            html += '</div>';
        }

        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Sessions View (Grid Workspace)
       ============================================================ */
    function renderSessionsView() {
        var html = '<div class="ct-view active" id="ct-view-sessions">';

        /* Session picker */
        html += renderSessionPicker();

        /* Workspace + Detail panel */
        html += '<div class="ct-workspace-wrap">';

        html += '<div class="ct-workspace layout-' + gridLayout + '">';
        var validPanels = gridPanels.filter(function (pid) {
            return agents.some(function (a) { return a.pid === pid; });
        });
        if (validPanels.length === 0) {
            html += '<div class="ct-ws-empty"><div style="font-size:1.2rem;opacity:0.3;">&#9670;</div><div>Click sessions in the picker above to add them here</div></div>';
        } else {
            for (var i = 0; i < validPanels.length; i++) {
                var a = agents.find(function (x) { return x.pid === validPanels[i]; });
                if (a) html += renderWorkspacePanel(a);
            }
        }
        html += '</div>';

        /* Detail panel (right sidebar) */
        html += renderDetailPanel();

        html += '</div>'; /* workspace-wrap */
        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Detail Panel (right sidebar)
       ============================================================ */
    function renderDetailPanel() {
        var html = '<div class="ct-detail-col">';
        if (!selectedPid) {
            html += '<div class="ct-detail-empty">Select a session to view details</div></div>';
            return html;
        }
        var a = agents.find(function (x) { return x.pid === selectedPid; });
        if (!a) {
            html += '<div class="ct-detail-empty">Session not found</div></div>';
            return html;
        }

        var sc = attentionColor(a.attentionState || a.status);
        var pct = contextPercent(a);
        var barColor = contextBarColor(pct);

        html += '<div class="ct-detail-name">' + escapeHtml(a.name) + '</div>';
        html += '<div class="ct-detail-model">' + escapeHtml(a.model || 'unknown') + '</div>';

        /* Token usage */
        html += '<div class="ct-detail-section"><div class="ct-detail-section-title">Token Usage</div>';
        html += '<div class="ct-detail-row"><span class="ct-detail-row-label">Context</span><span class="ct-detail-row-value" style="color:#d4af37">' + formatTokens(a.contextUsed || a.tokens) + '</span></div>';
        html += '<div class="ct-detail-row"><span class="ct-detail-row-label">Window</span><span class="ct-detail-row-value">' + formatTokens(a.contextMax) + '</span></div>';
        html += '</div>';

        /* Context bar — LARGE */
        html += '<div class="ct-context-bar-wrap"><div class="ct-context-bar-label"><span>Context</span><span>' + pct + '%</span></div>';
        html += '<div class="ct-context-bar-track"><div class="ct-context-bar-fill" style="width:' + pct + '%;background:' + barColor + '"></div></div></div>';

        /* Session info */
        html += '<div class="ct-detail-section"><div class="ct-detail-section-title">Session Info</div>';
        html += '<div class="ct-detail-row"><span class="ct-detail-row-label">Status</span><span class="ct-detail-row-value" style="color:' + sc + '">' + attentionLabel(a.attentionState || a.status) + '</span></div>';
        html += '<div class="ct-detail-row"><span class="ct-detail-row-label">PID</span><span class="ct-detail-row-value">' + a.pid + '</span></div>';
        html += '<div class="ct-detail-row"><span class="ct-detail-row-label">Started</span><span class="ct-detail-row-value">' + formatTime(a.started) + '</span></div>';
        html += '<div class="ct-detail-row"><span class="ct-detail-row-label">Last Activity</span><span class="ct-detail-row-value">' + formatTime(a.lastActivity) + '</span></div>';
        html += '</div>';

        if (a.cwd) {
            html += '<div class="ct-detail-section"><div class="ct-detail-section-title">Working Directory</div>';
            html += '<div style="font-size:0.65rem;color:#6a6450;word-break:break-all;">' + escapeHtml(a.cwd) + '</div></div>';
        }

        html += '</div>';
        return html;
    }

    /* ============================================================
       RENDER — Board View
       ============================================================ */
    function renderBoardView() {
        var columns = [
            { key: 'queued', label: 'Queued', color: '#8b949e' },
            { key: 'in_progress', label: 'In Progress', color: '#f0883e' },
            { key: 'done', label: 'Done', color: '#3fb950' },
            { key: 'failed', label: 'Failed', color: '#f85149' },
        ];
        var html = '<div class="ct-view" id="ct-view-board"><div class="ct-board"><div class="ct-board-main">';
        html += '<div class="ct-board-columns">';
        for (var c = 0; c < columns.length; c++) {
            var col = columns[c];
            var items = tasks.filter(function (t) { return t.status === col.key; });
            html += '<div class="ct-board-col" data-col-status="' + col.key + '">';
            html += '<div class="ct-board-col-header" style="color:' + col.color + '">' + col.label + '<span class="ct-board-col-count">' + items.length + '</span></div>';
            html += '<div class="ct-board-col-body" data-drop-status="' + col.key + '">';
            for (var t = 0; t < items.length; t++) {
                var task = items[t];
                html += '<div class="ct-task-card" draggable="true" data-task-id="' + task.id + '">';
                html += '<div class="ct-task-title">' + escapeHtml(task.title) + '</div>';
                if (task.description) html += '<div class="ct-task-desc">' + escapeHtml(task.description) + '</div>';
                html += '</div>';
            }
            html += '</div>';
            if (col.key === 'queued') html += '<button class="ct-board-add-btn" id="ct-add-task">+ Add Task</button>';
            html += '</div>';
        }
        html += '</div>';
        html += '<div class="ct-agents-section">';
        html += '<div class="ct-agents-section-title">Active Agents <span class="ct-board-col-count">' + agents.filter(function (a) { return a.status === 'active'; }).length + '</span></div>';
        html += '<div class="ct-agents-grid">';
        for (var ai = 0; ai < agents.length; ai++) {
            var ag = agents[ai];
            if (ag.status === 'terminated') continue;
            var asc = attentionColor(ag.attentionState || ag.status);
            html += '<div class="ct-agent-mini"><span class="ct-status-dot" style="background:' + asc + '"></span>';
            html += '<div style="min-width:0;flex:1;"><div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(ag.name || 'Unknown') + '</div>';
            html += '<div style="font-size:0.55rem;color:#6a6450;">' + attentionLabel(ag.attentionState || ag.status) + '</div></div></div>';
        }
        html += '</div></div></div></div></div>';
        return html;
    }

    /* ============================================================
       RENDER — Mobile View
       ============================================================ */
    function renderMobileView() {
        var html = '<div class="ct-view" id="ct-view-mobile"><div class="ct-mobile-view">';
        var isRunning = mobileStatus && mobileStatus.running;
        html += '<div class="ct-mobile-card"><div class="ct-mobile-card-title">Mobile Server</div>';
        html += '<div class="ct-mobile-row"><span class="ct-mobile-label">Status</span><span class="ct-mobile-status-dot ' + (isRunning ? 'on' : 'off') + '"></span><span class="ct-mobile-value">' + (isRunning ? 'Running on port ' + (mobileStatus.port || 7700) : 'Stopped') + '</span></div>';
        if (isRunning && mobileStatus.lanUrl) {
            html += '<div class="ct-mobile-row"><span class="ct-mobile-label">LAN URL</span><span class="ct-mobile-value" style="color:#00d4ff;cursor:pointer;" id="ct-mobile-url">' + escapeHtml(mobileStatus.lanUrl) + '</span><button class="ct-ctrl-btn" style="padding:3px 8px;font-size:0.5rem;" id="ct-copy-url">Copy</button></div>';
            html += '<div class="ct-mobile-row"><span class="ct-mobile-label">Clients</span><span class="ct-mobile-value">' + (mobileStatus.connectedClients || 0) + '</span></div>';
        }
        html += '<div class="ct-mobile-actions">';
        html += isRunning ? '<button class="ct-ctrl-btn danger" id="ct-mobile-stop">Stop</button>' : '<button class="ct-ctrl-btn primary" id="ct-mobile-start">Start Server</button>';
        html += '</div></div>';
        html += '<div class="ct-mobile-card"><div class="ct-mobile-card-title">Access Token</div>';
        html += '<div class="ct-mobile-row"><span class="ct-mobile-label">PIN</span><span class="ct-mobile-token">' + (mobileToken || '------') + '</span></div>';
        html += '<div class="ct-mobile-actions"><button class="ct-ctrl-btn" id="ct-token-regen">Regenerate</button><button class="ct-ctrl-btn" id="ct-token-copy">Copy</button></div></div>';
        html += '<div class="ct-mobile-card"><div class="ct-mobile-card-title">How to Connect</div><div style="font-size:0.65rem;color:#e0dcd0;line-height:1.6;">1. Start the mobile server<br>2. Phone on same WiFi network<br>3. Open LAN URL in phone browser<br>4. Enter the 6-digit PIN<br>5. Monitor and control agents from your phone</div></div>';
        html += '</div></div>';
        return html;
    }

    /* ============================================================
       RENDER — Logs View
       ============================================================ */
    function renderLogsView() {
        var html = '<div class="ct-view" id="ct-view-logs"><div class="ct-logs-view">';
        html += '<div class="ct-logs-header">';
        html += '<select class="ct-logs-select" id="ct-logs-select"><option value="">Select agent...</option>';
        for (var i = 0; i < agents.length; i++) {
            html += '<option value="' + agents[i].pid + '"' + (logPid === agents[i].pid ? ' selected' : '') + '>' + escapeHtml(agents[i].name || 'PID ' + agents[i].pid) + '</option>';
        }
        html += '</select>';
        html += '<button class="ct-ctrl-btn" id="ct-logs-refresh">Refresh</button>';
        html += '</div><div class="ct-logs-body" id="ct-logs-body">';
        if (!logPid) { html += '<div class="ct-log-empty">Select an agent to view conversation logs</div>'; }
        else if (logEntries.length === 0) { html += '<div class="ct-log-empty">No logs available</div>'; }
        else {
            for (var j = 0; j < logEntries.length; j++) {
                var e = logEntries[j];
                html += '<div class="ct-log-entry ' + e.type + '">';
                html += '<span class="ct-log-role ' + e.type + '">' + e.type.toUpperCase() + '</span>';
                if (e.timestamp) html += '<span class="ct-log-time">' + formatTime(e.timestamp) + '</span>';
                if (e.text) html += '<div class="ct-log-text">' + escapeHtml(e.text) + '</div>';
                if (e.tools && e.tools.length > 0) {
                    html += '<div class="ct-log-tools">';
                    for (var k = 0; k < e.tools.length; k++) {
                        var tn = typeof e.tools[k] === 'string' ? e.tools[k] : (e.tools[k].name || 'unknown');
                        html += '<span class="ct-log-tool">' + escapeHtml(tn) + '</span>';
                    }
                    html += '</div>';
                }
                html += '</div>';
            }
        }
        html += '</div></div></div>';
        return html;
    }

    /* ============================================================
       RENDER — Full layout
       ============================================================ */
    function render() {
        if (!containerEl) return;

        // Save scroll positions before re-render (both chat and CLI views)
        var scrollState = {};
        var scrollables = containerEl.querySelectorAll('.ct-ws-panel-body, .ct-cli-view');
        for (var si = 0; si < scrollables.length; si++) {
            var pid = scrollables[si].getAttribute('data-panel-pid');
            if (pid) {
                scrollState[pid] = {
                    top: scrollables[si].scrollTop,
                    atBottom: scrollables[si].scrollTop + scrollables[si].clientHeight >= scrollables[si].scrollHeight - 30
                };
            }
        }

        var html = '<div id="claude-tab-root">';
        html += renderSummaryStrip();
        html += renderSubtabBar();
        html += '<div class="ct-body">';
        if (viewMode === 'sessions') html += renderSessionsView();
        else if (viewMode === 'mobile') html += renderMobileView();
        else html += renderSessionsView(); /* fallback */
        html += '</div></div>';
        containerEl.innerHTML = html;

        var activeView = containerEl.querySelector('#ct-view-' + viewMode);
        if (activeView) activeView.classList.add('active');

        wireEvents();

        // Restore scroll positions (both chat and CLI views)
        var newPanels = containerEl.querySelectorAll('.ct-ws-panel-body, .ct-cli-view');
        for (var ri = 0; ri < newPanels.length; ri++) {
            var rpid = newPanels[ri].getAttribute('data-panel-pid');
            if (rpid && scrollState[rpid]) {
                if (scrollState[rpid].atBottom) {
                    newPanels[ri].scrollTop = newPanels[ri].scrollHeight;
                } else {
                    newPanels[ri].scrollTop = scrollState[rpid].top;
                }
            } else if (rpid) {
                // New panel — scroll to bottom
                newPanels[ri].scrollTop = newPanels[ri].scrollHeight;
            }
        }

        /* logs view removed — kept for legacy safety */
    }

    /* ============================================================
       EVENT WIRING
       ============================================================ */
    function wireEvents() {
        /* Sub-tab clicks */
        var subtabs = containerEl.querySelectorAll('.ct-subtab');
        for (var i = 0; i < subtabs.length; i++) {
            subtabs[i].addEventListener('click', function () {
                viewMode = this.getAttribute('data-view');
                localStorage.setItem('ct-view', viewMode);
                if (viewMode === 'mobile') loadMobileStatus();
                render();
            });
        }

        /* Picker toggle */
        var pickerBtn = document.getElementById('ct-toggle-picker');
        if (pickerBtn) pickerBtn.addEventListener('click', function () { sessionPickerOpen = !sessionPickerOpen; render(); });

        /* Layout preset buttons */
        var gridBtns = containerEl.querySelectorAll('[data-grid-layout]');
        for (var gl = 0; gl < gridBtns.length; gl++) {
            gridBtns[gl].addEventListener('click', function () {
                gridLayout = this.getAttribute('data-grid-layout');
                persistGrid();
                render();
            });
        }

        /* Session picker chip clicks */
        var chips = containerEl.querySelectorAll('.ct-picker-chip');
        for (var ci = 0; ci < chips.length; ci++) {
            chips[ci].addEventListener('click', function () {
                var pid = parseInt(this.getAttribute('data-picker-pid'), 10);
                var idx = gridPanels.indexOf(pid);
                if (idx >= 0) {
                    gridPanels.splice(idx, 1);
                    delete panelLogs[pid];
                } else {
                    gridPanels.push(pid);
                    loadPanelLogs(pid);
                }
                persistGrid();
                render();
            });
        }

        /* Workspace panel header clicks (select) */
        var wsHeaders = containerEl.querySelectorAll('[data-ws-select]');
        for (var wh = 0; wh < wsHeaders.length; wh++) {
            wsHeaders[wh].addEventListener('click', function (e) {
                if (e.target.hasAttribute('data-ws-close') || e.target.hasAttribute('data-action')) return;
                var pid = parseInt(this.getAttribute('data-ws-select'), 10);
                selectedPid = (selectedPid === pid) ? null : pid;
                updateTabBadge(); /* acknowledge the selected session */
                render();
            });
        }

        /* Workspace panel close buttons */
        var wsClose = containerEl.querySelectorAll('[data-ws-close]');
        for (var wc = 0; wc < wsClose.length; wc++) {
            wsClose[wc].addEventListener('click', function (e) {
                e.stopPropagation();
                var pid = parseInt(this.getAttribute('data-ws-close'), 10);
                var idx = gridPanels.indexOf(pid);
                if (idx >= 0) gridPanels.splice(idx, 1);
                delete panelLogs[pid];
                if (selectedPid === pid) selectedPid = null;
                persistGrid();
                render();
            });
        }

        /* Panel header action buttons (Focus, Terminal, Refresh, Exit) */
        var actionBtns = containerEl.querySelectorAll('.ct-ws-action-btn');
        for (var ab = 0; ab < actionBtns.length; ab++) {
            actionBtns[ab].addEventListener('click', function (e) {
                e.stopPropagation();
                var action = this.getAttribute('data-action');
                if (!action || !selectedPid) return;
                handleAction(action, selectedPid);
            });
        }

        /* Panel drag-and-drop reordering */
        var dragHeaders = containerEl.querySelectorAll('[data-drag-pid]');
        for (var dh = 0; dh < dragHeaders.length; dh++) {
            dragHeaders[dh].addEventListener('dragstart', function (e) {
                e.dataTransfer.setData('panel-pid', this.getAttribute('data-drag-pid'));
                e.dataTransfer.effectAllowed = 'move';
            });
        }
        var panels = containerEl.querySelectorAll('.ct-ws-panel');
        for (var dp = 0; dp < panels.length; dp++) {
            panels[dp].addEventListener('dragover', function (e) {
                if (e.dataTransfer.types.indexOf('panel-pid') >= 0) {
                    e.preventDefault();
                    this.classList.add('drag-over-panel');
                }
            });
            panels[dp].addEventListener('dragleave', function () { this.classList.remove('drag-over-panel'); });
            panels[dp].addEventListener('drop', function (e) {
                this.classList.remove('drag-over-panel');
                var draggedPid = parseInt(e.dataTransfer.getData('panel-pid'), 10);
                var targetPid = parseInt(this.getAttribute('data-ws-pid'), 10);
                if (!draggedPid || !targetPid || draggedPid === targetPid) return;
                e.preventDefault();
                /* Swap positions in gridPanels */
                var fromIdx = gridPanels.indexOf(draggedPid);
                var toIdx = gridPanels.indexOf(targetPid);
                if (fromIdx >= 0 && toIdx >= 0) {
                    gridPanels[fromIdx] = targetPid;
                    gridPanels[toIdx] = draggedPid;
                    persistGrid();
                    render();
                }
            });
        }

        /* Refresh All */
        var refreshBtn = document.getElementById('ct-refresh-all');
        if (refreshBtn) refreshBtn.addEventListener('click', function () {
            apiFetch('/refresh', { method: 'POST' }).then(function () { return apiFetch('/agents'); }).then(function (data) {
                if (Array.isArray(data)) { agents = data; render(); }
                showToast('Refreshed', 'success');
            });
        });

        /* New Session */
        var newBtn = document.getElementById('ct-new-session');
        if (newBtn) newBtn.addEventListener('click', function () { showToast('Use the Lumina tab to launch Claude sessions', 'info'); });

        /* Board: Add task */
        var addTaskBtn = document.getElementById('ct-add-task');
        if (addTaskBtn) addTaskBtn.addEventListener('click', function () { showAddTaskModal(); });

        /* Board: Drag and drop */
        var taskCards = containerEl.querySelectorAll('.ct-task-card');
        for (var tc = 0; tc < taskCards.length; tc++) {
            taskCards[tc].addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', this.getAttribute('data-task-id')); this.classList.add('dragging'); });
            taskCards[tc].addEventListener('dragend', function () { this.classList.remove('dragging'); });
        }
        var dropZones = containerEl.querySelectorAll('.ct-board-col-body');
        for (var dz = 0; dz < dropZones.length; dz++) {
            dropZones[dz].addEventListener('dragover', function (e) { e.preventDefault(); });
            dropZones[dz].addEventListener('drop', function (e) {
                e.preventDefault();
                var taskId = e.dataTransfer.getData('text/plain');
                var newStatus = this.getAttribute('data-drop-status');
                if (taskId && newStatus) apiFetch('/tasks/' + taskId, { method: 'PUT', body: { status: newStatus } }).then(function () { loadTasks(); });
            });
        }

        /* Mobile controls */
        var ms = document.getElementById('ct-mobile-start');
        if (ms) ms.addEventListener('click', function () { apiFetch('/mobile/start', { method: 'POST' }).then(function () { loadMobileStatus(); }); });
        var mst = document.getElementById('ct-mobile-stop');
        if (mst) mst.addEventListener('click', function () { apiFetch('/mobile/stop', { method: 'POST' }).then(function () { loadMobileStatus(); }); });
        var tr = document.getElementById('ct-token-regen');
        if (tr) tr.addEventListener('click', function () { apiFetch('/mobile/token/regen', { method: 'POST' }).then(function (d) { if (d.token) { mobileToken = d.token; render(); showToast('Token regenerated', 'success'); } }); });
        var tcopy = document.getElementById('ct-token-copy');
        if (tcopy) tcopy.addEventListener('click', function () { if (mobileToken) { navigator.clipboard.writeText(mobileToken); showToast('Copied', 'success'); } });
        var cu = document.getElementById('ct-copy-url');
        if (cu) cu.addEventListener('click', function () { if (mobileStatus && mobileStatus.lanUrl) { navigator.clipboard.writeText(mobileStatus.lanUrl + '?token=' + mobileToken); showToast('URL copied', 'success'); } });

        /* Logs */
        var ls = document.getElementById('ct-logs-select');
        if (ls) ls.addEventListener('change', function () { var p = parseInt(this.value, 10); if (p) { logPid = p; loadLogs(p); } else { logPid = null; logEntries = []; render(); } });
        var lr = document.getElementById('ct-logs-refresh');
        if (lr) lr.addEventListener('click', function () { if (logPid) loadLogs(logPid); });
    }

    /* ============================================================
       ACTION HANDLERS
       ============================================================ */
    function handleAction(action, pid) {
        var agent = agents.find(function (a) { return a.pid === pid; });
        switch (action) {
            case 'focus':
                apiFetch('/agents/' + pid + '/focus', { method: 'POST' }).then(function () { showToast('Focus sent', 'success'); });
                break;
            case 'terminal':
                if (agent && agent.cwd) {
                    var folder = agent.cwd.split('\\').pop().split('/').pop();
                    fetch('/api/open-terminal/' + encodeURIComponent(folder), { method: 'POST' });
                    showToast('Opening terminal', 'info');
                }
                break;
            case 'toggle-cli':
                panelViewMode[pid] = panelViewMode[pid] === 'cli' ? 'chat' : 'cli';
                render();
                /* Scroll to bottom after switching view */
                var el = containerEl.querySelector('[data-panel-pid="' + pid + '"]');
                if (el) el.scrollTop = el.scrollHeight;
                break;
            case 'refresh':
                apiFetch('/refresh', { method: 'POST' }).then(function () { return apiFetch('/agents'); }).then(function (data) {
                    if (Array.isArray(data)) { agents = data; render(); }
                    showToast('Refreshed', 'success');
                });
                break;
            case 'exit':
                showConfirm('Exit session PID ' + pid + '? This kills the process.', function () {
                    apiFetch('/agents/' + pid + '/kill', { method: 'POST' }).then(function (r) {
                        if (r.ok) { selectedPid = null; showToast('Session terminated', 'success'); apiFetch('/agents').then(function (d) { if (Array.isArray(d)) { agents = d; render(); } }); }
                        else showToast('Failed: ' + (r.error || 'unknown'), 'error');
                    });
                });
                break;
        }
    }

    function showConfirm(message, onConfirm) {
        var overlay = document.createElement('div');
        overlay.className = 'ct-confirm';
        overlay.innerHTML = '<div class="ct-confirm-box"><div class="ct-confirm-msg">' + escapeHtml(message) + '</div><div class="ct-confirm-btns"><button class="ct-ctrl-btn" id="ct-confirm-cancel">Cancel</button><button class="ct-ctrl-btn danger" id="ct-confirm-ok">Exit</button></div></div>';
        containerEl.appendChild(overlay);
        document.getElementById('ct-confirm-cancel').addEventListener('click', function () { overlay.remove(); });
        document.getElementById('ct-confirm-ok').addEventListener('click', function () { overlay.remove(); onConfirm(); });
        overlay.addEventListener('click', function (e) { if (e.target === overlay) overlay.remove(); });
    }

    function showAddTaskModal() {
        var overlay = document.createElement('div');
        overlay.className = 'ct-modal';
        overlay.innerHTML = '<div class="ct-modal-box"><div class="ct-modal-title">Add Task</div><div class="ct-modal-field"><label>Title</label><input type="text" id="ct-task-title" placeholder="Task title"></div><div class="ct-modal-field"><label>Description</label><textarea id="ct-task-desc" placeholder="Optional description"></textarea></div><div class="ct-modal-btns"><button class="ct-ctrl-btn" id="ct-modal-cancel">Cancel</button><button class="ct-ctrl-btn primary" id="ct-modal-save">Create</button></div></div>';
        containerEl.appendChild(overlay);
        document.getElementById('ct-modal-cancel').addEventListener('click', function () { overlay.remove(); });
        document.getElementById('ct-modal-save').addEventListener('click', function () {
            var title = document.getElementById('ct-task-title').value.trim();
            if (!title) { showToast('Title required', 'error'); return; }
            apiFetch('/tasks', { method: 'POST', body: { title: title, description: document.getElementById('ct-task-desc').value.trim() } }).then(function () { overlay.remove(); loadTasks(); showToast('Task created', 'success'); });
        });
        overlay.addEventListener('click', function (e) { if (e.target === overlay) overlay.remove(); });
    }

    /* ============================================================
       DATA LOADING
       ============================================================ */
    function loadAgents() {
        return apiFetch('/agents').then(function (data) {
            if (Array.isArray(data)) agents = data;
        }).catch(function () {});
    }

    function loadTasks() {
        return apiFetch('/tasks').then(function (data) {
            if (Array.isArray(data)) { tasks = data; render(); }
        }).catch(function () {});
    }

    function loadLogs(pid) {
        return apiFetch('/agents/' + pid + '/logs').then(function (data) {
            if (Array.isArray(data)) { logEntries = data; render(); }
        }).catch(function () {});
    }

    function loadPanelLogs(pid) {
        return apiFetch('/agents/' + pid + '/logs').then(function (data) {
            if (Array.isArray(data)) { panelLogs[pid] = data; render(); }
        }).catch(function () {});
    }

    function loadAllPanelLogs() {
        gridPanels.forEach(function (pid) {
            if (!panelLogs[pid]) loadPanelLogs(pid);
        });
    }

    function loadMobileStatus() {
        return Promise.all([apiFetch('/mobile/status'), apiFetch('/mobile/token')]).then(function (r) {
            mobileStatus = r[0];
            if (r[1] && r[1].token) mobileToken = r[1].token;
            render();
        }).catch(function () {});
    }

    /* ============================================================
       SSE CONNECTION
       ============================================================ */
    function connectSSE() {
        if (eventSource) { try { eventSource.close(); } catch {} }
        eventSource = new EventSource('/api/claude/events');

        eventSource.addEventListener('agents-updated', function (e) {
            try {
                var data = JSON.parse(e.data);
                if (data.agents && Array.isArray(data.agents)) {
                    agents = data.agents;
                    updateTabBadge();
                    if (viewMode === 'sessions') render();
                }
            } catch {}
        });

        eventSource.addEventListener('agent-log-line', function (e) {
            try {
                var data = JSON.parse(e.data);
                if (!data.pid || !data.line) return;
                var entry = parseLogLine(data.line);
                if (!entry) return;
                var pid = data.pid;
                if (panelLogs[pid]) {
                    panelLogs[pid].push(entry);
                    if (panelLogs[pid].length > 200) panelLogs[pid] = panelLogs[pid].slice(-200);
                    // Targeted DOM insert instead of full re-render
                    var body = containerEl.querySelector('.ct-ws-panel-body[data-panel-pid="' + pid + '"]');
                    if (body) {
                        body.insertAdjacentHTML('beforeend', renderChatEntries([entry], 1));
                        body.scrollTop = body.scrollHeight;
                    }
                    // Also update CLI view if active
                    var cliBody = containerEl.querySelector('.ct-cli-view[data-panel-pid="' + pid + '"]');
                    if (cliBody) {
                        cliBody.insertAdjacentHTML('beforeend', renderCliEntries([entry]));
                        cliBody.scrollTop = cliBody.scrollHeight;
                    }
                }
            } catch {}
        });

        eventSource.onerror = function () {};
    }

    function parseLogLine(line) {
        if (line.type === 'assistant') {
            var content = line.message && line.message.content;
            if (!Array.isArray(content)) return null;
            var textParts = content.filter(function (b) { return b.type === 'text' && b.text; }).map(function (b) { return b.text; });
            var tools = content.filter(function (b) { return b.type === 'tool_use'; }).map(function (t) { return { name: t.name || 'unknown' }; });
            if (textParts.length === 0 && tools.length === 0) return null;
            return { type: 'assistant', text: textParts.join('\n'), tools: tools, timestamp: line.timestamp || null };
        }
        if (line.type === 'user') {
            var c = line.message && line.message.content;
            var text = '';
            if (typeof c === 'string') text = c;
            else if (Array.isArray(c)) text = c.filter(function (b) { return b.type === 'text' && b.text; }).map(function (b) { return b.text; }).join('\n');
            if (!text) return null;
            return { type: 'user', text: text, timestamp: line.timestamp || null };
        }
        return null;
    }

    /* ============================================================
       INIT
       ============================================================ */
    function init() {
        containerEl = document.getElementById('mode-claude');
        if (!containerEl) return;
        containerEl.style.position = 'relative';

        injectStyles();
        render();

        loadAgents().then(function () {
            // Auto-add all active agents to grid if grid is empty on first load
            if (gridPanels.length === 0 && agents.length > 0) {
                agents.forEach(function (a) { if (a.status !== 'terminated') gridPanels.push(a.pid); });
                persistGrid();
            }
            // Auto-select most recently active session
            if (!selectedPid && agents.length > 0) {
                var sorted = agents.slice().sort(function (a, b) {
                    return new Date(b.lastActivity || 0) - new Date(a.lastActivity || 0);
                });
                selectedPid = sorted[0].pid;
                if (gridPanels.indexOf(selectedPid) < 0) {
                    gridPanels.push(selectedPid);
                    persistGrid();
                }
            }
            render();
            updateTabBadge();
            loadAllPanelLogs();
        });

        connectSSE();
    }

    return { init: init };
})();
