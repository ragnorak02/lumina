# Fix report: "Lumina locks up" (server side)

Branch `ui-overhaul`, 2026-11-13. Server-side files only, not committed.

## Summary

- At today's portfolio size (36 games, local NVMe Z:) the Node server **was not the main cause of multi-second lockups**. Before any change, every main endpoint blocked the event loop for less than 50 ms, with one exception. Over 150 s the live instance on :3001 answered pings with p99 = 3 ms and max = 72 ms.
- The exception was `GET /api/browse` on big folders. Listing `assets/models/hunyuan/comfyui-output` (2,004 entries, a junction to `Z:\ComfyUI-Hunyuan\output`) blocked for **68 ms**. The old code was synchronous: two `statSync` calls per entry, and `localeCompare(.., options)` building a collator on every comparison. That cost grows with the folder and gets much worse on a cold disk cache. It is now async and blocks for 0 ms (longest main-thread slice about 1.5 ms).
- Removed the legacy synchronous `/api/games` path from server.js: `getGames()`, `discoverGameArt()` and `execSync('git log')`. It was dead code, because `server/routes/projects.js` handles `GET /api/games` first and always returns `true`.
- The 60 s game-folder rescan now uses `fs.promises` and a busy guard, so it no longer blocks. It cost about 4 ms before, so this is a safety change, not a fix for a measured block.
- Symlink loop (requested by the coordinator): `/api/browse` now hides link entries that point back onto the current path. The audio walker and the asset scanner now track visited real paths.
- Large-portfolio load test, 50 synthetic games (25k files, 50 git repos):
  - cold `/api/games` takes 1.28 s, warm takes 1.1 ms, forced refresh takes about 125 ms;
  - no event-loop block from the scanner itself (largest gap 24.5 ms when run in isolation);
  - no blocks during the 60 s rescan.
- One remaining block over 50 ms is **outside my files**: about 60–95 ms once at server startup. It comes from `scanners/claude_usage.js` (`init()` + `summary('30d')` parsing Claude transcripts) and the first ClaudeMonitor scan. See "Not done / risks".

## Root causes found (with file:line)

| # | Where (HEAD line numbers) | What | Measured |
|---|---|---|---|
| 1 | `server.js:1493-1544` `/api/browse` | `fs.readdirSync` plus up to 2× `fs.statSync` per entry, and `a.name.localeCompare(b.name, undefined, {sensitivity:'base'})` in the sort, which builds an Intl collator on every comparison. | 68 ms block on a 2,004-entry folder (standalone bench: 41–55 ms of sync time per call) |
| 2 | `server.js:186-190` | `GAME_FOLDERS` rescan every 60 s with 4× `existsSync` per folder, synchronous. | about 4 ms (39 folders). Not a current problem; grows linearly. |
| 3 | `server.js:278-640` legacy `getGames()` | About 50 sync fs calls per game plus `execSync('git log')` per repo. **Dead code**: route modules run first (`server.js:1003-1013`), and `server/routes/projects.js:339` answers `GET /api/games` and returns `true`. | Not reachable; removed so it can never come back as a fallback |
| 4 | `server/routes/audio.js:90` `walk()` | Follows symlinks and junctions (via `stat`) without tracking visited dirs. Only `GAME_MAX_DEPTH`/`SHARED_MAX_DEPTH` stopped it from following link cycles. | No block measured (async). Correctness fix. |
| 5 | Startup (not my files) | `scanners/claude_usage.js` `init()`/`summary()` and `scripts/claude-monitor.js` first refresh | 61 ms max gap in isolation; 87–96 ms `[LAG]` once at startup with no requests |

Checked and found fine (all under 10 ms response, 0 ms block): `/api/projects`, `/api/claude/*`, `/api/usage/*`, `/api/devices`, `/api/settings`, `/api/assets/*`, `/api/models/*`, `/api/pipeline/*`, `/api/file`, static files. Also checked:

- `rebuild-3d-index`: 10 ms.
- `server/lib/settings.js` `save()` and `scripts/task-manager.js` `_save()`: about 1 ms sync writes of files under 2 KB. Left as they are.
- Largest GLB copy/hash: 5 MB, 2–3 ms.

## Changes made (file by file)

