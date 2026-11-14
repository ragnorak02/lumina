/**
 * claude-monitor.js — Live Claude process detection, JSONL session correlation,
 * and attention state derivation for Lumina's Claude Count tab.
 *
 * Combines logic from ClaudeCount's processDetector, sessionWatcher, and processMonitor.
 * Zero npm dependencies — uses Node built-ins + PowerShell.
 */

const { EventEmitter } = require('node:events');
const { execFile, exec } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const os = require('node:os');
const { lineToEntry } = require('../server/lib/transcript-reader');

/* ---- Configuration ---- */
const CONFIG = {
  POLL_INTERVAL_MS: 3000,
  CLAUDE_PROJECTS_DIR: path.join(os.homedir(), '.claude', 'projects'),
  TERMINATED_KEEP_DURATION_MS: 120_000,
  MAX_LOG_LINES_PER_SESSION: 1000,
  WATCHDOG_MAX_FAILURES: 5,
  WATCHDOG_RESTART_DELAY_MS: 5000,
  SELF_PROCESS_NAME: 'lumina',
  MAX_PROMPT_LENGTH: 10000,
  STATUS_DIR: path.join(__dirname, '..', 'data', 'claude-status'),
  // Status files untouched this long cannot belong to a running process
  STATUS_MAX_AGE_MS: 7 * 24 * 3600_000,
  // No status update AND no transcript line for this long -> report 'idle'
  STATUS_IDLE_MS: 10 * 60_000,
};

/* ---- Context model sizes ---- */
const MODEL_CONTEXT = {
  'claude-opus-5-5': 1000000,
  'claude-sonnet-5-5': 1000000,
  'claude-haiku-5-5': 200000,
  'claude-opus-4-6': 1000000,
  'claude-sonnet-4-6': 200000,
  'claude-haiku-4-5': 200000,
};

/* ============================================================
   Process Detection (from ClaudeCount processDetector.js)
   ============================================================ */

function scanForClaudeProcesses() {
  return new Promise((resolve) => {
    const psCommand = `
      $allProcs = @{}
      Get-CimInstance Win32_Process | ForEach-Object { $allProcs[$_.ProcessId] = $_ }
      $procs = $allProcs.Values | Where-Object { $_.CommandLine -like '*claude*' } | Select-Object ProcessId,Name,CommandLine,ParentProcessId,CreationDate
      $result = @()
      foreach ($p in $procs) {
        $title = ''
        try {
          $curPid = $p.ParentProcessId
          for ($i = 0; $i -lt 5; $i++) {
            $gp = Get-Process -Id $curPid -ErrorAction SilentlyContinue
            if ($gp -and $gp.MainWindowTitle) {
              $title = $gp.MainWindowTitle
              break
            }
            $wp = $allProcs[$curPid]
            if (-not $wp -or -not $wp.ParentProcessId -or $wp.ParentProcessId -eq 0) { break }
            $curPid = $wp.ParentProcessId
          }
        } catch {}
        $result += [PSCustomObject]@{
          ProcessId = $p.ProcessId
          Name = $p.Name
          CommandLine = $p.CommandLine
          ParentProcessId = $p.ParentProcessId
          CreationDate = $p.CreationDate
          WindowTitle = $title
        }
      }
      $result | ConvertTo-Json -Compress
    `.trim();

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NoLogo', '-Command', psCommand],
      { timeout: 10_000, windowsHide: true },
      (error, stdout) => {
        if (error) { resolve([]); return; }
        const raw = stdout.trim();
        if (!raw) { resolve([]); return; }

        try {
          let parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) parsed = [parsed];
          resolve(filterSessionProcesses(parsed, { selfPids: [process.pid, process.ppid] }));
        } catch {
          resolve([]);
        }
      }
    );
  });
}

/* A real interactive Claude CLI session is one of:
     - cmd.exe / powershell.exe / pwsh.exe whose command runs `claude` (Lumina launcher:
       cmd /k "cd /d "<dir>" && claude ...")
     - claude.exe itself (direct launch from a terminal)
     - node.exe running the npm claude-code CLI
   Everything else that merely mentions "claude" in its command line is noise:
   ClaudeExplorerButton.exe, the chrome native host (cmd.exe ...\.claude\chrome\...bat),
   the statusLine hook (node ...claude-statusline.js), tool shells (bash.exe), etc. */
