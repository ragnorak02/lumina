/* ============================================================
   mobile-tab.js — Mobile Companion tab for LUMINA
   QR code linking, mobile server control, and status.
   Self-contained module: renders into #mode-mobile.
   ============================================================ */

var MobileTab = (function () {
    'use strict';

    var containerEl = null;
    var mobileStatus = null;
    var mobileToken = null;
    var toastTimer = null;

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

    function showToast(msg, type) {
        var existing = containerEl.querySelector('.mt-toast');
        if (existing) existing.remove();
        var toast = document.createElement('div');
        toast.className = 'mt-toast mt-toast-' + (type || 'info');
        toast.textContent = msg;
        containerEl.appendChild(toast);
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toast.remove(); }, 3000);
    }

    function injectStyles() {
        if (document.getElementById('mobile-tab-styles')) return;
        var style = document.createElement('style');
        style.id = 'mobile-tab-styles';
        style.textContent = [
            '#mobile-tab-root { display:flex; flex-direction:column; height:100%; font-family:"Segoe UI",Tahoma,Geneva,Verdana,sans-serif; color:#e0dcd0; background:#111120; padding:20px; overflow-y:auto; }',
            '.mt-title { font-size:1.2rem; font-weight:700; color:#d4af37; margin-bottom:16px; letter-spacing:0.06em; }',
            '.mt-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(340px,1fr)); gap:14px; }',
            '.mt-card { background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.10); border-radius:8px; padding:16px; }',
            '.mt-card-title { font-size:0.75rem; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; color:#6a6450; margin-bottom:12px; }',
            '.mt-row { display:flex; align-items:center; gap:10px; margin-bottom:8px; font-size:0.75rem; }',
            '.mt-label { color:#6a6450; min-width:80px; }',
            '.mt-value { color:#e0dcd0; font-family:monospace; flex:1; }',
            '.mt-token { font-family:monospace; font-size:1.4rem; letter-spacing:5px; color:#d4af37; font-weight:700; }',
            '.mt-actions { display:flex; gap:8px; margin-top:12px; }',
            '.mt-btn { background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.12); border-radius:6px; color:#e0dcd0; padding:6px 14px; font-size:0.7rem; cursor:pointer; font-family:inherit; transition:all 0.15s; }',
            '.mt-btn:hover { background:rgba(255,255,255,0.10); border-color:rgba(255,255,255,0.2); }',
            '.mt-btn.primary { background:rgba(212,175,55,0.15); border-color:rgba(212,175,55,0.3); color:#d4af37; }',
            '.mt-btn.primary:hover { background:rgba(212,175,55,0.25); }',
            '.mt-btn.danger { background:rgba(239,68,68,0.15); border-color:rgba(239,68,68,0.3); color:#ef4444; }',
            '.mt-btn.danger:hover { background:rgba(239,68,68,0.25); }',
            '.mt-status-dot { width:10px; height:10px; border-radius:50%; flex-shrink:0; }',
            '.mt-status-dot.on { background:#22c55e; box-shadow:0 0 6px rgba(34,197,94,0.4); }',
            '.mt-status-dot.off { background:#ef4444; }',
            '.mt-qr-card { text-align:center; }',
            '.mt-toast { position:fixed; top:60px; left:50%; transform:translateX(-50%); padding:8px 20px; border-radius:6px; font-size:0.7rem; font-weight:600; z-index:10000; animation:mtfade 0.3s; }',
            '.mt-toast-info { background:rgba(212,175,55,0.9); color:#000; }',
            '.mt-toast-success { background:rgba(34,197,94,0.9); color:#000; }',
            '.mt-toast-error { background:rgba(239,68,68,0.9); color:#fff; }',
            '@keyframes mtfade { from { opacity:0; transform:translateX(-50%) translateY(-8px); } to { opacity:1; transform:translateX(-50%) translateY(0); } }',
        ].join('\n');
        document.head.appendChild(style);
    }

    function render() {
        if (!containerEl) return;
        var isRunning = mobileStatus && mobileStatus.running;
        var html = '<div id="mobile-tab-root">';
        html += '<div class="mt-title">Mobile Companion</div>';
        html += '<div class="mt-grid">';

        /* Server status card */
        html += '<div class="mt-card"><div class="mt-card-title">Mobile Server</div>';
        html += '<div class="mt-row"><span class="mt-label">Status</span><span class="mt-status-dot ' + (isRunning ? 'on' : 'off') + '"></span><span class="mt-value">' + (isRunning ? 'Running on port ' + (mobileStatus.port || 7700) : 'Stopped') + '</span></div>';
        if (isRunning && mobileStatus.lanUrl) {
            html += '<div class="mt-row"><span class="mt-label">LAN URL</span><span class="mt-value" style="color:#00d4ff;">' + escapeHtml(mobileStatus.lanUrl) + '</span><button class="mt-btn" id="mt-copy-url" style="padding:3px 10px;">Copy</button></div>';
            html += '<div class="mt-row"><span class="mt-label">Clients</span><span class="mt-value">' + (mobileStatus.connectedClients || 0) + '</span></div>';
        }
        html += '<div class="mt-actions">';
        html += isRunning
            ? '<button class="mt-btn danger" id="mt-stop">Stop Server</button>'
            : '<button class="mt-btn primary" id="mt-start">Start Server</button>';
        html += '</div></div>';

        /* QR code card */
        if (isRunning && mobileStatus.lanUrl && mobileToken) {
            var qrUrl = mobileStatus.lanUrl + '?token=' + mobileToken;
            html += '<div class="mt-card mt-qr-card">';
            html += '<div class="mt-card-title">Scan to Connect</div>';
            html += '<canvas id="mt-qr-canvas" style="margin:10px auto;display:block;"></canvas>';
            html += '<div style="font-size:0.6rem;color:#6a6450;margin-top:10px;">Point your phone camera at this QR code</div>';
            html += '<div style="font-size:0.55rem;color:#00d4ff;margin-top:6px;word-break:break-all;opacity:0.7;">' + escapeHtml(qrUrl) + '</div>';
            html += '</div>';
        }

        /* Token card */
        html += '<div class="mt-card"><div class="mt-card-title">Access Token</div>';
        html += '<div class="mt-row"><span class="mt-label">PIN</span><span class="mt-token">' + (mobileToken || '------') + '</span></div>';
        html += '<div class="mt-actions"><button class="mt-btn" id="mt-token-regen">Regenerate</button><button class="mt-btn" id="mt-token-copy">Copy PIN</button></div></div>';

        /* Instructions card */
        html += '<div class="mt-card"><div class="mt-card-title">How to Connect</div>';
        html += '<div style="font-size:0.7rem;color:#e0dcd0;line-height:1.8;">';
        html += '1. Start the mobile server above<br>';
        html += '2. Make sure your phone is on the same WiFi network<br>';
        html += '3. Scan the QR code with your phone camera<br>';
        html += '4. Monitor and control agents from your phone';
        html += '</div></div>';

        html += '</div>'; /* grid */
        html += '</div>'; /* root */
        containerEl.innerHTML = html;

        wireEvents();

        /* Render QR code */
        if (isRunning && mobileStatus.lanUrl && mobileToken) {
            renderQR('mt-qr-canvas', mobileStatus.lanUrl + '?token=' + mobileToken, 220);
        }
    }

    function wireEvents() {
        var startBtn = document.getElementById('mt-start');
        if (startBtn) startBtn.addEventListener('click', function () {
            apiFetch('/mobile/start', { method: 'POST' }).then(function () { loadStatus(); });
        });
        var stopBtn = document.getElementById('mt-stop');
        if (stopBtn) stopBtn.addEventListener('click', function () {
            apiFetch('/mobile/stop', { method: 'POST' }).then(function () { loadStatus(); });
        });
        var regenBtn = document.getElementById('mt-token-regen');
        if (regenBtn) regenBtn.addEventListener('click', function () {
            apiFetch('/mobile/token/regen', { method: 'POST' }).then(function (d) {
                if (d.token) { mobileToken = d.token; render(); showToast('Token regenerated', 'success'); }
            });
        });
        var copyPinBtn = document.getElementById('mt-token-copy');
        if (copyPinBtn) copyPinBtn.addEventListener('click', function () {
            if (mobileToken) { navigator.clipboard.writeText(mobileToken); showToast('PIN copied', 'success'); }
        });
        var copyUrlBtn = document.getElementById('mt-copy-url');
        if (copyUrlBtn) copyUrlBtn.addEventListener('click', function () {
            if (mobileStatus && mobileStatus.lanUrl) {
                navigator.clipboard.writeText(mobileStatus.lanUrl + '?token=' + mobileToken);
                showToast('URL copied', 'success');
            }
        });
    }

    function loadStatus() {
        return Promise.all([apiFetch('/mobile/status'), apiFetch('/mobile/token')]).then(function (r) {
            mobileStatus = r[0];
            if (r[1] && r[1].token) mobileToken = r[1].token;
            render();
        }).catch(function () {});
    }

    var qrLibLoaded = false;
    function renderQR(canvasId, text, size) {
        if (typeof window.qrcode !== 'function') {
            if (qrLibLoaded) return;
            qrLibLoaded = true;
            var s = document.createElement('script');
            s.src = 'js/qrcode.min.js';
            s.onload = function () { renderQR(canvasId, text, size); };
            s.onerror = function () { console.warn('[MobileTab] Failed to load QR library'); qrLibLoaded = false; };
            document.head.appendChild(s);
            return;
        }
        var qr = window.qrcode(0, 'M');
        qr.addData(text);
        qr.make();
        var canvas = document.getElementById(canvasId);
        if (!canvas) return;
        var ctx = canvas.getContext('2d');
        var moduleCount = qr.getModuleCount();
        var cellSize = Math.max(Math.floor(size / moduleCount), 3);
        var totalSize = cellSize * moduleCount;
        canvas.width = totalSize;
        canvas.height = totalSize;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, totalSize, totalSize);
        ctx.fillStyle = '#000000';
        for (var r = 0; r < moduleCount; r++) {
            for (var c = 0; c < moduleCount; c++) {
                if (qr.isDark(r, c)) ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
            }
        }
    }

    function init() {
        containerEl = document.getElementById('mode-mobile');
        if (!containerEl) return;
        containerEl.style.position = 'relative';
        injectStyles();
        loadStatus();
    }

    return { init: init, refresh: loadStatus };
})();
