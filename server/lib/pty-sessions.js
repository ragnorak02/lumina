/* ============================================================
   server/lib/pty-sessions.js — live Claude terminals owned by the server

   Each terminal is one pseudo-terminal (node-pty, started through
   launch.spawnClaudePty) running `claude` in a project folder.
   Terminals outlive page reloads: output is kept in a capped
   scrollback (last MAX_SCROLLBACK chars) and replayed to every
   viewer that attaches. Viewers are WebSocket clients
   (server/routes/claude-terminal.js); several may watch one
   terminal at once.

   When Lumina exits (plain Node or Electron), every terminal's
   process tree is killed so no claude process is left behind.

   pid = the cmd.exe that runs claude = the pid claude-monitor
   reports for the session, so panels map 1:1 by pid.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

const MAX_SCROLLBACK = 200 * 1024;       // chars kept for replay
const KEEP_EXITED_MS = 30 * 60 * 1000;   // ended terminals stay listed this long
const MAX_CLIENT_BUFFER = 16 * 1024 * 1024; // a viewer this far behind is dropped (it reconnects + replays)
const FLUSH_MS = 8;                      // coalesce pty output into fewer frames

const terms = new Map();                 // id -> Term
let hooksInstalled = false;

class Term {
    constructor(pty, info) {
        this.id = 't' + crypto.randomBytes(5).toString('hex');
        this.pty = pty;
        this.pid = pty.pid;
        this.cwd = info.cwd;
        this.title = info.title || null;
        this.kind = info.kind || 'new';            // new | resume | move
        this.sessionId = info.sessionId || null;   // known for resume/move; else from claude-monitor
        this.startedAt = Date.now();
        this.exitedAt = null;
        this.exitCode = null;
        this.cols = pty.cols;
        this.rows = pty.rows;
        this.chunks = [];
        this.size = 0;
        this.clients = new Set();
        this.pending = '';
        this.flushTimer = null;
        this.endWaiters = [];

        pty.onData((d) => this._onData(d));
        pty.onExit((e) => this._onExit(e));
    }

    _onData(d) {
        this.chunks.push(d);
        this.size += d.length;
        while (this.size > MAX_SCROLLBACK && this.chunks.length > 1) this.size -= this.chunks.shift().length;
        if (this.size > MAX_SCROLLBACK) { // one huge chunk
            const c = this.chunks[0];
            this.chunks[0] = c.slice(c.length - MAX_SCROLLBACK);
            this.size = this.chunks[0].length;
        }
        if (!this.clients.size) return;
        this.pending += d;
        if (!this.flushTimer) this.flushTimer = setTimeout(() => this._flush(), FLUSH_MS);
    }

    _flush() {
        this.flushTimer = null;
        if (!this.pending) return;
        const msg = JSON.stringify({ t: 'o', d: this.pending });
        this.pending = '';
        for (const ws of this.clients) this._send(ws, msg);
    }

    _send(ws, msg) {
        if (ws.readyState !== 1) return;
        if (ws.bufferedAmount > MAX_CLIENT_BUFFER) { try { ws.close(4000, 'Too far behind'); } catch { /* gone */ } return; }
        try { ws.send(msg); } catch { /* gone */ }
    }

    _onExit(e) {
        this._flush();
        this.exitedAt = Date.now();
        this.exitCode = e && typeof e.exitCode === 'number' ? e.exitCode : null;
        const msg = JSON.stringify({ t: 'x', code: this.exitCode });
        for (const ws of this.clients) this._send(ws, msg);
        this.endWaiters.splice(0).forEach(fn => fn());
        console.log(`[TERM] ${this.id} (pid ${this.pid}) ended, code ${this.exitCode}`);
    }

    get running() { return this.exitedAt === null; }

    scrollback() { return this.chunks.join(''); }

    attach(ws) {
        this.clients.add(ws);
        this._send(ws, JSON.stringify({ t: 'replay', d: this.scrollback(), cols: this.cols, rows: this.rows, running: this.running, code: this.exitCode }));
        ws.on('close', () => this.clients.delete(ws));
    }

    write(data) {
        if (!this.running || typeof data !== 'string' || !data) return;
        try { this.pty.write(data); } catch (err) { console.error(`[TERM] ${this.id} write:`, err.message); }
    }

    resize(cols, rows) {
        cols = parseInt(cols, 10); rows = parseInt(rows, 10);
        if (!this.running || !(cols >= 20 && cols <= 500 && rows >= 5 && rows <= 200)) return;
        if (cols === this.cols && rows === this.rows) return;
        try { this.pty.resize(cols, rows); this.cols = cols; this.rows = rows; }
        catch (err) { console.error(`[TERM] ${this.id} resize:`, err.message); }
    }

    /** End the process (whole console tree). Resolves when it has exited (or after timeoutMs). */
    kill(timeoutMs = 5000) {
        if (!this.running) return Promise.resolve();
        // taskkill /T ends cmd.exe + claude.exe + their tool shells; the pty then
        // exits by itself. (node-pty's own kill() forks a console-list helper
        // that often fails with "AttachConsole failed", so it is only a fallback.)
        return new Promise((resolve) => {
            const t = setTimeout(() => {
                try { this.pty.kill(); } catch { /* already closed */ }
                resolve();
            }, timeoutMs);
            this.endWaiters.push(() => { clearTimeout(t); resolve(); });
            execFile('taskkill', ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {});
        });
    }

    toJSON() {
        return {
            id: this.id, pid: this.pid, cwd: this.cwd, title: this.title, kind: this.kind,
            sessionId: this.sessionId, running: this.running,
            startedAt: new Date(this.startedAt).toISOString(),
            exitedAt: this.exitedAt ? new Date(this.exitedAt).toISOString() : null,
            exitCode: this.exitCode, cols: this.cols, rows: this.rows, viewers: this.clients.size
        };
    }
}

function killTreeSync(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); }
    catch { /* already gone */ }
}

/** Kill every running terminal now (sync: safe inside process 'exit'). */
function killAllSync() {
    for (const t of terms.values()) {
        if (!t.running) continue;
        killTreeSync(t.pid);
    }
}

function installExitHooks() {
    if (hooksInstalled) return;
    hooksInstalled = true;
    process.on('exit', killAllSync);
    // A signal's default action skips 'exit' handlers: clean up, then exit as before.
    // (Electron also calls killAllSync from app 'will-quit', see electron-main.js.)
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
        try {
            process.on(sig, () => { killAllSync(); process.exit(sig === 'SIGINT' ? 130 : 143); });
        } catch { /* signal not supported here */ }
    }
}

function prune() {
    const now = Date.now();
    for (const [id, t] of terms) if (!t.running && !t.clients.size && now - t.exitedAt > KEEP_EXITED_MS) terms.delete(id);
}

/** Register a freshly spawned pty. */
function add(pty, info) {
    installExitHooks();
    prune();
    const t = new Term(pty, info);
    terms.set(t.id, t);
    console.log(`[TERM] ${t.id} started (pid ${t.pid}) in ${t.cwd}`);
    return t;
}

function get(id) { return terms.get(String(id)) || null; }
function byPid(pid) {
    for (const t of terms.values()) if (t.pid === pid && t.running) return t;
    return null;
}
function list() { prune(); return [...terms.values()]; }
function remove(id) {
    const t = get(id);
    if (!t || t.running) return false;
    for (const ws of t.clients) { try { ws.close(1000, 'Removed'); } catch { /* gone */ } }
    terms.delete(t.id);
    return true;
}

module.exports = { add, get, byPid, list, remove, killAllSync, MAX_SCROLLBACK };
