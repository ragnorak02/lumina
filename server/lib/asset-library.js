/* ============================================================
   server/lib/asset-library.js — master model library + game assignment

   One master copy per model in <SHARED>/3d/<category>/<assetId>/, plus synced
   copies inside each game (scripts/asset_sync.js does the copying and the
   .asset_sync.json hash tracking). See docs/pipeline-contract.md (P2).

     approve({assetId, name, category, runDir, conceptPath, sourceRun})
                                   -> {version, dir, files}
     gameStatus(assetId)           -> [{gameId, name, assigned, status, targetPath, ...}]
     assignGames(assetId, gameIds, {dryRun})
                                   -> {packages, configEdits, warnings}
     sync(gameIds, {execute, force, assetId})
                                   -> {execute, force, results:[...]}
     listGames()                   -> [{id, name, sharedAssetsEnabled, targetDir, ...}]

   <SHARED> = LUMINA_SHARED_ASSETS_DIR (default shared_assets/),
   games    = LUMINA_GAMES_DIR         (default games/). Both are read by
   asset_sync.js when it is first required.

   Writes are serialised (one at a time) so two clicks cannot interleave
   packages.json / game.config.json / master-file writes.
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const assetSync = require('../../scripts/asset_sync.js');

const SHARED = assetSync.SHARED_ASSETS_DIR;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CATEGORY_RE = /^[a-z0-9_-]{1,64}$/i;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const PACKAGE_SUFFIX = '-models';

/* ---------------- small async helpers ---------------- */

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
}

/** Minute-precision ISO8601 (project rule). */
function nowIso() {
    return new Date().toISOString().slice(0, 16) + 'Z';
}

async function exists(p) {
    try { await fsp.access(p); return true; } catch { return false; }
}

async function readJsonFile(p) {
    try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; }
}

/** Write via a temp file + rename, so readers never see half a file. */
async function writeFileAtomic(p, data) {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, data);
    try {
        await fsp.rename(tmp, p);
    } catch (err) {
        await fsp.unlink(tmp).catch(() => {});
        throw err;
    }
}

async function writeJsonAtomic(p, obj) {
    await writeFileAtomic(p, JSON.stringify(obj, null, 2) + '\n');
}

async function copyAtomic(src, dst) {
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
    await fsp.copyFile(src, tmp);
    try {
        await fsp.rename(tmp, dst);
    } catch (err) {
        await fsp.unlink(tmp).catch(() => {});
        throw err;
    }
}

/** 'sha256:<hex>', the same format asset_sync.js stores in .asset_sync.json. */
function sha256File(p) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        fs.createReadStream(p)
            .on('error', reject)
            .on('data', (c) => h.update(c))
            .on('end', () => resolve('sha256:' + h.digest('hex')));
    });
}

let writeChain = Promise.resolve();
/** Run fn after every earlier library write has finished. */
function serial(fn) {
    const run = writeChain.then(fn, fn);
    writeChain = run.catch(() => {});
    return run;
}

function checkAssetId(assetId) {
    if (typeof assetId !== 'string' || !ID_RE.test(assetId)) throw httpError(400, 'Invalid asset id');
}

function packageIdFor(gameId) {
    return gameId + PACKAGE_SUFFIX;
}

function titleFromId(id) {
    return id.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/\b\w/g, c => c.toUpperCase()).trim();
}

/* ---------------- master library lookup ---------------- */

/** Folder of an existing master for assetId (any 3d category), or null. */
async function findMasterDir(assetId) {
    const root = path.join(SHARED, '3d');
    let cats;
    try { cats = await fsp.readdir(root, { withFileTypes: true }); } catch { return null; }
    for (const c of cats) {
        if (!c.isDirectory()) continue;
        const dir = path.join(root, c.name, assetId);
        if (await exists(path.join(dir, 'asset.meta.json'))) return dir;
    }
    return null;
}

