# Pipeline P4: migration and test harness (2026-11-13)

## Summary
- **`scripts/fake-comfyui.js`**: a fake ComfyUI server built to the contract's "Fake ComfyUI" section, using built-in Node `http` only and bound to 127.0.0.1.
  - Endpoints: `POST /upload/image` (multipart), `POST /prompt`, `GET /queue`, `GET /history/:id`, `GET /history`, `GET /view` and `GET /system_stats`. `POST /interrupt` is a no-op.
  - Output subfolder and filename come from the queued workflow: node 32 `inputs.string` (falling back to node 44 `filename_prefix`), and node 46 `filename_prefix`.
  - `/view` serves a hand-built GLB: glTF 2.0, one triangle, 496 bytes, chunks 4-byte aligned. It serves a 1×1 PNG with valid CRCs for png/jpg/webp, and returns 404 for anything else.
  - `--fail` makes history return `status_str:'error'` with an `execution_error` message.
  - Ports 3001 and 8189 are refused. `--quiet` turns off the per-request stdout log.
  - It is also usable as a module: `createFakeComfy({delay, fail, quiet})` returns an `http.Server`.
- **`scripts/test-fake-comfyui.js`**: a self-test that starts the fake as a child process.
  - It runs: upload → queue → `/queue` shows it running → history is `{}` before the delay → success → output names derived from the prefixes.
  - It then downloads the GLB and checks magic, version 2, header length equal to file length, JSON/BIN chunk types and alignment, and that the JSON parses. It also checks the PNG signature and the 1×1 IHDR.
  - Finally it runs a second pass with `--fail`.
  - Result: **16 passed, 0 failed**.
- **`scripts/migrate-pipeline-runs.js`**: dry run by default. Options: `--execute`, `--pipeline-dir`, `--comfy-output` (`none` disables it), `--report`, `--include-comfy` (opt-in, see below) and `--quiet`.
  - **Copy only.** Files are copied with `COPYFILE_EXCL` and JSON is written with flag `wx`, so nothing is ever overwritten. Nothing is moved or deleted.
  - The ComfyUI folder is only listed, and read only when `--include-comfy` is given.
  - It refuses to run if the pipeline dir is inside the ComfyUI output folder.
- **Migration test.** The dry run against the real `pipeline/` is saved as `docs/fix-reports/pipeline-migration-dryrun.json`. A full copy of `pipeline/` was made in my scratchpad and `--execute` was run on it twice: once in default mode and once with `--include-comfy`.
  - Both times, the execute report was identical to the dry run (summary, assets, orphans, warnings, skipped).
  - All 243 original files were byte-identical afterwards (sha256).
  - Only the expected files were added: 117 in default mode, 203 with `--include-comfy`.
  - Every `asset.json` and `run.json` was valid, and every GLB header was OK.
  - A re-run on the migrated copy skipped everything with 0 warnings (idempotent).
  - The `ls -l` hash of the ComfyUI output listing was unchanged.
  - Both temp copies were deleted. The real `pipeline/` has 0 `asset.json` files and 0 `runs/` dirs.

## Files
- `Z:\Development\lumina\scripts\fake-comfyui.js`
- `Z:\Development\lumina\scripts\test-fake-comfyui.js`
- `Z:\Development\lumina\scripts\migrate-pipeline-runs.js`
- `Z:\Development\lumina\docs\fix-reports\pipeline-migration-dryrun.json`
- `Z:\Development\lumina\docs\fix-reports\pipeline-p4-migration.md` (this file)

## Dry-run numbers (real pipeline/, default mode)
| | |
|---|---|
| Assets | **38**: 34 folders + 4 loose images (`koboldMale2`, `princess1`, `teacherFemale2`, `yuna`) |
| With runs | 19 (1 run each) |
| Waiting (no GLB in folder) | 19 |
| Runs | **19** |
| ComfyUI output root GLBs | 423 |
| Matched to an asset | 122 (by name `<id>[_N]` or by tracker link) |
| Orphans | **301**, of which 145 are not `_00001_` intermediates |
| Skipped | 0 |
| Warnings | **19** (all "waiting", each saying how many matching ComfyUI GLBs exist) |
| Starred | `princess1` (from `princess1.glb`), `teacherFemale2` (from `teacherFemale4.glb`, tracker-linked) |

With `--include-comfy` (tested on a copy, not the default), all 38 assets get runs and there are **61 runs** with 0 warnings.

Noteworthy cases:
- **`_1` naming.** Six folders hold only `<name>_1.glb`, with no `<name>.glb`: `koboldKing1`, `koboldKing2`, and `koboldQueen1`, `koboldQueen2`, `koboldQueen3` and `koboldQueen5`. Each becomes run-001. No folder has more than one GLB, so there are no multi-run assets in default mode.
- **Previews.** Only `goblinMale2`, `pirateFemale1` and `pirateMale1` have `.glb.png` previews in their folders.
- **Runs that exist only in ComfyUI output.**
  - `tracker.json` links several ComfyUI GLBs to a concept through `conceptImage`, even though the names differ. For example, `wizardFemale1` has `wizardFemale6.glb` and `wizardFemale9.glb`, and `koboldGuardMale1` has `koboldguardMale4.glb` and `koboldguardMale6.glb` (note the lower-case g).
  - Further examples: `pirateMale1` is linked to `pirateMale10.glb`, which is `targetGame` projectRagnorak with stage `raw`. `teacherFemale2` is linked to `teacherFemale4.glb`.
  - The default mode lists these under `comfyMatches` and does not import them. `--include-comfy` imports them as additional runs, ordered by mtime.
