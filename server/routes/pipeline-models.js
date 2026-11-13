/* ============================================================
   server/routes/pipeline-models.js — character pipeline: models & runs
   (contract: docs/pipeline-contract.md, section "P1")

   One folder per model, numbered runs that are never overwritten:
     <PIPELINE_DIR>/concepts/generated/<assetId>/
       concept.png  asset.json  runs/run-001/{run.json, model.glb, model.glb.png, mv/*.png}

   GET    /api/pipeline/models                       { assets: [Asset] }
   GET    /api/pipeline/models/:id                   Asset
   GET    /api/pipeline/models/:id/file?path=...     streams a file inside the asset folder
   POST   /api/pipeline/models                       { fromConcept, id?, name?, faceCount? } → Asset (queues run-001)
   POST   /api/pipeline/models/:id/generate          { faceCount? } → Asset (new run = rebuild)
   POST   /api/pipeline/models/:id/runs/:run/choose  → Asset
   DELETE /api/pipeline/models/:id/runs/:run         → Asset (run moved to <PIPELINE_DIR>/trash/)
   POST   /api/pipeline/models/:id/approve           { run, category?, name? } → { asset, library }
   POST   /api/pipeline/models/:id/reject            { note? } → { ok: true }
   POST   /api/pipeline/models/:id/restore           → Asset
   POST   /api/pipeline/models/:id/variant           { newId, name? } → Asset
   PATCH  /api/pipeline/models/:id                   { name?, category?, faceCount?, starred? } → Asset
   GET    /api/pipeline/jobs                         { jobs: [...] }
   (/api/pipeline/models/:id/games belongs to pipeline-library.js)

   Jobs persist in <DATA_DIR>/pipeline-jobs.json. The collector polls
   ComfyUI every 5 s only while jobs are pending, resumes on startup,
   downloads outputs over HTTP into the run folder and fails a job after
   45 minutes. Changes are pushed as SSE `pipeline-updated` {id, status, run}.
   All file I/O is async; every id, run name and path is validated.
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const P = require('../lib/pipeline-paths');
const { resolveInside } = require('../lib/safe-path');
const {
    createComfyClient, listOutputFiles, classifyOutput, historyError, isComplete
} = require('../lib/comfy-client');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_RE = /^run-\d{3,4}$/;
const FACE_PRESETS = { npc: 20000, player: 85000 };
const FACE_MIN = 1000;
const FACE_MAX = 2000000;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_BODY = 1024 * 1024;
// Test/diagnostic overrides only; production uses 5 s / 45 min.
const POLL_MS = Number(process.env.LUMINA_PIPELINE_POLL_MS) || 5000;
const JOB_TIMEOUT_MS = Number(process.env.LUMINA_PIPELINE_TIMEOUT_MS) || 45 * 60 * 1000;

const FILE_MIME = {
    '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json'
};

let ctx = null;
let client = null;

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

/* ---------------- small helpers ---------------- */

function nowMin() { return new Date().toISOString().slice(0, 16) + 'Z'; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function comfy() {
    if (!client) {
        client = createComfyClient({
            baseUrl: () => (ctx && ctx.settings && ctx.settings.get().comfyui || {}).url
        });
    }
    return client;
}

function broadcast(data) {
    try { if (ctx && typeof ctx.broadcast === 'function') ctx.broadcast('pipeline-updated', data); }
    catch (err) { console.warn('[PIPELINE] broadcast failed:', err.message); }
}

async function exists(p) {
    try { await fsp.access(p); return true; } catch { return false; }
}

async function readJson(file, fallback) {
    try { return JSON.parse(await fsp.readFile(file, 'utf8')); }
    catch (err) {
        if (fallback !== undefined && (err.code === 'ENOENT' || err instanceof SyntaxError)) return fallback;
        throw err;
    }
}

/** Windows may briefly lock files (AV scanners, open streams) — retry renames. */
async function retry(fn) {
    let last;
    for (let i = 0; i < 6; i++) {
        try { return await fn(); }
        catch (err) {
            last = err;
            if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
            await sleep(100 * (i + 1));
        }
    }
    throw last;
}

async function writeJson(file, data) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
    await retry(() => fsp.rename(tmp, file));
}

async function move(src, dest) {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    try {
        await retry(() => fsp.rename(src, dest));
    } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await fsp.cp(src, dest, { recursive: true, errorOnExist: true, force: false });
        await fsp.rm(src, { recursive: true, force: true });
    }
}

/* per-key async mutex (asset.json read-modify-write, creates) */
const locks = new Map();
function withLock(key, fn) {
    const k = String(key).toLowerCase();
    const prev = locks.get(k) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    locks.set(k, tail);
    tail.then(() => { if (locks.get(k) === tail) locks.delete(k); });
    return next;
}

