/* ============================================================
   scanners/claude_usage.js — Claude usage & cost store/aggregator
   Sources, best first, per session:
     1. OpenTelemetry metrics pushed by Claude Code to POST /otlp/v1/metrics
        (claude_code.cost.usage + claude_code.token.usage), persisted
        to data/claude-usage.json, bucketed per local day.
     2. statusLine snapshots written by scripts/claude-statusline.js
        into data/claude-status/<session_id>.json (authoritative
        cumulative cost, duration, lines, context %, rate limits).
     3. Fallback estimator: transcript JSONL under ~/.claude/projects
        (assistant message.usage + message.model, deduped by message id,
        priced with PRICES below) -> estimated: true.
   Transcripts are also used to break a statusLine session's cost down
   by model (scaled so the parts add up to the statusLine total).
   Node built-ins only. All directory walks are async + cached.
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

/* ------------------------------------------------------------
   PRICE TABLE — USD per million tokens
   Source: https://platform.claude.com/docs/en/about-claude/pricing
   Retrieved: 2026-11-12
   Columns: input | cache write 5m | cache write 1h | cache read | output
   Matched by model id prefix (longest first) after stripping a
   provider prefix ("us.anthropic."), a date suffix and "[1m]".
   ------------------------------------------------------------ */
const PRICES = [
    //  id prefix              label          input   cw5m    cw1h   cread  output
    { id: 'claude-opus-5-5',   label: 'Opus 5.5',   input: 4,    cw5m: 5,     cw1h: 8,    cread: 0.20, output: 20 },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', input: 2,    cw5m: 2.5,   cw1h: 4,    cread: 0.10, output: 10 },
    { id: 'claude-haiku-5-5',  label: 'Haiku 5.5',  input: 0.10, cw5m: 0.125, cw1h: 0.20, cread: 0.01, output: 0.50,
      // prompts over 100k tokens (input + cache read + cache write)
      long: { over: 100000, input: 0.50, cw5m: 0.625, cw1h: 1, cread: 0.05, output: 2.50 } },
    { id: 'claude-opus-5',     label: 'Opus 5',     input: 5,    cw5m: 6.25,  cw1h: 10,   cread: 0.50, output: 25 },
    { id: 'claude-opus-4-8',   label: 'Opus 4.8',   input: 5,    cw5m: 6.25,  cw1h: 10,   cread: 0.50, output: 25 },
    { id: 'claude-opus-4-7',   label: 'Opus 4.7',   input: 5,    cw5m: 6.25,  cw1h: 10,   cread: 0.50, output: 25 },
    { id: 'claude-opus-4-6',   label: 'Opus 4.6',   input: 5,    cw5m: 6.25,  cw1h: 10,   cread: 0.50, output: 25 },
    { id: 'claude-opus-4-5',   label: 'Opus 4.5',   input: 5,    cw5m: 6.25,  cw1h: 10,   cread: 0.50, output: 25 },
    { id: 'claude-opus-4-1',   label: 'Opus 4.1',   input: 15,   cw5m: 18.75, cw1h: 30,   cread: 1.50, output: 75 },
    { id: 'claude-opus-4',     label: 'Opus 4',     input: 15,   cw5m: 18.75, cw1h: 30,   cread: 1.50, output: 75 },
    { id: 'claude-sonnet-5',   label: 'Sonnet 5',   input: 2,    cw5m: 2.5,   cw1h: 4,    cread: 0.20, output: 10 },
    { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', input: 3,    cw5m: 3.75,  cw1h: 6,    cread: 0.30, output: 15 },
    { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', input: 3,    cw5m: 3.75,  cw1h: 6,    cread: 0.30, output: 15 },
    { id: 'claude-sonnet-4',   label: 'Sonnet 4',   input: 3,    cw5m: 3.75,  cw1h: 6,    cread: 0.30, output: 15 },
    { id: 'claude-haiku-4-5',  label: 'Haiku 4.5',  input: 1,    cw5m: 1.25,  cw1h: 2,    cread: 0.10, output: 5 }
].sort((a, b) => b.id.length - a.id.length);

// OTel token metrics don't say which cache TTL a write used; Claude Code
// requests 1h prompt caching, so price unknown-TTL writes at the 1h rate.
const OTEL_CACHE_WRITE_TTL = 'cw1h';

const DAY_MS = 86400000;
const STATUS_RETENTION_DAYS = 30;
const OTEL_RETENTION_DAYS = 60;
const SAVE_DEBOUNCE_MS = 2000;
const TOKEN_KEYS = ['input', 'output', 'cacheWrite', 'cacheRead'];

/* ---------------- helpers ---------------- */

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function round(n, d = 6) {
    const f = 10 ** d;
    return Math.round(n * f) / f;
}

function localDay(ms) {
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function sanitizeSid(s) {
    return String(s || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 100);
}

function normalizeModel(id) {
    let m = String(id || '').toLowerCase().trim();
    m = m.replace(/\[[^\]]*\]$/, '');                 // [1m]
    const i = m.indexOf('claude-');
    if (i > 0) m = m.slice(i);                         // us.anthropic.claude-... / anthropic/claude-...
    m = m.replace(/@.*$/, '');                          // vertex "@20250514"
    m = m.replace(/-v\d+(:\d+)?$/, '');                 // bedrock "-v1:0"
    m = m.replace(/-\d{8}$/, '');                       // date suffix
    m = m.replace(/-latest$/, '');
    return m || 'unknown';
}

function priceFor(model) {
    const m = normalizeModel(model);
    return PRICES.find(p => m === p.id || m.startsWith(p.id + '-')) || null;
}

function modelLabel(model) {
    const p = priceFor(model);
    if (p) return p.label;
    const m = normalizeModel(model);
    if (!m.startsWith('claude-')) return model || 'unknown';
    const parts = m.slice(7).split('-');
    const fam = parts.shift() || '';
    return (fam.charAt(0).toUpperCase() + fam.slice(1) + ' ' + parts.join('.')).trim();
}

/**
 * Cost of a token bundle.
 * t = { input, output, cacheRead, cw5m, cw1h }  (cw* = cache writes by TTL)
 * promptTokens: per-request prompt size for long-context tiers (optional)
 */
function costOf(model, t, promptTokens) {
    const p = priceFor(model);
    if (!p) return 0;
    const r = (p.long && promptTokens > p.long.over) ? p.long : p;
    return (num(t.input) * r.input + num(t.cw5m) * r.cw5m + num(t.cw1h) * r.cw1h +
            num(t.cacheRead) * r.cread + num(t.output) * r.output) / 1e6;
}

function emptyTokens() {
    return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, costUsd: 0 };
}

function addInto(dst, src, scale = 1) {
    for (const k of TOKEN_KEYS) dst[k] += num(src[k]);
    dst.costUsd += num(src.costUsd) * scale;
    return dst;
}

/** First local day (YYYY-MM-DD) included in a range. */
function rangeStart(range, nowMs = Date.now()) {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    const back = range === '30d' ? 29 : range === '7d' ? 6 : range === 'today' ? 0 : null;
    if (back === null) return { day: '0000-00-00', ms: 0 };
    d.setDate(d.getDate() - back);
    return { day: localDay(d.getTime()), ms: d.getTime() };
}

function normalizeRange(r, def) {
    return ['today', '7d', '30d'].includes(r) ? r : def;
}

async function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(tmp, data);
    try {
        await fsp.rename(tmp, file);
    } catch {
        await fsp.writeFile(file, data);
        fsp.unlink(tmp).catch(() => {});
    }
}

