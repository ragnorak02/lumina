/* ============================================================
   server/routes/claude-terminal.js — live Claude terminals inside Lumina

     GET    /api/claude/terminals                 { available, error, terminals[] }
     POST   /api/claude/terminals                 start one; body (one of):
              { project: id }                       new session in a project folder
              { target: 'lumina' }                  new session in Lumina itself
              { resume: sid }                       continue a past (not running) session
              { move: pid }                         end the outside-window process of a running
                                                    session, then continue it here
            + optional { cols, rows }             -> { ok, terminal }
     POST   /api/claude/terminals/:id/kill        end the process
     POST   /api/claude/terminals/:id/popout      end it here, reopen `claude --resume` in a window
     DELETE /api/claude/terminals/:id             forget an ended terminal
     WS     /api/claude/terminals/:id/ws          live I/O
              server -> { t:'replay', d, cols, rows, running, code } once, then
                        { t:'o', d } output, { t:'x', code } process ended
              client -> { t:'i', d } input, { t:'r', cols, rows } resize

   Only same-origin pages may use these (Host + Origin checked; POSTs must be
   JSON) — a terminal is a remote shell, so cross-site requests are refused.
   Lib: server/lib/pty-sessions.js; processes start in server/lib/launch.js.
   ============================================================ */
'use strict';

const path = require('path');
const { execFile } = require('child_process');
const terms = require('../lib/pty-sessions');

const ID_RE = /^t[0-9a-f]{10}$/;
let wss = null;
let wsLoadError = null;

/* ---- Same-origin guard ---- */
function allowedHosts(ctx) { return new Set([`127.0.0.1:${ctx.PORT}`, `localhost:${ctx.PORT}`]); }
function sameOrigin(req, ctx, { requireOrigin = false } = {}) {
    const hosts = allowedHosts(ctx);
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) return false;   // DNS rebinding
    const origin = req.headers.origin;
    if (!origin) return !requireOrigin;
    try {
        const u = new URL(origin);
        return u.protocol === 'http:' && hosts.has(u.host.toLowerCase());
    } catch { return false; }
}
function isJson(req) { return /^application\/json\b/i.test(String(req.headers['content-type'] || '')); }

/* ---- Helpers ---- */
function settingsOf(ctx) { return (ctx.settings && ctx.settings.get()) || {}; }
function skipPermissions(ctx) { const s = settingsOf(ctx); return !!(s.claude && s.claude.skipPermissions); }

function readJson(req, ctx) {
    return new Promise((resolve) => ctx.readBody(req, (raw) => {
        if (raw.length > 64 * 1024) return resolve({});
        try { const v = JSON.parse(raw || '{}'); resolve(v && typeof v === 'object' ? v : {}); } catch { resolve({}); }
    }));
}

class HttpError extends Error { constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; } }

/** The session id claude-monitor bound to a terminal's process (when known). */
function withAgent(ctx, t) {
    const j = t.toJSON();
    const a = ctx.claudeMonitor && ctx.claudeMonitor.getAgentByPid(t.pid);
    if (a && a.sessionId && !j.sessionId) j.sessionId = a.sessionId;
    if (a && a.sessionId && t.sessionId !== a.sessionId) t.sessionId = a.sessionId; // remember for Pop out after exit
    j.agentPid = a ? a.pid : null;
    return j;
}

/** Process ids from this server up to the root (Win32_Process parent chain). */
function selfAncestry() {
    return new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-NoLogo', '-Command',
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }'],
        { timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
            const parent = new Map();
            String(stdout || '').split(/\r?\n/).forEach(l => { const m = l.match(/^(\d+),(\d+)$/); if (m) parent.set(+m[1], +m[2]); });
            const chain = new Set();
            let cur = process.pid;
            for (let i = 0; i < 64 && cur && !chain.has(cur); i++) { chain.add(cur); cur = parent.get(cur); }
            resolve({ chain, ok: !err && parent.size > 0 });
        });
    });
}

function historyRoute() { return require('./claude-history'); }

async function checkCwd(ctx, cwd) { return historyRoute().checkCwd(ctx, cwd); }

async function projectDir(ctx, id) {
    const projectsRoute = require('./projects');
    const sc = projectsRoute.getScanner(ctx);
    const entry = await sc.getEntry(String(id));
    if (!entry) throw new HttpError(404, 'Unknown project: ' + id);
    const p = sc.toProject(entry);
    return { dir: p.path, title: p.name || p.id };
}

