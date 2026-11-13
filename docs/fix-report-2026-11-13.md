# Lumina fix report — 2026-11-13

Supervisor summary of the fix list in CLAUDE.md (Phase 13 → "Fix list"). Each fix has a detailed agent report with copy-paste verification commands and expected output. **Reviewer: run the "How to verify" blocks in each linked report and tick the table below.**

Rules for the reviewer:
- Run commands in Git Bash from `Z:\Development\lumina`.
- Use only test ports 3191–3299. **Never stop anything on port 3001** (the user's live Lumina) and never close Claude Code terminals.
- Do not run rebuild endpoints (`/api/assets/rebuild-*`) — they rewrite tracked index files.
- Report each check as PASS / FAIL with the actual output.

| # | Fix | Commit | Detailed report | Reviewer result |
|---|-----|--------|-----------------|-----------------|
| 1 | Screenshot button | `247ff3d` | this file, section 1 | |
| 2 | Lockups / blocking server work + 50-game load test + symlink loop | `7736daa` | `docs/fix-reports/lockups.md` | |
| 3 | Merged day/night theme orb | `8d42b2f` | `docs/fix-reports/theme-orb.md` | |
| 4 | Claude Count session matching | `6ab5534` | `docs/fix-reports/claude-sessions.md` | |
| 5 | Symlink loop removed on disk | (no commit — filesystem) | this file, section 5 | |

Other commits in the same session (UI tweaks requested directly by the user, no separate report): `5d7ef49` header status removed + darker theme, `6cb35c1` search bar fills header, `cb626b4` light mode uses dark header/Games card colours.

---

## 1. Screenshot button

**Problem.** The header camera button used html2canvas 1.4.1, which throws `Attempting to parse an unsupported color function "color"` on the theme's `color-mix()` colours. Every click failed, froze the page ~0.7 s, and left a hidden full-page `<iframe>` behind (3 clicks → 3 leaked iframes, measured).

**Fix.**
- `electron-main.js`: new IPC handler `lumina:capture-window` → `webContents.capturePage()` → `clipboard.writeImage()`; returns `{ok,width,height}`.
- `electron-preload.js`: exposes `luminaShell.captureWindow()`.
- `js/core/shell.js`: `screenshot()` uses `captureWindow()` in the desktop app; in a plain browser it captures the tab via `getDisplayMedia` (browser asks permission) or shows a hint (Win+Shift+S).
- `js/html2canvas.min.js` deleted.
- Also: Electron window background colours updated to the current theme (`#1b2130` dark / `#b3bcd6` light).

**How to verify.**
```bash
cd /z/Development/lumina
# a) html2canvas fully gone. EXPECTED: 0 and "No such file"
grep -rc "window.html2canvas" js/core/shell.js; ls js/html2canvas.min.js
# b) IPC + preload wired. EXPECTED: one line each
grep -n "lumina:capture-window" electron-main.js; grep -n "captureWindow" electron-preload.js
# c) Syntax. EXPECTED: no output
node --check electron-main.js && node --check electron-preload.js && node --check js/core/shell.js
```
d) Live (needs the desktop app, test port): start `LUMINA_PORT=3192 ./node_modules/.bin/electron.cmd . --remote-debugging-port=9333` in the background, wait ~10 s, then in the page console (or via CDP) run `await window.luminaShell.captureWindow()`.
EXPECTED: `{ok:true, width:>1000, height:>600}` in well under 1 s; `document.querySelectorAll('iframe').length` unchanged; clicking the camera button shows toast "Screenshot copied (W×H)"; clipboard contains an image of that size. Supervisor result on 2026-11-13: `{"ok":true,"width":2379,"height":1385}`, 35 ms, clipboard image 2379×1385. Stop it afterwards: `powershell -NoProfile -Command 'Get-NetTCPConnection -LocalPort 3192 -State Listen -EA SilentlyContinue | % { Stop-Process -Id $_.OwningProcess -Force }'`

## 2. Lockups — summary (details in `docs/fix-reports/lockups.md`)
- Measured every endpoint with an event-loop probe (`LUMINA_LAG_DEBUG=1` → `/__lag`). Only `/api/browse` on the 2004-entry ComfyUI folder blocked >50 ms (68 ms) → made async, now 0 ms.
- 60 s game-folder rescan made async with an overlap guard. Dead legacy `getGames()` + `execSync('git log')` removed (route was shadowed by `server/routes/projects.js`).
- 50-game synthetic portfolio: cold `/api/games` 1.28 s, warm 1.1 ms, max block 24.5 ms.
- **Conclusion:** the Node server does not explain multi-second freezes at today's size. Main suspect was the screenshot leak (fixed in #1). Remaining known stall: ~90 ms once at startup in `scanners/claude_usage.js` (transcript parsing) — open item.
- Supervisor re-check on 2026-11-13: syntax OK, legacy count 0, `/api/games` 36 games, browse of `comfyui-output` 2004 entries with `maxBlockMs: 0`, `../..` → 403.

## 3. Theme orb — summary (details in `docs/fix-reports/theme-orb.md`)
One orb split diagonally: day half (sky + sun) and night half (starry sky + yellow crescent). The active mode sits upper-left and larger; click / Enter / Space spins it 180°. Same 54 px size; header stays one row (72.2 px both themes). Not yet checked in the Electron app or with OS reduced-motion turned on (steps in the report).

## 4. Claude Count sessions — summary (details in `docs/fix-reports/claude-sessions.md`)
Sessions are now matched by the status-line file (`data/claude-status/<session_id>.json`, which now includes `claudePid` from `CLAUDE_PID`), falling back to the old heuristic only within the process's own folder. Non-session processes (Chrome native host, Explorer button, the statusline script) are filtered out; matching is re-done every poll; idle after 10 min quiet. Test script: `node scripts/test-claude-monitor.js` → EXPECTED last line `17 passed, 0 failed` (supervisor re-run: 17 passed).
Before/after on live data: old code listed 8 entries for 3 real sessions; new code lists exactly 3.

## 5. Symlink loop on disk
**Problem.** Two links pointed at each other, making the Hunyuan tree nest forever (`comfyui-output/3D/hunyuan/comfyui-output/3D/...`):
- `Z:\Development\lumina\assets\models\hunyuan\comfyui-output` → junction → `Z:\ComfyUI-Hunyuan\output` (kept)
- `Z:\ComfyUI-Hunyuan\output\3D\hunyuan` → symlink → `Z:\Development\lumina\assets\models\hunyuan` (**deleted with the user's approval**; `rmdir` removes only the link)

Lumina also now hides any link that points back onto the browsed path (#2), so a future loop can't nest.

**How to verify.**
```bash
# EXPECTED: "False" (link gone), then "comfyui-output, dev, prod" and a dev file count of 30 (targets intact)
powershell -NoProfile -Command "Test-Path 'Z:\ComfyUI-Hunyuan\output\3D\hunyuan'; (Get-ChildItem 'Z:\Development\lumina\assets\models\hunyuan' -Force).Name -join ', '; (Get-ChildItem 'Z:\Development\lumina\assets\models\hunyuan\dev').Count"
```
Note: the ComfyUI "WORKING FLOW" workflow still saves with prefix `3D/hunyuan/dev/Hy3D`; ComfyUI will now create a real folder under its own `output/3D/hunyuan/dev`. The proper pipeline replacement is planned separately (character pipeline plan).

## Open items
- `scanners/claude_usage.js` ~90 ms startup stall (split work or move off main thread).
- Theme orb: confirm in Electron + reduced motion.
- Claude sessions: two real sessions in the same folder only tested with synthetic data.