/* ---------------- OTLP attribute helpers ---------------- */

function anyValue(v) {
    if (!v || typeof v !== 'object') return v;
    if ('stringValue' in v) return v.stringValue;
    if ('intValue' in v) return Number(v.intValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('boolValue' in v) return !!v.boolValue;
    return undefined;
}

function attrMap(list) {
    const out = {};
    if (Array.isArray(list)) for (const a of list) if (a && a.key) out[a.key] = anyValue(a.value);
    return out;
}

function isCumulative(t) {
    return t === 2 || t === 'AGGREGATION_TEMPORALITY_CUMULATIVE';
}

/* ============================================================ */

class ClaudeUsage {
    /**
     * @param {object} o
     * @param {string} o.baseDir     Lumina root
     * @param {string} [o.projectsDir] ~/.claude/projects
     * @param {Array<{path:string,depth?:number}>} [o.roots] scan roots for project naming
     */
    constructor({ baseDir, projectsDir, roots } = {}) {
        this.baseDir = baseDir;
        this.statusDir = path.join(baseDir, 'data', 'claude-status');
        this.storeFile = path.join(baseDir, 'data', 'claude-usage.json');
        this.projectsDir = projectsDir || path.join(os.homedir(), '.claude', 'projects');
        this.roots = (roots || []).filter(r => r && r.path).map(r => path.resolve(r.path));
        this.store = { version: 1, updatedAt: null, otel: { sessions: {} }, cumulative: {} };
        this.statusCache = new Map();     // file -> { mtimeMs, rec }
        this.rateCache = null;            // { mtimeMs, data }
        this.files = new Map();           // transcript file -> parse state
        this._scan = null;                // in-flight transcript scan
        this._scanKey = null;
        this._saveTimer = null;
    }

    /* ---------------- lifecycle ---------------- */

    async init() {
        try {
            const raw = JSON.parse(await fsp.readFile(this.storeFile, 'utf8'));
            if (raw && raw.otel && raw.otel.sessions) this.store = { ...this.store, ...raw };
        } catch (err) {
            if (err.code !== 'ENOENT') console.warn('[USAGE] Could not read claude-usage.json:', err.message);
        }
        this._pruneOtel();
        await this.pruneStatus();
    }

    async pruneStatus(days = STATUS_RETENTION_DAYS) {
        const cutoff = Date.now() - days * DAY_MS;
        let removed = 0;
        let names = [];
        try { names = await fsp.readdir(this.statusDir); } catch { return 0; }
        for (const n of names) {
            if (!n.endsWith('.json') && !n.endsWith('.tmp')) continue;
            const f = path.join(this.statusDir, n);
            try {
                const st = await fsp.stat(f);
                const old = n.endsWith('.tmp') ? st.mtimeMs < Date.now() - 3600000 : st.mtimeMs < cutoff;
                if (old && n !== '_latest-rate-limits.json') { await fsp.unlink(f); removed++; }
            } catch { /* ignore */ }
        }
        if (removed) console.log(`[USAGE] Pruned ${removed} old status file(s)`);
        return removed;
    }

    _pruneOtel() {
        const cutoff = localDay(Date.now() - OTEL_RETENTION_DAYS * DAY_MS);
        for (const [sid, s] of Object.entries(this.store.otel.sessions)) {
            for (const day of Object.keys(s.days || {})) if (day < cutoff) delete s.days[day];
            if (!s.days || !Object.keys(s.days).length) delete this.store.otel.sessions[sid];
        }
    }

    _scheduleSave() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.store.updatedAt = new Date().toISOString();
            writeAtomic(this.storeFile, JSON.stringify(this.store))
                .catch(err => console.error('[USAGE] Save failed:', err.message));
        }, SAVE_DEBOUNCE_MS);
        if (this._saveTimer.unref) this._saveTimer.unref();
    }

    /* ---------------- project naming ---------------- */

    projectFor(cwd) {
        if (!cwd) return 'unknown';
        const p = path.resolve(String(cwd));
        const g = p.match(/[\\/]lumina[\\/]games[\\/]([^\\/]+)/i);
        if (g) return g[1];
        for (const root of this.roots) {
            const rel = path.relative(root, p);
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(/[\\/]/)[0];
        }
        return path.basename(p) || p;
    }

    /* ---------------- OTLP ingest ---------------- */

    /** Ingest an OTLP http/json ExportMetricsServiceRequest. Returns points used. */
    ingestOtlp(body) {
        let used = 0;
        const sessions = this.store.otel.sessions;
        const now = Date.now();
        for (const rm of (body && body.resourceMetrics) || []) {
            const resAttrs = attrMap(rm.resource && rm.resource.attributes);
            for (const sm of rm.scopeMetrics || rm.instrumentationLibraryMetrics || []) {
                for (const m of sm.metrics || []) {
                    const isCost = m.name === 'claude_code.cost.usage';
                    const isTok = m.name === 'claude_code.token.usage';
                    if (!isCost && !isTok) continue;
                    const data = m.sum || m.gauge;
                    if (!data) continue;
                    const cumulative = m.sum && isCumulative(m.sum.aggregationTemporality);
                    for (const dp of data.dataPoints || []) {
                        const a = { ...resAttrs, ...attrMap(dp.attributes) };
                        const sid = sanitizeSid(a['session.id']) || 'unknown';
                        const model = normalizeModel(a.model);
                        let type = isCost ? 'cost' : String(a.type || '');
                        if (isTok) {
                            if (type === 'cacheCreation') type = 'cacheWrite';
                            if (!TOKEN_KEYS.includes(type)) continue;
                        }
                        let value = dp.asDouble !== undefined ? Number(dp.asDouble) : Number(dp.asInt);
                        if (!Number.isFinite(value)) continue;
                        if (cumulative) {
                            const key = [m.name, sid, model, type, dp.startTimeUnixNano || ''].join('|');
                            const last = this.store.cumulative[key];
                            this.store.cumulative[key] = value;
                            value = (last === undefined || value < last) ? value : value - last;
                        }
                        if (value <= 0) continue;
                        let ts = Number(dp.timeUnixNano) / 1e6;
                        if (!Number.isFinite(ts) || ts <= 0 || ts > now + DAY_MS) ts = now;
                        const day = localDay(ts);
                        const s = sessions[sid] || (sessions[sid] = { firstAt: ts, lastAt: ts, days: {} });
                        s.firstAt = Math.min(s.firstAt, ts);
                        s.lastAt = Math.max(s.lastAt, ts);
                        const d = s.days[day] || (s.days[day] = {});
                        const b = d[model] || (d[model] = { ...emptyTokens(), costReported: false });
                        if (isCost) { b.costUsd += value; b.costReported = true; } else b[type] += value;
                        used++;
                    }
                }
            }
        }
        if (used) this._scheduleSave();
        return used;
    }

    /** OTel aggregate for one session within [startDay..]. null if nothing. */
    _otelFor(sid, startDay) {
        const s = this.store.otel.sessions[sid];
        if (!s) return null;
        const models = {};
        for (const [day, d] of Object.entries(s.days || {})) {
            if (day < startDay) continue;
            for (const [model, b] of Object.entries(d)) {
                const t = models[model] || (models[model] = emptyTokens());
                for (const k of TOKEN_KEYS) t[k] += b[k];
                t.costUsd += b.costReported ? b.costUsd
                    : costOf(model, { input: b.input, output: b.output, cacheRead: b.cacheRead, [OTEL_CACHE_WRITE_TTL]: b.cacheWrite });
            }
        }
        if (!Object.keys(models).length) return null;
        return { models, firstAt: s.firstAt, lastAt: s.lastAt };
    }

    /* ---------------- statusLine snapshots ---------------- */

    async _loadStatuses(sinceMs) {
        let names = [];
        try { names = await fsp.readdir(this.statusDir); } catch { return []; }
        const out = [];
        await Promise.all(names.map(async (n) => {
            if (!n.endsWith('.json') || n.startsWith('_')) return;
            const f = path.join(this.statusDir, n);
            try {
                const st = await fsp.stat(f);
                if (st.mtimeMs < sinceMs) return;
                let c = this.statusCache.get(f);
                if (!c || c.mtimeMs !== st.mtimeMs) {
                    const data = JSON.parse(await fsp.readFile(f, 'utf8'));
                    c = { mtimeMs: st.mtimeMs, rec: this._statusRecord(data, st.mtimeMs) };
                    this.statusCache.set(f, c);
                }
                if (c.rec) out.push(c.rec);
            } catch { /* partial write or bad JSON: skip this round */ }
        }));
        return out;
    }

    _statusRecord(d, mtimeMs) {
        const sid = sanitizeSid(d.session_id);
        if (!sid) return null;
        const cost = d.cost || {};
        const lum = d.lumina || null;
        const tot = lum && lum.total ? lum.total : {
            costUsd: num(cost.total_cost_usd), durationMs: num(cost.total_duration_ms),
            linesAdded: num(cost.total_lines_added), linesRemoved: num(cost.total_lines_removed)
        };
        const ws = d.workspace || {};
        const cw = d.context_window || {};
        let contextPct = null;
        if (cw.used_percentage !== undefined && cw.used_percentage !== null) contextPct = num(cw.used_percentage);
        else if (cw.current_usage && cw.context_window_size) {
            const u = cw.current_usage;
            contextPct = 100 * (num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens)) / num(cw.context_window_size);
        }
        const updatedMs = Date.parse(d.receivedAt) || mtimeMs;
        return {
            sessionId: sid,
            cwd: d.cwd || ws.current_dir || null,
            projectDir: ws.project_dir || d.cwd || ws.current_dir || null,
            modelId: d.model ? normalizeModel(d.model.id) : null,
            modelName: d.model ? (d.model.display_name || d.model.id) : null,
            costUsd: num(tot.costUsd),
            durationMs: num(tot.durationMs),
            linesAdded: num(tot.linesAdded),
            linesRemoved: num(tot.linesRemoved),
            contextPct: contextPct === null ? null : round(contextPct, 1),
            transcriptPath: d.transcript_path || null,
            updatedMs,
            dayStart: lum ? lum.dayStart || {} : null,
            firstSeenDay: lum ? lum.firstSeenDay : localDay(updatedMs)
        };
    }

    /** statusLine cost that falls inside the range starting at startDay. */
    _statusCostInRange(rec, startDay) {
        if (localDay(rec.updatedMs) < startDay) return 0;
        if (!rec.dayStart || !rec.firstSeenDay || rec.firstSeenDay >= startDay) return rec.costUsd;
        const days = Object.keys(rec.dayStart).filter(d => d >= startDay).sort();
        if (!days.length) return 0;
        return Math.max(0, rec.costUsd - num(rec.dayStart[days[0]]));
    }

    /* ---------------- rate limits ---------------- */

    async rateLimits() {
        const f = path.join(this.statusDir, '_latest-rate-limits.json');
        try {
            const st = await fsp.stat(f);
            if (!this.rateCache || this.rateCache.mtimeMs !== st.mtimeMs) {
                this.rateCache = { mtimeMs: st.mtimeMs, data: JSON.parse(await fsp.readFile(f, 'utf8')) };
            }
        } catch {
            return {};
        }
        const d = this.rateCache.data || {};
        const rl = d.rate_limits || {};
        const out = {};
        const win = (w) => {
            if (!w || w.used_percentage === undefined) return null;
            const resetsMs = num(w.resets_at) * 1000;
            const expired = !!resetsMs && resetsMs < Date.now();
            return {
                usedPct: expired ? 0 : round(num(w.used_percentage), 1),
                resetsAt: resetsMs ? new Date(resetsMs).toISOString() : null,
                ...(expired ? { expired: true } : {})
            };
        };
        const five = win(rl.five_hour);
        const seven = win(rl.seven_day);
        if (five) out.fiveHour = five;
        if (seven) out.sevenDay = seven;
        if (!five && !seven) return {};
        out.updatedAt = d.receivedAt || new Date(this.rateCache.mtimeMs).toISOString();
        return out;
    }

    /* ---------------- transcript estimator ---------------- */

    /** List transcript files modified since sinceMs: [{file, sid, mtimeMs, size}] */
    async _listTranscripts(sinceMs) {
        const out = [];
        let dirs = [];
        try { dirs = await fsp.readdir(this.projectsDir, { withFileTypes: true }); } catch { return out; }
        await Promise.all(dirs.filter(d => d.isDirectory()).map(async (d) => {
            const dir = path.join(this.projectsDir, d.name);
            let ents = [];
            try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
            await Promise.all(ents.map(async (e) => {
                const p = path.join(dir, e.name);
                try {
                    if (e.isFile() && e.name.endsWith('.jsonl')) {
                        const st = await fsp.stat(p);
                        if (st.mtimeMs >= sinceMs) out.push({ file: p, sid: sanitizeSid(e.name.slice(0, -6)), mtimeMs: st.mtimeMs, size: st.size });
                    } else if (e.isDirectory()) {
                        // <session>/subagents/*.jsonl -> attributed to the parent session
                        const sub = path.join(p, 'subagents');
                        let subs = [];
                        try { subs = await fsp.readdir(sub); } catch { return; }
                        for (const n of subs) {
                            if (!n.endsWith('.jsonl')) continue;
                            const sp = path.join(sub, n);
                            const st = await fsp.stat(sp);
                            if (st.mtimeMs >= sinceMs) out.push({ file: sp, sid: sanitizeSid(e.name), mtimeMs: st.mtimeMs, size: st.size, sub: true });
                        }
                    }
                } catch { /* vanished */ }
            }));
        }));
        return out;
    }

    /** Parse new bytes of one transcript (incremental, cached by size/mtime). */
    _parseTranscript(info) {
        this._parsing = this._parsing || new Map();
        const running = this._parsing.get(info.file);
        if (running) return running;
        const p = this._parseTranscriptNow(info).finally(() => this._parsing.delete(info.file));
        this._parsing.set(info.file, p);
        return p;
    }

    async _parseTranscriptNow(info) {
        let st = this.files.get(info.file);
        if (st && st.mtimeMs === info.mtimeMs && st.size === info.size) return st;
        if (!st || info.size < st.offset) {
            st = { offset: 0, mtimeMs: 0, size: 0, sid: info.sid, sub: !!info.sub, cwd: null, msgs: new Map() };
            this.files.set(info.file, st);
        }
        if (info.size > st.offset) {
            let fh;
            try {
                fh = await fsp.open(info.file, 'r');
                const len = info.size - st.offset;
                const buf = Buffer.allocUnsafe(len);
                const { bytesRead } = await fh.read(buf, 0, len, st.offset);
                const end = buf.lastIndexOf(0x0a, bytesRead - 1);
                if (end >= 0) {
                    const text = buf.toString('utf8', 0, end);
                    st.offset += end + 1;
                    for (const line of text.split('\n')) this._ingestLine(st, line);
                }
            } catch { /* locked or vanished: try again next time */ }
            finally { if (fh) await fh.close().catch(() => {}); }
        }
        st.mtimeMs = info.mtimeMs;
        st.size = info.size;
        return st;
    }

    _ingestLine(st, line) {
        if (!st.cwd && line.includes('"cwd"')) {
            const m = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
            if (m) { try { st.cwd = JSON.parse('"' + m[1] + '"'); } catch { /* ignore */ } }
        }
        if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
        let o;
        try { o = JSON.parse(line); } catch { return; }
        const msg = o && o.message;
        if (!msg || !msg.usage || o.type !== 'assistant') return;
        const model = msg.model;
        if (!model || model === '<synthetic>') return;
        const u = msg.usage;
        const cc = u.cache_creation || null;
        const cw5m = cc ? num(cc.ephemeral_5m_input_tokens) : num(u.cache_creation_input_tokens);
        const cw1h = cc ? num(cc.ephemeral_1h_input_tokens) : 0;
        const t = {
            input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cw5m, cw1h
        };
        const ts = Date.parse(o.timestamp) || st.mtimeMs || Date.now();
        const id = msg.id || o.requestId || o.uuid;
        if (!id) return;
        st.msgs.set(id, {
            model: normalizeModel(model),
            ts,
            input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: cw5m + cw1h,
            costUsd: costOf(model, t, t.input + t.cacheRead + cw5m + cw1h)
        });
    }

    /**
     * Transcript aggregates per session since sinceMs:
     * Map sid -> { cwd, firstAt, lastAt, models: { model: tokens } }
     * Messages are deduped by id across files (older file wins: resumed
     * sessions can copy earlier history).
     */
    async _transcripts(sinceMs) {
        const key = Math.floor(sinceMs / 60000);
        if (this._scan && this._scanKey === key) return this._scan;
        this._scanKey = key;
        this._scan = (async () => {
            const list = await this._listTranscripts(sinceMs);
            // parse a few at a time to keep the event loop responsive
            for (let i = 0; i < list.length; i += 4) {
                await Promise.all(list.slice(i, i + 4).map(f => this._parseTranscript(f)));
            }
            list.sort((a, b) => (a.sub - b.sub) || (a.mtimeMs - b.mtimeMs));
            const seen = new Set();
            const out = new Map();
            for (const f of list) {
                const st = this.files.get(f.file);
                if (!st) continue;
                let s = out.get(f.sid);
                if (!s) { s = { cwd: null, firstAt: Infinity, lastAt: 0, days: {} }; out.set(f.sid, s); }
                if (!s.cwd && !f.sub && st.cwd) s.cwd = st.cwd;
                for (const [id, m] of st.msgs) {
                    if (seen.has(id)) continue;
                    seen.add(id);
                    if (m.ts < sinceMs) continue;
                    s.firstAt = Math.min(s.firstAt, m.ts);
                    s.lastAt = Math.max(s.lastAt, m.ts);
                    const day = localDay(m.ts);
                    const d = s.days[day] || (s.days[day] = {});
                    addInto(d[m.model] || (d[m.model] = emptyTokens()), m);
                }
                if (!s.cwd && st.cwd) s.cwd = st.cwd;
            }
            for (const [sid, s] of out) if (!s.lastAt) out.delete(sid);
            return out;
        })();
        try { return await this._scan; }
        finally { setTimeout(() => { this._scan = null; }, 0); }
    }

    _transcriptModels(t, startDay) {
        const models = {};
        if (!t) return models;
        for (const [day, d] of Object.entries(t.days)) {
            if (day < startDay) continue;
            for (const [model, b] of Object.entries(d)) addInto(models[model] || (models[model] = emptyTokens()), b);
        }
        return models;
    }

    /* ---------------- public queries ---------------- */

    /**
     * Merge all sources into per-session rows for the range.
     * @param {string} range today|7d|30d
     */
    async collect(range) {
        const { day: startDay, ms: startMs } = rangeStart(range);
        const [statuses, transcripts] = await Promise.all([
            this._loadStatuses(startMs),
            this._transcripts(startMs)
        ]);
        const statusBySid = new Map(statuses.map(s => [s.sessionId, s]));
        const sids = new Set([...statusBySid.keys(), ...transcripts.keys(), ...Object.keys(this.store.otel.sessions)]);
        const rows = [];
        for (const sid of sids) {
            const st = statusBySid.get(sid) || null;
            const tr = transcripts.get(sid) || null;
            const ot = this._otelFor(sid, startDay);
            if (!st && !tr && !ot) continue;

            let models;
            let costUsd;
            let source;
            if (ot) {
                source = 'otel';
                models = ot.models;
                costUsd = Object.values(models).reduce((a, m) => a + m.costUsd, 0);
            } else if (st) {
                source = 'statusline';
                costUsd = this._statusCostInRange(st, startDay);
                models = this._transcriptModels(tr, startDay);
                const est = Object.values(models).reduce((a, m) => a + m.costUsd, 0);
                if (est > 0) {
                    const k = costUsd / est;   // scale breakdown to the authoritative total
                    for (const m of Object.values(models)) m.costUsd *= k;
                } else if (costUsd > 0 && st.modelId) {
                    models = { [st.modelId]: { ...emptyTokens(), costUsd } };
                }
            } else {
                source = 'transcript';
                models = this._transcriptModels(tr, startDay);
                costUsd = Object.values(models).reduce((a, m) => a + m.costUsd, 0);
            }

            const updatedMs = Math.max(st ? st.updatedMs : 0, tr ? tr.lastAt : 0, ot ? ot.lastAt : 0);
            if (updatedMs < startMs) continue;
            const cwd = (st && (st.projectDir || st.cwd)) || (tr && tr.cwd) || null;
            const modelList = Object.entries(models).map(([model, m]) => ({
                model, label: modelLabel(model),
                input: Math.round(m.input), output: Math.round(m.output),
                cacheWrite: Math.round(m.cacheWrite), cacheRead: Math.round(m.cacheRead),
                costUsd: round(m.costUsd)
            })).sort((a, b) => b.costUsd - a.costUsd);
            const topModel = st && st.modelName ? st.modelName : (modelList[0] ? modelList[0].label : null);
            rows.push({
                sessionId: sid,
                cwd: (st && st.cwd) || (tr && tr.cwd) || null,
                project: this.projectFor(cwd),
                model: topModel,
                costUsd: round(costUsd),
                durationMs: st ? st.durationMs : (tr ? Math.max(0, tr.lastAt - tr.firstAt) : null),
                linesAdded: st ? st.linesAdded : null,
                linesRemoved: st ? st.linesRemoved : null,
                contextPct: st ? st.contextPct : null,
                estimated: source === 'transcript',
                source,
                startedAt: tr && Number.isFinite(tr.firstAt) ? new Date(tr.firstAt).toISOString()
                    : ot ? new Date(ot.firstAt).toISOString() : null,
                updatedAt: new Date(updatedMs).toISOString(),
                models: modelList
            });
        }
        rows.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
        return rows;
    }

    async sessions(range) {
        range = normalizeRange(range, '30d');
        return { range, sessions: await this.collect(range) };
    }

    async summary(range) {
        range = normalizeRange(range, 'today');
        const rows = await this.collect(range);
        const byProject = new Map();
        const byModel = new Map();
        const tok = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
        let costUsd = 0;
        let sessions = 0;
        let estimatedCost = 0;
        for (const r of rows) {
            if (r.costUsd <= 0 && !r.models.length) continue;
            sessions++;
            costUsd += r.costUsd;
            if (r.estimated) estimatedCost += r.costUsd;
            byProject.set(r.project, (byProject.get(r.project) || 0) + r.costUsd);
            for (const m of r.models) {
                const b = byModel.get(m.model) || { model: m.model, label: m.label, costUsd: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
                b.costUsd += m.costUsd;
                for (const k of TOKEN_KEYS) { b[k] += m[k]; tok[k] += m[k]; }
                byModel.set(m.model, b);
            }
        }
        return {
            range,
            from: new Date(rangeStart(range).ms).toISOString(),
            costUsd: round(costUsd, 4),
            estimatedCostUsd: round(estimatedCost, 4),
            tokens: tok.input + tok.output + tok.cacheWrite + tok.cacheRead,
            tokensByType: tok,
            sessions,
            byProject: [...byProject].map(([project, c]) => ({ project, costUsd: round(c, 4) }))
                .sort((a, b) => b.costUsd - a.costUsd),
            byModel: [...byModel.values()].map(b => ({ ...b, costUsd: round(b.costUsd, 4) }))
                .sort((a, b) => b.costUsd - a.costUsd)
        };
    }
}

module.exports = { ClaudeUsage, PRICES, priceFor, costOf, normalizeModel, modelLabel, rangeStart };
