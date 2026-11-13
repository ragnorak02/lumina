#!/usr/bin/env node
/**
 * Migrate the legacy pipeline layout to the per-asset run layout (docs/pipeline-contract.md).
 *
 *   legacy:  pipeline/concepts/generated/<name>/<name>.png + <name>.glb, <name>_1.glb … (+ .glb.png)
 *            pipeline/concepts/generated/<name>.png        (loose concept, no folder yet)
 *   new:     pipeline/concepts/generated/<name>/asset.json, concept.<ext>,
 *            runs/run-001/{run.json, model.glb, model.glb.png}
 *
 * COPY ONLY. Never deletes or moves anything, never writes to the ComfyUI folder, and writes
 * nothing at all unless --execute is given.
 *
 * Usage:
 *   node scripts/migrate-pipeline-runs.js                       # dry run against pipeline/
 *   node scripts/migrate-pipeline-runs.js --report out.json     # dry run + JSON report
 *   node scripts/migrate-pipeline-runs.js --execute --pipeline-dir C:/tmp/pipeline-copy
 *
 * Options:
 *   --execute              apply the plan (default: dry run)
 *   --pipeline-dir <path>  pipeline root (default: $LUMINA_PIPELINE_DIR or <repo>/pipeline)
 *   --comfy-output <path>  ComfyUI output folder, read-only (default: settings comfyui.dir + /output;
 *                          settings from $LUMINA_SETTINGS or data/lumina.settings.json). "none" disables.
 *   --include-comfy        also import ComfyUI output GLBs matched to an asset (by name or tracker link)
 *                          as extra runs (copied from the read-only folder). Default: listed only.
 *   --report <file.json>   write the JSON report
 *   --quiet                summary only
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO = path.resolve(__dirname, '..');
const ASSET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const DEFAULT_FACES = 20000;
const COMFY_COUNTER_RE = /_(\d{5})_$/; // ComfyUI counter suffix, e.g. koboldMale1_00001_

// ── Args ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const o = { execute: false, pipelineDir: null, comfyOutput: undefined, report: null, includeComfy: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--execute') o.execute = true;
    else if (a === '--dry-run') o.execute = false;
    else if (a === '--pipeline-dir') o.pipelineDir = val();
    else if (a === '--comfy-output') o.comfyOutput = val();
    else if (a === '--report') o.report = val();
    else if (a === '--include-comfy') o.includeComfy = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
const isoMinute = (d) => new Date(d).toISOString().slice(0, 16) + 'Z';
const posix = (p) => p.split(path.sep).join('/');
const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const naturalCompare = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const stripExt = (f) => f.slice(0, f.length - path.extname(f).length);
const runId = (n) => `run-${String(n).padStart(3, '0')}`;

function humanize(id) {
  return id
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(^|\s)\S/g, (c) => c.toUpperCase());
}

const hashCache = new Map();
function sha256(file) {
  if (hashCache.has(file)) return hashCache.get(file);
  const h = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  hashCache.set(file, h);
  return h;
}

/** Ordering for folder GLBs: <name>.glb, <name>_1.glb, <name>_2.glb …, then anything else (natural). */
function glbOrderKey(name, file) {
  const base = stripExt(file);
  if (base === name) return [0, 0, file];
  const m = new RegExp(`^${escapeRe(name)}_(\\d+)$`).exec(base);
  if (m) return [1, parseInt(m[1], 10), file];
  return [2, 0, file];
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function compareKeys(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return naturalCompare(a[2], b[2]);
}

/** Does a GLB basename (ComfyUI counter stripped) belong to asset `name` by naming? */
function nameMatches(name, glbBase) {
  return glbBase === name || new RegExp(`^${escapeRe(name)}_\\d+$`).test(glbBase);
}

function resolveComfyOutput(arg) {
  if (arg === 'none') return { dir: null, source: 'disabled' };
  if (arg) return { dir: path.resolve(arg), source: '--comfy-output' };
  const settingsPath = process.env.LUMINA_SETTINGS ? path.resolve(process.env.LUMINA_SETTINGS) : path.join(REPO, 'data', 'lumina.settings.json');
  const s = readJson(settingsPath, null);
  const dir = s && s.comfyui && s.comfyui.dir;
  if (!dir) return { dir: null, source: `no comfyui.dir in ${settingsPath}` };
  return { dir: path.join(dir, 'output'), source: settingsPath };
}

// ── Plan ────────────────────────────────────────────────────────────────────
function buildPlan(opts) {
  const pipelineDir = path.resolve(opts.pipelineDir || process.env.LUMINA_PIPELINE_DIR || path.join(REPO, 'pipeline'));
  const generatedDir = path.join(pipelineDir, 'concepts', 'generated');
  const rel = (p) => posix(path.relative(pipelineDir, p));
  const comfy = resolveComfyOutput(opts.comfyOutput);
  const warnings = [];
  const skipped = [];
  const warn = (asset, msg) => warnings.push(asset ? { asset, message: msg } : { message: msg });

  if (!fs.existsSync(generatedDir)) throw new Error(`Not found: ${generatedDir}`);

  // Legacy metadata
  const tracker = readJson(path.join(pipelineDir, 'tracker.json'), null);
  const trackerAssets = (tracker && tracker.assets) || {};
  if (!tracker) warn(null, 'pipeline/tracker.json missing or unreadable — no stage/history carried over');
  const flagsFile = readJson(path.join(pipelineDir, 'model-flags.json'), null);
  const flagsByFile = {}; // "koboldMale1.glb" -> {starred, polish, key}
  if (flagsFile && flagsFile.models) {
    for (const [key, v] of Object.entries(flagsFile.models)) {
      const file = key.replace(/^[^:]*:/, '').split('/').pop();
      flagsByFile[file] = Object.assign({ key }, v);
    }
  } else warn(null, 'pipeline/model-flags.json missing or unreadable — no stars carried over');

  // ComfyUI output root GLBs (read-only listing)
  let comfyGlbs = [];
  if (comfy.dir) {
    try {
      const names = fs.readdirSync(comfy.dir, { withFileTypes: true });
      comfyGlbs = names.filter((d) => d.isFile() && /\.glb$/i.test(d.name)).map((d) => {
        const full = path.join(comfy.dir, d.name);
        const st = fs.statSync(full);
        const stem = stripExt(d.name);
        const counter = COMFY_COUNTER_RE.exec(stem);
        const base = counter ? stem.slice(0, -counter[0].length) : stem;
        const preview = names.some((n) => n.name === d.name + '.png') ? d.name + '.png' : null;
        return { file: d.name, full, base, intermediate: !!counter, sizeBytes: st.size, mtime: isoMinute(st.mtimeMs), preview, assignedTo: null, via: null };
      }).sort((a, b) => naturalCompare(a.file, b.file));
    } catch (e) {
      warn(null, `ComfyUI output not readable (${comfy.dir}): ${e.message} — orphans not computed`);
      comfy.dir = null;
    }
  } else warn(null, `ComfyUI output not configured (${comfy.source}) — orphans not computed`);

  // Candidate assets: folders + loose images
  const entries = fs.readdirSync(generatedDir, { withFileTypes: true }).sort((a, b) => naturalCompare(a.name, b.name));
  const folderNames = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  const candidates = [];
  for (const e of entries) {
    if (e.isDirectory()) candidates.push({ id: e.name, kind: 'folder', dir: path.join(generatedDir, e.name) });
    else if (e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase())) {
      const id = stripExt(e.name);
      if (folderNames.has(id)) {
        const prev = readJson(path.join(generatedDir, id, 'asset.json'), null);
        if (prev && prev.migratedFrom && prev.migratedFrom.concept === rel(path.join(generatedDir, e.name))) {
          skipped.push({ id, file: rel(path.join(generatedDir, e.name)), reason: 'loose image already migrated into its folder' });
          continue;
        }
        warn(id, `loose image ${e.name} has a folder of the same name — not migrated separately (the folder's concept is used)`);
        skipped.push({ id, file: rel(path.join(generatedDir, e.name)), reason: 'loose image shadowed by folder' });
        continue;
      }
      candidates.push({ id, kind: 'loose', dir: path.join(generatedDir, id), looseImage: path.join(generatedDir, e.name) });
    } else if (e.isFile() && /\.glb$/i.test(e.name)) {
      warn(null, `loose GLB ${e.name} in concepts/generated/ (no concept) — not migrated`);
      skipped.push({ id: stripExt(e.name), file: rel(path.join(generatedDir, e.name)), reason: 'loose GLB without concept' });
    }
  }

  const assets = [];
  for (const c of candidates) {
    const id = c.id;
    if (!ASSET_ID_RE.test(id)) {
      warn(id, `"${id}" is not a valid assetId (${ASSET_ID_RE}) — skipped`);
      skipped.push({ id, reason: 'invalid assetId' });
      continue;
    }
    const files = c.kind === 'folder'
      ? fs.readdirSync(c.dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name)
      : [];
    const existingAssetJson = c.kind === 'folder' && files.includes('asset.json');

    // Concept image
    let conceptSrc = null;
    if (c.kind === 'loose') conceptSrc = c.looseImage;
    else {
      const images = files.filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()) && !/\.glb\.png$/i.test(f));
      const preferred = images.find((f) => stripExt(f) === 'concept') || images.find((f) => stripExt(f) === id)
        || images.find((f) => stripExt(f).toLowerCase() === id.toLowerCase());
      conceptSrc = preferred ? path.join(c.dir, preferred) : (images[0] ? path.join(c.dir, images[0]) : null);
      const cwarn = existingAssetJson ? () => {} : warn; // re-runs: the folder now also holds concept.<ext>
      if (!preferred && images.length) cwarn(id, `no image named ${id}.<ext>; using ${images[0]} as concept`);
      if (images.length > 1) cwarn(id, `${images.length} candidate concept images (${images.join(', ')}); using ${path.basename(conceptSrc)}`);
      if (!images.length) cwarn(id, 'no concept image in folder — concept: null');
    }
    const conceptExt = conceptSrc ? path.extname(conceptSrc).toLowerCase() : null;
    const conceptName = conceptSrc ? `concept${conceptExt}` : null;

    // Folder GLBs in natural order
    const glbs = files.filter((f) => /\.glb$/i.test(f)).map((f) => ({ f, k: glbOrderKey(id, f) })).sort((a, b) => compareKeys(a.k, b.k)).map((x) => x.f);
    for (const g of glbs) if (glbOrderKey(id, g)[0] === 2) warn(id, `GLB ${g} does not follow ${id}[_N].glb naming — imported after the numbered ones`);
    const strayPreviews = files.filter((f) => /\.glb\.png$/i.test(f) && !glbs.includes(f.slice(0, -4)));
    for (const p of strayPreviews) warn(id, `preview ${p} has no matching GLB — not imported`);

    // Tracker entries linked to this asset (by id/name pattern or by concept image basename)
    const trackerLinks = [];
    for (const [tid, t] of Object.entries(trackerAssets)) {
      const conceptBase = t && t.conceptImage ? stripExt(path.basename(String(t.conceptImage))) : null;
      if (nameMatches(id, tid)) trackerLinks.push({ tid, t, via: 'name' });
      else if (conceptBase === id) trackerLinks.push({ tid, t, via: 'conceptImage' });
    }
    trackerLinks.sort((a, b) => naturalCompare(a.tid, b.tid));
    const trackerFor = (glbFile) => {
      const base = stripExt(glbFile);
      const l = trackerLinks.find((x) => x.tid === base) || trackerLinks.find((x) => x.t.rawModel && path.basename(String(x.t.rawModel)) === glbFile);
      return l ? l.t : null;
    };

    // Runs from folder GLBs
    const runs = glbs.map((g) => {
      const full = path.join(c.dir, g);
      const st = fs.statSync(full);
      const hasPreview = files.includes(g + '.png');
      return {
        source: 'concept-folder', srcModel: full, srcPreview: hasPreview ? path.join(c.dir, g + '.png') : null,
        file: g, sizeBytes: st.size, mtimeMs: st.mtimeMs, tracker: trackerFor(g), flags: flagsByFile[g] || null,
      };
    });

    // ComfyUI output matches (by name or by tracker link). Mark them assigned so they are not orphans.
    const comfyMatches = [];
    const linkedIds = new Set(trackerLinks.map((l) => l.tid));
    for (const cg of comfyGlbs) {
      let via = null;
      if (nameMatches(id, cg.base)) via = 'name';
      else if (linkedIds.has(cg.base)) via = 'tracker';
      if (!via) continue;
      if (cg.assignedTo && cg.assignedTo !== id) { warn(id, `ComfyUI ${cg.file} also matches ${cg.assignedTo} — kept on ${cg.assignedTo}`); continue; }
      cg.assignedTo = id; cg.via = via;
      const sameAs = runs.find((r) => r.file === cg.file && r.sizeBytes === cg.sizeBytes && sha256(r.srcModel) === sha256(cg.full));
      comfyMatches.push({
        file: cg.file, via, intermediate: cg.intermediate, sizeBytes: cg.sizeBytes, mtime: cg.mtime, preview: cg.preview,
        sameAsFolderGlb: sameAs ? sameAs.file : null, imported: false, full: cg.full, flags: flagsByFile[cg.file] || null,
      });
    }

    if (opts.includeComfy) {
      const extra = comfyMatches.filter((m) => !m.sameAsFolderGlb && !m.intermediate)
        .sort((a, b) => (a.mtime < b.mtime ? -1 : a.mtime > b.mtime ? 1 : naturalCompare(a.file, b.file)));
      for (const m of extra) {
        if (runs.some((r) => r.sizeBytes === m.sizeBytes && sha256(r.srcModel) === sha256(m.full))) { m.sameAsFolderGlb = '(identical content)'; continue; }
        const st = fs.statSync(m.full);
        m.imported = true;
        runs.push({
          source: 'comfyui-output', srcModel: m.full, srcPreview: m.preview ? path.join(path.dirname(m.full), m.preview) : null,
          file: m.file, sizeBytes: m.sizeBytes, mtimeMs: st.mtimeMs, tracker: trackerFor(m.file), flags: m.flags,
        });
      }
    }

    // Asset-level carry-over
    const primary = (trackerLinks.find((l) => l.tid === id) || trackerLinks.find((l) => runs.some((r) => stripExt(r.file) === l.tid)) || trackerLinks[0] || {}).t || null;
    const allFlags = [...runs.map((r) => r.flags), ...comfyMatches.map((m) => m.flags)].filter(Boolean);
    const starred = allFlags.some((f) => f.starred === true);
    const starredFrom = [...new Set(allFlags.filter((f) => f.starred).map((f) => f.key))];
    const polish = allFlags.some((f) => f.polish === true);
    const targetGames = [...new Set(trackerLinks.map((l) => l.t.targetGame).filter(Boolean))];
    if (targetGames.length > 1) warn(id, `tracker entries disagree on targetGame (${targetGames.join(', ')}); using ${targetGames[0]}`);
    // 'uncategorized' would put approvals in shared_assets/3d/uncategorized — fall back to the contract default.
    const categories = [...new Set(trackerLinks.map((l) => l.t.category).filter((x) => x && x !== 'uncategorized'))];

    // History
    const history = [];
    for (const l of trackerLinks) {
      const runIdx = runs.findIndex((r) => stripExt(r.file) === l.tid);
      for (const h of (l.t.history || [])) {
        const event = ['queued', 'converting'].includes(h.to) ? 'generate' : h.to === 'raw' ? 'done' : 'migrate';
        const at = h.at && Number.isFinite(Date.parse(h.at)) ? isoMinute(h.at) : null;
        const item = { at, event };
        if (runIdx >= 0) item.run = null; // filled after run numbering
        item._runIdx = runIdx;
        item.note = `tracker ${l.tid}: ${h.from || '-'} -> ${h.to}${h.note ? ` (${h.note})` : ''}`;
        history.push(item);
      }
    }
    history.sort((a, b) => String(a.at).localeCompare(String(b.at)));

    const createdCandidates = [
      ...history.map((h) => h.at).filter(Boolean).map((t) => Date.parse(t)).filter(Number.isFinite),
      ...runs.map((r) => r.mtimeMs),
    ];
    if (conceptSrc) createdCandidates.push(fs.statSync(conceptSrc).mtimeMs);

    // Existing state (idempotency)
    let existingRunDirs = [];
    const runsRoot = path.join(c.dir, 'runs');
    if (fs.existsSync(runsRoot)) existingRunDirs = fs.readdirSync(runsRoot).filter((n) => /^run-\d{3,}$/.test(n)).sort(naturalCompare);
    if (existingAssetJson) {
      const cur = readJson(path.join(c.dir, 'asset.json'), {});
      const migrated = new Set();
      for (const r of existingRunDirs) {
        const rj = readJson(path.join(runsRoot, r, 'run.json'), {});
        if (rj.migratedFrom && rj.migratedFrom.path) migrated.add(rj.migratedFrom.path);
      }
      const srcRel = (r) => (r.source === 'comfyui-output' ? `comfyui:output/${r.file}` : rel(r.srcModel));
      const wouldAdd = runs.filter((r) => !migrated.has(srcRel(r))).map((r) => srcRel(r));
      skipped.push({ id, reason: 'asset.json already exists', existingStatus: cur.status || null, existingRuns: existingRunDirs.length, wouldAddRuns: wouldAdd });
      if (wouldAdd.length) warn(id, `asset.json exists; ${wouldAdd.length} legacy GLB(s) not yet in runs/ (not added): ${wouldAdd.join(', ')}`);
      continue;
    }
    let nextRun = existingRunDirs.length ? parseInt(existingRunDirs[existingRunDirs.length - 1].slice(4), 10) + 1 : 1;
    if (existingRunDirs.length) warn(id, `runs/ already has ${existingRunDirs.length} run(s) but no asset.json — numbering continues at ${runId(nextRun)}`);

    const plannedRuns = runs.map((r) => {
      const t = r.tracker;
      const th = (t && t.history) || [];
      const queued = th.find((h) => ['queued', 'converting'].includes(h.to));
      const done = [...th].reverse().find((h) => h.to === 'raw');
      return {
        id: runId(nextRun++),
        source: r.source,
        from: r.source === 'comfyui-output' ? `comfyui:output/${r.file}` : rel(r.srcModel),
        previewFrom: r.srcPreview ? (r.source === 'comfyui-output' ? `comfyui:output/${path.basename(r.srcPreview)}` : rel(r.srcPreview)) : null,
        srcModel: r.srcModel, srcPreview: r.srcPreview,
        sizeBytes: r.sizeBytes,
        faceCount: t && Number.isFinite(t.faceCount) ? t.faceCount : null,
        trackerId: t ? t.id || null : null,
        starred: !!(r.flags && r.flags.starred),
        queuedAt: queued && queued.at ? isoMinute(queued.at) : null,
        finishedAt: done && done.at ? isoMinute(done.at) : isoMinute(r.mtimeMs),
        workflow: t && t.comfyWorkflow ? posix(path.join('pipeline', t.comfyWorkflow)) : null,
      };
    });
    for (const h of history) {
      if (h._runIdx >= 0 && plannedRuns[h._runIdx]) h.run = plannedRuns[h._runIdx].id; else delete h.run;
      delete h._runIdx;
    }
    if (!plannedRuns.length) {
      const pend = comfyMatches.filter((m) => !m.intermediate).length;
      warn(id, `no GLB in the concept folder — status review with no runs ("waiting")${pend ? `; ${pend} matching GLB(s) in ComfyUI output (use --include-comfy to import)` : ''}`);
    }

    assets.push({
      id, kind: c.kind,
      dir: rel(c.dir),
      createDir: c.kind === 'loose',
      concept: conceptSrc ? { from: rel(conceptSrc), to: conceptName, copy: path.resolve(conceptSrc) !== path.resolve(path.join(c.dir, conceptName)) } : null,
      conceptSrc,
      name: humanize(id),
      status: 'review',
      waiting: plannedRuns.length === 0,
      faceCount: primary && Number.isFinite(primary.faceCount) ? primary.faceCount : DEFAULT_FACES,
      category: categories[0] || 'characters',
      stage: primary ? primary.stage || null : null,
      targetGame: targetGames[0] || null,
      starred, starredFrom, polish,
      trackerIds: trackerLinks.map((l) => `${l.tid} (${l.via})`),
      createdAt: isoMinute(createdCandidates.length ? Math.min(...createdCandidates) : Date.now()),
      history,
      runs: plannedRuns,
      comfyMatches: comfyMatches.map(({ full, flags, ...m }) => m),
    });
  }

  const orphans = comfyGlbs.filter((g) => !g.assignedTo).map((g) => {
    const t = trackerAssets[g.base];
    return {
      file: g.file, base: g.base, intermediate: g.intermediate, sizeBytes: g.sizeBytes, mtime: g.mtime, preview: g.preview,
      tracker: t ? { id: g.base, stage: t.stage || null, conceptImage: t.conceptImage || null } : null,
      starred: !!(flagsByFile[g.file] && flagsByFile[g.file].starred),
    };
  });

  return { pipelineDir, generatedDir, comfy, assets, orphans, skipped, warnings, comfyGlbCount: comfyGlbs.length };
}

