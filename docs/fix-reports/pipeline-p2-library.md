# Pipeline P2 — master library and game assignment (2026-11-13)

## Summary
- **Approve:** a chosen run now becomes a versioned master in `shared_assets/3d/<category>/<assetId>/`.
  - The folder holds `<id>.glb`, an optional `<id>.glb.png` and `concept.<ext>`.
  - `asset.meta.json` gets `version`, `sourceRun`, `concept`, `approvedAt`, and `sizeBytes` + `sha256` for each file.
  - The catalog is then rebuilt through the same function `--rebuild-catalog` uses.
  - Re-approving bumps the version and overwrites the master.
- **Assign:** assigning games keeps one package per game (`<gameId>-models`) in `packages.json`.
  - The only game file it edits is `sharedAssets.packages` in that game's `game.config.json`.
  - The edit is a text splice, so formatting, key order and CRLF are preserved.
  - A dry run returns the edit (before/after plus a line diff) and writes nothing.
- **Sync:** it wraps `asset_sync`. Each copy lands in `<targetDir>/<assetId>/<file>`, and its hash goes into `.asset_sync.json`.
- **Per-game status:** `not-synced`, `in-sync`, `update-available` or `locally-modified`.
- **Routes:** the four P2 routes are live and were tested through the real `server.js` on port 3212, using P1's approve route.
- **Route order:** no `server.js` change was needed. Route modules load sorted by file name, and `pipeline-library.js` sorts before `pipeline-models.js`. P1 also returns false for `/games`.
- **Pipeline paths:** P1's `server/lib/pipeline-paths.js` existed and is used. There is a fallback to `LUMINA_PIPELINE_DIR` with the same default.

## Files changed
- `scripts/asset_sync.js` (modified)
- `server/lib/asset-library.js` (new)
- `server/routes/pipeline-library.js` (new). It also takes over `GET /api/assets/sync-status`; see the bugs below.
- `scripts/test-asset-library.js` (new)
- `docs/fix-reports/pipeline-p2-library.md` (this file)

## Bugs found in asset_sync (all fixed)
1. **Hard-coded paths.** `discoverGames()` always read `<repo>/games` and ignored `LUMINA_GAMES_DIR`, unlike `server.js`. The shared folder was hard-coded too.
   - Fix: both now come from `LUMINA_GAMES_DIR` and `LUMINA_SHARED_ASSETS_DIR`.
2. **Flat copies.** Sync copied every asset straight into `<targetDir>/<file>`, so two assets with the same file name collided.
   - Fix: the default is now `<targetDir>/<assetId>/<file>`.
   - A game or pool can opt out with `perAssetFolder: false`.
3. **Wrong `targetPath` in `.asset_sync.json`.** After a normal copy it was a nonsense relative path, and after a forced copy it was just the file name.
   - Fix: it is now always relative to the game folder.
   - An entry whose `targetPath` differs from the current target is ignored, which covers the old layout.
4. **`pickFile` fell back to any file.** If none of the requested formats existed, package sync would have copied the `.png` preview as the "model".
   - Fix: with a format filter, it now returns null and the action is `SKIPPED_NO_FORMAT`.
5. **Crash on a missing master.** When the master file was missing, `sha256()` threw and aborted the whole sync.
   - Fix: there is a new `SOURCE_MISSING` action.
6. **Re-approve with identical bytes went unnoticed.** Only the hash was compared.
   - Fix: `asset.version > synced version` now also means `UPDATE_AVAILABLE`.
7. **`--force` ignored `LOCAL_ONLY`.** It did not overwrite a file that exists but was never synced.
   - Fix: it now does, keeping a `.backup` the same way `LOCAL_MODIFIED` does.
8. **`matchAssets` crashed on incomplete pools** (missing `categories`, `themes` or `formats`).
   - Fix: these default to `[]`.
9. **`loadSyncState` assumed `syncedAssets` exists.**
   - Fix: missing fields now get defaults.
