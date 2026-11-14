/* ============================================================
   server/routes/projects.js — Workspace projects (A1 contract)

   GET  /api/projects                     { scannedAt, projects }
   GET  /api/projects/:id                 Project
   GET  /api/projects/:id/status          { running, pid, portOpen, url }
   POST /api/projects/:id/<action>        run|stop|claude|vscode|terminal|folder|open-url
   POST /api/projects/:id/settings        { pinned?, hidden?, name?, icon?, color?, run?, url? }
   GET  /p/:id/<path>                     static web projects
   GET  /api/games                        replaces the built-in (async + cached)
   POST /api/tests/*                      (observed only: invalidates the games cache)
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const http = require('http');
const { execFile, spawn } = require('child_process');
const { ProjectScanner } = require('../../scanners/project_scanner');

let scanner = null;
function getScanner(ctx) {
    if (!scanner) {
        scanner = new ProjectScanner({ baseDir: ctx.BASE_DIR, gamesDir: ctx.GAMES_DIR, settings: ctx.settings });
    }
    return scanner;
}

/* Processes Lumina started this session: id -> { at, pid?, port? } */
const started = new Map();

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

function readJsonBody(req, ctx, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let raw = '';
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) { reject(new HttpError(413, 'Body too large')); req.destroy(); return; }
            raw += chunk;
        });
        req.on('end', () => {
            if (!raw.trim()) return resolve({});
            try {
                const v = JSON.parse(raw);
                resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
            } catch { reject(new HttpError(400, 'Invalid JSON body')); }
        });
        req.on('error', reject);
    });
}

/** TCP connect check on localhost (IPv4, then IPv6). */
function portOpen(port, timeoutMs = 400) {
    const tryHost = (host) => new Promise((resolve) => {
        const sock = net.connect({ host, port });
        const done = (ok) => { sock.destroy(); resolve(ok); };
        sock.setTimeout(timeoutMs, () => done(false));
        sock.once('connect', () => done(true));
        sock.once('error', () => done(false));
    });
    return tryHost('127.0.0.1').then((ok) => ok || tryHost('::1'));
}

/** Call one of the server's own built-in routes (e.g. /launch/:id). */
function selfRequest(ctx, pathname) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: ctx.PORT, path: pathname, timeout: 8000 }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                let data = null;
                try { data = JSON.parse(body); } catch { /* not json */ }
                resolve({ status: res.statusCode, data });
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

function pidAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
}

/** PIDs listening on a TCP port (netstat, no shell). */
function listeningPids(port) {
    return new Promise((resolve) => {
        execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
            const pids = new Set();
            if (!err) {
                for (const line of String(out).split(/\r?\n/)) {
                    const m = line.trim().split(/\s+/);
                    if (m.length >= 5 && /LISTEN/i.test(m[3]) && m[1].endsWith(':' + port)) pids.add(Number(m[4]));
                }
            }
            resolve([...pids].filter((p) => p > 0 && p !== process.pid));
        });
    });
}

function killTree(pid) {
    return new Promise((resolve) => {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, (err) => resolve(!err));
    });
}

function absoluteUrl(ctx, url) {
    if (!url) return null;
    return url.startsWith('/') ? 'http://localhost:' + ctx.PORT + url : url;
}

/* ---------------- settings patch validation ---------------- */
const COLOR_KEYS = /^(blue|teal|green|gold|orange|red|purple|slate)$/;
const ICON_RE = /^[a-z][a-z0-9-]{0,31}$/;
const COMMAND_RE = /^[A-Za-z0-9 ._:\-=/\\@]+$/;

