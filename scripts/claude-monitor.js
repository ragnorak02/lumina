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

          const selfPid = process.pid;
          const selfPpid = process.ppid;

          const agents = parsed
            .filter((proc) => {
              if (proc.ProcessId === selfPid || proc.ProcessId === selfPpid) return false;
              const cmdLine = (proc.CommandLine || '').toLowerCase();
              const procName = (proc.Name || '').toLowerCase();
              if (!cmdLine) return false;

              // Skip our own Electron/Lumina process
              if (cmdLine.includes(CONFIG.SELF_PROCESS_NAME) && cmdLine.includes('electron')) return false;
              // Skip PowerShell scanner processes
              if (procName.includes('powershell') && cmdLine.includes('get-ciminstance')) return false;
              // Skip ClaudeCount
              if (cmdLine.includes('claudecount')) return false;

              // Only keep processes that are actual Claude CLI sessions:
              // 1. cmd.exe with "claude" in args (launched via `start cmd /k ... && claude`)
              // 2. claude.exe / node.exe running claude directly
              // Skip bash.exe / sh.exe subprocesses (spawned by Claude for tool use)
              if (procName === 'bash.exe' || procName === 'sh.exe') return false;

              // The process must have "claude" in its command line
              if (!cmdLine.includes('claude')) return false;

              // If it's claude.exe itself, check it's not a subprocess of another claude
              // (we want the top-level cmd.exe or the claude.exe with --dangerously-skip-permissions)
              if (procName === 'claude.exe') {
                // Only keep if it has CLI flags (indicates it's the main session, not a spawned child)
                if (!cmdLine.includes('--') && !cmdLine.includes('claude ')) return false;
              }

              return true;
            })
            .map((proc) => normalizeAgent(proc));

          // Deduplicate: if a cmd.exe is parent of a claude.exe, keep only the cmd.exe
          const pidSet = new Set(agents.map(a => a.pid));
          const deduped = agents.filter((a) => {
            // If this agent's parent is also in our list, skip this one (it's a child)
            if (a.parentPid && pidSet.has(a.parentPid)) return false;
            return true;
          });

          resolve(deduped);
        } catch {
          resolve([]);
        }
      }
    );
  });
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