function checkId(id, what = 'id') {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, `Invalid ${what} (allowed: A-Z a-z 0-9 _ -, 1-64 chars)`);
    return id;
}
function checkRun(run) {
    if (typeof run !== 'string' || !RUN_RE.test(run)) throw new HttpError(400, 'Invalid run name (expected run-001)');
    return run;
}
function parseFaceCount(v, fallback) {
    if (v === undefined || v === null || v === '') return fallback;
    if (typeof v === 'string' && FACE_PRESETS[v]) return FACE_PRESETS[v];
    const n = Number(v);
    if (!Number.isInteger(n) || n < FACE_MIN || n > FACE_MAX) throw new HttpError(400, `faceCount must be an integer ${FACE_MIN}-${FACE_MAX}`);
    return n;
}
function prettyName(id) {
    return String(id).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/\s+/g, ' ').trim()
        .replace(/^./, c => c.toUpperCase());
}

/* ---------------- asset folders ---------------- */

/** Find an asset folder (generated first, then rejected) → { dir, where } | null */
async function locate(id) {
    for (const [where, root] of [['generated', P.GENERATED_DIR], ['rejected', P.REJECTED_DIR]]) {
        const dir = resolveInside(root, id);
        if (dir && dir !== path.resolve(root) && await exists(path.join(dir, 'asset.json'))) return { dir, where };
    }
    return null;
}

async function mustLocate(id) {
    const loc = await locate(checkId(id));
    if (!loc) throw new HttpError(404, `Model not found: ${id}`);
    return loc;
}

