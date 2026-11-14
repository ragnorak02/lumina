/* ============================================================
   server/lib/session-history.js — past Claude Code sessions

   One row per ~/.claude/projects/<slug>/<sid>.jsonl (subagent files are
   not sessions). Metadata comes from the first and last chunks of each
   file only (cached by path + size + mtime); cost / tokens / models come
   from the usage scanner (scanners/claude_usage.js, all-time collect),
   which parses transcripts incrementally anyway, falling back to the
   "cost-state" line Claude Code writes into the transcript.

   Row: { sessionId, project, projectName, projectId, cwd, title, titleSource,
          firstPrompt, firstAt, lastAt, durationMs, gitBranch, sizeBytes, costUsd,
          costSource, tokens, models[], lastMessage, handoff, live, continuedIn, version }
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { readHeadLines, readTailLines, yieldLoop } = require('./transcript-reader');
const { modelLabel } = require('../../scanners/claude_usage');

const PROJECTS_DIR = process.env.LUMINA_CLAUDE_PROJECTS_DIR
    ? path.resolve(process.env.LUMINA_CLAUDE_PROJECTS_DIR)
    : path.join(os.homedir(), '.claude', 'projects');

const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEAD_STEPS = [64 * 1024, 1024 * 1024, 4 * 1024 * 1024];
const TAIL_STEPS = [512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024];
const LAST_MSG_LEN = 600;
const PROMPT_LEN = 300;
const COST_TTL_MS = 20000;
const PROJECTS_TTL_MS = 60000;

// "To pick up in a new session…" style lines at the end of a session (strong first, then weak)
const HANDOFF_STRONG = /(to pick (this |it |things |the work )?up|pick (this |it )?up (in|from) a (new|fresh) session|in a (new|fresh) session|(new|next) session (can|should) start|claude --resume|to continue (this |the work )?(in|from) a (new|fresh))/i;
const HANDOFF_WEAK = /(next session|hand-?off|resume (this |it )?(with|from|in))/i;

function normPath(p) {
    return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function clip(s, n) {
    s = String(s || '').trim();
    return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

function isRealPrompt(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    if (t.startsWith('<')) return false;                        // <command-name>, <system-reminder>, <local-command-...>
    if (/^caveat:/i.test(t)) return false;
    if (/^\[request interrupted/i.test(t)) return false;
    return true;
}

/** First real prompt text in a user line (skips meta / reminders / tool results). */
function promptOf(o) {
    if (!o || o.type !== 'user' || o.isMeta || o.isSidechain) return null;
    const c = o.message && o.message.content;
    if (typeof c === 'string') return isRealPrompt(c) ? c : null;
    if (!Array.isArray(c)) return null;
    const parts = c.filter(b => b && b.type === 'text' && isRealPrompt(b.text)).map(b => b.text);
    return parts.length ? parts.join(' ') : null;
}

function parseLine(raw) {
    try { return JSON.parse(raw); } catch { return null; }
}

/** Read the file head: cwd, branch, version, first timestamp, first prompt, early titles. */
async function readHead(file, size) {
    const out = { cwd: null, gitBranch: null, version: null, firstAt: null, firstPrompt: null, aiTitle: null, agentName: null };
    for (const bytes of HEAD_STEPS) {
        const { lines, complete } = await readHeadLines(file, bytes, size);
        for (const raw of lines) {
            const needPrompt = !out.firstPrompt && raw.includes('"type":"user"');
            const meta = raw.includes('"cwd":"') || raw.includes('"timestamp":"') || raw.includes('"ai-title"') || raw.includes('"agent-name"');
            if (!needPrompt && !(meta && (!out.cwd || !out.firstAt || !out.aiTitle || !out.agentName))) continue;
            const o = parseLine(raw);
            if (!o) continue;
            if (!out.cwd && o.cwd) out.cwd = o.cwd;
            if (!out.gitBranch && o.gitBranch) out.gitBranch = o.gitBranch;
            if (!out.version && o.version) out.version = o.version;
            if (!out.firstAt && o.timestamp && o.type !== 'continued-in') out.firstAt = o.timestamp;
            if (o.type === 'ai-title' && o.aiTitle && !out.aiTitle) out.aiTitle = o.aiTitle;
            if (o.type === 'agent-name' && o.agentName && !out.agentName) out.agentName = o.agentName;
            if (needPrompt) { const p = promptOf(o); if (p) out.firstPrompt = p.replace(/\s+/g, ' ').trim(); }
        }
        if ((out.firstPrompt && out.cwd) || complete) break;
        await yieldLoop();
    }
    return out;
}