- **server.js**
  - Removed the legacy `getGames()`, `discoverGameArt()`, `ART_EXTS`, `GAME_ICONS`, `GAME_COLORS` (all copied into `scanners/games_scanner.js` already), the built-in `GET /api/games` route and the `execSync` import.
  - `discoverGameFolders()` now uses one `readdir` per game folder at startup (sync, runs once before listen). Added `discoverGameFoldersAsync()` for the 60 s interval, with a `gameRescanBusy` guard. Same id rule and markers (`game.config.json`, `claude.md`, `project.godot`, compared case-insensitively like Windows `existsSync`).
  - `/api/browse` changes:
    - uses `fs.promises.readdir`;
    - one `fs.promises.stat` per entry through `mapLimit(…, 32)`;
    - a single module-level `Intl.Collator` gives the same sort order;
    - new `linkLoopsIn()` hides link entries whose real path is the listed folder, any folder on the requested path, or an ancestor of one.
    - The output is byte-identical to before for every folder without a looping link.
  - Diagnostics, off by default:
    - `LUMINA_LAG_DEBUG=1` turns on an event-loop probe. It logs `[LAG] event loop blocked N ms (last request: …)` and serves `GET /__lag[?reset=1]`.
    - `LUMINA_GAMES_DIR=<dir>` overrides `games/` for load tests.
  - Added a comment on `walkModels`: it is cycle-safe because dirents report links as links, so it never descends into them.
- **server/lib/settings.js**: `LUMINA_SETTINGS=<file>` loads and saves an alternate settings file. Added `settings.dataDir`, the folder of the settings file (default `data/`).
- **scanners/project_scanner.js**: `projects-seen.json` is now kept in `settings.dataDir` (default unchanged: `data/projects-seen.json`). This way a test instance never writes into `data/`.
- **scanners/asset_scanner.js**: `scanDirectory()` tracks visited real paths (`fs.realpathSync.native`, lower-cased on Windows), shared across all `SCAN_DIRS`. It still never descends into links. The output is unchanged: 36 assets, the same set as the committed index.
- **server/routes/audio.js**: `walk()` resolves `fs.promises.realpath` for each directory and skips directories it has already visited. Output unchanged: 280 files, 80,917 bytes, same as before.

