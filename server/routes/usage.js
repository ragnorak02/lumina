/* ============================================================
   server/routes/usage.js — usage & cost endpoints (agent A7)
     GET  /api/usage                         plan limits + ChatGPT link + ComfyUI stats
     GET  /api/usage/claude/sessions?range=  per-session cost rows (default 30d)
     GET  /api/usage/claude/summary?range=   today|7d|30d totals by project/model
     GET  /api/usage/claude/insights?session=&window=  one session: models, cache, context, subagents, tips
     POST /otlp/v1/metrics                   OTLP http/json receiver (Claude Code telemetry)
     POST /otlp/v1/logs, /otlp/v1/traces     accepted and ignored
   Data: scanners/claude_usage.js, scripts/claude-statusline.js
   Setup: docs/claude-usage-setup.md
   ============================================================ */
'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { ClaudeUsage } = require('../../scanners/claude_usage');
const sessionInsights = require('../lib/session-insights');

const COMFY_TIMEOUT_MS = 1500;
const COMFY_CACHE_MS = 10000;
const OTLP_MAX_BYTES = 8 * 1024 * 1024;

let usage = null;
let initPromise = null;
let comfyCache = null;     // { at, data }
let comfyPending = null;
let warnedProtobuf = false;

function getUsage(ctx) {
    if (!usage) {
        const s = (ctx.settings && ctx.settings.get()) || {};
        const roots = (s.roots || [])
            .filter(r => (r.depth || 1) >= 1)
            .map(r => ({ path: ctx.settings.resolvePath(r.path) }));
        usage = new ClaudeUsage({ baseDir: ctx.BASE_DIR, roots });
        initPromise = usage.init().catch(err => console.error('[USAGE] init:', err.message));
    }
    return usage;
}

async function ready(ctx) {
    getUsage(ctx);
    await initPromise;
    return usage;
}

/* ---------------- ComfyUI ---------------- */

function getJson(baseUrl, p, timeoutMs) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(p, baseUrl); } catch (e) { reject(e); return; }
        const lib = u.protocol === 'https:' ? https : http;
        const req = lib.get(u, { timeout: timeoutMs }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', c => { body += c; if (body.length > 2e6) req.destroy(new Error('too large')); });
            res.on('end', () => {
                if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode)); return; }
                try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

async function comfyStats(ctx) {
    if (comfyCache && Date.now() - comfyCache.at < COMFY_CACHE_MS) return comfyCache.data;
    if (comfyPending) return comfyPending;
    const s = ctx.settings.get() || {};
    const url = (s.comfyui && s.comfyui.url) || 'http://127.0.0.1:8189';
    comfyPending = (async () => {
        const offline = { online: false, queueRunning: 0, queuePending: 0, vramFree: null, vramTotal: null, device: null, url };
        let data = offline;
        try {
            const [stats, queue] = await Promise.all([
                getJson(url, '/system_stats', COMFY_TIMEOUT_MS),
                getJson(url, '/queue', COMFY_TIMEOUT_MS).catch(() => null)
            ]);
            const dev = (stats && Array.isArray(stats.devices) && stats.devices[0]) || {};
            data = {
                online: true,
                queueRunning: queue && Array.isArray(queue.queue_running) ? queue.queue_running.length : 0,
                queuePending: queue && Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0,
                vramFree: Number.isFinite(dev.vram_free) ? dev.vram_free : null,     // bytes
                vramTotal: Number.isFinite(dev.vram_total) ? dev.vram_total : null,  // bytes
                device: dev.name || dev.type || null,
                version: (stats && stats.system && stats.system.comfyui_version) || null,
                url
            };
        } catch { /* offline */ }
        data.checkedAt = new Date().toISOString();
        comfyCache = { at: Date.now(), data };
        return data;
    })();
    try { return await comfyPending; } finally { comfyPending = null; }
}

/* ---------------- OTLP body ---------------- */

