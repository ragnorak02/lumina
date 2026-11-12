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
    if (pathname === '/lumina-crystal.ico') {
      return this._serveFile(res, path.join(__dirname, '..', 'lumina-crystal.ico'), 'image/x-icon');
    }

    // Proxy file requests to main server (for thumbnails, previews)
    if (pathname === '/api/file') {
      const filePath = parsed.query.path;
      if (!filePath) { this._json(res, 400, { error: 'path required' }); return; }
      this._proxyFile('/api/file?path=' + encodeURIComponent(filePath), res);
      return;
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

  _proxyGet(mainPath, res, transform) {
    const opts = { hostname: '127.0.0.1', port: Number(process.env.LUMINA_PORT) || 3001, path: mainPath, method: 'GET', timeout: 5000 };
    const proxyReq = http.request(opts, (proxyRes) => {
      let body = '';
      proxyRes.on('data', c => body += c);
      proxyRes.on('end', () => {
        try {
          let data = JSON.parse(body);
          if (transform) data = transform(data);
          this._json(res, 200, data);
        } catch { this._json(res, 502, { error: 'Invalid response from main server' }); }
      });
    });
    proxyReq.on('error', () => this._json(res, 502, { error: 'Main server unreachable' }));
    proxyReq.on('timeout', () => { proxyReq.destroy(); this._json(res, 504, { error: 'Main server timeout' }); });
    proxyReq.end();
  }

  _proxyFile(mainPath, res) {
    const opts = { hostname: '127.0.0.1', port: Number(process.env.LUMINA_PORT) || 3001, path: mainPath, method: 'GET', timeout: 10000 };
    const proxyReq = http.request(opts, (proxyRes) => {
      res.writeHead(proxyRes.statusCode, {
        'Content-Type': proxyRes.headers['content-type'] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=300',
      });
      proxyRes.pipe(res);
    });
    proxyReq.on('error', () => { res.writeHead(502); res.end(); });
    proxyReq.on('timeout', () => { proxyReq.destroy(); res.writeHead(504); res.end(); });
    proxyReq.end();
  }

  _proxyPost(mainPath, res) {
    const opts = { hostname: '127.0.0.1', port: Number(process.env.LUMINA_PORT) || 3001, path: mainPath, method: 'POST', timeout: 5000 };
    const proxyReq = http.request(opts, (proxyRes) => {
      let body = '';
      proxyRes.on('data', c => body += c);
      proxyRes.on('end', () => {
        try { this._json(res, proxyRes.statusCode, JSON.parse(body)); }
        catch { this._json(res, 502, { error: 'Invalid response from main server' }); }
      });
    });
    proxyReq.on('error', () => this._json(res, 502, { error: 'Main server unreachable' }));
    proxyReq.on('timeout', () => { proxyReq.destroy(); this._json(res, 504, { error: 'Main server timeout' }); });
    proxyReq.end();
  }

  _handleApi(req, res, pathname, method, query) {
    // GET /api/games — Proxy to main server with slim transform
    if (pathname === '/api/games' && method === 'GET') {
      return this._proxyGet('/api/games', res, (games) => {
        if (!Array.isArray(games)) return games;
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

    // POST /api/games/:id/launch-claude — Proxy to main server
    const launchMatch = pathname.match(/^\/api\/games\/([a-z0-9_-]+)\/launch-claude$/i);
    if (launchMatch && method === 'POST') {
      return this._proxyPost('/api/claude/' + launchMatch[1], res);
    }

    // GET /api/pipeline/stats — Proxy to main server
    if (pathname === '/api/pipeline/stats' && method === 'GET') {
      return this._proxyGet('/api/pipeline/stats', res);
    }

    // GET /api/pipeline — Proxy to main server
    if (pathname === '/api/pipeline' && method === 'GET') {
      const qs = query.stage ? '?stage=' + encodeURIComponent(query.stage) : '';
      return this._proxyGet('/api/pipeline' + qs, res);
    }

    // GET /api/assets/3d — Proxy to main server
    if (pathname === '/api/assets/3d' && method === 'GET') {
      return this._proxyGet('/api/assets/3d', res);
    }

    // GET /api/assets — Proxy to main server (catalog)
    if (pathname === '/api/assets' && method === 'GET') {
      return this._proxyGet('/api/assets', res);
    }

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
        // Resolve console PID: Claude Code runs as child of terminal
        const agent = this._monitor.getAgentByPid(pid);
        const consolePid = agent ? (agent.parentPid || pid) : pid;
        console.log(`[MobileInput] Injecting into PID ${consolePid} (agent PID ${pid})`);
        const result = await this._injector.sendInputToProcess(consolePid, text.trim());
        if (!result.ok) console.log(`[MobileInput] Failed: ${result.error}`);
        this._json(res, result.ok ? 200 : 500, result);
      });
    }

    // GET /api/tasks
    if (pathname === '/api/tasks' && method === 'GET') {
      return this._json(res, 200, this._taskManager.getAll());
    }

    // POST /api/tasks — Create task
    if (pathname === '/api/tasks' && method === 'POST') {
      return this._readBody(req, (body) => {
        const task = this._taskManager.create(body);
        this._json(res, 201, task);
      });
    }

    // PUT /api/tasks/:id — Update task
    const taskUpdateMatch = pathname.match(/^\/api\/tasks\/([a-z0-9-]+)$/i);
    if (taskUpdateMatch && method === 'PUT') {
      return this._readBody(req, (body) => {
        const task = this._taskManager.update(taskUpdateMatch[1], body);
        this._json(res, task ? 200 : 404, task || { error: 'Not found' });
      });
    }

    // DELETE /api/tasks/:id — Delete task
    const taskDeleteMatch = pathname.match(/^\/api\/tasks\/([a-z0-9-]+)$/i);
    if (taskDeleteMatch && method === 'DELETE') {
      const ok = this._taskManager.delete(taskDeleteMatch[1]);
      return this._json(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Not found' });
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