/** Read the file tail: last activity, latest titles, cost-state, last assistant message. */
async function readTail(file, size) {
    let out = null;
    for (const bytes of TAIL_STEPS) {
        const { lines, complete } = await readTailLines(file, bytes, size);
        out = { lastAt: null, gitBranch: null, cwd: null, aiTitle: null, agentName: null, lastPrompt: null, costState: null, continuedIn: null, lastMessage: null, version: null };
        let lastMsgId = null;
        let lastParts = null;
        for (let i = lines.length - 1; i >= 0; i--) {
            const raw = lines[i];
            const wantAsst = lastParts === null || lastMsgId !== null;
            const interesting = raw.includes('"timestamp":"') && !out.lastAt ||
                raw.includes('"ai-title"') && !out.aiTitle ||
                raw.includes('"agent-name"') && !out.agentName ||
                raw.includes('"last-prompt"') && !out.lastPrompt ||
                raw.includes('"cost-state"') && !out.costState ||
                raw.includes('"continued-in"') && !out.continuedIn ||
                raw.includes('"gitBranch"') && !out.gitBranch ||
                wantAsst && raw.includes('"type":"assistant"');
            if (!interesting) continue;
            const o = parseLine(raw);
            if (!o) continue;
            if (!out.lastAt && o.timestamp) out.lastAt = o.timestamp;
            if (!out.gitBranch && o.gitBranch) out.gitBranch = o.gitBranch;
            if (!out.cwd && o.cwd) out.cwd = o.cwd;
            if (!out.version && o.version) out.version = o.version;
            if (o.type === 'ai-title' && !out.aiTitle) out.aiTitle = o.aiTitle || null;
            else if (o.type === 'agent-name' && !out.agentName) out.agentName = o.agentName || null;
            else if (o.type === 'last-prompt' && !out.lastPrompt) out.lastPrompt = o.lastPrompt || null;
            else if (o.type === 'cost-state' && !out.costState) out.costState = o;
            else if (o.type === 'continued-in' && !out.continuedIn) out.continuedIn = o.continuedInSessionId || null;
            else if (o.type === 'assistant' && !o.isSidechain && wantAsst) {
                const msg = o.message || {};
                const texts = Array.isArray(msg.content) ? msg.content.filter(b => b && b.type === 'text' && b.text).map(b => b.text) : [];
                if (lastParts === null) {
                    if (texts.length) { lastParts = texts; lastMsgId = msg.id || null; }
                } else if (lastMsgId && msg.id === lastMsgId) {
                    if (texts.length) lastParts = texts.concat(lastParts);   // same message, earlier block
                } else {
                    lastMsgId = null;                                       // previous message: done
                }
            }
        }
        if (lastParts) out.lastMessage = lastParts.join('\n\n').trim();
        if ((out.lastMessage && out.lastAt) || complete) break;
        await yieldLoop();
    }
    return out;
}

