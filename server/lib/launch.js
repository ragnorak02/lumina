/* ============================================================
   server/lib/launch.js — the only place Lumina starts processes
   for the user (terminals, Claude Code, VS Code, Explorer, SSH).

   Every path is validated before it reaches cmd.exe: it must exist,
   be a directory (or file for reveal) and contain none of the cmd
   metacharacters in CMD_UNSAFE. Arguments are always quoted.

   Claude windows keep the `cmd /k "cd /d "<dir>" && claude ..."`
   shape because scripts/claude-monitor.js reads the working
   directory from that command line.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const { exec, execFile } = require('child_process');
const { isCmdSafePath } = require('./safe-path');

class LaunchError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

function assertDir(dir) {
    if (!isCmdSafePath(dir)) throw new LaunchError('Path contains characters that cannot be launched safely');
    let st;
    try { st = fs.statSync(dir); } catch { throw new LaunchError('Folder not found: ' + dir, 404); }
    if (!st.isDirectory()) throw new LaunchError('Not a folder: ' + dir);
    return path.resolve(dir);
}

/** Window titles only keep a conservative character set. */
function safeTitle(title) {
    return String(title || 'Lumina').replace(/[^A-Za-z0-9 ._'()\-·]/g, '').slice(0, 60) || 'Lumina';
}

function run(cmd, label) {
    return new Promise((resolve) => {
        exec(cmd, { windowsHide: true }, (err) => {
            if (err) console.error(`[LAUNCH] ${label} failed:`, err.message);
            resolve(!err);
        });
    });
}

/**
 * Open a new console window running Claude Code in `dir`.
 * opts.skipPermissions adds --dangerously-skip-permissions.
 */
async function openClaude(dir, opts = {}) {
    const abs = assertDir(dir);
    const flags = opts.skipPermissions ? ' --dangerously-skip-permissions' : '';
    const title = safeTitle('Claude · ' + (opts.title || path.basename(abs)));
    const cmd = `start "${title}" cmd /k "cd /d "${abs}" && claude${flags}"`;
    console.log(`[LAUNCH] Claude in ${abs}`);
    await run(cmd, 'claude');
    return { dir: abs };
}

const RESUME_SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Open a new console window in `dir` running `claude --resume <sessionId>`.
 * Same command shape as openClaude so claude-monitor can read the folder.
 */
async function resumeClaude(dir, sessionId, opts = {}) {
    const abs = assertDir(dir);
    if (!RESUME_SID_RE.test(String(sessionId || ''))) throw new LaunchError('Invalid session id');
    const flags = opts.skipPermissions ? ' --dangerously-skip-permissions' : '';
    const title = safeTitle('Claude · ' + (opts.title || path.basename(abs)));
    const cmd = `start "${title}" cmd /k "cd /d "${abs}" && claude --resume ${sessionId}${flags}"`;
    console.log(`[LAUNCH] Claude --resume ${sessionId} in ${abs}`);
    await run(cmd, 'claude-resume');
    return { dir: abs, sessionId };
}

/* ---- Claude Code inside a pseudo-terminal (live terminal in Lumina) ----
   node-pty 1.1.0 ships N-API prebuilds (prebuilds/win32-x64), so the same
   binary loads in plain Node and in Electron's main process. Loaded lazily:
   if it is missing, everything else in Lumina keeps working. */
let ptyMod = null;
let ptyLoadError = null;
function loadPty() {
    if (ptyMod || ptyLoadError) return ptyMod;
    try { ptyMod = require('node-pty'); }
    catch (err) { ptyLoadError = err; console.error('[LAUNCH] node-pty did not load:', err.message); }
    return ptyMod;
}
function ptyStatus() {
    loadPty();
    return { available: !!ptyMod, error: ptyLoadError ? ptyLoadError.message : null };
}

// Variables that tie a process to the Claude session that started Lumina.
// A pty child must not inherit them (nested-session refusal, wrong CLAUDE_PID
// in the status line, messaging sockets of another session).
const SESSION_ENV_RE = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|ELECTRON_RUN_AS_NODE|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|SESSION_ATTENDED|ENTRYPOINT|EXECPATH|MESSAGING_SOCKET|MESSAGING_TOKEN|SSE_PORT))$/i;
function ptyEnv() {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!SESSION_ENV_RE.test(k) && typeof v === 'string') env[k] = v;
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    return env;
}

/**
 * Start Claude Code in `dir` inside a pseudo-terminal and return the IPty.
 * Same command shape as openClaude (cmd ... "cd /d "<dir>" && claude ...") so
 * claude-monitor reads the folder from the command line and reports the
 * cmd.exe pid, which is pty.pid. `/c` ends the pty when claude exits.
 * opts: { resume: sessionId, skipPermissions, cols, rows }
 */
