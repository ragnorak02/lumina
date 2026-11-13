#!/usr/bin/env node
/* ============================================================
   test-asset-library.js — server/lib/asset-library.js + asset_sync.js

   Runs entirely in a fresh temp folder (os.tmpdir()/lumina-p2-XXXX):
     shared_assets/  folder structure copied from the real one, empty packages.json
     games/projectRagnorak  game.config.json + project.godot copied (read-only) from the real game
     games/miniGame         minimal config, no sharedAssets block
     games/noShare          CLAUDE.md only (not assigned)
     pipeline/concepts/generated/testKnight/  fake runs

   Never writes the real shared_assets/, games/ or pipeline/.
   Usage: node scripts/test-asset-library.js [--keep]
   ============================================================ */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const REPO = path.resolve(__dirname, '..');
const KEEP = process.argv.includes('--keep');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-p2-'));
const SHARED = path.join(TMP, 'shared_assets');
const GAMES = path.join(TMP, 'games');
const PIPE = path.join(TMP, 'pipeline');

process.env.LUMINA_SHARED_ASSETS_DIR = SHARED;
process.env.LUMINA_GAMES_DIR = GAMES;
process.env.LUMINA_PIPELINE_DIR = PIPE;

/* ---------- fixtures ---------- */
function copyDirStructure(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        if (e.isDirectory()) copyDirStructure(path.join(src, e.name), path.join(dst, e.name));
    }
}
copyDirStructure(path.join(REPO, 'shared_assets'), SHARED);
fs.writeFileSync(path.join(SHARED, 'packages.json'), JSON.stringify({ schemaVersion: 1, packages: [] }, null, 2) + '\n');

const RAG = path.join(GAMES, 'projectRagnorak');
fs.mkdirSync(RAG, { recursive: true });
fs.copyFileSync(path.join(REPO, 'games', 'projectRagnorak', 'game.config.json'), path.join(RAG, 'game.config.json'));
fs.copyFileSync(path.join(REPO, 'games', 'projectRagnorak', 'project.godot'), path.join(RAG, 'project.godot'));
const RAG_CFG_ORIG = fs.readFileSync(path.join(RAG, 'game.config.json'), 'utf8');

const MINI = path.join(GAMES, 'miniGame');
fs.mkdirSync(MINI, { recursive: true });
const MINI_CFG_ORIG = '{\n  "id": "miniGame",\n  "title": "Mini Game",\n  "engine": "html5"\n}\n';
fs.writeFileSync(path.join(MINI, 'game.config.json'), MINI_CFG_ORIG);

// For a verification server started on the kept folder (--keep): ComfyUI points at an
// unused port and the ComfyUI dir at a folder that does not exist, never the real ones.
fs.writeFileSync(path.join(TMP, 'settings.json'), JSON.stringify({
    comfyui: { url: 'http://127.0.0.1:8392', dir: path.join(TMP, 'no-comfyui') }
}, null, 2) + '\n');
fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });

fs.mkdirSync(path.join(GAMES, 'noShare'), { recursive: true });
fs.writeFileSync(path.join(GAMES, 'noShare', 'CLAUDE.md'), '# noShare\n');

const ASSET = 'testKnight';
const ADIR = path.join(PIPE, 'concepts', 'generated', ASSET);
const RUN1 = path.join(ADIR, 'runs', 'run-001');
const RUN2 = path.join(ADIR, 'runs', 'run-002');
fs.mkdirSync(RUN1, { recursive: true });
fs.mkdirSync(RUN2, { recursive: true });
fs.writeFileSync(path.join(RUN1, 'model.glb'), 'glTF-fake-run-001');
fs.writeFileSync(path.join(RUN1, 'model.glb.png'), 'png-run-001');
fs.writeFileSync(path.join(RUN2, 'model.glb'), 'glTF-fake-run-002-different');
fs.writeFileSync(path.join(RUN1, 'run.json'), JSON.stringify({ id: 'run-001', status: 'done', outputs: { model: 'model.glb', preview: 'model.glb.png' } }));
fs.writeFileSync(path.join(RUN2, 'run.json'), JSON.stringify({ id: 'run-002', status: 'done', outputs: { model: 'model.glb' } }));
fs.writeFileSync(path.join(ADIR, 'concept.png'), 'concept-png');
fs.writeFileSync(path.join(ADIR, 'asset.json'), JSON.stringify({
    schemaVersion: 1, id: ASSET, name: 'Test Knight', status: 'review', concept: 'concept.png',
    category: 'characters', games: [], history: []
}, null, 2));

