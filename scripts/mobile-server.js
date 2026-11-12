/**
 * mobile-server.js — HTTP + SSE server for the LUMINA phone companion.
 * Listens on 0.0.0.0:7700 (LAN), separate from the main Lumina server, which
 * stays on 127.0.0.1:$LUMINA_PORT (default 3001) and is reached via proxy.
 * Zero npm dependencies — raw http module + SSE (no WebSocket, no Express).
 *
 * Security model:
 *  - Static UI files are served only from mobile/ (path-contained, extension
 *    whitelist) plus a fixed set of named brand files. No auth for those.
 *  - Every /api/* route requires the 6-digit access token (Bearer header or
 *    ?token=). Repeated failures from one address are locked out briefly.
 *  - /api/file is limited to image types so a proxied file can never run
 *    script in this origin (where the token lives).
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const url = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '..');
const MOBILE_DIR = path.join(ROOT_DIR, 'mobile');

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// Fixed files from outside mobile/ (exact paths only — never user-controlled).
const NAMED_FILES = {
  '/lumina-crystal.ico': { file: path.join(ROOT_DIR, 'lumina-crystal.ico'), type: 'image/x-icon' },
  '/logo.png': { file: path.join(ROOT_DIR, 'brand', 'lumina-logo-128.png'), type: 'image/png' },
  '/fonts/inter.woff2': { file: path.join(ROOT_DIR, 'css', 'fonts', 'inter-latin-wght-normal.woff2'), type: 'font/woff2' },
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_BODY = 64 * 1024;
const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_MAX_FAILS = 10;

const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
  "connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function mainPort() { return Number(process.env.LUMINA_PORT) || 3001; }

class MobileServer {
  constructor(claudeMonitor, taskManager, tokenStore, inputInjector) {
    this._monitor = claudeMonitor;
    this._taskManager = taskManager;
    this._tokenStore = tokenStore;
    this._injector = inputInjector;
    this._server = null;
    this._sseClients = new Map(); // res -> token used to connect
    this._eventCleanups = [];
    this._port = 7700;
    this._listening = false;
    this._lastError = null;
    this._heartbeat = null;
    this._authFails = new Map(); // ip -> { count, first }
  }

  start(port = 7700) {
    if (this._server) return;
    this._port = port;
    this._lastError = null;
    this._listening = false;

    const server = http.createServer((req, res) => {
      try { this._handleRequest(req, res); }
      catch (err) {
        console.error('[MobileServer] Request error:', err.message);
        if (!res.headersSent) this._json(res, 500, { error: 'Internal error' });
        else res.end();
      }
    });
    this._server = server;

    server.on('error', (err) => {
      console.error('[MobileServer] Error:', err.message);
      if (this._server !== server || this._listening) return;
      // Never got the port: report it and fall back to "stopped".
      this._lastError = err.code === 'EADDRINUSE'
        ? `Port ${port} is already in use (another Lumina may already run the phone companion)`
        : err.message;
      this._server = null;
      this._cleanupEvents();
    });
    server.listen(port, '0.0.0.0', () => {
      if (this._server !== server) return;
      this._listening = true;
      console.log(`[MobileServer] Listening on 0.0.0.0:${port}`);
    });

    this._subscribeEvents();
    this._heartbeat = setInterval(() => this._sseHeartbeat(), 25000);
    if (this._heartbeat.unref) this._heartbeat.unref();
  }

  stop() {
    this._cleanupEvents();
    this._lastError = null;
    for (const client of this._sseClients.keys()) {
      try { client.end(); } catch {}
    }
    this._sseClients.clear();
    if (this._server) {
      const server = this._server;
      this._server = null;
      this._listening = false;
      try { server.close(); } catch {}
    }
    console.log('[MobileServer] Stopped');
  }

  getStatus() {
    return {
      running: !!this._server && this._listening,
      starting: !!this._server && !this._listening,
      port: this._port,
      lanUrl: this._getLanUrl(),
      connectedClients: this._sseClients.size,
      error: this._lastError,
    };
  }

  _cleanupEvents() {
    for (const cleanup of this._eventCleanups) cleanup();
    this._eventCleanups = [];
    if (this._heartbeat) { clearInterval(this._heartbeat); this._heartbeat = null; }
  }

  _getLanUrl() {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          return `http://${iface.address}:${this._port}`;
        }
      }
    }
    return `http://localhost:${this._port}`;
  }

  /* ---------------- Routing ---------------- */

  _handleRequest(req, res) {
    const parsed = url.parse(req.url, true);
    const pathname = parsed.pathname || '/';
    const method = req.method;

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); // the token can be in the page URL

    if (pathname.startsWith('/api/')) {
      if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const ip = req.socket.remoteAddress || '?';
      if (this._isLockedOut(ip)) {
        return this._json(res, 429, { error: 'Too many wrong PINs — try again in a few minutes' });
      }
      const token = this._requestToken(req, parsed.query);
      if (!this._tokenStore.validate(token)) {
        this._recordAuthFail(ip);
        return this._json(res, 401, { error: 'Unauthorized' });
      }
      this._authFails.delete(ip);
      return this._handleApi(req, res, pathname, method, parsed.query, token);
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }
    return this._serveStatic(res, pathname);
  }

  _requestToken(req, query) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
    return typeof query.token === 'string' ? query.token : '';
  }

  _isLockedOut(ip) {
    const entry = this._authFails.get(ip);
    if (!entry) return false;
    if (Date.now() - entry.first > AUTH_WINDOW_MS) { this._authFails.delete(ip); return false; }
    return entry.count >= AUTH_MAX_FAILS;
  }

  _recordAuthFail(ip) {
    const now = Date.now();
    const entry = this._authFails.get(ip);
    if (!entry || now - entry.first > AUTH_WINDOW_MS) this._authFails.set(ip, { count: 1, first: now });
    else entry.count++;
    if (this._authFails.size > 1000) this._authFails.clear(); // bound memory
  }

  /* ---------------- Static files ---------------- */

  _serveStatic(res, pathname) {
    const named = NAMED_FILES[pathname];
    if (named) return this._sendFile(res, named.file, named.type, 'public, max-age=86400');

    let rel;
    try { rel = decodeURIComponent(pathname); } catch { return this._notFound(res); }
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel.includes('\0')) return this._notFound(res);

    const full = path.resolve(MOBILE_DIR, '.' + rel);
    if (!full.startsWith(MOBILE_DIR + path.sep)) return this._notFound(res);
    const type = STATIC_TYPES[path.extname(full).toLowerCase()];
    if (!type) return this._notFound(res);

    const headers = type.startsWith('text/html') ? { 'Content-Security-Policy': CSP } : {};
    return this._sendFile(res, full, type, 'no-cache', headers);
  }

  _sendFile(res, filePath, contentType, cacheControl, extraHeaders) {
    fs.promises.stat(filePath)
      .then((st) => {
        if (!st.isFile()) throw new Error('not a file');
        return fs.promises.readFile(filePath);
      })
      .then((buf) => {
        res.writeHead(200, Object.assign({
          'Content-Type': contentType,
          'Content-Length': buf.length,
          'Cache-Control': cacheControl,
        }, extraHeaders || {}));
        res.end(buf);
      })
      .catch(() => this._notFound(res));
  }

  _notFound(res) {
    if (res.headersSent) { res.end(); return; }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }

  /* ---------------- Proxy to main server (127.0.0.1 only) ---------------- */

  _proxyJson(method, mainPath, res, transform, body) {
    const payload = body !== undefined ? JSON.stringify(body) : (method === 'POST' ? '{}' : null);
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const opts = { hostname: '127.0.0.1', port: mainPort(), path: mainPath, method, headers, timeout: 8000 };
    const proxyReq = http.request(opts, (proxyRes) => {
      let raw = '';
      proxyRes.setEncoding('utf8');
      proxyRes.on('data', c => { raw += c; });
      proxyRes.on('end', () => {
        let data;
        try { data = JSON.parse(raw); }
        catch { return this._json(res, 502, { error: 'Invalid response from Lumina' }); }
        const ok = proxyRes.statusCode >= 200 && proxyRes.statusCode < 300;
        if (ok && transform) {
          try { data = transform(data); }
          catch (err) { return this._json(res, 502, { error: 'Could not read Lumina response: ' + err.message }); }
        }
        this._json(res, proxyRes.statusCode, data);
      });
    });
    proxyReq.on('error', () => { if (!res.headersSent) this._json(res, 502, { error: 'Lumina is not reachable' }); });
    proxyReq.on('timeout', () => { proxyReq.destroy(); if (!res.headersSent) this._json(res, 504, { error: 'Lumina did not answer in time' }); });
    proxyReq.end(payload === null ? undefined : payload);
  }

  _proxyImage(mainPath, res) {
    const opts = { hostname: '127.0.0.1', port: mainPort(), path: mainPath, method: 'GET', timeout: 10000 };
    const proxyReq = http.request(opts, (proxyRes) => {
      const type = String(proxyRes.headers['content-type'] || '');
      if (proxyRes.statusCode !== 200 || !type.startsWith('image/') || type.includes('svg')) {
        proxyRes.resume();
        return this._json(res, proxyRes.statusCode === 200 ? 415 : proxyRes.statusCode, { error: 'Not an image' });
      }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=300' });
      proxyRes.pipe(res);
    });
    proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end(); } });
    proxyReq.on('timeout', () => { proxyReq.destroy(); if (!res.headersSent) { res.writeHead(504); res.end(); } });
    proxyReq.end();
  }

  /* ---------------- API ---------------- */

  _handleApi(req, res, pathname, method, query, token) {
    // GET /api/file?path= — asset preview images only (proxied; main server does path containment)
    if (pathname === '/api/file' && method === 'GET') {
      const filePath = typeof query.path === 'string' ? query.path : '';
      if (!filePath) return this._json(res, 400, { error: 'path required' });
      if (!IMAGE_EXTS.has(path.extname(filePath).toLowerCase())) {
        return this._json(res, 415, { error: 'Only image previews are available on the phone' });
      }
      // Asset previewPaths are relative to the Lumina project root (browse root "project").
      return this._proxyImage('/api/browse-file?root=project&path=' + encodeURIComponent(filePath), res);
    }

    // GET /api/games — slim projection of the main server's list
    if (pathname === '/api/games' && method === 'GET') {
      return this._proxyJson('GET', '/api/games', res, (games) => {
        if (!Array.isArray(games)) throw new Error('expected a list');
        return games.map(g => ({
          id: g.id, name: g.name, folder: g.folder,
          engine: g.engine, engineType: g.engineType, phase: g.phase,
          completion: g.completion, status: g.status, icon: g.icon, color: g.color,
          testStatus: g.health && g.health.tests ? g.health.tests.status : null,
          complianceScore: g.dashboard && g.dashboard.compliance ? g.dashboard.compliance.complianceScore : null,
          complianceTotal: g.dashboard && g.dashboard.compliance ? g.dashboard.compliance.complianceTotal : 8,
          daysSinceUpdate: g.dashboard && g.dashboard.dates ? g.dashboard.dates.daysSinceUpdate : null,
          currentGoal: g.currentGoal || null,
          workMode: g.workMode || null,
        }));
      });
    }

    // POST /api/games/:id/launch-claude
    const launchMatch = pathname.match(/^\/api\/games\/([a-z0-9_-]+)\/launch-claude$/i);
    if (launchMatch && method === 'POST') {
      return this._proxyJson('POST', '/api/claude/' + encodeURIComponent(launchMatch[1]), res);
    }

    if (pathname === '/api/pipeline/stats' && method === 'GET') {
      return this._proxyJson('GET', '/api/pipeline/stats', res);
    }
    if (pathname === '/api/pipeline' && method === 'GET') {
      const stage = typeof query.stage === 'string' ? query.stage : '';
      return this._proxyJson('GET', '/api/pipeline' + (stage ? '?stage=' + encodeURIComponent(stage) : ''), res);
    }
    if (pathname === '/api/assets/3d' && method === 'GET') {
      return this._proxyJson('GET', '/api/assets/3d', res);
    }
    if (pathname === '/api/assets' && method === 'GET') {
      return this._proxyJson('GET', '/api/assets', res);
    }

    if (pathname === '/api/agents' && method === 'GET') {
      return this._json(res, 200, this._monitor.getAgents());
    }

    const logsMatch = pathname.match(/^\/api\/agents\/(\d+)\/logs$/);
    if (logsMatch && method === 'GET') {
      return this._json(res, 200, this._monitor.getAgentLogs(parseInt(logsMatch[1], 10)));
    }

    // POST /api/agents/:pid/input — type text into that agent's terminal
    const inputMatch = pathname.match(/^\/api\/agents\/(\d+)\/input$/);
    if (inputMatch && method === 'POST') {
      const pid = parseInt(inputMatch[1], 10);
      return this._readBody(req, res, async (body) => {
        const text = body.text;
        if (!text || typeof text !== 'string' || !text.trim()) {
          return this._json(res, 400, { ok: false, error: 'Text is required' });
        }
        const agent = this._monitor.getAgentByPid(pid);
        if (!agent) return this._json(res, 404, { ok: false, error: 'Agent not found' });
        const consolePid = agent.parentPid || pid; // Claude Code runs as a child of the terminal
        console.log(`[MobileInput] Injecting into PID ${consolePid} (agent PID ${pid})`);
        try {
          const result = await this._injector.sendInputToProcess(consolePid, text.trim().slice(0, 4000));
          if (!result.ok) console.log(`[MobileInput] Failed: ${result.error}`);
          this._json(res, result.ok ? 200 : 500, result);
        } catch (err) {
          this._json(res, 500, { ok: false, error: err.message });
        }
      });
    }

    // Tasks — TaskManager returns { ok, task?, error? }
    if (pathname === '/api/tasks' && method === 'GET') {
      return this._json(res, 200, this._taskManager.getAll());
    }
    if (pathname === '/api/tasks' && method === 'POST') {
      return this._readBody(req, res, (body) => {
        const result = this._taskManager.create(body);
        this._json(res, result && result.ok ? 201 : 400, result);
      });
    }
    const taskMatch = pathname.match(/^\/api\/tasks\/([a-f0-9-]+)$/i);
    if (taskMatch && method === 'PUT') {
      return this._readBody(req, res, (body) => {
        const result = this._taskManager.update(taskMatch[1], body);
        this._json(res, result && result.ok ? 200 : 404, result || { ok: false, error: 'Task not found' });
      });
    }
    if (taskMatch && method === 'DELETE') {
      const result = this._taskManager.delete(taskMatch[1]);
      return this._json(res, result && result.ok ? 200 : 404, result || { ok: false, error: 'Task not found' });
    }

    // GET /api/events — SSE stream of agent updates
    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', agents: this._monitor.getAgents() })}\n\n`);
      this._sseClients.set(res, token);
      req.on('close', () => this._sseClients.delete(res));
      return;
    }

    this._json(res, 404, { error: 'Not found' });
  }

  _subscribeEvents() {
    const onUpdate = (data) => {
      const msg = `event: agents-updated\ndata: ${JSON.stringify(data)}\n\n`;
      for (const client of this._sseClients.keys()) {
        try { client.write(msg); } catch {}
      }
    };
    this._monitor.on('agents-updated', onUpdate);
    this._eventCleanups.push(() => this._monitor.removeListener('agents-updated', onUpdate));
  }

  // Keep streams alive, and drop phones whose token was regenerated.
  _sseHeartbeat() {
    for (const [client, token] of this._sseClients) {
      if (!this._tokenStore.validate(token)) {
        try { client.end(); } catch {}
        this._sseClients.delete(client);
        continue;
      }
      try { client.write(': ping\n\n'); } catch {}
    }
  }

  _json(res, status, data) {
    if (res.headersSent) { res.end(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  _readBody(req, res, callback) {
    let body = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooBig) return;
      body += chunk;
      if (body.length > MAX_BODY) { tooBig = true; this._json(res, 413, { error: 'Request too large' }); req.destroy(); }
    });
    req.on('end', () => {
      if (tooBig) return;
      let parsed;
      try { parsed = body ? JSON.parse(body) : {}; }
      catch { return this._json(res, 400, { error: 'Invalid JSON' }); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return this._json(res, 400, { error: 'Expected a JSON object' });
      }
      new Promise((resolve) => resolve(callback(parsed))).catch((err) => this._json(res, 500, { error: err.message }));
    });
  }
}

module.exports = MobileServer;