function spawn(ctx, dir, info, body) {
    const pty = ctx.launch.spawnClaudePty(dir, { resume: info.sessionId || null, skipPermissions: skipPermissions(ctx), cols: body.cols, rows: body.rows });
    const t = terms.add(pty, { cwd: path.resolve(dir), title: info.title, kind: info.kind, sessionId: info.sessionId || null });
    // Let the session monitor pick the new process up now instead of on its next poll
    if (ctx.claudeMonitor) setTimeout(() => ctx.claudeMonitor.refresh().catch(() => {}), 1500).unref?.();
    return t;
}

async function startTerminal(ctx, body) {
    const status = ctx.launch.ptyStatus();
    if (!status.available) throw new HttpError(501, 'Live terminals are not available: ' + status.error);

    if (body.move !== undefined) {
        const pid = Number(body.move);
        if (!Number.isInteger(pid) || pid <= 0) throw new HttpError(400, 'Invalid process id.');
        if (terms.byPid(pid)) throw new HttpError(409, 'This session already runs inside Lumina.');
        const mon = ctx.claudeMonitor;
        const a = mon && mon.getAgentByPid(pid);
        if (!a || a.status === 'terminated') throw new HttpError(404, 'That Claude session is not running any more.');
        const sid = a.sessionId || (a.sessionFile ? path.basename(a.sessionFile, '.jsonl') : null);
        if (!sid || !ctx.launch.RESUME_SID_RE.test(sid)) throw new HttpError(409, 'Lumina has not matched this session to its conversation yet. Wait for its first reply and try again.');
        let rawCwd = a.cwd;
        if (!rawCwd) { try { const row = await historyRoute().getHistory(ctx).get(sid); rawCwd = row && row.cwd; } catch { /* none */ } }
        const cwd = await checkCwd(ctx, rawCwd);
        // Never end the process tree Lumina itself runs in
        const anc = await selfAncestry();
        if (!anc.ok) throw new HttpError(500, 'Could not check the process tree, so nothing was ended.');
        if (anc.chain.has(pid) || (a.claudePid && anc.chain.has(a.claudePid))) throw new HttpError(409, 'Lumina itself was started from this Claude window, so it cannot end it.');
        const killed = await mon.killAgent(pid);
        if (!killed || killed.ok === false) throw new HttpError(500, 'Could not end the outside process' + (killed && killed.error ? ': ' + killed.error : '.'));
        await new Promise(r => setTimeout(r, 600)); // let the old process release its files
        const name = path.basename(cwd);
        return spawn(ctx, cwd, { kind: 'move', sessionId: sid, title: name }, body);
    }

    if (body.resume !== undefined) {
        const sid = String(body.resume);
        if (!ctx.launch.RESUME_SID_RE.test(sid)) throw new HttpError(400, 'Invalid session id.');
        const row = await historyRoute().getHistory(ctx).get(sid);
        if (!row) throw new HttpError(404, 'No Claude session with this id was found.');
        if (row.live) {
            const t = terms.byPid(row.live);
            if (t) throw new HttpError(409, 'This session already runs inside Lumina.', { live: row.live, terminal: t.id });
            throw new HttpError(409, 'This session is still running in another window (process ' + row.live + ').', { live: row.live });
        }
        if (!row.cwd) throw new HttpError(400, 'This session has no working folder recorded, so it cannot be resumed here.');
        const cwd = await checkCwd(ctx, row.cwd);
        return spawn(ctx, cwd, { kind: 'resume', sessionId: sid, title: row.projectName || row.project || path.basename(cwd) }, body);
    }

    if (body.project !== undefined) {
        if (!/^[a-z0-9-]{1,80}$/i.test(String(body.project))) throw new HttpError(400, 'Invalid project id.');
        const p = await projectDir(ctx, body.project);
        return spawn(ctx, p.dir, { kind: 'new', title: p.title }, body);
    }

    if (body.target === 'lumina') return spawn(ctx, ctx.BASE_DIR, { kind: 'new', title: 'Lumina' }, body);

    throw new HttpError(400, 'Say what to start: project, target, resume or move.');
}

