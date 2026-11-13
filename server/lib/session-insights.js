/* ============================================================
   server/lib/session-insights.js — what one Claude Code session spent, and how to spend less

   Reads the session's own transcript (~/.claude/projects/<slug>/<sid>.jsonl) and its
   subagent transcripts (<sid>/subagents/agent-*.jsonl + .meta.json). Files are read
   incrementally (byte offset kept per file), so a 40 MB transcript is parsed once and
   then only the new lines.

   insights(sid, { window }) -> {
     sessionId, version, cwd, firstAt, lastAt, requests,
     totals: {input, output, cacheRead, cacheWrite, costUsd}, models: [...],
     context: { last, peak, window }, cache: { hitRate, rebuilds: [...] }, compactions,
     tools: [{name, count}], main: {costUsd}, subagents: [...], alt: {sonnet, haiku},
     tips: [{ level, title, detail }]
   }
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { costOf, normalizeModel, modelLabel } = require('../../scanners/claude_usage');

const PROJECTS_DIR = process.env.LUMINA_CLAUDE_PROJECTS_DIR
    ? path.resolve(process.env.LUMINA_CLAUDE_PROJECTS_DIR)
    : path.join(os.homedir(), '.claude', 'projects');
const SID_RE = /^[A-Za-z0-9-]{8,100}$/;
const CHUNK = 4 * 1024 * 1024;
const HOUR = 3600 * 1000;

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead', 'ToolSearch']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const files = new Map();   // file path -> parse state
const where = new Map();   // sid -> transcript path

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function r2(n) { return Math.round(n * 100) / 100; }

function newState() {
    return { offset: 0, size: -1, mtimeMs: 0, recs: new Map(), version: null, cwd: null, compactions: 0, tools: {}, firstPrompt: null, firstAt: null, lastAt: null };
}

function ingest(st, line) {
    if (!line) return;
    if (line.includes('"version":"')) {
        const m = line.match(/"version":"(\d+\.\d+\.\d+[^"]*)"/);
        if (m) st.version = m[1];
    }
    if (!st.cwd && line.includes('"cwd":"')) {
        const m = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
        if (m) { try { st.cwd = JSON.parse('"' + m[1] + '"'); } catch { /* ignore */ } }
    }
    if (line.includes('"compact_boundary"')) st.compactions++;
    const isAsst = line.includes('"assistant"');
    const wantPrompt = st.firstPrompt === null && line.includes('"type":"user"');
    if (!isAsst && !wantPrompt) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const ts = Date.parse(o && o.timestamp) || 0;
    if (ts) { if (!st.firstAt || ts < st.firstAt) st.firstAt = ts; if (!st.lastAt || ts > st.lastAt) st.lastAt = ts; }
    const msg = o && o.message;
    if (!msg) return;
    if (wantPrompt && o.type === 'user') {
        const c = msg.content;
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => b.text).join(' ') : '';
        if (text && !text.startsWith('<')) st.firstPrompt = text.replace(/\s+/g, ' ').trim().slice(0, 400);
        return;
    }
    if (o.type !== 'assistant') return;
    if (Array.isArray(msg.content)) {
        for (const b of msg.content) if (b && b.type === 'tool_use' && b.name) st.tools[b.name] = (st.tools[b.name] || 0) + 1;
    }
    const u = msg.usage;
    if (!u || !msg.model || msg.model === '<synthetic>') return;
    const id = msg.id || o.requestId || o.uuid;
    if (!id) return;
    const cc = u.cache_creation || null;
    st.recs.set(id, {
        ts, model: normalizeModel(msg.model), side: o.isSidechain === true,
        input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens),
        cw5m: cc ? num(cc.ephemeral_5m_input_tokens) : num(u.cache_creation_input_tokens),
        cw1h: cc ? num(cc.ephemeral_1h_input_tokens) : 0
    });
}

