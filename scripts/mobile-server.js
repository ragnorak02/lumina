/**
 * mobile-server.js — HTTP + SSE server for mobile phone access to Claude Count.
 * Runs on port 7700, separate from the main Lumina server (3001).
 * Zero npm dependencies — raw http module + SSE (no WebSocket, no Express).
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const url = require('node:url');

class MobileServer {
  constructor(claudeMonitor, taskManager, tokenStore, inputInjector) {
    this._monitor = claudeMonitor;
    this._taskManager = taskManager;
    this._tokenStore = tokenStore;
    this._injector = inputInjector;
    this._server = null;
    this._sseClients = new Set();
    this._eventCleanups = [];
    this._port = 7700;
  }

  start(port = 7700) {
    if (this._server) return;
    this._port = port;

    this._server = http.createServer((req, res) => this._handleRequest(req, res));
    this._server.listen(port, '0.0.0.0', () => {
      console.log(`[MobileServer] Listening on 0.0.0.0:${port}`);
    });
    this._server.on('error', (err) => {
      console.error('[MobileServer] Error:', err.message);
    });

    this._subscribeEvents();
  }

  stop() {
    for (const cleanup of this._eventCleanups) cleanup();
    this._eventCleanups = [];
    for (const client of this._sseClients) {
      try { client.end(); } catch {}
    }
    this._sseClients.clear();
    if (this._server) {
      this._server.close();
      this._server = null;
    }
    console.log('[MobileServer] Stopped');
  }

  getStatus() {
    return {
      running: !!this._server,
      port: this._port,
      lanUrl: this._getLanUrl(),
      connectedClients: this._sseClients.size,
    };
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

  _handleRequest(req, res) {
    const parsed = url.parse(req.url, true);
    const pathname = parsed.pathname;
    const method = req.method;

    // CORS for mobile browsers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    // Static files (no auth needed for the mobile UI itself)
    if (pathname === '/' || pathname === '/index.html') {
      return this._serveFile(res, path.join(__dirname, '..', 'mobile', 'index.html'), 'text/html');
    }
    if (pathname === '/mobile.css') {
      return this._serveFile(res, path.join(__dirname, '..', 'mobile', 'mobile.css'), 'text/css');
    }
    if (pathname === '/mobile.js') {
      return this._serveFile(res, path.join(__dirname, '..', 'mobile', 'mobile.js'), 'application/javascript');
    }

    // All /api routes require auth
    if (pathname.startsWith('/api/')) {
      const authHeader = req.headers.authorization || '';
      const tokenFromHeader = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      const tokenFromQuery = parsed.query.token || '';
      const token = tokenFromHeader || tokenFromQuery;

      if (!this._tokenStore.validate(token)) {
        return this._json(res, 401, { error: 'Unauthorized' });
      }

      return this._handleApi(req, res, pathname, method, parsed.query);
    }

    this._json(res, 404, { error: 'Not found' });
  }

  _handleApi(req, res, pathname, method, query) {
    // GET /api/agents
    if (pathname === '/api/agents' && method === 'GET') {
      return this._json(res, 200, this._monitor.getAgents());
    }

    // GET /api/agents/:pid/logs
    const logsMatch = pathname.match(/^\/api\/agents\/(\d+)\/logs$/);
    if (logsMatch && method === 'GET') {
      const pid = parseInt(logsMatch[1], 10);
      return this._json(res, 200, this._monitor.getAgentLogs(pid));
    }

    // POST /api/agents/:pid/input
    const inputMatch = pathname.match(/^\/api\/agents\/(\d+)\/input$/);
    if (inputMatch && method === 'POST') {
      const pid = parseInt(inputMatch[1], 10);
      return this._readBody(req, async (body) => {
        const text = body.text;
        if (!text || typeof text !== 'string' || !text.trim()) {
          return this._json(res, 400, { ok: false, error: 'Text is required' });
        }
        const result = await this._injector.sendInputToProcess(pid, text.trim());
        this._json(res, result.ok ? 200 : 500, result);
      });
    }

    // GET /api/tasks
    if (pathname === '/api/tasks' && method === 'GET') {
      return this._json(res, 200, this._taskManager.getAll());
    }

    // GET /api/events (SSE)
    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', agents: this._monitor.getAgents() })}\n\n`);
      this._sseClients.add(res);
      req.on('close', () => this._sseClients.delete(res));
      return;
    }

    this._json(res, 404, { error: 'Not found' });
  }

  _subscribeEvents() {
    const onUpdate = (data) => {
      const msg = `event: agents-updated\ndata: ${JSON.stringify(data)}\n\n`;
      for (const client of this._sseClients) {
        try { client.write(msg); } catch {}
      }
    };
    this._monitor.on('agents-updated', onUpdate);
    this._eventCleanups.push(() => this._monitor.removeListener('agents-updated', onUpdate));
  }

  _json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  _serveFile(res, filePath, contentType) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('File not found');
    }
  }

  _readBody(req, callback) {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try { callback(JSON.parse(body)); }
      catch { callback({}); }
    });
  }
}

module.exports = MobileServer;