async function fileEntry(dir, name, role) {
    const full = path.join(dir, name);
    const st = await fsp.stat(full);
    const format = path.extname(name).slice(1).toLowerCase();
    return { name, format, role, sizeBytes: st.size, sha256: await sha256File(full) };
}

/* ============================================================
   approve
   ============================================================ */

/**
 * Copy a run into the master library and (re)write asset.meta.json.
 * Every call bumps the version and overwrites the master files, so
 * games that synced an earlier version report "update-available".
 */
async function approve(opts) {
    const { assetId, runDir, conceptPath, sourceRun } = opts || {};
    checkAssetId(assetId);
    const category = opts.category || 'characters';
    if (!CATEGORY_RE.test(category)) throw httpError(400, 'Invalid category');
    if (!runDir || typeof runDir !== 'string') throw httpError(400, 'runDir is required');
    const modelSrc = path.join(runDir, 'model.glb');
    if (!(await exists(modelSrc))) throw httpError(400, `No model.glb in ${runDir}`);

    return serial(async () => {
        const dir = path.join(SHARED, '3d', category, assetId);

        // Category changed since the last approve: move the master folder, keep one copy.
        const existing = await findMasterDir(assetId);
        if (existing && path.resolve(existing) !== path.resolve(dir)) {
            if (await exists(dir)) throw httpError(409, `Master folders exist in two categories: ${existing} and ${dir}`);
            await fsp.mkdir(path.dirname(dir), { recursive: true });
            await fsp.rename(existing, dir);
        }
        await fsp.mkdir(dir, { recursive: true });

        const metaPath = path.join(dir, 'asset.meta.json');
        const prev = await readJsonFile(metaPath);
        // Never overwrite a library folder that was not made by approving this same model
        if (prev && prev.id && prev.id !== assetId) throw httpError(409, `${category}/${assetId} already holds a different asset (${prev.id})`);
        if (!prev && (await fsp.readdir(dir)).length) throw httpError(409, `shared_assets/3d/${category}/${assetId} already exists and was not created by Approve — rename the model first`);
        const version = (Number(prev && prev.version) || 0) + 1;
        const now = nowIso();

        const modelName = `${assetId}.glb`;
        await copyAtomic(modelSrc, path.join(dir, modelName));
        const files = [await fileEntry(dir, modelName, 'model')];

        // Preview: copy it, or drop a stale one left by an earlier run.
        const previewName = `${assetId}.glb.png`;
        const previewSrc = path.join(runDir, 'model.glb.png');
        if (await exists(previewSrc)) {
            await copyAtomic(previewSrc, path.join(dir, previewName));
            files.push(await fileEntry(dir, previewName, 'preview'));
        } else {
            await fsp.unlink(path.join(dir, previewName)).catch(() => {});
        }

        // Concept art: concept.<ext>
        let conceptName = null;
        if (conceptPath && await exists(conceptPath)) {
            const ext = path.extname(conceptPath).toLowerCase();
            if (IMAGE_EXTS.has(ext)) {
                conceptName = 'concept' + ext;
                await copyAtomic(conceptPath, path.join(dir, conceptName));
                files.push(await fileEntry(dir, conceptName, 'concept'));
            }
        }
        if (prev && prev.concept && prev.concept !== conceptName && /^concept\.[a-z]+$/i.test(prev.concept)) {
            await fsp.unlink(path.join(dir, prev.concept)).catch(() => {});
        }

        const meta = {
            ...(prev || {}),
            schemaVersion: 1,
            id: assetId,
            name: opts.name || (prev && prev.name) || titleFromId(assetId),
            type: 'model',
            dimension: '3d',
            theme: opts.theme || (prev && prev.theme) || 'fantasy',
            category,
            tags: (prev && Array.isArray(prev.tags)) ? prev.tags : [assetId],
            files,
            source: (prev && prev.source) || {
                tool: 'ComfyUI + Hunyuan3D-2.1',
                origin: 'ai-generated',
                license: 'internal'
            },
            status: 'approved',
            version,
            sourceRun: sourceRun || null,
            concept: conceptName,
            contentHash: files[0].sha256,
            approvedAt: now,
            created: (prev && prev.created) || now,
            updated: now
        };
        await writeJsonAtomic(metaPath, meta);

        // Same code path as `asset_sync.js --rebuild-catalog`
        assetSync.rebuildCatalog();

        return { version, dir, files, meta };
    });
}

