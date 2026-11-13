#!/usr/bin/env node
/**
 * End-to-end test for server/routes/pipeline-models.js (agent P1).
 *
 *   node scripts/test-pipeline-models.js [--keep] [--port 3211] [--fake-port 8301]
 *
 * Starts scripts/fake-comfyui.js (normal on --fake-port, --fail on --fake-port+1)
 * and Lumina (server.js) on --port, with every pipeline/data/shared/games path
 * and the settings file pointed at a fresh temp folder:
 *   %TEMP%/lumina-p1-test-<ts>/{pipeline,data,shared_assets,games,settings.json}
 * The temp pipeline gets a copy of pipeline/concepts/approved + pipeline/workflows.
 * Never touches port 3001, real ComfyUI (8189), pipeline/, data/ or shared_assets/.
 * Exit code 0 = all assertions passed. --keep leaves the temp folder for inspection.
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const argVal = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const KEEP = args.includes('--keep');
const PORT = Number(argVal('--port', 3211));
const FAKE_PORT = Number(argVal('--fake-port', 8301));
const FAIL_PORT = FAKE_PORT + 1;
if ([3001, 8189].includes(PORT) || [3001, 8189].includes(FAKE_PORT) || [3001, 8189].includes(FAIL_PORT)) {
    console.error('Refusing to use a live port (3001/8189).');
    process.exit(2);
}

const TMP = path.join(os.tmpdir(), `lumina-p1-test-${Date.now()}`);
const DIRS = {
    pipeline: path.join(TMP, 'pipeline'),
    data: path.join(TMP, 'data'),
    shared: path.join(TMP, 'shared_assets'),
    games: path.join(TMP, 'games'),
    comfyNone: path.join(TMP, 'comfyui-not-installed'),
    settings: path.join(TMP, 'settings.json')
};
const GEN = path.join(DIRS.pipeline, 'concepts', 'generated');
const REJ = path.join(DIRS.pipeline, 'concepts', 'rejected');
const APPROVED = path.join(DIRS.pipeline, 'concepts', 'approved');

let passed = 0;
let failed = 0;
const procs = [];
const sseEvents = [];

function ok(cond, msg) {
    if (cond) { passed++; console.log('  PASS ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
    return cond;
}
function section(t) { console.log('\n== ' + t); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const exists = p => fsp.access(p).then(() => true, () => false);
const sha = async p => crypto.createHash('sha256').update(await fsp.readFile(p)).digest('hex');

/* ---------- HTTP ---------- */
function request(method, p, body, port = PORT) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const req = http.request({
            host: '127.0.0.1', port, path: p, method,
            headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                let json = null;
                try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
                resolve({ status: res.statusCode, headers: res.headers, json, buf });
            });
        });
        req.on('error', reject);
        req.setTimeout(30000, () => req.destroy(new Error('timeout ' + p)));
        if (data) req.write(data);
        req.end();
    });
}
const api = (m, p, b) => request(m, p, b);

async function waitFor(fn, ms = 20000, step = 250) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
        try { last = await fn(); if (last) return last; } catch { /* retry */ }
        await sleep(step);
    }
    return null;
}

async function waitRun(id, run, statuses = ['done', 'failed'], ms = 20000) {
    return waitFor(async () => {
        const r = await api('GET', `/api/pipeline/models/${id}`);
        const x = r.json && r.json.runs && r.json.runs.find(q => q.id === run);
        return x && statuses.includes(x.status) ? r.json : null;
    }, ms);
}

