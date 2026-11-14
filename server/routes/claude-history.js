/* ============================================================
   server/routes/claude-history.js — Claude session history, saved insights, git "what changed"

     GET    /api/claude/history?project=&q=&limit=&before=   past sessions, newest first
     GET    /api/claude/history/:sid                         one row
     GET    /api/claude/history/:sid/transcript?limit=200    entries (same shape as agents/:pid/logs), oldest first
     POST   /api/claude/history/:sid/resume                  new terminal: claude --resume <sid> in the session's folder
     GET    /api/claude/agents/:pid/logs?limit=50            replaces the built-in: falls back to the transcript file
     GET    /api/claude/changes?cwd=&from=&to=&uncommitted=1 git changes in a window, grouped by area
     GET    /api/claude/changes?sid=                         ... for one session's time window
     GET    /api/claude/changes?project=&range=today|7d|30d  ... for a project over a range
     GET    /api/claude/insights-store                       { count, totalBytes, folder, sessions[] }
     DELETE /api/claude/insights-store                       delete every saved *.json
     POST   /api/claude/insights-store/open                  reveal the folder in Explorer
     GET    /api/claude/insights-store/:sid                  saved file (404 when none)
     POST   /api/claude/insights-store/:sid                  save now (force)
     DELETE /api/claude/insights-store/:sid                  delete one saved file
   Libs: server/lib/session-history.js, transcript-reader.js, git-changes.js, insights-store.js
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { SessionHistory, SID_RE } = require('../lib/session-history');
const { tailEntries } = require('../lib/transcript-reader');
const gitChanges = require('../lib/git-changes');
const sessionInsights = require('../lib/session-insights');
const { InsightsStore, WINDOW_PAD_BEFORE_MS, WINDOW_PAD_AFTER_MS } = require('../lib/insights-store');
const { rangeStart } = require('../../scanners/claude_usage');
const usageRoute = require('./usage');

let history = null;
let store = null;

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

function getProjectsFn(ctx) {
    return async () => {
        try {
            const projectsRoute = require('./projects');
            if (typeof projectsRoute.getScanner !== 'function') return [];
            const r = await projectsRoute.getScanner(ctx).getProjects();
            return (r && r.projects) || [];
        } catch { return []; }
    };
}

function getHistory(ctx) {
    if (!history) {
        history = new SessionHistory({
            getUsage: () => usageRoute.ready(ctx),
            getProjects: getProjectsFn(ctx),
            monitor: ctx.claudeMonitor
        });
    }
    return history;
}

/** Folders a user-supplied cwd may point into: scan roots, Lumina itself, known session folders. */
async function allowedRoots(ctx) {
    const s = (ctx.settings && ctx.settings.get()) || {};
    const roots = (s.roots || []).map(r => ctx.settings.resolvePath(r.path));
    roots.push(ctx.BASE_DIR);
    try { for (const r of await getHistory(ctx).rows()) if (r.cwd) roots.push(r.cwd); } catch { /* none */ }
    return [...new Set(roots.map(r => path.resolve(r)))];
}

async function checkCwd(ctx, cwd) {
    if (!cwd) throw new HttpError(400, 'A folder ("cwd") is needed.');
    let inside = null;
    for (const root of await allowedRoots(ctx)) {
        inside = ctx.resolveInside(root, cwd);
        if (inside) break;
    }
    if (!inside) throw new HttpError(403, 'That folder is outside the folders Lumina manages.');
    let st;
    try { st = await fsp.stat(inside); } catch { throw new HttpError(404, 'Folder not found: ' + inside); }
    if (!st.isDirectory()) throw new HttpError(400, 'Not a folder: ' + inside);
    return inside;
}

/** Git changes for one history row's time window. */
async function changesForRow(ctx, row, opts = {}) {
    if (!row.cwd) return { available: false, reason: 'This session has no working folder recorded.' };
    let cwd;
    try { cwd = await checkCwd(ctx, row.cwd); } catch (err) { return { available: false, reason: err.message }; }
    const live = opts.live !== undefined ? opts.live : !!row.live;
    const fromMs = (Date.parse(row.firstAt) || Date.parse(row.lastAt) || Date.now()) - WINDOW_PAD_BEFORE_MS;
    const toMs = live ? Date.now() : (Date.parse(row.lastAt) || Date.now()) + WINDOW_PAD_AFTER_MS;
    const r = await gitChanges.changes(cwd, { from: fromMs, to: Math.min(toMs, Date.now()), uncommitted: live });
    r.sessionId = row.sessionId;
    r.live = live;
    return r;
}

