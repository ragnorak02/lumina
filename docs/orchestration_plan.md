# LUMINA Orchestration & Asset Pipeline Plan

**Created:** 2026-03-23
**Last Updated:** 2026-03-23
**Status:** In Progress — Steps 1-2 complete, needs testing

---

## Problem Statement

The current asset production workflow has 4 disconnected stages with manual handoffs:

```
ChatGPT (concept art) → ComfyUI/Hunyuan (2D→3D) → Blender (rig/fix) → Game (import)
```

Every handoff is manual. There is no unified view of where each asset sits in the pipeline.
436 models are planned for projectRagnorak alone. ClaudeCount (session orchestrator) and
Lumina (studio dashboard) are separate apps with no integration.

---

## Part 1 — Asset Pipeline Tracker

### Pipeline Stages

| Stage | Meaning | Where It Happens |
|-------|---------|------------------|
| `concept` | 2D image generated, in output folder | ChatGPT / OpenAI API |
| `curated` | Reviewed and selected for conversion | Lumina concept reviewer |
| `queued` | Moved to pre-render folder, ready for 3D | ComfyUI input folder |
| `converting` | ComfyUI/Hunyuan processing | ComfyUI |
| `raw` | 3D model generated, untouched | Hunyuan output |
| `modeling` | In Blender, geometry work | Blender |
| `rigging` | In Blender, skeleton/weights | Blender |
| `review` | Exported from Blender, needs QA | Lumina viewer |
| `approved` | Production-ready | shared_assets/ |
| `synced` | Delivered to game(s) | Game folders |

### Concept Art Review Stage (Critical)

ChatGPT image generation is not always correct — images need manual verification before
committing to 3D conversion. The pipeline uses a two-folder approach:

**Folder structure:**
```
pipeline/
  concepts/
    output/        ← Raw ChatGPT/API images land here (unreviewed)
    pre-render/    ← Curated images selected for 3D conversion
    rejected/      ← Images that didn't pass review (kept for reference)
```

**Concept Reviewer in Lumina Dashboard:**
- Grid/lightbox view of all images in `pipeline/concepts/output/`
- Thumbnail preview with the prompt/name that generated it
- Click to enlarge for detail inspection
- Keyboard shortcuts: Arrow keys to navigate, Enter to approve, Delete to reject
- Batch select with checkboxes for bulk approve/reject
- "Approve" moves image from `output/` → `pre-render/`, updates tracker to `curated`
- "Reject" moves image to `rejected/` with optional rejection note
- "Regenerate" flag marks the asset for another generation attempt
- Shows count: "14 pending review | 8 curated | 3 rejected"

**Why this matters:**
- Bad concept art = wasted ComfyUI processing time + bad 3D model
- Catching issues at the 2D stage is far cheaper than fixing a 3D model
- Keeps the pre-render folder clean — only verified images go to ComfyUI

### Tracker File: `pipeline/tracker.json`