/* ---------- processes ---------- */
function startProc(name, argv, env) {
    const child = spawn(process.execPath, argv, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const logFile = fs.createWriteStream(path.join(TMP, `${name}.log`), { flags: 'a' });
    child.stdout.pipe(logFile);
    child.stderr.pipe(logFile);
    procs.push(child);
    return child;
}
function stopProc(child) {
    return new Promise(resolve => {
        if (!child || child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
        setTimeout(resolve, 3000);
    });
}

function startFake(port, extra = []) {
    return startProc(`fake-${port}`, [path.join(ROOT, 'scripts', 'fake-comfyui.js'), '--port', String(port), '--delay', '1500', ...extra], {});
}

let preload = null;
function startServer() {
    const argv = [];
    if (preload) argv.push('--require', preload);
    argv.push(path.join(ROOT, 'server.js'));
    return startProc('server', argv, {
        LUMINA_PORT: String(PORT),
        LUMINA_HOST: '127.0.0.1',
        LUMINA_PIPELINE_DIR: DIRS.pipeline,
        LUMINA_DATA_DIR: DIRS.data,
        LUMINA_SHARED_ASSETS_DIR: DIRS.shared,
        LUMINA_GAMES_DIR: DIRS.games,
        LUMINA_SETTINGS: DIRS.settings,
        LUMINA_PIPELINE_POLL_MS: '400'
    });
}
async function waitUp(port, p) {
    return waitFor(async () => (await request('GET', p, undefined, port)).status < 500, 20000, 200);
}

/* ---------- SSE ---------- */
function listenSse() {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/claude/events' }, res => {
        let buf = '';
        res.on('data', c => {
            buf += c.toString('utf8');
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
                const block = buf.slice(0, i); buf = buf.slice(i + 2);
                const ev = /^event: (.+)$/m.exec(block);
                const data = /^data: (.+)$/m.exec(block);
                if (ev && ev[1] === 'pipeline-updated' && data) {
                    try { sseEvents.push(JSON.parse(data[1])); } catch { /* ignore */ }
                }
            }
        });
    });
    req.on('error', () => {});
    return req;
}

/* ---------- setup ---------- */
async function setup() {
    await fsp.mkdir(TMP, { recursive: true });
    for (const d of [DIRS.data, DIRS.shared, DIRS.games, GEN, REJ]) await fsp.mkdir(d, { recursive: true });
    await fsp.cp(path.join(ROOT, 'pipeline', 'concepts', 'approved'), APPROVED, { recursive: true });
    await fsp.cp(path.join(ROOT, 'pipeline', 'workflows'), path.join(DIRS.pipeline, 'workflows'), { recursive: true });
    await fsp.writeFile(DIRS.settings, JSON.stringify({
        roots: [], devices: [],
        comfyui: { url: `http://127.0.0.1:${FAKE_PORT}`, dir: DIRS.comfyNone }
    }, null, 2));
    // Test-only stub when P2's library is not installed yet (never written into server/lib).
    if (!(await exists(path.join(ROOT, 'server', 'lib', 'asset-library.js')))) {
        const stub = path.join(TMP, 'asset-library-stub.js');
        await fsp.writeFile(stub, `'use strict';
const fs = require('fs'); const path = require('path');
const versions = {};
module.exports = { async approve(o) {
  const dir = path.join(process.env.LUMINA_SHARED_ASSETS_DIR, '3d', o.category, o.assetId);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(o.runDir, 'model.glb'), path.join(dir, o.assetId + '.glb'));
  const version = (versions[o.assetId] || 0) + 1; versions[o.assetId] = version;
  fs.writeFileSync(path.join(dir, 'asset.meta.json'), JSON.stringify({ id: o.assetId, version, sourceRun: o.sourceRun }));
  return { version, dir, files: [o.assetId + '.glb'] };
} };\n`);
        preload = path.join(TMP, 'preload-stub.js');
        await fsp.writeFile(preload, `'use strict';
const Module = require('module'); const orig = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (/[\\\\/]asset-library$/.test(req)) return ${JSON.stringify(stub)};
  return orig.call(this, req, parent, ...rest);
};\n`);
        console.log('(server/lib/asset-library.js missing — using a test-only stub via --require)');
    }
    const files = (await fsp.readdir(APPROVED)).filter(f => /\.(png|jpe?g|webp)$/i.test(f)).sort();
    if (files.length < 4) throw new Error('Need at least 4 concept images in pipeline/concepts/approved, found ' + files.length);
    return files;
}