async function discoverSessions() {
  const sessions = [];
  const projectsDir = CONFIG.CLAUDE_PROJECTS_DIR;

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

  // Deduplicate: keep only the most recently modified session per project directory
  const perProject = new Map();
  for (const s of sessions) {
    if (!perProject.has(s.projectPath)) perProject.set(s.projectPath, s);
  }
  return Array.from(perProject.values());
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
  const available = sessions.filter((s) => !claimedFiles || !claimedFiles.has(s.sessionFile));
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
function watchSession(sessionFilePath, onNewLine) {
  let fileSize = 0;
  try { fileSize = fs.statSync(sessionFilePath).size; } catch { /* ignore */ }

  let debounce = null;
  const watcher = fs.watch(sessionFilePath, () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      try {
        const stat = fs.statSync(sessionFilePath);
        if (stat.size <= fileSize) return;
        const stream = fs.createReadStream(sessionFilePath, { encoding: 'utf8', start: fileSize });
        let buffer = '';
        stream.on('data', (chunk) => { buffer += chunk; });
        stream.on('end', () => {
          fileSize = stat.size;
          const lines = buffer.split('\n');
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try { onNewLine(JSON.parse(trimmed)); } catch { /* skip */ }
          }
        });
        stream.on('error', () => {});
      } catch { /* ignore */ }
    }, 200);
  });

  return () => { watcher.close(); if (debounce) clearTimeout(debounce); };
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
  constructor() {
    super();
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
    return Array.from(this._agents.values())
      .filter(a => !this._archived.has(a.pid))
      .map((agent) => {
        const attentionState = deriveAttentionState(agent);
        const modelInfo = extractModelInfo(agent.logLines || []);
        return {
          pid: agent.pid,
          name: agent.projectGroup || deriveProjectGroup(agent.cwd) || agent.name,
          cwd: agent.cwd || null,
          model: modelInfo.model || agent.model,
          tokens: agent.totalTokensCached || modelInfo.tokens || agent.tokens || 0,
          contextUsed: agent.contextUsedCached || modelInfo.contextUsed || 0,
          contextMax: MODEL_CONTEXT[modelInfo.model] || 200000,
          status: agent.status,
          attentionState,
          promptInfo: extractPromptInfo(agent),
          lastOutput: extractLastOutput(agent),
          started: agent.startTime ? agent.startTime.toISOString() : null,
          lastActivity: agent.logLines?.length > 0 && agent.logLines[agent.logLines.length - 1].timestamp
            ? agent.logLines[agent.logLines.length - 1].timestamp
            : new Date(agent.lastSeen).toISOString(),
          sessionFile: agent.sessionFile,
          sessionId: agent.sessionFile ? path.basename(agent.sessionFile, '.jsonl') : null,
          parentPid: agent.parentPid,
          windowTitle: agent.windowTitle,
          commandLine: agent.commandLine,
          logLineCount: agent.logLines ? agent.logLines.length : 0,
          projectGroup: agent.projectGroup,
          terminatedAt: agent.terminatedAt ? new Date(agent.terminatedAt).toISOString() : null,
        };
      });
  }

  getAgentByPid(pid) {
    return this._agents.get(pid) || null;
  }

  getAgentLogs(pid, maxEntries = 50) {
    const agent = this._agents.get(pid);
    if (!agent || !agent.logLines) return [];

    const entries = [];
    for (let i = agent.logLines.length - 1; i >= 0 && entries.length < maxEntries; i--) {
      const line = agent.logLines[i];
      if (line.type === 'assistant') {
        const content = line.message?.content;
        if (!Array.isArray(content)) continue;
        const textParts = content.filter(b => b.type === 'text' && b.text).map(b => b.text);
        const toolUses = content.filter(b => b.type === 'tool_use').map(t => ({
          name: t.name,
          inputPreview: t.input ? JSON.stringify(t.input).substring(0, 200) : null,
        }));
        if (textParts.length > 0 || toolUses.length > 0) {
          entries.push({
            type: 'assistant',
            text: textParts.join('\n'),
            tools: toolUses,
            timestamp: line.timestamp || null,
            tokens: line.usage || null,
          });
        }
      } else if (line.type === 'user') {
        const content = line.message?.content;
        let text = '';
        if (typeof content === 'string') text = content;
        else if (Array.isArray(content)) {
          text = content.filter(b => b.type === 'text' && b.text).map(b => b.text).join('\n');
        }
        if (text) entries.push({ type: 'user', text, timestamp: line.timestamp || null });
      }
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
    try {
      const scanned = await scanForClaudeProcesses();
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
        }
      }

      for (const [pid, agent] of this._agents) {
        if (agent.status === 'terminated') continue;
        if (!scannedPids.has(pid)) {
          agent.status = 'terminated';
          agent.terminatedAt = Date.now();
          removed.push(agent);
          if (this._watchers.has(pid)) { this._watchers.get(pid)(); this._watchers.delete(pid); }
        }
      }

      if (added.length > 0) await this._batchCorrelate(added);

      this._tickCount++;
      if (this._tickCount % 5 === 0) await this._retryUnmatchedCorrelations();

      // Only broadcast if something actually changed (agents added/removed)
      if (added.length > 0 || removed.length > 0) {
        this._emitUpdate();
      }
    } catch (err) {
      this._consecutiveFailures++;
      console.error(`[ClaudeMonitor] Poll tick failed (${this._consecutiveFailures}): ${err.message}`);
      if (this._consecutiveFailures >= CONFIG.WATCHDOG_MAX_FAILURES) {
        this._restartLoop();
      }
    }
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

  async _batchCorrelate(agents) {
    try {
      const sessions = await discoverSessions();
      for (const agent of agents) {
        const match = await correlateAgentSession(agent, sessions, this._claimedFiles);
        if (match && !this._claimedFiles.has(match.sessionFile)) {
          this._claimedFiles.add(match.sessionFile);
          agent.sessionId = match.sessionId;
          agent.sessionFile = match.sessionFile;

          // Derive CWD from session's project path
          const sessionCwd = await this._readSessionCwd(match.sessionFile);
          if (sessionCwd) {
            agent.cwd = sessionCwd;
            agent.projectGroup = deriveProjectGroup(sessionCwd);
          } else if (!agent.projectGroup) {
            agent.projectGroup = deriveProjectGroup(match.projectPath);
          }

          await this._bootstrapLogLines(agent);
          this._startWatching(agent);
        }
      }
    } catch (err) {
      console.error('[ClaudeMonitor] Batch correlation failed:', err.message);
    }
  }

  async _retryUnmatchedCorrelations() {
    const unmatched = [];
    for (const [, agent] of this._agents) {
      if (!agent.sessionId && agent.status === 'active') unmatched.push(agent);
    }
    if (unmatched.length === 0) return;

    try {
      const sessions = await discoverSessions();
      for (const agent of unmatched) {
        const match = await correlateAgentSession(agent, sessions, this._claimedFiles);
        if (match) {
          this._claimedFiles.add(match.sessionFile);
          agent.sessionId = match.sessionId;
          agent.sessionFile = match.sessionFile;
          const sessionCwd = await this._readSessionCwd(match.sessionFile);
          if (sessionCwd) {
            agent.cwd = sessionCwd;
            agent.projectGroup = deriveProjectGroup(sessionCwd);
          }
          await this._bootstrapLogLines(agent);
          this._startWatching(agent);
        }
      }
    } catch { /* ignore */ }
  }

  _startWatching(agent) {
    const cleanup = watchSession(agent.sessionFile, (line) => {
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
      const stream = fs.createReadStream(agent.sessionFile, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      const lines = [];
      let model = null;
      let lastContextTokens = 0;
      let totalOutputTokens = 0;
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          lines.push(parsed);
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
      agent.logLines = lines.slice(-20);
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