const CLAUDE_WORD_RE = /(^|[\s&|;("'\/\\])claude(\.exe|\.cmd)?(?=["'\s)]|$)/i;
const LAUNCHER_NAMES = new Set(['cmd.exe', 'powershell.exe', 'pwsh.exe']);
const NOISE_RE = /chrome-native-host|claude-statusline|claudecount|get-ciminstance|\bmcp\s+serve\b/i;

function isSessionProcess(proc) {
  const cmdLine = String(proc.CommandLine || '');
  const procName = String(proc.Name || '').toLowerCase();
  if (!cmdLine) return false;
  const lower = cmdLine.toLowerCase();
  if (NOISE_RE.test(cmdLine)) return false;
  // Skip our own Electron/Lumina process
  if (lower.includes(CONFIG.SELF_PROCESS_NAME) && lower.includes('electron')) return false;
  if (procName === 'claude.exe') return true;
  if (LAUNCHER_NAMES.has(procName)) {
    // The command must actually invoke claude as a word (not just a path under .claude\)
    const tail = cmdLine.replace(/^\s*"[^"]*"|^\s*\S+/, ''); // drop the launcher's own exe path
    return CLAUDE_WORD_RE.test(tail);
  }
  if (procName === 'node.exe') return /@anthropic-ai[\\/]claude-code|claude-code[\\/]cli(\.m?js)?/i.test(cmdLine);
  return false;
}

/**
 * Pure: raw Win32_Process rows -> normalized session agents (launcher shells win over
 * their claude.exe child; the child's pid is kept as agent.claudePid).
 */
function filterSessionProcesses(rows, opts = {}) {
  const self = new Set((opts.selfPids || []).filter(Boolean));
  const kept = (rows || []).filter(p => p && !self.has(p.ProcessId) && isSessionProcess(p)).map(normalizeAgent);
  const pidSet = new Set(kept.map(a => a.pid));
  const byPid = new Map(kept.map(a => [a.pid, a]));
  // Remember the claude.exe child of each launcher before dropping it
  for (const a of kept) {
    if (a.parentPid && pidSet.has(a.parentPid) && String(a.name).toLowerCase() === 'claude.exe') {
      const parent = byPid.get(a.parentPid);
      if (parent && !parent.claudePid) parent.claudePid = a.pid;
    }
  }
  for (const a of kept) if (!a.claudePid && String(a.name).toLowerCase() === 'claude.exe') a.claudePid = a.pid;
  // Deduplicate: if a cmd.exe is parent of a claude.exe, keep only the cmd.exe
  return kept.filter(a => !(a.parentPid && pidSet.has(a.parentPid)));
}

function normalizeAgent(proc) {
  let startTime = null;
  if (proc.CreationDate) {
    const match = String(proc.CreationDate).match(/\/Date\((\d+)\)\//);
    if (match) {
      startTime = new Date(parseInt(match[1], 10));
    } else {
      startTime = new Date(proc.CreationDate);
      if (isNaN(startTime.getTime())) startTime = null;
    }
  }

  // Try to extract CWD from command line (e.g. `cd /d Z:\Development\lumina && claude`)
  let cwd = null;
  let projectGroup = null;
  const cmdLine = proc.CommandLine || '';
  // Quoted form (Lumina launcher: cd /d "Z:\path with spaces") first, then the legacy unquoted form
  const cdMatch = cmdLine.match(/cd\s+\/d\s+"([A-Za-z]:\\[^"&\r\n]+)"/i) || cmdLine.match(/cd\s+\/d\s+([A-Za-z]:\\[^\s"&]+)/i);
  if (cdMatch) {
    cwd = cdMatch[1];
    projectGroup = deriveProjectGroup(cwd);
  }
  // Also try window title
  if (!cwd && proc.WindowTitle) {
    const titleCwd = extractCwdFromTitle(proc.WindowTitle);
    if (titleCwd) {
      cwd = titleCwd;
      projectGroup = deriveProjectGroup(titleCwd);
    }
  }

  return {
    pid: proc.ProcessId,
    name: proc.Name || 'unknown',
    commandLine: cmdLine,
    parentPid: proc.ParentProcessId || null,
    claudePid: null,
    startTime,
    sessionId: null,
    sessionFile: null,
    cwd,
    projectGroup,
    status: 'active',
    lastSeen: Date.now(),
    logLines: [],
    windowTitle: proc.WindowTitle || null,
    model: null,
    tokens: 0,
  };
}

/* ============================================================
   Session Discovery & Correlation (from ClaudeCount sessionWatcher.js)
   ============================================================ */

async function discoverSessions(projectsDir = CONFIG.CLAUDE_PROJECTS_DIR) {
  const sessions = [];

  try { await fs.promises.access(projectsDir); } catch { return sessions; }

  try {
    const projectDirs = await fs.promises.readdir(projectsDir, { withFileTypes: true });
    for (const projectDir of projectDirs) {
      if (!projectDir.isDirectory()) continue;
      const projectDirPath = path.join(projectsDir, projectDir.name);
      const files = await fs.promises.readdir(projectDirPath);
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        const sessionFile = path.join(projectDirPath, file);
        try {
          const stat = await fs.promises.stat(sessionFile);
          sessions.push({
            sessionFile,
            sessionId: path.basename(file, '.jsonl'),
            projectPath: projectDir.name,
            lastModified: stat.mtimeMs,
            birthTime: stat.birthtimeMs,
          });
        } catch { /* file may have been removed */ }
      }
    }
  } catch { /* ignore */ }

  sessions.sort((a, b) => b.lastModified - a.lastModified);
  // NOTE: the old version kept only the newest transcript per project folder, so a
  // second session in the same folder could never get its own transcript and was
  // matched to another project's file instead. Keep them all; correlation filters.
  return sessions;
}

/* ============================================================
   Statusline sessions (ground truth) — data/claude-status/<session_id>.json
   written by scripts/claude-statusline.js on every Claude Code status refresh.
   ============================================================ */

