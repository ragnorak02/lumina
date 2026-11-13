/* ============================================================
   server/routes/audio.js — audio library for the Audio tab

   GET  /api/audio[?refresh=1]  -> { files: [AudioFile], scannedAt }
   GET  /api/audio/file?id=     -> streams the file (HTTP Range support)
   POST /api/audio/reveal {id}  -> selects the file in Explorer

   AudioFile = { id, name, path, root: 'shared'|'game', game, category,
                 format, size, mtime, duration, usedIn: [gameId] }

   Sources: shared_assets/audio/** and games/<game>/** (depth <= 4,
   skipping engine/tooling folders). Ids are opaque hashes; the
   id -> absolute path map lives only on the server. The scan is
   async, cached for 10 minutes and shared by concurrent requests.
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const AUDIO_MIME = {
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4'
};
const SKIP_DIRS = new Set([
    '.godot', '.import', '.git', '.vs', '.vscode', '.venv', 'addons', 'node_modules',
    'build', 'builds', 'export', 'exports', 'dist', '__pycache__'
]);
const GAME_MAX_DEPTH = 4;      // directories below the game folder
const SHARED_MAX_DEPTH = 8;
const CACHE_TTL_MS = 10 * 60 * 1000;
const NON_GAME_DIRS = new Set(['screenshots', 'node_modules']);

let cache = null;              // { files, byId: Map(id -> abs), scannedAt, at }
let scanning = null;           // in-flight scan promise

/* ---------- helpers ---------- */
function gameIdFor(folderName) {
    // Same derivation as discoverGameFolders() in server.js
    return folderName.toLowerCase().replace(/['\s]+/g, '-').replace(/[^a-z0-9-]/g, '');
}

function idFor(abs) {
    return crypto.createHash('sha1').update(abs.toLowerCase()).digest('hex').slice(0, 16);
}

function tokens(s) {
    return String(s)
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

const CATEGORY_RULES = [
    ['ambient', /^(amb|ambient|ambience|ambiance|ambiences|atmos|atmosphere|environment)$/],
    ['ui', /^(ui|gui|click|clicks|menu|menus|button|buttons|hover|interface)$/],
    ['music', /^(music|musics|bgm|theme|themes|song|songs|soundtrack|ost|tracks?|loops?)$/],
    ['sfx', /^(sfx|sound|sounds|fx|effects?|se|hit|hits|jump|jumps|impact|impacts|foley)$/]
];

function categoryOf(tokenList) {
    for (const [cat, re] of CATEGORY_RULES) {
        if (tokenList.some(t => re.test(t))) return cat;
    }
    return null;
}

/** Folder names win (deepest first), then the file name; else 'other'. */
function classify(relDirs, fileName) {
    for (let i = relDirs.length - 1; i >= 0; i--) {
        const c = categoryOf(tokens(relDirs[i]));
        if (c) return c;
    }
    return categoryOf(tokens(fileName.replace(/\.[^.]+$/, ''))) || 'other';
}

async function isDir(abs, dirent) {
    if (dirent.isDirectory()) return true;
    if (!dirent.isSymbolicLink()) return false;
    try { return (await fsp.stat(abs)).isDirectory(); } catch { return false; }
}

/** Collect audio files under `dir` (depth = dirs below the start dir). */
async function walk(dir, depth, maxDepth, out, visited = new Set()) {
    // Symlinks/junctions are followed, so remember real paths: a link back to an
    // ancestor (e.g. ComfyUI output\3D\hunyuan -> lumina\assets\models\hunyuan) must not loop.
    let real;
    try { real = await fsp.realpath(dir); } catch { return; }
    if (process.platform === 'win32') real = real.toLowerCase();
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    const subdirs = [];
    for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (await isDir(abs, e)) {
            if (depth >= maxDepth) continue;
            if (SKIP_DIRS.has(e.name.toLowerCase()) || e.name.startsWith('.')) continue;
            subdirs.push(abs);
        } else if (AUDIO_MIME[path.extname(e.name).toLowerCase()]) {
            out.push(abs);
        }
    }
    for (const d of subdirs) await walk(d, depth + 1, maxDepth, out, visited);
}

/** WAV duration from the header (fmt byteRate + data size); null otherwise. */
async function wavDuration(abs) {
    let fh;
    try {
        fh = await fsp.open(abs, 'r');
        const buf = Buffer.alloc(65536);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        if (bytesRead < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
        let off = 12, byteRate = 0;
        while (off + 8 <= bytesRead) {
            const id = buf.toString('ascii', off, off + 4);
            const size = buf.readUInt32LE(off + 4);
            if (id === 'fmt ' && off + 16 <= bytesRead) byteRate = buf.readUInt32LE(off + 16);
            if (id === 'data') return byteRate ? Math.round((size / byteRate) * 100) / 100 : null;
            off += 8 + size + (size % 2);
        }
        return null;
    } catch {
        return null;
    } finally {
        if (fh) await fh.close().catch(() => {});
    }
}

/** Ogg Vorbis/Opus duration: last page granule position / sample rate; null otherwise. */
async function oggDuration(abs, size) {
    let fh;
    try {
        fh = await fsp.open(abs, 'r');
        const head = Buffer.alloc(512);
        const h = await fh.read(head, 0, head.length, 0);
        if (h.bytesRead < 64 || head.toString('ascii', 0, 4) !== 'OggS') return null;
        let rate = 0;
        const v = head.indexOf('vorbis', 0, 'ascii');
        if (v > 0 && head[v - 1] === 1 && v + 15 <= h.bytesRead) rate = head.readUInt32LE(v + 11);
        else if (head.indexOf('OpusHead', 0, 'ascii') > 0) rate = 48000;
        if (!rate) return null;
        const len = Math.min(size, 65536);
        const tail = Buffer.alloc(len);
        const t = await fh.read(tail, 0, len, size - len);
        const last = tail.lastIndexOf('OggS', t.bytesRead - 1, 'ascii');
        if (last < 0 || last + 14 > t.bytesRead) return null;
        const granule = Number(tail.readBigUInt64LE(last + 6));
        if (!granule || granule > Number.MAX_SAFE_INTEGER) return null;
        return Math.round((granule / rate) * 100) / 100;
    } catch {
        return null;
    } finally {
        if (fh) await fh.close().catch(() => {});
    }
}

/** Run `fn` over items with limited concurrency. */
async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

async function readJson(file) {
    try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; }
}

/** Shared asset id -> [gameId] via shared_assets/packages.json + game.config.json sharedAssets.packages */
async function packageUsage(ctx, gameDirs) {
    const pkgData = await readJson(path.join(ctx.BASE_DIR, 'shared_assets', 'packages.json'));
    const packages = (pkgData && Array.isArray(pkgData.packages)) ? pkgData.packages : [];
    if (!packages.length) return new Map();
    const assetToPkgs = new Map();
    for (const p of packages) {
        for (const aid of (p.assets || [])) {
            if (!assetToPkgs.has(aid)) assetToPkgs.set(aid, new Set());
            assetToPkgs.get(aid).add(p.id);
        }
    }
    const pkgToGames = new Map();
    await mapLimit(gameDirs, 8, async ({ id, abs }) => {
        const cfg = await readJson(path.join(abs, 'game.config.json'));
        const subs = (cfg && cfg.sharedAssets && Array.isArray(cfg.sharedAssets.packages)) ? cfg.sharedAssets.packages : [];
        for (const pid of subs) {
            if (!pkgToGames.has(pid)) pkgToGames.set(pid, new Set());
            pkgToGames.get(pid).add(id);
        }
    });
    const out = new Map();
    for (const [aid, pkgs] of assetToPkgs) {
        const games = new Set();
        for (const pid of pkgs) for (const g of (pkgToGames.get(pid) || [])) games.add(g);
        out.set(aid, Array.from(games));
    }
    return out;
}

/** Nearest asset.meta.json id between the file and shared_assets/audio. */
async function sharedAssetId(abs, sharedRoot, metaCache) {
    let dir = path.dirname(abs);
    while (dir.length >= sharedRoot.length && dir.startsWith(sharedRoot)) {
        if (!metaCache.has(dir)) {
            const meta = await readJson(path.join(dir, 'asset.meta.json'));
            metaCache.set(dir, meta && meta.id ? meta.id : null);
        }
        if (metaCache.get(dir)) return metaCache.get(dir);
        if (dir === sharedRoot) break;
        dir = path.dirname(dir);
    }
    return null;
}

async function scan(ctx) {
    const base = path.resolve(ctx.BASE_DIR);
    const sharedRoot = path.join(base, 'shared_assets', 'audio');
    const gamesRoot = path.resolve(ctx.GAMES_DIR);

    const found = [];   // { abs, root, game, relDirs }

    const sharedFiles = [];
    await walk(sharedRoot, 0, SHARED_MAX_DEPTH, sharedFiles);
    for (const abs of sharedFiles) {
        const rel = path.relative(sharedRoot, abs).split(path.sep);
        found.push({ abs, root: 'shared', game: null, relDirs: rel.slice(0, -1) });
    }

    const gameDirs = [];
    try {
        for (const e of await fsp.readdir(gamesRoot, { withFileTypes: true })) {
            if (e.name.startsWith('.') || NON_GAME_DIRS.has(e.name)) continue;
            const abs = path.join(gamesRoot, e.name);
            if (await isDir(abs, e)) gameDirs.push({ id: gameIdFor(e.name), abs });
        }
    } catch { /* no games dir */ }

    await mapLimit(gameDirs, 6, async (g) => {
        const files = [];
        await walk(g.abs, 0, GAME_MAX_DEPTH, files);
        for (const abs of files) {
            const rel = path.relative(g.abs, abs).split(path.sep);
            found.push({ abs, root: 'game', game: g.id, relDirs: rel.slice(0, -1) });
        }
    });

    const usage = sharedFiles.length ? await packageUsage(ctx, gameDirs) : new Map();
    const metaCache = new Map();
    const byId = new Map();

    const files = (await mapLimit(found, 16, async (f) => {
        // Every path must stay inside the Lumina folder
        if (!ctx.resolveInside(base, f.abs)) return null;
        let st;
        try { st = await fsp.stat(f.abs); } catch { return null; }
        const ext = path.extname(f.abs).toLowerCase();
        const name = path.basename(f.abs);
        const id = idFor(f.abs);
        let usedIn = [];
        if (f.root === 'game') usedIn = [f.game];
        else {
            const aid = await sharedAssetId(f.abs, sharedRoot, metaCache);
            usedIn = (aid && usage.get(aid)) || [];
        }
        byId.set(id, f.abs);
        return {
            id,
            name,
            path: path.relative(base, f.abs).split(path.sep).join('/'),
            root: f.root,
            game: f.game,
            category: classify(f.relDirs, name),
            format: ext.slice(1),
            size: st.size,
            mtime: st.mtime.toISOString(),
            duration: ext === '.wav' ? await wavDuration(f.abs)
                : ext === '.ogg' ? await oggDuration(f.abs, st.size) : null,
            usedIn
        };
    })).filter(Boolean);

    files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }));
    return { files, byId, scannedAt: new Date().toISOString(), at: Date.now() };
}