function spawnClaudePty(dir, opts = {}) {
    const abs = assertDir(dir);
    const pty = loadPty();
    if (!pty) throw new LaunchError('Live terminals are not available (node-pty did not load: ' + (ptyLoadError && ptyLoadError.message) + ')', 501);
    const args = [];
    if (opts.resume !== undefined && opts.resume !== null) {
        if (!RESUME_SID_RE.test(String(opts.resume))) throw new LaunchError('Invalid session id');
        args.push('--resume', String(opts.resume));
    }
    if (opts.skipPermissions) args.push('--dangerously-skip-permissions');
    const cols = Math.max(20, Math.min(500, parseInt(opts.cols, 10) || 120));
    const rows = Math.max(5, Math.min(200, parseInt(opts.rows, 10) || 32));
    const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    // abs passed assertDir (no cmd metacharacters); args are fixed words + a regex-checked id
    const commandLine = `/d /s /c "cd /d "${abs}" && claude${args.length ? ' ' + args.join(' ') : ''}"`;
    console.log(`[LAUNCH] Claude (Lumina terminal)${opts.resume ? ' --resume ' + opts.resume : ''} in ${abs}`);
    return pty.spawn(cmdExe, commandLine, { name: 'xterm-256color', cols, rows, cwd: abs, env: ptyEnv() });
}

/**
 * Run git non-interactively in `dir` and capture its output.
 * execFile (no shell), fixed executable, timeout, bounded output.
 * Resolves { ok, code, stdout, stderr, missing } — missing = git not installed.
 */
function gitCapture(dir, args, opts = {}) {
    const abs = assertDir(dir);
    if (!Array.isArray(args) || !args.every(a => typeof a === 'string' && ![...a].some(ch => ch.charCodeAt(0) < 32))) {
        return Promise.reject(new LaunchError('Invalid git arguments'));
    }
    return new Promise((resolve) => {
        execFile('git', args, {
            cwd: abs,
            timeout: opts.timeoutMs || 10000,
            maxBuffer: opts.maxBuffer || 16 * 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
        }, (err, stdout, stderr) => {
            const missing = !!(err && err.code === 'ENOENT');
            const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
            resolve({ ok: !err, code, stdout: String(stdout || ''), stderr: String(stderr || ''), missing, timedOut: !!(err && err.killed) });
        });
    });
}

/** Open a plain cmd window in `dir`. */
async function openTerminal(dir, opts = {}) {
    const abs = assertDir(dir);
    const title = safeTitle(opts.title || path.basename(abs));
    await run(`start "${title}" /D "${abs}" cmd`, 'terminal');
    return { dir: abs };
}

/** Open a cmd window that runs `command` in `dir` (e.g. "npm run dev"). */
async function runInTerminal(dir, command, opts = {}) {
    const abs = assertDir(dir);
    if (typeof command !== 'string' || !/^[A-Za-z0-9 ._:\-=/\\@]+$/.test(command)) {
        throw new LaunchError('Run command contains unsupported characters');
    }
    const title = safeTitle(opts.title || path.basename(abs));
    await run(`start "${title}" /D "${abs}" cmd /k ${command}`, 'run');
    return { dir: abs, command };
}

/** Open VS Code on `dir`. */
async function openVSCode(dir) {
    const abs = assertDir(dir);
    await run(`code "${abs}"`, 'vscode');
    return { dir: abs };
}

/** Open Explorer on a folder, or select a file in its folder. */
function openInExplorer(target) {
    if (!isCmdSafePath(target)) throw new LaunchError('Path contains characters that cannot be opened safely');
    let st;
    try { st = fs.statSync(target); } catch { throw new LaunchError('Path not found: ' + target, 404); }
    const abs = path.resolve(target);
    const args = st.isFile() ? ['/select,' + abs] : [abs];
    // explorer.exe returns exit code 1 even on success, so ignore errors
    execFile('explorer.exe', args, { windowsHide: true }, () => {});
    return { path: abs };
}

/** Open a URL in the default browser (http/https only). */
function openUrl(url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new LaunchError('Invalid URL'); }
    if (!/^https?:$/.test(parsed.protocol)) throw new LaunchError('Only http(s) URLs can be opened');
    execFile('explorer.exe', [parsed.toString()], { windowsHide: true }, () => {});
    return { url: parsed.toString() };
}

const HOST_RE = /^[A-Za-z0-9.\-]+$/;
const USER_RE = /^[A-Za-z0-9._\-]+$/;

/** Open an interactive SSH session in a new console window. */
async function openSsh(user, host, opts = {}) {
    if (!HOST_RE.test(host || '') || !USER_RE.test(user || '')) throw new LaunchError('Invalid SSH target');
    const title = safeTitle(opts.title || `SSH ${user}@${host}`);
    await run(`start "${title}" cmd /k ssh ${user}@${host}`, 'ssh');
    return { target: `${user}@${host}` };
}

/**
 * Run one non-interactive SSH command and resolve with stdout.
 * BatchMode avoids password prompts; ConnectTimeout keeps it short.
 */
function sshExec(user, host, remoteCommand, timeoutMs = 8000) {
    if (!HOST_RE.test(host || '') || !USER_RE.test(user || '')) {
        return Promise.reject(new LaunchError('Invalid SSH target'));
    }
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new',
        `${user}@${host}`, remoteCommand];
    return new Promise((resolve, reject) => {
        execFile('ssh', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
            if (err) return reject(new LaunchError((stderr || err.message || '').trim() || 'SSH failed', 502));
            resolve(String(stdout));
        });
    });
}

module.exports = {
    LaunchError,
    openClaude,
    resumeClaude,
    spawnClaudePty,
    ptyStatus,
    RESUME_SID_RE,
    gitCapture,
    openTerminal,
    runInTerminal,
    openVSCode,
    openInExplorer,
    openUrl,
    openSsh,
    sshExec
};
