# LUMINA — Studio Operating System

Purpose:
Lumina is the unified launcher and development command center for all studio games.
It aggregates structured JSON data from each game and presents a controller-first dashboard.

It does NOT parse markdown for metrics.
It reads JSON only.

---

## Mandatory Verification

Claude must run the implementation-verification skill before reporting completion of any task involving code changes, scene changes, UI changes, or system modifications.

Verification must include:

• scene node checks  
• script existence  
• signal connections  
• runtime interaction confirmation  

---

# Phase 1 — Core Launcher Foundation

## Project Structure
- [x] Launcher boots without errors
- [x] Root game directory auto-detected
- [x] Game folders auto-scanned
- [x] Non-game folders ignored safely

## JSON Parsing
- [x] game.config.json parsed per game
- [x] project_status.json parsed per game
- [x] tests/test_results.json parsed if exists
- [x] Missing file detection implemented
- [x] Non-compliance warning state implemented

---

# Phase 2 — Dashboard Table System

## Table Layout
- [x] All games displayed in single unified table
- [x] Columns toggleable on/off
- [x] Sorting implemented (Phase, Completion %, Last Update)
- [x] Filtering implemented (Phase, Engine, Health)

## Required Columns
- [x] Game Name
- [x] Engine
- [x] Macro Phase
- [x] Subphase
- [x] Completion %
- [x] Current Goal
- [x] Current Task
- [x] Work Mode
- [x] Last Code Update (minute precision)
- [x] Last Gameplay Update
- [x] Last Art Update
- [x] Last Git Commit
- [x] Last Test Run
- [x] Test Status Indicator

---

# Phase 3 — File Viewer System

## Modal Viewer
- [x] Open CLAUDE.md in preview modal
- [x] Open project_status.json (pretty printed)
- [x] Open game.config.json
- [x] Open test_results.json
- [x] Markdown rendered properly
- [x] JSON formatted and colorized

## Safety
- [x] Files open in read-only mode
- [x] Download button explicit (never auto-download)
- [x] Missing file icon shown with tooltip

---

# Phase 4 — Controller Integration

## Navigation
- [x] Full Xbox controller navigation
- [x] A = Launch Game
- [x] Y = View Info
- [x] LB/RB = Switch Tabs
- [x] D-pad & Stick navigation
- [x] Visible controller hint bar

---

# Phase 5 — Git & Automation Awareness

## Status Indicators
- [x] project_status.json timestamps displayed correctly
- [x] Test health color coded:
    - [x] Green = Pass
    - [x] Orange = Warning
    - [x] Red = Fail
    - [x] Grey = Not Run
- [x] Non-compliant repo flagged visually

## Automation Contract
- [x] Enforce presence of required JSON keys
- [x] Highlight stale repos (no update in X days)
- [x] Highlight failing tests

Lumina MUST NOT:
- Modify CLAUDE.md automatically
- Rewrite game files silently
- Parse markdown for metrics

---

# Phase 6 — UI Identity & Branding

## Branding
- [x] Replace all references with LUMINA branding
- [x] Window title updated
- [x] Splash screen updated
- [x] Overlay header updated

## Visual Style
- [x] Light theme by default + dark toggle (css/lumina-theme.css tokens; replaced the dark tactical theme, 2026-11)
- [x] Crystal logo (brand/lumina-logo-*.png from luminaLogo.png) + Claude icon on every Claude action
- [x] Clear information density
- [x] Minimal animation
- [x] Clean typography

---

# Phase 7 — Stability & Scalability

- [x] Handles 1–50 game folders efficiently (async cached scanner, warm /api/games ~1 ms)
- [x] JSON parsing resilient to missing keys
- [x] Error states gracefully handled (loading/empty/error states in every tab)
- [x] No blocking UI during scans (scans run async; /api/claude/agents stays <5 ms during rescans)
- [x] Test large-scale portfolio load (50 synthetic games: cold 1.28 s, warm 1.1 ms; docs/fix-reports/lockups.md)