async function listRunIds(dir) {
    try {
        const ents = await fsp.readdir(path.join(dir, 'runs'), { withFileTypes: true });
        return ents.filter(e => e.isDirectory() && RUN_RE.test(e.name)).map(e => e.name).sort();
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
}

async function readRuns(dir) {
    const ids = await listRunIds(dir);
    const runs = await Promise.all(ids.map(async id => {
        const r = await readJson(path.join(dir, 'runs', id, 'run.json'), null).catch(() => null);
        return r ? { ...r, id } : { id, status: 'failed', error: 'run.json missing or unreadable', outputs: {} };
    }));
    return runs.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
}

function deriveStatus(asset, runs) {
    if (asset.status === 'rejected') return 'rejected';
    if (asset.status === 'approved' || (asset.approvedVersion || 0) > 0) return 'approved';
    if (runs.some(r => r.status === 'generating')) return 'generating';
    if (runs.some(r => r.status === 'queued')) return 'queued';
    return 'review';
}

function toApi(asset, dir, where, runs) {
    const id = path.basename(dir);
    const enc = encodeURIComponent(id);
    const fileUrl = rel => `/api/pipeline/models/${enc}/file?path=${encodeURIComponent(rel)}`;
    return {
        ...asset,
        id,
        location: where,
        conceptUrl: asset.concept ? fileUrl(asset.concept) : null,
        runs: runs.map(r => {
            const o = r.outputs || {};
            return {
                ...r,
                modelUrl: o.model ? fileUrl(`runs/${r.id}/${o.model}`) : null,
                previewUrl: o.preview ? fileUrl(`runs/${r.id}/${o.preview}`) : null,
                mvUrls: Array.isArray(o.mv) ? o.mv.map(m => fileUrl(`runs/${r.id}/${m}`)) : []
            };
        })
    };
}

async function loadApi(loc) {
    const asset = await readJson(path.join(loc.dir, 'asset.json'));
    return toApi(asset, loc.dir, loc.where, await readRuns(loc.dir));
}

async function getAsset(id) {
    return loadApi(await mustLocate(id));
}

async function listAssets() {
    const out = [];
    for (const [where, root] of [['generated', P.GENERATED_DIR], ['rejected', P.REJECTED_DIR]]) {
        let ents = [];
        try { ents = await fsp.readdir(root, { withFileTypes: true }); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
        const dirs = ents.filter(e => e.isDirectory() && ID_RE.test(e.name));
        const items = await Promise.all(dirs.map(async e => {
            const dir = path.join(root, e.name);
            const asset = await readJson(path.join(dir, 'asset.json'), null).catch(() => null);
            if (!asset) return null; // legacy folder, not migrated yet
            return toApi(asset, dir, where, await readRuns(dir));
        }));
        out.push(...items.filter(Boolean));
    }
    return out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

/**
 * Locked read-modify-write of one asset. `fn(asset, runs, loc)` may mutate
 * asset (and write run.json files); status is re-derived and saved.
 */
function updateAsset(id, fn) {
    return withLock('asset:' + id, async () => {
        const loc = await mustLocate(id);
        const file = path.join(loc.dir, 'asset.json');
        const asset = await readJson(file);
        let runs = await readRuns(loc.dir);
        const result = await fn(asset, runs, loc);
        runs = await readRuns(loc.dir);
        asset.status = deriveStatus(asset, runs);
        asset.updatedAt = nowMin();
        await writeJson(file, asset);
        return { api: toApi(asset, loc.dir, loc.where, runs), result, loc };
    });
}

async function updateRunFile(dir, run, patch) {
    const file = path.join(dir, 'runs', run, 'run.json');
    const cur = await readJson(file, {});
    const next = { ...cur, ...patch, id: run };
    await writeJson(file, next);
    return next;
}

function pushHistory(asset, event, run, note) {
    if (!Array.isArray(asset.history)) asset.history = [];
    const h = { at: nowMin(), event };
    if (run) h.run = run;
    if (note) h.note = String(note).slice(0, 500);
    asset.history.push(h);
}

/** Next run name: one past every run ever made (folders + history, so trashed runs are never reused). */
async function nextRunName(dir, asset) {
    let max = 0;
    const seen = (await listRunIds(dir)).concat((asset.history || []).map(h => h && h.run).filter(Boolean));
    for (const r of seen) {
        const m = /^run-(\d+)$/.exec(r);
        if (m) max = Math.max(max, Number(m[1]));
    }
    return 'run-' + String(max + 1).padStart(3, '0');
}

/* ---------------- ComfyUI submit ---------------- */

async function loadWorkflow() {
    let wf;
    try { wf = JSON.parse(await fsp.readFile(P.WORKFLOW_PATH, 'utf8')); }
    catch (err) { throw new HttpError(500, 'Workflow template not readable: ' + err.message); }
    for (const n of ['14', '20', '30', '32', '37', '46']) {
        if (!wf[n] || !wf[n].inputs) throw new HttpError(500, `Workflow template is missing node ${n}`);
    }
    return wf;
}

/** Upload the concept and queue the Hunyuan workflow → run.json fields. */
async function submitRun({ id, run, imageBuf, imageExt, faceCount }) {
    const workflow = await loadWorkflow();
    const c = comfy();
    const up = await c.uploadImage(imageBuf, `lumina_${id}_${run}${imageExt}`);
    const comfyPrefix = `lumina/${id}/${run}/model`;
    const seeds = {
        37: Math.floor(Math.random() * 9999999999999),
        20: Math.floor(Math.random() * 9999999999999)
    };
    workflow['14'].inputs.image = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
    workflow['30'].inputs.value = faceCount;
    workflow['32'].inputs.string = comfyPrefix;
    workflow['46'].inputs.filename_prefix = `lumina/${id}/${run}/mv/MV`;
    workflow['37'].inputs.seed = seeds[37];
    workflow['20'].inputs.seed = seeds[20];
    const promptId = await c.queuePrompt(workflow);
    const at = nowMin();
    return {
        id: run, status: 'queued', promptId, faceCount, seeds,
        workflow: path.relative(P.BASE_DIR, P.WORKFLOW_PATH).split(path.sep).join('/'),
        comfyPrefix, uploadedImage: up.name,
        queuedAt: at, startedAt: null, finishedAt: null, error: null,
        outputs: { model: null, preview: null, mv: [] }
    };
}

/* ---------------- jobs store ---------------- */

let jobs = null;          // [{ assetId, run, promptId, status, queuedAt }]
let jobsLoading = null;
let jobsSave = Promise.resolve();

async function loadJobs() {
    if (jobs) return jobs;
    if (!jobsLoading) {
        jobsLoading = readJson(P.JOBS_FILE, { jobs: [] }).then(d => {
            jobs = Array.isArray(d && d.jobs) ? d.jobs.filter(j => j && ID_RE.test(j.assetId) && RUN_RE.test(j.run) && j.promptId) : [];
            return jobs;
        }).catch(err => {
            console.error('[PIPELINE] Could not read jobs file:', err.message);
            jobs = [];
            return jobs;
        });
    }
    return jobsLoading;
}

function saveJobs() {
    const snapshot = { schemaVersion: 1, jobs: (jobs || []).map(j => ({ ...j })) };
    jobsSave = jobsSave.catch(() => {}).then(() => writeJson(P.JOBS_FILE, snapshot))
        .catch(err => console.error('[PIPELINE] Could not save jobs file:', err.message));
    return jobsSave;
}

async function addJob(job) {
    await loadJobs();
    jobs.push(job);
    await saveJobs();
    scheduleCollector(POLL_MS);
}

async function removeJob(assetId, run) {
    await loadJobs();
    const before = jobs.length;
    jobs = jobs.filter(j => !(j.assetId.toLowerCase() === assetId.toLowerCase() && j.run === run));
    if (jobs.length !== before) await saveJobs();
}

/* ---------------- collector ---------------- */

let timer = null;
let ticking = false;
let unreachableLogged = false;

function scheduleCollector(delay = POLL_MS) {
    if (timer || ticking || !jobs || !jobs.length) return;
    timer = setTimeout(() => { timer = null; tick(); }, delay);
    if (timer.unref) timer.unref();
}

function runningIds(q) {
    const ids = new Set();
    for (const item of (q && q.queue_running) || []) {
        if (Array.isArray(item) && item[1] != null) ids.add(String(item[1]));
        else if (item && item.prompt_id) ids.add(String(item.prompt_id));
    }
    return ids;
}

async function tick() {
    if (ticking) return;
    ticking = true;
    try {
        await loadJobs();
        if (!jobs.length) return;
        let running = null;
        try {
            running = runningIds(await comfy().getQueue());
            unreachableLogged = false;
        } catch (err) {
            if (!unreachableLogged) { console.warn('[PIPELINE] ' + err.message + ' — will keep polling'); unreachableLogged = true; }
        }
        for (const job of jobs.slice()) {
            try { await checkJob(job, running); }
            catch (err) { console.warn(`[PIPELINE] ${job.assetId}/${job.run}: ${err.message}`); }
        }
    } finally {
        ticking = false;
        scheduleCollector(POLL_MS);
    }
}

async function checkJob(job, running) {
    if (Date.now() - Date.parse(job.queuedAt) > JOB_TIMEOUT_MS) {
        return finishJob(job, 'failed', { error: `Timed out after ${Math.round(JOB_TIMEOUT_MS / 60000)} min without a result from ComfyUI` });
    }
    const loc = await locate(job.assetId);
    if (!loc || !(await exists(path.join(loc.dir, 'runs', job.run)))) {
        await removeJob(job.assetId, job.run); // asset or run was removed
        return;
    }
    let entry;
    try { entry = await comfy().getHistory(job.promptId); }
    catch { return; } // ComfyUI unreachable — retry next tick (timeout still applies)

    if (!entry || !isComplete(entry)) {
        const err = historyError(entry);
        if (err) return finishJob(job, 'failed', { error: err });
        if (running && running.has(String(job.promptId)) && job.status !== 'generating') await markGenerating(job);
        return;
    }
    const err = historyError(entry);
    if (err) return finishJob(job, 'failed', { error: err });

    const outputs = await collectOutputs(job, entry, loc);
    if (!outputs.model) return finishJob(job, 'failed', { error: 'ComfyUI finished but no mesh (.glb) output was found', outputs });
    return finishJob(job, 'done', { outputs });
}

async function markGenerating(job) {
    job.status = 'generating';
    await saveJobs();
    const { api } = await updateAsset(job.assetId, async (asset, runs, loc) => {
        const r = runs.find(x => x.id === job.run);
        if (r && r.status === 'queued') await updateRunFile(loc.dir, job.run, { status: 'generating', startedAt: nowMin() });
    });
    broadcast({ id: api.id, status: api.status, run: job.run, runStatus: 'generating' });
}

function safeName(name) {
    return path.basename(String(name)).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || 'file';
}

/** Download every listed output into the run folder (see contract "Collecting outputs"). */
async function collectOutputs(job, entry, loc) {
    const runDir = path.join(loc.dir, 'runs', job.run);
    const outputs = { model: null, preview: null, mv: [], extra: [] };
    const files = listOutputFiles(entry).filter(f => f.type !== 'temp'); // skip PreviewImage temp files
    const c = comfy();
    const write = async (rel, buf) => {
        const dest = resolveInside(runDir, rel);
        if (!dest) throw new Error('Output name escapes the run folder: ' + rel);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, buf);
    };
    for (const f of files) {
        const kind = classifyOutput(f.filename);
        if (!kind) continue;
        const buf = await c.download(f); // throws → job stays pending, retried next tick
        const name = safeName(f.filename);
        if (kind === 'model') {
            if (!outputs.model) {
                outputs.model = name.toLowerCase().endsWith('.gltf') ? 'model.gltf' : 'model.glb';
                await write(outputs.model, buf);
            } else {
                const rel = 'extra/' + name;
                await write(rel, buf);
                outputs.extra.push(rel);
            }
        } else if (kind === 'preview' && !outputs.preview) {
            outputs.preview = 'model.glb.png';
            await write(outputs.preview, buf);
        } else {
            let rel = 'mv/' + name;
            for (let i = 2; outputs.mv.includes(rel); i++) rel = `mv/${i}_${name}`;
            await write(rel, buf);
            outputs.mv.push(rel);
        }
    }
    // Hunyuan writes "<mesh>.glb.png" next to the mesh without listing it in history: probe /view for it.
    const mesh = files.find(f => classifyOutput(f.filename) === 'model');
    if (mesh && !outputs.preview) {
        try {
            const buf = await c.download({ ...mesh, filename: mesh.filename + '.png' });
            if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) {
                outputs.preview = 'model.glb.png';
                await write(outputs.preview, buf);
            }
        } catch { /* no preview — optional */ }
    }
    if (!outputs.model) await diskFallback(job, loc, runDir, outputs, write);
    if (!outputs.extra.length) delete outputs.extra;
    return outputs;
}

/** No mesh listed in history: look in <comfyui.dir>/output/<prefix folder> (read-only). */
async function diskFallback(job, loc, runDir, outputs, write) {
    const dirSetting = ctx && ctx.settings && (ctx.settings.get().comfyui || {}).dir;
    if (!dirSetting) return;
    const run = await readJson(path.join(runDir, 'run.json'), {});
    const prefix = run.comfyPrefix || `lumina/${job.assetId}/${job.run}/model`;
    const outDir = path.join(path.resolve(dirSetting), 'output');
    const sub = resolveInside(outDir, path.posix.dirname(prefix));
    const base = path.posix.basename(prefix).toLowerCase();
    if (!sub) return;
    let ents;
    try { ents = await fsp.readdir(sub, { withFileTypes: true }); } catch { return; }
    const glbs = [];
    for (const e of ents) {
        const n = e.name.toLowerCase();
        if (e.isFile() && n.startsWith(base) && n.endsWith('.glb')) {
            const st = await fsp.stat(path.join(sub, e.name));
            glbs.push({ name: e.name, mtime: st.mtimeMs });
        }
    }
    if (!glbs.length) return;
    glbs.sort((a, b) => b.mtime - a.mtime);
    const src = path.join(sub, glbs[0].name);
    outputs.model = 'model.glb';
    await write(outputs.model, await fsp.readFile(src));
    if (!outputs.preview && await exists(src + '.png')) {
        outputs.preview = 'model.glb.png';
        await write(outputs.preview, await fsp.readFile(src + '.png'));
    }
    outputs.fromDisk = true;
}

async function finishJob(job, status, { error = null, outputs = null } = {}) {
    let api = null;
    try {
        ({ api } = await updateAsset(job.assetId, async (asset, runs, loc) => {
            const r = runs.find(x => x.id === job.run);
            if (!r) return;
            const patch = { status, finishedAt: nowMin(), error };
            if (!r.startedAt) patch.startedAt = r.queuedAt || nowMin();
            if (outputs) patch.outputs = outputs;
            await updateRunFile(loc.dir, job.run, patch);
            pushHistory(asset, status === 'done' ? 'done' : 'failed', job.run, error || undefined);
        }));
    } catch (err) {
        if (err.status !== 404) throw err;
    }
    await removeJob(job.assetId, job.run);
    if (api) broadcast({ id: api.id, status: api.status, run: job.run, runStatus: status });
    console.log(`[PIPELINE] ${job.assetId}/${job.run} ${status}${error ? ': ' + error : ''}`);
}

/* ---------------- operations ---------------- */

async function createFromConcept(body = {}) {
    const { fromConcept } = body;
    if (typeof fromConcept !== 'string' || !fromConcept || /[\\/]/.test(fromConcept) || fromConcept !== path.basename(fromConcept) || fromConcept.startsWith('.')) {
        throw new HttpError(400, 'fromConcept must be a file name in concepts/approved');
    }
    const ext = path.extname(fromConcept).toLowerCase();
    if (!IMAGE_EXT.has(ext)) throw new HttpError(400, 'fromConcept must be a .png/.jpg/.jpeg/.webp image');
    const src = resolveInside(P.APPROVED_DIR, fromConcept);
    if (!src) throw new HttpError(403, 'Path outside concepts/approved');
    const id = checkId(body.id != null && body.id !== ''
        ? body.id
        : path.basename(fromConcept, path.extname(fromConcept)).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64));
    const faceCount = parseFaceCount(body.faceCount, FACE_PRESETS.npc);
    if (body.name != null && typeof body.name !== 'string') throw new HttpError(400, 'name must be a string');

    return withLock('asset:' + id, async () => {
        const dir = resolveInside(P.GENERATED_DIR, id);
        const rejDir = resolveInside(P.REJECTED_DIR, id);
        if (await exists(dir)) throw new HttpError(409, `concepts/generated/${id} already exists — use Rebuild, or pick another id`);
        if (await exists(rejDir)) throw new HttpError(409, `concepts/rejected/${id} already exists — restore it, or pick another id`);
        let imageBuf;
        try { imageBuf = await fsp.readFile(src); }
        catch (err) {
            if (err.code === 'ENOENT') throw new HttpError(404, 'Concept not found in concepts/approved: ' + fromConcept);
            throw err;
        }
        const run = 'run-001';
        const runJson = await submitRun({ id, run, imageBuf, imageExt: ext, faceCount });

        const conceptName = 'concept' + ext;
        await fsp.mkdir(path.join(dir, 'runs', run), { recursive: true });
        try { await move(src, path.join(dir, conceptName)); }
        catch (err) {
            console.warn('[PIPELINE] Could not move concept, copying instead:', err.message);
            await fsp.writeFile(path.join(dir, conceptName), imageBuf);
        }
        await writeJson(path.join(dir, 'runs', run, 'run.json'), runJson);
        const at = nowMin();
        const asset = {
            schemaVersion: 1,
            id,
            name: (body.name && body.name.trim().slice(0, 120)) || prettyName(id),
            status: 'queued',
            concept: conceptName,
            sourceConcept: fromConcept,
            category: 'characters',
            faceCount,
            chosenRun: null,
            approvedVersion: 0,
            games: [],
            variantOf: null,
            starred: false,
            createdAt: at,
            updatedAt: at,
            history: [{ at, event: 'generate', run, note: `${faceCount} faces from ${fromConcept}` }]
        };
        await writeJson(path.join(dir, 'asset.json'), asset);
        await addJob({ assetId: id, run, promptId: runJson.promptId, status: 'queued', queuedAt: new Date().toISOString() });
        broadcast({ id, status: 'queued', run, runStatus: 'queued' });
        return toApi(asset, dir, 'generated', await readRuns(dir));
    });
}

