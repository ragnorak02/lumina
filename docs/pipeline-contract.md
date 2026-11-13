# Character pipeline — shared contract (2026-11-13)

Plan: concept art → Hunyuan 3D runs (ComfyUI) → review → approve into the master library → assign to games → sync copies.
Every agent builds against this file. If you must change it, say so in your report — do not silently diverge.

## Environment overrides (tests must never write the real folders)
| Env var | Default | Owner |
|---|---|---|
| `LUMINA_PORT` | 3001 | exists |
| `LUMINA_SETTINGS` | `data/lumina.settings.json` | exists (`comfyui.url` comes from here) |
| `LUMINA_GAMES_DIR` | `games/` | exists |
| `LUMINA_PIPELINE_DIR` | `pipeline/` | P1 adds (read in `server/lib/pipeline-paths.js`) |
| `LUMINA_SHARED_ASSETS_DIR` | `shared_assets/` | P2 adds (in `server/lib/asset-library.js` and `scripts/asset_sync.js`) |
| `LUMINA_DATA_DIR` | `data/` | P1 adds, for `pipeline-jobs.json` |

Test ports: P1 3211, P2 3212, P3 3213, P4 3214. Fake ComfyUI: 8299 (+ agent index). Never touch 3001, 8189 (real ComfyUI), Claude terminals, `Z:\ComfyUI-Hunyuan`, or `games/projectRagnorak` (use scratch copies in your scratchpad / `%TEMP%`).

## Asset workspace
`<PIPELINE_DIR>/concepts/generated/<assetId>/`, with `assetId` matching `/^[A-Za-z0-9_-]{1,64}$/`.
```
concept.png            the 2D art (any image ext allowed; asset.json.concept holds the filename)
asset.json
runs/run-001/run.json
runs/run-001/model.glb
runs/run-001/model.glb.png     preview (optional)
runs/run-001/mv/*.png          multi-view images (optional)
```

### asset.json
```json
{
  "schemaVersion": 1,
  "id": "koboldQueen1",
  "name": "Kobold Queen 1",
  "status": "review",              // queued | generating | review | approved | rejected
  "concept": "concept.png",        // filename in the asset folder, or null
  "category": "characters",        // shared_assets/3d/<category>
  "faceCount": 20000,              // default for the next run
  "chosenRun": null,               // "run-002" once approved/chosen
  "approvedVersion": 0,            // bumps on every approve
  "games": [],                     // game ids (asset_sync discoverGames ids)
  "variantOf": null,               // source assetId for variants
  "starred": false,
  "createdAt": "2026-11-13T10:00Z", "updatedAt": "...",
  "history": [{ "at": "...", "event": "generate|done|failed|approve|reject|restore|variant|games|delete-run|migrate", "run": "run-001", "note": "..." }]
}
```
Status rules: `queued`/`generating` while any run is in flight (generating wins); otherwise `review` if ≥1 run is done and the asset has not been approved; `approved` once approved (stays approved during later rebuilds, which only add runs); `rejected` only via Reject.

### run.json
```json
{
  "id": "run-001", "status": "queued",          // queued | generating | done | failed
  "promptId": "abc", "faceCount": 20000, "seeds": { "37": 123, "20": 456 },
  "workflow": "pipeline/workflows/hunyuan_character.json",
  "comfyPrefix": "lumina/koboldQueen1/run-001/model",
  "queuedAt": "...", "startedAt": null, "finishedAt": null, "error": null,
  "outputs": { "model": "model.glb", "preview": "model.glb.png", "mv": ["mv/MV_00001_.png"] }
}
```

## Workflow template (pipeline/workflows/hunyuan_character.json)
node 14 `LoadImage.inputs.image` = uploaded filename · node 30 `.inputs.value` = faceCount · node 32 `.inputs.string` = prefix (drives node 44 `Hy3D21ExportMesh.filename_prefix`) · node 46 `SaveImage.inputs.filename_prefix` = MV prefix · seeds on nodes 37 and 20.
Prefixes: model `lumina/<assetId>/<run>/model`, MV `lumina/<assetId>/<run>/mv/MV`.
Face presets: `{ npc: 20000, player: 85000 }`.

## ComfyUI client (P1: server/lib/comfy-client.js)
`uploadImage(buf, filename)`, `queuePrompt(workflow) → promptId`, `getHistory(promptId) → entry|null`, `getQueue()`, `download({filename, subfolder, type}) → Buffer`. Base URL = `settings.comfyui.url`. All async, with timeouts.
Collecting outputs: walk every node in `history[promptId].outputs`, and every array value whose items have `filename`. Download each via `/view`. `.glb`/`.gltf` → `model.glb`; a `.png` whose name ends `.glb.png` → preview; other images → `mv/`. Fallback when no mesh is listed and `settings.comfyui.dir` exists: look on disk in `<dir>/output/<subfolder of prefix>` for files starting with the prefix basename. `history.status.status_str === 'error'` → run failed with the message.

## Fake ComfyUI (P4: scripts/fake-comfyui.js `--port N [--delay ms] [--fail]`)
`POST /upload/image` (multipart) → `{name, subfolder:'', type:'input'}` · `POST /prompt` → `{prompt_id}` · `GET /queue` → `{queue_running:[...], queue_pending:[...]}` · `GET /history/:id` → `{}` until `delay` passes, then `{[id]: {status:{status_str:'success',completed:true}, outputs: {"44": {"3d":[{filename:"model_00001_.glb", subfolder:"lumina/<id>/<run>", type:"output"}]}, "46": {"images":[{filename:"MV_00001_.png", subfolder:"lumina/<id>/<run>/mv", type:"output"}]}}}}` — subfolder/filename derived from the prefixes in the queued workflow · `GET /view?filename&subfolder&type` → a tiny valid GLB (a single triangle) or a 1×1 PNG · `GET /system_stats` → minimal JSON. `--fail` → history with `status_str:'error'`.