/** The handoff paragraph inside a final message, or null. */
function findHandoff(text) {
    if (!text) return null;
    const lines = String(text).split(/\r?\n/);
    for (const re of [HANDOFF_STRONG, HANDOFF_WEAK]) {
        for (let i = lines.length - 1; i >= 0; i--) {
            if (!re.test(lines[i])) continue;
            const picked = [lines[i]];
            // a heading / "…:" line introduces a block: take the lines that follow it
            if (/:\s*$/.test(lines[i]) || /^#+\s/.test(lines[i])) {
                for (let j = i + 1; j < lines.length && picked.join('\n').length < LAST_MSG_LEN; j++) {
                    if (!lines[j].trim()) { if (picked.length > 1) break; continue; }
                    picked.push(lines[j]);
                }
            }
            return clip(picked.join('\n').replace(/\*\*/g, '').replace(/^#+\s*/, ''), LAST_MSG_LEN);
        }
    }
    return null;
}

/* ============================================================ */

class SessionHistory {
    /**
     * @param {object} o
     * @param {() => Promise<object>} o.getUsage      resolves the shared ClaudeUsage instance
     * @param {() => Promise<Array>}  [o.getProjects] Lumina projects [{id, name, path}]
     * @param {object}                [o.monitor]     ClaudeMonitor (live sessions)
     */
    constructor({ getUsage, getProjects, monitor, projectsDir } = {}) {
        this.getUsage = getUsage;
        this.getProjectsFn = getProjects || null;
        this.monitor = monitor || null;
        this.projectsDir = projectsDir || PROJECTS_DIR;
        this.meta = new Map();        // file -> { size, mtimeMs, head, tail }
        this.files = new Map();       // sid -> file
        this.costs = null;            // { at, bySid: Map }
        this._costPending = null;
        this.projects = null;         // { at, list }
        this._projPending = null;
        this._refresh = null;
        this.usage = null;
    }

    /* ---------- sources ---------- */

    async _usage() {
        if (!this.usage) this.usage = await this.getUsage();
        return this.usage;
    }

    async _loadCosts() {
        const u = await this._usage();
        const rows = await u.collect('all');
        const bySid = new Map();
        for (const r of rows) bySid.set(r.sessionId, r);
        this.costs = { at: Date.now(), bySid };
        return this.costs;
    }

    /** Cost rows by sid; stale-while-revalidate after the first load. */
    async _costMap() {
        const fresh = this.costs && Date.now() - this.costs.at < COST_TTL_MS;
        if (!fresh && !this._costPending) {
            this._costPending = this._loadCosts()
                .catch(err => { console.error('[HISTORY] cost scan:', err.message); return this.costs || { at: Date.now(), bySid: new Map() }; })
                .finally(() => { this._costPending = null; });
        }
        if (this.costs) return this.costs.bySid;
        return (await this._costPending).bySid;
    }

    async _projectList() {
        if (!this.getProjectsFn) return [];
        const fresh = this.projects && Date.now() - this.projects.at < PROJECTS_TTL_MS;
        if (!fresh && !this._projPending) {
            this._projPending = Promise.resolve(this.getProjectsFn())
                .then(list => { this.projects = { at: Date.now(), list: (list || []).filter(p => p && p.path) }; })
                .catch(() => { this.projects = this.projects || { at: Date.now(), list: [] }; })
                .finally(() => { this._projPending = null; });
        }
        if (!this.projects) await this._projPending;
        return this.projects ? this.projects.list : [];
    }

    /** pid of a running process that owns this session, else null. */
    _liveMap() {
        const live = new Map();
        if (!this.monitor) return live;
        try {
            for (const a of this.monitor.getAgents()) {
                if (a.status !== 'terminated' && a.sessionId) live.set(a.sessionId, a.pid);
            }
        } catch { /* monitor not started */ }
        return live;
    }

    /* ---------- files ---------- */

    async _listFiles() {
        const out = [];
        let dirs = [];
        try { dirs = await fsp.readdir(this.projectsDir, { withFileTypes: true }); } catch { return out; }
        await Promise.all(dirs.filter(d => d.isDirectory()).map(async (d) => {
            const dir = path.join(this.projectsDir, d.name);
            let names = [];
            try { names = await fsp.readdir(dir); } catch { return; }
            await Promise.all(names.map(async (n) => {
                if (!n.endsWith('.jsonl')) return;
                const sid = n.slice(0, -6);
                if (!SID_RE.test(sid)) return;
                const file = path.join(dir, n);
                try {
                    const st = await fsp.stat(file);
                    if (st.isFile() && st.size > 0) out.push({ file, sid, slug: d.name, size: st.size, mtimeMs: st.mtimeMs });
                } catch { /* vanished */ }
            }));
        }));
        return out;
    }

    async _readMeta(f) {
        let m = this.meta.get(f.file);
        if (m && m.size === f.size && m.mtimeMs === f.mtimeMs) return m;
        // The head never changes while a transcript grows: keep it unless the file shrank.
        const head = m && f.size >= m.size && m.head.firstPrompt ? m.head : await readHead(f.file, f.size);
        const tail = await readTail(f.file, f.size);
        m = { size: f.size, mtimeMs: f.mtimeMs, sid: f.sid, slug: f.slug, head, tail };
        this.meta.set(f.file, m);
        return m;
    }

    /** Re-stat every transcript and re-read the ones that changed (deduped). */
    refresh() {
        if (this._refresh) return this._refresh;
        this._refresh = (async () => {
            const list = await this._listFiles();
            const seen = new Set();
            let n = 0;
            for (const f of list) {
                seen.add(f.file);
                this.files.set(f.sid, f.file);
                const m = this.meta.get(f.file);
                if (m && m.size === f.size && m.mtimeMs === f.mtimeMs) continue;
                try { await this._readMeta(f); } catch (err) { console.warn('[HISTORY] read', f.file, err.message); }
                if (++n % 4 === 0) await yieldLoop();
            }
            for (const k of [...this.meta.keys()]) if (!seen.has(k)) this.meta.delete(k);
            for (const [sid, file] of [...this.files]) if (!seen.has(file)) this.files.delete(sid);
            return list;
        })().finally(() => { this._refresh = null; });
        return this._refresh;
    }

    /* ---------- rows ---------- */

    _matchProject(cwd, projects) {
        if (!cwd) return null;
        const c = normPath(cwd);
        let best = null;
        for (const p of projects) {
            const pp = normPath(p.path);
            if (c === pp || c.startsWith(pp + '\\')) {
                if (!best || pp.length > normPath(best.path).length) best = p;
            }
        }
        return best;
    }

    _row(m, ctx) {
        const { usage, costs, projects, live } = ctx;
        const h = m.head, t = m.tail;
        const cwd = h.cwd || t.cwd || null;
        const cost = costs.get(m.sid) || null;
        const proj = this._matchProject(cwd, projects);
        const projectKey = cost ? cost.project : (usage ? usage.projectFor(cwd) : (cwd ? path.basename(cwd) : 'unknown'));

        let title = null, titleSource = null;
        const custom = t.agentName || h.agentName;
        const ai = t.aiTitle || h.aiTitle;
        if (custom) { title = custom; titleSource = 'custom'; }
        else if (ai) { title = ai; titleSource = 'ai'; }
        else if (h.firstPrompt) { title = clip(h.firstPrompt, 120); titleSource = 'prompt'; }
        else if (t.lastPrompt) { title = clip(t.lastPrompt, 120); titleSource = 'prompt'; }

        let costUsd = null, tokens = null, models = [], costSource = null;
        if (cost) {
            costUsd = cost.costUsd;
            costSource = cost.source;
            tokens = cost.models.reduce((s, x) => s + x.input + x.output + x.cacheRead + x.cacheWrite, 0);
            models = cost.models.map(x => x.label);
        }
        const cs = t.costState;
        if (cs && (costUsd === null || (costSource === 'transcript' && Number(cs.totalCostUSD) > costUsd))) {
            costUsd = Math.round(Number(cs.totalCostUSD || 0) * 1e6) / 1e6;
            costSource = 'cost-state';
            if (cs.modelUsage && typeof cs.modelUsage === 'object') {
                const mu = Object.entries(cs.modelUsage);
                if (!models.length) models = mu.map(([id]) => modelLabel(id));
                if (tokens === null) tokens = mu.reduce((s, [, v]) => s + (v.inputTokens || 0) + (v.outputTokens || 0) + (v.cacheReadInputTokens || 0) + (v.cacheCreationInputTokens || 0), 0);
            }
        }

        const firstAt = h.firstAt || (cost && cost.startedAt) || null;
        const lastAt = t.lastAt || new Date(m.mtimeMs).toISOString();
        const firstMs = Date.parse(firstAt) || 0, lastMs = Date.parse(lastAt) || 0;
        return {
            sessionId: m.sid,
            project: projectKey,
            projectName: proj ? proj.name : projectKey,
            projectId: proj ? proj.id : null,
            cwd,
            title,
            titleSource,
            firstPrompt: h.firstPrompt ? clip(h.firstPrompt, PROMPT_LEN) : null,
            firstAt,
            lastAt,
            durationMs: cost && cost.source === 'statusline' && cost.durationMs ? cost.durationMs : (firstMs && lastMs ? Math.max(0, lastMs - firstMs) : null),
            gitBranch: t.gitBranch || h.gitBranch || null,
            sizeBytes: m.size,
            costUsd,
            costSource,
            tokens,
            models,
            lastMessage: t.lastMessage ? clip(t.lastMessage, LAST_MSG_LEN) : null,
            handoff: findHandoff(t.lastMessage),
            live: live.get(m.sid) || null,
            continuedIn: t.continuedIn || null,
            version: t.version || h.version || null
        };
    }

    async _ctx() {
        const [costs, projects] = await Promise.all([this._costMap(), this._projectList()]);
        let usage = null;
        try { usage = await this._usage(); } catch { /* no usage scanner */ }
        return { usage, costs, projects, live: this._liveMap() };
    }

    /** All rows, newest first. */
    async rows() {
        await this.refresh();
        const ctx = await this._ctx();
        const out = [];
        for (const m of this.meta.values()) out.push(this._row(m, ctx));
        out.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
        return out;
    }

    /**
     * GET /api/claude/history
     * opts: { project, q, limit (default 50, max 500), before (ISO or ms: rows with lastAt < before) }
     */
    async list(opts = {}) {
        const all = await this.rows();
        let rows = all;
        const total = rows.length;
        const project = String(opts.project || '').trim().toLowerCase();
        if (project) rows = rows.filter(r => [r.project, r.projectName, r.projectId].some(v => v && String(v).toLowerCase() === project));
        const q = String(opts.q || '').trim().toLowerCase();
        if (q) {
            const words = q.split(/\s+/).filter(Boolean);
            rows = rows.filter(r => {
                const hay = [r.title, r.firstPrompt, r.lastMessage, r.project, r.projectName, r.cwd, r.gitBranch, r.sessionId].filter(Boolean).join(' ').toLowerCase();
                return words.every(w => hay.includes(w));
            });
        }
        if (opts.before) {
            const b = /^\d+$/.test(String(opts.before)) ? Number(opts.before) : Date.parse(opts.before);
            if (Number.isFinite(b)) rows = rows.filter(r => (Date.parse(r.lastAt) || 0) < b);
        }
        const matched = rows.length;
        const limit = Math.max(1, Math.min(500, Number(opts.limit) || 50));
        const page = rows.slice(0, limit);
        return {
            sessions: page,
            total,
            matched,
            nextBefore: matched > limit && page.length ? page[page.length - 1].lastAt : null,
            projects: [...new Set(all.map(r => r.project))].sort((a, b) => a.localeCompare(b))
        };
    }

    /** One row or null. */
    async get(sid) {
        if (!SID_RE.test(String(sid || ''))) return null;
        await this.refresh();
        const file = this.files.get(sid);
        const m = file && this.meta.get(file);
        if (!m) return null;
        return this._row(m, await this._ctx());
    }

    /** Transcript path for a sid (null when unknown). */
    async fileFor(sid) {
        if (!SID_RE.test(String(sid || ''))) return null;
        if (!this.files.has(sid)) await this.refresh();
        return this.files.get(sid) || null;
    }

    /** Title for a sid from cached metadata only (no I/O). */
    cachedTitle(sid) {
        const file = this.files.get(sid);
        const m = file && this.meta.get(file);
        if (!m) return null;
        return m.tail.agentName || m.head.agentName || m.tail.aiTitle || m.head.aiTitle || (m.head.firstPrompt ? clip(m.head.firstPrompt, 120) : null);
    }
}

module.exports = { SessionHistory, SID_RE, findHandoff, PROJECTS_DIR };
