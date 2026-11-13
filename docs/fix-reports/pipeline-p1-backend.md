# Pipeline P1 — backend (models, runs, jobs, collector)

Date: 2026-11-13 · Agent: P1 · Branch: ui-overhaul · Not committed.

## Summary
- Every Generate or Rebuild now makes a new numbered run (`runs/run-00N/`) inside `<PIPELINE_DIR>/concepts/generated/<assetId>/`. A run is never overwritten, and run names are never reused, even after a run is deleted.
- Jobs are kept in `<DATA_DIR>/pipeline-jobs.json`.
- A collector checks ComfyUI only while jobs are pending:
  - It polls `/queue` and `/history/<id>` every 5 s.
  - It downloads the outputs over `/view` into the run folder: `model.glb`, `model.glb.png` and `mv/*.png`.
  - It marks a run `generating`, then `done` or `failed`, and keeps the error text.
  - It gives up after 45 min.
  - It picks up again when the server starts, and pushes SSE `pipeline-updated` events.
- All the P1 endpoints in the contract are built: list, get, file, create, generate, choose, delete-run (moves the run to trash), approve (calls `asset-library.approve`), reject, restore, variant, patch and jobs.
- The legacy `POST /api/pipeline/generate` is now a thin wrapper around `createFromConcept`. It keeps its old response fields and still updates `tracker.json`.
- `COMFYUI_URL` in server.js now comes from `settings.comfyui.url`.
- All I/O is async. Ids, run names and categories are checked against the contract regexes, and every path is checked with `resolveInside`.
- Tested end to end against P4's `scripts/fake-comfyui.js` and P2's real `server/lib/asset-library.js` and `server/routes/pipeline-library.js`: **80 passed, 0 failed**.

## Files changed
- `server/lib/pipeline-paths.js` (new): PIPELINE_DIR and DATA_DIR, with the `LUMINA_PIPELINE_DIR` / `LUMINA_DATA_DIR` overrides, and the paths derived from them (approved, generated, rejected, trash, workflow, tracker, jobs file).
- `server/lib/comfy-client.js` (new): `createComfyClient({baseUrl})` with `uploadImage`, `queuePrompt`, `getHistory`, `getQueue` and `download`. Uses fetch with timeouts and throws `ComfyError` with status 502. Also has pure helpers: `listOutputFiles`, `classifyOutput`, `historyError`, `isComplete`.
- `server/routes/pipeline-models.js` (new): every P1 endpoint, the job store, the collector, a per-asset async lock and atomic JSON writes (retried on Windows EPERM/EBUSY). Exports `createFromConcept` for server.js.
- `server.js`:
  - It now requires `pipeline-paths`.
  - `routeCtx.broadcast` was added, which calls `claudeMonitor._broadcastSSE`. This is the generic SSE hook; it uses the existing `/api/claude/events` stream.
  - `COMFYUI_URL` now reads from settings.
  - `/api/pipeline/generate` is a wrapper, and `updateLegacyTracker` writes `pipelinePaths.TRACKER_PATH`. The old ~190-line callback chain is gone.
- `scripts/test-pipeline-models.js` (new): a repeatable end-to-end test.

## Contract deviations / additions
- **Extra Asset fields:**
  - `location` (`generated` | `rejected`)
  - `sourceConcept` (the original file name)
  - `statusBeforeReject` (removed again on restore)
  - `mvUrls[]` on each run
- **Extra run.json fields:** `uploadedImage`. The collector adds `outputs.extra[]` when more than one GLB is listed, and `outputs.fromDisk` when the disk fallback was used.
- **Extra SSE field:** `runStatus` (`queued|generating|done|failed|deleted`) is sent alongside `{id, status, run}`.
- **Status when nothing is running or done:** an asset with no runs, or with only failed runs (for example a fresh variant or an all-failed asset), has status `review`. The contract defines no status for this case. Approved stays approved while a rebuild runs, as the contract says.
- **Preview probe:** Hunyuan writes `<mesh>.glb.png` without listing it in the history. After collecting the mesh, the collector also tries `/view?filename=<mesh>.png` (same subfolder) and keeps the result only if it is a real PNG. That is how the preview arrives from the fake, which does not list it either.
- **Temp files skipped:** outputs with `type: 'temp'` (from PreviewImage nodes 50/51) are not downloaded.
- **Queue failure at create:** if ComfyUI is unreachable or rejects the upload or prompt, create and rebuild return 502 and **nothing is moved or created**. The concept stays in `approved`, as with the old generate.
- **Create conflicts:** create returns 409 if `generated/<id>` or `rejected/<id>` already exists, including legacy folders that have not been migrated. GET skips folders without an `asset.json`.
- **Deleted chosen run:** deleting the chosen run clears `chosenRun`. The approved status and version stay. Deleting an in-flight run also drops its job.
- **Variant history:** making a variant adds a `variant` history entry to both the source and the new asset.
- **Missing asset library:** approve returns 501 if `server/lib/asset-library.js` is missing.
- **faceCount values:** accepts an integer from 1000 to 2,000,000, or the preset names `npc` / `player`.
- **Test-only env vars:** `LUMINA_PIPELINE_POLL_MS` and `LUMINA_PIPELINE_TIMEOUT_MS`. Production uses 5 s and 45 min.
- **Legacy wrapper response:** also returns `assetId` and `run`. The new tracker entry points `conceptImage` / `rawModel` at the new run layout.

