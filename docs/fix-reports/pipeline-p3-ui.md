# Pipeline P3 — Models board UI (2026-11-13)

## Summary
New **Pipeline › Models** sub-view (4th segment after Inbox / Concept Review / Generated), built against `docs/pipeline-contract.md`.

- **Board**: columns Generating (queued + generating) · Review · Approved · Rejected. Cards show the concept thumbnail, a strip of up to 6 run thumbnails (chosen run outlined green, failed red, in-flight dashed), a status pill, the run count, the library version, the category and game chips. Starred models sort first, then most recently updated. Search covers id, name, category, games and variantOf, and there is a category filter. The board has loading (skeleton), empty ("New from concept" call to action) and error (Retry) states, and each column has its own empty state.
- **Detail drawer** (over the board, inside the tab):
  - The concept image sits next to a three.js r137 viewer (`Lumina.loadThree`, GLTFLoader + OrbitControls, theme-coloured background and grid). One renderer is reused. It draws only while the drawer is open and the sub-view is visible. The model is disposed when the drawer closes, and the GL context is freed (`forceContextLoss`) when the sub-view or tab is hidden.
  - The run switcher shows each run's id, status, faces and relative time. Run info shows faces, queued and finished times, duration, seeds and the error text for failed runs.
  - The viewer overlay covers four cases: queued/generating, failed, no model, and load error.
- **Actions**: Approve this run (category + name modal, warns when it replaces vN) · Rebuild… (menu: NPC 20k / Player 85k / Custom…) · Choose · Delete run (`Lumina.confirm`, moves the run to trash) · Reject (note) / Restore (also offered as Undo on the toast) · Make variant (new id, validated against `/^[A-Za-z0-9_-]{1,64}$/` and duplicates) · Rename (pencil) / Star (☆ or S) · Games… · Sync to games · Open folder (`POST /api/open-path`) · Copy path.
  - **Games…** lists `/api/pipeline/library/games` as checkboxes. "Review changes" calls `POST …/games {dryRun:true}` and shows the package list plus each `game.config.json` before/after. **Save** then calls `POST …/games {games}`. Back returns to the checklist.
  - **Sync to games** starts with a dry-run summary (`execute:false`). Execute syncs the games that are not modified with `force:false`. A **Force** checkbox appears only when an assigned game is `locally-modified`, and it adds a separate `force:true` call for those games only.
- **Per-game status table** comes from `GET /api/pipeline/models/:id/games`. Its states are Not synced / In sync / Update available / Locally modified. A History list shows the last 12 events.
- **New from concept**: a picker grid of `GET /api/pipeline/concepts?folder=approved` (the same endpoint Concept Review uses), with an id auto-filled from the filename, an optional name and a face preset. It calls `POST /api/pipeline/models`, then opens the new model.
- **Live updates**:
  - `Lumina.sse.on('pipeline-updated')` refreshes only the affected asset. While the sub-view is hidden it marks the board dirty instead.
  - `/api/pipeline/jobs` is polled with `Lumina.poll(tab, …, 5000)`, started only while the sub-view is visible and something is queued or generating. It stops when nothing is pending and on hide.
  - A "N jobs running" pill sits in the toolbar.