/** Parse new lines of a file; returns its state (or null when missing). */
async function load(file) {
    let info;
    try { info = await fsp.stat(file); } catch { files.delete(file); return null; }
    let st = files.get(file);
    if (!st || info.size < st.offset) { st = newState(); files.set(file, st); }
    if (info.size === st.size && info.mtimeMs === st.mtimeMs) return st;
    let fh;
    try {
        fh = await fsp.open(file, 'r');
        let carry = '';
        while (st.offset < info.size) {
            const len = Math.min(CHUNK, info.size - st.offset);
            const buf = Buffer.allocUnsafe(len);
            const { bytesRead } = await fh.read(buf, 0, len, st.offset);
            if (!bytesRead) break;
            const end = buf.lastIndexOf(0x0a, bytesRead - 1);
            if (end < 0) {
                if (bytesRead < CHUNK) break; // partial last line: wait for the rest
                carry += buf.toString('utf8', 0, bytesRead); st.offset += bytesRead; continue;
            }
            const text = carry + buf.toString('utf8', 0, end);
            carry = '';
            st.offset += end + 1;
            for (const line of text.split('\n')) ingest(st, line);
            await new Promise(r => setImmediate(r)); // keep the server responsive on big files
        }
    } catch { /* locked or vanished: next time */ }
    finally { if (fh) await fh.close().catch(() => {}); }
    st.size = info.size;
    st.mtimeMs = info.mtimeMs;
    return st;
}

async function findTranscript(sid) {
    const known = where.get(sid);
    if (known) { try { await fsp.access(known); return known; } catch { where.delete(sid); } }
    let dirs = [];
    try { dirs = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true }); } catch { return null; }
    for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const f = path.join(PROJECTS_DIR, d.name, sid + '.jsonl');
        try { await fsp.access(f); where.set(sid, f); return f; } catch { /* next */ }
    }
    return null;
}

function costOfRec(model, r) { return costOf(model, r, r.input + r.cacheRead + r.cw5m + r.cw1h); }

/** Sum records into totals + per-model rows. */
function summarize(recs) {
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, requests: 0 };
    const by = {};
    const alt = { sonnet: 0, haiku: 0 };
    for (const r of recs) {
        const c = costOfRec(r.model, r);
        const m = by[r.model] || (by[r.model] = { model: r.model, label: modelLabel(r.model), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, requests: 0 });
        for (const t of [m, totals]) {
            t.input += r.input; t.output += r.output; t.cacheRead += r.cacheRead; t.cacheWrite += r.cw5m + r.cw1h;
            t.costUsd += c; t.requests++;
        }
        alt.sonnet += costOfRec('claude-sonnet-5-5', r);
        alt.haiku += costOfRec('claude-haiku-5-5', r);
    }
    totals.costUsd = r2(totals.costUsd);
    const models = Object.values(by).map(m => Object.assign(m, { costUsd: r2(m.costUsd) })).sort((a, b) => b.costUsd - a.costUsd);
    return { totals, models, alt: { sonnet: r2(alt.sonnet), haiku: r2(alt.haiku) } };
}

function topTools(tools, n = 10) {
    return Object.entries(tools).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, n);
}

function family(model) {
    const m = String(model || '');
    return m.includes('opus') ? 'opus' : m.includes('sonnet') ? 'sonnet' : m.includes('haiku') ? 'haiku' : m.includes('fable') ? 'fable' : 'other';
}

