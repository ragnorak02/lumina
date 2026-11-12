/* ============================================================
   server/lib/safe-path.js — keep request paths inside a root
   ============================================================ */
'use strict';

const path = require('path');

/**
 * Resolve `p` against `root` and return the absolute path only if it
 * stays inside `root` (or is root itself). Returns null otherwise.
 * Absolute `p` values are accepted only when they are inside root.
 */
function resolveInside(root, p) {
    if (p === undefined || p === null) return null;
    const rootAbs = path.resolve(root);
    let target;
    try {
        target = path.resolve(rootAbs, String(p));
    } catch {
        return null;
    }
    const rel = path.relative(rootAbs, target);
    if (rel === '') return target;
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return target;
}

/** True when `target` is `root` or inside it. */
function isInside(root, target) {
    return resolveInside(root, target) !== null;
}

/**
 * Characters that are unsafe to place inside a cmd.exe command line,
 * even when quoted. Windows paths can legally contain some of these
 * (% & ^ !), so launches refuse such paths instead of escaping them.
 */
const CMD_UNSAFE = /["%&|<>^!\r\n]/;

function isCmdSafePath(p) {
    return typeof p === 'string' && p.length > 0 && !CMD_UNSAFE.test(p);
}

module.exports = { resolveInside, isInside, isCmdSafePath };
