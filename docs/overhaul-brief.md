# LUMINA overhaul — shared brief for Wave 2 agents

You are one of seven agents working **in parallel in the same working tree** (`Z:\Development\lumina`, branch `ui-overhaul`). Read this whole file before starting.

## Hard rules
1. **Only edit the files your task owns** (listed in your prompt). Everything else is read-only for you — other agents are editing it right now.
   Shared, read-only for every agent: `css/lumina-theme.css`, `js/core/lumina-core.js`, `js/core/shell.js`, `lumina dashboard.html`, `server.js`, `server/lib/*`, `docs/overhaul-brief.md`.
   If you need something in a shared file, **don't edit it** — list the exact change under "Requests for integration" in your final report.
2. **No git writes.** Don't commit, stash, checkout, reset or add. (Read-only git like `git diff`, `git log`, `git show HEAD~3:path` is fine — old versions of removed files, e.g. `git show 18422b2:js/studio.js`, are useful references.)
3. Run your test server only on **your own port**: `LUMINA_PORT=<port> node server.js` (Bash, `run_in_background`). Stop it when done (`powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort <port> -State Listen | % { Stop-Process -Id $_.OwningProcess -Force }"`). Never use port 3001 (the user's real instance).
4. Never touch the user's `~/.claude/settings.json`, the Raspberry Pi (no SSH commands that change anything — status/read-only probes only), or files inside other project folders under `Z:\Development`.
5. Don't download or install packages. No new npm deps. Plain browser JS (no build step, no modules), Node built-ins only on the server.
6. Lumina reads JSON only for metrics — never parse markdown for numbers (CLAUDE.md rule).

## The look (approved by the user)
- Reference markup of the approved mockup: `docs/overhaul-mockup-reference.html` (a Design-canvas component: read its inline styles and the `renderVals()` data to see layouts — header, KPI row, Workspace dock, Batocera card, game cards/table, Claude Count panels with cost breakdown, cost-by-project/model cards).
- **Use only tokens & components from `css/lumina-theme.css`** — no hardcoded hex colors in tab CSS/JS (exceptions: the Claude spark color comes from `var(--claude)`; data colors from `--c-*`). Light is default; everything must look right in dark too (`<html data-theme="dark">`).
- Components to reuse: `.l-card/.l-card-head/.l-card-title/.l-card-body`, `.l-kpis/.l-kpi`, `.l-btn` (+ `primary ghost danger claude sm`), `.l-icon-btn`, `.l-claude-btn`, `.l-seg`, `.l-chip`, `.l-pill` (+ `ok warn bad accent claude`), `.l-dot`, `.l-progress`, `.l-barlist`, `.l-input/.l-select/.l-search/.l-textarea/.l-field/.l-check`, `.l-table-wrap/.l-table`, `.l-empty`, `.l-skeleton`, `.l-label`.
- Type: Inter; card titles 18px/800 uppercase; KPI numbers 40px/700 tabular; body 14–15px. **Nothing smaller than 12px.** Touch targets ≥ 32px (40px preferred).
- Each tab's styles live in **`css/tabs/<tab>.css`** (already linked from the dashboard). Remove injected `<style>` blocks from JS and move them there, prefixed by the tab container (`#mode-<id>`).
- Every Claude-related button/label uses `Lumina.icon('claude')`.
- Every async view needs loading (skeleton), empty and error states.

## Front-end core you must use (`js/core/lumina-core.js`, global `Lumina`)
- `Lumina.esc(v)` (escapes `& < > " '`) — delete your file's own escape helper.
- `Lumina.fmt.{bytes,tokens,usd,pct,time,date,dateTime,relTime,duration}`
- `Lumina.icon(name, size, {color})` — names: claude, play, more, terminal, code, folder, refresh, close, search, camera, sun, moon, gear, grid, power, chat, nodes, gamepad, chevron, external, pin, focus, trash, plus, check, edit, eye, music, phone, cube, board, pipeline.
- `Lumina.api(path, {method, body, silent, errorPrefix})` → Promise of JSON; throws `Error(message)` (`err.status`); shows an error toast unless `silent`.
- `Lumina.toast(msg, 'ok'|'warn'|'bad'|'info', {action:{label,onClick}, duration})`
- `Lumina.modal({title, body(html|node), actions:[{label, kind, onClick}], wide, onClose})` → `{el, body, close}`; `Lumina.confirm(text, {okLabel, danger})` → Promise<bool>. Esc/backdrop close is built in.
- `Lumina.menu(anchorEl, [{label, icon, onClick, danger, disabled}, '-'])`
- `Lumina.sse.on('agents-updated' | 'agent-log-line' | ..., fn)` — the ONE shared EventSource to `/api/claude/events`; `Lumina.sse.onStatus(fn)` gives `'connecting'|'live'|'offline'`. Never open your own EventSource.
- `Lumina.store.games(force)` / `Lumina.store.projects(force)` — shared cached fetches of `/api/games` and `/api/projects`.
- `Lumina.loadThree()` → Promise<THREE> (r137 + GLTFLoader + OrbitControls, loaded once).
- `Lumina.tabs.current()`, `Lumina.tabs.show(id)`, `Lumina.tabs.setBadge(id, n)`, `Lumina.tabs.onChange(fn)`.
- `Lumina.hotkeys.bind(tabId, fn(e), {allowTyping})` — fires only while that tab is visible, no modal is open, and (by default) the user isn't typing. **All keyboard shortcuts must go through this.**
- `Lumina.poll(tabId, fn, ms)` → stop(); pauses while the tab or window is hidden. **All polling must go through this** (or SSE).
- `Lumina.launch.claude(target, btn)`; `Lumina.launch.project(id, action, btn, body)`; `Lumina.busy(btn, promise)`.
- `Lumina.theme.get()/onChange(fn)/token('--accent')` (for canvas/WebGL colors).
- Gamepad: `document.addEventListener('lumina:pad', e => e.detail.button /* A B X Y up down left right start back */)` — act only when `e.detail.tab` is your tab. LB/RB tab switching is handled by core.

## Tab module contract (see `js/core/shell.js`)
Each tab is a global object (`GamesTab`, `PipelineTab`, `ClaudeTab`, `HunyuanTab`, `AudioTab`, `KanbanTab`, `MobileTab`):
- `init(container)` — called once, the first time the tab is shown. Render into `container` (`#mode-<id>`). Don't auto-run anything at script load.
- `onShow(container)` — every time it becomes visible: resume work, refresh stale data.
- `onHide()` — every time it's hidden: stop render loops, timers, listeners that shouldn't run in the background.
Containers `#mode-claude, #mode-pipeline, #mode-hunyuan, #mode-audio, #mode-kanban` have class `flush` (no padding) — add your own padding (14px 16px) if you want cards on the page background. `#mode-games` and `#mode-mobile` already have 14px/16px padding and `gap:14px` flex column.

## Server route modules
New endpoints go in `server/routes/<name>.js` (auto-loaded, before built-in routes):
```js
module.exports = {
  init(ctx) { /* optional: start watchers/pollers once */ },
  async handle(req, res, url, ctx) { /* return true if you answered */ }
};
// ctx: { BASE_DIR, GAMES_DIR, PORT, HOST, MIME, settings (Settings: get(), update(), updateProject(id, patch), resolvePath()),
//        launch (server/lib/launch.js), resolveInside, jsonResponse(res, code, data), readBody, readJsonBody,
//        claudeMonitor (getAgents() etc.), taskManager }
```
Use `ctx.launch.*` for every process start (`openClaude, openTerminal, runInTerminal, openVSCode, openInExplorer, openUrl, openSsh, sshExec`) and `ctx.resolveInside` for every user-supplied path. No `fs.*Sync` in request paths for anything that walks directories (use `fs.promises` + caching).

## API contracts between agents
Build against these exact shapes. If an endpoint you consume isn't there yet (404), show a graceful "not available yet" state — the other agent is building it.

**A1 — projects & devices** (`server/routes/projects.js`, `scanners/project_scanner.js`, `server/routes/devices.js`)
- `GET /api/projects` → `{ scannedAt, projects: [Project] }`
  `Project = { id, name, path, category: 'game'|'app'|'device'|'tool'|'asset'|'docs', type, typeLabel, entry, run: { kind: 'npm'|'electron'|'static'|'godot'|'html'|null, command, url, port } , canRun, pinned, hidden, isNew, duplicateOf, lastModified, git: { branch, lastCommitAt, lastCommitMsg } | null, icon, color, initials, description }`
- `POST /api/projects/:id/{run|stop|claude|vscode|terminal|folder|open-url}` → `{ ok: true, ... }` (errors `{ error }`)
- `POST /api/projects/:id/settings` body `{ pinned?, hidden?, name?, icon?, color?, run?, url? }` (null removes) → updated Project
- `GET /api/projects/:id/status` → `{ running, pid, portOpen, url }`
- `GET /p/:id/<path>` serves static web projects (entry file) from their folder.
- `GET /api/games` → **identical shape to today** (baseline: `C:\Users\nick\AppData\Local\Temp\claude\26f2e65629a29f46\0ba721b6-0feb-47f8-8bd9-683a88c42180\scratchpad\games-baseline.json`), same ids, but async + cached.
- `GET /api/devices/batocera/status` → `{ state: 'ok'|'warn'|'off', ssh: bool, claudeSession: bool, claudeSince, playing: { name, system } | null, library: { games, systems } | null, model: 'Raspberry Pi Zero 2 W', os: 'Batocera 43.1', checkedAt }` (`ok` = SSH reachable AND a Claude session is open in `Z:\Development\RaspberryPi`; `warn` = only one; `off` = neither)
- `POST /api/devices/batocera/{reboot|shutdown|ssh|reload-games|claude|folder}`

**A7 — usage & cost** (`server/routes/usage.js`, `scanners/claude_usage.js`, `scripts/claude-statusline.js`)
- `GET /api/usage` → `{ claude: { fiveHour: { usedPct, resetsAt }, sevenDay: { usedPct, resetsAt }, updatedAt } | {}, chatgpt: { connected: false, url }, comfyui: { online, queueRunning, queuePending, vramFree, vramTotal, device } }` (`resetsAt` ISO string)
- `GET /api/usage/claude/sessions` → `{ sessions: [{ sessionId, cwd, project, model, costUsd, durationMs, linesAdded, linesRemoved, contextPct, estimated, updatedAt, models: [{ model, input, output, cacheWrite, cacheRead, costUsd }] }] }`
- `GET /api/usage/claude/summary?range=today|7d|30d` → `{ range, costUsd, tokens, sessions, byProject: [{ project, costUsd }], byModel: [{ model, costUsd, input, output, cacheWrite, cacheRead }] }`
- `POST /otlp/v1/metrics` (OTLP http/json receiver for Claude Code telemetry)
- Session ids match `sessionId` in Claude Count agents where possible (A7 also exposes `cwd` so A3 can join by cwd + time).

**A5 — audio** (`server/routes/audio.js`)
- `GET /api/audio` → `{ files: [{ id, name, path, root, category: 'music'|'sfx'|'ambient'|'ui'|'other', format, size, mtime, usedIn: [gameId] }], scannedAt }`; `GET /api/audio/file?id=` streams with Range support.

## Verification you must do before reporting
- `node --check` every JS file you touched.
- Start your server on your port; `curl` your endpoints.
- Browser check (Claude in Chrome tools — create **your own** tab with `tabs_create_mcp`, never touch other tabs, close yours at the end): load `http://127.0.0.1:<port>/lumina%20dashboard.html#<tab>`, check **light and dark** (`Lumina.theme.set('dark')` in the page), read console errors, exercise the main interactions. Keep screenshots few and small (`scale: 0.5`).
- Final report: what you changed (files), what works (verified how), what doesn't / not verified, and **Requests for integration** (exact changes needed in shared files).
