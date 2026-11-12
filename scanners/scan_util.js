/* ============================================================
   scanners/scan_util.js — small async helpers shared by the
   project and games scanners (no sync fs, no blocking calls).
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

/** Limit how many async tasks run at once. limit(fn) -> Promise. */
function createLimiter(max) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active >= max || queue.length === 0) return;
        active++;
        const { fn, resolve, reject } = queue.shift();
        Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
    };
    return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

/** Map over items with at most `max` in flight; keeps order. */
async function mapLimit(items, max, fn) {
    const out = new Array(items.length);
    let i = 0;
    const workers = Array.from({ length: Math.min(max, items.length) }, async () => {
        while (i < items.length) {
            const idx = i++;
            out[idx] = await fn(items[idx], idx);
        }
    });
    await Promise.all(workers);
    return out;
}

async function exists(p) {
    try { await fsp.access(p); return true; } catch { return false; }
}

async function statSafe(p) {
    try { return await fsp.stat(p); } catch { return null; }
}

async function readJson(p) {
    try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; }
}

async function readdirSafe(dir) {
    try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

/** Same id rule as the original /api/games (server.js discoverGameFolders). */
function slugify(name) {
    return String(name).toLowerCase().replace(/['\s]+/g, '-').replace(/[^a-z0-9-]/g, '');
}

/* ---- git: at most 4 concurrent processes for the whole server ---- */
const gitLimit = createLimiter(4);
const SEP = '\x1f';

/**
 * Read the last `count` commits of the repo at `dir` (which must contain
 * its own .git). Resolves { branch, commits: [{ hash, date, message }] }
 * or null when git fails. Never rejects.
 */
function gitLog(dir, count = 5) {
    return gitLimit(() => new Promise((resolve) => {
        execFile('git', ['log', '-' + count, '--format=%H' + SEP + '%aI' + SEP + '%s' + SEP + '%D'], {
            cwd: dir, timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024
        }, (err, stdout) => {
            if (err) return resolve(null);
            const lines = String(stdout).trim().split('\n').filter(Boolean);
            let branch = null;
            const commits = lines.map((line) => {
                const [hash, date, message, refs] = line.split(SEP);
                if (branch === null && refs) {
                    const m = refs.match(/HEAD -> ([^,]+)/);
                    if (m) branch = m[1].trim();
                    else if (/^HEAD\b/.test(refs.trim())) branch = 'HEAD';
                }
                return { hash: (hash || '').substring(0, 7), date: date || null, message: message || '' };
            });
            resolve({ branch, commits });
        });
    }));
}

/** True when `target` is `root` or inside it (case-insensitive on Windows). */
function pathInside(root, target) {
    if (!root || !target) return false;
    const rel = path.relative(path.resolve(root), path.resolve(target));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

module.exports = { createLimiter, mapLimit, exists, statSafe, readJson, readdirSafe, slugify, gitLog, pathInside };