async function generate(id, body = {}) {
    let job = null;
    const { api } = await updateAsset(checkId(id), async (asset, runs, loc) => {
        if (loc.where === 'rejected') throw new HttpError(409, 'Model is rejected — restore it first');
        const faceCount = parseFaceCount(body.faceCount, asset.faceCount || FACE_PRESETS.npc);
        const conceptPath = asset.concept ? resolveInside(loc.dir, asset.concept) : null;
        if (!conceptPath || !(await exists(conceptPath))) throw new HttpError(409, 'Model has no concept image to generate from');
        const ext = path.extname(conceptPath).toLowerCase();
        const run = await nextRunName(loc.dir, asset);
        const runJson = await submitRun({
            id: path.basename(loc.dir), run, imageBuf: await fsp.readFile(conceptPath), imageExt: IMAGE_EXT.has(ext) ? ext : '.png', faceCount
        });
        await writeJson(path.join(loc.dir, 'runs', run, 'run.json'), runJson);
        if (body.faceCount != null) asset.faceCount = faceCount;
        pushHistory(asset, 'generate', run, `${faceCount} faces`);
        job = { assetId: path.basename(loc.dir), run, promptId: runJson.promptId, status: 'queued', queuedAt: new Date().toISOString() };
    });
    await addJob(job);
    broadcast({ id: api.id, status: api.status, run: job.run, runStatus: 'queued' });
    return api;
}