---

# Phase 8 — Shared Asset Pipeline

## Asset Infrastructure
- [x] shared_assets/ directory with 3d/2d/audio/textures folders
- [x] asset.meta.json schema per asset
- [x] catalog.json auto-generation
- [x] asset_sync.js CLI (sync, rebuild, status, init-asset)
- [x] Server API (GET /api/assets, sync-status, sync, rebuild-catalog)
- [x] /import-assets Claude skill
- [x] "Assets" column in dashboard table

## Named Packages
- [x] shared_assets/packages.json definition file
- [x] Package-based sync resolution in asset_sync.js
- [x] GET /api/assets/packages endpoint
- [x] POST /api/games/:gameId/packages endpoint
- [x] sharedAssetPackages field in game API response
- [x] Dashboard expand row "Shared Assets" section (5th column)
- [x] Package management modal (toggle per-game subscriptions)
- [x] Package Matrix toolbar view (games x packages grid)
- [x] Backward compatible with pool-based sync

---

# Phase 9 — Electron Desktop App

## Native Application
- [x] Electron wrapper (electron-main.js)
- [x] Dark title bar matching LUMINA theme
- [x] lumina-crystal.ico as window/taskbar icon
- [x] Auto-hidden menu bar (Alt to show)
- [x] F12 DevTools, Ctrl+R reload, Ctrl+/-/0 zoom
- [x] External links open in default browser
- [x] Server starts inside Electron process
- [x] `npm start` launches native app
- [x] `npm run server` / `npm run dev` for browser-only mode
- [x] launch_dashboard.bat updated to launch Electron

## Packaging
- [ ] electron-builder config for .exe installer
- [ ] Auto-update support
- [ ] System tray integration

---

# Phase 10 — Hunyuan 3D Asset Browser

## Folder Tree Browser
- [x] GET /api/browse endpoint (lazy directory listing)
- [x] Collapsible folder tree in left pane
- [x] Auto-expands assets/models/hunyuan on init
- [x] File type icons (models=cyan, images=purple)
- [x] Model count badges per folder
- [x] Search/filter tree
- [x] Path traversal security (restricted to project root)

## 3D Model Viewer
- [x] Three.js GLTFLoader (r137 CDN)
- [x] OrbitControls (drag rotate, scroll zoom, shift+drag pan)
- [x] Auto-fit camera to model bounding box
- [x] Ambient + 2x directional lighting
- [x] Grid helper (toggleable)
- [x] Image preview for .png/.jpg files

## View Options
- [x] Show Textures toggle (strips/restores texture maps)
- [x] Wireframe overlay toggle
- [x] Show Grid toggle
- [x] Auto-Rotate toggle (turntable)
- [x] Clay / Matcap toggle (neutral material for form evaluation)
- [x] Options apply in-place without reloading model

## Asset Approval Workflow
- [x] POST /api/assets/approve endpoint
- [x] Approve single model → copies to shared_assets/3d/
- [x] Approve all models in directory (batch)
- [x] Preview image (.glb.png) copied alongside model
- [x] Toast notifications for approval feedback
- [x] POST /api/open-path endpoint (reveal in Explorer)

## Generation Controls (Stubs)
- [x] Generate Model button (single file)
- [x] Generate Models button (folder)
- [x] Wire up to Hunyuan API (Generate buttons → POST /api/pipeline/generate)
- [x] Batch generation queue (approved folder / multi-select)
- [x] Generation progress tracking (ComfyUI queue pill)

---

# Phase 11 — Audio Asset Browser

## Audio Tab
- [x] 3-pane layout (list, player, detail)
- [x] Audio file listing with search and filters
- [x] Category filtering (Music/SFX/Ambient/UI)
- [x] Format filtering
- [x] Waveform visualization
- [x] Transport controls (play/pause/stop)
- [x] Volume and loop controls
- [x] Real files via GET /api/audio (shared_assets + games), real playback and decoded waveforms

---