10. **Server crash in `server.js`, found by reading the code** (`server.js` is not mine).
    - `GET /api/assets/sync-status` reads `g.sharedAssets.pools[0]`. That throws for an enabled game with packages and no pools, which is exactly what `assignGames` creates.
    - The throw happens inside the async request handler, which has no `unhandledRejection` handler, so Node 22 would kill the server.
    - `pipeline-library.js` now answers that path first, using `library.syncOverview()`. The response shape is unchanged (`{games:[{id, folder, eligible, synced, lastSync}]}`), and it resolves packages before pools.
    - The dead built-in code is still in `server.js` for whoever owns it to remove.

The exports grew: `buildCatalog` (in memory, no write), `rebuildCatalog`, `discoverGames`, `gameIdFor`, `resolvePackageAssets`, `matchAssets`, `pickFile`, `packagePool`, `targetFor`, `syncGame`, `determineSyncAction`, `executeSync`, `shouldExecute`, `loadSyncState`, `saveSyncState`, `loadPackages`, `writePackages`, `showStatus`, `sha256`, `SYNC_STATUS`, plus the path constants. The CLI is unchanged and still runs only when `require.main === module`. Games now carry `name`, `configPath` and `hasConfig`.

**Checked against the real layout (read-only):** `discoverGames()` finds 36 games under `games/`, using the same ids as `server.js`. Only projectRagnorak is opted in:
- it has `enabled:true`, `packages:[]` and one pool;
- mermaidGame, sandCastle and towerTumble have `sharedAssets:{packages:[]}` with no `enabled`, so sync skips them.

## Contract deviations / additions
- **`approve` return value:** it returns `{version, dir, files, meta}`.
  - `files` is an array of `{name, format, role, sizeBytes, sha256}`, not just names.
  - Hashes use the format `sha256:<hex>`, the same as `.asset_sync.json`.
  - Default theme is `fantasy`, default category is `characters`.
  - Timestamps are minute-precision.
  - If the category changed since the last approve, the master folder is moved (renamed), never duplicated.
- **`assignGames` writes more than `packages` in some cases:**
  - It adds `"enabled": true` when `sharedAssets` has no `enabled` key, or when the block is missing; otherwise sync would skip the game.
  - An explicit `enabled:false` is left alone and produces a warning.
  - If the game has no `game.config.json`, one is created holding only `sharedAssets`, and a warning says so.
  - These edits are all in the dry-run diff.
- **`assignGames` replaces the full set:** removing a game takes the asset out of that game's package. The game's config is not touched, and copies already in the game stay.
- **`assignGames` response:** it returns `{assetId, games, dryRun, packages:{touched pkgId: package}, configEdits:[{gameId, file, created, before:{enabled,packages}, after:{enabled,packages}, diff}], warnings}`.
  - `before` and `after` are the relevant values, not the whole file; `diff` holds the text change.
- **`gameStatus` rows** have extra fields: `folder`, `viaPool` (a pool-based game would pick the asset up without a package), `sharedAssetsEnabled`, `masterVersion` and `syncedVersion`. A file that exists but was never synced reports `locally-modified`.
- **`sync`** takes an optional `assetId` filter, also accepted in the route body.
  - It returns `{execute, force, results:[{gameId, folder, skipped, reason, actions:[{assetId, version, status, state, file, targetPath, executed, needsForce, error}], errors, summary}]}`.
  - It uses an in-memory catalog and never writes `catalog.json`.