async function subagents(transcript) {
    const dir = path.join(transcript.slice(0, -'.jsonl'.length), 'subagents');
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return []; }
    const out = [];
    for (const n of names.filter(x => x.endsWith('.jsonl'))) {
        const file = path.join(dir, n);
        const st = await load(file);
        if (!st) continue;
        let meta = {};
        try { meta = JSON.parse(await fsp.readFile(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { /* none */ }
        const s = summarize([...st.recs.values()]);
        out.push({
            id: n.replace(/^agent-/, '').replace(/\.jsonl$/, ''),
            type: meta.agentType || 'subagent',
            description: meta.description || null,
            task: st.firstPrompt,
            model: (s.models[0] && s.models[0].model) || meta.pickedEffortModel || null,
            modelLabel: s.models[0] ? s.models[0].label : (meta.pickedEffortModel ? modelLabel(meta.pickedEffortModel) : null),
            background: meta.requestShape === 'background',
            finished: meta.finished !== false,
            startedAt: st.firstAt ? new Date(st.firstAt).toISOString() : null,
            durationMs: st.firstAt && st.lastAt ? st.lastAt - st.firstAt : null,
            requests: s.totals.requests,
            tokens: s.totals.input + s.totals.output + s.totals.cacheRead + s.totals.cacheWrite,
            output: s.totals.output,
            costUsd: s.totals.costUsd,
            alt: s.alt,
            tools: topTools(st.tools, 4)
        });
    }
    return out.sort((a, b) => (a.startedAt || '').localeCompare(b.startedAt || ''));
}

/** Requests whose prompt was mostly re-written to the cache (cache miss). */
function cacheRebuilds(main) {
    const list = main.slice().sort((a, b) => a.ts - b.ts);
    const out = [];
    for (let i = 1; i < list.length; i++) {
        const r = list[i], cw = r.cw5m + r.cw1h, prompt = r.input + r.cacheRead + cw;
        if (prompt < 30000 || cw < prompt * 0.5) continue;
        const gap = r.ts && list[i - 1].ts ? r.ts - list[i - 1].ts : 0;
        const extra = costOf(r.model, { cw5m: r.cw5m, cw1h: r.cw1h }) - costOf(r.model, { cacheRead: cw });
        out.push({ at: r.ts ? new Date(r.ts).toISOString() : null, tokens: cw, gapMs: gap, idle: gap > HOUR || (r.cw1h === 0 && gap > 5 * 60000), extraUsd: r2(Math.max(0, extra)) });
    }
    return out;
}

function buildTips(x) {
    const tips = [];
    const usd = v => '$' + (v >= 100 ? Math.round(v) : v.toFixed(2));
    const pct = x.context.window ? Math.round(x.context.last / x.context.window * 100) : 0;
    const mainFam = family(x.mainModel);

    if (pct >= 70) tips.push({ level: 'warn', title: `Context is ${pct}% full`, detail: `Every reply re-reads ${Math.round(x.context.last / 1000)}k tokens. Run /compact to shrink it, or /clear when you move to a different task.` });
    else if (pct >= 45) tips.push({ level: 'info', title: `Context is ${pct}% full`, detail: 'Fine for now. If you switch to an unrelated task, /clear starts fresh and makes every reply cheaper.' });

    const idle = x.cache.rebuilds.filter(r => r.idle);
    if (idle.length) {
        const extra = idle.reduce((s, r) => s + r.extraUsd, 0);
        tips.push({ level: extra > 2 ? 'warn' : 'info', title: `${idle.length} cache rebuild${idle.length > 1 ? 's' : ''} after idle (≈${usd(extra)} extra)`, detail: 'After about an hour idle the prompt cache expires and the whole context is re-written at full price. Before stepping away from a big session, /compact it or start fresh when you come back.' });
    }

    if (x.compactions >= 3) tips.push({ level: 'info', title: `Compacted ${x.compactions} times`, detail: 'This session has outgrown its context several times. Splitting work into shorter sessions (one task each) keeps replies fast and cheap.' });

    const subCost = x.subagents.reduce((s, a) => s + a.costUsd, 0);
    const total = x.totals.costUsd || 0;
    const opusSubs = x.subagents.filter(a => family(a.model) === 'opus' || family(a.model) === 'fable');
    if (subCost > 1 && total && subCost / total >= 0.25 && opusSubs.length) {
        const save = opusSubs.reduce((s, a) => s + (a.costUsd - a.alt.sonnet), 0);
        const types = [...new Set(opusSubs.map(a => a.type))].join(', ');
        tips.push({ level: 'warn', title: `Subagents are ${Math.round(subCost / total * 100)}% of the cost (${usd(subCost)})`, detail: `${opusSubs.length} ran on ${modelLabel(opusSubs[0].model)} (${types}). On Sonnet the same work would be about ${usd(save)} cheaper; searches and file reading usually work on Haiku. Ask for "use a Sonnet/Haiku subagent", or set model: in the agent definition.` });
    }

    const reads = Object.entries(x.toolCounts).reduce((s, [n, c]) => s + (READ_TOOLS.has(n) ? c : 0), 0);
    const writes = Object.entries(x.toolCounts).reduce((s, [n, c]) => s + (WRITE_TOOLS.has(n) ? c : 0), 0);
    const mainCost = x.main.costUsd;
    if ((mainFam === 'opus' || mainFam === 'fable') && mainCost > 1) {
        if (reads + writes >= 15 && writes / (reads + writes) < 0.05) {
            tips.push({ level: 'info', title: 'Mostly reading and searching', detail: `This session barely edits files. Sonnet would cost about ${usd(x.mainAlt.sonnet)} instead of ${usd(mainCost)} for the same tokens, Haiku about ${usd(x.mainAlt.haiku)}. Switch with /model for research or Q&A sessions.` });
        } else if (x.totals.output && x.requests >= 20) {
            tips.push({ level: 'ok', title: `${modelLabel(x.mainModel)} fits this session`, detail: `It writes and edits code, where the larger model is worth it. For reference: the same tokens on Sonnet ≈ ${usd(x.mainAlt.sonnet)}, on Haiku ≈ ${usd(x.mainAlt.haiku)}.` });
        }
    }

    const chrome = Object.entries(x.toolCounts).filter(([n]) => n.startsWith('mcp__claude-in-chrome')).reduce((s, [, c]) => s + c, 0);
    const allTools = Object.values(x.toolCounts).reduce((s, c) => s + c, 0);
    if (chrome && allTools && chrome / allTools >= 0.1) tips.push({ level: 'info', title: `Browser tools are ${Math.round(chrome / allTools * 100)}% of tool calls`, detail: 'Screenshots are large. Prefer reading page text or console output, and turn claude-in-chrome off for sessions that do not need it.' });

    if (x.lastAt && x.firstAt && x.lastAt - x.firstAt > 8 * HOUR) tips.push({ level: 'info', title: `Running for ${Math.round((x.lastAt - x.firstAt) / HOUR)} h`, detail: 'Long sessions pile up context and cache rebuilds. Exit sessions you no longer need and start fresh for new work.' });

    if (!tips.length) tips.push({ level: 'ok', title: 'Nothing to improve right now', detail: 'Context, cache use and model choice all look reasonable for this session.' });
    return tips;
}

async function insights(sid, opts = {}) {
    if (!SID_RE.test(String(sid || ''))) throw Object.assign(new Error('Invalid session id'), { status: 400 });
    const file = await findTranscript(sid);
    if (!file) throw Object.assign(new Error('Transcript not found for this session'), { status: 404 });
    const st = await load(file);
    if (!st) throw Object.assign(new Error('Transcript not readable'), { status: 404 });

    const all = [...st.recs.values()];
    const mainRecs = all.filter(r => !r.side);
    const subs = await subagents(file);
    const mainSum = summarize(mainRecs);
    const inlineSide = summarize(all.filter(r => r.side)); // older Claude Code: subagents inside the main file
    if (inlineSide.totals.requests) {
        subs.push({ id: 'inline', type: 'subagents (inline)', description: 'Subagent turns stored in the main transcript', task: null, model: inlineSide.models[0] && inlineSide.models[0].model,
            modelLabel: inlineSide.models[0] && inlineSide.models[0].label, finished: true, startedAt: null, durationMs: null, requests: inlineSide.totals.requests,
            tokens: inlineSide.totals.input + inlineSide.totals.output + inlineSide.totals.cacheRead + inlineSide.totals.cacheWrite, output: inlineSide.totals.output,
            costUsd: inlineSide.totals.costUsd, alt: inlineSide.alt, tools: [] });
    }

    // Everything (main + every subagent) by model
    const allSum = summarize(all.concat(...await Promise.all(subs.filter(s => s.id !== 'inline').map(async s => {
        const f = path.join(file.slice(0, -6), 'subagents', 'agent-' + s.id + '.jsonl');
        const sst = files.get(f);
        return sst ? [...sst.recs.values()] : [];
    }))));

    const sorted = mainRecs.slice().sort((a, b) => a.ts - b.ts);
    const prompt = r => r.input + r.cacheRead + r.cw5m + r.cw1h;
    const last = sorted.length ? prompt(sorted[sorted.length - 1]) : 0;
    const peak = sorted.reduce((m, r) => Math.max(m, prompt(r)), 0);
    let win = num(opts.window) || 200000;
    if (peak > win) win = 1000000;
    const read = allSum.totals.cacheRead, written = allSum.totals.cacheWrite, fresh = allSum.totals.input;
    const mainModel = mainSum.models[0] ? mainSum.models[0].model : null;

    const x = {
        sessionId: sid,
        transcript: file,
        version: st.version,
        cwd: st.cwd,
        firstAt: st.firstAt, lastAt: st.lastAt,
        requests: mainSum.totals.requests,
        totals: allSum.totals,
        models: allSum.models,
        main: { costUsd: mainSum.totals.costUsd, requests: mainSum.totals.requests, output: mainSum.totals.output },
        mainModel,
        mainModelLabel: mainModel ? modelLabel(mainModel) : null,
        mainAlt: mainSum.alt,
        alt: allSum.alt,
        context: { last, peak, window: win },
        cache: { hitRate: read + written + fresh ? Math.round(read / (read + written + fresh) * 1000) / 10 : null, rebuilds: cacheRebuilds(mainRecs) },
        compactions: st.compactions,
        toolCounts: st.tools,
        tools: topTools(st.tools),
        subagents: subs
    };
    x.tips = buildTips(x);
    x.firstAt = x.firstAt ? new Date(x.firstAt).toISOString() : null;
    x.lastAt = x.lastAt ? new Date(x.lastAt).toISOString() : null;
    delete x.toolCounts;
    return x;
}

module.exports = { insights, SID_RE };