/* ---- WebSocket ---- */
function setupWs(ctx) {
    if (wss || wsLoadError || !ctx.server) return;
    let WebSocketServer;
    try { ({ WebSocketServer } = require('ws')); }
    catch (err) { wsLoadError = err; console.error('[TERM] ws did not load:', err.message); return; }
    wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
    ctx.server.on('upgrade', (req, socket, head) => {
        const m = String(req.url || '').match(/^\/api\/claude\/terminals\/([^/?]+)\/ws(?:\?.*)?$/);
        if (!m) return; // not ours
        const reject = (code, text) => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ } };
        if (!sameOrigin(req, ctx, { requireOrigin: true })) return reject(403, 'Forbidden');
        const t = ID_RE.test(m[1]) ? terms.get(m[1]) : null;
        if (!t) return reject(404, 'Not Found');
        wss.handleUpgrade(req, socket, head, (ws) => {
            t.attach(ws);
            ws.on('message', (raw) => {
                let msg;
                try { msg = JSON.parse(String(raw)); } catch { return; }
                if (!msg || typeof msg !== 'object') return;
                if (msg.t === 'i' && typeof msg.d === 'string') t.write(msg.d);
                else if (msg.t === 'r') t.resize(msg.cols, msg.rows);
            });
            ws.on('error', () => { /* client vanished */ });
        });
    });
}

/* ============================================================ */
module.exports = {
    init(ctx) { setupWs(ctx); },

    async handle(req, res, url, ctx) {
        const p = url.pathname;
        if (p !== '/api/claude/terminals' && !p.startsWith('/api/claude/terminals/')) return false;
        const method = req.method;
        const send = (status, body) => { ctx.jsonResponse(res, status, body); return true; };
        if (!sameOrigin(req, ctx)) return send(403, { error: 'Cross-site requests are not allowed.' });
        if (method === 'POST' && !isJson(req)) return send(415, { error: 'Send JSON.' });

        try {
            if (p === '/api/claude/terminals') {
                if (method === 'GET') {
                    const st = ctx.launch.ptyStatus();
                    const error = st.error || (wsLoadError ? 'ws: ' + wsLoadError.message : null);
                    return send(200, { available: st.available && !!wss, error, terminals: terms.list().map(t => withAgent(ctx, t)) });
                }
                if (method === 'POST') {
                    const t = await startTerminal(ctx, await readJson(req, ctx));
                    return send(200, { ok: true, terminal: withAgent(ctx, t) });
                }
                return false;
            }
            const m = p.match(/^\/api\/claude\/terminals\/([^/]+)(\/kill|\/popout)?$/);
            if (!m) return false;
            if (!ID_RE.test(m[1])) return send(400, { error: 'Invalid terminal id.' });
            const t = terms.get(m[1]);
            if (!t) return send(404, { error: 'This terminal is gone (Lumina may have restarted).' });
            const sub = m[2] || '';

            if (!sub && method === 'GET') return send(200, withAgent(ctx, t));
            if (!sub && method === 'DELETE') {
                if (t.running) return send(409, { error: 'End the session first.' });
                terms.remove(t.id);
                return send(200, { ok: true });
            }
            if (sub === '/kill' && method === 'POST') {
                await readJson(req, ctx);
                await t.kill();
                return send(200, { ok: true, terminal: withAgent(ctx, t) });
            }
            if (sub === '/popout' && method === 'POST') {
                await readJson(req, ctx);
                const info = withAgent(ctx, t);
                const sid = info.sessionId;
                if (!sid || !ctx.launch.RESUME_SID_RE.test(sid)) return send(409, { error: 'Lumina has not matched this session to its conversation yet. Wait for its first reply and try again.' });
                const cwd = await checkCwd(ctx, t.cwd);
                await t.kill();
                await new Promise(r => setTimeout(r, 400));
                const r = await ctx.launch.resumeClaude(cwd, sid, { skipPermissions: skipPermissions(ctx), title: t.title || path.basename(cwd) });
                terms.remove(t.id);
                if (ctx.claudeMonitor) setTimeout(() => ctx.claudeMonitor.refresh().catch(() => {}), 1500).unref?.();
                return send(200, { ok: true, sessionId: sid, dir: r.dir });
            }
            return false;
        } catch (err) {
            if (res.headersSent) return true;
            return send(err.status || 500, Object.assign({ error: err.message || 'Something went wrong.' }, err.extra || {}));
        }
    }
};