// ── Execute ─────────────────────────────────────────────────────────────────
function writeJsonExcl(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' }); // never overwrite
}

function executePlan(plan, opts, now) {
  const done = [];
  for (const a of plan.assets) {
    const dir = path.join(plan.pipelineDir, a.dir);
    fs.mkdirSync(dir, { recursive: true });
    if (a.concept && a.concept.copy) fs.copyFileSync(a.conceptSrc, path.join(dir, a.concept.to), fs.constants.COPYFILE_EXCL);
    for (const r of a.runs) {
      const rdir = path.join(dir, 'runs', r.id);
      fs.mkdirSync(rdir, { recursive: true });
      fs.copyFileSync(r.srcModel, path.join(rdir, 'model.glb'), fs.constants.COPYFILE_EXCL);
      if (r.srcPreview) fs.copyFileSync(r.srcPreview, path.join(rdir, 'model.glb.png'), fs.constants.COPYFILE_EXCL);
      writeJsonExcl(path.join(rdir, 'run.json'), runJson(r, now));
    }
    writeJsonExcl(path.join(dir, 'asset.json'), assetJson(a, now));
    done.push(a.id);
  }
  return done;
}

function runJson(r, now) {
  return {
    id: r.id, status: 'done',
    promptId: null, faceCount: r.faceCount, seeds: null,
    workflow: r.workflow, comfyPrefix: null,
    queuedAt: r.queuedAt, startedAt: null, finishedAt: r.finishedAt, error: null,
    outputs: { model: 'model.glb', preview: r.srcPreview ? 'model.glb.png' : null, mv: [] },
    starred: r.starred,
    migratedFrom: { path: r.from, preview: r.previewFrom, source: r.source, trackerId: r.trackerId, sizeBytes: r.sizeBytes, migratedAt: now },
  };
}