function normPath(p) {
  if (!p) return '';
  return String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** Claude Code's ~/.claude/projects/<slug> name for a working directory. */
function projectSlug(p) {
  return String(p || '').replace(/[^A-Za-z0-9]/g, '-');
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Pure: one parsed status file -> compact record (null when unusable). */
function parseStatusRecord(d, mtimeMs) {
  if (!d || typeof d !== 'object') return null;
  const sessionId = String(d.session_id || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 100);
  if (!sessionId) return null;
  const ws = d.workspace || {};
  const cwd = ws.project_dir || d.cwd || ws.current_dir || null;
  const received = d.receivedAt ? Date.parse(d.receivedAt) : NaN;
  const cw = d.context_window || {};
  const cu = cw.current_usage || null;
  const contextUsed = cu
    ? (numOrNull(cu.input_tokens) || 0) + (numOrNull(cu.cache_creation_input_tokens) || 0) + (numOrNull(cu.cache_read_input_tokens) || 0)
    : null;
  const proc = d.proc || {};
  const model = d.model || {};
  return {
    sessionId,
    cwd,
    currentDir: ws.current_dir || d.cwd || null,
    transcriptPath: d.transcript_path || null,
    updatedAt: Number.isFinite(received) ? received : (mtimeMs || 0),
    sessionName: d.session_name ? String(d.session_name).slice(0, 120) : null,
    model: model.id || null,
    modelName: model.display_name || null,
    contextUsed,
    contextMax: numOrNull(cw.context_window_size),
    claudePid: numOrNull(proc.claudePid),
    ppid: numOrNull(proc.ppid),
    birthMs: null, // transcript creation time, filled by readStatusDir
  };
}

/**
 * Read every <sid>.json in the status dir (mtime-cached). Files older than maxAgeMs
 * are ignored: they cannot belong to a process that is running now.
 */
async function readStatusDir(dir, cache, opts = {}) {
  const now = opts.now || Date.now();
  const maxAgeMs = opts.maxAgeMs || CONFIG.STATUS_MAX_AGE_MS;
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch { return []; }
  const out = [];
  const seen = new Set();
  await Promise.all(names.map(async (n) => {
    if (!n.endsWith('.json') || n.startsWith('_') || n.includes('.tmp')) return;
    const f = path.join(dir, n);
    seen.add(f);
    try {
      const st = await fs.promises.stat(f);
      if (now - st.mtimeMs > maxAgeMs) return;
      let c = cache ? cache.get(f) : null;
      if (!c || c.mtimeMs !== st.mtimeMs) {
        const rec = parseStatusRecord(JSON.parse(await fs.promises.readFile(f, 'utf8')), st.mtimeMs);
        if (rec && rec.transcriptPath) {
          try { rec.birthMs = (await fs.promises.stat(rec.transcriptPath)).birthtimeMs || null; } catch { /* gone */ }
        }
        c = { mtimeMs: st.mtimeMs, rec };
        if (cache) cache.set(f, c);
      }
      if (c.rec) out.push(c.rec);
    } catch { /* partial write / bad JSON: skip this round */ }
  }));
  if (cache) for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
  return out;
}

/**
 * Pure: bind running session processes to statusline sessions.
 *   Pass 1 (exact): status.proc.claudePid / ppid equals the agent's pid or its claude.exe child.
 *   Pass 2 (cwd):   same project folder, status updated after the process started, and the
 *                   status does NOT carry a pid of some other process. Several processes in
 *                   one folder are paired by transcript creation time vs process start.
 * Each session_id is bound to at most one agent. Returns Map pid -> { status, source, ambiguous }.
 */
function matchAgentsToStatuses(agents, statuses, opts = {}) {
  const result = new Map();
  const claimed = new Set();
  const startMs = (a) => (a.startTime ? new Date(a.startTime).getTime() : 0) || 0;
  const live = (agents || []).filter(a => a && a.status !== 'terminated');
  const byRecent = (x, y) => y.updatedAt - x.updatedAt;

  // Pass 1 — pid
  for (const a of live) {
    const ids = new Set([a.pid, a.claudePid].filter(Boolean));
    const cands = statuses
      .filter(s => !claimed.has(s.sessionId))
      .filter(s => (s.claudePid && ids.has(s.claudePid)) || (s.ppid && ids.has(s.ppid)))
      .filter(s => s.updatedAt >= startMs(a) - 5000) // pid reuse guard
      .sort(byRecent);
    if (cands.length) {
      claimed.add(cands[0].sessionId);
      result.set(a.pid, { status: cands[0], source: 'statusline-pid', ambiguous: false });
    }
  }

  // Pass 2 — cwd
  const groups = new Map();
  for (const a of live) {
    if (result.has(a.pid) || !a.cwd) continue;
    const k = normPath(a.cwd);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  for (const [k, group] of groups) {
    const cands = statuses.filter(s => !claimed.has(s.sessionId) && !s.claudePid && normPath(s.cwd) === k);
    if (!cands.length) continue;
    if (group.length === 1) {
      const a = group[0];
      const ok = cands.filter(s => s.updatedAt >= startMs(a) - 60_000).sort(byRecent);
      if (ok.length) {
        claimed.add(ok[0].sessionId);
        result.set(a.pid, { status: ok[0], source: 'statusline-cwd', ambiguous: false });
      }
      continue;
    }
    // Several processes in one folder: pair by |transcript birth - process start|
    const pairs = [];
    for (const a of group) {
      for (const s of cands) {
        if (s.updatedAt < startMs(a) - 60_000) continue;
        const ref = s.birthMs || s.updatedAt;
        const after = ref >= startMs(a) - 60_000;
        pairs.push({ a, s, score: Math.abs(ref - startMs(a)) + (after ? 0 : 1e12) });
      }
    }
    pairs.sort((x, y) => x.score - y.score);
    const used = new Set();
    for (const p of pairs) {
      if (used.has(p.a.pid) || claimed.has(p.s.sessionId)) continue;
      used.add(p.a.pid);
      claimed.add(p.s.sessionId);
      result.set(p.a.pid, { status: p.s, source: 'statusline-cwd', ambiguous: true });
    }
  }
  return result;
}

async function readLastJsonlLine(filePath) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let lastLine = null;
    rl.on('line', (line) => { const t = line.trim(); if (t) lastLine = t; });
    rl.on('close', () => {
      if (lastLine) { try { resolve(JSON.parse(lastLine)); } catch { resolve(null); } }
      else resolve(null);
    });
    rl.on('error', () => resolve(null));
  });
}

async function correlateAgentSession(agent, sessions, claimedFiles) {
  if (!agent.startTime) return null;
  const agentStartMs = agent.startTime.getTime();
  let available = sessions.filter((s) => !claimedFiles || !claimedFiles.has(normPath(s.sessionFile)));
  // Only ever consider transcripts of the agent's own project folder when we know it —
  // matching across folders is what produced the wrong-project labels.
  if (agent.cwd) {
    const slug = projectSlug(agent.cwd).toLowerCase();
    available = available.filter((s) => String(s.projectPath).toLowerCase() === slug);
  }
  if (available.length === 0) return null;

  // Strategy 1: birthTime matching
  const BIRTH_TOLERANCE_MS = 120_000;
  const birthMatches = available
    .filter((s) => s.birthTime && Math.abs(s.birthTime - agentStartMs) < BIRTH_TOLERANCE_MS)
    .sort((a, b) => Math.abs(a.birthTime - agentStartMs) - Math.abs(b.birthTime - agentStartMs));

  if (birthMatches.length > 0) {
    const best = birthMatches[0];
    try { const lastLine = await readLastJsonlLine(best.sessionFile); return { ...best, lastLine }; }
    catch { return best; }
  }

  // Strategy 2: lastModified matching
  const candidates = available
    .filter((s) => s.lastModified >= (agentStartMs - 60_000))
    .sort((a, b) => b.lastModified - a.lastModified);

  for (const candidate of candidates) {
    try {
      const lastLine = await readLastJsonlLine(candidate.sessionFile);
      if (lastLine) {
        const lineTime = lastLine.timestamp ? new Date(lastLine.timestamp).getTime() : candidate.lastModified;
        if (Date.now() - lineTime < 30 * 60 * 1000) return { ...candidate, lastLine };
      }
    } catch { /* skip */ }
  }

  if (candidates.length > 0 && Date.now() - candidates[0].lastModified < 5 * 60 * 1000) {
    return candidates[0];
  }
  return null;
}

