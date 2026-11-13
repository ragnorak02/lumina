# Character pipeline — supervisor report (2026-11-13)

Plan: `C:\Users\nick\.claude\plans\cheeky-sparking-pudding.md` · Contract: `docs/pipeline-contract.md`
Flow built: concept art → Hunyuan 3D runs in ComfyUI (numbered, never overwritten) → review → approve into the versioned master library (`shared_assets/3d/<category>/<id>/`) → assign to games (one package per game) → sync copies into each game with hash tracking.

**Reviewer rules:** Git Bash from `Z:\Development\lumina`. Only test ports 3191–3299 and 8299–8310, and only temp dirs. Never use port 3001 or 8189 (the real ComfyUI), never `--execute` on the real `pipeline/` or `shared_assets/`, never touch `games/projectRagnorak` or `Z:\ComfyUI-Hunyuan`. Report each check as PASS/FAIL with its output.

| # | Part | Commit | Detailed report | Quick check (EXPECTED) | Reviewer |
|---|---|---|---|---|---|
| P1 | Backend: runs, ComfyUI jobs + collector, endpoints | `2817ba5` | `docs/fix-reports/pipeline-p1-backend.md` | `node scripts/test-pipeline-models.js` → `80 passed, 0 failed` | |
| P2 | Master library, game assignment, sync; asset_sync fixes | `2817ba5` | `docs/fix-reports/pipeline-p2-library.md` | `node scripts/test-asset-library.js` → `15 passed, 0 failed` | |
| P3 | Pipeline › Models board UI | `fb88ce3` | `docs/fix-reports/pipeline-p3-ui.md` | browser steps in the report | |
| P4 | Fake ComfyUI + migration script | `28e0245` | `docs/fix-reports/pipeline-p4-migration.md` | `node scripts/test-fake-comfyui.js` → `16 passed, 0 failed` | |

Supervisor re-runs on 2026-11-13: 80/80, 15/15 and 16/16 passed. Live smoke test on port 3191 against the real (unmigrated) tree: `/api/pipeline/models` → 0 assets, `/api/pipeline/library/games` → 36 games, Models sub-view renders its empty state, no JS errors.

## Integration fixes made by the supervisor
- `server.js` `PIPELINE_DIR` now comes from `server/lib/pipeline-paths.js` (honours `LUMINA_PIPELINE_DIR`), so the older Concept Review endpoints also use the test folder. Check: `grep -n "const PIPELINE_DIR" server.js` → `pipelinePaths.PIPELINE_DIR`.
- `server/routes/pipeline-models.js` exports `updateAsset`, so `pipeline-library.js` writes `asset.json.games` under the per-asset lock. Check: `node -e "console.log(typeof require('./server/routes/pipeline-models').updateAsset)"` → `function`.
- `server.js` legacy `/api/assets/sync-status`: `pools[0]` is guarded (`(g.sharedAssets.pools || [])[0] || {}`), so a game with packages and no pools can't crash the server. Check: `grep -c "(g.sharedAssets.pools || \[\])\[0\]" server.js` → `1`.

## Contract deviations (accepted)
- An asset with no runs, or only failed runs, has status `review`.
- The collector also asks `/view` for `<mesh>.glb.png` (Hunyuan doesn't list it in history).
- Create returns 502 when ComfyUI is down and 409 when an unmigrated folder with the same id exists.
- Assigning a game adds `sharedAssets.enabled: true` (or creates a minimal `game.config.json`) when missing; this is shown in the dry-run diff.
- Extra informational fields: `location`, `sourceConcept`, `mvUrls`, `runStatus`, `stage`, `targetGame`, `migratedFrom`.

## Not done yet / needs the user
1. **Migration of existing work** — dry run only (`docs/fix-reports/pipeline-migration-dryrun.json`): 38 assets, 19 with runs, 19 waiting, 301 orphan GLBs in ComfyUI output. Pending the user's decision on `--include-comfy` (also copies the 42 matching textured ComfyUI GLBs in as runs). Run: `node scripts/migrate-pipeline-runs.js [--include-comfy]` (dry run) then add `--execute`.
2. **Real ComfyUI test** — one real Generate with ComfyUI running. If the Hunyuan export node doesn't list the GLB in history, the collector falls back to reading `<comfyui.dir>/output`.

## Risks
- **projectRagnorak's existing pool** matches every approved model (theme `fantasy`). Until it subscribes to a package, a *global* `asset_sync --execute` would copy all approved models into it. The board only syncs the games you pick, and assigning warns about this.
- **Sync uses synchronous file I/O** in asset_sync — fine for a few models, but may briefly stall the UI with many large GLBs.
- **Only the model file is copied into games** — previews and concepts stay in the master.
- **"View in Models"** from Concept Review guesses by name for new-layout folders.