Not changed: electron-*, js/**, css/**, the dashboard HTML, claude-monitor/statusline, `usage.js`, `claude_usage.js`, CLAUDE.md, devices.js, task-manager.js, and `scripts/asset_sync.js`. `asset_sync.js` was not mine; its sync walks measured at 1–6 ms.

## Before/after measurements

Port 3201, real data, sequential requests. "Block" is the longest event-loop stall seen by the probe (a 20 ms interval drift logger; it reports only stalls over 50 ms).

| Endpoint / scenario | Before: resp ms / block ms | After: resp ms / block ms |
|---|---|---|
| `GET /api/browse?dir=assets/models/hunyuan/comfyui-output` (2,004 entries) | 72 / **68** | 21–35 / **0** |
| `GET /api/browse?root=comfyui&dir=output` | 52 / 0 (under 50) | 13–16 / 0 |
| Standalone bench, old vs new browse body, same output | 41–55 ms of sync time | longest slice 0.9–1.5 ms (total 13–16 ms async) |
| 60 s `GAME_FOLDERS` rescan | about 4 ms sync | async, 0 |
| `GET /api/games` warm / `?refresh=1` | 1 / 0, 79 / 0 | 1–2 / 0, 56 / 0 |
| `GET /api/projects` warm / `?refresh=1` | 2 / 0, 15 / 0 | 2 / 0, 9 / 0 |
| `GET /api/audio` cold / warm | 97 / 0, 1 / 0 | 170 / 0, 1 / 0 (extra realpath per dir; still async) |
| All other 30 endpoints listed above | ≤ 9 / 0 | ≤ 8 / 0 |
| Ping `/api/claude/tasks` every 50 ms for 70–130 s, across 60 s rescans | p99 1 ms, max 5 ms | p99 1 ms, max 4 ms |
| Server startup, no requests (claude_usage + ClaudeMonitor; not my files) | 87 ms `[LAG]` once | 94 ms `[LAG]` once (unchanged, out of scope) |
| Live :3001 (user's instance, read-only ping, 150 s) | p99 3 ms, max 72 ms (2 spikes 3.4 s apart) | not restarted by me |

Large-portfolio load test: 50 synthetic Godot games in the scratchpad, each with config, status, CLAUDE.md, tests, 200 `.gd` files, 306 PNGs and its own git repo. The instance ran with `LUMINA_GAMES_DIR` and `LUMINA_SETTINGS`; the real `data/` md5s were unchanged afterwards.

| Metric | Value |
|---|---|
| Games discovered / returned | 50 / 50 |
| Cold `/api/games` (first request at startup, includes 50× git log) | 1,283 ms (async; scanner-only cold run 510 ms) |
| Warm `/api/games` median / max of 20 | 1.1 ms / 23 ms |
| Forced refresh `?refresh=1` ×3 | 127 / 117 / 130 ms |
| `/api/projects?refresh=1` / warm | 14 ms / 0.8 ms |
| Ping during 75 s observation incl. the 60 s rescan | p50 0.5 ms, max 4 ms |
| Event-loop blocks | 3 (53, 96, 52 ms), all during the startup window, where claude_usage init runs at the same time. Scanner alone (`ProjectScanner` in a bare process, 1 ms probe): max gap 24.5 ms cold, 1.6 ms forced |

A legacy-path "before" for the load test does not exist: `/api/games` was already served by the async scanner before this change.

The synthetic folders have been deleted.

## Symlink loop

**Root cause.** Two links form a cycle, and both are intentional:

- `Z:\Development\lumina\assets\models\hunyuan\comfyui-output` is a junction to `Z:\ComfyUI-Hunyuan\output`.
- `Z:\ComfyUI-Hunyuan\output\3D\hunyuan` is a symlink back to `Z:\Development\lumina\assets\models\hunyuan`.

`/api/browse` follows links (`stat`) and reported `3D/hunyuan` as a `dir`. The Hunyuan tree could therefore be expanded forever (`…/comfyui-output/3D/hunyuan/comfyui-output/3D/…`).

Server-side recursive walkers:

- `walkModels` (server.js), `asset_scanner.scanDirectory`, `games_scanner.newestCodeFile`, `project_scanner` and `scripts/asset_sync.findAssetMetas` all use `readdir` dirents. Junctions and symlinks show up there as `isSymbolicLink()`, not `isDirectory()`, so these walkers never descended into the cycle.
- `server/routes/audio.js walk()` does follow links. Only its depth limit stopped it.

**Did the cycle cause the measured blocking?** No.

- The 68 ms block was a single flat listing of 2,004 real entries. It is not recursive.
- The "2004 items · 206 models" summary and the folder badges are computed in the client (`js/hunyuan-tab.js countModels`) from **one** listing, not recursively. 206 is the real number of textured models directly in `Z:\ComfyUI-Hunyuan\output`: 423 model files minus untextured `_0000N_` variants. The cycle did not inflate it.

**Fix.**
- `/api/browse` hides a link entry when its real path equals, or is an ancestor of, the listed folder or any folder on the requested path.
  - `comfyui-output/3D` no longer shows `hunyuan`.
  - Browsing `root=comfyui&dir=output/3D` still shows `hunyuan`, because nothing loops there. Inside it, `comfyui-output` is hidden.
- `audio.js walk()` and `asset_scanner.scanDirectory()` keep a visited set of real paths.
- No links or files under `Z:\ComfyUI-Hunyuan` were touched.

**How to verify** (with a 3201 instance running, see below):
```bash
# 1. No 'hunyuan' entry under comfyui-output/3D. EXPECTED: hunyuan-entries=0
curl -s "127.0.0.1:3201/api/browse?dir=assets/models/hunyuan/comfyui-output/3D" | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log('hunyuan-entries='+JSON.parse(s).entries.filter(e=>e.name==='hunyuan').length))"
# 2. The link is still listed where it does not loop. EXPECTED: hunyuan-entries=1
curl -s "127.0.0.1:3201/api/browse?root=comfyui&dir=output/3D" | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log('hunyuan-entries='+JSON.parse(s).entries.filter(e=>e.name==='hunyuan').length))"
# 3. comfyui-output is still listed under assets/models/hunyuan. EXPECTED: comfyui-output,dev,prod
curl -s "127.0.0.1:3201/api/browse?dir=assets/models/hunyuan" | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.parse(s).entries.filter(e=>e.type==='dir').map(e=>e.name).join(',')))"
# 4. Folder model count equals the real count on disk. EXPECTED: two equal numbers (206 206 today)
curl -s "127.0.0.1:3201/api/browse?dir=assets/models/hunyuan/comfyui-output" | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.parse(s).entries.filter(e=>e.type==='file'&&['.glb','.gltf','.fbx','.obj','.blend'].includes(e.ext)&&!/_0000\d+_?$/.test(e.name.replace(/\.[^.]+$/,''))).length))"; ls /z/ComfyUI-Hunyuan/output | grep -Ei '\.(glb|gltf|fbx|obj|blend)$' | sed -E 's/\.[^.]+$//' | grep -Evc '_0000[0-9]+_?$'
# 5. The asset scanner terminates and keeps the same set. EXPECTED: "count 36 same true" (restores the index afterwards)
cd /z/Development/lumina && cp indexes/asset_index.json /tmp/ai.bak && node -e "const o=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const n=require('./scanners/asset_scanner.js').scan();const k=a=>a.assets.map(x=>x.path||x.id).sort().join('|');console.log('count',n.assetCount,'same',k(o)===k(n))" "$(cygpath -w /tmp/ai.bak)" && cp /tmp/ai.bak indexes/asset_index.json
```

**`indexes/asset_index.json` / `shared_assets/catalog.json` in git:** my runs did cause those modifications.

- My first measurement pass hit `POST /api/assets/rebuild-3d-index` and `POST /api/assets/rebuild-catalog` on 3201. Both rewrite those files.
- The asset_index diff was 74 lines of regenerated `indexedAt` timestamps and similar fields; catalog.json changed by one line, its generated timestamp. The asset set was the same.
- I had backed both files up and restored them byte-for-byte straight afterwards. `git status --short indexes shared_assets` is now empty.
- If anything shows up again, it comes from the live app's rebuild buttons, and the content would be correct (same 36 assets).

## How to verify

Run in Git Bash. The commands never touch port 3001.

```bash
cd /z/Development/lumina
# 0. Syntax. EXPECTED: no output, exit 0
node --check server.js && node --check server/routes/audio.js && node --check scanners/asset_scanner.js && node --check server/lib/settings.js && node --check scanners/project_scanner.js

# 1. Legacy sync path removed. EXPECTED: 0
grep -c "execSync\|function getGames\|discoverGameArt" server.js

# 2. Start a probe instance on 3201 (background). EXPECTED: log line "running at http://localhost:3201"
(LUMINA_PORT=3201 LUMINA_LAG_DEBUG=1 node server.js > /tmp/l3201.log 2>&1 &); sleep 10; grep "running at" /tmp/l3201.log

# 3. /api/games still served by the async scanner. EXPECTED: a number >= 30, then a time under 0.05 s
curl -s 127.0.0.1:3201/api/games | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.parse(s).length))"
curl -s -o /dev/null -w "%{time_total}\n" 127.0.0.1:3201/api/games

# 4. Big browse does not block. EXPECTED: first line 2004 (or the current entry count), second line "maxBlockMs":0
curl -s 127.0.0.1:3201/__lag?reset=1 >/dev/null; curl -s "127.0.0.1:3201/api/browse?dir=assets/models/hunyuan/comfyui-output" | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.parse(s).entries.length))"; sleep 0.3; curl -s 127.0.0.1:3201/__lag | grep -o '"maxBlockMs":[0-9]*'

# 5. No blocks across a 60 s rescan. EXPECTED after ~70 s: "maxBlockMs":0
curl -s 127.0.0.1:3201/__lag?reset=1 >/dev/null; sleep 70; curl -s 127.0.0.1:3201/__lag | grep -o '"maxBlockMs":[0-9]*'

# 6. Browse error paths unchanged. EXPECTED: 404 then 403
curl -s -o /dev/null -w "%{http_code}\n" "127.0.0.1:3201/api/browse?dir=does/not/exist"; curl -s -o /dev/null -w "%{http_code}\n" "127.0.0.1:3201/api/browse?dir=../.."

# 7. Probe is off by default. EXPECTED: 404 (served by the static handler, not the probe) -- run against any instance started WITHOUT LUMINA_LAG_DEBUG
#    e.g. (LUMINA_PORT=3202 node server.js >/dev/null 2>&1 &); sleep 8; curl -s -o /dev/null -w "%{http_code}\n" 127.0.0.1:3202/__lag

# 8. LUMINA_SETTINGS keeps data/ untouched. EXPECTED: identical md5 lines before/after, and /tmp/alt/projects-seen.json exists
mkdir -p /tmp/alt/games/g1 && echo '{"title":"G1"}' > /tmp/alt/games/g1/game.config.json && node -e "require('fs').writeFileSync(process.argv[1], JSON.stringify({roots:[{path:process.argv[2],depth:1,kind:'game'}],devices:[]}))" "$(cygpath -w /tmp/alt/s.json)" "$(cygpath -w /tmp/alt/games)"
md5sum data/lumina.settings.json data/projects-seen.json
(LUMINA_PORT=3203 LUMINA_GAMES_DIR="$(cygpath -w /tmp/alt/games)" LUMINA_SETTINGS="$(cygpath -w /tmp/alt/s.json)" node server.js >/dev/null 2>&1 &); sleep 8
curl -s 127.0.0.1:3203/api/games | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log('games',JSON.parse(s).length))"   # EXPECTED: games 1
md5sum data/lumina.settings.json data/projects-seen.json; ls /tmp/alt/projects-seen.json

# 9. Clean up: stop ONLY the test instances (3201-3203)
powershell -NoProfile -Command '3201,3202,3203 | % { Get-NetTCPConnection -LocalPort $_ -State Listen -EA SilentlyContinue | % { Stop-Process -Id $_.OwningProcess -Force } }'; rm -rf /tmp/alt
```

The symlink-loop checks are in the "Symlink loop" section above.

Load-test reproduction: the scripts are in this session's scratchpad (not in the repo), at
`C:\Users\nick\AppData\Local\Temp\claude\26f2e65629a29f46\0ba721b6-0feb-47f8-8bd9-683a88c42180\scratchpad\`:

- `make-portfolio.js <dir> 50` generates the synthetic games.
- `loadtest.js 3201 <gamesDir> <settings.json> 75` runs the test. Expected: `gamesReturned: 50`, `warmMedianMs` under 5, `pingDuringRescan.max` under 50.
- `measure.js 3201` measures each endpoint.
- `bench-browse.js <dir>` compares the old and new browse bodies.

## Not done / risks

- **Startup block of about 90 ms (out of my file scope).** `scanners/claude_usage.js` `init()` and `summary('30d')` parse Claude transcripts on the main thread (61 ms gaps measured in isolation). The first ClaudeMonitor refresh takes about 600 ms async. The owner of `claude_usage.js` should chunk the parsing (yield via `setImmediate`) or move it to a worker.
- **The server is not the main lockup source at the current scale.** The live :3001 instance showed only 72 ms spikes, so multi-second freezes are more likely in the Electron main process (`electron-main.js` capture/IPC) or the renderer (`js/**`). Those are owned by other agents. The `LUMINA_LAG_DEBUG=1` probe also works inside Electron: set the env before `npm start` and watch for `[LAG]` lines.
- Cold-disk behaviour after resume or with Defender scanning was not reproducible here (local NVMe, warm cache). The remaining sync fs calls in the `/api/pipeline/*` and `/api/models/*` handlers (about 1–9 ms today) would be the next ones to convert if they ever show up in `[LAG]` lines.
- `/api/browse` link-loop hiding needs one extra `realpath` per path segment, and only for folders that contain links (negligible).
- `/api/audio` cold scan is slower (97 to 170 ms) because of one `realpath` per directory. It stays async and is cached afterwards.
- My 3201 instances shared `data/claude-usage.json` with the live app through `claude_usage.js`; no OTLP traffic reached 3201. Use `LUMINA_SETTINGS` only for settings and seen-state; usage state still lives in `data/`.
- Added env knobs: `LUMINA_LAG_DEBUG`, `LUMINA_GAMES_DIR`, `LUMINA_SETTINGS`. None is set by default, so default behaviour is unchanged.
