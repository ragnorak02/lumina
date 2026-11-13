# Fix report — Claude Count session matching (Phase 13)

## Summary

Claude Count now uses the status line as the main source for session identity. `scripts/claude-statusline.js` now records the owning `claude.exe` PID, read from the `CLAUDE_PID` environment variable that Claude Code sets. It does this with no process spawning. `scripts/claude-monitor.js` uses that PID to tie each status file to its process, so every `session_id` maps to exactly one process. When a status file has no PID, the monitor matches by folder. The old time-based guess runs only for processes that have no status file yet, and only against transcripts in the process's own folder. Noise processes are no longer listed: the Chrome native host, ClaudeExplorerButton.exe and the statusline `node.exe`. A session whose status file has not changed for 10 minutes is reported as `idle`. The agents payload keeps every old field; the new fields are listed below.

Before the fix, live `/api/claude/agents` on port 3001 showed 8 entries for 3 real sessions:

- The LevelUp process was labelled with projectRagnorak's session `cf7379d0`.
- The Chrome native-host `cmd.exe` held the lumina session `0ba721b6`.
- The real lumina and projectRagnorak terminals had no session.
- ClaudeExplorerButton.exe and two statusline `node.exe` processes appeared as agents.

After the fix, port 3203 shows 3 entries, each with the right session (see Test results).

## Root cause (file:line refer to the original file, HEAD 247ff3d)

1. `scripts/claude-monitor.js:228-233`: `discoverSessions()` kept only the newest transcript per project folder. With two sessions in one folder, the second could never get its own transcript, so it was given another folder's transcript.
2. `scripts/claude-monitor.js:250-287`: `correlateAgentSession()` ignored the process's cwd. It matched transcripts from any project by birth time or last-modified time, which caused the wrong-project labels (LevelUp got projectRagnorak's session).
3. `scripts/claude-monitor.js:92-123`: the process filter accepted anything whose command line contained "claude":
   - `cmd.exe … \.claude\chrome\chrome-native-host.bat`
   - `ClaudeExplorerButton.exe`
   - `node … claude-statusline.js`

   These became agents, and they "claimed" transcripts that belonged to real sessions.
4. `scripts/claude-monitor.js:649-652, 684-710`: a session was matched once, when the process first appeared, and never checked again. A wrong match stuck, and `/clear` or `--resume` (a new session id in the same process) was never picked up. The status-line data in `data/claude-status/` was never used.
5. `scripts/claude-monitor.js:496-498`: `lastActivity` fell back to "now" (`lastSeen`), so sessions with no data looked recently active.

## Changes made

### scripts/claude-statusline.js
- New `procInfo()` saves `proc: { ppid, claudePid, entrypoint }` in each `<session_id>.json`. `claudePid` comes from `process.env.CLAUDE_PID`, which is set in the status-line environment and checked against live files: `0ba721b6` → 4864 (claude.exe) and `cf7379d0` → 7188.
- It only reads environment variables: no spawn and no wmic call. A run takes about 55 ms, and the never-throw paths are unchanged.

### scripts/claude-monitor.js
- **Process filter:** `isSessionProcess()` and `filterSessionProcesses()` are new pure functions. They accept:
  - `claude.exe`
  - `cmd.exe`, `powershell.exe` or `pwsh.exe` that runs `claude` as a command word
  - `node.exe` running the claude-code CLI

  They reject chrome-native-host, the statusline, ClaudeCount, `mcp serve`, `bash.exe` and other `.exe` processes. A launcher keeps its `claude.exe` child as `claudePid`.
- **Transcript discovery:** `discoverSessions()` no longer keeps only one transcript per folder. `correlateAgentSession()` is restricted to the agent's own project slug when its cwd is known.
- **Status-line sessions:** new `parseStatusRecord()` and `readStatusDir()` (mtime-cached, ignores files older than 7 days).
- **Matching:** new `matchAgentsToStatuses()`. It runs in two passes:
  1. Exact match on PID: `proc.claudePid` or `proc.ppid` equals the agent's pid or its `claudePid`. A status written before the process started is ignored, which guards against PID reuse.
  2. Folder match, only for status files that carry no PID. Several processes in one folder are paired by transcript birth time against process start time, and flagged `ambiguous`.

  Each `session_id` is bound at most once.
