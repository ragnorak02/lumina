#!/usr/bin/env node
/* ============================================================
   scripts/test-claude-monitor.js — unit-style checks for the Claude Count
   session matching in scripts/claude-monitor.js. No live processes are
   touched: process lists and status files are synthetic (temp dirs).
   Run: node scripts/test-claude-monitor.js   (exit 0 = all passed)
   ============================================================ */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ClaudeMonitor = require('./claude-monitor.js');
const T = ClaudeMonitor._internals;

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
}

const NOW = Date.now();
const MIN = 60_000;
const D = (ms) => `/Date(${ms})/`;

/* ---------- synthetic Win32_Process rows ---------- */
const ROWS = [
  // Lumina launcher, unquoted path; child claude.exe
  { ProcessId: 100, ParentProcessId: 1, Name: 'cmd.exe', CommandLine: 'cmd  /k "cd /d Z:\\Dev\\alpha && claude --dangerously-skip-permissions"', CreationDate: D(NOW - 30 * MIN) },
  { ProcessId: 101, ParentProcessId: 100, Name: 'claude.exe', CommandLine: 'claude  --dangerously-skip-permissions', CreationDate: D(NOW - 30 * MIN) },
  // Second session in the SAME folder
  { ProcessId: 200, ParentProcessId: 1, Name: 'cmd.exe', CommandLine: 'cmd  /k "cd /d Z:\\Dev\\alpha && claude --dangerously-skip-permissions"', CreationDate: D(NOW - 10 * MIN) },
  { ProcessId: 201, ParentProcessId: 200, Name: 'claude.exe', CommandLine: 'claude  --dangerously-skip-permissions', CreationDate: D(NOW - 10 * MIN) },
  // Quoted path containing spaces
  { ProcessId: 300, ParentProcessId: 1, Name: 'cmd.exe', CommandLine: 'cmd  /k "cd /d "Z:\\My Games\\Space Proj" && claude --dangerously-skip-permissions"', CreationDate: D(NOW - 60 * MIN) },
  { ProcessId: 301, ParentProcessId: 300, Name: 'claude.exe', CommandLine: 'claude  --dangerously-skip-permissions', CreationDate: D(NOW - 60 * MIN) },
  // Bare claude.exe started from a PowerShell window (parent does not mention claude)
  { ProcessId: 400, ParentProcessId: 399, Name: 'claude.exe', CommandLine: '"C:\\Users\\x\\.local\\bin\\claude.exe"', CreationDate: D(NOW - 5 * MIN) },
  // Noise that used to show up as panels
  { ProcessId: 500, ParentProcessId: 1, Name: 'cmd.exe', CommandLine: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c ""C:\\Users\\x\\.claude\\chrome\\chrome-native-host.bat" chrome-extension://abc/ --parent-window=0"', CreationDate: D(NOW) },
  { ProcessId: 501, ParentProcessId: 500, Name: 'claude.exe', CommandLine: '"C:\\Users\\x\\.local\\bin\\claude.exe"  "--chrome-native-host"', CreationDate: D(NOW) },
  { ProcessId: 502, ParentProcessId: 1, Name: 'ClaudeExplorerButton.exe', CommandLine: '"C:\\Users\\x\\AppData\\Local\\ClaudeExplorerButton\\ClaudeExplorerButton.exe"', CreationDate: D(NOW) },
  { ProcessId: 503, ParentProcessId: 101, Name: 'node.exe', CommandLine: '"C:\\Program Files\\nodejs\\node.exe" Z:/Dev/lumina/scripts/claude-statusline.js', CreationDate: D(NOW) },
  { ProcessId: 504, ParentProcessId: 101, Name: 'bash.exe', CommandLine: '"C:\\Program Files\\Git\\bin\\bash.exe" -c "claude --version"', CreationDate: D(NOW) },
  { ProcessId: 505, ParentProcessId: 1, Name: 'powershell.exe', CommandLine: 'powershell.exe -NoProfile -Command Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \'*claude*\' }', CreationDate: D(NOW) },
];

function scanRows(rows) { return T.filterSessionProcesses(rows, { selfPids: [] }); }

/* ---------- temp fixtures ---------- */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-cm-test-'));
const STATUS = path.join(TMP, 'claude-status');
const PROJECTS = path.join(TMP, 'projects');
fs.mkdirSync(STATUS, { recursive: true });
fs.mkdirSync(PROJECTS, { recursive: true });

function transcript(cwd, sid, lastTsMs) {
  const dir = path.join(PROJECTS, T.projectSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, sid + '.jsonl');
  const ts = new Date(lastTsMs).toISOString();
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', cwd, sessionId: sid, timestamp: ts, message: { role: 'user', content: 'hi from ' + sid } }),
    JSON.stringify({ type: 'assistant', cwd, sessionId: sid, timestamp: ts, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'reply in ' + sid }], usage: { input_tokens: 10, output_tokens: 5 } } }),
  ].join('\n') + '\n');
  return f;
}
function status(sid, cwd, receivedMs, proc, extra) {
  const tp = transcript(cwd, sid, receivedMs);
  const d = Object.assign({
    session_id: sid, transcript_path: tp, cwd,
    workspace: { current_dir: cwd, project_dir: cwd },
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 9000 } },
    receivedAt: new Date(receivedMs).toISOString(),
  }, extra || {});
  if (proc) d.proc = proc;
  fs.writeFileSync(path.join(STATUS, sid + '.json'), JSON.stringify(d));
  return tp;
}