/* ============================================================
   games
   ============================================================ */

function gameSummary(g) {
    const sa = g.sharedAssets || {};
    return {
        id: g.id,
        name: g.name || g.folder,
        folder: g.folder,
        sharedAssetsEnabled: !!sa.enabled,
        targetDir: sa.targetDir || assetSync.DEFAULT_TARGET_DIR,
        packages: Array.isArray(sa.packages) ? sa.packages : [],
        usesPools: !(Array.isArray(sa.packages) && sa.packages.length) && Array.isArray(sa.pools) && sa.pools.length > 0,
        hasConfig: !!g.hasConfig
    };
}

async function listGames() {
    return assetSync.discoverGames().map(gameSummary);
}

function resolveGameIds(games, gameIds) {
    if (!Array.isArray(gameIds)) throw httpError(400, 'games must be an array of game ids');
    const out = [];
    for (const raw of gameIds) {
        const key = String(raw).toLowerCase();
        const g = games.find(x => x.id === key || x.folder.toLowerCase() === key);
        if (!g) throw httpError(400, `Unknown game: ${raw}`);
        if (!out.includes(g)) out.push(g);
    }
    return out;
}

/* ============================================================
   gameStatus
   ============================================================ */

async function gameStatus(assetId) {
    checkAssetId(assetId);
    const games = assetSync.discoverGames();
    const pkgData = (await readJsonFile(assetSync.PACKAGES_PATH)) || { packages: [] };
    const pkgs = Array.isArray(pkgData.packages) ? pkgData.packages : [];

    const masterDir = await findMasterDir(assetId);
    const meta = masterDir ? await readJsonFile(path.join(masterDir, 'asset.meta.json')) : null;
    const approved = !!(meta && meta.status === 'approved');
    const catAsset = meta ? {
        id: assetId, version: meta.version, dimension: meta.dimension, category: meta.category, theme: meta.theme,
        status: meta.status, formats: (meta.files || []).map(f => f.format),
        path: path.relative(SHARED, masterDir).replace(/\\/g, '/')
    } : null;
    const masterHashCache = new Map();

    return Promise.all(games.map(async (g) => {
        const sa = g.sharedAssets || {};
        const subscribed = Array.isArray(sa.packages) ? sa.packages : [];
        const assigned = subscribed.some(pid => {
            const p = pkgs.find(x => x.id === pid);
            return !!(p && Array.isArray(p.assets) && p.assets.includes(assetId));
        });
        // Pool-based games (no packages) pick the asset up by dimension/category/theme.
        let pool = assetSync.packagePool(sa);
        let viaPool = false;
        if (!subscribed.length && Array.isArray(sa.pools) && catAsset && approved) {
            const hit = sa.pools.find(pl => assetSync.matchAssets({ assets: [catAsset] }, pl, sa.exclude || []).length);
            if (hit) { pool = hit; viaPool = true; }
        }
        const row = {
            gameId: g.id,
            name: g.name || g.folder,
            folder: g.folder,
            assigned,
            viaPool,
            sharedAssetsEnabled: !!sa.enabled,
            status: 'not-synced',
            targetPath: null,
            masterVersion: meta ? meta.version : null,
            syncedVersion: null
        };
        if (!meta) return row;
        const file = assetSync.pickFile(meta, pool.formats);
        if (!file) return row;

        const { targetPath, relTarget } = assetSync.targetFor(catAsset, file, pool, g.dirPath);
        row.targetPath = relTarget;
        const state = (await readJsonFile(path.join(g.dirPath, '.asset_sync.json'))) || {};
        let prev = state.syncedAssets && state.syncedAssets[assetId];
        if (prev && prev.targetPath && prev.targetPath !== relTarget) prev = null;
        if (prev) row.syncedVersion = prev.version != null ? prev.version : null;

        if (!(await exists(targetPath))) return row;                 // not-synced
        const targetHash = await sha256File(targetPath);
        if (!prev || targetHash !== prev.contentHash) { row.status = 'locally-modified'; return row; }

        const srcPath = path.join(masterDir, file.name);
        if (!masterHashCache.has(srcPath)) masterHashCache.set(srcPath, await sha256File(srcPath).catch(() => null));
        const srcHash = masterHashCache.get(srcPath);
        const newer = Number(meta.version || 0) > Number(prev.version || 0);
        row.status = (srcHash && srcHash !== prev.contentHash) || newer ? 'update-available' : 'in-sync';
        return row;
    }));
}