async function chooseRun(id, run) {
    checkRun(run);
    const { api } = await updateAsset(checkId(id), async (asset, runs) => {
        const r = runs.find(x => x.id === run);
        if (!r) throw new HttpError(404, `Run not found: ${run}`);
        if (r.status !== 'done') throw new HttpError(409, `Run ${run} is ${r.status}, not done`);
        asset.chosenRun = run;
    });
    broadcast({ id: api.id, status: api.status, run });
    return api;
}

async function deleteRun(id, run) {
    checkRun(run);
    const { api } = await updateAsset(checkId(id), async (asset, runs, loc) => {
        const src = resolveInside(path.join(loc.dir, 'runs'), run);
        if (!src || !(await exists(src))) throw new HttpError(404, `Run not found: ${run}`);
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const dest = resolveInside(P.TRASH_DIR, path.join(path.basename(loc.dir), `${run}-${ts}`));
        if (!dest) throw new HttpError(500, 'Trash path invalid');
        await move(src, dest);
        if (asset.chosenRun === run) asset.chosenRun = null;
        pushHistory(asset, 'delete-run', run, 'moved to ' + path.relative(P.PIPELINE_DIR, dest).split(path.sep).join('/'));
    });
    await removeJob(api.id, run);
    broadcast({ id: api.id, status: api.status, run, runStatus: 'deleted' });
    return api;
}

