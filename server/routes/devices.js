/* ============================================================
   server/routes/devices.js — Batocera retro station (Pi Zero 2 W)

   GET  /api/devices                         { devices: [...] }
   GET  /api/devices/:id/status              status (see A1 contract)
   POST /api/devices/:id/reboot|shutdown     body { confirm: true }
   POST /api/devices/:id/ssh|reload-games|claude|folder

   The Pi is weak and often mid-game, so probing is lazy and gentle:
   - SSH reachability = TCP connect to :22 (2 s timeout), cached 30 s.
   - "playing" = one read-only curl over SSH, at most every 60 s. Probes
     are only started by status requests, so nothing touches the Pi
     unless the dashboard asked recently; results older than 3 min
     are dropped.
   - library counts = one read-only grep over gamelist.xml files, at
     most every 10 minutes, and never while a game is running.
   Status requests never wait on SSH commands; they return the latest
   cached values and refresh in the background. Errors degrade to null.
   ============================================================ */
'use strict';

const net = require('net');
const { pathInside } = require('../../scanners/scan_util');

const SSH_TTL = 30 * 1000;
const PLAYING_TTL = 60 * 1000;
const PLAYING_MAX_AGE = 3 * 60 * 1000;
const LIBRARY_TTL = 10 * 60 * 1000;

const DEFAULTS = {
    batocera: { model: 'Raspberry Pi Zero 2 W', os: 'Batocera 43.1' }
};

/* per-device probe state */
const state = new Map();
function st(id) {
    if (!state.has(id)) {
        state.set(id, {
            lastRequested: 0,
            ssh: { at: 0, value: false, pending: null },
            playing: { at: 0, value: null, pending: null },
            library: { at: 0, value: null, pending: null }
        });
    }
    return state.get(id);
}

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

function tcpCheck(host, port, timeoutMs) {
    return new Promise((resolve) => {
        const sock = net.connect({ host, port });
        const done = (ok) => { sock.destroy(); resolve(ok); };
        sock.setTimeout(timeoutMs, () => done(false));
        sock.once('connect', () => done(true));
        sock.once('error', () => done(false));
    });
}

function getDevice(ctx, id) {
    const list = (ctx.settings.get().devices || []).filter((d) => d && d.id);
    return list.find((d) => d.id === id) || null;
}

function readJsonBody(req, limit = 16 * 1024) {
    return new Promise((resolve) => {
        let raw = '';
        req.on('data', (c) => { raw += c; if (raw.length > limit) req.destroy(); });
        req.on('end', () => {
            try { const v = JSON.parse(raw || '{}'); resolve(v && typeof v === 'object' ? v : {}); }
            catch { resolve({}); }
        });
        req.on('error', () => resolve({}));
    });
}

/* ---------------- probes ---------------- */

function refreshSsh(dev, s) {
    if (s.ssh.pending) return s.ssh.pending;
    s.ssh.pending = tcpCheck(dev.host, 22, 2000)
        .then((ok) => { s.ssh.value = ok; s.ssh.at = Date.now(); return ok; })
        .finally(() => { s.ssh.pending = null; });
    return s.ssh.pending;
}

function parsePlaying(out) {
    const text = String(out || '').trim();
    if (!text) return null;
    try {
        const g = JSON.parse(text);
        if (!g || typeof g !== 'object' || !g.name) return null;
        return { name: String(g.name), system: g.systemName || g.system || null };
    } catch {
        return null;
    }
}

function refreshPlaying(ctx, dev, s) {
    if (s.playing.pending) return s.playing.pending;
    s.playing.at = Date.now();
    s.playing.pending = ctx.launch.sshExec(dev.user, dev.host, 'curl -s -m 3 http://localhost:1234/runningGame', 8000)
        .then(parsePlaying, () => null)
        .then((v) => { s.playing.value = v; s.playing.at = Date.now(); return v; })
        .finally(() => { s.playing.pending = null; });
    return s.playing.pending;
}

function parseLibrary(out) {
    let games = 0;
    let systems = 0;
    for (const line of String(out || '').split(/\r?\n/)) {
        const m = line.trim().match(/^\/userdata\/roms\/([^/]+)\/gamelist\.xml\s+(\d+)$/);
        if (!m) continue;
        const n = Number(m[2]);
        if (n > 0) { games += n; systems++; }
    }
    return systems > 0 ? { games, systems } : null;
}

function refreshLibrary(ctx, dev, s) {
    if (s.library.pending) return s.library.pending;
    s.library.at = Date.now();
    // read-only: count <game> entries per system gamelist
    const cmd = "for f in /userdata/roms/*/gamelist.xml; do echo $f $(grep -c '<game[ >]' $f); done";
    s.library.pending = ctx.launch.sshExec(dev.user, dev.host, cmd, 10000)
        .then(parseLibrary, () => null)
        .then((v) => {
            if (v) s.library.value = v;
            s.library.at = Date.now();
            return v;
        })
        .finally(() => { s.library.pending = null; });
    return s.library.pending;
}

function claudeInfo(ctx, projectPath) {
    let agents = [];
    try { agents = ctx.claudeMonitor && typeof ctx.claudeMonitor.getAgents === 'function' ? ctx.claudeMonitor.getAgents() : []; }
    catch { agents = []; }
    const mine = agents.filter((a) => a && a.cwd && a.status !== 'terminated' && !a.terminatedAt && pathInside(projectPath, a.cwd));
    if (mine.length === 0) return { claudeSession: false, claudeSince: null };
    const since = mine.map((a) => a.started).filter(Boolean).sort()[0] || null;
    return { claudeSession: true, claudeSince: since };
}