- **Class changes:**
  - The constructor takes optional `{scan, statusDir, projectsDir}` for tests. `new ClaudeMonitor()` behaves as before.
  - `_tick` now runs `_reconcileStatusline()` every tick, then the heuristic for agents that are still unmatched. It rebinds the transcript watcher when a session id changes (`/clear`, resume). It takes a session away from a heuristic holder once the status line assigns it elsewhere. It skips a tick if the previous one is still running.
  - `_tick` now broadcasts `agents-updated` when a binding or a derived state changes, not only when agents are added or removed.
- **`getAgents()`:**
  - Model and context come from the status line when available.
  - Running, starting, stalled and inactive states become `idle` when both the status file and the transcript have been silent for more than 10 minutes.
  - `lastActivity` is the latest transcript or status time, not "now".
  - An ended process is hidden when a live process owns the same `sessionId`, so there is one panel per session.
  - New fields: `claudePid`, `sessionSource` (`statusline-pid` | `statusline-cwd` | `heuristic` | null), `sessionAmbiguous`, `sessionName`, `modelName`, `statusUpdatedAt`, `statusAgeMs`, `statusStale`.
  - `sessionId` now comes from the binding.
- `module.exports._internals` exposes the pure helpers for tests.

### js/claude-tab.js
- New `sessionTitle(a)` hover text shows the folder, session name, ID, how the session was matched and the last status time. It is used on chips and on the panel path line.
- The panel path line reads `cwd · sessionName`.
- Chips with the same project name get ` · sessionName` (or PID) added.
- The `idle` state shows "No activity for N min/h".
- The KPI idle count includes `idle`.

### scripts/test-claude-monitor.js (new)
Synthetic tests: 17 checks with temp dirs and stubbed process lists. No live processes are touched.

### Not changed
`server/routes/usage.js`, `scanners/claude_usage.js` (they ignore the extra `proc` field) and `css/tabs/claude.css` (the existing ellipsis on `.ct-chip-name` covers longer labels).

## Test results

```
$ node scripts/test-claude-monitor.js
PASS filter: keeps only real sessions (launchers + bare claude.exe), drops noise
PASS filter: launcher remembers its claude.exe child as claudePid
PASS filter: quoted cwd with spaces is parsed
PASS match: two sessions in the same folder bind by pid (status-line CLAUDE_PID)
PASS match: same folder, no pid info -> paired by transcript birth vs process start
PASS match: a status naming another (dead) process is never taken by folder
PASS match: status older than the process start is not bound (pid reuse / old session)
PASS match: one session_id never binds to two processes
PASS parseStatusRecord: reads proc, cwd, context, name
PASS e2e: one panel per live session, noise processes absent
PASS e2e: same-folder sessions get their own session ids + names
PASS e2e: stale status -> attentionState idle, statusStale true, lastActivity not "now"
PASS e2e: no status file -> heuristic fallback, restricted to its own folder
PASS e2e: payload keeps the legacy fields
PASS e2e: /clear (new session id, same process) rebinds the panel
PASS e2e: heuristic binding is upgraded once the status file appears
PASS e2e: resumed session shows once (ended twin hidden)

17 passed, 0 failed
```

Live `/api/claude/agents` on port 3203 (pid | claudePid | name | sessionId | source | status | attention | stale | sessionName):

```
13640 | 1892 | LevelUp | 78677066-… | statusline-cwd | active | idle    | stale=true  | Logging utility module
30772 | 7188 | projectRagnorak | cf7379d0-… | statusline-pid | active | running | stale=false | Xbox controller menu button mapping
14828 | 4864 | lumina | 0ba721b6-… | statusline-pid | active | running | stale=false | lumina-modern-overhaul
```