/* ---------- main ---------- */
async function main() {
    const realApprovedBefore = (await fsp.readdir(path.join(ROOT, 'pipeline', 'concepts', 'approved'))).length;
    const realJobsBefore = await exists(path.join(ROOT, 'data', 'pipeline-jobs.json'));
    const concepts = await setup();
    console.log('Temp root: ' + TMP);

    startFake(FAKE_PORT);
    startFake(FAIL_PORT, ['--fail']);
    if (!(await waitUp(FAKE_PORT, '/system_stats')) || !(await waitUp(FAIL_PORT, '/system_stats'))) throw new Error('fake ComfyUI did not start');
    let server = startServer();
    if (!(await waitUp(PORT, '/api/pipeline/jobs'))) throw new Error('Lumina test server did not start (see ' + path.join(TMP, 'server.log') + ')');
    let sse = listenSse();
    await sleep(300);

    section('empty state');
    let r = await api('GET', '/api/pipeline/models');
    ok(r.status === 200 && Array.isArray(r.json.assets) && r.json.assets.length === 0, 'GET /api/pipeline/models → empty list');

    section('create from concept → run-001');
    r = await api('POST', '/api/pipeline/models', { fromConcept: concepts[0], id: 'testHero', faceCount: 20000 });
    ok(r.status === 200, `POST /api/pipeline/models → 200 (${r.status} ${r.json && r.json.error || ''})`);
    ok(r.json && r.json.status === 'queued' && r.json.runs.length === 1 && r.json.runs[0].id === 'run-001', 'asset queued with run-001');
    ok(!(await exists(path.join(APPROVED, concepts[0]))), 'concept moved out of concepts/approved');
    ok(await exists(path.join(GEN, 'testHero', 'concept' + path.extname(concepts[0]).toLowerCase())), 'concept is in generated/testHero/');
    r = await api('GET', '/api/pipeline/jobs');
    ok(r.json.jobs.length === 1 && r.json.jobs[0].assetId === 'testHero' && r.json.jobs[0].run === 'run-001', 'GET /api/pipeline/jobs lists the pending job');
    let a = await waitRun('testHero', 'run-001');
    const run1Dir = path.join(GEN, 'testHero', 'runs', 'run-001');
    ok(a && a.runs[0].status === 'done', 'run-001 done');
    ok(a && a.status === 'review', 'asset status review');
    const glb = await fsp.readFile(path.join(run1Dir, 'model.glb')).catch(() => Buffer.alloc(0));
    ok(glb.length > 12 && glb.readUInt32LE(0) === 0x46546c67, 'run-001/model.glb is a GLB');
    ok(await exists(path.join(run1Dir, 'model.glb.png')), 'run-001/model.glb.png preview');
    ok(await exists(path.join(run1Dir, 'mv', 'MV_00001_.png')), 'run-001/mv/MV_00001_.png');
    const runJson = JSON.parse(await fsp.readFile(path.join(run1Dir, 'run.json'), 'utf8'));
    ok(runJson.status === 'done' && runJson.comfyPrefix === 'lumina/testHero/run-001/model' && runJson.seeds && runJson.seeds['37'] != null, 'run.json done with prefix + seeds');
    ok(a && a.runs[0].modelUrl && a.runs[0].previewUrl && a.conceptUrl, 'modelUrl/previewUrl/conceptUrl present');
    r = await api('GET', a.runs[0].modelUrl);
    ok(r.status === 200 && r.headers['content-type'] === 'model/gltf-binary' && r.buf.length === glb.length, 'file endpoint streams model.glb');
    r = await api('GET', '/api/pipeline/jobs');
    ok(r.json.jobs.length === 0, 'job removed after collection');
    ok(sseEvents.some(e => e.id === 'testHero' && e.run === 'run-001' && e.status === 'queued'), 'SSE pipeline-updated (queued)');
    ok(sseEvents.some(e => e.id === 'testHero' && e.run === 'run-001' && e.status === 'review'), 'SSE pipeline-updated (done → review)');

    section('duplicate create');
    r = await api('POST', '/api/pipeline/models', { fromConcept: concepts[1], id: 'testHero' });
    ok(r.status === 409, 'create with an existing id → 409');
    ok(await exists(path.join(APPROVED, concepts[1])), 'concept left in approved after 409');

    section('rebuild → run-002, run-001 untouched');
    const h1 = await sha(path.join(run1Dir, 'model.glb'));
    const m1 = (await fsp.stat(path.join(run1Dir, 'model.glb'))).mtimeMs;
    const rj1 = await fsp.readFile(path.join(run1Dir, 'run.json'), 'utf8');
    r = await api('POST', '/api/pipeline/models/testHero/generate', { faceCount: 85000 });
    ok(r.status === 200 && r.json.runs.length === 2 && r.json.runs[1].id === 'run-002' && r.json.runs[1].status === 'queued', 'POST generate → run-002 queued');
    a = await waitRun('testHero', 'run-002');
    ok(a && a.runs[1].status === 'done' && a.runs[1].faceCount === 85000, 'run-002 done with faceCount 85000');
    ok(await sha(path.join(run1Dir, 'model.glb')) === h1 && (await fsp.stat(path.join(run1Dir, 'model.glb'))).mtimeMs === m1
        && await fsp.readFile(path.join(run1Dir, 'run.json'), 'utf8') === rj1, 'run-001 untouched');

    section('choose + approve');
    r = await api('POST', '/api/pipeline/models/testHero/runs/run-001/choose');
    ok(r.status === 200 && r.json.chosenRun === 'run-001', 'choose run-001');
    r = await api('POST', '/api/pipeline/models/testHero/approve', { run: 'run-002', category: 'characters' });
    ok(r.status === 200 && r.json.library && r.json.library.version === 1 && r.json.asset.status === 'approved' && r.json.asset.approvedVersion === 1 && r.json.asset.chosenRun === 'run-002',
        `approve run-002 → library v1 (${r.status} ${r.json && r.json.error || ''})`);
    ok(await exists(path.join(DIRS.shared, '3d', 'characters', 'testHero', 'testHero.glb')), 'master GLB in temp shared_assets/3d/characters/testHero/');
    r = await api('POST', '/api/pipeline/models/testHero/approve', { run: 'run-001' });
    ok(r.status === 200 && r.json.library.version === 2 && r.json.asset.approvedVersion === 2, 're-approve run-001 → v2');

    section('failed path (fake --fail)');
    r = await request('POST', '/api/settings', { settings: { comfyui: { url: `http://127.0.0.1:${FAIL_PORT}`, dir: DIRS.comfyNone } } });
    ok(r.status === 200, 'switch comfyui.url to the failing fake');
    r = await api('POST', '/api/pipeline/models', { fromConcept: concepts[1], id: 'testFail' });
    ok(r.status === 200, 'create testFail');
    a = await waitRun('testFail', 'run-001');
    ok(a && a.runs[0].status === 'failed' && /forced failure/.test(a.runs[0].error || ''), `run failed with ComfyUI error text (${a && a.runs[0].error})`);
    ok(a && a.status === 'review', 'failed-only asset status review');
    ok(a && a.history.some(h => h.event === 'failed'), 'history has failed event');
    r = await request('POST', '/api/settings', { settings: { comfyui: { url: `http://127.0.0.1:${FAKE_PORT}`, dir: DIRS.comfyNone } } });

    section('ComfyUI unreachable at queue time');
    r = await request('POST', '/api/settings', { settings: { comfyui: { url: 'http://127.0.0.1:1', dir: DIRS.comfyNone } } });
    r = await api('POST', '/api/pipeline/models', { fromConcept: concepts[2], id: 'testDown' });
    ok(r.status === 502 && /not reachable/.test(r.json.error), 'create while ComfyUI down → 502');
    ok(await exists(path.join(APPROVED, concepts[2])) && !(await exists(path.join(GEN, 'testDown'))), 'nothing moved or created');
    r = await request('POST', '/api/settings', { settings: { comfyui: { url: `http://127.0.0.1:${FAKE_PORT}`, dir: DIRS.comfyNone } } });

    section('restart mid-job → collector resumes');
    r = await api('POST', '/api/pipeline/models', { fromConcept: concepts[2], id: 'testRestart' });
    ok(r.status === 200 && r.json.runs[0].status === 'queued', 'create testRestart (queued)');
    sse.destroy();
    await stopProc(server);
    const jobsFile = JSON.parse(await fsp.readFile(path.join(DIRS.data, 'pipeline-jobs.json'), 'utf8'));
    ok(jobsFile.jobs.some(j => j.assetId === 'testRestart'), 'job persisted in <DATA_DIR>/pipeline-jobs.json');
    const stillQueued = JSON.parse(await fsp.readFile(path.join(GEN, 'testRestart', 'runs', 'run-001', 'run.json'), 'utf8'));
    ok(stillQueued.status !== 'done', 'run not collected while server was down');
    await sleep(2000);
    server = startServer();
    ok(!!(await waitUp(PORT, '/api/pipeline/jobs')), 'server restarted');
    sse = listenSse();
    a = await waitRun('testRestart', 'run-001');
    ok(a && a.runs[0].status === 'done' && await exists(path.join(GEN, 'testRestart', 'runs', 'run-001', 'model.glb')), 'collector resumed and collected run-001');

    section('delete run → trash');
    r = await api('DELETE', '/api/pipeline/models/testRestart/runs/run-001');
    ok(r.status === 200 && r.json.runs.length === 0, 'DELETE run-001 → asset has no runs');
    const trash = path.join(DIRS.pipeline, 'trash', 'testRestart');
    const trashed = await fsp.readdir(trash).catch(() => []);
    ok(trashed.length === 1 && trashed[0].startsWith('run-001-') && await exists(path.join(trash, trashed[0], 'model.glb')), 'run moved to trash/testRestart/run-001-<ts>/');
    r = await api('POST', '/api/pipeline/models/testRestart/generate', {});
    ok(r.status === 200 && r.json.runs[0].id === 'run-002', 'next rebuild after delete is run-002 (names never reused)');
    await waitRun('testRestart', 'run-002');

    section('reject / restore');
    r = await api('POST', '/api/pipeline/models/testFail/reject', { note: 'bad hands' });
    ok(r.status === 200 && r.json.ok === true, 'reject → {ok:true}');
    ok(await exists(path.join(REJ, 'testFail', 'asset.json')) && !(await exists(path.join(GEN, 'testFail'))), 'folder moved to concepts/rejected/testFail');
    r = await api('GET', '/api/pipeline/models');
    const rej = r.json.assets.find(x => x.id === 'testFail');
    ok(rej && rej.status === 'rejected' && rej.location === 'rejected', 'rejected asset listed with status rejected');
    r = await api('POST', '/api/pipeline/models/testFail/generate', {});
    ok(r.status === 409, 'generate on a rejected asset → 409');
    r = await api('POST', '/api/pipeline/models/testFail/restore');
    ok(r.status === 200 && r.json.status === 'review' && r.json.location === 'generated', 'restore → review, back in generated');
    ok(r.json.history.some(h => h.event === 'reject' && h.note === 'bad hands') && r.json.history.some(h => h.event === 'restore'), 'history has reject (with note) and restore');

    section('variant + patch');
    r = await api('POST', '/api/pipeline/models/testHero/variant', { newId: 'testHero_ragnorak', name: 'Hero (Ragnorak)' });
    ok(r.status === 200 && r.json.variantOf === 'testHero' && r.json.runs.length === 0 && r.json.concept && r.json.name === 'Hero (Ragnorak)', 'variant created (variantOf, concept copied, no runs)');
    ok(await exists(path.join(GEN, 'testHero_ragnorak', r.json.concept)), 'variant concept file exists');
    r = await api('POST', '/api/pipeline/models/testHero/variant', { newId: 'testHero_ragnorak' });
    ok(r.status === 409, 'variant with existing id → 409');
    r = await api('PATCH', '/api/pipeline/models/testHero_ragnorak', { name: 'Renamed', starred: true, faceCount: 85000, category: 'props' });
    ok(r.status === 200 && r.json.name === 'Renamed' && r.json.starred === true && r.json.faceCount === 85000 && r.json.category === 'props', 'PATCH name/starred/faceCount/category');
    r = await api('PATCH', '/api/pipeline/models/testHero_ragnorak', { starred: 'yes' });
    ok(r.status === 400, 'PATCH invalid starred → 400');

    section('legacy POST /api/pipeline/generate wrapper');
    r = await api('POST', '/api/pipeline/generate', { modelName: 'legacyOne', imageFile: concepts[3], faceCount: 20000 });
    ok(r.status === 200 && r.json.ok === true && r.json.promptId && r.json.modelName === 'legacyOne' && r.json.faceCount === 20000 && r.json.imageFile === concepts[3],
        `legacy response fields ok/promptId/modelName/faceCount/imageFile (${r.status} ${r.json && r.json.error || ''})`);
    const tracker = JSON.parse(await fsp.readFile(path.join(DIRS.pipeline, 'tracker.json'), 'utf8'));
    ok(tracker.assets.legacyOne && tracker.assets.legacyOne.stage === 'converting', 'temp pipeline/tracker.json has legacyOne (converting)');
    a = await waitRun('legacyOne', 'run-001');
    ok(a && a.runs[0].status === 'done', 'legacy job collected (run-001 done)');
    r = await api('POST', '/api/pipeline/generate', { modelName: 'x' });
    ok(r.status === 400, 'legacy without imageFile → 400');

    section('path traversal / validation');
    const bad = [
        ['GET', '/api/pipeline/models/testHero/file?path=' + encodeURIComponent('../../../../server.js'), 403],
        ['GET', '/api/pipeline/models/testHero/file?path=' + encodeURIComponent('..\\..\\approved\\x.png'), 403],
        ['GET', '/api/pipeline/models/testHero/file?path=' + encodeURIComponent('C:\\Windows\\win.ini'), 403],
        ['GET', '/api/pipeline/models/testHero/file?path=' + encodeURIComponent('runs/run-001/../../../testFail/asset.json'), 403],
        ['GET', '/api/pipeline/models/' + encodeURIComponent('..\\..\\..\\data'), 400],
        ['GET', '/api/pipeline/models/' + encodeURIComponent('../x'), 400],
        ['GET', '/api/pipeline/models/te$t', 400],
        ['DELETE', '/api/pipeline/models/testHero/runs/' + encodeURIComponent('..\\run-001'), 400],
        ['POST', '/api/pipeline/models/testHero/runs/' + encodeURIComponent('../..') + '/choose', 400]
    ];
    for (const [m, p, want] of bad) {
        r = await api(m, p);
        ok(r.status === want, `${m} ${p} → ${want} (got ${r.status})`);
    }
    const badBodies = [
        ['POST', '/api/pipeline/models', { fromConcept: '../approved/' + concepts[2] }, 400],
        ['POST', '/api/pipeline/models', { fromConcept: '..\\..\\tracker.json' }, 400],
        ['POST', '/api/pipeline/models', { fromConcept: 'C:\\Windows\\win.ini' }, 400],
        ['POST', '/api/pipeline/models', { fromConcept: concepts[2], id: '../evil' }, 400],
        ['POST', '/api/pipeline/models', { fromConcept: 'missing.png', id: 'nope' }, 404],
        ['POST', '/api/pipeline/models/testHero/approve', { run: '../run-001' }, 400],
        ['POST', '/api/pipeline/models/testHero/approve', { run: 'run-001', category: '../../etc' }, 400],
        ['POST', '/api/pipeline/models/testHero/variant', { newId: '..\\evil' }, 400],
        ['POST', '/api/pipeline/generate', { modelName: '../evil', imageFile: concepts[2] }, 400],
        ['POST', '/api/pipeline/generate', { modelName: 'evil2', imageFile: '../../tracker.json' }, 400]
    ];
    for (const [m, p, b, want] of badBodies) {
        r = await api(m, p, b);
        ok(r.status === want, `${m} ${p} ${JSON.stringify(b)} → ${want} (got ${r.status})`);
    }
    ok(!(await exists(path.join(DIRS.pipeline, 'concepts', 'evil'))) && !(await exists(path.join(GEN, 'evil'))), 'no stray folders created');
    r = await api('GET', '/api/pipeline/models/nobody');
    ok(r.status === 404, 'unknown id → 404');
    r = await api('GET', '/api/pipeline/models/testHero/games');
    ok(r.status !== 200 || !r.json || !('runs' in r.json), '/games is left to pipeline-library.js');

    section('real folders untouched');
    ok((await fsp.readdir(path.join(ROOT, 'pipeline', 'concepts', 'approved'))).length === realApprovedBefore, 'real pipeline/concepts/approved unchanged');
    ok((await exists(path.join(ROOT, 'data', 'pipeline-jobs.json'))) === realJobsBefore, 'real data/pipeline-jobs.json not created');

    sse.destroy();
}

async function cleanup() {
    for (const p of procs) await stopProc(p);
    if (KEEP) console.log('\nKept temp folder: ' + TMP);
    else await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
}

main()
    .catch(err => { failed++; console.error('\nERROR ' + (err && err.stack || err)); })
    .finally(async () => {
        await cleanup();
        console.log(`\n${passed} passed, ${failed} failed`);
        process.exit(failed ? 1 : 0);
    });