- **Keyboard** (routed through the Pipeline tab's single `Lumina.hotkeys` binding → `ModelsBoard.handleKey`):
  - Arrows move between cards (Up/Down within a column, Left/Right across columns). Enter or Space opens a card, and Esc closes the drawer and returns focus to the card.
  - In the drawer, ← → switch runs and S stars.
  - On the board, `/` focuses search and N opens "New from concept".
- **Concept Review (minimal)**: "Generate 3D" still uses the legacy `/api/pipeline/generate` wrapper, which P1 keeps compatible (verified). Its success toast now has a **View in Models** action. The Generated folder gets a **View in Models** button, and the right-click menu on generated items gets a **View in Models** item that opens that model's detail.
- **Mock**: no mock code or fixture data is in the repo. During development a scratch mock transport (outside the repo) was injected through the test-only hook `ModelsBoard._setTransport(fn)`. That hook is inert unless something calls it, and nothing in the app does.

## Files changed
- `js/tabs/models-board.js` (new): `window.ModelsBoard` with `init(host)`, `onShow()`, `onHide()`, `refresh()`, `handleKey(e)`, `open(id)`, `_setTransport(fn)` (test hook).
- `css/tabs/models.css` (new): theme tokens only, no hex or rgb values. Modal styles are unscoped `.mb-*` because `Lumina.modal` renders in `<body>`.
- `js/pipeline-tab.js`: 4th sub-view `models`. Aliases are `board` and `model`, the deep link is `#pipeline/models`, it has keyboard hints, it is included in Refresh, and it gets init/onShow/onHide lifecycle and key routing. Also adds `PipelineTab.showModel(id)`.
- `js/concept-reviewer.js`: "View in Models" button, context-menu item and toast action (+10 lines).
- `lumina dashboard.html`: one `<link href="css/tabs/models.css">` and one `<script src="js/tabs/models-board.js">`.

## Screenshots
In `C:\Users\nick\AppData\Local\Temp\claude-chrome-screenshots-1iY6XD\`:
- `screenshot-1794592880963-3.jpg`: board, light, mock data (all four columns, run strips, game chip, jobs pill).
- `screenshot-1794592885829-4.jpg`: detail drawer, light, with the concept, the 3D viewer showing a real GLB, the run switcher, a failed run and the actions.
- `screenshot-1794592977835-5.jpg`: Games… dry-run plan (packages + `game.config.json` before/after).
- `screenshot-1794592989183-6.jpg`: Sync dry run with the Force option (locally-modified game only).
- `screenshot-1794593051410-7.jpg`: New from concept picker.
- `screenshot-1794593080330-8.jpg`: detail drawer, dark theme.
- `screenshot-1794593090626-9.jpg`: board, dark theme.
- `screenshot-1794593230162-10.jpg`: real backend, a run generating (fake ComfyUI), opened with the keyboard (→ then Enter).
- `screenshot-1794593242085-11.jpg`: real backend, the same drawer after the collector finished; the viewer shows the fake triangle GLB, and the card moved to Review on its own.

## How to verify
### Setup (never touch port 3001 or the real pipeline/ or shared_assets/)
1. Make a scratch env. Use any temp dir `$S`:
   - Copy `pipeline/workflows`, `pipeline/tracker.json` and `pipeline/model-flags.json` into `$S/pipeline/`.
   - Copy two or three PNGs from `pipeline/concepts/approved/` into `$S/pipeline/concepts/approved/`, using the same filenames (see "Not done / risks" for why).
   - Copy `shared_assets` to `$S/shared_assets`.
   - Create `$S/games/scratchGame/game.config.json` with `"sharedAssets": {"enabled": true, "pools": [], "packages": []}`, plus a `project_status.json`.
   - Make `$S/data`.
   - Write a copy of `data/lumina.settings.json` to `$S/settings.json` with `comfyui.url = "http://127.0.0.1:8303"`, `comfyui.dir = "$S/comfy"` and `devices = []`.
2. `node scripts/fake-comfyui.js --port 8303 --delay 8000`
3. `LUMINA_PORT=3213 LUMINA_SETTINGS=$S/settings.json LUMINA_PIPELINE_DIR=$S/pipeline LUMINA_DATA_DIR=$S/data LUMINA_SHARED_ASSETS_DIR=$S/shared_assets LUMINA_GAMES_DIR=$S/games node server.js`
4. Open `http://127.0.0.1:3213/lumina%20dashboard.html?x=1#pipeline/models`. The `?x=1` forces a real reload; a hash-only navigation keeps old JS.

### Browser checks (run in DevTools; each lists the EXPECTED result)
```js
// 1. Sub-view wiring
[document.querySelectorAll('.pl-bar [data-sub]').length, !document.querySelector('#pl-models-container').hidden, typeof ModelsBoard.handleKey]
// EXPECTED: [4, true, "function"]

// 2. Empty board (fresh env)
document.querySelector('#mb-board').innerText.includes('No models yet')
// EXPECTED: true
```
3. Click **New from concept**, pick a concept that is also in `$S/pipeline/concepts/approved`, set the id to `banditTest`, then click **Create and queue run-001**.
   - EXPECTED: the toast reads "Created banditTest and queued run-001", and the drawer opens with the run-001 pill showing "queued", then "generating".
4. Wait about 15 s without touching anything.
   - EXPECTED: run-001 shows "done", the 3D viewer shows a grey triangle, and the card is in the **Review** column.
```js
[...document.querySelectorAll('.mb-run-btn')].map(b=>b.innerText.replace(/\s+/g,' ')); document.querySelector('.mb-card[data-id=banditTest]').closest('.mb-col').dataset.col
// EXPECTED: "review" (and run-001 "done · 20k · …")
```
5. **Rebuild… → Player — 85,000 faces**.
   - EXPECTED: the toast reads "Queued run-002 for banditTest (85,000 faces)", run-002 is selected, the overlay reads "run-002 is queued…", and run-001 is still listed.
6. Select run-001, click **Approve this run**, then **Approve run-001**.
   - EXPECTED: the toast reads "Approved run-001 → library v1 (…shared_assets\3d\characters\banditTest)", the header shows "library v1", and the card moves to Approved.
7. **Games…**: tick Scratch Game, then **Review changes**.
   - EXPECTED: the dialog lists the package `scratchgame-models` and shows one `game.config.json` diff where before has `"packages": []` and after has `"packages": ["scratchgame-models"]`.
   - Click **Save**. EXPECTED: the toast reads "Games saved for banditTest · 1 game.config.json edit", and the Games table row is "Scratch Game · Yes · Not synced".
8. **Sync to games**.
   - EXPECTED: the dialog says "Dry run — nothing has been copied yet", lists one game, and shows no Force checkbox.
   - Click **Execute**. EXPECTED: "Done.", and after closing the table shows "In sync".
9. Append a byte to `$S/games/scratchGame/assets/models/shared/banditTest/banditTest.glb`, then click **Refresh** in the Games section.
   - EXPECTED: the status is "Locally modified".
   - Click **Sync to games**. EXPECTED: a Force checkbox appears.
   - Click **Execute** without ticking it. EXPECTED: a warning toast "Nothing to sync — every assigned game is locally modified…".
   - Tick Force, then **Execute**. EXPECTED: "Done.", and the table shows "In sync".
10. Select run-002, click **Delete run**, then **Delete run** in the confirm dialog.
    - EXPECTED: the run list contains only run-001, and `$S/pipeline/trash/banditTest/` exists.
11. **Make variant**: type `bad id!`.
    - EXPECTED: the hint reads "Letters, digits, _ and - only (max 64)."
    - Type `banditTest_v`, then **Create variant**. EXPECTED: the drawer shows "variant of banditTest" and the overlay reads "No runs".
12. **Reject** (any note), then **Reject**.
    - EXPECTED: the card is in Rejected, and the actions are only Restore / Open folder / Copy path.
    - Click **Restore**. EXPECTED: the card is back in Review.
13. The ☆ button toggles to ★, and the card shows ★ and sorts first. The pencil opens Rename, and after Save the header shows the new name.
14. Keyboard:
    - Click an empty board area and press →. EXPECTED: the first card is focused.
    - Press Enter. EXPECTED: the drawer opens.
    - Press ← or →. EXPECTED: the selected run changes.
    - Press Esc. EXPECTED: the drawer closes and focus returns to the card.
```js
[document.querySelector('#mb-drawer-wrap').hidden, document.activeElement.classList.contains('mb-card')]
// EXPECTED: [true, true]
```
15. Hide → resources freed, no polling:
```js
document.querySelector('.mb-card').click(); await new Promise(r=>setTimeout(r,1500));
const had = !!document.querySelector('#mb-d-viewer canvas');
document.querySelector('.pl-bar [data-sub=concepts]').click();
[had, !!document.querySelector('#mb-d-viewer canvas')]
// EXPECTED: [true, false]
```
16. Concept Review → Generated folder: the **View in Models** button switches to `#pipeline/models`. Right-clicking a generated item and choosing **View in Models** opens that model's drawer, if the id matches the image basename.
17. Toggle the theme (header orb) with the drawer open. EXPECTED: the viewer background and grid recolour, and all text stays readable.
18. DevTools console: no errors after all of the above.
19. Legacy wrapper:
```
curl -s -X POST -H "Content-Type: application/json" -d '{"modelName":"mermaidGirl","imageFile":"mermaidGirl.png","faceCount":20000}' http://127.0.0.1:3213/api/pipeline/generate
```
EXPECTED: `{"ok":true,"promptId":"…","modelName":"mermaidGirl",…,"assetId":"mermaidGirl","run":"run-001"}`, and the model appears in Generating.

Clean up: stop both processes and delete `$S`.

## Not done / risks
- **Concept listing ignores `LUMINA_PIPELINE_DIR`.** `server.js` still hardcodes `PIPELINE_DIR` for `/api/pipeline/concepts*`, so in a test env "New from concept" lists the *real* `pipeline/concepts/approved/`, while `POST /api/pipeline/models` reads the override dir. Tests need same-named files in both places. In production both are the same folder. This is P1's or server.js's area, not changed here.
- **Open folder** sends `pipeline/concepts/<location>/<id>` relative to the project root. That is correct for the default layout, but with `LUMINA_PIPELINE_DIR` it points at the real repo path. Copy path uses `asset.dir` when the API provides it, which it currently doesn't, so it copies the relative path.
- **Copy path** copies synchronously with `execCommand('copy')` inside the click. `navigator.clipboard` is only a fallback, because it hung waiting for permission under automation.
- **"View in Models" id** from Concept Review comes from `img.subfolder` (not returned by the API today) or the image basename. For new-layout folders (`concept.png`) the drawer won't open directly; the board's search is pre-filled with the guessed id instead.
- **Sync result rendering** is generic: it shows numbers, booleans, short strings and arrays from each per-game result, because the contract only says "per-game results". It works with P2's current shape (`folder`, `skipped`, `actions`, `errors`).
- **Approving while a run is in flight** is allowed, as the contract says approved stays approved during rebuilds.
- Mock data verified the UI end to end in both themes. Real-backend verification covered create → collect → rebuild → approve → games (dry run + save) → sync (dry run, execute, locally-modified + force) → delete run → variant → reject/restore → star, all in a scratch env with the fake ComfyUI on 8303. Real ComfyUI was not used.
