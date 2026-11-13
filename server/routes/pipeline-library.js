/* ============================================================
   server/routes/pipeline-library.js — master library <-> games (P2)

     GET  /api/pipeline/library/games        -> {games:[{id, name, sharedAssetsEnabled, targetDir, ...}]}
     GET  /api/pipeline/models/:id/games     -> {games: gameStatus}
     POST /api/pipeline/models/:id/games     {games:[ids], dryRun?}
                                             -> assignGames result (+ asset.json.games when not dryRun)
     POST /api/pipeline/library/sync         {games:[ids], execute?:false, force?:false, assetId?}
                                             -> sync result

   Route order: modules load in file-name order, and "pipeline-library.js"
   sorts before "pipeline-models.js", so /api/pipeline/models/:id/games is
   answered here first (P1 also returns false for paths ending in /games).
   See docs/pipeline-contract.md.
   ============================================================ */
'use strict';

const fsp = require('fs').promises;
const path = require('path');
const library = require('../lib/asset-library');

let pipelinePaths;
try {
    pipelinePaths = require('../lib/pipeline-paths');
} catch {
    // Same default/override as P1's pipeline-paths.js
    const base = path.resolve(__dirname, '..', '..');
    const pipe = process.env.LUMINA_PIPELINE_DIR ? path.resolve(process.env.LUMINA_PIPELINE_DIR) : path.join(base, 'pipeline');
    pipelinePaths = {
        GENERATED_DIR: path.join(pipe, 'concepts', 'generated'),
        REJECTED_DIR: path.join(pipe, 'concepts', 'rejected')
    };
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GAMES_RE = /^\/api\/pipeline\/models\/([^/]+)\/games$/;
const MAX_BODY = 256 * 1024;

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > MAX_BODY) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (!raw) return resolve({});
            try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
        });
        req.on('error', reject);
    });
}

/** asset.json path for an asset (generated/ first, then rejected/), or null. */
async function findAssetJson(id) {
    for (const dir of [pipelinePaths.GENERATED_DIR, pipelinePaths.REJECTED_DIR]) {
        const p = path.join(dir, id, 'asset.json');
        try { await fsp.access(p); return p; } catch { /* next */ }
    }
    return null;
}

/**
 * Write asset.json.games. When pipeline-models.js exports updateAsset(id, fn) (P1's
 * per-asset lock + status derivation), go through it so the write cannot interleave
 * with a collector/approve write; otherwise fall back to read-modify-rename here.
 */
async function writeAssetGames(id, file, gameIds) {
    let models = null;
    try { models = require('./pipeline-models'); } catch { /* P1 module absent */ }
    if (models && typeof models.updateAsset === 'function') {
        const { api } = await models.updateAsset(id, async (asset) => {
            asset.games = gameIds;
            if (!Array.isArray(asset.history)) asset.history = [];
            asset.history.push({ at: new Date().toISOString().slice(0, 16) + 'Z', event: 'games', note: gameIds.join(', ') || '(none)' });
        });
        return api;
    }
    const asset = JSON.parse(await fsp.readFile(file, 'utf8'));
    const at = new Date().toISOString().slice(0, 16) + 'Z';
    asset.games = gameIds;
    asset.updatedAt = at;
    if (!Array.isArray(asset.history)) asset.history = [];
    asset.history.push({ at, event: 'games', note: gameIds.join(', ') || '(none)' });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(asset, null, 2) + '\n');
    await fsp.rename(tmp, file);
    return asset;
}

function send(ctx, res, status, body) {
    ctx.jsonResponse(res, status, body);
    return true;
}

async function handle(req, res, url, ctx) {
    const p = url.pathname;
    const method = req.method;

    try {
        if (p === '/api/pipeline/library/games') {
            if (method !== 'GET') return send(ctx, res, 405, { error: 'Method not allowed' });
            return send(ctx, res, 200, { games: await library.listGames() });
        }

        if (p === '/api/pipeline/library/sync') {
            if (method !== 'POST') return send(ctx, res, 405, { error: 'Method not allowed' });
            const body = await readJsonBody(req);
            const result = await library.sync(body.games, {
                execute: body.execute === true,
                force: body.force === true,
                assetId: body.assetId || null
            });
            return send(ctx, res, 200, result);
        }

        // Replaces the built-in /api/assets/sync-status in server.js, which reads
        // sharedAssets.pools[0] and throws (crashing the async handler) for a game that
        // subscribes to packages and has no pools, which is what assignGames sets up.
        if (p === '/api/assets/sync-status' && method === 'GET') {
            return send(ctx, res, 200, { games: library.syncOverview() });
        }

        const m = GAMES_RE.exec(p);
        if (m) {
            const id = decodeURIComponent(m[1]);
            if (!ID_RE.test(id)) return send(ctx, res, 400, { error: 'Invalid asset id' });

            if (method === 'GET') {
                return send(ctx, res, 200, { games: await library.gameStatus(id) });
            }
            if (method === 'POST') {
                const body = await readJsonBody(req);
                const assetFile = await findAssetJson(id);
                if (!assetFile) return send(ctx, res, 404, { error: `Unknown asset: ${id}` });
                const dryRun = body.dryRun === true;
                const result = await library.assignGames(id, body.games, { dryRun });
                if (!dryRun) {
                    const asset = await writeAssetGames(id, assetFile, result.games);
                    result.assetGames = asset.games;
                }
                return send(ctx, res, 200, result);
            }
            return send(ctx, res, 405, { error: 'Method not allowed' });
        }
    } catch (err) {
        return send(ctx, res, err.status || 500, { error: err.message });
    }

    return false;
}

module.exports = { handle };