function validateSettingsPatch(body) {
    const patch = {};
    const check = (key, ok, msg) => {
        if (!(key in body)) return;
        const v = body[key];
        if (v === null) { patch[key] = null; return; }
        if (!ok(v)) throw new HttpError(400, msg);
        patch[key] = typeof v === 'string' ? v.trim() : v;
    };
    check('pinned', (v) => typeof v === 'boolean', 'pinned must be true/false');
    check('hidden', (v) => typeof v === 'boolean', 'hidden must be true/false');
    check('name', (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 80, 'name must be 1-80 characters');
    check('icon', (v) => typeof v === 'string' && ICON_RE.test(v), 'icon must be a Lumina icon name');
    check('color', (v) => typeof v === 'string' && (COLOR_KEYS.test(v) || /^#[0-9a-f]{3,8}$/i.test(v)), 'color must be a palette key or #hex');
    check('url', (v) => typeof v === 'string' && /^https?:\/\/[^\s]+$/i.test(v) && v.length <= 500, 'url must be http(s)');
    if ('run' in body) {
        const v = body.run;
        if (v === null) patch.run = null;
        else if (typeof v === 'string') {
            if (!COMMAND_RE.test(v) || v.length > 200) throw new HttpError(400, 'run command contains unsupported characters');
            patch.run = v.trim();
        } else if (v && typeof v === 'object') {
            const run = {};
            if (v.kind !== undefined) {
                if (!/^(npm|electron|static|godot|html)$/.test(v.kind)) throw new HttpError(400, 'run.kind is invalid');
                run.kind = v.kind;
            }
            if (v.command !== undefined && v.command !== null) {
                if (typeof v.command !== 'string' || !COMMAND_RE.test(v.command)) throw new HttpError(400, 'run.command contains unsupported characters');
                run.command = v.command.trim();
            }
            if (v.url !== undefined && v.url !== null) {
                if (typeof v.url !== 'string' || !/^(https?:\/\/|\/p\/)[^\s]+$/i.test(v.url)) throw new HttpError(400, 'run.url must be http(s)');
                run.url = v.url;
            }
            if (v.port !== undefined && v.port !== null) {
                const port = Number(v.port);
                if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'run.port is invalid');
                run.port = port;
            }
            patch.run = run;
        } else {
            throw new HttpError(400, 'run must be a command string, an object or null');
        }
    }
    if (Object.keys(patch).length === 0) throw new HttpError(400, 'Nothing to update');
    return patch;
}

/* ---------------- actions ---------------- */

async function runProject(ctx, sc, p, entry) {
    if (!p.canRun) throw new HttpError(400, p.name + " can't be run from Lumina");
    const run = p.run;
    if (run.kind === 'godot') {
        if (p.gameId) {
            const r = await selfRequest(ctx, '/launch/' + encodeURIComponent(p.gameId));
            if (r.status === 200 && r.data && !r.data.error) return Object.assign({ ok: true }, r.data);
            if (r.status !== 404) throw new HttpError(r.status || 500, (r.data && r.data.error) || 'Launch failed');
        }
        // Not a known /launch game (e.g. a Godot project outside lumina/games)
        const exe = ctx.settings.get().godotExe;
        const dir = entry.godotDir || entry.dir;
        try { await fsp.access(exe); } catch { throw new HttpError(500, 'Godot executable not found: ' + exe); }
        const child = spawn(exe, ['--path', dir], { detached: true, stdio: 'ignore', windowsHide: false });
        child.on('error', (err) => console.error('[PROJECTS] godot launch failed:', err.message));
        child.unref();
        started.set(p.id, { at: Date.now(), pid: child.pid });
        return { ok: true, status: 'launched', type: 'godot', pid: child.pid };
    }
    if (run.kind === 'html' || run.kind === 'static') {
        const url = absoluteUrl(ctx, run.url);
        if (!url) throw new HttpError(400, 'No entry file to open');
        ctx.launch.openUrl(url);
        return { ok: true, url };
    }
    if (run.kind === 'npm' || run.kind === 'electron') {
        if (!run.command) throw new HttpError(400, 'No run command configured');
        if (run.port && await portOpen(run.port)) {
            return { ok: true, alreadyRunning: true, url: run.url, port: run.port };
        }
        await ctx.launch.runInTerminal(p.path, run.command, { title: p.name });
        started.set(p.id, { at: Date.now(), port: run.port || null });
        return { ok: true, command: run.command, url: run.url || null, port: run.port || null };
    }
    throw new HttpError(400, 'Unsupported run kind');
}

async function stopProject(ctx, p) {
    const rec = started.get(p.id);
    if (p.run.kind === 'godot' && p.gameId && !(rec && rec.pid)) {
        const r = await selfRequest(ctx, '/close-game/' + encodeURIComponent(p.gameId));
        return Object.assign({ ok: true }, r.data || {});
    }
    if (rec && rec.pid && pidAlive(rec.pid)) {
        const killed = await killTree(rec.pid);
        started.delete(p.id);
        return { ok: killed, pid: rec.pid };
    }
    if (p.run.port && p.run.port !== ctx.PORT) {
        const pids = await listeningPids(p.run.port);
        if (pids.length === 0) { started.delete(p.id); return { ok: true, wasRunning: false }; }
        const results = await Promise.all(pids.map(killTree));
        started.delete(p.id);
        return { ok: results.every(Boolean), pids };
    }
    throw new HttpError(409, 'Lumina cannot stop ' + p.name + ' — close its window instead');
}

async function projectStatus(ctx, p) {
    const rec = started.get(p.id);
    let pid = rec && rec.pid && pidAlive(rec.pid) ? rec.pid : null;
    let running = !!pid;
    if (p.run.kind === 'godot' && p.gameId && !pid) {
        try {
            const r = await selfRequest(ctx, '/api/running');
            const g = r.data && r.data[p.gameId];
            if (g) { running = true; pid = g.pid || null; }
        } catch { /* ignore */ }
    }
    const isOpen = p.run.port ? await portOpen(p.run.port) : false;
    return { running: running || isOpen, pid, portOpen: isOpen, url: absoluteUrl(ctx, p.run.url) };
}

/* ---------------- static serving: /p/:id/<path> ---------------- */

async function serveStatic(req, res, url, ctx, sc) {
    const m = url.pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
    if (!m) return false;
    let id;
    let segments;
    try {
        id = decodeURIComponent(m[1]).toLowerCase();
        segments = (m[2] || '/').split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
        ctx.jsonResponse(res, 400, { error: 'Bad path' });
        return true;
    }
    const p = await sc.getProject(id);
    if (!p || !p.entry || !(p.run.kind === 'html' || p.run.kind === 'static')) {
        ctx.jsonResponse(res, 404, { error: 'No static project: ' + id });
        return true;
    }
    if (segments.some((s) => s.startsWith('.') || s.includes('\\') || s.includes('\0'))) {
        ctx.jsonResponse(res, 403, { error: 'Forbidden' });
        return true;
    }
    const entryUrl = '/p/' + encodeURIComponent(p.id) + '/' + p.entry.split('/').map(encodeURIComponent).join('/');
    if (segments.length === 0) {
        res.writeHead(302, { Location: entryUrl });
        res.end();
        return true;
    }
    let target = ctx.resolveInside(p.path, segments.join('/'));
    if (!target) { ctx.jsonResponse(res, 403, { error: 'Forbidden' }); return true; }

    let st = null;
    try { st = await fsp.stat(target); } catch { /* missing */ }
    if (st && st.isDirectory()) {
        if (!url.pathname.endsWith('/')) {
            res.writeHead(301, { Location: url.pathname + '/' + url.search });
            res.end();
            return true;
        }
        const idx = path.join(target, 'index.html');
        try {
            const s2 = await fsp.stat(idx);
            if (s2.isFile()) { target = idx; st = s2; }
        } catch {
            res.writeHead(302, { Location: entryUrl });
            res.end();
            return true;
        }
    }
    if (!st || !st.isFile()) { ctx.jsonResponse(res, 404, { error: 'Not found' }); return true; }

    // Symlinks must not lead outside the project folder
    try {
        const real = await fsp.realpath(target);
        const realRoot = await fsp.realpath(p.path);
        if (!ctx.resolveInside(realRoot, real)) { ctx.jsonResponse(res, 403, { error: 'Forbidden' }); return true; }
    } catch { ctx.jsonResponse(res, 404, { error: 'Not found' }); return true; }

    const type = ctx.MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
        'Content-Type': type + (/^(text\/|application\/(javascript|json|manifest))/.test(type) ? '; charset=utf-8' : ''),
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
    return true;
}

/* ---------------- module ---------------- */

const ACTIONS = new Set(['run', 'stop', 'claude', 'vscode', 'terminal', 'folder', 'open-url']);

module.exports = {
    // Shared project scanner (used by server/routes/claude-history.js to name sessions)
    getScanner,

    init(ctx) {
        getScanner(ctx).start();
    },

    async handle(req, res, url, ctx) {
        const pathname = url.pathname;
        const method = req.method;

        // Test runs change test_results.json: refresh games once they finish
        if (method === 'POST' && pathname.startsWith('/api/tests/')) {
            const sc = getScanner(ctx);
            res.on('finish', () => sc.invalidate({ projects: false, games: true, awaitGames: true }));
            return false;
        }

        if (pathname === '/api/games' && method === 'GET') {
            const games = await getScanner(ctx).getGames({ force: url.searchParams.get('refresh') === '1' });
            ctx.jsonResponse(res, 200, games);
            return true;
        }

        if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/p/')) {
            return serveStatic(req, res, url, ctx, getScanner(ctx));
        }

        if (!pathname.startsWith('/api/projects')) return false;
        const sc = getScanner(ctx);

        try {
            if (pathname === '/api/projects' && method === 'GET') {
                ctx.jsonResponse(res, 200, await sc.getProjects({ force: url.searchParams.get('refresh') === '1' }));
                return true;
            }
            if (pathname === '/api/projects/rescan' && method === 'POST') {
                ctx.jsonResponse(res, 200, await sc.getProjects({ force: true }));
                sc.invalidate({ projects: false, games: true });
                return true;
            }

            const m = pathname.match(/^\/api\/projects\/([a-z0-9-]+)(?:\/([a-z-]+))?$/);
            if (!m) return false;
            const id = m[1];
            const action = m[2] || null;
            const entry = await sc.getEntry(id);
            if (!entry) throw new HttpError(404, 'Unknown project: ' + id);
            const p = sc.toProject(entry);

            if (!action && method === 'GET') { ctx.jsonResponse(res, 200, p); return true; }
            if (action === 'status' && method === 'GET') { ctx.jsonResponse(res, 200, await projectStatus(ctx, p)); return true; }
            if (method !== 'POST') return false;

            if (action === 'settings') {
                const patch = validateSettingsPatch(await readJsonBody(req, ctx));
                const current = ctx.settings.updateProject(id, patch);
                if (Object.keys(current).length === 0) {
                    // all overrides removed: drop the empty entry
                    const all = ctx.settings.get().projects || {};
                    delete all[id];
                    ctx.settings.save();
                }
                ctx.jsonResponse(res, 200, sc.toProject(entry));
                return true;
            }
            if (!ACTIONS.has(action)) return false;
            await readJsonBody(req, ctx).catch(() => ({}));

            let result;
            switch (action) {
                case 'run': result = await runProject(ctx, sc, p, entry); break;
                case 'stop': result = await stopProject(ctx, p); break;
                case 'claude':
                    await ctx.launch.openClaude(p.path, { skipPermissions: !!(ctx.settings.get().claude || {}).skipPermissions, title: p.name });
                    result = { ok: true };
                    break;
                case 'vscode': await ctx.launch.openVSCode(p.path); result = { ok: true }; break;
                case 'terminal': await ctx.launch.openTerminal(p.path, { title: p.name }); result = { ok: true }; break;
                case 'folder': ctx.launch.openInExplorer(p.path); result = { ok: true }; break;
                case 'open-url': {
                    const target = absoluteUrl(ctx, p.run.url);
                    if (!target) throw new HttpError(400, p.name + ' has no URL');
                    ctx.launch.openUrl(target);
                    result = { ok: true, url: target };
                    break;
                }
                default: return false;
            }
            ctx.jsonResponse(res, 200, result);
            return true;
        } catch (err) {
            if (res.headersSent) return true;
            ctx.jsonResponse(res, err.status || 500, { error: err.message || 'Request failed' });
            return true;
        }
    },

    // exposed for other modules / tests
    _scanner: () => scanner
};