function readRaw(req) {
    return new Promise((resolve) => {
        const chunks = [];
        let size = 0;
        let tooBig = false;
        req.on('data', (c) => {
            size += c.length;
            if (size > OTLP_MAX_BYTES) { tooBig = true; return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(tooBig ? null : Buffer.concat(chunks)));
        req.on('error', () => resolve(null));
    });
}

function decodeBody(req, buf) {
    const enc = String(req.headers['content-encoding'] || '').toLowerCase();
    if (enc === 'gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') return zlib.inflateSync(buf);
    return buf;
}

function otlpOk(res) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
}

/* ============================================================ */

module.exports = {
    // Shared ClaudeUsage instance (used by server/routes/claude-history.js)
    ready,

    init(ctx) {
        getUsage(ctx);
        // warm the transcript cache in the background so the first summary is quick
        initPromise.then(() => usage.summary('30d')).catch(() => {});
    },

    async handle(req, res, url, ctx) {
        const p = url.pathname;
        const method = req.method;

        if (p.startsWith('/otlp/v1/')) {
            if (method !== 'POST') return false;
            const buf = await readRaw(req);
            if (p !== '/otlp/v1/metrics' || !buf) { otlpOk(res); return true; }
            const type = String(req.headers['content-type'] || '').toLowerCase();
            if (type.includes('protobuf')) {
                if (!warnedProtobuf) {
                    warnedProtobuf = true;
                    console.warn('[USAGE] OTLP protobuf received - set OTEL_EXPORTER_OTLP_PROTOCOL=http/json (see docs/claude-usage-setup.md)');
                }
                otlpOk(res);
                return true;
            }
            let body = null;
            try { body = JSON.parse(decodeBody(req, buf).toString('utf8')); } catch { body = null; }
            otlpOk(res);
            if (body) {
                try { (await ready(ctx)).ingestOtlp(body); } catch (err) { console.error('[USAGE] OTLP ingest:', err.message); }
            }
            return true;
        }

        if (!p.startsWith('/api/usage') || method !== 'GET') return false;

        if (p === '/api/usage') {
            const u = await ready(ctx);
            const s = ctx.settings.get() || {};
            const [claude, comfyui] = await Promise.all([u.rateLimits(), comfyStats(ctx)]);
            ctx.jsonResponse(res, 200, {
                claude,
                chatgpt: { connected: false, url: (s.chatgpt && s.chatgpt.url) || 'https://chatgpt.com/' },
                comfyui
            });
            return true;
        }

        if (p === '/api/usage/claude/sessions') {
            const u = await ready(ctx);
            const out = await u.sessions(url.searchParams.get('range'));
            // Fields added for per-session segments (existing fields unchanged):
            // title, tokens, firstAt, lastAt; ?project= filters by summary byProject[].project
            const project = String(url.searchParams.get('project') || '').trim().toLowerCase();
            if (project) {
                out.project = url.searchParams.get('project');
                out.sessions = out.sessions.filter(r => String(r.project || '').toLowerCase() === project);
            }
            let hist = null;
            try { hist = require('./claude-history').getHistory(ctx); await hist.refresh(); } catch { hist = null; }
            for (const r of out.sessions) {
                r.title = hist ? hist.cachedTitle(r.sessionId) : null;
                r.tokens = (r.models || []).reduce((s, m) => s + (m.input || 0) + (m.output || 0) + (m.cacheRead || 0) + (m.cacheWrite || 0), 0);
                r.firstAt = r.startedAt;
                r.lastAt = r.updatedAt;
            }
            ctx.jsonResponse(res, 200, out);
            return true;
        }

        if (p === '/api/usage/claude/insights') {
            try {
                ctx.jsonResponse(res, 200, await sessionInsights.insights(url.searchParams.get('session'), { window: url.searchParams.get('window') }));
            } catch (err) {
                ctx.jsonResponse(res, err.status || 500, { error: err.message });
            }
            return true;
        }

        if (p === '/api/usage/claude/summary') {
            const u = await ready(ctx);
            ctx.jsonResponse(res, 200, await u.summary(url.searchParams.get('range')));
            return true;
        }

        return false;
    }
};