/**
 * Watch a JSONL file for new lines using fs.watch + stat-based delta reading.
 * Returns a cleanup function.
 */
function watchSession(sessionFilePath, startAt, onNewLine) {
  if (typeof startAt === 'function') { onNewLine = startAt; startAt = undefined; }
  let fileSize = 0;
  if (Number.isFinite(startAt) && startAt > 0) fileSize = startAt;   // continue where the bootstrap read stopped
  else { try { fileSize = fs.statSync(sessionFilePath).size; } catch { /* ignore */ } }

  let debounce = null;
  let reading = false;
  // Read new bytes up to the last complete line; a half-written line is read next time
  // (before: fileSize jumped past it and the line was lost).
  const readNew = () => {
    if (reading) return;
    let stat;
    try { stat = fs.statSync(sessionFilePath); } catch { return; }
    if (stat.size < fileSize) fileSize = 0;            // truncated / rewritten
    if (stat.size <= fileSize) return;
    reading = true;
    const stream = fs.createReadStream(sessionFilePath, { start: fileSize, end: stat.size - 1 });
    const chunks = [];
    stream.on('data', (chunk) => { chunks.push(chunk); });
    stream.on('end', () => {
      reading = false;
      const buf = Buffer.concat(chunks);
      const nl = buf.lastIndexOf(0x0a);
      if (nl < 0) return;
      fileSize += nl + 1;
      for (const line of buf.toString('utf8', 0, nl).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { onNewLine(JSON.parse(trimmed)); } catch { /* skip */ }
      }
    });
    stream.on('error', () => { reading = false; });
  };

  let watcher = null;
  try {
    watcher = fs.watch(sessionFilePath, () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(readNew, 200);
    });
    watcher.on('error', () => {});
  } catch { /* fs.watch unavailable: the poll tick (check) still reads new lines */ }

  const cleanup = () => { if (watcher) watcher.close(); if (debounce) clearTimeout(debounce); };
  cleanup.check = readNew;   // called from the poll tick as a fallback for missed fs.watch events
  return cleanup;
}

/* ============================================================
   Attention State Derivation (from ClaudeCount processMonitor.js)
   ============================================================ */

function getToolUseBlocks(line) {
  const content = line?.message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter(block => block.type === 'tool_use');
}

function deriveAttentionState(agent) {
  if (agent.status === 'terminated') return 'ended';
  const lastLine = agent.logLines?.length > 0 ? agent.logLines[agent.logLines.length - 1] : null;
  if (!lastLine) return agent.sessionId ? 'running' : 'unknown';

  const lastLineTime = lastLine.timestamp ? new Date(lastLine.timestamp).getTime() : agent.lastSeen;
  const silenceMs = Date.now() - lastLineTime;

  if (lastLine.type === 'assistant') {
    const toolUses = getToolUseBlocks(lastLine);
    if (toolUses.some(t => t.name === 'AskUserQuestion')) return 'waiting_input';
    if (toolUses.length > 0) return silenceMs > 5000 ? 'waiting_permission' : 'running';
    return silenceMs > 5000 ? 'inactive' : 'running';
  }
  if (lastLine.type === 'user') return 'running';
  if (silenceMs > 300000) return 'stalled';
  return 'running';
}

function extractLastOutput(agent) {
  if (!agent.logLines || agent.logLines.length === 0) return null;
  for (let i = agent.logLines.length - 1; i >= 0; i--) {
    const line = agent.logLines[i];
    if (line.type !== 'assistant') continue;
    const content = line.message?.content;
    if (!Array.isArray(content)) continue;
    const textParts = content.filter(b => b.type === 'text' && b.text).map(b => b.text);
    if (textParts.length > 0) {
      const full = textParts.join(' ').trim();
      return full.length > 200 ? '...' + full.slice(-197) : full;
    }
    const tools = content.filter(b => b.type === 'tool_use');
    if (tools.length > 0) return 'Using: ' + tools.map(t => t.name || 'unknown').join(', ');
  }
  return null;
}

function extractPromptInfo(agent) {
  const lastLine = agent.logLines?.length > 0 ? agent.logLines[agent.logLines.length - 1] : null;
  if (!lastLine || lastLine.type !== 'assistant') return null;
  const toolUses = getToolUseBlocks(lastLine);

  const askUser = toolUses.find(t => t.name === 'AskUserQuestion');
  if (askUser) {
    const q = (askUser.input?.questions || [])[0];
    if (q) {
      return {
        type: 'ask_user',
        question: (q.question || '').substring(0, 120),
        options: (q.options || []).map(o => (o.label || '').substring(0, 60)),
      };
    }
    return { type: 'ask_user', question: 'Waiting for your response', options: [] };
  }
  if (toolUses.length > 0) return { type: 'tool_permission', tools: toolUses.map(t => t.name || 'unknown') };
  return { type: 'end_of_turn' };
}