function loadAssetLibrary() {
    try {
        return require('../lib/asset-library');
    } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND' && /asset-library/.test(err.message)) {
            throw new HttpError(501, 'Asset library (server/lib/asset-library.js) is not available');
        }
        throw err;
    }
}

async function approve(id, body = {}) {
    const run = checkRun(body.run);
    if (body.category != null) checkId(body.category, 'category');
    if (body.name != null && (typeof body.name !== 'string' || !body.name.trim())) throw new HttpError(400, 'name must be a non-empty string');
    const lib = loadAssetLibrary();
    let library = null;
    const { api } = await updateAsset(checkId(id), async (asset, runs, loc) => {
        if (loc.where === 'rejected') throw new HttpError(409, 'Model is rejected — restore it first');
        const r = runs.find(x => x.id === run);
        if (!r) throw new HttpError(404, `Run not found: ${run}`);
        if (r.status !== 'done' || !r.outputs || !r.outputs.model) throw new HttpError(409, `Run ${run} has no finished model`);
        const category = body.category || asset.category || 'characters';
        const name = (body.name && body.name.trim().slice(0, 120)) || asset.name || prettyName(asset.id);
        const conceptPath = asset.concept ? resolveInside(loc.dir, asset.concept) : null;
        library = await lib.approve({
            assetId: path.basename(loc.dir),
            name,
            category,
            runDir: path.join(loc.dir, 'runs', run),
            conceptPath: conceptPath && await exists(conceptPath) ? conceptPath : null,
            sourceRun: run
        });
        asset.status = 'approved';
        asset.chosenRun = run;
        asset.category = category;
        asset.name = name;
        asset.approvedVersion = Number(library && library.version) || (asset.approvedVersion || 0) + 1;
        pushHistory(asset, 'approve', run, `v${asset.approvedVersion} → 3d/${category}`);
    });
    broadcast({ id: api.id, status: api.status, run });
    return { asset: api, library };
}