function getLibrary(ctx, force) {
    if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return Promise.resolve(cache);
    if (scanning) return scanning;
    scanning = scan(ctx)
        .then(result => { cache = result; return result; })
        .finally(() => { scanning = null; });
    return scanning;
}

async function absForId(ctx, id) {
    if (!id || !/^[0-9a-f]{16}$/.test(id)) return null;
    let lib = await getLibrary(ctx, false);
    let abs = lib.byId.get(id);
    if (!abs) {
        // The file may be newer than the cache — one rescan
        lib = await getLibrary(ctx, true);
        abs = lib.byId.get(id);
    }
    if (!abs || !ctx.resolveInside(ctx.BASE_DIR, abs)) return null;
    return abs;
}

/* ---------- streaming ---------- */
async function streamFile(req, res, abs) {
    let st;
    try { st = await fsp.stat(abs); } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
    }
    const mime = AUDIO_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
    const total = st.size;
    const headers = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
        'Last-Modified': st.mtime.toUTCString()
    };
    const range = req.headers.range;
    let start = 0, end = total - 1, status = 200;
    if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!m || (m[1] === '' && m[2] === '')) {
            res.writeHead(416, { 'Content-Range': 'bytes */' + total });
            res.end();
            return;
        }
        if (m[1] === '') {                    // suffix range: last N bytes
            start = Math.max(0, total - Number(m[2]));
        } else {
            start = Number(m[1]);
            if (m[2] !== '') end = Math.min(Number(m[2]), total - 1);
        }
        if (start > end || start >= total) {
            res.writeHead(416, { 'Content-Range': 'bytes */' + total });
            res.end();
            return;
        }
        status = 206;
        headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
    }
    headers['Content-Length'] = total === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || total === 0) { res.end(); return; }
    const stream = fs.createReadStream(abs, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
}

