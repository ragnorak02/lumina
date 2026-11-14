/* ============================================================
   server/lib/insights-store.js — saved session insights

   data/session-insights/<project-slug>/<sid>.json  (data/ is gitignored)
     { version, savedAt, reason, sessionId, project, transcript: {size, mtimeMs},
       insights (server/lib/session-insights.js), history (session-history row),
       changes (server/lib/git-changes.js for the session's time window) }

   Saved for running sessions on a timer (only when the transcript changed
   since the last save) and once when a session ends. Only *.json files
   inside the folder are ever deleted. All paths go through resolveInside.
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { resolveInside } = require('./safe-path');

const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAVE_EVERY_MS = 5 * 60 * 1000;
const END_DELAY_MS = 4000;
// Commits made shortly after a session's last message still belong to it
const WINDOW_PAD_BEFORE_MS = 60 * 1000;
const WINDOW_PAD_AFTER_MS = 10 * 60 * 1000;

function slugOf(project) {
    return String(project || 'unknown').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'unknown';
}

class InsightsStore {
    /**
     * @param {object} o
     * @param {string} o.dir          data/session-insights
     * @param {object} o.history      SessionHistory
     * @param {object} o.insights     server/lib/session-insights.js
     * @param {Function} o.changesFor (row, { live }) -> git changes result
     * @param {object} [o.monitor]    ClaudeMonitor
     */
    constructor({ dir, history, insights, changesFor, monitor }) {
        this.dir = path.resolve(dir);
        this.history = history;
        this.insights = insights;
        this.changesFor = changesFor;
        this.monitor = monitor || null;
        this.lastSaved = new Map();   // sid -> "size:mtimeMs" of the transcript at the last save
        this.saving = new Map();      // sid -> promise
        this.timer = null;
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.saveLive().catch(err => console.error('[INSIGHTS-STORE] timer:', err.message)), SAVE_EVERY_MS);
        if (this.timer.unref) this.timer.unref();
        if (this.monitor && typeof this.monitor.on === 'function') {
            this.monitor.on('agent-ended', (a) => {
                if (!a || !a.sessionId) return;
                const t = setTimeout(() => this.save(a.sessionId, { reason: 'ended', force: true }).catch(err => console.error('[INSIGHTS-STORE] end save:', err.message)), END_DELAY_MS);
                if (t.unref) t.unref();
            });
        }
        // First pass shortly after start so running sessions get a file without waiting 5 min
        const first = setTimeout(() => this.saveLive().catch(() => {}), 30000);
        if (first.unref) first.unref();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Path for one session's file (null when it would leave the folder). */
    fileFor(project, sid) {
        if (!SID_RE.test(String(sid || ''))) return null;
        return resolveInside(this.dir, path.join(slugOf(project), sid + '.json'));
    }

    /** Find an existing saved file for sid in any project folder. */
    async find(sid) {
        if (!SID_RE.test(String(sid || ''))) return null;
        let dirs = [];
        try { dirs = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return null; }
        for (const d of dirs) {
            if (!d.isDirectory()) continue;
            const f = resolveInside(this.dir, path.join(d.name, sid + '.json'));
            if (!f) continue;
            try { await fsp.access(f); return f; } catch { /* next */ }
        }
        return null;
    }

    async _liveSids() {
        const out = [];
        if (!this.monitor) return out;
        try {
            for (const a of this.monitor.getAgents()) if (a.status !== 'terminated' && a.sessionId && SID_RE.test(a.sessionId)) out.push(a.sessionId);
        } catch { /* not started */ }
        return [...new Set(out)];
    }

    /** Timer: save every running session whose transcript changed since the last save. */
    async saveLive() {
        for (const sid of await this._liveSids()) {
            try { await this.save(sid, { reason: 'timer' }); }
            catch (err) { console.error('[INSIGHTS-STORE] save', sid, err.message); }
        }
    }

    /**
     * Build and write one session's file. Skips when the transcript is unchanged
     * since the last save (unless opts.force). Returns { saved, file?, reason? }.
     */
    save(sid, opts = {}) {
        if (this.saving.has(sid)) return this.saving.get(sid);
        const p = this._save(sid, opts).finally(() => this.saving.delete(sid));
        this.saving.set(sid, p);
        return p;
    }

    async _save(sid, opts) {
        if (!SID_RE.test(String(sid || ''))) return { saved: false, reason: 'Invalid session id' };
        const transcript = await this.history.fileFor(sid);
        if (!transcript) return { saved: false, reason: 'Transcript not found' };
        let st;
        try { st = await fsp.stat(transcript); } catch { return { saved: false, reason: 'Transcript not readable' }; }
        const key = st.size + ':' + st.mtimeMs;
        if (!opts.force && this.lastSaved.get(sid) === key) return { saved: false, reason: 'unchanged' };

        const row = await this.history.get(sid);
        if (!row) return { saved: false, reason: 'Session not in history' };
        let insights = null;
        try { insights = await this.insights.insights(sid); } catch (err) { insights = { error: err.message }; }
        let changes = null;
        try { changes = await this.changesFor(row, { live: !!row.live }); } catch (err) { changes = { available: false, reason: err.message }; }

        const file = this.fileFor(row.project, sid);
        if (!file) return { saved: false, reason: 'Invalid path' };
        const doc = {
            version: 1,
            savedAt: new Date().toISOString(),
            reason: opts.reason || 'manual',
            sessionId: sid,
            project: row.project,
            transcript: { size: st.size, mtimeMs: st.mtimeMs },
            history: row,
            insights,
            changes
        };
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const tmp = file + '.' + process.pid + '.tmp';
        await fsp.writeFile(tmp, JSON.stringify(doc, null, 1));
        try { await fsp.rename(tmp, file); }
        catch { await fsp.writeFile(file, JSON.stringify(doc, null, 1)); fsp.unlink(tmp).catch(() => {}); }
        // The project slug can change (e.g. cwd matched differently): drop older copies
        const other = await this.find(sid);
        if (other && path.resolve(other) !== path.resolve(file)) await fsp.unlink(other).catch(() => {});
        this.lastSaved.set(sid, key);
        return { saved: true, file };
    }

    async read(sid) {
        const f = await this.find(sid);
        if (!f) return null;
        try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; }
    }

    async remove(sid) {
        const f = await this.find(sid);
        if (!f) return false;
        await fsp.unlink(f);
        this.lastSaved.delete(sid);
        await this._pruneEmpty(path.dirname(f));
        return true;
    }

    async _pruneEmpty(dir) {
        if (path.resolve(dir) === this.dir || !resolveInside(this.dir, dir)) return;
        try { if (!(await fsp.readdir(dir)).length) await fsp.rmdir(dir); } catch { /* not empty / gone */ }
    }

    /** All saved *.json files: [{ file, sid, project, size, mtimeMs }] */
    async list() {
        const out = [];
        let dirs = [];
        try { dirs = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return out; }
        for (const d of dirs) {
            if (!d.isDirectory()) continue;
            const sub = resolveInside(this.dir, d.name);
            if (!sub) continue;
            let names = [];
            try { names = await fsp.readdir(sub); } catch { continue; }
            for (const n of names) {
                if (!n.endsWith('.json')) continue;
                const f = resolveInside(sub, n);
                if (!f) continue;
                try {
                    const st = await fsp.stat(f);
                    if (st.isFile()) out.push({ file: f, sid: n.slice(0, -5), project: d.name, size: st.size, mtimeMs: st.mtimeMs });
                } catch { /* vanished */ }
            }
        }
        return out;
    }

    async stats() {
        const files = await this.list();
        return {
            count: files.length,
            totalBytes: files.reduce((s, f) => s + f.size, 0),
            folder: this.dir,
            projects: [...new Set(files.map(f => f.project))].sort(),
            sessions: files.map(f => ({ sessionId: f.sid, project: f.project, sizeBytes: f.size, savedAt: new Date(f.mtimeMs).toISOString() }))
                .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
        };
    }

    /** Delete every saved *.json file (nothing else) and empty project folders. */
    async clear() {
        const files = await this.list();
        let removed = 0, bytes = 0;
        for (const f of files) {
            try { await fsp.unlink(f.file); removed++; bytes += f.size; } catch { /* in use */ }
        }
        for (const d of new Set(files.map(f => path.dirname(f.file)))) await this._pruneEmpty(d);
        this.lastSaved.clear();
        return { removed, bytes };
    }
}

module.exports = { InsightsStore, slugOf, WINDOW_PAD_BEFORE_MS, WINDOW_PAD_AFTER_MS };
