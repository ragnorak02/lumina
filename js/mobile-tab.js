/* ============================================================
   mobile-tab.js — Mobile tab: phone companion server control.
   Server status + Start/Stop, QR code to pair a phone, access PIN
   (masked, reveal/regenerate/copy) and connection steps.
   Contract: window.MobileTab = { init, onShow, onHide }.
   ============================================================ */

window.MobileTab = (function () {
  'use strict';

  var L = window.Lumina;
  var root = null;
  var stopPoll = null;

  var state = {
    status: null,        // last /api/claude/mobile/status
    statusError: null,   // Error when the status API failed
    token: null,
    tokenError: null,
    revealed: false,
    loaded: false,
    actionBusy: false    // start/stop in flight
  };

  var lastHtml = {};     // slot -> html (avoid needless re-renders)
  var qrKey = null;      // text currently drawn on the QR canvas
  var qrLib = null;      // Promise<qrcode> while loading / loaded
  var qrLibError = null;

  /* ---------------- Data ---------------- */

  function fetchStatus() {
    return L.api('/api/claude/mobile/status', { silent: true })
      .then(function (s) { state.status = s; state.statusError = null; })
      .catch(function (err) { console.warn('[MobileTab] status failed:', err); state.statusError = err; });
  }

  function fetchToken() {
    return L.api('/api/claude/mobile/token', { silent: true })
      .then(function (d) {
        if (!d || typeof d.token !== 'string') throw new Error('No token in response');
        state.token = d.token; state.tokenError = null;
      })
      .catch(function (err) { console.warn('[MobileTab] token failed:', err); state.tokenError = err; });
  }

  function refresh() {
    return Promise.all([fetchStatus(), fetchToken()]).then(function () {
      state.loaded = true;
      render();
    });
  }

  function isRunning() { return !!(state.status && state.status.running); }

  function pairUrl() {
    if (!state.status || !state.status.lanUrl || !state.token) return null;
    return state.status.lanUrl + '/?token=' + encodeURIComponent(state.token);
  }

  /* ---------------- Rendering ---------------- */

  function skeleton(lines) {
    var h = '';
    for (var i = 0; i < (lines || 3); i++) {
      h += '<div class="l-skeleton" style="height:18px;width:' + (90 - i * 18) + '%"></div>';
    }
    return '<div class="mt-skel">' + h + '</div>';
  }

  function errorBlock(title, err, retryAction) {
    return '<div class="l-empty mt-error">' +
      '<h3>' + L.esc(title) + '</h3>' +
      '<p>' + L.esc(err && err.message ? err.message : 'Unknown error') + '</p>' +
      '<button type="button" class="l-btn sm" data-act="' + retryAction + '">' + L.icon('refresh', 16) + 'Retry</button>' +
      '</div>';
  }

  function setSlot(name, html) {
    var el = root.querySelector('[data-slot="' + name + '"]');
    if (!el || lastHtml[name] === html) return false;
    el.innerHTML = html;
    lastHtml[name] = html;
    return true;
  }

  function buildLayout() {
    root.innerHTML =
      '<div class="mt-head">' +
        '<div>' +
          '<h1 class="mt-title">' + L.icon('phone', 22) + 'Phone companion</h1>' +
          '<p class="mt-sub">Watch Claude agents, games and the asset pipeline from your phone on the same Wi-Fi.</p>' +
        '</div>' +
        '<button type="button" class="l-btn ghost sm" data-act="refresh">' + L.icon('refresh', 16) + 'Refresh</button>' +
      '</div>' +
      '<div class="l-kpis mt-kpis" data-slot="kpis"></div>' +
      '<div class="mt-grid">' +
        '<section class="l-card mt-server">' +
          '<div class="l-card-head"><h2 class="l-card-title">Server</h2><span data-slot="server-pill"></span></div>' +
          '<div class="l-card-body" data-slot="server"></div>' +
        '</section>' +
        '<section class="l-card mt-qr">' +
          '<div class="l-card-head"><h2 class="l-card-title">Scan to connect</h2></div>' +
          '<div class="l-card-body" data-slot="qr"></div>' +
        '</section>' +
        '<section class="l-card mt-token">' +
          '<div class="l-card-head"><h2 class="l-card-title">Access token</h2></div>' +
          '<div class="l-card-body" data-slot="token"></div>' +
        '</section>' +
        '<section class="l-card mt-steps">' +
          '<div class="l-card-head"><h2 class="l-card-title">How to connect</h2></div>' +
          '<div class="l-card-body">' +
            '<ol class="mt-steplist">' +
              '<li><b>Start the server</b><span>It listens on your LAN (port 7700), separate from this dashboard.</span></li>' +
              '<li><b>Join the same Wi-Fi</b><span>Your phone and this PC must be on the same network.</span></li>' +
              '<li><b>Scan the QR code</b><span>Use the phone camera. The code carries the access PIN, so the page opens signed in.</span></li>' +
              '<li><b>Or type it in</b><span>Open the LAN address in the phone browser and enter the 6-digit PIN.</span></li>' +
              '<li><b>Lost a phone?</b><span>Regenerate the token. Phones using the old PIN are disconnected.</span></li>' +
            '</ol>' +
          '</div>' +
        '</section>' +
      '</div>';
    lastHtml = {};
    qrKey = null;
  }

  function kpi(label, value, unit, sub) {
    return '<div class="l-card l-kpi"><div class="l-label">' + L.esc(label) + '</div>' +
      '<div class="l-kpi-value"><b>' + value + '</b>' + (unit ? '<span>' + L.esc(unit) + '</span>' : '') + '</div>' +
      (sub ? '<div class="l-kpi-sub">' + sub + '</div>' : '') + '</div>';
  }

  function renderKpis() {
    if (!state.loaded) {
      var sk = '';
      for (var i = 0; i < 3; i++) sk += '<div class="l-card l-kpi"><div class="l-skeleton" style="width:40%"></div><div class="l-skeleton" style="height:40px;width:55%"></div></div>';
      return setSlot('kpis', sk);
    }
    var s = state.status;
    var html;
    if (!s) {
      html = kpi('Server', '—', '', 'Status unavailable') + kpi('Phones connected', '—', '', '&nbsp;') + kpi('Port', '—', '', '&nbsp;');
    } else {
      var label = s.running ? 'On' : (s.starting ? '…' : 'Off');
      var sub = s.running ? 'Listening on the LAN' : (s.error ? 'Failed to start' : (s.starting ? 'Starting' : 'Not listening'));
      html = kpi('Server', L.esc(label), '', L.esc(sub)) +
        kpi('Phones connected', String(s.running ? (s.connectedClients || 0) : 0), '', 'Live streams open') +
        kpi('Port', String(s.port || 7700), '', 'All interfaces (0.0.0.0)');
    }
    return setSlot('kpis', html);
  }

  function renderServer() {
    if (!state.loaded) { setSlot('server-pill', ''); return setSlot('server', skeleton(3)); }
    if (state.statusError && !state.status) {
      setSlot('server-pill', '<span class="l-pill bad"><span class="l-dot bad"></span>Unknown</span>');
      return setSlot('server', errorBlock('Could not read server status', state.statusError, 'retry'));
    }
    var s = state.status || {};
    var pill = s.running ? '<span class="l-pill ok"><span class="l-dot ok"></span>Running</span>'
      : s.starting ? '<span class="l-pill warn"><span class="l-dot warn"></span>Starting</span>'
      : s.error ? '<span class="l-pill bad"><span class="l-dot bad"></span>Error</span>'
      : '<span class="l-pill"><span class="l-dot"></span>Stopped</span>';
    setSlot('server-pill', pill);

    var h = '<dl class="mt-rows">';
    h += '<div><dt>LAN address</dt><dd><code class="mt-mono">' + L.esc(s.lanUrl || '—') + '</code>' +
      (s.lanUrl ? '<button type="button" class="l-btn sm" data-act="copy-link" title="Copy the sign-in link (includes the PIN)">Copy link</button>' : '') + '</dd></div>';
    h += '<div><dt>Connected</dt><dd>' + (s.running ? L.esc(String(s.connectedClients || 0)) + ' phone' + (s.connectedClients === 1 ? '' : 's') : '—') + '</dd></div>';
    h += '<div><dt>Port</dt><dd class="l-num">' + L.esc(String(s.port || 7700)) + '</dd></div>';
    h += '</dl>';
    if (s.error) h += '<div class="mt-alert" role="alert">' + L.esc(s.error) + '</div>';
    if (state.statusError) h += '<div class="mt-alert warn">Status refresh failed: ' + L.esc(state.statusError.message) + '</div>';
    h += '<div class="mt-actions">';
    if (s.running || s.starting) {
      h += '<button type="button" class="l-btn danger" data-act="stop"' + (state.actionBusy ? ' disabled' : '') + '>' + L.icon('power', 16) + 'Stop server</button>';
    } else {
      h += '<button type="button" class="l-btn primary" data-act="start"' + (state.actionBusy ? ' disabled' : '') + '>' + L.icon('play', 16) + 'Start server</button>';
    }
    h += '</div>';
    return setSlot('server', h);
  }

  function maskedUrl() {
    var s = state.status;
    if (!s || !s.lanUrl) return '';
    return s.lanUrl + '/?token=' + (state.revealed && state.token ? state.token : '••••••');
  }

  function renderQr() {
    var html;
    var text = pairUrl();
    if (!state.loaded) html = '<div class="mt-qr-box"><div class="l-skeleton mt-qr-skel"></div></div>';
    else if (state.statusError && !state.status) html = '<div class="l-empty"><h3>No status</h3><p>The QR code needs the server status.</p></div>';
    else if (!isRunning()) html = '<div class="l-empty">' + L.icon('phone', 32) + '<h3>Server is stopped</h3><p>Start the server to get a QR code for your phone.</p></div>';
    else if (state.tokenError || !state.token) html = errorBlock('Token unavailable', state.tokenError || new Error('No access token'), 'retry');
    else if (qrLibError) html = errorBlock('QR code could not load', qrLibError, 'retry-qr');
    else html = '<div class="mt-qr-box"><canvas class="mt-qr-canvas" width="1" height="1" role="img" aria-label="QR code with the phone sign-in link"></canvas></div>' +
      '<p class="mt-qr-hint">Point your phone camera at the code.</p>' +
      '<code class="mt-mono mt-qr-url">' + L.esc(maskedUrl()) + '</code>';

    var changed = setSlot('qr', html);
    if (changed) qrKey = null;
    var canvas = root.querySelector('.mt-qr-canvas');
    if (canvas && text && qrKey !== text) drawQr(canvas, text);
  }

  function renderToken() {
    if (!state.loaded) return setSlot('token', skeleton(2));
    if (state.tokenError && !state.token) return setSlot('token', errorBlock('Could not read the access token', state.tokenError, 'retry'));
    var shown = state.revealed ? L.esc(state.token) : '••••••';
    var h = '<div class="mt-pin-row">' +
      '<span class="mt-pin l-num' + (state.revealed ? '' : ' is-masked') + '" aria-label="' + (state.revealed ? 'PIN ' + L.esc(state.token.split('').join(' ')) : 'PIN hidden') + '">' + shown + '</span>' +
      '<button type="button" class="l-btn ghost sm" data-act="reveal" aria-pressed="' + state.revealed + '">' + L.icon('eye', 16) + (state.revealed ? 'Hide' : 'Reveal') + '</button>' +
      '</div>' +
      '<p class="mt-note">6-digit PIN. Every phone request must carry it. Regenerating disconnects phones that use the old one.</p>' +
      '<div class="mt-actions">' +
        '<button type="button" class="l-btn" data-act="copy-pin">Copy PIN</button>' +
        '<button type="button" class="l-btn danger" data-act="regen">' + L.icon('refresh', 16) + 'Regenerate</button>' +
      '</div>';
    if (state.tokenError) h += '<div class="mt-alert warn">Token refresh failed: ' + L.esc(state.tokenError.message) + '</div>';
    return setSlot('token', h);
  }

  function render() {
    if (!root) return;
    renderKpis();
    renderServer();
    renderQr();
    renderToken();
  }

  /* ---------------- QR ---------------- */

  function loadQrLib() {
    if (typeof window.qrcode === 'function') return Promise.resolve(window.qrcode);
    if (qrLib) return qrLib;
    qrLib = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'js/qrcode.min.js';
      s.onload = function () {
        if (typeof window.qrcode === 'function') resolve(window.qrcode);
        else reject(new Error('QR library loaded but is not usable'));
      };
      s.onerror = function () { s.remove(); reject(new Error('Could not load js/qrcode.min.js')); };
      document.head.appendChild(s);
    }).catch(function (err) { qrLib = null; throw err; }); // allow retry
    return qrLib;
  }

  function drawQr(canvas, text) {
    qrKey = text;
    loadQrLib().then(function (qrcode) {
      if (qrKey !== text || !canvas.isConnected) return;
      var qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      var n = qr.getModuleCount();
      var quiet = 4;                       // modules of white margin (QR spec)
      var total = n + quiet * 2;
      var cssSize = 240;
      var dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      var cell = Math.max(2, Math.floor((cssSize * dpr) / total));
      var px = cell * total;
      canvas.width = px;
      canvas.height = px;
      canvas.style.width = Math.round(px / dpr) + 'px';
      canvas.style.height = Math.round(px / dpr) + 'px';
      var ctx = canvas.getContext('2d');
      // QR codes must stay dark-on-white in both themes so cameras can read them.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, px, px);
      ctx.fillStyle = '#000000';
      for (var r = 0; r < n; r++) {
        for (var c = 0; c < n; c++) {
          if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
        }
      }
    }).catch(function (err) {
      console.error('[MobileTab] QR:', err);
      qrLibError = err;
      qrKey = null;
      renderQr();
    });
  }

  /* ---------------- Actions ---------------- */

  function copyText(text, what) {
    var p;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      p = navigator.clipboard.writeText(text);
    } else {
      p = new Promise(function (resolve, reject) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        ta.remove();
        if (ok) resolve(); else reject(new Error('Clipboard is not available'));
      });
    }
    return p.then(function () { L.toast(what + ' copied', 'ok'); })
      .catch(function (err) { L.toast('Could not copy ' + what.toLowerCase() + ': ' + (err && err.message ? err.message : err), 'bad'); });
  }

  function startStop(btn, action) {
    state.actionBusy = true;
    var p = L.api('/api/claude/mobile/' + action, { method: 'POST', errorPrefix: action === 'start' ? 'Start server' : 'Stop server' })
      .then(function (d) {
        if (d && d.status) state.status = d.status;
        // Listening (or failing to) happens just after the call returns.
        return new Promise(function (r) { setTimeout(r, action === 'start' ? 600 : 150); });
      })
      .then(fetchStatus)
      .then(function () {
        var s = state.status || {};
        if (action === 'start') {
          if (s.running) L.toast('Phone companion is running on ' + (s.lanUrl || 'port ' + s.port), 'ok');
          else if (s.error) L.toast('Server did not start: ' + s.error, 'bad');
          else L.toast('Server is starting…', 'info');
        } else {
          L.toast('Phone companion stopped', 'ok');
        }
      })
      .catch(function () { /* Lumina.api already showed the error toast */ })
      .then(function () { state.actionBusy = false; render(); });
    L.busy(btn, p);
  }

  function regenerate(btn) {
    L.confirm('Regenerate the access token? Phones using the current PIN will be disconnected and must scan the new code.',
      { okLabel: 'Regenerate', danger: true })
      .then(function (yes) {
        if (!yes) return;
        return L.busy(btn, L.api('/api/claude/mobile/token/regen', { method: 'POST', errorPrefix: 'Regenerate token' })
          .then(function (d) {
            if (!d || typeof d.token !== 'string') {
              L.toast('Regenerate token: the server did not return a token', 'bad');
              return fetchToken().then(render);
            }
            state.token = d.token;
            state.tokenError = null;
            render();
            L.toast('New access token created', 'ok');
          })
          .catch(function (err) { console.warn('[MobileTab] regenerate failed:', err); /* toast shown by Lumina.api */ }));
      });
  }

  function onClick(e) {
    var btn = e.target.closest('[data-act]');
    if (!btn || !root.contains(btn) || btn.disabled) return;
    var act = btn.getAttribute('data-act');
    if (act === 'start' || act === 'stop') return startStop(btn, act);
    if (act === 'regen') return regenerate(btn);
    if (act === 'reveal') { state.revealed = !state.revealed; render(); return; }
    if (act === 'copy-pin') {
      if (!state.token) return L.toast('No token to copy', 'warn');
      return copyText(state.token, 'PIN');
    }
    if (act === 'copy-link') {
      var link = pairUrl();
      if (!link) return L.toast('The sign-in link is not available yet', 'warn');
      return copyText(link, 'Sign-in link');
    }
    if (act === 'retry-qr') { qrLibError = null; qrKey = null; lastHtml.qr = null; renderQr(); return; }
    if (act === 'retry' || act === 'refresh') { L.busy(btn, refresh()); return; }
  }

  /* ---------------- Tab contract ---------------- */

  function init(container) {
    root = container || document.getElementById('mode-mobile');
    if (!root) return;
    root.classList.add('mt-root');
    buildLayout();
    render();
    root.addEventListener('click', onClick);
  }

  function onShow() {
    if (!root) return;
    if (stopPoll) stopPoll();
    stopPoll = L.poll('mobile', refresh, 5000);
  }

  function onHide() {
    if (stopPoll) { stopPoll(); stopPoll = null; }
    if (state.revealed) { state.revealed = false; render(); } // re-mask when leaving
  }

  return { init: init, onShow: onShow, onHide: onHide, refresh: refresh };
})();
