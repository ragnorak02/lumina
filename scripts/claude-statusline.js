#!/usr/bin/env node
/* ============================================================
   scripts/claude-statusline.js — Claude Code statusLine command
   Claude Code pipes a JSON snapshot of the session to stdin after
   each assistant message. We:
     1. save it to data/claude-status/<session_id>.json (atomic),
        adding receivedAt + a small "lumina" block that tracks
        cumulative cost across process restarts and per-day baselines
     2. keep data/claude-status/_latest-rate-limits.json up to date
     3. print one short status line
   Rules: dependency-free, fast, never crash, never print a stack.
   Setup: docs/claude-usage-setup.md
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const STATUS_DIR = path.join(__dirname, '..', 'data', 'claude-status');

process.on('uncaughtException', () => {
    try { process.stdout.write('Claude\n'); } catch { /* ignore */ }
    process.exit(0);
});

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function localDay(ms) {
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmp, data);
        try {
            fs.renameSync(tmp, file);
        } catch {
            // Windows: rename over a file another process has open can fail
            fs.writeFileSync(file, data);
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        }
    } catch {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Track cumulative totals across restarts of the same session id. */
function luminaBlock(prev, input, nowMs) {
    const cost = input.cost || {};
    const cur = {
        costUsd: num(cost.total_cost_usd) || 0,
        durationMs: num(cost.total_duration_ms) || 0,
        apiDurationMs: num(cost.total_api_duration_ms) || 0,
        linesAdded: num(cost.total_lines_added) || 0,
        linesRemoved: num(cost.total_lines_removed) || 0
    };
    const p = prev && prev.lumina ? prev.lumina : null;
    const base = p && p.base ? { ...p.base } : { costUsd: 0, durationMs: 0, apiDurationMs: 0, linesAdded: 0, linesRemoved: 0 };
    const lastRaw = p && p.raw ? p.raw : null;
    // Counter went backwards -> new process for the same session (e.g. resume)
    if (lastRaw && cur.costUsd + 1e-9 < (lastRaw.costUsd || 0)) {
        for (const k of Object.keys(base)) base[k] += lastRaw[k] || 0;
    }
    const total = {};
    for (const k of Object.keys(cur)) total[k] = Math.round((base[k] + cur[k]) * 1e6) / 1e6;

    const today = localDay(nowMs);
    const dayStart = p && p.dayStart ? { ...p.dayStart } : {};
    const firstSeenDay = (p && p.firstSeenDay) || today;
    // Cost already spent before today's first message = last total seen on an earlier day
    if (!(today in dayStart)) dayStart[today] = p && p.total ? (p.total.costUsd || 0) : 0;
    // Keep ~40 days of baselines
    const keys = Object.keys(dayStart).sort();
    while (keys.length > 40) delete dayStart[keys.shift()];

    return { base, raw: cur, total, dayStart, firstSeenDay };
}

/** Process identity for scripts/claude-monitor.js (session -> process binding).
 *  CLAUDE_PID is set by Claude Code in the environment of child processes and
 *  names the claude.exe that owns this session; ppid is the fallback (it may be
 *  a short-lived shell). Pure env/process reads: no spawning, ~0 ms. */
function procInfo() {
    const out = { ppid: num(process.ppid) };
    try {
        const cp = num(process.env.CLAUDE_PID);
        if (cp && cp > 0) out.claudePid = cp;
        const ep = process.env.CLAUDE_CODE_ENTRYPOINT;
        if (ep) out.entrypoint = String(ep).slice(0, 40);
    } catch { /* ignore */ }
    return out;
}

function pctLeft(win) {
    const used = win ? num(win.used_percentage) : null;
    if (used === null) return null;
    const resetsAt = num(win.resets_at);
    if (resetsAt && resetsAt * 1000 < Date.now()) return 100; // window already reset
    return Math.max(0, Math.min(100, Math.round(100 - used)));
}

function statusText(input, lumina) {
    const parts = [];
    const m = input.model || {};
    const name = m.display_name || m.id;
    if (name) parts.push(String(name));
    const cost = lumina ? lumina.total.costUsd : num(input.cost && input.cost.total_cost_usd);
    if (cost !== null && cost !== undefined) parts.push('$' + cost.toFixed(2));
    const rl = input.rate_limits || {};
    const five = pctLeft(rl.five_hour);
    if (five !== null) parts.push(`5h ${five}% left`);
    const week = pctLeft(rl.seven_day);
    if (week !== null) parts.push(`wk ${week}% left`);
    return parts.join(' · ');
}

function main(raw) {
    let input;
    try { input = JSON.parse(raw); } catch { input = null; }
    if (!input || typeof input !== 'object') {
        process.stdout.write('Claude\n');
        return;
    }
    const nowMs = Date.now();
    let lumina = null;
    try {
        const sid = String(input.session_id || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 100);
        fs.mkdirSync(STATUS_DIR, { recursive: true });
        if (sid) {
            const file = path.join(STATUS_DIR, sid + '.json');
            const prev = readJson(file);
            lumina = luminaBlock(prev, input, nowMs);
            const out = { ...input, receivedAt: new Date(nowMs).toISOString(), lumina, proc: procInfo() };
            writeAtomic(file, JSON.stringify(out));
        }
        const rl = input.rate_limits;
        if (rl && typeof rl === 'object' && (rl.five_hour || rl.seven_day)) {
            writeAtomic(path.join(STATUS_DIR, '_latest-rate-limits.json'), JSON.stringify({
                rate_limits: rl,
                session_id: sid || null,
                receivedAt: new Date(nowMs).toISOString()
            }));
        }
    } catch { /* never fail the status line */ }
    let text = '';
    try { text = statusText(input, lumina); } catch { text = ''; }
    process.stdout.write((text || 'Claude') + '\n');
}

try {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => { try { main(buf); } catch { process.stdout.write('Claude\n'); } });
    process.stdin.on('error', () => { process.stdout.write('Claude\n'); });
} catch {
    process.stdout.write('Claude\n');
}