async function reject(id, body = {}) {
    checkId(id);
    const note = body.note != null ? String(body.note).slice(0, 500) : null;
    await withLock('asset:' + id, async () => {
        const loc = await mustLocate(id);
        if (loc.where === 'rejected') throw new HttpError(409, 'Model is already rejected');
        const dest = resolveInside(P.REJECTED_DIR, path.basename(loc.dir));
        if (!dest || await exists(dest)) throw new HttpError(409, `concepts/rejected/${path.basename(loc.dir)} already exists`);
        const file = path.join(loc.dir, 'asset.json');
        const asset = await readJson(file);
        asset.statusBeforeReject = asset.status;
        asset.status = 'rejected';
        asset.updatedAt = nowMin();
        pushHistory(asset, 'reject', null, note);
        await writeJson(file, asset);
        await move(loc.dir, dest);
    });
    broadcast({ id, status: 'rejected', run: null });
    return { ok: true };
}

/** Move every rejected model folder (concepts/rejected/<id>/ with asset.json) into trash/rejected-<ts>/. */
async function trashRejected() {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const moved = [];
    let entries = [];
    try { entries = await fs.promises.readdir(P.REJECTED_DIR, { withFileTypes: true }); } catch { entries = []; }
    for (const e of entries) {
        if (!e.isDirectory() || !ID_RE.test(e.name)) continue;
        await withLock('asset:' + e.name, async () => {
            const src = resolveInside(P.REJECTED_DIR, e.name);
            if (!src || !(await exists(path.join(src, 'asset.json')))) return;
            const dest = resolveInside(P.TRASH_DIR, path.join('rejected-' + ts, e.name));
            if (!dest || await exists(dest)) return;
            await move(src, dest);
            moved.push(e.name);
        });
    }
    moved.forEach(id => broadcast({ id, status: 'deleted', run: null }));
    return { moved, trashDir: 'pipeline/trash/rejected-' + ts };
}

async function restore(id) {
    checkId(id);
    const api = await withLock('asset:' + id, async () => {
        const src = resolveInside(P.REJECTED_DIR, id);
        if (!src || !(await exists(path.join(src, 'asset.json')))) throw new HttpError(404, `Rejected model not found: ${id}`);
        const dest = resolveInside(P.GENERATED_DIR, path.basename(src));
        if (await exists(dest)) throw new HttpError(409, `concepts/generated/${id} already exists`);
        await move(src, dest);
        const file = path.join(dest, 'asset.json');
        const asset = await readJson(file);
        delete asset.statusBeforeReject;
        asset.status = null;
        const runs = await readRuns(dest);
        asset.status = deriveStatus(asset, runs);
        asset.updatedAt = nowMin();
        pushHistory(asset, 'restore', null, null);
        await writeJson(file, asset);
        return toApi(asset, dest, 'generated', runs);
    });
    broadcast({ id: api.id, status: api.status, run: null });
    return api;
}

async function variant(id, body = {}) {
    checkId(id);
    const newId = checkId(body.newId, 'newId');
    if (body.name != null && typeof body.name !== 'string') throw new HttpError(400, 'name must be a string');
    const srcLoc = await mustLocate(id);
    const src = await readJson(path.join(srcLoc.dir, 'asset.json'));
    const api = await withLock('asset:' + newId, async () => {
        const dir = resolveInside(P.GENERATED_DIR, newId);
        if (await exists(dir) || await exists(resolveInside(P.REJECTED_DIR, newId))) throw new HttpError(409, `Model id already in use: ${newId}`);
        await fsp.mkdir(dir, { recursive: true });
        let concept = null;
        const cp = src.concept ? resolveInside(srcLoc.dir, src.concept) : null;
        if (cp && await exists(cp)) {
            concept = 'concept' + path.extname(cp).toLowerCase();
            await fsp.copyFile(cp, path.join(dir, concept));
        }
        const at = nowMin();
        const asset = {
            schemaVersion: 1,
            id: newId,
            name: (body.name && body.name.trim().slice(0, 120)) || prettyName(newId),
            status: 'review',
            concept,
            category: src.category || 'characters',
            faceCount: src.faceCount || FACE_PRESETS.npc,
            chosenRun: null,
            approvedVersion: 0,
            games: [],
            variantOf: path.basename(srcLoc.dir),
            starred: false,
            createdAt: at,
            updatedAt: at,
            history: [{ at, event: 'variant', note: 'variant of ' + path.basename(srcLoc.dir) }]
        };
        await writeJson(path.join(dir, 'asset.json'), asset);
        return toApi(asset, dir, 'generated', []);
    });
    await updateAsset(id, async (asset) => { pushHistory(asset, 'variant', null, 'variant created: ' + newId); }).catch(() => {});
    broadcast({ id: api.id, status: api.status, run: null });
    return api;
}

async function patch(id, body = {}) {
    const changes = {};
    if (body.name !== undefined) {
        if (typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'name must be a non-empty string');
        changes.name = body.name.trim().slice(0, 120);
    }
    if (body.category !== undefined) changes.category = checkId(body.category, 'category');
    if (body.faceCount !== undefined) changes.faceCount = parseFaceCount(body.faceCount, undefined);
    if (body.starred !== undefined) {
        if (typeof body.starred !== 'boolean') throw new HttpError(400, 'starred must be true or false');
        changes.starred = body.starred;
    }
    const { api } = await updateAsset(checkId(id), async (asset) => { Object.assign(asset, changes); });
    broadcast({ id: api.id, status: api.status, run: null });
    return api;
}

