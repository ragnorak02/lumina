/* ============================================================
   server/lib/transcript-reader.js — read Claude Code transcripts
   (~/.claude/projects/<slug>/<sid>.jsonl) without loading whole files.

   Transcripts can be 40+ MB (tool results, images). Everything here
   reads byte ranges (head / tail / backwards in chunks), yields to the
   event loop between chunks, and only JSON-parses the lines it needs.

     readHeadLines(file, bytes)      complete lines from the start
     readTailLines(file, bytes)      complete lines from the end
     lineToEntry(obj)                one transcript line -> log entry
                                     (same shape as /api/claude/agents/:pid/logs)
     tailEntries(file, limit)        last `limit` entries, oldest first (cached, incremental)
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;

const CHUNK = 1024 * 1024;
const PREVIEW_LEN = 200;

const yieldLoop = () => new Promise(r => setImmediate(r));

async function readRange(file, start, len) {
    let fh;
    try {
        fh = await fsp.open(file, 'r');
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, start);
        return buf.subarray(0, bytesRead);
    } finally {
        if (fh) await fh.close().catch(() => {});
    }
}

/** Complete lines in the first `bytes` of the file (the last partial line is dropped). */
async function readHeadLines(file, bytes, size) {
    if (size === undefined) size = (await fsp.stat(file)).size;
    const len = Math.min(bytes, size);
    if (len <= 0) return { lines: [], complete: true };
    const buf = await readRange(file, 0, len);
    const complete = len >= size;
    let text = buf.toString('utf8');
    if (!complete) {
        const nl = text.lastIndexOf('\n');
        text = nl >= 0 ? text.slice(0, nl) : '';
    }
    return { lines: text.split('\n').filter(Boolean), complete };
}

/** Complete lines in the last `bytes` of the file (the first partial line is dropped). */
async function readTailLines(file, bytes, size) {
    if (size === undefined) size = (await fsp.stat(file)).size;
    const start = Math.max(0, size - bytes);
    const len = size - start;
    if (len <= 0) return { lines: [], complete: true };
    const buf = await readRange(file, start, len);
    let text = buf.toString('utf8');
    if (start > 0) {
        const nl = text.indexOf('\n');
        text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { lines: text.split('\n').filter(Boolean), complete: start === 0 };
}

/** Quick pre-filter: is this raw line a user/assistant message worth parsing? */
function isMessageLine(line) {
    return line.includes('"type":"assistant"') || line.includes('"type":"user"');
}

function userText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('\n');
    return '';
}

/**
 * One parsed transcript line -> entry, or null.
 *   assistant: { type, text, tools: [{name, inputPreview}], timestamp, tokens }
 *   user:      { type, text, timestamp }
 * Identical to ClaudeMonitor.getAgentLogs (which uses this function).
 */
function lineToEntry(line) {
    if (!line || typeof line !== 'object') return null;
    if (line.type === 'assistant') {
        const content = line.message && line.message.content;
        if (!Array.isArray(content)) return null;
        const textParts = content.filter(b => b && b.type === 'text' && b.text).map(b => b.text);
        const tools = content.filter(b => b && b.type === 'tool_use').map(t => ({
            name: t.name,
            inputPreview: t.input ? JSON.stringify(t.input).substring(0, PREVIEW_LEN) : null
        }));
        if (!textParts.length && !tools.length) return null;
        return {
            type: 'assistant',
            text: textParts.join('\n'),
            tools,
            timestamp: line.timestamp || null,
            tokens: line.usage || (line.message && line.message.usage) || null
        };
    }
    if (line.type === 'user') {
        const text = userText(line.message && line.message.content);
        if (!text) return null;
        return { type: 'user', text, timestamp: line.timestamp || null };
    }
    return null;
}

function entriesFromLines(lines) {
    const out = [];
    for (const raw of lines) {
        if (!isMessageLine(raw)) continue;
        let o;
        try { o = JSON.parse(raw); } catch { continue; }
        const e = lineToEntry(o);
        if (e) out.push(e);
    }
    return out;
}

/* ---------------- tail entries (cached, incremental) ---------------- */

const MAX_CACHED = 1000;
const tailCache = new Map();   // file -> { size, mtimeMs, end, entries, fromStart }

/**
 * Walk backwards from `end` in chunks until `want` entries are collected
 * or the start of the file is reached. Returns { entries (oldest first), fromStart }.
 */
async function readBackwards(file, end, want) {
    let pos = end;
    let carry = Buffer.alloc(0);   // bytes of a line that started before the current chunk
    const chunks = [];             // arrays of entries, newest chunk first
    let count = 0;
    while (pos > 0 && count < want) {
        const start = Math.max(0, pos - CHUNK);
        const buf = await readRange(file, start, pos - start);
        let data = carry.length ? Buffer.concat([buf, carry]) : buf;
        let cut = 0;
        if (start > 0) {
            cut = data.indexOf(0x0a);
            if (cut < 0) { carry = data; pos = start; await yieldLoop(); continue; }
            carry = data.subarray(0, cut);
            data = data.subarray(cut + 1);
        } else {
            carry = Buffer.alloc(0);
        }
        const entries = entriesFromLines(data.toString('utf8').split('\n').filter(Boolean));
        chunks.push(entries);
        count += entries.length;
        pos = start;
        await yieldLoop();
    }
    const all = [];
    for (let i = chunks.length - 1; i >= 0; i--) all.push(...chunks[i]);
    return { entries: all, fromStart: pos === 0 };
}

/**
 * Last `limit` log entries of a transcript, oldest first.
 * Cached per file: when the file only grew, just the new bytes are parsed.
 */
async function tailEntries(file, limit = 50) {
    limit = Math.max(1, Math.min(MAX_CACHED, Number(limit) || 50));
    const st = await fsp.stat(file);
    let c = tailCache.get(file);
    if (c && st.size < c.end) c = null;                 // truncated / rewritten
    if (c && (c.entries.length >= limit || c.fromStart)) {
        if (st.size > c.end) {
            const buf = await readRange(file, c.end, st.size - c.end);
            const nl = buf.lastIndexOf(0x0a);
            if (nl >= 0) {
                const fresh = entriesFromLines(buf.toString('utf8', 0, nl).split('\n').filter(Boolean));
                c.entries.push(...fresh);
                if (c.entries.length > MAX_CACHED) { c.entries = c.entries.slice(-MAX_CACHED); c.fromStart = false; }
                c.end += nl + 1;
            }
        }
        c.size = st.size; c.mtimeMs = st.mtimeMs;
        return c.entries.slice(-limit);
    }
    // (Re)build: find the last complete line end, then walk back.
    let end = st.size;
    if (end > 0) {
        const probe = await readRange(file, Math.max(0, end - 65536), Math.min(65536, end));
        const nl = probe.lastIndexOf(0x0a);
        end = nl >= 0 ? Math.max(0, end - probe.length) + nl + 1 : end;
    }
    const want = Math.max(limit, Math.min(MAX_CACHED, 200));
    const { entries, fromStart } = await readBackwards(file, end, want);
    c = { size: st.size, mtimeMs: st.mtimeMs, end, entries: entries.slice(-MAX_CACHED), fromStart: fromStart && entries.length <= MAX_CACHED };
    tailCache.set(file, c);
    if (tailCache.size > 50) tailCache.delete(tailCache.keys().next().value);
    return c.entries.slice(-limit);
}

module.exports = { readHeadLines, readTailLines, readRange, lineToEntry, entriesFromLines, isMessageLine, tailEntries, userText, yieldLoop };