/* ============================================================
   assignGames — one package per game, minimal game.config.json edit
   ============================================================ */

/* --- tiny JSON text scanner: find member spans without reformatting the file --- */

function skipWs(t, i) {
    while (i < t.length && /\s/.test(t[i])) i++;
    return i;
}

function stringEnd(t, i) {           // t[i] === '"'
    i++;
    while (i < t.length) {
        if (t[i] === '\\') { i += 2; continue; }
        if (t[i] === '"') return i + 1;
        i++;
    }
    throw new Error('unterminated string');
}

function valueEnd(t, i) {
    i = skipWs(t, i);
    const c = t[i];
    if (c === '"') return stringEnd(t, i);
    if (c === '{' || c === '[') {
        const close = c === '{' ? '}' : ']';
        i++;
        while (true) {
            i = skipWs(t, i);
            if (t[i] === close) return i + 1;
            if (c === '{') { i = stringEnd(t, skipWs(t, i)); i = skipWs(t, i); i++; /* : */ }
            i = valueEnd(t, i);
            i = skipWs(t, i);
            if (t[i] === ',') { i++; continue; }
            if (t[i] === close) return i + 1;
            throw new Error('bad JSON near ' + i);
        }
    }
    const m = /^(?:-?\d[\d.eE+-]*|true|false|null)/.exec(t.slice(i, i + 40));
    if (!m) throw new Error('bad JSON value at ' + i);
    return i + m[0].length;
}

/** Members of the object whose '{' is at openIdx: [{key, keyStart, valueStart, valueEnd}], plus closeIdx. */
function objectMembers(t, openIdx) {
    const members = [];
    let i = openIdx + 1;
    while (true) {
        i = skipWs(t, i);
        if (t[i] === '}') return { members, closeIdx: i };
        const keyStart = i;
        const keyEnd = stringEnd(t, i);
        const key = JSON.parse(t.slice(keyStart, keyEnd));
        i = skipWs(t, keyEnd) + 1;          // past ':'
        const valueStart = skipWs(t, i);
        const vEnd = valueEnd(t, valueStart);
        members.push({ key, keyStart, valueStart, valueEnd: vEnd });
        i = skipWs(t, vEnd);
        if (t[i] === ',') { i++; continue; }
        if (t[i] === '}') return { members, closeIdx: i };
        throw new Error('bad object near ' + i);
    }
}

function lineIndent(t, idx) {
    const ls = t.lastIndexOf('\n', idx - 1) + 1;
    const m = /^[ \t]*/.exec(t.slice(ls, idx));
    return m ? m[0] : '';
}

function deepEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * New text for game.config.json with sharedAssets.packages = packages (and enabled:true
 * when the key is missing). Only those spans change; everything else keeps its bytes.
 * Falls back to a full re-serialise if the splice does not parse back to `expected`.
 */