## Test output (pasted)
```
Temp root: C:\Users\nick\AppData\Local\Temp\lumina-p1-test-1794592803674

== empty state
  PASS GET /api/pipeline/models → empty list

== create from concept → run-001
  PASS POST /api/pipeline/models → 200 (200 )
  PASS asset queued with run-001
  PASS concept moved out of concepts/approved
  PASS concept is in generated/testHero/
  PASS GET /api/pipeline/jobs lists the pending job
  PASS run-001 done
  PASS asset status review
  PASS run-001/model.glb is a GLB
  PASS run-001/model.glb.png preview
  PASS run-001/mv/MV_00001_.png
  PASS run.json done with prefix + seeds
  PASS modelUrl/previewUrl/conceptUrl present
  PASS file endpoint streams model.glb
  PASS job removed after collection
  PASS SSE pipeline-updated (queued)
  PASS SSE pipeline-updated (done → review)

== duplicate create
  PASS create with an existing id → 409
  PASS concept left in approved after 409

== rebuild → run-002, run-001 untouched
  PASS POST generate → run-002 queued
  PASS run-002 done with faceCount 85000
  PASS run-001 untouched

== choose + approve
  PASS choose run-001
  PASS approve run-002 → library v1 (200 )
  PASS master GLB in temp shared_assets/3d/characters/testHero/
  PASS re-approve run-001 → v2

== failed path (fake --fail)
  PASS switch comfyui.url to the failing fake
  PASS create testFail
  PASS run failed with ComfyUI error text (Fake ComfyUI: forced failure (--fail))
  PASS failed-only asset status review
  PASS history has failed event

== ComfyUI unreachable at queue time
  PASS create while ComfyUI down → 502
  PASS nothing moved or created

== restart mid-job → collector resumes
  PASS create testRestart (queued)
  PASS job persisted in <DATA_DIR>/pipeline-jobs.json
  PASS run not collected while server was down
  PASS server restarted
  PASS collector resumed and collected run-001

== delete run → trash
  PASS DELETE run-001 → asset has no runs
  PASS run moved to trash/testRestart/run-001-<ts>/
  PASS next rebuild after delete is run-002 (names never reused)

== reject / restore
  PASS reject → {ok:true}
  PASS folder moved to concepts/rejected/testFail
  PASS rejected asset listed with status rejected
  PASS generate on a rejected asset → 409
  PASS restore → review, back in generated
  PASS history has reject (with note) and restore

== variant + patch
  PASS variant created (variantOf, concept copied, no runs)
  PASS variant concept file exists
  PASS variant with existing id → 409
  PASS PATCH name/starred/faceCount/category
  PASS PATCH invalid starred → 400

== legacy POST /api/pipeline/generate wrapper
  PASS legacy response fields ok/promptId/modelName/faceCount/imageFile (200 )
  PASS temp pipeline/tracker.json has legacyOne (converting)
  PASS legacy job collected (run-001 done)
  PASS legacy without imageFile → 400

== path traversal / validation
  PASS GET /api/pipeline/models/testHero/file?path=..%2F..%2F..%2F..%2Fserver.js → 403 (got 403)
  PASS GET /api/pipeline/models/testHero/file?path=..%5C..%5Capproved%5Cx.png → 403 (got 403)
  PASS GET /api/pipeline/models/testHero/file?path=C%3A%5CWindows%5Cwin.ini → 403 (got 403)
  PASS GET /api/pipeline/models/testHero/file?path=runs%2Frun-001%2F..%2F..%2F..%2FtestFail%2Fasset.json → 403 (got 403)
  PASS GET /api/pipeline/models/..%5C..%5C..%5Cdata → 400 (got 400)
  PASS GET /api/pipeline/models/..%2Fx → 400 (got 400)
  PASS GET /api/pipeline/models/te$t → 400 (got 400)
  PASS DELETE /api/pipeline/models/testHero/runs/..%5Crun-001 → 400 (got 400)
  PASS POST /api/pipeline/models/testHero/runs/..%2F../choose → 400 (got 400)
  PASS POST /api/pipeline/models {"fromConcept":"../approved/mercenaryFemale2.png"} → 400 (got 400)
  PASS POST /api/pipeline/models {"fromConcept":"..\\..\\tracker.json"} → 400 (got 400)
  PASS POST /api/pipeline/models {"fromConcept":"C:\\Windows\\win.ini"} → 400 (got 400)
  PASS POST /api/pipeline/models {"fromConcept":"mercenaryFemale2.png","id":"../evil"} → 400 (got 400)
  PASS POST /api/pipeline/models {"fromConcept":"missing.png","id":"nope"} → 404 (got 404)
  PASS POST /api/pipeline/models/testHero/approve {"run":"../run-001"} → 400 (got 400)
  PASS POST /api/pipeline/models/testHero/approve {"run":"run-001","category":"../../etc"} → 400 (got 400)
  PASS POST /api/pipeline/models/testHero/variant {"newId":"..\\evil"} → 400 (got 400)
  PASS POST /api/pipeline/generate {"modelName":"../evil","imageFile":"mercenaryFemale2.png"} → 400 (got 400)
  PASS POST /api/pipeline/generate {"modelName":"evil2","imageFile":"../../tracker.json"} → 400 (got 400)
  PASS no stray folders created
  PASS unknown id → 404
  PASS /games is left to pipeline-library.js

== real folders untouched
  PASS real pipeline/concepts/approved unchanged
  PASS real data/pipeline-jobs.json not created

80 passed, 0 failed
```
The temp root is deleted afterwards. Use `--keep` to inspect it. The server and fake logs are `server.log`, `fake-8301.log` and `fake-8302.log` in that folder.