Single JSON file (asset count <500, matches Lumina's existing JSON architecture).

```json
{
  "schemaVersion": 1,
  "assets": {
    "knight_commander": {
      "id": "knight_commander",
      "name": "Knight Commander",
      "stage": "rigging",
      "priority": 1,
      "targetGame": "projectRagnorak",
      "category": "characters",
      "conceptImage": "pipeline/concepts/pre-render/knight_commander.png",
      "conceptPrompt": "Fantasy knight commander, full plate armor, cape, game asset, clean background",
      "conceptSource": "chatgpt",
      "rejectionNote": null,
      "comfyWorkflow": "workflows/character_standard.json",
      "rawModel": "assets/models/hunyuan/dev/knight_commander.glb",
      "blendFile": "pipeline/blender/knight_commander.blend",
      "exportedModel": "pipeline/export/knight_commander.glb",
      "approvedPath": null,
      "notes": "Needs shoulder armor UV cleanup",
      "history": [
        { "from": "concept", "to": "curated", "at": "2026-03-20T12:00:00Z", "note": "Good pose and detail" },
        { "from": "curated", "to": "queued", "at": "2026-03-20T14:00:00Z" },
        { "from": "queued", "to": "raw", "at": "2026-03-21T09:30:00Z" },
        { "from": "raw", "to": "modeling", "at": "2026-03-22T11:00:00Z" },
        { "from": "modeling", "to": "rigging", "at": "2026-03-23T08:15:00Z" }
      ]
    }
  }
}
```

### New Dashboard Tab: "Pipeline"

Kanban board in Lumina (columns = stages, cards = assets).
- Use SortableJS (3KB, free, open source) for drag-and-drop
- Dragging a card between columns updates tracker.json and logs transition in history
- Filter by priority tier, target game, category
- Summary bar: `12 Concept → 8 Converting → 15 Raw → 6 Modeling → 4 Rigging → 3 Review → 22 Approved`

---

## Part 2 — Intake Automation

### 2A: Concept Art Intake & Curation

**Image sources → `pipeline/concepts/output/`:**
- ChatGPT browser: Use Chrome extension "ChatGPT Images Exporter" to bulk-download
- OpenAI API: GPT Image 1 Mini = $0.005/image ($5 free credits = 1,000 images)
- Manual: Drop any reference image into the output folder

**Lumina watches `pipeline/concepts/output/` (chokidar):**
- Auto-creates tracker entry at `concept` stage for each new image
- Shows notification: "3 new concept images ready for review"

**Concept Review UI (new panel in Pipeline tab):**
- Grid of thumbnails from output/ folder
- Click to enlarge, arrow keys to browse
- Approve → moves to `pipeline/concepts/pre-render/`, tracker updates to `curated`
- Reject → moves to `pipeline/concepts/rejected/`, optional note stored
- Regenerate → flags for re-generation, keeps in output/ with "needs-redo" marker
- Only `curated` images in pre-render/ are eligible for ComfyUI conversion

### 2B: ComfyUI Integration

ComfyUI runs a REST API on localhost:8188:

| Endpoint | Purpose |
|----------|---------|
| `POST /prompt` | Queue a workflow, returns prompt_id |
| `GET /queue` | Current queue status |
| `GET /history/{id}` | Results for completed job |
| `WS ws://127.0.0.1:8188/ws` | Real-time progress events |

**Plan:**
1. Save Hunyuan workflow as API JSON (ComfyUI "Save API Format")
2. Store templates in `pipeline/workflows/`
3. Wire Lumina's "Generate" buttons to `POST /prompt` with concept image input
4. Connect WebSocket for live progress in dashboard
5. On completion, auto-move output to staging, update tracker to `raw`

**Node.js client:** `comfyui-node` (TypeScript SDK, free) or direct REST calls.

### 2C: Blender Handoff

**Launch from Lumina:**
```bash
blender --python-expr "import bpy; bpy.ops.import_scene.gltf(filepath='path/to/model.glb')"
```
- "Open in Blender" button in Hunyuan viewer
- Updates tracker stage to `modeling`

**Auto-export on save:**
- Install free addon: blender-export-on-save (github.com/needleful/blender-export-on-save)
- Every Ctrl+S auto-exports GLB to `pipeline/export/`

**Detection:**
- Lumina watches `pipeline/export/` with chokidar
- New/changed GLB → update tracker, show toast
- Review in Three.js viewer → advance to `review` or send back

---

## Part 3 — ClaudeCount ↔ Lumina Integration

### Activate Existing Integration Hooks

ClaudeCount already has scaffolded integration (formerly "AMARIS", now "LUMINA"):
- `LUMINA_ENABLED` config flag
- `LUMINA_API_URL` config field
- `_notifyLuminaApi()` stub in processMonitor.js
- Full export payload: agents with pid, attentionState, projectGroup, promptInfo, lastOutput, tags

**Steps:**
1. Add `POST /api/agents/update` endpoint to Lumina's server.js
2. Set `LUMINA_ENABLED: true`, `LUMINA_API_URL: 'http://localhost:3001/api/agents/update'`
3. Wire `_notifyLuminaApi()` to POST agent snapshots each tick (every 2s)
4. Extend Lumina's Claude tab to show live agent states

**Result:** Lumina dashboard shows which Claude agents are running, what they're
working on, which are stuck — all in real-time. No external cost.

### ClaudeCount Performance Fixes

| Problem | Fix | Impact |
|---------|-----|--------|
| `_tick()` blocks UI | Async JSONL correlation with `Promise.all` | Smoother with 10+ agents |
| Full JSONL read on bootstrap | Seek to last 200 lines, parse backward | Faster startup |
| No timeout-based state refresh | 5-min re-check for stale states | Catch stuck agents |
| 2000-line terminal buffer | Virtual scroll (render visible rows only) | Less memory/CPU |
| Session correlation races | Persist claimed files to %APPDATA% | Survives restarts |

---

## Part 4 — What NOT to Do

- **Skip Gastown** — $100/hr token cost, orchestrates coding agents not asset pipelines
- **Skip heavy infrastructure** — No Redis, RabbitMQ, databases. JSON files match scale.
- **Skip separate pipeline tools** — No Kitsu/Shotgrid/ftrack. Lumina IS the dashboard.
- **Skip framework migration** — Keep vanilla JS, it's working.
- **Skip Claude Code Agent Teams (for now)** — Revisit for multi-agent coding later.

---

## Part 5 — Execution Order

| Order | What | Why First | Effort |
|-------|------|-----------|--------|
| 1 | Pipeline tracker JSON + kanban tab | Immediate visibility into all assets | Medium |
| 2 | Concept art reviewer (grid preview + approve/reject) | Prevents wasting time converting bad images | Medium |
| 3 | Folder watchers (concepts/output, pre-render, ComfyUI output, Blender export) | Automates stage transitions | Small |
| 4 | ComfyUI API integration (pre-render/ → generation) | Eliminates manual file copying for 2D→3D | Medium |
| 5 | Blender launch + export-on-save addon | Smooth handoff to/from Blender | Small |
| 6 | ClaudeCount LUMINA integration activation | Unified session visibility in Lumina | Small |
| 7 | ClaudeCount performance fixes | Prevents degradation at scale | Medium |
| 8 | OpenAI Images API for concept generation | Optional batch concept art | Small |

---

## Cost Breakdown

| Item | Cost |
|------|------|
| All Lumina extensions | $0 (own code) |
| ClaudeCount fixes | $0 (own code) |
| Blender export-on-save addon | $0 (open source) |
| SortableJS for kanban | $0 (open source) |
| ComfyUI API | $0 (already running locally) |
| ChatGPT Images Exporter extension | $0 (free) |
| OpenAI Images API (optional) | $0.005/image ($5 free credits) |
| **Total** | **$0 to start** |

---

## Architecture Diagram

```
┌──────────────────────────────────────────────────────────────────────┐
│                          LUMINA DASHBOARD                            │
│  ┌──────────┬──────────┬──────────┬──────────┬──────────┐           │
│  │  Studio  │ Pipeline │ Hunyuan  │  Audio   │  Claude  │           │
│  │  (games) │ (kanban) │ (viewer) │ (player) │ (agents) │           │
│  └──────────┴────┬─────┴─────┬────┴──────────┴────┬─────┘           │
│                  │           │                     │                  │
│           tracker.json   Three.js            ClaudeCount             │
│           ▲  ▲  ▲        preview           live agent feed           │
│           │  │  │           ▲                     ▲                   │
│     ┌─────┘  │  └─────┐    │              ┌──────┘                   │
│     │        │        │    │              │                           │
│  concept   ComfyUI  Blender│              │ POST /api/agents         │
│  reviewer  trigger  watcher│              │ (every 2s)               │
│     │        │        │    │              │                           │
└─────┼────────┼────────┼────┼──────────────┼──────────────────────────┘
      │        │        │    │              │
      ▼        ▼        ▼    ▼              ▼
   concepts/ ComfyUI  pipeline/         ClaudeCount
   output/   :8188    export/            (Electron)
      │        ▲        ▲
      │        │        │
   ┌──┴──┐     │     Blender
   │curate│    │    export-on-save
   └──┬──┘     │
      ▼        │
  pre-render/ ─┘
  (verified 2D images → ComfyUI for 3D conversion)

  Flow: ChatGPT → output/ → [review in Lumina] → pre-render/ → ComfyUI → raw 3D
        → Blender → export/ → [review in Lumina] → shared_assets/ → games
```

---

## Existing Infrastructure to Leverage

- `asset.meta.json` schema already has `status` field (raw/reviewed/approved/deprecated)
- `asset_sync.js` tracks 6 sync states per game
- Hunyuan tab has localStorage flags (polish/starred) per model
- ClaudeCount has full AMARIS→LUMINA integration stub (config, export payload, IPC)
- ClaudeCount taskManager.js has task model (queued/in_progress/completed)
- `docs/3d_model_asset_list.md` has 436-item requirements checklist by priority tier

---

## Tools & Libraries Reference

| Tool | Purpose | Link |
|------|---------|------|
| SortableJS | Kanban drag-and-drop | github.com/SortableJS/Sortable |
| chokidar | File system watching | github.com/paulmillr/chokidar |
| comfyui-node | ComfyUI TypeScript SDK | github.com/igorls/comfyui-node |
| blender-export-on-save | Auto GLB export addon | github.com/needleful/blender-export-on-save |
| ChatGPT Images Exporter | Bulk image download | Chrome Web Store |
| OpenAI Images API | Programmatic concept art | platform.openai.com |

---

## Implementation Progress

### Completed (2026-03-23)

**AMARIS → LUMINA rename in ClaudeCount:**
- `src/services/config.js` — `AMARIS_ENABLED` → `LUMINA_ENABLED`, `AMARIS_API_URL` → `LUMINA_API_URL`
- `src/services/exportService.js` — `amaris` payload key → `lumina` (both functions)
- `src/services/processMonitor.js` — `_notifyAmarisApi()` → `_notifyLuminaApi()`, comments/logs
- `docs/AMARIS_INTEGRATION.md` → renamed to `docs/LUMINA_INTEGRATION.md`, all content updated
- Zero AMARIS references remain in ClaudeCount

**Step 1 — Backend foundation (DONE):**
- Created `pipeline/` directory structure:
  - `pipeline/concepts/output/` — raw ChatGPT images land here
  - `pipeline/concepts/pre-render/` — curated images ready for ComfyUI
  - `pipeline/concepts/rejected/` — images that didn't pass review
  - `pipeline/blender/` — .blend working files
  - `pipeline/export/` — Blender auto-exports land here
  - `pipeline/workflows/` — ComfyUI workflow templates
- Created `pipeline/tracker.json` with schema (schemaVersion, stages array, assets object)
- Added `pipeline` to `NON_GAME_DIRS` in server.js
- Added Pipeline CRUD endpoints to server.js:
  - `GET /api/pipeline` — list all assets (optional `?stage=` filter)
  - `GET /api/pipeline/stats` — stage counts
  - `GET /api/pipeline/:id` — single asset detail
  - `POST /api/pipeline` — create asset
  - `PUT /api/pipeline/:id` — update asset / change stage (logs history with timestamps)
  - `DELETE /api/pipeline/:id` — remove asset
- Added Concept Image endpoints to server.js:
  - `GET /api/pipeline/concepts?folder=output|pre-render|rejected` — list images + counts
  - `GET /api/pipeline/concepts/image?folder=X&file=Y` — serve image file
  - `POST /api/pipeline/concepts/approve` — batch move output → pre-render
  - `POST /api/pipeline/concepts/reject` — batch move output → rejected (with optional note)
- Route ordering fix: `:id` regex excludes reserved words (concepts, stats)
- All endpoints tested with curl — CRUD, stage transitions, concept approve/reject all working

**Step 2 — UI (DONE, NEEDS TESTING):**
- Created `js/pipeline-tab.js` — Kanban board:
  - 10-column board (concept → synced) with HTML5 drag-and-drop
  - Summary bar with stage counts and arrows
  - Add Asset modal (id, name, category, priority, target game, prompt)
  - Asset detail modal (editable fields, stage history timeline, delete)
  - Category and target game filter dropdowns
  - "Open Concepts Folder" button
  - Dark LUMINA theme styling
- Created `js/concept-reviewer.js` — Concept Art Reviewer:
  - Thumbnail grid (180px cards, object-fit: cover)
  - Click/Shift-click/Ctrl-click selection
  - Lightbox with arrow key navigation
  - Keyboard shortcuts: Enter=approve, Delete=reject, Escape=close
  - Folder tabs: Pending Review / Curated / Rejected with live counts
  - Batch approve/reject with optional rejection note modal
  - "Open Folder" button per view
  - `window.ConceptReviewer` API (init, show, hide, refresh)
- Modified `lumina dashboard.html`:
  - Added Pipeline tab button (between Studio and Claude)
  - Added `#mode-pipeline` content div
  - Added script tags for both pipeline-tab.js and concept-reviewer.js
  - Added init call in tab initialization
- Pipeline tab has view toggle: "Kanban" | "Concept Review"

### Next Steps (not started)

**Step 3 — Folder watchers (chokidar):**
- Watch `pipeline/concepts/output/` → auto-create tracker entries at `concept` stage
- Watch ComfyUI output dir → auto-update tracker to `raw` stage
- Watch `pipeline/export/` → detect Blender exports, update tracker
- Add chokidar as dependency

**Step 4 — ComfyUI API integration:**
- Save Hunyuan workflow as API JSON template
- Wire "Generate" buttons to `POST http://localhost:8188/prompt`
- WebSocket connection for real-time progress
- On completion, auto-move output to staging, update tracker

**Step 5 — Blender handoff:**
- "Open in Blender" button in Hunyuan viewer
- Install blender-export-on-save addon recommendation
- Auto-detect exports via folder watcher

**Step 6 — ClaudeCount LUMINA integration:**
- Wire `_notifyLuminaApi()` stub to actual HTTP POST
- Add `POST /api/agents/update` endpoint in Lumina server.js
- Extend Claude tab to show live ClaudeCount agent data

**Step 7 — ClaudeCount performance fixes:**
- Async `_tick()` with `Promise.all` for JSONL correlation
- Lazy JSONL loading (last 200 lines)
- Virtual scroll for terminal buffer
- Timeout-based stale state detection
- Persist claimed files to %APPDATA%

**Step 8 — OpenAI Images API (optional):**
- "Generate Concepts" button in Pipeline tab
- GPT Image 1 Mini ($0.005/image, $5 free credits)
- Batch generation with prompt templates

### Testing Checklist (for current build)

To test what's been built, run:
1. `cd Z:\Development\lumina && node server.js`
2. Open `http://localhost:3001/lumina%20dashboard.html`
3. Click the "Pipeline" tab

Test the kanban:
- [ ] Pipeline tab loads and shows 10 empty columns
- [ ] "Add Asset" creates an asset card in the correct column
- [ ] Drag a card between columns → stage updates
- [ ] Click a card → detail modal opens
- [ ] Edit notes/priority in detail modal → saves
- [ ] Delete asset from detail modal
- [ ] Category/game filters work
- [ ] "Open Concepts" button opens Explorer

Test the concept reviewer:
- [ ] Toggle to "Concept Review" view
- [ ] Drop some .png files into `Z:\Development\lumina\pipeline\concepts\output\`
- [ ] Images appear in the grid
- [ ] Click to select, shift-click for range, ctrl-click to toggle
- [ ] Double-click opens lightbox
- [ ] Arrow keys navigate in lightbox
- [ ] Approve moves images to pre-render folder
- [ ] Reject moves images to rejected folder
- [ ] Folder tab counts update after approve/reject
- [ ] "Open Folder" button opens Explorer