(async () => {
  /* ===== process filtering ===== */
  await test('filter: keeps only real sessions (launchers + bare claude.exe), drops noise', () => {
    const agents = scanRows(ROWS);
    assert.deepStrictEqual(agents.map(a => a.pid).sort((a, b) => a - b), [100, 200, 300, 400]);
  });
  await test('filter: launcher remembers its claude.exe child as claudePid', () => {
    const by = Object.fromEntries(scanRows(ROWS).map(a => [a.pid, a]));
    assert.strictEqual(by[100].claudePid, 101);
    assert.strictEqual(by[200].claudePid, 201);
    assert.strictEqual(by[300].claudePid, 301);
    assert.strictEqual(by[400].claudePid, 400);
  });
  await test('filter: quoted cwd with spaces is parsed', () => {
    const a = scanRows(ROWS).find(x => x.pid === 300);
    assert.strictEqual(a.cwd, 'Z:\\My Games\\Space Proj');
    assert.strictEqual(a.projectGroup, 'Space Proj');
  });

  /* ===== pure matching ===== */
  const agents = scanRows(ROWS);
  const rec = (o) => Object.assign({ sessionId: 'x', cwd: null, updatedAt: NOW, claudePid: null, ppid: null, birthMs: null, transcriptPath: null }, o);

  await test('match: two sessions in the same folder bind by pid (status-line CLAUDE_PID)', () => {
    const m = T.matchAgentsToStatuses(agents, [
      rec({ sessionId: 'A1', cwd: 'Z:\\Dev\\alpha', claudePid: 101, updatedAt: NOW - 1 * MIN }),
      rec({ sessionId: 'A2', cwd: 'Z:\\Dev\\alpha', claudePid: 201, updatedAt: NOW - 2 * MIN }),
    ]);
    assert.strictEqual(m.get(100).status.sessionId, 'A1');
    assert.strictEqual(m.get(200).status.sessionId, 'A2');
    assert.strictEqual(m.get(100).source, 'statusline-pid');
  });
  await test('match: same folder, no pid info -> paired by transcript birth vs process start', () => {
    const m = T.matchAgentsToStatuses(agents, [
      rec({ sessionId: 'old', cwd: 'Z:/Dev/alpha/', birthMs: NOW - 30 * MIN + 2000, updatedAt: NOW - 1 * MIN }),
      rec({ sessionId: 'new', cwd: 'z:\\dev\\alpha', birthMs: NOW - 10 * MIN + 2000, updatedAt: NOW - 3 * MIN }),
    ]);
    assert.strictEqual(m.get(100).status.sessionId, 'old');
    assert.strictEqual(m.get(200).status.sessionId, 'new');
    assert.strictEqual(m.get(200).ambiguous, true);
  });
  await test('match: a status naming another (dead) process is never taken by folder', () => {
    const m = T.matchAgentsToStatuses(agents, [rec({ sessionId: 'dead', cwd: 'Z:\\My Games\\Space Proj', claudePid: 9999 })]);
    assert.strictEqual(m.has(300), false);
  });
  await test('match: status older than the process start is not bound (pid reuse / old session)', () => {
    const m = T.matchAgentsToStatuses(agents, [rec({ sessionId: 'prev', cwd: 'Z:\\My Games\\Space Proj', updatedAt: NOW - 120 * MIN, claudePid: 301 })]);
    assert.strictEqual(m.has(300), false);
  });
  await test('match: one session_id never binds to two processes', () => {
    const m = T.matchAgentsToStatuses(agents, [rec({ sessionId: 'only', cwd: 'Z:\\Dev\\alpha', updatedAt: NOW })]);
    const holders = [...m.values()].filter(v => v.status.sessionId === 'only');
    assert.strictEqual(holders.length, 1);
  });
  await test('parseStatusRecord: reads proc, cwd, context, name', () => {
    const r = T.parseStatusRecord({ session_id: 'abc', cwd: 'Z:\\a', workspace: { project_dir: 'Z:\\b' }, session_name: 'Nice',
      proc: { claudePid: 42, ppid: 41 }, receivedAt: new Date(NOW).toISOString(),
      context_window: { context_window_size: 200000, current_usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 } } }, 0);
    assert.deepStrictEqual([r.cwd, r.claudePid, r.ppid, r.contextUsed, r.contextMax, r.sessionName, r.updatedAt], ['Z:\\b', 42, 41, 6, 200000, 'Nice', NOW]);
  });

  /* ===== end-to-end through ClaudeMonitor with a stubbed scanner ===== */
  // alpha #1 (pid 100/101): live status with pid -> A1
  status('A1', 'Z:\\Dev\\alpha', NOW - 1 * MIN, { claudePid: 101, ppid: 7001 }, { session_name: 'First alpha' });
  // alpha #2 (pid 200/201): live status with pid -> A2
  status('A2', 'Z:\\Dev\\alpha', NOW - 2 * MIN, { claudePid: 201, ppid: 7002 }, { session_name: 'Second alpha' });
  // Space Proj (pid 300/301): stale status (30 min) -> idle, no invented activity
  status('S1', 'Z:\\My Games\\Space Proj', NOW - 30 * MIN, { claudePid: 301 });
  // A newer transcript in Space Proj that belongs to a different, dead process — the
  // old heuristic would have grabbed it; it must stay unbound.
  status('S-other', 'Z:\\My Games\\Space Proj', NOW - 20 * MIN, { claudePid: 8888 });
  // Bare claude.exe 400 has NO status file; its folder (from window title) has a fresh transcript
  const rowsWithTitle = ROWS.map(r => r.ProcessId === 400 ? Object.assign({}, r, { WindowTitle: 'Z:\\Dev\\beta' }) : r);
  const betaFile = transcript('Z:\\Dev\\beta', 'B-heur', NOW);
  // A fresh transcript in an UNRELATED folder must never be given to anyone
  transcript('Z:\\Dev\\unrelated', 'U1', NOW);

  let rows = rowsWithTitle;
  const mon = new ClaudeMonitor({ scan: async () => scanRows(rows), statusDir: STATUS, projectsDir: PROJECTS });
  await mon._tick();
  const view = () => Object.fromEntries(mon.getAgents().map(a => [a.pid, a]));
  let v = view();

  await test('e2e: one panel per live session, noise processes absent', () => {
    assert.deepStrictEqual(Object.keys(v).map(Number).sort((a, b) => a - b), [100, 200, 300, 400]);
  });
  await test('e2e: same-folder sessions get their own session ids + names', () => {
    assert.strictEqual(v[100].sessionId, 'A1');
    assert.strictEqual(v[200].sessionId, 'A2');
    assert.strictEqual(v[100].sessionName, 'First alpha');
    assert.strictEqual(v[200].sessionName, 'Second alpha');
    assert.strictEqual(v[100].sessionSource, 'statusline-pid');
    assert.strictEqual(v[100].name, 'alpha');
  });
  await test('e2e: stale status -> attentionState idle, statusStale true, lastActivity not "now"', () => {
    assert.strictEqual(v[300].sessionId, 'S1');
    assert.strictEqual(v[300].statusStale, true);
    assert.strictEqual(v[300].attentionState, 'idle');
    assert.ok(Date.now() - Date.parse(v[300].lastActivity) > 25 * MIN, 'lastActivity=' + v[300].lastActivity);
  });
  await test('e2e: no status file -> heuristic fallback, restricted to its own folder', () => {
    assert.strictEqual(v[400].sessionId, 'B-heur');
    assert.strictEqual(v[400].sessionSource, 'heuristic');
    assert.strictEqual(T.normPath(v[400].sessionFile), T.normPath(betaFile));
  });
  await test('e2e: payload keeps the legacy fields', () => {
    for (const k of ['pid', 'name', 'cwd', 'model', 'tokens', 'contextUsed', 'contextMax', 'status', 'attentionState', 'promptInfo',
      'lastOutput', 'started', 'lastActivity', 'sessionFile', 'sessionId', 'parentPid', 'windowTitle', 'commandLine', 'logLineCount',
      'projectGroup', 'terminatedAt']) assert.ok(k in v[100], 'missing ' + k);
    assert.strictEqual(v[100].contextUsed, 10002);
    assert.strictEqual(v[100].contextMax, 1000000);
  });

  // /clear in alpha #1 -> new session id for the same claude.exe
  status('A1b', 'Z:\\Dev\\alpha', NOW, { claudePid: 101, ppid: 7003 });
  await mon._tick();
  v = view();
  await test('e2e: /clear (new session id, same process) rebinds the panel', () => {
    assert.strictEqual(v[100].sessionId, 'A1b');
    assert.strictEqual(v[200].sessionId, 'A2');
  });

  // beta session now gets its status line (first reply): source upgrades to statusline
  status('B-heur', 'Z:\\Dev\\beta', NOW, { claudePid: 400 });
  await mon._tick();
  v = view();
  await test('e2e: heuristic binding is upgraded once the status file appears', () => {
    assert.strictEqual(v[400].sessionId, 'B-heur');
    assert.strictEqual(v[400].sessionSource, 'statusline-pid');
  });

  // Resume: process 200 closes, a new terminal 600/601 resumes A2
  rows = rowsWithTitle.filter(r => r.ProcessId !== 200 && r.ProcessId !== 201).concat([
    { ProcessId: 600, ParentProcessId: 1, Name: 'cmd.exe', CommandLine: 'cmd  /k "cd /d Z:\\Dev\\alpha && claude --resume"', CreationDate: D(Date.now() - 1000) },
    { ProcessId: 601, ParentProcessId: 600, Name: 'claude.exe', CommandLine: 'claude  --resume', CreationDate: D(Date.now() - 1000) },
  ]);
  status('A2', 'Z:\\Dev\\alpha', Date.now(), { claudePid: 601, ppid: 7004 }, { session_name: 'Second alpha' });
  await mon._tick();
  v = view();
  await test('e2e: resumed session shows once (ended twin hidden)', () => {
    const holders = mon.getAgents().filter(a => a.sessionId === 'A2');
    assert.strictEqual(holders.length, 1);
    assert.strictEqual(holders[0].pid, 600);
    assert.ok(!v[200], 'ended twin still listed');
  });

  mon.stop();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