function editConfigText(text, expected, packages, addEnabled) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const unitM = /\n([ \t]+)"/.exec(text);
    const unit = unitM ? unitM[1] : '  ';
    const fmtArray = (arr, ind) => arr.length
        ? '[' + eol + arr.map(s => ind + unit + JSON.stringify(s)).join(',' + eol) + eol + ind + ']'
        : '[]';
    const reindent = (json, ind) => json.split('\n').join(eol + ind);

    try {
        const rootOpen = skipWs(text, 0);
        if (text[rootOpen] !== '{') throw new Error('root is not an object');
        const root = objectMembers(text, rootOpen);
        const sa = root.members.filter(m => m.key === 'sharedAssets').pop();
        let out;
        if (sa && text[sa.valueStart] === '{') {
            const inner = objectMembers(text, sa.valueStart);
            const ind = lineIndent(text, sa.keyStart) + unit;
            const pk = inner.members.filter(m => m.key === 'packages').pop();
            const edits = [];   // [start, end, replacement], applied back to front
            if (pk) {
                edits.push([pk.valueStart, pk.valueEnd, fmtArray(packages, lineIndent(text, pk.keyStart))]);
            }
            // New keys go first in the block: "enabled" (if missing), then "packages" (if missing).
            const newLines = [];
            if (addEnabled) newLines.push('"enabled": true');
            if (!pk) newLines.push('"packages": ' + fmtArray(packages, ind));
            if (newLines.length) {
                let head = newLines.map(l => eol + ind + l).join(',');
                head += inner.members.length ? ',' : eol + lineIndent(text, sa.keyStart);
                // an empty "{}" may hold whitespace before "}": drop it so the result stays tidy
                const end = inner.members.length ? sa.valueStart + 1 : inner.closeIdx;
                edits.push([sa.valueStart + 1, end, head]);
            }
            out = text;
            for (const [s, e, r] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + r + out.slice(e);
        } else if (!sa) {
            const block = reindent(JSON.stringify(expected.sharedAssets, null, unit), unit);
            const ins = (root.members.length ? ',' : '') + eol + unit + '"sharedAssets": ' + block;
            const last = root.members[root.members.length - 1];
            const at = last ? last.valueEnd : rootOpen + 1;
            out = text.slice(0, at) + ins + (last ? '' : eol) + text.slice(at);
        } else {
            throw new Error('sharedAssets is not an object');
        }
        if (deepEqual(JSON.parse(out), expected)) return out;
    } catch { /* fall through */ }
    return JSON.stringify(expected, null, unit).split('\n').join(eol) + eol;
}

/** Changed lines between two texts (simple, for showing the edit before saving). */
function lineDiff(before, after) {
    const a = before.split(/\r?\n/);
    const b = after.split(/\r?\n/);
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length - 1, eb = b.length - 1;
    while (ea >= s && eb >= s && a[ea] === b[eb]) { ea--; eb--; }
    const lines = [`@@ line ${s + 1} @@`];
    for (let i = s; i <= ea; i++) lines.push('- ' + a[i]);
    for (let i = s; i <= eb; i++) lines.push('+ ' + b[i]);
    return lines.join('\n');
}

function displayPath(p) {
    const rel = path.relative(assetSync.BASE_DIR, p);
    return (!rel.startsWith('..') && !path.isAbsolute(rel)) ? rel.replace(/\\/g, '/') : p;
}

/**
 * Make assetId belong to exactly the given games: package <gameId>-models per game in
 * packages.json (added to / removed from), and each chosen game subscribed to its package
 * via sharedAssets.packages in game.config.json. dryRun returns the same result, writing nothing.
 */