## HTTP API
All JSON. Errors are `{error}` with a 4xx/5xx status. Paths are contained with `resolveInside`.

**P1 — `server/routes/pipeline-models.js`**
| Method | Path | Body → Response |
|---|---|---|
| GET | `/api/pipeline/models` | → `{assets:[Asset]}` (Asset = asset.json + `runs:[run.json]` sorted asc + `conceptUrl`, plus per run `modelUrl`/`previewUrl`) |
| GET | `/api/pipeline/models/:id` | → `Asset` |
| GET | `/api/pipeline/models/:id/file?path=runs/run-001/model.glb` | streams the file (contained to the asset folder) |
| POST | `/api/pipeline/models` | `{fromConcept: "<filename in concepts/approved>", id?, name?, faceCount?}` → creates the asset (moves the concept image in as today's generate does) and queues run-001 → `Asset` |
| POST | `/api/pipeline/models/:id/generate` | `{faceCount?}` → new run (rebuild) → `Asset` |
| POST | `/api/pipeline/models/:id/runs/:run/choose` | → `Asset` (sets chosenRun, no copy) |
| DELETE | `/api/pipeline/models/:id/runs/:run` | → moves the run to `<PIPELINE_DIR>/trash/<id>/<run>-<ts>/` → `Asset` |
| POST | `/api/pipeline/models/:id/approve` | `{run, category?, name?}` → calls `assetLibrary.approve(...)` → `{asset: Asset, library: {version, dir, files}}` |
| POST | `/api/pipeline/models/:id/reject` | `{note?}` → moves the folder to `concepts/rejected/<id>/`, status rejected → `{ok:true}` |
| POST | `/api/pipeline/models/:id/restore` | → moves it back from rejected → `Asset` |
| POST | `/api/pipeline/models/:id/variant` | `{newId, name?}` → new asset that copies the concept, `variantOf=id`, no runs → `Asset` |
| PATCH | `/api/pipeline/models/:id` | `{name?, category?, faceCount?, starred?}` → `Asset` |
| GET | `/api/pipeline/jobs` | → `{jobs:[{assetId, run, promptId, status, queuedAt}]}` |

Rejected assets are listed by GET `/api/pipeline/models` too (status `rejected`, read from `concepts/rejected/<id>/asset.json`).
Legacy `POST /api/pipeline/generate {modelName,imageFile,faceCount}` becomes a wrapper → `POST /api/pipeline/models {fromConcept:imageFile, id:modelName, faceCount}`; it keeps its old response fields (`ok, promptId, modelName, faceCount, imageFile`). The `tracker.json` update is kept for compatibility.
Jobs persist in `<DATA_DIR>/pipeline-jobs.json`. The collector polls every 5 s only while jobs are pending and resumes on startup. Timeout 45 min → failed.
SSE: broadcast `pipeline-updated` `{id, status, run}` on the existing `/api/claude/events` stream (find how `scripts/claude-monitor.js` `_broadcastSSE` is exposed; add a minimal generic broadcast hook rather than a second SSE endpoint). The front end listens with `Lumina.sse.on('pipeline-updated', ...)`.

**P2 — `server/lib/asset-library.js` + `server/routes/pipeline-library.js`**
Library functions (used by P1):
- `approve({assetId, name, category, runDir, conceptPath, sourceRun}) → {version, dir, files}` — copies `model.glb` → `<SHARED>/3d/<category>/<assetId>/<assetId>.glb` (+ `.glb.png` preview, + `concept.png`). Writes/updates `asset.meta.json` (schema in `docs/asset_pipeline.md` + `version`, `sourceRun`, `concept`, `approvedAt`, file `sizeBytes` and sha256). Rebuilds the catalog (the same code path as `asset_sync.js --rebuild-catalog`, exported as a function).
- `gameStatus(assetId) → [{gameId, name, assigned, status: 'not-synced'|'in-sync'|'update-available'|'locally-modified', targetPath}]`
- `assignGames(assetId, gameIds, {dryRun}) → {packages:{...}, configEdits:[{gameId, file, before, after}]}` — one package per game, id `<gameId>-models`, in `<SHARED>/packages.json`. It edits only `sharedAssets.packages` (adding the package id) in the game's `game.config.json`, preserving the rest of the file and its formatting as much as possible.
- `sync(gameIds, {execute, force}) → per-game results` (wraps asset_sync).

Routes:
| Method | Path | Body → Response |
|---|---|---|
| GET | `/api/pipeline/library/games` | → `{games:[{id, name, sharedAssetsEnabled, targetDir}]}` |
| GET | `/api/pipeline/models/:id/games` | → `{games: gameStatus}` |
| POST | `/api/pipeline/models/:id/games` | `{games:[ids], dryRun?}` → `assignGames` result; when not dryRun it also writes `asset.json.games` |
| POST | `/api/pipeline/library/sync` | `{games:[ids], execute?:false, force?:false}` → `sync` result |

Route order: `pipeline-library.js` must handle `/api/pipeline/models/:id/games` before `pipeline-models.js` sees it (P1: return false for paths ending in `/games`).

## UI (P3)
`js/tabs/models-board.js` (`window.ModelsBoard` with `init(host)`, `onShow()`, `onHide()`) + `css/tabs/models.css`. Mounted as a 4th Pipeline sub-view "Models" in `js/pipeline-tab.js`. Board, detail, viewer and actions as in the plan. Uses `Lumina.api/toast/modal/confirm/menu/poll/hotkeys/sse/loadThree`, theme tokens only.