## How to verify (Git Bash, test ports and temp dirs only)
1. Run the full end-to-end test. It starts the fakes on 8301 and 8302 and Lumina on 3211, all on `%TEMP%\lumina-p1-test-*`, and takes about 30 s:
   ```bash
   cd /z/Development/lumina && node scripts/test-pipeline-models.js
   ```
   EXPECTED: the last line is `80 passed, 0 failed` and the exit code is 0. No line starts with `  FAIL`.
2. Syntax and module checks:
   ```bash
   cd /z/Development/lumina && node --check server.js && node --check server/routes/pipeline-models.js && node -e "console.log(Object.keys(require('./server/routes/pipeline-models.js')).join(','))"
   ```
   EXPECTED: `init,handle,createFromConcept,FACE_PRESETS,HttpError`
3. Check that the real folders were not written:
   ```bash
   cd /z/Development/lumina && ls data/pipeline-jobs.json pipeline/trash 2>&1 | grep -c "No such file"; ls pipeline/concepts/approved | wc -l
   ```
   EXPECTED: `2`, then `5` (or the count that was there before the test).
4. Check the wiring in server.js:
   ```bash
   cd /z/Development/lumina && grep -c "broadcast: (event, data)\|const COMFYUI_URL = String(settings\|pipelineModels.createFromConcept" server.js
   ```
   EXPECTED: `3`
5. Optionally keep the temp folder to inspect the results:
   ```bash
   cd /z/Development/lumina && node scripts/test-pipeline-models.js --keep | tail -3
   ```
   EXPECTED: `Kept temp folder: C:\Users\...\Temp\lumina-p1-test-<ts>` and then `80 passed, 0 failed`. Inside it, `pipeline/concepts/generated/testHero/runs/run-001/` has `model.glb`, `model.glb.png`, `mv/MV_00001_.png` and `run.json`. Delete that folder afterwards.

## Not done / risks
- **Not tested against real ComfyUI:** the real `Hy3D21ExportMesh` may not list its GLB in the history. In that case the collector falls back to reading `<comfyui.dir>/output/lumina/<id>/<run>/` (read-only), which needs `settings.comfyui.dir`.
- **Other legacy concept endpoints ignore the override:** in `server.js`, `PIPELINE_DIR` (around line 1341) is still hardcoded to `<lumina>/pipeline`. Only the generate wrapper's `tracker.json` write follows `LUMINA_PIPELINE_DIR`. A test instance that uses those older endpoints (Concept Review approve/reject/move/sync-models) still touches the real `pipeline/`. I left it alone because that code is outside my section. It is a one-line change: `const PIPELINE_DIR = pipelinePaths.PIPELINE_DIR;`.
- **Exposure:** `routeCtx.broadcast` uses `claudeMonitor._broadcastSSE`, a private method. It is a deliberately minimal hook, and a public `broadcast()` on ClaudeMonitor would be cleaner.
- **Upload and queue run inside the asset lock:** a slow upload (60 s timeout) holds back other writes to that one asset only.
- **Same id in different case:** on Windows (a case-insensitive filesystem), ids that differ only in case point to the same folder. Create returns 409 in that case.
- **Jobs stay pending while ComfyUI is down:** if ComfyUI is unreachable, pending jobs wait until the 45-minute timeout and then fail. There is no manual retry or re-collect endpoint.