function extractCwdFromTitle(title) {
  if (!title) return null;
  const cleaned = title.replace(/^Administrator:\s*/i, '').trim();
  const pathMatch = cleaned.match(/([A-Za-z]:\\[^\s"<>|*?]+)/);
  return pathMatch ? pathMatch[1] : null;
}

function deriveProjectGroup(projectPath) {
  if (!projectPath) return null;
  if (/[:\\]/.test(projectPath)) {
    const segments = projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return segments[segments.length - 1] || projectPath;
  }
  const segments = projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const last = segments[segments.length - 1] || projectPath;
  const parts = last.split('-').filter(Boolean);
  return parts[parts.length - 1] || last;
}

/**
 * Extract model and token info from JSONL log lines.
 * Usage fields are per-turn. We take the last assistant turn's usage as the
 * best approximation of current context usage (input_tokens + cache tokens),
 * and sum all output_tokens across turns for total output.
 */
function extractModelInfo(logLines) {
  let model = null;
  let lastContextTokens = 0;
  let totalOutputTokens = 0;
  for (const line of logLines) {
    if (line.message?.model && !model) model = line.message.model;
    if (line.model && !model) model = line.model;
    const usage = line.usage || line.message?.usage;
    if (usage) {
      // Context = input + cache reads + cache creation (per-turn, take latest)
      lastContextTokens = (usage.input_tokens || 0)
        + (usage.cache_read_input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0);
      // Output tokens accumulate across turns
      totalOutputTokens += (usage.output_tokens || 0);
    }
  }
  return { model, tokens: lastContextTokens + totalOutputTokens, contextUsed: lastContextTokens };
}

/* ============================================================
   ClaudeMonitor Class — The main orchestrator
   ============================================================ */

class ClaudeMonitor extends EventEmitter {
  /**
   * @param {object} [opts] test hooks — scan: async () => agents (default: live
   *   PowerShell scan), statusDir, projectsDir. server.js calls `new ClaudeMonitor()`.
   */
  constructor(opts = {}) {
    super();
    this._scan = typeof opts.scan === 'function' ? opts.scan : scanForClaudeProcesses;
    this._statusDir = opts.statusDir || CONFIG.STATUS_DIR;
    this._projectsDir = opts.projectsDir || CONFIG.CLAUDE_PROJECTS_DIR;
    this._statusCache = new Map();
    this._statuses = [];
    this._ticking = false;
    this._lastSig = '';
    this._agents = new Map();
    this._watchers = new Map();
    this._claimedFiles = new Set();
    this._archived = new Set();
    this._pollTimer = null;
    this._pruneTimer = null;
    this._running = false;
    this._consecutiveFailures = 0;
    this._tickCount = 0;
    this._sseClients = new Set();
  }

  start(intervalMs = CONFIG.POLL_INTERVAL_MS) {
    if (this._running) return;
    this._running = true;
    console.log(`[ClaudeMonitor] Starting (interval: ${intervalMs}ms)`);
    this._tick();
    this._pollTimer = setInterval(() => this._tick(), intervalMs);
    this._pruneTimer = setInterval(() => this._pruneTerminated(), CONFIG.TERMINATED_KEEP_DURATION_MS);
  }

  stop() {
    if (!this._running) return;
    this._running = false;
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    if (this._pruneTimer) { clearInterval(this._pruneTimer); this._pruneTimer = null; }
    for (const [, cleanup] of this._watchers) { try { cleanup(); } catch {} }
    this._watchers.clear();
    console.log('[ClaudeMonitor] Stopped');
  }

  /* ---- Public API ---- */

  getAgents() {
    const now = Date.now();
    const all = Array.from(this._agents.values()).filter(a => !this._archived.has(a.pid));
    // One panel per session: an ended process whose session is now owned by a live
    // process (e.g. `claude --resume` in a new terminal) is hidden.
    const liveSids = new Set(all.filter(a => a.status !== 'terminated' && a.sessionId).map(a => a.sessionId));
    return all
      .filter(a => !(a.status === 'terminated' && a.sessionId && liveSids.has(a.sessionId)))
      .map((agent) => {
        const st = agent.statusRec || null;
        const modelInfo = extractModelInfo(agent.logLines || []);
        const lastLine = agent.logLines?.length > 0 ? agent.logLines[agent.logLines.length - 1] : null;
        const lastLineMs = lastLine && lastLine.timestamp ? new Date(lastLine.timestamp).getTime() : 0;
        const statusAgeMs = st ? Math.max(0, now - st.updatedAt) : null;
        const statusStale = st ? statusAgeMs > CONFIG.STATUS_IDLE_MS : null;

        let attentionState = deriveAttentionState(agent);
        // Statusline says nothing has happened for a while and the transcript agrees:
        // report idle instead of guessing "running"/"stalled"/"starting".
        if (agent.status !== 'terminated' && st && statusStale &&
            (!lastLineMs || now - lastLineMs > CONFIG.STATUS_IDLE_MS) &&
            (attentionState === 'running' || attentionState === 'unknown' || attentionState === 'stalled' || attentionState === 'inactive')) {
          attentionState = 'idle';
        }

        const model = (st && st.model) || modelInfo.model || agent.model;
        const contextUsed = (st && st.contextUsed !== null && st.contextUsed !== undefined)
          ? st.contextUsed : (agent.contextUsedCached || modelInfo.contextUsed || 0);
        const lastActivityMs = Math.max(lastLineMs || 0, st ? st.updatedAt : 0);
        return {
          pid: agent.pid,
          name: agent.projectGroup || deriveProjectGroup(agent.cwd) || agent.name,
          cwd: agent.cwd || null,
          model,
          tokens: agent.totalTokensCached || modelInfo.tokens || agent.tokens || 0,
          contextUsed,
          contextMax: (st && st.contextMax) || MODEL_CONTEXT[model] || 200000,
          status: agent.status,
          attentionState,
          promptInfo: extractPromptInfo(agent),
          lastOutput: extractLastOutput(agent),
          started: agent.startTime ? agent.startTime.toISOString() : null,
          lastActivity: lastActivityMs
            ? new Date(lastActivityMs).toISOString()
            : new Date(agent.lastSeen).toISOString(),
          sessionFile: agent.sessionFile,
          sessionId: agent.sessionId || (agent.sessionFile ? path.basename(agent.sessionFile, '.jsonl') : null),
          parentPid: agent.parentPid,
          windowTitle: agent.windowTitle,
          commandLine: agent.commandLine,
          logLineCount: agent.logLines ? agent.logLines.length : 0,
          projectGroup: agent.projectGroup,
          terminatedAt: agent.terminatedAt ? new Date(agent.terminatedAt).toISOString() : null,
          // --- added (statusline matching); older clients ignore these ---
          claudePid: agent.claudePid || null,
          sessionSource: agent.sessionSource || null,      // 'statusline-pid' | 'statusline-cwd' | 'heuristic' | null
          sessionAmbiguous: !!agent.sessionAmbiguous,      // several sessions in one folder, paired by start time
          sessionName: st ? st.sessionName : null,
          modelName: st ? st.modelName : null,
          statusUpdatedAt: st ? new Date(st.updatedAt).toISOString() : null,
          statusAgeMs,
          statusStale,
        };
      });
  }

  getAgentByPid(pid) {
    return this._agents.get(pid) || null;
  }

  getAgentLogs(pid, maxEntries = 50) {
    const agent = this._agents.get(pid);
    if (!agent || !agent.logLines) return [];

    // Same entry shape as GET /api/claude/history/:sid/transcript (shared converter)
    const entries = [];
    for (let i = agent.logLines.length - 1; i >= 0 && entries.length < maxEntries; i--) {
      const e = lineToEntry(agent.logLines[i]);
      if (e) entries.push(e);
    }
    return entries.reverse();
  }

  async killAgent(pid) {
    return new Promise((resolve) => {
      exec(`taskkill /pid ${pid} /T /F`, { windowsHide: true }, (err) => {
        if (err) {
          console.error(`[ClaudeMonitor] Kill failed for PID ${pid}: ${err.message}`);
          resolve({ ok: false, error: err.message });
        } else {
          const agent = this._agents.get(pid);
          if (agent) { agent.status = 'terminated'; agent.terminatedAt = Date.now(); }
          this._emitUpdate();
          resolve({ ok: true });
        }
      });
    });
  }

  focusAgent(pid) {
    const agent = this._agents.get(pid);
    const targetPid = agent ? (agent.parentPid || pid) : pid;
    const scriptPath = path.join(__dirname, 'focus-window.ps1');
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ParentPid', String(targetPid)],
      { timeout: 10_000, windowsHide: true }, () => {});
    return { ok: true };
  }

  archiveAgent(pid) {
    this._archived.add(pid);
    this._emitUpdate();
    return { ok: true };
  }

  async refresh() {
    await this._tick();
    return { ok: true };
  }

  /* ---- SSE Management ---- */

  addSSEClient(res) {
    this._sseClients.add(res);
    res.on('close', () => this._sseClients.delete(res));
    // Send current state immediately
    this._sendSSE(res, 'agents-updated', { agents: this.getAgents() });
  }

  _sendSSE(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { /* client may have disconnected */ }
  }

  _broadcastSSE(event, data) {
    for (const client of this._sseClients) {
      this._sendSSE(client, event, data);
    }
  }

  /* ---- Internal Polling ---- */

  async _tick() {
    if (this._ticking) return; // a slow PowerShell scan must not overlap the next one
    this._ticking = true;
    try {
      const scanned = await this._scan();
      this._consecutiveFailures = 0;
      const scannedPids = new Set(scanned.map(a => a.pid));
      const added = [];
      const removed = [];

      for (const agent of scanned) {
        if (!this._agents.has(agent.pid)) {
          // Try CWD from window title
          if (!agent.cwd && agent.windowTitle) {
            const cwdFromTitle = extractCwdFromTitle(agent.windowTitle);
            if (cwdFromTitle) {
              agent.cwd = cwdFromTitle;
              agent.projectGroup = deriveProjectGroup(cwdFromTitle);
            }
          }
          this._agents.set(agent.pid, agent);
          added.push(agent);
        } else {
          const existing = this._agents.get(agent.pid);
          existing.lastSeen = Date.now();
          existing.status = 'active';
          if (agent.windowTitle) existing.windowTitle = agent.windowTitle;
          if (agent.claudePid) existing.claudePid = agent.claudePid;
        }
      }

      for (const [pid, agent] of this._agents) {
        if (agent.status === 'terminated') continue;
        if (!scannedPids.has(pid)) {
          agent.status = 'terminated';
          agent.terminatedAt = Date.now();
          removed.push(agent);
          if (this._watchers.has(pid)) {
            const w = this._watchers.get(pid);
            try { if (w.check) w.check(); } catch {}   // pick up the last lines before closing
            w(); this._watchers.delete(pid);
          }
          // server/lib/insights-store.js saves the session's insights once when it ends
          this.emit('agent-ended', { pid, sessionId: agent.sessionId || null, sessionFile: agent.sessionFile || null, cwd: agent.cwd || null });
        }
      }

      this._tickCount++;
      // Statusline first (every tick, cheap + mtime-cached), heuristic only for leftovers
      const rebound = await this._reconcileStatusline();
      const unmatchedNew = added.filter(a => !a.sessionId);
      if (unmatchedNew.length > 0) await this._batchCorrelate(unmatchedNew);
      if (this._tickCount % 5 === 0) await this._retryUnmatchedCorrelations();
      await this._attachPendingWatchers();

      // Broadcast when agents were added/removed, a session binding changed, or a
      // derived state (attention / idle) flipped.
      const sig = this._signature();
      if (added.length > 0 || removed.length > 0 || rebound || sig !== this._lastSig) {
        this._lastSig = sig;
        this._emitUpdate();
      }
    } catch (err) {
      this._consecutiveFailures++;
      console.error(`[ClaudeMonitor] Poll tick failed (${this._consecutiveFailures}): ${err.message}`);
      if (this._consecutiveFailures >= CONFIG.WATCHDOG_MAX_FAILURES) {
        this._restartLoop();
      }
    } finally {
      this._ticking = false;
    }
  }

  _signature() {
    return this.getAgents()
      .map(a => [a.pid, a.status, a.sessionId, a.attentionState, a.statusStale, a.sessionSource, a.name].join('|'))
      .join(';');
  }

  _emitUpdate() {
    const data = { agents: this.getAgents() };
    this.emit('agents-updated', data);
    this._broadcastSSE('agents-updated', data);
  }

  _restartLoop() {
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    setTimeout(() => {
      if (this._running) {
        this._consecutiveFailures = 0;
        this._pollTimer = setInterval(() => this._tick(), CONFIG.POLL_INTERVAL_MS);
        this._tick();
      }
    }, CONFIG.WATCHDOG_RESTART_DELAY_MS);
  }

  /** Transcript files no heuristic may claim for `forAgent`. */
  _claimedFilesFor(forAgent) {
    const claimed = new Set();
    for (const [, a] of this._agents) {
      if (a === forAgent || !a.sessionFile) continue;
      if (a.status === 'terminated' && !a.sessionSource) continue;
      claimed.add(normPath(a.sessionFile));
    }
    // A statusline session that names its own process belongs to that process only
    for (const s of this._statuses || []) {
      if (!s.transcriptPath) continue;
      const ids = forAgent ? [forAgent.pid, forAgent.claudePid] : [];
      if (s.claudePid && !ids.includes(s.claudePid)) claimed.add(normPath(s.transcriptPath));
    }
    return claimed;
  }

  /**
   * Bind live agents to statusline sessions (ground truth). Returns true when any
   * agent's session changed.
   */
  async _reconcileStatusline() {
    let statuses = [];
    try { statuses = await readStatusDir(this._statusDir, this._statusCache); } catch { statuses = []; }
    this._statuses = statuses;
    const matches = matchAgentsToStatuses(Array.from(this._agents.values()), statuses);
    let changed = false;
    const boundSids = new Set();
    for (const [pid, m] of matches) {
      const agent = this._agents.get(pid);
      if (!agent) continue;
      const s = m.status;
      boundSids.add(s.sessionId);
      agent.statusRec = s;
      agent.sessionAmbiguous = m.ambiguous;
      if (s.cwd && normPath(s.cwd) !== normPath(agent.cwd)) {
        agent.cwd = s.cwd;
        agent.projectGroup = deriveProjectGroup(s.cwd);
      } else if (s.cwd && !agent.projectGroup) {
        agent.projectGroup = deriveProjectGroup(s.cwd);
      }
      if (agent.sessionId !== s.sessionId || agent.sessionSource !== m.source) {
        const file = s.transcriptPath ||
          path.join(this._projectsDir, projectSlug(s.cwd), s.sessionId + '.jsonl');
        if (agent.sessionId !== s.sessionId) await this._bindSession(agent, s.sessionId, file);
        agent.sessionSource = m.source;
        changed = true;
      }
    }
    // Live agents that hold (via heuristic or an older match) a session that the
    // statusline now attributes to another process lose it, so nothing is shown twice.
    for (const [pid, agent] of this._agents) {
      if (matches.has(pid) || agent.status === 'terminated') continue;
      if (agent.statusRec && !statuses.some(s => s.sessionId === agent.statusRec.sessionId)) agent.statusRec = null;
      if (agent.sessionId && boundSids.has(agent.sessionId)) {
        this._unbindSession(agent);
        changed = true;
      } else if (agent.statusRec && agent.statusRec.sessionId === agent.sessionId) {
        // keep showing the last status we had for this session (it may be stale -> idle)
        const fresh = statuses.find(s => s.sessionId === agent.sessionId);
        if (fresh) agent.statusRec = fresh;
      } else if (agent.sessionId && !agent.statusRec) {
        const own = statuses.find(s => s.sessionId === agent.sessionId &&
          (!s.claudePid || s.claudePid === agent.pid || s.claudePid === agent.claudePid));
        if (own) agent.statusRec = own;
      }
    }
    return changed;
  }

  async _bindSession(agent, sessionId, sessionFile) {
    if (this._watchers.has(agent.pid)) { try { this._watchers.get(agent.pid)(); } catch {} this._watchers.delete(agent.pid); }
    agent.sessionId = sessionId;
    agent.sessionFile = sessionFile;
    agent.logLines = [];
    agent.totalTokensCached = 0;
    agent.contextUsedCached = 0;
    agent._prevContextTokens = 0;
    agent.model = null;
    let exists = false;
    try { exists = fs.statSync(sessionFile).isFile(); } catch { exists = false; }
    if (exists) {
      await this._bootstrapLogLines(agent);
      try { this._startWatching(agent); } catch { /* file vanished */ }
    }
  }

  /**
   * Bug fix (logs empty for live sessions): Claude Code writes its statusline (and so
   * Lumina binds the session) before the transcript file exists — the file appears with
   * the first prompt. _bindSession then found no file, never bootstrapped and never
   * started a watcher, and nothing retried, so logLines stayed [] for the whole session.
   * Every tick: bound live agents without a watcher get one as soon as the file exists;
   * agents with a watcher get a cheap stat check (fs.watch misses events on some drives).
   */
  async _attachPendingWatchers() {
    for (const [pid, agent] of this._agents) {
      if (agent.status === 'terminated' || !agent.sessionFile) continue;
      const w = this._watchers.get(pid);
      if (w) { try { if (w.check) w.check(); } catch {} continue; }
      let exists = false;
      try { exists = fs.statSync(agent.sessionFile).isFile(); } catch { exists = false; }
      if (!exists) continue;
      const file = agent.sessionFile;
      await this._bootstrapLogLines(agent);
      if (agent.sessionFile !== file || this._watchers.has(pid)) continue;   // rebound meanwhile
      try { this._startWatching(agent); } catch { /* vanished */ }
    }
  }

  _unbindSession(agent) {
    if (this._watchers.has(agent.pid)) { try { this._watchers.get(agent.pid)(); } catch {} this._watchers.delete(agent.pid); }
    agent.sessionId = null;
    agent.sessionFile = null;
    agent.sessionSource = null;
    agent.sessionAmbiguous = false;
    agent.statusRec = null;
    agent.logLines = [];
    agent.totalTokensCached = 0;
    agent.contextUsedCached = 0;
  }

  /** Fallback for sessions with no statusline file yet (older Claude, first turn). */
  async _correlateHeuristic(agents) {
    const sessions = await discoverSessions(this._projectsDir);
    for (const agent of agents) {
      if (agent.sessionId || agent.status === 'terminated') continue;
      const match = await correlateAgentSession(agent, sessions, this._claimedFilesFor(agent));
      if (!match) continue;
      const sessionCwd = await this._readSessionCwd(match.sessionFile);
      if (sessionCwd) {
        agent.cwd = sessionCwd;
        agent.projectGroup = deriveProjectGroup(sessionCwd);
      } else if (!agent.projectGroup) {
        agent.projectGroup = deriveProjectGroup(match.projectPath);
      }
      await this._bindSession(agent, match.sessionId, match.sessionFile);
      agent.sessionSource = 'heuristic';
    }
  }

  async _batchCorrelate(agents) {
    try { await this._correlateHeuristic(agents); }
    catch (err) { console.error('[ClaudeMonitor] Batch correlation failed:', err.message); }
  }

  async _retryUnmatchedCorrelations() {
    const unmatched = [];
    for (const [, agent] of this._agents) {
      if (!agent.sessionId && agent.status === 'active') unmatched.push(agent);
    }
    if (unmatched.length === 0) return;
    try { await this._correlateHeuristic(unmatched); } catch { /* ignore */ }
  }

  _startWatching(agent) {
    const cleanup = watchSession(agent.sessionFile, agent._bootSize, (line) => {
      if (!agent.logLines) agent.logLines = [];
      agent.logLines.push(line);
      if (agent.logLines.length > CONFIG.MAX_LOG_LINES_PER_SESSION) {
        agent.logLines = agent.logLines.slice(-CONFIG.MAX_LOG_LINES_PER_SESSION);
      }
      // Incrementally update token counts
      const usage = line.usage || line.message?.usage;
      if (usage) {
        const ctx = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        agent.contextUsedCached = ctx;
        // For total: subtract old context, add new context + new output
        const prevCtx = agent._prevContextTokens || 0;
        agent.totalTokensCached = (agent.totalTokensCached || 0) - prevCtx + ctx + (usage.output_tokens || 0);
        agent._prevContextTokens = ctx;
      }
      if (line.message?.model && !agent.model) agent.model = line.message.model;
      this.emit('agent-log-line', { pid: agent.pid, line });
      this._broadcastSSE('agent-log-line', { pid: agent.pid, line });
    });
    this._watchers.set(agent.pid, cleanup);
  }

  async _bootstrapLogLines(agent) {
    if (!agent.sessionFile) return;
    try {
      const size = fs.statSync(agent.sessionFile).size;
      agent._bootSize = 0;
      if (!size) { agent.logLines = []; return; }
      // Read up to the last complete line; the watcher continues from there.
      const probe = Buffer.alloc(Math.min(65536, size));
      const fd = fs.openSync(agent.sessionFile, 'r');
      try { fs.readSync(fd, probe, 0, probe.length, size - probe.length); } finally { fs.closeSync(fd); }
      const nl = probe.lastIndexOf(0x0a);
      const end = nl >= 0 ? size - probe.length + nl + 1 : size;
      const stream = fs.createReadStream(agent.sessionFile, { encoding: 'utf8', end: end - 1 });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      // Keep the last 20 raw lines (attention state) plus the last 200 user/assistant
      // lines (before: only the last 20 raw lines, often all metadata -> "No messages yet").
      const RAW_KEEP = 20, CONV_KEEP = 200;
      const raw = [];    // [index, line]
      const conv = [];   // [index, line]
      let model = null;
      let lastContextTokens = 0;
      let totalOutputTokens = 0;
      let index = 0;
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const i = index++;
          raw.push([i, parsed]);
          if (raw.length > RAW_KEEP * 2) raw.splice(0, raw.length - RAW_KEEP);
          if (parsed.type === 'user' || parsed.type === 'assistant') {
            conv.push([i, parsed]);
            if (conv.length > CONV_KEEP * 2) conv.splice(0, conv.length - CONV_KEEP);
          }
          // Accumulate token info from ALL lines (not just last 20)
          if (parsed.message?.model && !model) model = parsed.message.model;
          const usage = parsed.usage || parsed.message?.usage;
          if (usage) {
            lastContextTokens = (usage.input_tokens || 0)
              + (usage.cache_read_input_tokens || 0)
              + (usage.cache_creation_input_tokens || 0);
            totalOutputTokens += (usage.output_tokens || 0);
          }
        } catch { /* skip */ }
      }
      const merged = new Map();
      for (const [i, l] of conv.slice(-CONV_KEEP)) merged.set(i, l);
      for (const [i, l] of raw.slice(-RAW_KEEP)) merged.set(i, l);
      agent.logLines = [...merged.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
      agent._bootSize = end;
      agent.totalTokensCached = lastContextTokens + totalOutputTokens;
      agent.contextUsedCached = lastContextTokens;
      if (model) agent.model = model;
    } catch { agent.logLines = []; }
  }

  async _readSessionCwd(filePath) {
    return new Promise((resolve) => {
      const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      let linesRead = 0;
      rl.on('line', (line) => {
        linesRead++;
        if (linesRead > 10) { rl.close(); stream.destroy(); return; }
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.cwd) { rl.close(); stream.destroy(); resolve(parsed.cwd); }
        } catch { /* skip */ }
      });
      rl.on('close', () => resolve(null));
      rl.on('error', () => resolve(null));
    });
  }

  _pruneTerminated() {
    const now = Date.now();
    for (const [pid, agent] of this._agents) {
      if (agent.status === 'terminated' && agent.terminatedAt && now - agent.terminatedAt > CONFIG.TERMINATED_KEEP_DURATION_MS) {
        if (agent.sessionFile) this._claimedFiles.delete(agent.sessionFile);
        this._agents.delete(pid);
        this._archived.delete(pid);
      }
    }
  }
}

module.exports = ClaudeMonitor;
// Pure helpers, exported for scripts/test-claude-monitor.js
module.exports._internals = {
  CONFIG, isSessionProcess, filterSessionProcesses, normalizeAgent, parseStatusRecord,
  readStatusDir, matchAgentsToStatuses, correlateAgentSession, discoverSessions,
  normPath, projectSlug, deriveProjectGroup,
};
