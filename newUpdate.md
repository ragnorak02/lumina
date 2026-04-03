# Hunyuan Asset Pipeline — Implementation Checklist

**Status**: Not started
**Created**: 2026-03-16

---

## Pre-requisite: Folder Migration (manual, one-time)

- [ ] Create `assets/models/dev/hunyuan/`
- [ ] Create `assets/models/prod/`
- [ ] Copy all files from `assets/models/hunyuan/dev/*` → `assets/models/dev/hunyuan/`
- [ ] Remove old `assets/models/hunyuan/dev/` directory
- [ ] Remove old `assets/models/hunyuan/prod/` directory
- [ ] Remove old `assets/models/hunyuan/` directory (should be empty after above)

**Commands:**
```bash
cd Z:/Development/lumina
mkdir -p assets/models/dev/hunyuan
mkdir -p assets/models/prod
cp assets/models/hunyuan/dev/* assets/models/dev/hunyuan/
rm -rf assets/models/hunyuan/dev assets/models/hunyuan/prod
rmdir assets/models/hunyuan
```

---

## Step 1: Create `scripts/pipeline_intake.js` (~300 lines)

- [ ] Constants: COMFYUI_OUTPUT, DEV_DIR, PROD_DIR, PIPELINE_INDEX
- [ ] `intake({ dryRun })` — scan ComfyUI output (root + `3D/`), copy new `.glb` + `.glb.png` to dev, create `asset.meta.json` sidecars
- [ ] `buildPipelineIndex()` — scan dev + prod, read meta files, write `indexes/pipeline_index.json`
- [ ] `approveAsset(assetId)` — copy dev asset to `prod/<assetName>/`, update meta status
- [ ] `rejectAsset(assetId)` — update meta status to "rejected"
- [ ] `updateStatus(assetId, newStatus)` — change status field
- [ ] CLI: `--execute`, `--rebuild`, `--status` flags
- [ ] ComfyUI output path: `Z:\ComfyUI-Hunyuan\output` (root + `3D/` subfolder)

## Step 2: Add Server Endpoints to `server.js` (~80 lines added)

Insert after line ~1057 (after `/api/assets/rebuild-3d-index`), add `require('./scripts/pipeline_intake.js')` at top.

- [ ] `POST /api/pipeline/intake` — run intake from ComfyUI → dev
- [ ] `GET /api/pipeline/assets` — return pipeline_index.json
- [ ] `POST /api/pipeline/rebuild` — rebuild pipeline index
- [ ] `POST /api/pipeline/approve` — `{ assetId }` → copy dev→prod
- [ ] `POST /api/pipeline/reject` — `{ assetId }` → mark rejected
- [ ] `POST /api/pipeline/update-status` — `{ assetId, status }` → update

## Step 3: Update `scanners/asset_scanner.js` (~2 lines)

- [ ] Remove `'assets/models/hunyuan'` from `SCAN_DIRS` array (line 24) — pipeline index handles those now

## Step 4: Rewrite `js/hunyuan-tab.js` (~500 lines changed)

### 4a: New State & API Functions
- [ ] `pipelineAssets`, `pipelineFilter`, `pipelineView` state vars
- [ ] `animMixer`, `animActions`, `animClips`, `animPlaying` animation state
- [ ] API: `loadPipelineAssets()`, `triggerIntake()`, `pipelineApprove(id)`, `pipelineReject(id)`, `pipelineUpdateStatus(id, status)`, `pipelineRebuild()`

### 4b: Left Pane — Pipeline Browser (replaces folder tree)
- [ ] Filter pills: All | New | Review | Approved | Rejected
- [ ] DEV section with asset list (thumbnail, name, status badge, size)
- [ ] PROD section with approved assets
- [ ] Status badge colors: New=#3b82f6, Review=#f59e0b, Approved=#22c55e, Rejected=#ef4444

### 4c: Right Pane — Enhanced Detail Panel
- [ ] Pipeline status section (badge, source, category, dates)
- [ ] Texture info section
- [ ] Animation info section (clip count, names, rig type)
- [ ] Actions: Approve (green), Reject (red), Mark for Review (amber), Reveal, Copy Path, Rebuild

### 4d: Animation Timeline Bar (center pane, below viewer)
- [ ] Play/Pause/Stop/Clip select/Loop toggle
- [ ] Disabled when no animation clips
- [ ] Three.js AnimationMixer on model load, mixer.update(delta) in animate loop

### 4e: Toolbar Updates
- [ ] "Intake from ComfyUI" button (primary gold)
- [ ] "Rebuild Pipeline" button
- [ ] Keep search (filters pipeline assets)
- [ ] Remove "Refresh Tree"

### 4f: Init Flow
- [ ] Load pipeline assets from index instead of folder tree auto-expand

### 4g: New CSS Classes
- [ ] `.hy-status-badge`, `.hy-filter-pills`, `.hy-pipeline-section`, `.hy-pipeline-item`, `.hy-anim-bar`, `.hy-anim-btn`

---

## Verification Checklist

- [ ] `assets/models/dev/hunyuan/` has all GLBs (was ~36 files + previews)
- [ ] `assets/models/prod/` exists empty
- [ ] Old `assets/models/hunyuan/` dirs removed
- [ ] `node scripts/pipeline_intake.js` — dry-run works
- [ ] `node scripts/pipeline_intake.js --execute` — copies ~30+ GLBs from ComfyUI
- [ ] `node scripts/pipeline_intake.js --rebuild` — produces `indexes/pipeline_index.json`
- [ ] `GET http://localhost:3001/api/pipeline/assets` — returns index
- [ ] `POST http://localhost:3001/api/pipeline/intake` — triggers intake
- [ ] `POST http://localhost:3001/api/pipeline/approve` with `{"assetId":"bear"}` — copies to prod
- [ ] Hunyuan tab shows dev/prod split, filter pills, pipeline actions
- [ ] 3D preview still works with status badge + approve/reject buttons
- [ ] Animation bar shows (disabled if no clips in loaded GLB)
- [ ] Approve flow: asset appears in prod section, original stays in dev

---

## Key Reference Info

- ComfyUI output: `Z:\ComfyUI-Hunyuan\output` (20 root GLBs, 23 in `3D/` subfolder)
- Approval mode: **Copy** (copy to prod, keep in dev)
- Pipeline index format: `indexes/pipeline_index.json` (version 2)
- Asset meta sidecar: `asset.meta.json` per GLB
- server.js: 1362 lines, endpoints go after line ~1057
- hunyuan-tab.js: 1000 lines, full rewrite
- asset_scanner.js: line 24, remove `'assets/models/hunyuan'` from SCAN_DIRS
