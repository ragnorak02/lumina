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
    openTerminal,
    runInTerminal,
    openVSCode,
    openInExplorer,
    openUrl,
    openSsh,
    sshExec
};