async function listJobs() {
    await loadJobs();
    return { jobs: jobs.map(j => ({ assetId: j.assetId, run: j.run, promptId: j.promptId, status: j.status, queuedAt: j.queuedAt })) };
}

async function sendFile(res, id, rel) {
    const loc = await mustLocate(id);
    if (typeof rel !== 'string' || !rel) throw new HttpError(400, 'path is required');
    const file = resolveInside(loc.dir, rel);
    if (!file || file === path.resolve(loc.dir)) throw new HttpError(403, 'Path outside the model folder');
    let st;
    try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'File not found'); }
    if (!st.isFile()) throw new HttpError(404, 'Not a file');
    res.writeHead(200, {
        'Content-Type': FILE_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache'
    });
    await new Promise((resolve) => {
        const s = fs.createReadStream(file);
        s.on('error', () => { res.destroy(); resolve(); });
        s.on('end', resolve);
        s.pipe(res);
    });
}

/* ---------------- HTTP ---------------- */

function readBodyJson(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', c => {
            size += c.length;
            if (size > MAX_BODY) { reject(new HttpError(413, 'Body too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (!raw) return resolve({});
            try {
                const v = JSON.parse(raw);
                if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new HttpError(400, 'Body must be a JSON object'));
                resolve(v);
            } catch { reject(new HttpError(400, 'Invalid JSON')); }
        });
        req.on('error', reject);
    });
}

function send(res, code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(data));
}

async function route(req, res, url) {
    const p = url.pathname;
    const m = req.method;

    if (p === '/api/pipeline/jobs') {
        if (m !== 'GET') throw new HttpError(405, 'Method not allowed');
        return send(res, 200, await listJobs());
    }
    if (p === '/api/pipeline/rejected/trash') {
        if (m !== 'POST') throw new HttpError(405, 'Method not allowed');
        return send(res, 200, await trashRejected());
    }
    if (p === '/api/pipeline/models') {
        if (m === 'GET') return send(res, 200, { assets: await listAssets() });
        if (m === 'POST') return send(res, 200, await createFromConcept(await readBodyJson(req)));
        throw new HttpError(405, 'Method not allowed');
    }

    let parts;
    try { parts = p.slice('/api/pipeline/models/'.length).split('/').map(decodeURIComponent); }
    catch { throw new HttpError(400, 'Malformed path'); }
    const id = parts[0];
    checkId(id);

    if (parts.length === 1) {
        if (m === 'GET') return send(res, 200, await getAsset(id));
        if (m === 'PATCH') return send(res, 200, await patch(id, await readBodyJson(req)));
        throw new HttpError(405, 'Method not allowed');
    }
    if (parts.length === 2) {
        const action = parts[1];
        if (action === 'file' && m === 'GET') return sendFile(res, id, url.searchParams.get('path'));
        if (m !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readBodyJson(req);
        if (action === 'generate') return send(res, 200, await generate(id, body));
        if (action === 'approve') return send(res, 200, await approve(id, body));
        if (action === 'reject') return send(res, 200, await reject(id, body));
        if (action === 'restore') return send(res, 200, await restore(id));
        if (action === 'variant') return send(res, 200, await variant(id, body));
        throw new HttpError(404, 'Unknown action: ' + action);
    }
    if (parts.length === 3 && parts[1] === 'runs') {
        checkRun(parts[2]);
        if (m === 'DELETE') return send(res, 200, await deleteRun(id, parts[2]));
        throw new HttpError(405, 'Method not allowed');
    }
    if (parts.length === 4 && parts[1] === 'runs' && parts[3] === 'choose') {
        checkRun(parts[2]);
        if (m === 'POST') return send(res, 200, await chooseRun(id, parts[2]));
        throw new HttpError(405, 'Method not allowed');
    }
    throw new HttpError(404, 'Not found');
}

module.exports = {
    updateAsset,   // used by pipeline-library.js (per-asset lock)
    init(c) {
        ctx = c;
        loadJobs().then(list => {
            if (list.length) {
                console.log(`[PIPELINE] Resuming ${list.length} pending job(s)`);
                scheduleCollector(1000);
            }
        });
    },

    async handle(req, res, url, c) {
        const p = url.pathname;
        if (p !== '/api/pipeline/jobs' && p !== '/api/pipeline/models' && p !== '/api/pipeline/rejected/trash' && !p.startsWith('/api/pipeline/models/')) return false;
        if (p.endsWith('/games')) return false; // pipeline-library.js (P2)
        if (!ctx) ctx = c;
        try {
            await route(req, res, url);
        } catch (err) {
            const status = err.status || 500;
            if (status >= 500 && status !== 501 && status !== 502) console.error('[PIPELINE]', err);
            if (!res.headersSent) send(res, status, { error: err.message, ...(err.detail ? { detail: err.detail } : {}) });
            else res.destroy();
        }
        return true;
    },

    // used by the legacy POST /api/pipeline/generate wrapper in server.js
    createFromConcept,
    FACE_PRESETS,
    HttpError
};
