/* ============================================================
   js/core/lumina-core.js — shared front-end core (window.Lumina)

   Every tab module uses these instead of its own copies:
     Lumina.esc / escAttr          HTML escaping (quotes included)
     Lumina.fmt.*                  bytes, relTime, time, tokens, usd, pct
     Lumina.icon(name, size)       inline SVG icons (incl. 'claude')
     Lumina.api(path, opts)        fetch JSON; throws Error(message) on failure
     Lumina.toast(msg, type)       one toast system (ok|warn|bad|info)
     Lumina.modal(opts) / confirm  one modal system (Esc + backdrop close)
     Lumina.menu(anchor, items)    popover menu
     Lumina.sse.on(event, fn)      ONE shared EventSource for /api/claude/events
     Lumina.store.games()/projects() cached shared fetches
     Lumina.loadThree()            loads three.js r137 + GLTFLoader + OrbitControls once
     Lumina.tabs.register(...)     tab registry with init/onShow/onHide lifecycle
     Lumina.hotkeys.bind(tab, fn)  key handlers that only fire on the visible tab
     Lumina.poll(tab, fn, ms)      polling that pauses while the tab is hidden
     Lumina.theme.*                light/dark theme
   No build step: plain script, loaded before every tab module.
   ============================================================ */
(function () {
  'use strict';

  var Lumina = window.Lumina = window.Lumina || {};

  /* ---------- Escaping ---------- */
  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  Lumina.esc = function (v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, function (c) { return ESC[c]; });
  };
  Lumina.escAttr = Lumina.esc;

  /* ---------- Formatting ---------- */
  Lumina.fmt = {
    bytes: function (n) {
      if (n === null || n === undefined || isNaN(n)) return '—';
      var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
      n = Number(n);
      while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
      return (i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)) + ' ' + u[i];
    },
    tokens: function (n) {
      if (n === null || n === undefined || isNaN(n)) return '—';
      n = Number(n);
      if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
      if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
      return String(Math.round(n));
    },
    usd: function (n) {
      if (n === null || n === undefined || isNaN(n)) return '—';
      n = Number(n);
      return '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2));
    },
    pct: function (n) {
      if (n === null || n === undefined || isNaN(n)) return '—';
      return Math.round(Number(n)) + '%';
    },
    time: function (d) {
      var t = toDate(d);
      return t ? t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—';
    },
    date: function (d) {
      var t = toDate(d);
      return t ? t.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
    },
    dateTime: function (d) {
      var t = toDate(d);
      return t ? t.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
    },
    relTime: function (d) {
      var t = toDate(d);
      if (!t) return '—';
      var s = Math.round((Date.now() - t.getTime()) / 1000);
      var future = s < 0; s = Math.abs(s);
      var out;
      if (s < 45) out = 'just now';
      else if (s < 3600) out = Math.round(s / 60) + 'm';
      else if (s < 86400) out = Math.round(s / 3600) + 'h';
      else if (s < 86400 * 30) out = Math.round(s / 86400) + 'd';
      else if (s < 86400 * 365) out = Math.round(s / (86400 * 30)) + 'mo';
      else out = Math.round(s / (86400 * 365)) + 'y';
      if (out === 'just now') return out;
      return future ? 'in ' + out : out + ' ago';
    },
    duration: function (ms) {
      if (!ms && ms !== 0) return '—';
      var m = Math.round(ms / 60000);
      if (m < 60) return m + ' min';
      return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
    }
  };
  function toDate(d) {
    if (d === null || d === undefined || d === '') return null;
    var t = d instanceof Date ? d : new Date(typeof d === 'number' && d < 1e12 ? d * 1000 : d);
    return isNaN(t.getTime()) ? null : t;
  }

  /* ---------- Icons ---------- */
  var CLAUDE_PATH = 'M14.6 12H21.4M14.25 13.3L18.58 15.8M13.3 14.25L16.7 20.14M12 14.6V19.6M10.7 14.25L7.3 20.14M9.75 13.3L5.42 15.8M9.4 12H2.6M9.75 10.7L5.42 8.2M10.7 9.75L7.3 3.86M12 9.4V4.4M13.3 9.75L16.7 3.86M14.25 10.7L18.58 8.2';
  var STROKE = {
    terminal: '<path d="M5 7l5 5-5 5M12 18h7"/>',
    code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/>',
    folder: '<path d="M3 6h7l2 2h9v11H3z"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
    camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
    sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>',
    moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    power: '<path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    nodes: '<circle cx="5" cy="6" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="12" r="2.5"/><path d="M7.5 6h3a3 3 0 0 1 3 3 3 3 0 0 0 3 3M7.5 18h3a3 3 0 0 0 3-3 3 3 0 0 1 3-3"/>',
    gamepad: '<path d="M6 8h12a4 4 0 0 1 4 4v3a3 3 0 0 1-5.4 1.8L15 15H9l-1.6 1.8A3 3 0 0 1 2 15v-3a4 4 0 0 1 4-4z"/><path d="M7 11v3M5.5 12.5h3"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7"/>',
    focus: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M5 12l4 4 10-10"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
    eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
    board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v16"/>',
    pipeline: '<circle cx="5" cy="12" r="2.5"/><circle cx="19" cy="6" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M7.5 12h4l5-6M11.5 12l5 6"/>'
  };
  Lumina.icon = function (name, size, opts) {
    size = size || 18;
    opts = opts || {};
    if (name === 'claude') {
      var color = opts.color || 'var(--claude)';
      return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="' + CLAUDE_PATH + '" fill="none" stroke="' + color + '" stroke-width="2.4" stroke-linecap="round"/></svg>';
    }
    if (name === 'play') {
      return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 4.5v15l12-7.5z" fill="currentColor"/></svg>';
    }
    if (name === 'more') {
      return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
    }
    var body = STROKE[name] || STROKE.grid;
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (opts.stroke || 2) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + body + '</svg>';
  };

  /* ---------- API ---------- */
  Lumina.api = function (path, opts) {
    opts = opts || {};
    var init = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    if (opts.signal) init.signal = opts.signal;
    return fetch(path, init).then(function (r) {
      var ct = r.headers.get('content-type') || '';
      var parse = ct.indexOf('json') >= 0 ? r.json() : r.text();
      return parse.then(function (data) {
        if (!r.ok) {
          var msg = (data && data.error) || (typeof data === 'string' && data) || ('HTTP ' + r.status);
          var err = new Error(msg);
          err.status = r.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    }).catch(function (err) {
      if (err.name === 'AbortError') throw err;
      if (!opts.silent) Lumina.toast((opts.errorPrefix ? opts.errorPrefix + ': ' : '') + err.message, 'bad');
      throw err;
    });
  };

  /* ---------- Toasts ---------- */
  Lumina.toast = function (message, type, opts) {
    opts = opts || {};
    type = ({ success: 'ok', error: 'bad', warning: 'warn' })[type] || type || 'info';
    var host = document.getElementById('l-toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'l-toasts';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      document.body.appendChild(host);
    }
    var el = document.createElement('div');
    el.className = 'l-toast ' + type;
    el.innerHTML = '<span>' + Lumina.esc(message) + '</span>';
    if (opts.action) {
      var b = document.createElement('button');
      b.className = 'l-btn sm ghost';
      b.textContent = opts.action.label;
      b.addEventListener('click', function () { opts.action.onClick(); remove(); });
      el.appendChild(b);
    }
    host.appendChild(el);
    while (host.children.length > 4) host.removeChild(host.firstChild);
    var timer = setTimeout(remove, opts.duration || (type === 'bad' ? 6000 : 3500));
    function remove() { clearTimeout(timer); if (el.parentNode) el.parentNode.removeChild(el); }
    return remove;
  };
  // Back-compat for older modules
  window.showToast = function (msg, type) { Lumina.toast(msg, type); };

  /* ---------- Modal ---------- */
  var openModals = [];
  Lumina.modal = function (opts) {
    opts = opts || {};
    var overlay = document.createElement('div');
    overlay.className = 'l-modal-overlay';
    var box = document.createElement('div');
    box.className = 'l-modal' + (opts.wide ? ' wide' : '');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.innerHTML =
      '<div class="l-modal-head"><h2>' + Lumina.esc(opts.title || '') + '</h2><span class="shell-spacer"></span>' +
      '<button type="button" class="l-icon-btn sm ghost" data-close aria-label="Close">' + Lumina.icon('close', 16) + '</button></div>' +
      '<div class="l-modal-body"></div>' +
      (opts.actions && opts.actions.length ? '<div class="l-modal-foot"></div>' : '');
    var body = box.querySelector('.l-modal-body');
    if (typeof opts.body === 'string') body.innerHTML = opts.body;
    else if (opts.body) body.appendChild(opts.body);
    var foot = box.querySelector('.l-modal-foot');
    (opts.actions || []).forEach(function (a) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'l-btn ' + (a.kind || '');
      b.textContent = a.label;
      b.addEventListener('click', function () {
        var r = a.onClick ? a.onClick(api) : undefined;
        if (r !== false && a.close !== false) close();
      });
      foot.appendChild(b);
    });
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    var prevFocus = document.activeElement;
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay && opts.dismissable !== false) close(); });
    box.querySelector('[data-close]').addEventListener('click', close);
    var api = { el: box, body: body, close: close };
    openModals.push(api);
    setTimeout(function () {
      var f = box.querySelector('[autofocus], input, select, textarea, .l-modal-foot .primary, .l-modal-foot .danger');
      if (f) f.focus();
    }, 0);
    function close() {
      if (!overlay.parentNode) return;
      overlay.parentNode.removeChild(overlay);
      openModals = openModals.filter(function (m) { return m !== api; });
      if (opts.onClose) opts.onClose();
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    }
    return api;
  };
  Lumina.confirm = function (message, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var done = false;
      Lumina.modal({
        title: opts.title || 'Are you sure?',
        body: '<p style="margin:0">' + Lumina.esc(message) + '</p>',
        actions: [
          { label: opts.cancelLabel || 'Cancel', kind: 'ghost', onClick: function () { done = true; resolve(false); } },
          { label: opts.okLabel || 'OK', kind: opts.danger ? 'danger' : 'primary', onClick: function () { done = true; resolve(true); } }
        ],
        onClose: function () { if (!done) resolve(false); }
      });
    });
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && openModals.length) {
      e.preventDefault();
      e.stopPropagation();
      openModals[openModals.length - 1].close();
    }
  }, true);
  Lumina.hasOpenModal = function () { return openModals.length > 0; };

  /* ---------- Popover menu ---------- */
  var openMenu = null;
  Lumina.menu = function (anchor, items) {
    closeMenu();
    var m = document.createElement('div');
    m.className = 'l-menu';
    m.setAttribute('role', 'menu');
    items.forEach(function (it) {
      if (it === '-') { m.appendChild(document.createElement('hr')); return; }
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      if (it.danger) b.className = 'danger';
      if (it.disabled) { b.disabled = true; b.style.opacity = '0.5'; }
      b.innerHTML = (it.icon ? Lumina.icon(it.icon, 16) : '') + '<span>' + Lumina.esc(it.label) + '</span>';
      b.addEventListener('click', function () { closeMenu(); if (it.onClick) it.onClick(); });
      m.appendChild(b);
    });
    document.body.appendChild(m);
    var r = anchor.getBoundingClientRect();
    var mr = m.getBoundingClientRect();
    var left = Math.min(r.left, window.innerWidth - mr.width - 8);
    var top = r.bottom + 6;
    if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 6);
    m.style.left = Math.max(8, left) + 'px';
    m.style.top = top + 'px';
    openMenu = m;
    var first = m.querySelector('button:not([disabled])');
    if (first) first.focus();
    setTimeout(function () { document.addEventListener('mousedown', outside, true); }, 0);
    function outside(e) { if (!m.contains(e.target)) closeMenu(); }
    m._outside = outside;
    return m;
  };
  function closeMenu() {
    if (!openMenu) return;
    document.removeEventListener('mousedown', openMenu._outside, true);
    if (openMenu.parentNode) openMenu.parentNode.removeChild(openMenu);
    openMenu = null;
  }
  Lumina.closeMenu = closeMenu;
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && openMenu) closeMenu(); });

  /* ---------- Shared SSE hub ---------- */
  Lumina.sse = (function () {
    var es = null, listeners = {}, statusListeners = [], status = 'idle', retry = 0, retryTimer = null;
    function setStatus(s) { status = s; statusListeners.forEach(function (fn) { try { fn(s); } catch (e) {} }); }
    function connect() {
      if (es) return;
      setStatus('connecting');
      es = new EventSource('/api/claude/events');
      es.onopen = function () { retry = 0; setStatus('live'); };
      es.onerror = function () {
        if (es) es.close();
        es = null;
        setStatus('offline');
        var delay = Math.min(30000, 1000 * Math.pow(2, retry++));
        clearTimeout(retryTimer);
        retryTimer = setTimeout(connect, delay);
      };
      Object.keys(listeners).forEach(attach);
    }
    function attach(evt) {
      if (!es || es['_l_' + evt]) return;
      es['_l_' + evt] = true;
      es.addEventListener(evt, function (e) {
        var data;
        try { data = JSON.parse(e.data); } catch (err) { data = e.data; }
        (listeners[evt] || []).forEach(function (fn) { try { fn(data); } catch (err) { console.error(err); } });
      });
    }
    return {
      on: function (evt, fn) {
        (listeners[evt] = listeners[evt] || []).push(fn);
        if (!es) connect(); else attach(evt);
        return function off() { listeners[evt] = (listeners[evt] || []).filter(function (f) { return f !== fn; }); };
      },
      onStatus: function (fn) { statusListeners.push(fn); fn(status); },
      status: function () { return status; }
    };
  })();

  /* ---------- Shared data store ---------- */
  Lumina.store = (function () {
    var cache = {};
    function cached(key, url, maxAgeMs) {
      return function (force) {
        var c = cache[key];
        if (!force && c && (Date.now() - c.at < maxAgeMs)) return c.promise;
        var p = Lumina.api(url, { silent: true }).then(function (d) { return d; });
        cache[key] = { at: Date.now(), promise: p };
        p.catch(function () { if (cache[key] && cache[key].promise === p) delete cache[key]; });
        return p;
      };
    }
    return {
      games: cached('games', '/api/games', 30000),
      projects: cached('projects', '/api/projects', 30000),
      invalidate: function (key) { if (key) delete cache[key]; else cache = {}; }
    };
  })();

  /* ---------- three.js loader (r137, examples/js globals) ---------- */
  var threePromise = null;
  Lumina.loadThree = function () {
    if (threePromise) return threePromise;
    var base = 'https://cdn.jsdelivr.net/npm/three@0.137.0/';
    function load(src) {
      return new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = function () { reject(new Error('Could not load ' + src.split('/').pop())); };
        document.head.appendChild(s);
      });
    }
    threePromise = (window.THREE ? Promise.resolve() : load(base + 'build/three.min.js'))
      .then(function () {
        return Promise.all([
          window.THREE.GLTFLoader ? null : load(base + 'examples/js/loaders/GLTFLoader.js'),
          window.THREE.OrbitControls ? null : load(base + 'examples/js/controls/OrbitControls.js')
        ]);
      })
      .then(function () { return window.THREE; })
      .catch(function (err) { threePromise = null; throw err; });
    return threePromise;
  };

  /* ---------- Tab registry ---------- */
  Lumina.tabs = (function () {
    var list = [], byId = {}, current = null, changeFns = [];
    function register(def) {
      // def: { id, label, icon, init(container), onShow(container), onHide(), dockable }
      if (byId[def.id]) return byId[def.id];
      def.inited = false;
      list.push(def);
      byId[def.id] = def;
      return def;
    }
    function container(id) { return document.getElementById('mode-' + id); }
    function show(id, opts) {
      opts = opts || {};
      var def = byId[id];
      if (!def) return false;
      if (current === id && !opts.force) return true;
      var prev = current ? byId[current] : null;
      if (prev && prev.onHide) { try { prev.onHide(); } catch (e) { console.error(e); } }
      current = id;
      document.querySelectorAll('.mode-content').forEach(function (el) { el.classList.toggle('active', el.id === 'mode-' + id); });
      var el = container(id);
      if (!def.inited) {
        def.inited = true;
        if (def.init) { try { def.init(el); } catch (e) { console.error('[tabs] init ' + id, e); } }
      }
      if (def.onShow) { try { def.onShow(el); } catch (e) { console.error(e); } }
      if (!opts.noHash && !Lumina.isDetached) {
        try { history.replaceState(null, '', '#' + id + (opts.sub ? '/' + opts.sub : '')); } catch (e) {}
        try { localStorage.setItem('lumina-last-tab', id); } catch (e) {}
      }
      changeFns.forEach(function (fn) { try { fn(id, prev ? prev.id : null); } catch (e) {} });
      return true;
    }
    return {
      register: register,
      show: show,
      list: function () { return list.slice(); },
      get: function (id) { return byId[id]; },
      current: function () { return current; },
      isActive: function (id) { return current === id && !document.hidden; },
      onChange: function (fn) { changeFns.push(fn); },
      next: function (dir) {
        var visible = list.filter(function (t) { return !t.hidden && !t.detached; });
        var i = visible.findIndex(function (t) { return t.id === current; });
        var n = visible[(i + dir + visible.length) % visible.length];
        if (n) show(n.id);
      }
    };
  })();

  /* ---------- Scoped hotkeys ---------- */
  Lumina.isTyping = function (e) {
    var t = (e && e.target) || document.activeElement;
    if (!t) return false;
    var tag = (t.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
  };
  Lumina.hotkeys = (function () {
    var handlers = [];
    document.addEventListener('keydown', function (e) {
      if (Lumina.hasOpenModal()) return;
      var cur = Lumina.tabs.current();
      for (var i = 0; i < handlers.length; i++) {
        var h = handlers[i];
        if (h.tab !== cur) continue;
        if (!h.allowTyping && Lumina.isTyping(e)) continue;
        try { h.fn(e); } catch (err) { console.error(err); }
      }
    });
    return {
      // fn runs only when `tab` is the visible tab and the user isn't typing
      bind: function (tab, fn, opts) {
        var h = { tab: tab, fn: fn, allowTyping: !!(opts && opts.allowTyping) };
        handlers.push(h);
        return function () { handlers = handlers.filter(function (x) { return x !== h; }); };
      }
    };
  })();

  /* ---------- Visibility-aware polling ---------- */
  Lumina.poll = function (tab, fn, ms, opts) {
    opts = opts || {};
    var timer = null, stopped = false;
    function active() { return !document.hidden && (!tab || Lumina.tabs.current() === tab || opts.always); }
    function tick() {
      if (stopped) return;
      if (active()) { try { fn(); } catch (e) { console.error(e); } }
      timer = setTimeout(tick, ms);
    }
    if (opts.immediate !== false && active()) { try { fn(); } catch (e) { console.error(e); } }
    timer = setTimeout(tick, ms);
    return function stop() { stopped = true; clearTimeout(timer); };
  };

  /* ---------- Theme ---------- */
  Lumina.theme = (function () {
    var KEY = 'lumina-theme', fns = [];
    function stored() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
    function get() { return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; }
    function apply(mode) {
      document.documentElement.setAttribute('data-theme', mode);
      if (window.luminaShell && window.luminaShell.setTheme) { try { window.luminaShell.setTheme(mode); } catch (e) {} }
      fns.forEach(function (fn) { try { fn(mode); } catch (e) {} });
    }
    function set(mode) { try { localStorage.setItem(KEY, mode); } catch (e) {} apply(mode); }
    var initial = stored() || 'light';
    apply(initial);
    return {
      get: get,
      set: set,
      toggle: function () { set(get() === 'dark' ? 'light' : 'dark'); },
      onChange: function (fn) { fns.push(fn); },
      // Read a CSS token's current value, e.g. Lumina.theme.token('--accent')
      token: function (name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
    };
  })();

  /* ---------- Launch helpers (shared by every tab) ---------- */
  Lumina.launch = {
    claude: function (target, btn) {
      return busy(btn, Lumina.api('/api/claude/' + encodeURIComponent(target), { method: 'POST', errorPrefix: 'Claude' })
        .then(function () { Lumina.toast('Claude is opening in ' + target, 'ok'); }));
    },
    project: function (id, action, btn, body) {
      return busy(btn, Lumina.api('/api/projects/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: body || {} }));
    }
  };
  function busy(btn, p) {
    if (btn) btn.classList.add('is-busy');
    return p.finally(function () { if (btn) btn.classList.remove('is-busy'); });
  }
  Lumina.busy = busy;

  /* ---------- Gamepad (Xbox layout) ----------
     LB/RB switch tabs. Other buttons are re-dispatched as
     'lumina:pad' events: detail = { button: 'A'|'B'|'X'|'Y'|'up'|'down'|'left'|'right'|'start'|'back' }
     so the visible tab can react (A = launch, Y = info, D-pad/stick = move). */
  (function gamepad() {
    var NAMES = { 0: 'A', 1: 'B', 2: 'X', 3: 'Y', 4: 'LB', 5: 'RB', 8: 'back', 9: 'start', 12: 'up', 13: 'down', 14: 'left', 15: 'right' };
    var prev = {}, stickHeld = {}, running = false;
    function emit(button) {
      if (button === 'LB') return Lumina.tabs.next(-1);
      if (button === 'RB') return Lumina.tabs.next(1);
      document.dispatchEvent(new CustomEvent('lumina:pad', { detail: { button: button, tab: Lumina.tabs.current() } }));
      if (button === 'B' && Lumina.hasOpenModal()) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    }
    function loop() {
      var pads = navigator.getGamepads ? navigator.getGamepads() : [];
      var any = false;
      for (var p = 0; p < pads.length; p++) {
        var gp = pads[p];
        if (!gp) continue;
        any = true;
        for (var b in NAMES) {
          var down = gp.buttons[b] && gp.buttons[b].pressed;
          var key = p + ':' + b;
          if (down && !prev[key] && !document.hidden) emit(NAMES[b]);
          prev[key] = down;
        }
        var ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
        [['left', ax < -0.6], ['right', ax > 0.6], ['up', ay < -0.6], ['down', ay > 0.6]].forEach(function (d) {
          var k = p + ':s' + d[0];
          if (d[1] && !stickHeld[k]) emit(d[0]);
          stickHeld[k] = d[1];
        });
      }
      if (any) requestAnimationFrame(loop); else running = false;
    }
    window.addEventListener('gamepadconnected', function () {
      if (!running) { running = true; requestAnimationFrame(loop); }
      Lumina.toast('Controller connected — LB/RB switch tabs', 'info');
    });
  })();
})();