/* ---------- load after env is set ---------- */
const assetSync = require('./asset_sync.js');
const lib = require('../server/lib/asset-library.js');

assert.strictEqual(assetSync.SHARED_ASSETS_DIR, path.resolve(SHARED), 'LUMINA_SHARED_ASSETS_DIR honoured');
assert.strictEqual(assetSync.GAMES_DIR, path.resolve(GAMES), 'LUMINA_GAMES_DIR honoured');
assert.ok(!assetSync.SHARED_ASSETS_DIR.startsWith(REPO) && !assetSync.GAMES_DIR.startsWith(REPO), 'never the real tree');

const sha = (p) => 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const statusOf = (rows, id) => rows.find(r => r.gameId === id);

let passed = 0;
async function step(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        console.log(`  FAIL  ${name}\n        ${err.stack.split('\n').slice(0, 3).join('\n        ')}`);
        process.exitCode = 1;
        throw err;
    }
}

(async () => {
    console.log(`\n  asset-library tests (temp: ${TMP})\n`);
    const MASTER = path.join(SHARED, '3d', 'characters', ASSET);
    const RAG_COPY = path.join(RAG, 'assets', 'models', 'shared', ASSET, `${ASSET}.glb`);
    const MINI_COPY = path.join(MINI, 'assets', 'models', 'shared', ASSET, `${ASSET}.glb`);

    await step('discoverGames finds the 3 temp games with server.js ids', () => {
        const ids = assetSync.discoverGames().map(g => g.id).sort();
        assert.deepStrictEqual(ids, ['minigame', 'noshare', 'projectragnorak']);
        const rag = assetSync.discoverGames().find(g => g.id === 'projectragnorak');
        assert.strictEqual(rag.name, 'Project Ragnorak');
        assert.strictEqual(rag.sharedAssets.enabled, true);
    });

    await step('approve -> master files + asset.meta.json v1 + catalog lists it', async () => {
        const r = await lib.approve({ assetId: ASSET, name: 'Test Knight', category: 'characters',
            runDir: RUN1, conceptPath: path.join(ADIR, 'concept.png'), sourceRun: 'run-001' });
        assert.strictEqual(r.version, 1);
        assert.strictEqual(path.resolve(r.dir), path.resolve(MASTER));
        for (const f of [`${ASSET}.glb`, `${ASSET}.glb.png`, 'concept.png', 'asset.meta.json']) {
            assert.ok(fs.existsSync(path.join(MASTER, f)), f + ' exists');
        }
        const meta = readJson(path.join(MASTER, 'asset.meta.json'));
        assert.strictEqual(meta.version, 1);
        assert.strictEqual(meta.status, 'approved');
        assert.strictEqual(meta.sourceRun, 'run-001');
        assert.strictEqual(meta.concept, 'concept.png');
        assert.match(meta.approvedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
        const glb = meta.files.find(f => f.name === `${ASSET}.glb`);
        assert.strictEqual(glb.sha256, sha(path.join(MASTER, `${ASSET}.glb`)));
        assert.strictEqual(glb.sizeBytes, fs.statSync(path.join(MASTER, `${ASSET}.glb`)).size);
        assert.strictEqual(meta.contentHash, glb.sha256);
        const cat = readJson(path.join(SHARED, 'catalog.json'));
        const entry = cat.assets.find(a => a.id === ASSET);
        assert.ok(entry, 'catalog entry');
        assert.strictEqual(entry.status, 'approved');
        assert.strictEqual(entry.path, `3d/characters/${ASSET}`);
        assert.strictEqual(entry.version, 1);
    });

    await step('re-approve (run-002) -> v2, master overwritten, stale preview dropped', async () => {
        const r = await lib.approve({ assetId: ASSET, category: 'characters', runDir: RUN2,
            conceptPath: path.join(ADIR, 'concept.png'), sourceRun: 'run-002' });
        assert.strictEqual(r.version, 2);
        const meta = readJson(path.join(MASTER, 'asset.meta.json'));
        assert.strictEqual(meta.version, 2);
        assert.strictEqual(meta.sourceRun, 'run-002');
        assert.strictEqual(meta.name, 'Test Knight', 'name kept from v1');
        assert.strictEqual(fs.readFileSync(path.join(MASTER, `${ASSET}.glb`), 'utf8'), 'glTF-fake-run-002-different');
        assert.ok(!fs.existsSync(path.join(MASTER, `${ASSET}.glb.png`)), 'run-002 has no preview');
        assert.strictEqual(readJson(path.join(SHARED, 'catalog.json')).assets.find(a => a.id === ASSET).version, 2);
    });

    await step('assignGames dryRun -> shows config edits, writes nothing', async () => {
        const pkgBefore = fs.readFileSync(path.join(SHARED, 'packages.json'), 'utf8');
        const r = await lib.assignGames(ASSET, ['projectragnorak', 'miniGame'], { dryRun: true });
        assert.strictEqual(r.dryRun, true);
        assert.deepStrictEqual(Object.keys(r.packages).sort(), ['minigame-models', 'projectragnorak-models']);
        assert.strictEqual(r.configEdits.length, 2);
        const rag = r.configEdits.find(e => e.gameId === 'projectragnorak');
        assert.deepStrictEqual(rag.before.packages, []);
        assert.deepStrictEqual(rag.after.packages, ['projectragnorak-models']);
        assert.match(rag.diff, /\+\s+"projectragnorak-models"/);
        assert.ok(r.warnings.some(w => w.includes('pool-based')), 'pool->package warning');
        assert.strictEqual(fs.readFileSync(path.join(SHARED, 'packages.json'), 'utf8'), pkgBefore, 'packages.json untouched');
        assert.strictEqual(fs.readFileSync(path.join(RAG, 'game.config.json'), 'utf8'), RAG_CFG_ORIG, 'rag config untouched');
        assert.strictEqual(fs.readFileSync(path.join(MINI, 'game.config.json'), 'utf8'), MINI_CFG_ORIG, 'mini config untouched');
    });

    await step('assignGames -> packages.json + only sharedAssets.packages edited', async () => {
        await lib.assignGames(ASSET, ['projectragnorak', 'minigame'], { dryRun: false });
        const pk = readJson(path.join(SHARED, 'packages.json'));
        assert.deepStrictEqual(pk.packages.find(p => p.id === 'projectragnorak-models').assets, [ASSET]);
        assert.deepStrictEqual(pk.packages.find(p => p.id === 'minigame-models').assets, [ASSET]);

        const ragText = fs.readFileSync(path.join(RAG, 'game.config.json'), 'utf8');
        const ragCfg = JSON.parse(ragText);
        assert.deepStrictEqual(ragCfg.sharedAssets.packages, ['projectragnorak-models']);
        // Byte-level: put the old "packages": [] back and the file must equal the original
        const restored = ragText.replace(/"packages": \[\s*"projectragnorak-models"\s*\]/, '"packages": []');
        assert.strictEqual(restored, RAG_CFG_ORIG, 'rest of projectRagnorak config byte-identical');

        const miniCfg = readJson(path.join(MINI, 'game.config.json'));
        const miniOrig = JSON.parse(MINI_CFG_ORIG);
        assert.deepStrictEqual(miniCfg.sharedAssets, { enabled: true, packages: ['minigame-models'] });
        delete miniCfg.sharedAssets;
        assert.deepStrictEqual(miniCfg, miniOrig, 'rest of miniGame config unchanged');

        // idempotent: a second call changes nothing
        const again = await lib.assignGames(ASSET, ['projectragnorak', 'minigame'], { dryRun: true });
        assert.strictEqual(again.configEdits.length, 0);
    });

    await step('sync dry run lists NEW_ASSET without copying; execute copies + writes hashes', async () => {
        const dry = await lib.sync(['projectragnorak', 'minigame'], { execute: false });
        for (const g of dry.results) {
            assert.strictEqual(g.actions.length, 1, g.gameId + ' one action');
            assert.strictEqual(g.actions[0].status, 'NEW_ASSET');
            assert.strictEqual(g.actions[0].targetPath, `assets/models/shared/${ASSET}/${ASSET}.glb`);
        }
        assert.ok(!fs.existsSync(RAG_COPY), 'dry run copied nothing');

        const ex = await lib.sync(['projectragnorak', 'minigame'], { execute: true });
        assert.ok(ex.results.every(g => g.actions[0].executed));
        for (const [dir, copy] of [[RAG, RAG_COPY], [MINI, MINI_COPY]]) {
            assert.ok(fs.existsSync(copy), copy);
            const st = readJson(path.join(dir, '.asset_sync.json'));
            assert.strictEqual(st.syncedAssets[ASSET].contentHash, sha(copy));
            assert.strictEqual(st.syncedAssets[ASSET].version, 2);
            assert.strictEqual(st.syncedAssets[ASSET].targetPath, `assets/models/shared/${ASSET}/${ASSET}.glb`);
        }
    });

    await step('gameStatus -> in-sync for assigned games, not-synced for others', async () => {
        const rows = await lib.gameStatus(ASSET);
        assert.strictEqual(rows.length, 3);
        assert.strictEqual(statusOf(rows, 'projectragnorak').status, 'in-sync');
        assert.strictEqual(statusOf(rows, 'projectragnorak').assigned, true);
        assert.strictEqual(statusOf(rows, 'minigame').status, 'in-sync');
        assert.strictEqual(statusOf(rows, 'noshare').status, 'not-synced');
        assert.strictEqual(statusOf(rows, 'noshare').assigned, false);
    });

    await step('edit the copy -> locally-modified', async () => {
        fs.appendFileSync(RAG_COPY, '-edited-in-game');
        const rows = await lib.gameStatus(ASSET);
        assert.strictEqual(statusOf(rows, 'projectragnorak').status, 'locally-modified');
        assert.strictEqual(statusOf(rows, 'minigame').status, 'in-sync');
    });

    await step('approve again (run-001) -> v3, update-available', async () => {
        const r = await lib.approve({ assetId: ASSET, category: 'characters', runDir: RUN1, sourceRun: 'run-001' });
        assert.strictEqual(r.version, 3);
        const rows = await lib.gameStatus(ASSET);
        assert.strictEqual(statusOf(rows, 'minigame').status, 'update-available');
        assert.strictEqual(statusOf(rows, 'projectragnorak').status, 'locally-modified', 'local edit still wins');
    });

    await step('sync without force skips the modified copy', async () => {
        const r = await lib.sync(['projectragnorak', 'minigame'], { execute: true });
        const rag = r.results.find(g => g.gameId === 'projectragnorak').actions[0];
        assert.strictEqual(rag.status, 'LOCAL_MODIFIED');
        assert.strictEqual(rag.executed, false);
        assert.strictEqual(rag.needsForce, true);
        assert.match(fs.readFileSync(RAG_COPY, 'utf8'), /edited-in-game/);
        assert.strictEqual(r.results.find(g => g.gameId === 'minigame').actions[0].executed, true);
    });

    await step('sync with force -> in-sync (with .backup of the local edit)', async () => {
        await lib.sync(['projectragnorak', 'minigame'], { execute: true, force: true });
        assert.ok(fs.existsSync(RAG_COPY + '.backup'));
        assert.match(fs.readFileSync(RAG_COPY + '.backup', 'utf8'), /edited-in-game/);
        assert.strictEqual(fs.readFileSync(RAG_COPY, 'utf8'), 'glTF-fake-run-001');
        const rows = await lib.gameStatus(ASSET);
        assert.strictEqual(statusOf(rows, 'projectragnorak').status, 'in-sync');
        assert.strictEqual(statusOf(rows, 'minigame').status, 'in-sync');
        assert.strictEqual(statusOf(rows, 'projectragnorak').syncedVersion, 3);
    });

    await step('syncOverview handles package-only games (no pools)', () => {
        const rows = lib.syncOverview();
        const mini = rows.find(r => r.id === 'minigame');
        assert.deepStrictEqual([mini.eligible, mini.synced], [1, 1]);
        assert.strictEqual(rows.find(r => r.id === 'projectragnorak').eligible, 1);
    });

    await step('un-assign a game -> asset leaves its package, config untouched', async () => {
        const cfgBefore = fs.readFileSync(path.join(RAG, 'game.config.json'), 'utf8');
        const r = await lib.assignGames(ASSET, ['minigame'], { dryRun: false });
        assert.deepStrictEqual(r.packages['projectragnorak-models'].assets, []);
        assert.strictEqual(r.configEdits.length, 0);
        assert.strictEqual(fs.readFileSync(path.join(RAG, 'game.config.json'), 'utf8'), cfgBefore);
        const rows = await lib.gameStatus(ASSET);
        assert.strictEqual(statusOf(rows, 'projectragnorak').assigned, false);
        assert.strictEqual(statusOf(rows, 'minigame').assigned, true);
    });

    await step('package sync never falls back to the .png preview (formats filter)', () => {
        const meta = { files: [{ name: 'a.png', format: 'png' }] };
        assert.strictEqual(assetSync.pickFile(meta, ['glb']), null);
    });

    await step('config text edit: CRLF, 4-space, block without packages, empty block', () => {
        const cases = [
            '{\r\n    "id": "x",\r\n    "sharedAssets": {\r\n        "enabled": true,\r\n        "packages": [],\r\n        "targetDir": "a"\r\n    }\r\n}\r\n',
            '{\n  "id": "x",\n  "sharedAssets": {\n    "packages": []\n  }\n}\n',
            '{\n  "id": "x",\n  "sharedAssets": {\n    "enabled": true,\n    "targetDir": "a"\n  }\n}\n',
            '{\n  "id": "x",\n  "sharedAssets": {}\n}\n'
        ];
        for (const text of cases) {
            const src = JSON.parse(text);
            const addEnabled = src.sharedAssets.enabled === undefined;
            let sa = addEnabled ? { enabled: true, ...src.sharedAssets } : { ...src.sharedAssets };
            if ('packages' in sa) sa.packages = ['x-models'];
            else sa = addEnabled ? { enabled: true, packages: ['x-models'], ...sa } : { packages: ['x-models'], ...sa };
            const expected = { ...src, sharedAssets: sa };
            const out = lib._editConfigText(text, expected, ['x-models'], addEnabled);
            assert.deepStrictEqual(JSON.parse(out), expected);
            assert.strictEqual(out.includes('\r\n'), text.includes('\r\n'), 'line endings kept');
            assert.ok(out.startsWith(text.slice(0, text.indexOf('"sharedAssets"'))), 'text before the block unchanged');
        }
    });

    console.log(`\n  ${passed} passed${process.exitCode ? ', FAILURES above' : ', 0 failed'}`);
})().catch(() => { process.exitCode = 1; }).finally(() => {
    if (KEEP) console.log(`  kept: ${TMP}`);
    else fs.rmSync(TMP, { recursive: true, force: true });
});