- **`GET /api/pipeline/library/games`** rows also carry `folder`, `packages`, `usesPools` and `hasConfig`.
- **`POST .../games`** returns 404 when there is no `asset.json` in `generated/` or `rejected/`. When not a dry run, it adds `assetGames` to the response.
  - It writes `asset.json.games` through `require('./pipeline-models').updateAsset` (P1's lock) when that function is exported.
  - **Today P1 does not export it**, so it falls back to reading `asset.json` fresh and renaming a temp file into place.

## Test output
`node scripts/test-asset-library.js` (all in `%TEMP%\lumina-p2-*`, removed afterwards):
```
  PASS  discoverGames finds the 3 temp games with server.js ids
  PASS  approve -> master files + asset.meta.json v1 + catalog lists it
  PASS  re-approve (run-002) -> v2, master overwritten, stale preview dropped
  PASS  assignGames dryRun -> shows config edits, writes nothing
  PASS  assignGames -> packages.json + only sharedAssets.packages edited
  PASS  sync dry run lists NEW_ASSET without copying; execute copies + writes hashes
  PASS  gameStatus -> in-sync for assigned games, not-synced for others
  PASS  edit the copy -> locally-modified
  PASS  approve again (run-001) -> v3, update-available
  PASS  sync without force skips the modified copy
  PASS  sync with force -> in-sync (with .backup of the local edit)
  PASS  syncOverview handles package-only games (no pools)
  PASS  un-assign a game -> asset leaves its package, config untouched
  PASS  package sync never falls back to the .png preview (formats filter)
  PASS  config text edit: CRLF, 4-space, block without packages, empty block

  15 passed, 0 failed
```
**How the "only `sharedAssets.packages` edited" check works:** in the temp copy of projectRagnorak's config, the test swaps `"packages": ["projectragnorak-models"]` back to `"packages": []`. The result is byte-identical to the original file.

**HTTP on port 3212** (real `server.js`, all `LUMINA_*` overrides pointing at temp dirs): every step below worked.
1. Approve through P1's route gave v1.
2. Assign dry run, then the real assign; the `diff` of the ragnorak copy changed only the packages lines.
3. Sync dry run reported `NEW_ASSET`, then execute reported `+copied`.
4. Status was in-sync, then locally-modified after editing the copy.
5. Re-approve gave v2, and the other game showed update-available.
6. Sync with force brought both games to in-sync.
7. Errors: `bad.id` → 400, unknown asset → 404, unknown game → 400, bad JSON → 400.

**Real tree, read-only:** `node scripts/asset_sync.js --status` and `--game projectRagnorak` (a dry run) both work. The md5 of `shared_assets/catalog.json` and `packages.json` were the same before and after.

## How to verify (Git Bash, temp dirs and port 3212 only)
```bash
cd /z/Development/lumina

# 1. Unit/integration test (temp dir, auto-removed)
node scripts/test-asset-library.js | tail -2
# EXPECTED:  15 passed, 0 failed

# 2. Real tree, read-only
md5sum shared_assets/catalog.json shared_assets/packages.json
node scripts/asset_sync.js --status
# EXPECTED: "Catalog: 0 assets (2026-03-14T22:10:45Z)", "Games opted in: 1 / 36",
#           "projectRagnorak           synced: 0  last: never"
md5sum shared_assets/catalog.json shared_assets/packages.json
# EXPECTED: same two md5s as before

# 3. HTTP routes on 3212 against the test's kept temp folder
T=$(node scripts/test-asset-library.js --keep | sed -n 's/^  kept: //p'); echo "$T"
LUMINA_PORT=3212 LUMINA_SETTINGS="$T/settings.json" LUMINA_DATA_DIR="$T/data" LUMINA_GAMES_DIR="$T/games" \
  LUMINA_SHARED_ASSETS_DIR="$T/shared_assets" LUMINA_PIPELINE_DIR="$T/pipeline" node server.js > "$T/server.log" 2>&1 &
for i in $(seq 1 20); do curl -s -o /dev/null 127.0.0.1:3212/api/pipeline/library/games && break; node -e "setTimeout(()=>{},300)"; done
J='let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})'

curl -s 127.0.0.1:3212/api/pipeline/library/games | node -e "$J" 'j.games.map(g=>g.id+":"+g.sharedAssetsEnabled).join(" ")'
# EXPECTED: minigame:true noshare:false projectragnorak:true

curl -s -XPOST 127.0.0.1:3212/api/pipeline/models/testKnight/approve -d '{"run":"run-002"}' | node -e "$J" '"version="+j.library.version'
# EXPECTED: version=4   (the test already approved 3 times)

curl -s 127.0.0.1:3212/api/pipeline/models/testKnight/games | node -e "$J" 'j.games.map(g=>g.gameId+"="+g.status).join(" ")'
# EXPECTED: minigame=update-available noshare=not-synced projectragnorak=update-available

curl -s -XPOST 127.0.0.1:3212/api/pipeline/models/testKnight/games -d '{"games":["minigame","noshare"],"dryRun":true}' \
  | node -e "$J" '"dryRun="+j.dryRun+" edits="+j.configEdits.map(e=>e.gameId+(e.created?"(new file)":"")).join(",")'
# EXPECTED: dryRun=true edits=noshare(new file)
ls "$T/games/noShare"
# EXPECTED: CLAUDE.md   (dry run wrote nothing)

curl -s -XPOST 127.0.0.1:3212/api/pipeline/library/sync -d '{"games":["projectragnorak","minigame"],"execute":true}' \
  | node -e "$J" 'j.results.map(r=>r.gameId+":"+r.actions.map(a=>a.status+(a.executed?"+copied":"")).join(",")).join(" ")'
# EXPECTED: projectragnorak:UPDATE_AVAILABLE+copied minigame:UPDATE_AVAILABLE+copied

curl -s 127.0.0.1:3212/api/pipeline/models/testKnight/games | node -e "$J" 'j.games.map(g=>g.gameId+"="+g.status).join(" ")'
# EXPECTED: minigame=in-sync noshare=not-synced projectragnorak=in-sync

curl -s 127.0.0.1:3212/api/assets/sync-status | node -e "$J" 'j.games.map(g=>g.id+":"+g.eligible+"/"+g.synced).join(" ")'
# EXPECTED: minigame:1/1 projectragnorak:1/1

kill %1; rm -rf "$(cygpath "$T")"
```

## Not done / risks
- **Event loop blocking during sync.** `asset_sync` uses synchronous fs: `copyFileSync`, `sha256` with `readFileSync`, and `rebuildCatalog`.
  - `sync()` and `approve()`'s catalog rebuild therefore block the event loop while they copy and hash. That is fine for a few models; with many large GLBs it will stall the UI for a moment.
  - Everything `asset-library` does itself is async: copies, sha256 streams, and `gameStatus`.
- **Updating `asset.json` races P1.** The `asset.json.games` update avoids P1's per-asset lock until P1 adds `updateAsset` to `module.exports` in `pipeline-models.js`. My route uses it automatically once it is exported. **Ask P1 to export it.**
- **Pool-based games pick up every approved model.**
  - projectRagnorak's existing pool (`3d`, characters…, `fantasy`) matches every approved model, and approve defaults the theme to `fantasy`.
  - So until projectRagnorak is assigned something, a global `asset_sync --execute` would copy every approved model into it. `gameStatus` shows this as `viaPool:true`.
  - Once it subscribes to a package, its pools are ignored; `assignGames` warns about this.
- **Synced copies contain only the model.** Only the model file in the game's `formats` is copied; the preview and concept stay in the master.
- **Sync writes a game file.** `syncGame` with execute still writes `health.sharedAssetSync` into the game's `project_status.json`. This is existing behaviour, and it happens only on an explicit execute.
- **The UI must handle locally-modified files.** The old flat-layout entries cannot be migrated automatically, though none exist on the real tree (synced: 0). A target that exists but was never synced shows as `locally-modified` and needs Force, which keeps a `.backup`.
- **Display path outside the repo.** `configEdits[].file` is repo-relative (e.g. `games/projectRagnorak/game.config.json`), except outside the repo (tests), where it is absolute.
- **Not tested here:** the UI (P3) and the real ComfyUI.
- **Nothing committed.**