async function deviceStatus(ctx, dev) {
    const s = st(dev.id);
    const now = Date.now();
    s.lastRequested = now;

    // SSH reachability: wait only for the very first check
    if (!s.ssh.at) await refreshSsh(dev, s);
    else if (now - s.ssh.at > SSH_TTL) refreshSsh(dev, s).catch(() => {});
    const ssh = !!s.ssh.value;

    // Lazy, background SSH probes (only while someone is looking)
    if (ssh && dev.type === 'batocera' && dev.user) {
        if (now - s.playing.at > PLAYING_TTL) refreshPlaying(ctx, dev, s).catch(() => {});
        // never poke the gamelists while a game is running
        if (!s.playing.value && s.playing.at && now - s.library.at > LIBRARY_TTL) refreshLibrary(ctx, dev, s).catch(() => {});
    }

    const { claudeSession, claudeSince } = claudeInfo(ctx, dev.projectPath);
    const defaults = DEFAULTS[dev.type] || {};
    return {
        id: dev.id,
        state: ssh && claudeSession ? 'ok' : (ssh || claudeSession) ? 'warn' : 'off',
        ssh,
        claudeSession,
        claudeSince,
        playing: ssh && s.playing.at && now - s.playing.at < PLAYING_MAX_AGE ? s.playing.value : null,
        library: s.library.value,
        model: dev.model || defaults.model || null,
        os: dev.os || defaults.os || null,
        checkedAt: s.ssh.at ? new Date(s.ssh.at).toISOString() : new Date(now).toISOString()
    };
}

function publicDevice(dev) {
    const defaults = DEFAULTS[dev.type] || {};
    const s = state.get(dev.id);
    return {
        id: dev.id,
        name: dev.name || dev.id,
        type: dev.type || null,
        host: dev.host || null,
        user: dev.user || null,
        projectPath: dev.projectPath || null,
        model: dev.model || defaults.model || null,
        os: dev.os || defaults.os || null,
        ssh: s && s.ssh.at ? !!s.ssh.value : null
    };
}

module.exports = {
    init(ctx) {
        // Warm the TCP reachability check so the first status call is instant
        for (const dev of (ctx.settings.get().devices || [])) {
            if (dev && dev.id && dev.host) refreshSsh(dev, st(dev.id)).catch(() => {});
        }
    },

    async handle(req, res, url, ctx) {
        const pathname = url.pathname;
        if (!pathname.startsWith('/api/devices')) return false;
        const method = req.method;

        try {
            if (pathname === '/api/devices' && method === 'GET') {
                const list = (ctx.settings.get().devices || []).filter((d) => d && d.id).map(publicDevice);
                ctx.jsonResponse(res, 200, { devices: list });
                return true;
            }

            const m = pathname.match(/^\/api\/devices\/([a-z0-9_-]+)\/([a-z-]+)$/i);
            if (!m) return false;
            const dev = getDevice(ctx, m[1]);
            if (!dev) throw new HttpError(404, 'Unknown device: ' + m[1]);
            const action = m[2];

            if (action === 'status' && method === 'GET') {
                ctx.jsonResponse(res, 200, await deviceStatus(ctx, dev));
                return true;
            }
            if (method !== 'POST') return false;
            const body = await readJsonBody(req);
            const s = st(dev.id);

            switch (action) {
                case 'reboot':
                case 'shutdown': {
                    if (body.confirm !== true) throw new HttpError(400, 'Send { "confirm": true } to ' + action + ' ' + (dev.name || dev.id));
                    await ctx.launch.sshExec(dev.user, dev.host, action === 'reboot' ? 'reboot' : 'poweroff', 8000)
                        .catch((err) => {
                            // the connection often drops as the Pi goes down; treat that as success
                            if (!/closed|reset|255/i.test(String(err.message))) throw new HttpError(502, 'SSH failed: ' + err.message);
                        });
                    s.ssh.at = 0;
                    s.playing.value = null;
                    ctx.jsonResponse(res, 200, { ok: true, action });
                    return true;
                }
                case 'ssh':
                    await ctx.launch.openSsh(dev.user, dev.host, { title: (dev.name || dev.id) + ' SSH' });
                    ctx.jsonResponse(res, 200, { ok: true });
                    return true;
                case 'reload-games': {
                    try {
                        await ctx.launch.sshExec(dev.user, dev.host, 'curl -s -m 10 http://localhost:1234/reloadgames', 15000);
                    } catch (err) {
                        throw new HttpError(502, 'Could not reload games: ' + err.message);
                    }
                    s.library.at = 0;
                    ctx.jsonResponse(res, 200, { ok: true });
                    return true;
                }
                case 'claude':
                    await ctx.launch.openClaude(dev.projectPath, {
                        skipPermissions: !!(ctx.settings.get().claude || {}).skipPermissions,
                        title: dev.name || dev.id
                    });
                    ctx.jsonResponse(res, 200, { ok: true });
                    return true;
                case 'folder':
                    ctx.launch.openInExplorer(dev.projectPath);
                    ctx.jsonResponse(res, 200, { ok: true });
                    return true;
                default:
                    return false;
            }
        } catch (err) {
            if (res.headersSent) return true;
            ctx.jsonResponse(res, err.status || 500, { error: err.message || 'Request failed' });
            return true;
        }
    },

    _internal: { parsePlaying, parseLibrary, claudeInfo }
};