- **ComfyUI duplicates.**
  - **Folder copies:** 19 matched ComfyUI `<name>.glb` files are byte-identical to the folder copy (`sameAsFolderGlb`).
  - **Intermediates:** ComfyUI also writes `<name>_00001_.glb`, which is a smaller untextured mesh (about 360 KB). These are flagged `intermediate` and never imported.
- **Starred models among the orphans.** `banditFemale1.glb`, `guardMale1.glb` and `soldierMale1.glb` are starred but have no concept folder. `rancherFemale.glb` (polish flag) is also an orphan.
- **Tracker data.**
  - Stage is mostly `converting`: the tracker never advanced those models. It is carried over literally as `asset.json.stage`.
  - Tracker category `uncategorized` falls back to `characters`, so approvals do not land in `3d/uncategorized`.
  - The tracker's second-precision timestamps are normalised to minute precision.

Fields written beyond the contract (informational, so other agents can ignore them):
- `asset.json`: `stage`, `targetGame`, `flags.polish`, `note: "waiting"` and `migratedFrom{kind, concept, trackerIds, starredFrom, migratedAt}`.
- `run.json`: `starred` and `migratedFrom{path, preview, source, trackerId, sizeBytes, migratedAt}`. In migrated runs, `promptId`, `seeds` and `comfyPrefix` are `null`.
- History events from the tracker map as follows: queued or converting → `generate`; raw → `done`; anything else → `migrate`. A final `migrate` event is appended.

## How to verify (Git Bash, temp dirs only)
```bash
cd /z/Development/lumina

# 1. Fake ComfyUI self-test (uses port 8299)
node scripts/test-fake-comfyui.js
# EXPECTED last line: 16 passed, 0 failed

# 2. Dry run against the real pipeline (writes nothing except the report)
node scripts/migrate-pipeline-runs.js --quiet --report "$TEMP/dry.json"
# EXPECTED:
#     assets:   38 (19 with runs, 19 waiting, 4 from loose images)
#     runs:     19
#     orphans:  301 of 423 ComfyUI GLBs (145 excluding _00001_ intermediates; 122 matched an asset)
#     skipped:  0
#     warnings: 19
find pipeline -name asset.json | wc -l
# EXPECTED: 0

# 3. Execute against a temp copy
T="$TEMP/lumina-pipeline-copy"; rm -rf "$T"; cp -a pipeline "$T"
node scripts/migrate-pipeline-runs.js --quiet --execute --pipeline-dir "$T" --report "$TEMP/exec.json" | grep -E "runs:|Executed"
# EXPECTED:  runs:     19   /   Executed: 38 asset(s) written.

diff -rq pipeline "$T" | grep -c differ
# EXPECTED: 0   (no original file changed)
comm -13 <(cd pipeline && find . -type f | sort) <(cd "$T" && find . -type f | sort) | wc -l
# EXPECTED: 117 (files added)
comm -13 <(cd pipeline && find . -type f | sort) <(cd "$T" && find . -type f | sort) | grep -vE '/(asset\.json|concept\.png|run\.json|model\.glb|model\.glb\.png)$' | wc -l
# EXPECTED: 0   (nothing but asset.json, concept.png, runs/*)
node -e "const s=f=>{const r=require(f);return JSON.stringify([r.summary,r.assets,r.orphans,r.warnings,r.skipped])};console.log(s(process.argv[1])===s(process.argv[2]))" "$TEMP/dry.json" "$TEMP/exec.json"
# EXPECTED: true  (execute matches dry run; a dry run of the copy before executing gives the same)

# 4. Idempotency
node scripts/migrate-pipeline-runs.js --quiet --pipeline-dir "$T" | grep -E "assets:|skipped:|warnings:"
# EXPECTED: assets: 0 ... / skipped: 42 / warnings: 0

# 5. Clean up
rm -rf "$T" "$TEMP/dry.json" "$TEMP/exec.json"
```
Optional: to check `--include-comfy`, run it on a fresh copy. It should report `runs: 61`, add 203 files, and leave 0 originals changed.

## Not done / risks
- **`--include-comfy` is opt-in.** The task said ComfyUI GLBs are listed and not imported. Without it, 19 assets show as "waiting" even though 42 matching textured GLBs exist in ComfyUI output. The user should decide whether to run it with `--include-comfy`.
- **Tracker-link matching** relies on `conceptImage`'s basename, so a concept image renamed later would not match. Name matching is case-sensitive, so `koboldguardMale3` only matched through the tracker.
- **Orphans:** the 301 orphans are only listed; nothing is imported. Only the ComfyUI output root is scanned, not `output/3D/`.
- **Moving runs:** the fake and the migration do not touch `assets/models/hunyuan/{dev,prod}` or the `comfyui-output` junction.
- **Execute is not atomic per asset.** If a copy fails midway, a folder can be left partly migrated without `asset.json`. A re-run continues the run numbering and warns, but it would not overwrite any file.
- **Not run:** `--execute` was never run on the real `pipeline/`. Nothing was committed.