function assetJson(a, now) {
  const history = a.history.map((h) => Object.assign({}, h));
  history.push({ at: now, event: 'migrate', note: `Migrated by scripts/migrate-pipeline-runs.js: ${a.runs.length} run(s)${a.waiting ? ' (waiting for a first run)' : ''}` });
  return {
    schemaVersion: 1,
    id: a.id,
    name: a.name,
    status: a.status,
    concept: a.concept ? a.concept.to : null,
    category: a.category,
    faceCount: a.faceCount,
    chosenRun: null,
    approvedVersion: 0,
    games: [],
    variantOf: null,
    starred: a.starred,
    createdAt: a.createdAt,
    updatedAt: now,
    history,
    // Legacy carry-over (not part of the core contract; informational)
    stage: a.stage,
    targetGame: a.targetGame,
    ...(a.polish ? { flags: { polish: true } } : {}),
    ...(a.waiting ? { note: 'waiting' } : {}),
    migratedFrom: { kind: a.kind, concept: a.concept ? a.concept.from : null, trackerIds: a.trackerIds, starredFrom: a.starredFrom, migratedAt: now },
  };
}

// ── Report ──────────────────────────────────────────────────────────────────
function buildReport(plan, opts, now, executed) {
  const runs = plan.assets.reduce((n, a) => n + a.runs.length, 0);
  const summary = {
    assets: plan.assets.length,
    assetsWithRuns: plan.assets.filter((a) => !a.waiting).length,
    waiting: plan.assets.filter((a) => a.waiting).length,
    fromLooseImages: plan.assets.filter((a) => a.kind === 'loose').length,
    runs,
    multiRunAssets: plan.assets.filter((a) => a.runs.length > 1).map((a) => a.id),
    starred: plan.assets.filter((a) => a.starred).map((a) => a.id),
    comfyGlbsInOutputRoot: plan.comfyGlbCount,
    comfyMatched: plan.comfyGlbCount - plan.orphans.length,
    orphans: plan.orphans.length,
    orphansExcludingIntermediates: plan.orphans.filter((o) => !o.intermediate).length,
    skipped: plan.skipped.length,
    warnings: plan.warnings.length,
  };
  return {
    tool: 'scripts/migrate-pipeline-runs.js',
    generatedAt: now,
    mode: opts.execute ? 'execute' : 'dry-run',
    pipelineDir: posix(plan.pipelineDir),
    comfyOutput: plan.comfy.dir ? posix(plan.comfy.dir) : null,
    options: { includeComfy: opts.includeComfy },
    summary,
    executed: executed || [],
    assets: plan.assets.map(({ conceptSrc, ...a }) => Object.assign(a, { runs: a.runs.map(({ srcModel, srcPreview, ...r }) => r) })),
    skipped: plan.skipped,
    warnings: plan.warnings,
    orphans: plan.orphans,
  };
}