async function assignGames(assetId, gameIds, { dryRun = false } = {}) {
    checkAssetId(assetId);
    return serial(async () => {
        const games = assetSync.discoverGames();
        const chosen = resolveGameIds(games, gameIds);
        const chosenIds = new Set(chosen.map(g => g.id));
        const now = nowIso();

        const pkgData = (await readJsonFile(assetSync.PACKAGES_PATH)) || { schemaVersion: 1, packages: [] };
        if (!Array.isArray(pkgData.packages)) pkgData.packages = [];
        if (!pkgData.schemaVersion) pkgData.schemaVersion = 1;

        const touched = {};
        let pkgChanged = false;
        for (const g of games) {
            const pid = packageIdFor(g.id);
            let pkg = pkgData.packages.find(p => p.id === pid);
            const want = chosenIds.has(g.id);
            if (want) {
                if (!pkg) {
                    pkg = {
                        id: pid,
                        name: `${g.name || g.folder} models`,
                        description: 'Models assigned to this game from the Lumina character pipeline',
                        dimension: '3d',
                        managedBy: 'lumina-pipeline',
                        assets: [],
                        created: now,
                        updated: now
                    };
                    pkgData.packages.push(pkg);
                }
                if (!Array.isArray(pkg.assets)) pkg.assets = [];
                if (!pkg.assets.includes(assetId)) {
                    pkg.assets.push(assetId);
                    pkg.updated = now;
                    pkgChanged = true;
                }
                touched[pid] = pkg;
            } else if (pkg && Array.isArray(pkg.assets) && pkg.assets.includes(assetId)) {
                pkg.assets = pkg.assets.filter(a => a !== assetId);
                pkg.updated = now;
                pkgChanged = true;
                touched[pid] = pkg;
            }
        }

        const configEdits = [];
        const warnings = [];
        for (const g of chosen) {
            const pid = packageIdFor(g.id);
            const file = g.configPath;
            const exists_ = await exists(file);
            const text = exists_ ? await fsp.readFile(file, 'utf8') : '{\n}\n';
            let cfg;
            try { cfg = JSON.parse(text); } catch { throw httpError(409, `${displayPath(file)} is not valid JSON; fix it by hand first`); }
            const sa = (cfg.sharedAssets && typeof cfg.sharedAssets === 'object') ? cfg.sharedAssets : null;
            const before = { enabled: sa ? sa.enabled : undefined, packages: sa && Array.isArray(sa.packages) ? sa.packages.slice() : [] };
            const alreadyIn = before.packages.includes(pid);
            const addEnabled = !sa || sa.enabled === undefined;
            if (alreadyIn && !addEnabled) {
                if (sa && sa.enabled === false) warnings.push(`${g.id}: sharedAssets.enabled is false, so sync skips this game`);
                continue;
            }
            if (sa && sa.enabled === false) warnings.push(`${g.id}: sharedAssets.enabled is false, so sync skips this game (left unchanged)`);
            if (!exists_) warnings.push(`${g.id}: has no game.config.json; one is created holding only the sharedAssets block`);
            if (sa && !before.packages.length && Array.isArray(sa.pools) && sa.pools.length) {
                warnings.push(`${g.id}: switches from pool-based to package-based sync; its pools are ignored once it subscribes to a package`);
            }
            const packages = alreadyIn ? before.packages : before.packages.concat(pid);
            const expected = JSON.parse(text);
            if (!expected.sharedAssets || typeof expected.sharedAssets !== 'object') {
                expected.sharedAssets = { enabled: true, packages };
            } else {
                if (addEnabled) {
                    // enabled is inserted as the first key of the block
                    expected.sharedAssets = { enabled: true, ...expected.sharedAssets };
                }
                if ('packages' in expected.sharedAssets) expected.sharedAssets.packages = packages;
                else expected.sharedAssets = addEnabled
                    ? { enabled: true, packages, ...expected.sharedAssets }
                    : { packages, ...expected.sharedAssets };
            }
            const after = exists_
                ? editConfigText(text, expected, packages, addEnabled)
                : JSON.stringify(expected, null, 2) + '\n';
            configEdits.push({
                gameId: g.id,
                file: displayPath(file),
                created: !exists_,
                before,
                after: { enabled: expected.sharedAssets.enabled, packages },
                diff: lineDiff(text, after),
                _path: file,
                _text: after
            });
        }

        if (!dryRun) {
            if (pkgChanged || !(await exists(assetSync.PACKAGES_PATH))) {
                await writeJsonAtomic(assetSync.PACKAGES_PATH, pkgData);
            }
            for (const e of configEdits) await writeFileAtomic(e._path, e._text);
        }

        return {
            assetId,
            games: chosen.map(g => g.id),
            dryRun: !!dryRun,
            packages: touched,
            configEdits: configEdits.map(({ _path, _text, ...rest }) => rest),
            warnings
        };
    });
}