How these line up with the real `data/claude-status/*.json` files:

- `0ba721b6` (lumina) and `cf7379d0` (projectRagnorak) carry `proc.claudePid` 4864 and 7188, which match their processes.
- `78677066` (LevelUp, last update 03:30) has no `proc`, because that session has not refreshed since the change. It was matched by folder and is correctly shown as idle.
- `a5c71228` (ComfyUI-Hunyuan, process exited) and `c2b6f231` (an older projectRagnorak session) are correctly bound to nothing.

In the Claude tab in Chrome on 3203:

- There are 3 chips, with correct names and costs.
- Hover text reads, for example, "Session: lumina-modern-overhaul / ID: 0ba721b6… / matched by process (status line)".
- The LevelUp panel shows "No activity for 14 h".

Status-line run time: 57, 54 and 55 ms. Bad and empty input both print `Claude` and exit 0.

## How to verify (copy-paste; run from Z:\Development\lumina)

1. Unit tests:
   ```
   node scripts/test-claude-monitor.js
   ```
   EXPECTED: last line `17 passed, 0 failed`, exit code 0.

2. Syntax:
   ```
   node --check scripts/claude-monitor.js && node --check scripts/claude-statusline.js && node --check js/claude-tab.js && echo OK
   ```
   EXPECTED: `OK`

3. The status line writes `proc` and never fails:
   ```
   echo '{"session_id":"verify-0000","cwd":"Z:/x","model":{"id":"m"}}' | CLAUDE_PID=1234 node scripts/claude-statusline.js && node -e "console.log(JSON.stringify(require('./data/claude-status/verify-0000.json').proc.claudePid))" && rm data/claude-status/verify-0000.json
   echo 'garbage{' | node scripts/claude-statusline.js
   ```
   EXPECTED: `m · $0.00`, then `1234`, then `Claude`.

4. Live check (needs Claude sessions running). Start `LUMINA_PORT=3203 node server.js` in the background, wait about 5 s, then run:
   ```
   curl -s http://127.0.0.1:3203/api/claude/agents | node -e "const a=JSON.parse(require('fs').readFileSync(0,'utf8'));const live=a.filter(x=>x.status!=='terminated');const ids=live.map(x=>x.sessionId).filter(Boolean);console.log('dupes', ids.length-new Set(ids).size);console.log('noise', live.filter(x=>/ClaudeExplorer|node\.exe|chrome-native/i.test(x.name+' '+x.commandLine)).length);for(const x of live)console.log(x.name,x.sessionSource,x.sessionId)"
   ```
   EXPECTED: `dupes 0` and `noise 0`, then one line per open Claude terminal. Each line has the right folder name, and `sessionSource` is `statusline-pid` for sessions that have replied since this change. Then stop the 3203 server, and only that one: never touch port 3001 or any claude.exe.

## Not done / risks

- **Untested on a live same-folder pair:** two real sessions in one folder were tested only with synthetic data.
- **Older status files:** these have no `proc` and fall back to the folder match until their session sends its next reply. Then they upgrade automatically to `statusline-pid`.
- **Brand-new sessions:** a session has no status file until its first reply, so it uses the folder-restricted heuristic until then. It can stay unmatched ("Starting") if its folder has no recent transcript.
- **Short silences:** `idle` needs 10 minutes of silence in both the status file and the transcript. A tool call running longer than 10 minutes with no transcript output would show as idle.
- **Pending approvals:** a `waiting_permission` state is never overridden.
- **Rate-limits file:** while measuring the status line I overwrote `data/claude-status/_latest-rate-limits.json` once with the real values and the session id `test-perf-0000`. Its numbers are correct, and the next real status refresh replaces it.
- **CLAUDE.md checkbox:** not ticked; CLAUDE.md is owned by another agent.
- **Unrelated diff:** `git diff` also shows `server.js` changes, which are not mine; another agent owns that file.
- **Not committed**, as instructed.