# Phase 12 — Claude Sessions Monitor

## Claude Tab
- [x] Session list with status badges
- [x] Token usage display
- [x] Context bar visualization
- [x] Session detail panel
- [x] Summary strip (Active Sessions, Total Tokens, Pending Input, Completed Today)

---

# Phase 13 — UI Overhaul & Workspace (2026-11)

- [x] Shared front-end core (js/core/lumina-core.js) + shell (js/core/shell.js) with tab lifecycle (init/onShow/onHide)
- [x] Two-row header: energy bars (Claude plan, ChatGPT, ComfyUI), Claude · Lumina / Claude · Hunyuan buttons, theme toggle
- [x] Games tab: KPIs, Workspace dock, Batocera card, cards/table views, detail drawer
- [x] Project discovery across Z:\Development (GET /api/projects, /p/:id static apps) — games, apps, tools, devices
- [x] Batocera (Raspberry Pi) device card: SSH + Claude-session status, reboot/shutdown, reload games
- [x] Claude usage: status line (scripts/claude-statusline.js) + OTLP receiver → per-session cost & per-model breakdown
- [x] Server hardening: localhost-only bind, safe launches (server/lib/launch.js), path containment
- [x] Claude Count: match sessions to processes by status-line session_id + CLAUDE_PID (docs/fix-reports/claude-sessions.md)

## Character pipeline (2026-11-13; report: docs/pipeline-report-2026-11-13.md)
- [x] Numbered Hunyuan runs per model (rebuild keeps old runs), ComfyUI job queue + collector, no folder links
- [x] Approve into versioned master library (shared_assets/3d/<category>/<id>/ + asset.meta.json + catalog)
- [x] Assign models to games (package per game) + sync with in-sync / update-available / locally-modified status
- [x] Pipeline › Models board (runs, 3D viewer, all actions)
- [x] Migrate existing concepts/models (38 models, 61 runs, --include-comfy; docs/fix-reports/pipeline-migration-executed.json)
- [ ] First real ComfyUI generate through the new flow

## Fix list (reported 2026-11-13; done — see docs/fix-report-2026-11-13.md)
- [x] Screenshot button (header, top right) never works. Cause: html2canvas 1.4.1 throws "unsupported color function" on modern CSS (color-mix). Each click also freezes the page ~0.7 s and leaves a hidden full-page copy (iframe) behind. Plan: capture natively in Electron (webContents.capturePage via IPC); browser fallback only.
- [x] Lumina locks up. Prime suspect: the screenshot leak above (memory grows with every click). Re-check after that fix. Second suspect: the server runs inside the Electron main process, so any slow synchronous server work (e.g. the 60 s sync GAME_FOLDERS rescan in server.js) freezes the window.
- [x] Theme orb: merge the day and night looks into one design (details to be agreed with Nick).

---

# Non-Negotiable Rules

- Dashboard reads JSON only.
- project_status.json is single source of truth.
- CLAUDE.md is human/AI guidance only.
- Timestamps are minute precision ISO8601.
- Git hooks handle timestamp automation.
- The dashboard HTML file is `lumina dashboard.html` — there is no other dashboard HTML file.
- Package definitions live in `shared_assets/packages.json`.
- The Electron entry point is `electron-main.js`.
- `npm start` launches the Electron app; `npm run server` for browser-only.
- The server binds to 127.0.0.1 only. Every process launch goes through `server/lib/launch.js`; every user-supplied path through `resolveInside`.
- Tab modules use `Lumina.*` helpers, theme tokens only (no hardcoded colors), and `Lumina.hotkeys` / `Lumina.poll` (never global key handlers or free-running timers).
- New server endpoints go in `server/routes/*.js`. Machine paths/devices/project overrides live in `data/lumina.settings.json`.

---

# Current Focus

Current Goal: Phase 13 — UI overhaul polish
Current Task: Character pipeline (concept → Hunyuan runs → review → approve → games), see plan
Next Milestone: Phase 9 packaging (installer, tray)