/* ============================================================
   sync — wraps asset_sync.syncGame
   ============================================================ */

const STATE_OF = {
    NEW_ASSET: 'not-synced',
    UP_TO_DATE: 'in-sync',
    UPDATE_AVAILABLE: 'update-available',
    LOCAL_MODIFIED: 'locally-modified',
    LOCAL_ONLY: 'locally-modified',
    SKIPPED_NO_FORMAT: 'no-format',
    SOURCE_MISSING: 'source-missing'
};

/**
 * Dry run (default) or execute asset_sync for the given games. force overwrites
 * locally modified copies (asset_sync keeps <file>.backup). Note: asset_sync uses
 * synchronous fs, so a large execute briefly blocks the event loop.
 */
async function sync(gameIds, { execute = false, force = false, assetId = null } = {}) {
    if (assetId != null) checkAssetId(assetId);
    return serial(async () => {
        const games = resolveGameIds(assetSync.discoverGames(), gameIds);
        const catalog = assetSync.buildCatalog();        // fresh, in memory (approve keeps catalog.json current)
        const results = games.map((g) => {
            const r = assetSync.syncGame(g, catalog, { execute: !!execute, force: !!force, filterAssetId: assetId || null });
            const actions = (r.actions || []).map(a => ({
                assetId: a.asset.id,
                version: a.asset.version,
                status: a.status,
                state: a.executed ? 'in-sync' : (STATE_OF[a.status] || a.status),
                file: a.file ? a.file.name : null,
                targetPath: a.relTarget || null,
                executed: !!a.executed,
                needsForce: !a.executed && (a.status === 'LOCAL_MODIFIED' || a.status === 'LOCAL_ONLY'),
                error: a.error || null
            }));
            return {
                gameId: g.id,
                folder: g.folder,
                skipped: !!r.skipped,
                reason: r.reason || null,
                actions,
                errors: r.errors || [],
                summary: {
                    copied: actions.filter(a => a.executed).length,
                    toCopy: actions.filter(a => !a.executed && (a.status === 'NEW_ASSET' || a.status === 'UPDATE_AVAILABLE')).length,
                    upToDate: actions.filter(a => a.status === 'UP_TO_DATE').length,
                    needsForce: actions.filter(a => a.needsForce).length
                }
            };
        });
        return { execute: !!execute, force: !!force, results };
    });
}

/**
 * Per-game overview for GET /api/assets/sync-status (same shape as the old built-in:
 * {id, folder, eligible, synced, lastSync}), resolving packages first, then pools.
 */
function syncOverview() {
    const catalog = assetSync.readJson(assetSync.CATALOG_PATH) || { assets: [] };
    return assetSync.discoverGames().filter(g => g.sharedAssets && g.sharedAssets.enabled).map(g => {
        const sa = g.sharedAssets;
        const exclude = sa.exclude || [];
        let eligible;
        if (Array.isArray(sa.packages) && sa.packages.length) {
            eligible = assetSync.resolvePackageAssets(catalog, sa.packages, exclude);
        } else {
            const ids = new Set();
            for (const pool of (Array.isArray(sa.pools) ? sa.pools : [])) {
                for (const a of assetSync.matchAssets(catalog, pool, exclude)) ids.add(a.id);
            }
            eligible = [...ids];
        }
        const state = assetSync.loadSyncState(g.dirPath);
        return {
            id: g.id,
            folder: g.folder,
            eligible: eligible.length,
            synced: Object.keys(state.syncedAssets).length,
            lastSync: state.lastSync
        };
    });
}

module.exports = {
    approve, gameStatus, assignGames, sync, listGames, syncOverview,
    findMasterDir, packageIdFor,
    // exposed for tests
    _editConfigText: editConfigText,
    SHARED_ASSETS_DIR: SHARED
};