function readJsonBody(ctx, req) {
    return new Promise(resolve => ctx.readJsonBody(req, resolve));
}

module.exports = {
    async handle(req, res, url, ctx) {
        const p = url.pathname;
        if (p !== '/api/audio' && !p.startsWith('/api/audio/')) return false;

        if (p === '/api/audio' && req.method === 'GET') {
            const lib = await getLibrary(ctx, url.searchParams.get('refresh') === '1');
            ctx.jsonResponse(res, 200, { files: lib.files, scannedAt: lib.scannedAt });
            return true;
        }

        if (p === '/api/audio/file' && (req.method === 'GET' || req.method === 'HEAD')) {
            const abs = await absForId(ctx, url.searchParams.get('id'));
            if (!abs) { ctx.jsonResponse(res, 404, { error: 'Unknown audio id' }); return true; }
            await streamFile(req, res, abs);
            return true;
        }

        if (p === '/api/audio/reveal' && req.method === 'POST') {
            const body = await readJsonBody(ctx, req);
            const abs = await absForId(ctx, body && body.id);
            if (!abs) { ctx.jsonResponse(res, 404, { error: 'Unknown audio id' }); return true; }
            try {
                ctx.launch.openInExplorer(abs);
                ctx.jsonResponse(res, 200, { ok: true });
            } catch (err) {
                ctx.jsonResponse(res, err.status || 500, { error: err.message });
            }
            return true;
        }

        ctx.jsonResponse(res, 404, { error: 'Not found' });
        return true;
    }
};