function printSummary(report, quiet) {
  const s = report.summary;
  const L = (m) => console.log(m);
  L(`\nPipeline migration — ${report.mode.toUpperCase()}`);
  L(`  pipeline:      ${report.pipelineDir}`);
  L(`  comfy output:  ${report.comfyOutput || '(none)'} (read-only)`);
  if (!quiet) {
    L('');
    for (const a of report.assets) {
      const runs = a.runs.map((r) => `${r.id}<-${r.from.split('/').pop()}${r.previewFrom ? '+png' : ''}`).join(', ');
      L(`  ${a.kind === 'loose' ? '+' : ' '} ${a.id.padEnd(22)} ${a.waiting ? 'waiting' : `${a.runs.length} run(s)`}${a.starred ? ' *starred' : ''}${a.stage ? ` stage=${a.stage}` : ''}${runs ? `  [${runs}]` : ''}`);
    }
    if (report.skipped.length) { L('\n  Skipped:'); for (const k of report.skipped) L(`    ${k.id}: ${k.reason}`); }
    if (report.warnings.length) { L('\n  Warnings:'); for (const w of report.warnings) L(`    ${w.asset ? w.asset + ': ' : ''}${w.message}`); }
  }
  L('\n  Summary');
  L(`    assets:   ${s.assets} (${s.assetsWithRuns} with runs, ${s.waiting} waiting, ${s.fromLooseImages} from loose images)`);
  L(`    runs:     ${s.runs}`);
  L(`    orphans:  ${s.orphans} of ${s.comfyGlbsInOutputRoot} ComfyUI GLBs (${s.orphansExcludingIntermediates} excluding _00001_ intermediates; ${s.comfyMatched} matched an asset)`);
  L(`    skipped:  ${s.skipped}`);
  L(`    warnings: ${s.warnings}`);
  if (report.mode === 'dry-run') L('\n  Dry run — nothing was written. Re-run with --execute to apply.');
  else L(`\n  Executed: ${report.executed.length} asset(s) written.`);
}

// ── Main ────────────────────────────────────────────────────────────────────
function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (opts.help) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return; }

  const now = isoMinute(Date.now());
  const plan = buildPlan(opts);

  // Safety: never write inside the ComfyUI folder.
  if (plan.comfy.dir) {
    const r = path.relative(plan.comfy.dir, plan.pipelineDir);
    if (!r || (!r.startsWith('..') && !path.isAbsolute(r))) { console.error('Refusing: pipeline dir is inside the ComfyUI output folder.'); process.exit(2); }
  }

  let executed = null;
  if (opts.execute) executed = executePlan(plan, opts, now);
  const report = buildReport(plan, opts, now, executed);
  printSummary(report, opts.quiet);
  if (opts.report) {
    const out = path.resolve(opts.report);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
    console.log(`  Report: ${out}`);
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`migrate-pipeline-runs: ${e.message}`); process.exit(1); }
}

module.exports = { buildPlan, buildReport, humanize, nameMatches };
