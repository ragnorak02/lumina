# Claude Count → Main merge (plan, 2026-11-14)

Agreed with Nick on 2026-11-14. Items are numbered as agreed; agent letters show who builds what.

## Rules every agent follows
- Read `CLAUDE.md` (Non-Negotiable Rules) first. Theme tokens only, no hardcoded colours. `Lumina.*` helpers,
  `Lumina.poll` / `Lumina.hotkeys` only (no free-running timers, no global key handlers).
- New server endpoints go in `server/routes/*.js`; every user-supplied path through `resolveInside`;
  every process launch through `server/lib/launch.js`. Server binds 127.0.0.1 only.
- Only edit the files your section owns. If you must touch another file, keep it to the lines named here
  and say so in your report.
- Do not commit. Report: files changed, what works, what you could not verify, and anything left over.
- Plain wording in UI text (short sentences, no jargon).

## File layout after Step 0
| File | What it holds | Owner |
|---|---|---|
| `js/claude/ct-core.js` | `window.CT`: shared helpers (states, model names, ANSI, transcript entry HTML) + `CT.data` store (agents, usage sessions, plan, cost summaries; events; polling) | Step 0 (others may add, not change) |
| `js/claude/ct-summary.js` | `CT.Summary.mount(el)` — KPI row (any number of instances) | D, then F |
| `js/claude/ct-costs.js` | `CT.Costs.mount(el)` — cost by project / model | F |
| `js/claude/ct-insights.js` | `CT.Insights.render(el, data)` + `CT.Insights.load(sid, window)` | G (A supplies data) |
| `js/claude/ct-panels.js` | `CT.Panels` — session panels, layout, chat/CLI/insights views, send/exit | E (then B in Wave 3) |
| `js/claude/ct-history.js` | `CT.History` — Current/History view (created by G) | G |
| `js/claude-tab.js` | Claude Count tab: toolbar, chips, new-session, lifecycle, mount points | E (toolbar); G only mounts into the slots left for it |
| `css/tabs/claude.css` | toolbar, panels, messages, CLI, picker | E |
| `css/tabs/ct-shared.css` | KPI row, costs, insights (unscoped, usable on any tab) | D/F/G (separate sections) |

## Wave 1 (parallel)
**A — Session data, server (Opus).** New `server/routes/claude-history.js` (+ libs in `server/lib/`):
- `GET /api/claude/history?project=&limit=&before=` — past sessions from `~/.claude/projects/*/*.jsonl`:
  id, project name, cwd, title (custom title / summary entry / first user prompt), firstAt, lastAt, branch,
  size, cost, tokens, models, last assistant message (trimmed), handoff line if present ("To pick up…").
  Incremental + cached (files are big: read head and tail, not whole files, except where cost needs it — reuse
  `scanners/claude_usage.js` cost data where possible).
- `GET /api/claude/history/:sid/transcript?limit=` — entries in the same shape as `/api/claude/agents/:pid/logs`.
- Fix item 10: `/api/claude/agents/:pid/logs` returns nothing for some live sessions (e.g. resumed
  projectRagnorak session, 23 h, $132 → "No messages yet"). Find why in `scripts/claude-monitor.js` and fix;
  fallback to reading the transcript by session id.
- Saved insights (item 9): `data/session-insights/<project>/<sid>.json` (gitignored). Save on a timer while a
  session runs (server-side, cheap, only when changed) and when it ends. `GET /api/claude/insights-store`
  (count, bytes), `GET /api/claude/insights-store/:sid`, `DELETE /api/claude/insights-store/:sid`,
  `DELETE /api/claude/insights-store` (all), `POST /api/claude/insights-store/open` (reveal folder).
- Git "what changed" (item 9): `GET /api/claude/changes?cwd=&from=&to=` and `?project=&range=` — commits in the
  window, files grouped into areas (UI, 3D models, animation, battle/combat, gameplay code, docs/.md, tests,
  config/data, other) by path + extension rules kept in one table; per area: files, lines added/removed, %.
  Include the per-session result in the saved insights file.
- Per-session cost rows for a project over a range (for item 6 segments): extend
  `/api/usage/claude/sessions` or add `?project=` so the UI gets [{sessionId, title, cost, tokens, durationMs,
  firstAt, lastAt, models}].

**C — Header usage (Sonnet).** `js/core/shell.js` (usage part only), shell styles in `css/lumina-theme.css`,
the usage group in `lumina dashboard.html`. Items 3–4: narrower group (header must not wrap at 1920 px with
all groups); Claude label "5h X% used · week Y% used" with reset times; click opens a Claude Usage popover
like claude.ai's usage page (Current session + resets, This week + resets, bars). Do not touch the TABS array.

**D — Main page (Sonnet).** Items 1–2: rename tab label `Games` → `Main` in `js/core/shell.js` TABS array (that
line only; keep id `games` so links/hash keep working). Mount `CT.Summary` at the top of the Games tab
(`js/tabs/games-tab.js`, above `.gm-strip`), styles in `css/tabs/ct-shared.css`. Polling for the summary on
Main via `CT.data.start('games')`.

## Wave 2 (parallel, after Wave 1 is merged)
**E — Panel layout (Opus).** Items 11–15: remove Live pill + spacer; remove Terminal and Expand(focus) buttons
from panel headers; layout buttons List / Grid / Auto (List = stacked, full width); Grid: drag to move,
corner grip to resize, free by default, Snap toggle in the layout group snaps to grid; Auto resets every panel
to default size, 2 per row; no empty columns. Sizes/positions saved per pid in localStorage (try/catch).
Leave the CLI view as transcript, but keep a clean slot for a live terminal (Wave 3).

**F — Cost breakdown (Sonnet; segments Opus).** Item 5: costs leave the bottom of the page; the summary row
gets an expand button that opens Cost by project / Cost by model + range switch directly below, pushing
content down. Same component on Main and Claude Count. Item 6: click a project → its bar splits into one
segment per session (from A's endpoint); hover = grow + glow + popup (title, date, cost, tokens, duration,
model); click = open that session's detail (G's `CT.History.open(sid)`).

**G — History UI (Sonnet).** Items 7–9 UI: Current / History toggle in the toolbar slot; History list
(title, project, date, branch, duration, cost, tokens, model, last message / handoff line; filter by project,
search); session detail = transcript (Chat/CLI rendering from `CT`), Insights (rehydrated from the saved JSON,
same look as live), What changed (area % bars), Resume button (opens a terminal running
`claude --resume <sid>` in the session's folder via an A-provided endpoint). Saved insights button: count +
size, Open folder, Clear all (confirm); per-session delete.

## Wave 3
**B — Live terminal (Opus; continue Agent E if its context is fresh and small, else fresh Opus).**
node-pty + xterm.js (pinned versions, rebuilt for Electron 33). CLI tab becomes a live terminal for sessions
Lumina runs. "Move into Lumina" (end the external process after confirm, then `claude --resume <sid>` in a
pty), "Pop out" (reverse), New session can start inside Lumina. If node-pty cannot be built, stop and report.

## Final (Opus, main session)
Merge, run the implementation-verification checks (scripts exist, wiring, runtime checks in the running app),
fix, report to Nick. No commits without his OK.