function getStore(ctx) {
    if (!store) {
        const dataDir = (ctx.settings && ctx.settings.dataDir) || path.join(ctx.BASE_DIR, 'data');
        store = new InsightsStore({
            dir: path.join(dataDir, 'session-insights'),
            history: getHistory(ctx),
            insights: sessionInsights,
            changesFor: (row, o) => changesForRow(ctx, row, o),
            monitor: ctx.claudeMonitor
        });
    }
    return store;
}

function intParam(v, def, min, max) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}

async function projectCwd(ctx, project) {
    const p = String(project || '').trim().toLowerCase();
    if (!p) return null;
    const projects = await getProjectsFn(ctx)();
    const hit = projects.find(x => x && x.path && (String(x.id).toLowerCase() === p || String(x.name).toLowerCase() === p));
    if (hit) return hit.path;
    const rows = await getHistory(ctx).rows();
    const row = rows.find(r => r.cwd && [r.project, r.projectName, r.projectId].some(v => v && String(v).toLowerCase() === p));
    if (row) return row.cwd;
    const byFolder = projects.find(x => x && x.path && path.basename(x.path).toLowerCase() === p);
    return byFolder ? byFolder.path : null;
}

/* ============================================================ */

module.exports = {
    init(ctx) {
        getStore(ctx).start();
        // warm the history cache in the background
        setTimeout(() => getHistory(ctx).rows().catch(err => console.error('[HISTORY] warm:', err.message)), 2000).unref?.();
    },

    // exported for server/routes/usage.js (session titles) and tests
    getHistory,
    // exported for server/routes/claude-terminal.js (same folder rules for terminals)
    checkCwd,

    async handle(req, res, url, ctx) {
        const p = url.pathname;
        const method = req.method;
        if (!p.startsWith('/api/claude/')) return false;
        const send = (status, body) => { ctx.jsonResponse(res, status, body); return true; };
        const fail = (err) => send(err.status || 500, { error: err.message || 'Something went wrong.' });

        // ---- live agent logs (replaces the built-in route) ----
        const logs = p.match(/^\/api\/claude\/agents\/(\d+)\/logs$/);
        if (logs && method === 'GET') {
            const pid = parseInt(logs[1], 10);
            const limit = intParam(url.searchParams.get('limit'), 50, 1, 1000);
            const mon = ctx.claudeMonitor;
            const mem = mon ? mon.getAgentLogs(pid, limit) : [];
            const agent = mon ? mon.getAgentByPid(pid) : null;
            if (agent && agent.sessionFile && mem.length < limit) {
                try {
                    const fromFile = await tailEntries(agent.sessionFile, limit);
                    if (fromFile.length > mem.length) return send(200, fromFile);
                } catch { /* file missing: in-memory only */ }
            }
            return send(200, mem);
        }

        // ---- history ----
        if (p === '/api/claude/history' && method === 'GET') {
            try {
                const q = url.searchParams;
                return send(200, await getHistory(ctx).list({ project: q.get('project'), q: q.get('q'), limit: q.get('limit'), before: q.get('before') }));
            } catch (err) { return fail(err); }
        }

        const hist = p.match(/^\/api\/claude\/history\/([^/]+)(\/transcript|\/resume)?$/);
        if (hist) {
            const sid = hist[1];
            if (!SID_RE.test(sid)) return send(400, { error: 'Invalid session id.' });
            const sub = hist[2] || '';
            try {
                if (!sub && method === 'GET') {
                    const row = await getHistory(ctx).get(sid);
                    return row ? send(200, row) : send(404, { error: 'No Claude session with this id was found.' });
                }
                if (sub === '/transcript' && method === 'GET') {
                    const file = await getHistory(ctx).fileFor(sid);
                    if (!file) return send(404, { error: 'No transcript for this session was found.' });
                    const limit = intParam(url.searchParams.get('limit'), 200, 1, 1000);
                    return send(200, await tailEntries(file, limit));
                }
                if (sub === '/resume' && method === 'POST') {
                    const row = await getHistory(ctx).get(sid);
                    if (!row) return send(404, { error: 'No Claude session with this id was found.' });
                    if (row.live) return send(409, { error: 'This session is still running (process ' + row.live + '). Switch to its window instead.', live: row.live });
                    if (!row.cwd) return send(400, { error: 'This session has no working folder recorded, so it cannot be resumed here.' });
                    const cwd = await checkCwd(ctx, row.cwd);
                    const s = ctx.settings.get() || {};
                    const r = await ctx.launch.resumeClaude(cwd, sid, { skipPermissions: !!(s.claude && s.claude.skipPermissions), title: row.projectName || row.project });
                    return send(200, { ok: true, sessionId: sid, dir: r.dir });
                }
            } catch (err) { return fail(err); }
            return false;
        }

        // ---- git changes ----
        if (p === '/api/claude/changes' && method === 'GET') {
            const q = url.searchParams;
            try {
                if (q.get('sid')) {
                    const sid = q.get('sid');
                    if (!SID_RE.test(sid)) return send(400, { error: 'Invalid session id.' });
                    const row = await getHistory(ctx).get(sid);
                    if (!row) return send(404, { error: 'No Claude session with this id was found.' });
                    return send(200, await changesForRow(ctx, row));
                }
                if (q.get('project')) {
                    const range = ['today', '7d', '30d'].includes(q.get('range')) ? q.get('range') : '7d';
                    const cwdRaw = await projectCwd(ctx, q.get('project'));
                    if (!cwdRaw) return send(404, { error: 'No folder is known for project "' + q.get('project') + '".' });
                    const cwd = await checkCwd(ctx, cwdRaw);
                    const r = await gitChanges.changes(cwd, { from: rangeStart(range).ms, to: Date.now(), uncommitted: q.get('uncommitted') !== '0' });
                    r.project = q.get('project');
                    r.range = range;
                    return send(200, r);
                }
                const cwd = await checkCwd(ctx, q.get('cwd'));
                const from = q.get('from');
                if (!from) return send(400, { error: 'A start time ("from") is needed.' });
                return send(200, await gitChanges.changes(cwd, { from, to: q.get('to'), uncommitted: q.get('uncommitted') === '1' }));
            } catch (err) { return fail(err); }
        }

        // ---- saved insights ----
        if (p === '/api/claude/insights-store') {
            try {
                if (method === 'GET') return send(200, await getStore(ctx).stats());
                if (method === 'DELETE') return send(200, { ok: true, ...(await getStore(ctx).clear()) });
            } catch (err) { return fail(err); }
            return false;
        }
        if (p === '/api/claude/insights-store/open' && method === 'POST') {
            try {
                const dir = getStore(ctx).dir;
                await fsp.mkdir(dir, { recursive: true });
                return send(200, { ok: true, ...ctx.launch.openInExplorer(dir) });
            } catch (err) { return fail(err); }
        }
        const one = p.match(/^\/api\/claude\/insights-store\/([^/]+)$/);
        if (one) {
            const sid = one[1];
            if (!SID_RE.test(sid)) return send(400, { error: 'Invalid session id.' });
            try {
                if (method === 'GET') {
                    const doc = await getStore(ctx).read(sid);
                    return doc ? send(200, doc) : send(404, { error: 'No saved insights for this session.' });
                }
                if (method === 'POST') {
                    const r = await getStore(ctx).save(sid, { reason: 'manual', force: true });
                    return r.saved ? send(200, { ok: true, sessionId: sid }) : send(404, { error: r.reason || 'Could not save.' });
                }
                if (method === 'DELETE') {
                    const ok = await getStore(ctx).remove(sid);
                    return ok ? send(200, { ok: true }) : send(404, { error: 'No saved insights for this session.' });
                }
            } catch (err) { return fail(err); }
            return false;
        }

        return false;
    }
};
