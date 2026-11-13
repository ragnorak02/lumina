/* ============================================================
   server.js — LUMINA Studio OS server
   Serves the portal UI and provides endpoints for launching
   games, system stats, game management, and Studio OS APIs.

   Usage:  node server.js
   Then open:  http://localhost:3001
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFile } = require('child_process');
const assetSync = require('./scripts/asset_sync.js');
const assetScanner = require('./scanners/asset_scanner.js');
const ClaudeMonitor = require('./scripts/claude-monitor.js');
const TaskManager = require('./scripts/task-manager.js');
const TokenStore = require('./scripts/token-store.js');
const MobileServer = require('./scripts/mobile-server.js');
const { sendInputToProcess } = require('./scripts/input-injector.js');
const { Settings } = require('./server/lib/settings.js');
const { resolveInside, isInside: isInsideDir } = require('./server/lib/safe-path.js');
const launch = require('./server/lib/launch.js');
const { mapLimit } = require('./scanners/scan_util.js');
const BROWSE_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });

/* ---- Symlink/junction loop guard for /api/browse ----
   assets/models/hunyuan/comfyui-output is a junction to ComfyUI's output folder, whose
   3D/hunyuan is a symlink back to assets/models/hunyuan, so the tree could be expanded
   forever. A link entry is a loop when its real path is the folder being listed, one of
   the folders on the requested path (root, root/a, root/a/b, ...), or an ancestor of one. */
const realKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

async function linkLoopsIn(rootDir, relDir, absDir, entries) {
    const loops = new Set();
    const links = entries.filter(e => e.isSymbolicLink());
    if (!links.length) return loops;
    const onPath = [];
    const segs = String(relDir || '').split(/[\\/]+/).filter(Boolean);
    const prefixes = [rootDir];
    for (let i = 1; i <= segs.length; i++) prefixes.push(path.join(rootDir, ...segs.slice(0, i)));
    prefixes.push(absDir);
    for (const p of prefixes) {
        try { onPath.push(realKey(await fs.promises.realpath(p))); } catch { /* skip */ }
    }
    await Promise.all(links.map(async (e) => {
        let target;
        try { target = realKey(await fs.promises.realpath(path.join(absDir, e.name))); } catch { return; }
        const ancestorOrSelf = onPath.some(p => p === target || p.startsWith(target.endsWith(path.sep) ? target : target + path.sep));
        if (ancestorOrSelf) loops.add(e.name);
    }));
    return loops;
}

/* ---- Event-loop lag probe (diagnostics only: LUMINA_LAG_DEBUG=1) ----
   Logs every main-thread block > 50 ms with the request that was last
   started, and serves GET /__lag (?reset=1) with the max/p99 delay since
   the last reset. Off by default: nothing is created unless the env is set. */
const lagProbe = process.env.LUMINA_LAG_DEBUG === '1' ? (() => {
    const { monitorEventLoopDelay } = require('perf_hooks');
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    const state = { lastReq: '(startup)', blocks: [], maxBlock: 0 };
    let last = Date.now();
    setInterval(() => {
        const now = Date.now();
        const block = now - last - 20;
        last = now;
        if (block > 50) {
            state.maxBlock = Math.max(state.maxBlock, block);
            state.blocks.push({ ms: block, at: new Date(now).toISOString(), lastReq: state.lastReq });
            if (state.blocks.length > 200) state.blocks.shift();
            console.log(`[LAG] event loop blocked ${block} ms (last request: ${state.lastReq})`);
        }
    }, 20).unref();
    return {
        note(req) { state.lastReq = req.method + ' ' + req.url; },
        report(reset) {
            const out = {
                maxDelayMs: Math.round(h.max / 1e6), p99Ms: Math.round(h.percentile(99) / 1e6),
                meanMs: Math.round(h.mean / 1e6), maxBlockMs: state.maxBlock, blocks: state.blocks.slice()
            };
            if (reset) { h.reset(); state.blocks = []; state.maxBlock = 0; }
            return out;
        }
    };
})() : null;

const PORT = Number(process.env.LUMINA_PORT) || 3001;
// Localhost only: launch routes start processes, so nothing else on the LAN may reach them.
// The phone companion has its own token-protected server (scripts/mobile-server.js).
const HOST = process.env.LUMINA_HOST || '127.0.0.1';
const IS_PKG = typeof process.pkg !== 'undefined';

const BASE_DIR = IS_PKG ? path.dirname(process.execPath) : __dirname;
const settings = new Settings(BASE_DIR);

/* ---- Claude Count subsystem ---- */
const claudeMonitor = new ClaudeMonitor();
const taskManager = new TaskManager(BASE_DIR);
const tokenStore = new TokenStore(BASE_DIR);
const mobileServer = new MobileServer(claudeMonitor, taskManager, tokenStore, { sendInputToProcess });
const LAUNCHER_DIR = BASE_DIR;
// LUMINA_GAMES_DIR: diagnostics/load tests only (point a spare instance at synthetic games)
const GAMES_DIR = process.env.LUMINA_GAMES_DIR ? path.resolve(process.env.LUMINA_GAMES_DIR) : path.join(BASE_DIR, 'games');
const GODOT_EXE = settings.get().godotExe;
const GODOT_CONSOLE_EXE = settings.get().godotConsoleExe;
const SCREENSHOTS_DIR = path.join(GAMES_DIR, 'screenshots');

/* ---- Known game folders (id -> folder name) ---- */
/* Auto-discovered from disk + static fallback. Any subfolder containing
   game.config.json OR claude.md/CLAUDE.md is treated as a game project.
   Non-game folders (.claude, css, js, refImages, scripts, node_modules,
   .git, screenshots) are excluded. */
const NON_GAME_DIRS = new Set([
    '.claude', '.git', 'css', 'js', 'refImages', 'scripts',
    'node_modules', 'screenshots', 'docs', 'shared_assets', 'game assets',
    'indexes', 'scanners', 'assets', 'pipeline', 'mobile', 'data'
]);

const GAME_MARKERS = ['game.config.json', 'claude.md', 'project.godot'];

/** gameId -> folder name for one readdir result (marker names compared case-insensitively, like Windows). */
function gameFoldersFrom(entries, listChildren) {
    const folders = {};
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (NON_GAME_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.')) continue;
        const names = listChildren(entry.name);
        if (!names) continue;
        const lower = new Set(names.map(n => n.toLowerCase()));
        if (GAME_MARKERS.some(m => lower.has(m))) {
            // Generate id from folder name: lowercase, spaces to hyphens
            const id = entry.name.toLowerCase().replace(/['\s]+/g, '-').replace(/[^a-z0-9-]/g, '');
            folders[id] = entry.name;
        }
    }
    return folders;
}

/** Startup only (runs once before the server listens). */
function discoverGameFolders() {
    try {
        const entries = fs.readdirSync(GAMES_DIR, { withFileTypes: true });
        return gameFoldersFrom(entries, (name) => {
            try { return fs.readdirSync(path.join(GAMES_DIR, name)); } catch { return null; }
        });
    } catch (e) {
        console.error('[WARN] Could not scan for game folders:', e.message);
        return {};
    }
}

/** Same as discoverGameFolders, without blocking the event loop (periodic rescans). */
async function discoverGameFoldersAsync() {
    const entries = await fs.promises.readdir(GAMES_DIR, { withFileTypes: true });
    const children = new Map();
    await Promise.all(entries.filter(e => e.isDirectory()).map(async (e) => {
        try { children.set(e.name, await fs.promises.readdir(path.join(GAMES_DIR, e.name))); } catch { /* vanished */ }
    }));
    return gameFoldersFrom(entries, (name) => children.get(name) || null);
}

const GAME_FOLDERS = discoverGameFolders();
// Pick up game folders added while Lumina is running (launch/tests/file routes use this map).
// Async: this runs inside the Electron main process, so it must never block the window.
let gameRescanBusy = false;
setInterval(() => {
    if (gameRescanBusy) return;
    gameRescanBusy = true;
    discoverGameFoldersAsync()
        .then((found) => { Object.assign(GAME_FOLDERS, found); })
        .catch(() => { /* keep last good map */ })
        .finally(() => { gameRescanBusy = false; });
}, 60000).unref();
console.log(`  Discovered ${Object.keys(GAME_FOLDERS).length} game(s):`, Object.values(GAME_FOLDERS).join(', '));

/* ---- Running game processes (gameId -> child) ---- */
const runningGames = {};

/* ---- MIME types for static file serving ---- */
const MIME = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.md': 'text/plain',
    '.gd': 'text/plain',
    '.txt': 'text/plain',
    '.cfg': 'text/plain',
    '.log': 'text/plain',
    '.bat': 'text/plain',
    '.sh': 'text/plain',
    '.mjs': 'application/javascript',
    '.tres': 'text/plain',
    '.tscn': 'text/plain',
    '.gdshader': 'text/plain',
    '.webp': 'image/webp',
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.webmanifest': 'application/manifest+json'
};

/* ---- CPU usage tracking (two-sample delta) ---- */
let prevCpuInfo = null;

function getCpuUsage() {
    const cpus = os.cpus();
    let idle = 0, total = 0;
    cpus.forEach(cpu => {
        for (const type in cpu.times) total += cpu.times[type];
        idle += cpu.times.idle;
    });

    if (!prevCpuInfo) {
        prevCpuInfo = { idle, total };
        return 0;
    }

    const idleDiff = idle - prevCpuInfo.idle;
    const totalDiff = total - prevCpuInfo.total;
    prevCpuInfo = { idle, total };

    return totalDiff > 0 ? Math.round((1 - idleDiff / totalDiff) * 100) : 0;
}

/* ============================================================
   API: GET /api/file?path=... — Safe file content for preview
   ============================================================ */
function getFile(res, filePath) {
    if (!filePath) {
        jsonResponse(res, 400, { error: 'Missing path parameter' });
        return;
    }

    // Security: reject path traversal
    const normalized = path.normalize(filePath).replace(/\\/g, '/');
    if (normalized.indexOf('..') !== -1) {
        jsonResponse(res, 403, { error: 'Path traversal not allowed' });
        return;
    }

    const fullPath = path.join(GAMES_DIR, normalized);

    // Ensure the file is within GAMES_DIR
    if (!fullPath.startsWith(GAMES_DIR)) {
        jsonResponse(res, 403, { error: 'Access denied' });
        return;
    }

    fs.stat(fullPath, (err, stats) => {
        if (err || !stats.isFile()) {
            jsonResponse(res, 404, { error: 'File not found' });
            return;
        }

        // Limit file size to 500KB for preview
        if (stats.size > 512000) {
            jsonResponse(res, 413, { error: 'File too large for preview (max 500KB)' });
            return;
        }

        fs.readFile(fullPath, 'utf8', (err2, content) => {
            if (err2) {
                jsonResponse(res, 500, { error: 'Failed to read file' });
                return;
            }

            const ext = path.extname(fullPath).toLowerCase();
            jsonResponse(res, 200, {
                path: normalized,
                name: path.basename(fullPath),
                ext: ext,
                size: stats.size,
                modified: stats.mtime.toISOString(),
                content: content
            });
        });
    });
}

/* ============================================================
   API: POST /api/tests/:gameId — Run tests for one game
   ============================================================ */
function runTests(gameId, res) {
    const folderName = GAME_FOLDERS[gameId];
    if (!folderName) {
        jsonResponse(res, 404, { error: `Unknown game: ${gameId}` });
        return;
    }

    const folderPath = path.join(GAMES_DIR, folderName);

    // Discover test runner
    const testCandidates = [
        { file: 'tests/run-tests.bat', type: 'bat' },
        { file: 'tests/run-tests.sh', type: 'sh' },
        { file: 'tests/run-tests.mjs', type: 'node' },
        { file: 'tests/run-tests.gd', type: 'godot' }
    ];

    let testRunner = null;
    for (const candidate of testCandidates) {
        if (fs.existsSync(path.join(folderPath, candidate.file))) {
            testRunner = candidate;
            break;
        }
    }

    if (!testRunner) {
        jsonResponse(res, 404, { error: `No test runner found for ${gameId}` });
        return;
    }

    // Build command
    let cmd;
    const testPath = path.join(folderPath, testRunner.file);

    switch (testRunner.type) {
        case 'bat':
            cmd = `"${testPath}"`;
            break;
        case 'sh':
            cmd = `bash "${testPath}"`;
            break;
        case 'node':
            cmd = `node "${testPath}"`;
            break;
        case 'godot':
            // Support projectSubdir for games with Godot project in a subdirectory
            let godotTestDir = folderPath;
            try {
                const tc = JSON.parse(fs.readFileSync(path.join(folderPath, 'game.config.json'), 'utf8'));
                if (tc.launch && tc.launch.projectSubdir) godotTestDir = path.join(folderPath, tc.launch.projectSubdir);
            } catch (e) { /* use default */ }
            cmd = `"${GODOT_CONSOLE_EXE}" --headless --path "${godotTestDir}" --script ${testRunner.file}`;
            break;
    }

    console.log(`[TEST] Running: ${cmd}`);

    exec(cmd, { cwd: folderPath, timeout: 60000 }, (err, stdout, stderr) => {
        // Try to parse JSON from stdout
        let result = null;
        try {
            // Find JSON in output (may have non-JSON lines before/after)
            const jsonMatch = stdout.match(/\{[\s\S]*"gameId"[\s\S]*\}/);
            if (jsonMatch) {
                result = JSON.parse(jsonMatch[0]);
            }
        } catch (e) { /* not valid JSON */ }

        if (!result) {
            // Build a basic result from exit code
            result = {
                gameId: gameId,
                status: err ? 'error' : 'pass',
                testsTotal: 0,
                testsPassed: 0,
                testsFailed: 0,
                durationMs: 0,
                timestamp: new Date().toISOString(),
                details: [],
                rawOutput: (stdout + '\n' + stderr).trim().substring(0, 5000)
            };
        }

        jsonResponse(res, 200, result);
    });
}

/* ============================================================
   API: POST /api/tests/run-all — Run all game tests sequentially
   ============================================================ */
function runAllTests(res) {
    const gameIds = Object.keys(GAME_FOLDERS);
    const results = [];
    let idx = 0;

    function runNext() {
        if (idx >= gameIds.length) {
            jsonResponse(res, 200, { results: results });
            return;
        }

        const gameId = gameIds[idx++];
        const folderName = GAME_FOLDERS[gameId];
        const folderPath = path.join(GAMES_DIR, folderName);

        // Check for test runner
        const testCandidates = ['tests/run-tests.bat', 'tests/run-tests.sh', 'tests/run-tests.mjs', 'tests/run-tests.gd'];
        let hasRunner = false;
        for (const tf of testCandidates) {
            if (fs.existsSync(path.join(folderPath, tf))) {
                hasRunner = true;
                break;
            }
        }

        if (!hasRunner) {
            results.push({ gameId: gameId, status: 'skipped', message: 'No test runner' });
            runNext();
            return;
        }

        // Use a mini request to runTests (inline version)
        const fakeRes = {
            statusCode: 200,
            headers: {},
            body: '',
            writeHead(code, h) { this.statusCode = code; this.headers = h || {}; },
            end(data) {
                try {
                    results.push(JSON.parse(data));
                } catch (e) {
                    results.push({ gameId: gameId, status: 'error', message: 'Parse error' });
                }
                runNext();
            }
        };

        runTests(gameId, fakeRes);
    }

    runNext();
}

/* ============================================================
   API: GET /api/running — Which games are currently running
   ============================================================ */
function getRunning(res) {
    const running = {};
    for (const [gameId, child] of Object.entries(runningGames)) {
        let alive = false;
        try {
            process.kill(child.pid, 0);
            alive = true;
        } catch (e) {
            // Process is dead, clean up
            delete runningGames[gameId];
        }
        if (alive) {
            running[gameId] = { pid: child.pid };
        }
    }
    jsonResponse(res, 200, running);
}

/* ---- Bring a launched process window to the foreground ---- */
const FOCUS_SCRIPT = path.join(LAUNCHER_DIR, 'scripts', 'focus-window.ps1');

function focusProcessWindow(pid) {
    exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${FOCUS_SCRIPT}" ${pid}`,
        { timeout: 12000 }, (err) => {
            if (err) console.error('[FOCUS] Could not focus window:', err.message);
        });
}

/* ============================================================
   LAUNCH — Dynamic config lookup from game.config.json
   ============================================================ */
function launchGame(gameId, res) {
    const folderName = GAME_FOLDERS[gameId];
    if (!folderName) {
        jsonResponse(res, 404, { error: `Unknown game: ${gameId}` });
        return;
    }

    const folderPath = path.join(GAMES_DIR, folderName);

    // Read game.config.json for launch info
    let config = {};
    try {
        config = JSON.parse(fs.readFileSync(path.join(folderPath, 'game.config.json'), 'utf8'));
    } catch (e) { /* use fallback */ }

    // Determine engine type
    let engineType = 'unknown';
    if (typeof config.engine === 'object' && config.engine.name) {
        engineType = config.engine.name.toLowerCase();
    } else if (typeof config.engine === 'string') {
        const el = config.engine.toLowerCase();
        if (el.indexOf('godot') !== -1 || el === 'godot') engineType = 'godot';
        else if (el.indexOf('unity') !== -1 || el === 'unity') engineType = 'unity';
        else if (el.indexOf('html') !== -1 || el === 'html5') engineType = 'html';
    }

    // Override for specific games
    if (gameId === 'zelda') engineType = 'html';
    if (gameId === 'hwarangs-path') engineType = 'unity';

    // Placeholder (Unity)
    if (engineType === 'unity') {
        jsonResponse(res, 200, { status: 'placeholder', message: `${config.title || gameId} requires manual launch (Unity project).` });
        return;
    }

    // HTML embed
    if (engineType === 'html') {
        const embedUrl = '/' + folderName + '/index.html';
        console.log(`[EMBED] ${gameId} -> ${embedUrl}`);
        jsonResponse(res, 200, { status: 'embed', game: gameId, type: 'html', embedUrl: embedUrl });
        return;
    }

    // Godot launch
    if (engineType === 'godot') {
        // Support projectSubdir for games with Godot project in a subdirectory
        const projectDir = (config.launch && config.launch.projectSubdir)
            ? path.join(folderPath, config.launch.projectSubdir)
            : folderPath;
        const cmd = `"${GODOT_EXE}" --path "${projectDir}"`;
        console.log(`[LAUNCH] ${cmd}`);

        const child = exec(cmd, (err) => {
            if (err) console.error(`[ERROR] ${gameId}:`, err.message);
            delete runningGames[gameId];
        });
        runningGames[gameId] = child;
        child.unref();

        // Bring the Godot window to foreground once it appears
        focusProcessWindow(child.pid);

        jsonResponse(res, 200, { status: 'launched', game: gameId, type: 'godot' });
        return;
    }

    jsonResponse(res, 400, { error: `Unknown engine type for ${gameId}` });
}

/* ---- Close a running game ---- */
function closeGame(gameId, res) {
    const child = runningGames[gameId];
    if (child) {
        try {
            exec(`taskkill /pid ${child.pid} /T /F`, () => {});
        } catch (e) { /* ignore */ }
        delete runningGames[gameId];
    }

    jsonResponse(res, 200, { status: 'closed', game: gameId });
}

/* ---- System stats ---- */
function getSystemStats(res) {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    jsonResponse(res, 200, {
        cpu: getCpuUsage(),
        ramUsed: Math.round(usedMem / 1024 / 1024),
        ramTotal: Math.round(totalMem / 1024 / 1024)
    });
}

/* ---- Open screenshots folder ---- */
function openScreenshotsFolder(res) {
    if (!fs.existsSync(SCREENSHOTS_DIR)) {
        fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
    }

    exec(`start "" "${SCREENSHOTS_DIR}"`, (err) => {
        if (err) console.error('[ERROR] open folder:', err.message);
    });

    jsonResponse(res, 200, { status: 'opened', path: SCREENSHOTS_DIR });
}

/* ---- JSON response helper ---- */
function jsonResponse(res, code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
}

/* ---- Read POST body helper ---- */
function readBody(req, callback) {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => callback(body));
}

/** readBody variant that auto-parses JSON */
function readJsonBody(req, callback) {
    readBody(req, (raw) => {
        try { callback(JSON.parse(raw)); }
        catch { callback({}); }
    });
}

/* ============================================================
   Route modules — server/routes/*.js
   Each module exports:
     handle(req, res, url, ctx) -> true when it answered the request
     init(ctx)                  -> optional, called once after listen()
   Modules run before the built-in routes below, in file-name order,
   so a module may also replace a built-in route (e.g. /api/games).
   ============================================================ */
const routeCtx = {
    BASE_DIR, GAMES_DIR, PORT, HOST, MIME,
    settings, launch, resolveInside,
    jsonResponse, readBody, readJsonBody,
    claudeMonitor, taskManager
};
const ROUTES_DIR = path.join(BASE_DIR, 'server', 'routes');
const routeModules = [];
try {
    for (const file of fs.readdirSync(ROUTES_DIR).filter(f => f.endsWith('.js')).sort()) {
        try {
            routeModules.push({ name: file, mod: require(path.join(ROUTES_DIR, file)) });
        } catch (err) {
            console.error(`[ROUTES] Failed to load ${file}:`, err.message);
        }
    }
} catch (err) {
    if (err.code !== 'ENOENT') console.error('[ROUTES]', err.message);
}

/* ============================================================
   HTTP Server
   ============================================================ */
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const pathname = url.pathname;
    const method = req.method;

    if (lagProbe) {
        if (pathname === '/__lag') { jsonResponse(res, 200, lagProbe.report(url.searchParams.get('reset') === '1')); return; }
        lagProbe.note(req);
    }

    // ---- Route modules (server/routes/*.js) ----
    for (const { name, mod } of routeModules) {
        if (typeof mod.handle !== 'function') continue;
        try {
            if (await mod.handle(req, res, url, routeCtx)) return;
        } catch (err) {
            console.error(`[ROUTES] ${name}:`, err);
            if (!res.headersSent) jsonResponse(res, err.status || 500, { error: err.message });
            return;
        }
    }

    // ---- Studio OS APIs ----

    // GET /api/games lives in server/routes/projects.js (async, cached scanner).

    // GET /api/file?path=...
    if (pathname === '/api/file' && method === 'GET') {
        const filePath = url.searchParams.get('path');
        getFile(res, filePath);
        return;
    }

    // POST /api/tests/run-all
    if (pathname === '/api/tests/run-all' && method === 'POST') {
        runAllTests(res);
        return;
    }

    // POST /api/tests/:gameId
    const testMatch = pathname.match(/^\/api\/tests\/([a-z0-9_-]+)$/i);
    if (testMatch && method === 'POST') {
        const gameId = testMatch[1].toLowerCase();
        runTests(gameId, res);
        return;
    }

    // GET /api/running
    if (pathname === '/api/running' && method === 'GET') {
        getRunning(res);
        return;
    }

    /* ============================================================
       Claude Count API Endpoints
       (Must come BEFORE the wildcard POST /api/claude/:target launcher)
       ============================================================ */

    // GET /api/claude/agents — List all detected Claude agents
    if (pathname === '/api/claude/agents' && method === 'GET') {
        jsonResponse(res, 200, claudeMonitor.getAgents());
        return;
    }

    // GET /api/claude/agents/:pid — Single agent detail
    const agentDetailMatch = pathname.match(/^\/api\/claude\/agents\/(\d+)$/);
    if (agentDetailMatch && method === 'GET') {
        const pid = parseInt(agentDetailMatch[1], 10);
        const agent = claudeMonitor.getAgentByPid(pid);
        if (!agent) { jsonResponse(res, 404, { error: 'Agent not found' }); return; }
        jsonResponse(res, 200, agent);
        return;
    }

    // GET /api/claude/agents/:pid/logs — Full JSONL conversation history
    const agentLogsMatch = pathname.match(/^\/api\/claude\/agents\/(\d+)\/logs$/);
    if (agentLogsMatch && method === 'GET') {
        const pid = parseInt(agentLogsMatch[1], 10);
        jsonResponse(res, 200, claudeMonitor.getAgentLogs(pid));
        return;
    }

    // POST /api/claude/agents/:pid/kill — Kill a Claude process
    const agentKillMatch = pathname.match(/^\/api\/claude\/agents\/(\d+)\/kill$/);
    if (agentKillMatch && method === 'POST') {
        const pid = parseInt(agentKillMatch[1], 10);
        const result = await claudeMonitor.killAgent(pid);
        jsonResponse(res, result.ok ? 200 : 500, result);
        return;
    }

    // POST /api/claude/agents/:pid/focus — Bring terminal window to foreground
    const agentFocusMatch = pathname.match(/^\/api\/claude\/agents\/(\d+)\/focus$/);
    if (agentFocusMatch && method === 'POST') {
        const pid = parseInt(agentFocusMatch[1], 10);
        jsonResponse(res, 200, claudeMonitor.focusAgent(pid));
        return;
    }

    // POST /api/claude/agents/:pid/archive — Remove from display
    const agentArchiveMatch = pathname.match(/^\/api\/claude\/agents\/(\d+)\/archive$/);
    if (agentArchiveMatch && method === 'POST') {
        const pid = parseInt(agentArchiveMatch[1], 10);
        jsonResponse(res, 200, claudeMonitor.archiveAgent(pid));
        return;
    }

    // POST /api/claude/agents/:pid/input — Inject text input into Claude terminal
    const agentInputMatch = pathname.match(/^\/api\/claude\/agents\/(\d+)\/input$/);
    if (agentInputMatch && method === 'POST') {
        const pid = parseInt(agentInputMatch[1], 10);
        readJsonBody(req, async (body) => {
            const text = body.text;
            if (!text || typeof text !== 'string' || !text.trim()) {
                jsonResponse(res, 400, { ok: false, error: 'Text is required' });
                return;
            }
            // Resolve console PID: Claude Code runs as child of terminal
            const agent = claudeMonitor.getAgentByPid(pid);
            const consolePid = agent ? (agent.parentPid || pid) : pid;
            console.log(`[Input] Injecting into PID ${consolePid} (agent PID ${pid}, parent ${agent?.parentPid})`);
            const result = await sendInputToProcess(consolePid, text.trim());
            if (!result.ok) console.log(`[Input] Failed: ${result.error}`);
            jsonResponse(res, result.ok ? 200 : 500, result);
        });
        return;
    }

    // POST /api/claude/refresh — Force immediate process re-scan
    if (pathname === '/api/claude/refresh' && method === 'POST') {
        const result = await claudeMonitor.refresh();
        jsonResponse(res, 200, result);
        return;
    }

    // GET /api/claude/events — SSE endpoint for real-time agent updates
    if (pathname === '/api/claude/events' && method === 'GET') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
        });
        claudeMonitor.addSSEClient(res);
        // Heartbeat to keep connection alive
        const heartbeat = setInterval(() => {
            try { res.write(': heartbeat\n\n'); } catch { clearInterval(heartbeat); }
        }, 15000);
        req.on('close', () => clearInterval(heartbeat));
        return;
    }

    // --- Claude Count Task Endpoints ---

    // GET /api/claude/tasks — List all tasks
    if (pathname === '/api/claude/tasks' && method === 'GET') {
        jsonResponse(res, 200, taskManager.getAll());
        return;
    }

    // POST /api/claude/tasks — Create task
    if (pathname === '/api/claude/tasks' && method === 'POST') {
        readJsonBody(req, (body) => {
            const result = taskManager.create(body);
            jsonResponse(res, result.ok ? 201 : 400, result);
        });
        return;
    }

    // PUT /api/claude/tasks/:id — Update task
    const taskUpdateMatch = pathname.match(/^\/api\/claude\/tasks\/([a-f0-9-]+)$/);
    if (taskUpdateMatch && method === 'PUT') {
        readJsonBody(req, (body) => {
            const result = taskManager.update(taskUpdateMatch[1], body);
            jsonResponse(res, result.ok ? 200 : 404, result);
        });
        return;
    }

    // DELETE /api/claude/tasks/:id — Delete task
    const taskDeleteMatch = pathname.match(/^\/api\/claude\/tasks\/([a-f0-9-]+)$/);
    if (taskDeleteMatch && method === 'DELETE') {
        const result = taskManager.delete(taskDeleteMatch[1]);
        jsonResponse(res, result.ok ? 200 : 404, result);
        return;
    }

    // POST /api/claude/tasks/:id/assign — Assign agent to task
    const taskAssignMatch = pathname.match(/^\/api\/claude\/tasks\/([a-f0-9-]+)\/assign$/);
    if (taskAssignMatch && method === 'POST') {
        readJsonBody(req, (body) => {
            const result = taskManager.assignAgent(taskAssignMatch[1], body.agentPid);
            jsonResponse(res, result.ok ? 200 : 404, result);
        });
        return;
    }

    // --- Claude Count Mobile Server Endpoints ---

    // GET /api/claude/mobile/status
    if (pathname === '/api/claude/mobile/status' && method === 'GET') {
        jsonResponse(res, 200, mobileServer.getStatus());
        return;
    }

    // POST /api/claude/mobile/start
    if (pathname === '/api/claude/mobile/start' && method === 'POST') {
        mobileServer.start();
        jsonResponse(res, 200, { ok: true, status: mobileServer.getStatus() });
        return;
    }

    // POST /api/claude/mobile/stop
    if (pathname === '/api/claude/mobile/stop' && method === 'POST') {
        mobileServer.stop();
        jsonResponse(res, 200, { ok: true });
        return;
    }

    // POST /api/claude/mobile/token/regen — Regenerate access token
    if (pathname === '/api/claude/mobile/token/regen' && method === 'POST') {
        const newToken = tokenStore.regenerate();
        jsonResponse(res, 200, { ok: true, token: newToken });
        return;
    }

    // GET /api/claude/mobile/token — Get current token
    if (pathname === '/api/claude/mobile/token' && method === 'GET') {
        jsonResponse(res, 200, { token: tokenStore.getToken() });
        return;
    }

    // POST /api/claude/:target — Launch Claude Code in a new terminal
    // (MUST be AFTER all specific /api/claude/* routes to avoid collisions)
    const claudeMatch = pathname.match(/^\/api\/claude\/([a-z0-9_-]+)$/i);
    if (claudeMatch && method === 'POST') {
        const target = claudeMatch[1].toLowerCase();
        const SPECIAL_TARGETS = {
            lumina: BASE_DIR,
            hunyuan: settings.get().comfyui.dir
        };
        let folderPath;
        if (SPECIAL_TARGETS[target]) {
            folderPath = SPECIAL_TARGETS[target];
        } else {
            const folderName = GAME_FOLDERS[target];
            if (!folderName) {
                jsonResponse(res, 404, { error: `Unknown target: ${target}` });
                return;
            }
            folderPath = path.join(GAMES_DIR, folderName);
        }
        try {
            await launch.openClaude(folderPath, { skipPermissions: !!settings.get().claude.skipPermissions, title: target });
            jsonResponse(res, 200, { status: 'launched', target: target });
        } catch (err) {
            jsonResponse(res, err.status || 500, { error: err.message });
        }
        return;
    }

    // POST /api/open-terminal-path { root: 'project'|'development'|'comfyui', path } — terminal in any folder under a root
    if (pathname === '/api/open-terminal-path' && method === 'POST') {
        readJsonBody(req, async (payload) => {
            const roots = { project: BASE_DIR, development: path.dirname(BASE_DIR), comfyui: settings.get().comfyui.dir };
            const dir = resolveInside(roots[payload.root] || roots.development, payload.path || '');
            if (!dir) { jsonResponse(res, 403, { error: 'Access denied' }); return; }
            try { await launch.openTerminal(dir); jsonResponse(res, 200, { status: 'opened' }); }
            catch (err) { jsonResponse(res, err.status || 500, { error: err.message }); }
        });
        return;
    }

    // POST /api/open-terminal|open-vscode|open-folder/:folder — act on a folder inside games/
    const folderActionMatch = pathname.match(/^\/api\/open-(terminal|vscode|folder)\/([^/]+)$/i);
    if (folderActionMatch && method === 'POST') {
        const action = folderActionMatch[1].toLowerCase();
        let folderName;
        try { folderName = decodeURIComponent(folderActionMatch[2]); } catch { folderName = null; }
        const folderPath = folderName ? resolveInside(GAMES_DIR, folderName) : null;
        if (!folderPath || folderPath === path.resolve(GAMES_DIR)) {
            jsonResponse(res, 400, { error: 'Invalid folder' });
            return;
        }
        try {
            if (action === 'terminal') await launch.openTerminal(folderPath);
            else if (action === 'vscode') await launch.openVSCode(folderPath);
            else launch.openInExplorer(folderPath);
            jsonResponse(res, 200, { status: 'opened', folder: folderName });
        } catch (err) {
            jsonResponse(res, err.status || 500, { error: err.message });
        }
        return;
    }

    // ---- 3D Asset Index APIs ----

    // GET /api/assets/3d — return 3D asset index
    if (pathname === '/api/assets/3d' && method === 'GET') {
        try {
            const data = fs.readFileSync(assetScanner.INDEX_PATH, 'utf8');
            const index = JSON.parse(data);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(index));
        } catch (e) {
            jsonResponse(res, 200, { version: 1, assetCount: 0, assets: [] });
        }
        return;
    }

    // POST /api/assets/rebuild-3d-index — rescan and rebuild
    if (pathname === '/api/assets/rebuild-3d-index' && method === 'POST') {
        try {
            const index = assetScanner.scan();
            jsonResponse(res, 200, { status: 'rebuilt', assetCount: index.assetCount });
        } catch (e) {
            jsonResponse(res, 500, { error: e.message });
        }
        return;
    }

    // ---- Asset Pipeline APIs ----

    // GET /api/assets — return catalog
    if (pathname === '/api/assets' && method === 'GET') {
        const catalog = assetSync.readJson(assetSync.CATALOG_PATH);
        if (!catalog) {
            jsonResponse(res, 200, { generated: null, assetCount: 0, assets: [] });
        } else {
            jsonResponse(res, 200, catalog);
        }
        return;
    }

    // GET /api/assets/sync-status — per-game sync overview
    if (pathname === '/api/assets/sync-status' && method === 'GET') {
        const games = assetSync.discoverGames();
        const catalog = assetSync.readJson(assetSync.CATALOG_PATH) || { assets: [] };
        const statuses = games.filter(g => g.sharedAssets && g.sharedAssets.enabled).map(g => {
            const syncState = assetSync.loadSyncState(g.dirPath);
            const eligible = assetSync.matchAssets(catalog, g.sharedAssets.pools[0] || {}, g.sharedAssets.exclude || []);
            return {
                id: g.id,
                folder: g.folder,
                eligible: eligible.length,
                synced: Object.keys(syncState.syncedAssets).length,
                lastSync: syncState.lastSync
            };
        });
        jsonResponse(res, 200, { games: statuses });
        return;
    }

    // POST /api/assets/sync/:gameId — trigger sync for a game
    const syncMatch = pathname.match(/^\/api\/assets\/sync\/([a-z0-9_-]+)$/i);
    if (syncMatch && method === 'POST') {
        const gameId = syncMatch[1].toLowerCase();
        const execute = url.searchParams.get('execute') === 'true';
        const games = assetSync.discoverGames();
        const game = games.find(g => g.id === gameId);
        if (!game) {
            jsonResponse(res, 404, { error: `Game not found: ${gameId}` });
            return;
        }
        let catalog = assetSync.readJson(assetSync.CATALOG_PATH);
        if (!catalog) catalog = assetSync.rebuildCatalog();
        const result = assetSync.syncGame(game, catalog, { execute, force: false, filterAssetId: null });
        jsonResponse(res, 200, result);
        return;
    }

    // POST /api/assets/rebuild-catalog — rebuild catalog.json
    if (pathname === '/api/assets/rebuild-catalog' && method === 'POST') {
        const catalog = assetSync.rebuildCatalog();
        jsonResponse(res, 200, { status: 'rebuilt', assetCount: catalog.assetCount });
        return;
    }

    // GET /api/assets/packages — return all packages with enriched data
    if (pathname === '/api/assets/packages' && method === 'GET') {
        const pkgData = assetSync.loadPackages();
        const catalog = assetSync.readJson(assetSync.CATALOG_PATH) || { assets: [] };
        const catalogIds = new Set(catalog.assets.map(a => a.id));
        const enriched = pkgData.packages.map(pkg => {
            const missing = (pkg.assets || []).filter(aid => !catalogIds.has(aid));
            return {
                id: pkg.id,
                name: pkg.name,
                description: pkg.description || '',
                dimension: pkg.dimension || '',
                category: pkg.category || '',
                theme: pkg.theme || '',
                assetCount: (pkg.assets || []).length,
                missingAssets: missing,
                created: pkg.created || null,
                updated: pkg.updated || null
            };
        });
        jsonResponse(res, 200, { packages: enriched });
        return;
    }

    // POST /api/games/:gameId/packages — update a game's subscribed packages
    const pkgMatch = pathname.match(/^\/api\/games\/([a-z0-9_-]+)\/packages$/i);
    if (pkgMatch && method === 'POST') {
        const gameId = pkgMatch[1].toLowerCase();
        const folderName = GAME_FOLDERS[gameId];
        if (!folderName) {
            jsonResponse(res, 404, { error: `Unknown game: ${gameId}` });
            return;
        }
        readBody(req, (body) => {
            let payload;
            try {
                payload = JSON.parse(body);
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON' });
                return;
            }
            if (!Array.isArray(payload.packages)) {
                jsonResponse(res, 400, { error: 'packages must be an array' });
                return;
            }
            const configPath = path.join(GAMES_DIR, folderName, 'game.config.json');
            let config = {};
            try {
                config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            } catch (e) { /* no config yet */ }
            if (!config.sharedAssets) {
                config.sharedAssets = { enabled: true };
            }
            config.sharedAssets.packages = payload.packages;
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
            jsonResponse(res, 200, { status: 'updated', game: gameId, packages: payload.packages });
        });
        return;
    }

    // ---- Legacy APIs ----

    // API: launch game
    const launchMatch = pathname.match(/^\/launch\/([a-z0-9_-]+)$/i);
    if (launchMatch) {
        const gameId = launchMatch[1].toLowerCase();
        launchGame(gameId, res);
        return;
    }

    // API: close game
    const closeMatch = pathname.match(/^\/close-game\/([a-z0-9_-]+)$/i);
    if (closeMatch) {
        const gameId = closeMatch[1].toLowerCase();
        closeGame(gameId, res);
        return;
    }

    // API: system stats
    if (pathname === '/system-stats') {
        getSystemStats(res);
        return;
    }

    // API: open screenshots folder
    if (pathname === '/open-folder/screenshots') {
        openScreenshotsFolder(res);
        return;
    }

    // ---- File Browser APIs ----

    // GET /api/browse?dir=relative/path&root=project|development — list directory contents
    if (pathname === '/api/browse' && method === 'GET') {
        const rootParam = url.searchParams.get('root') || 'project';
        const BROWSE_ROOTS = {
            'project': BASE_DIR,
            'development': path.dirname(BASE_DIR),
            'comfyui': settings.get().comfyui.dir,
        };
        const rootDir = BROWSE_ROOTS[rootParam] || BASE_DIR;
        const dir = url.searchParams.get('dir') || '';
        const absDir = path.resolve(rootDir, dir);

        // Security: must be within the selected root
        if (!isInsideDir(rootDir, absDir)) {
            jsonResponse(res, 403, { error: 'Access denied' });
            return;
        }

        const SKIP_DIRS = new Set(['.git', 'node_modules', '.godot', '.import']);
        try {
            // Async + one stat per entry (stat follows symlinks/junctions): a 2,000-file
            // ComfyUI output folder used to block the Electron main process for ~70 ms.
            const entries = await fs.promises.readdir(absDir, { withFileTypes: true });
            const stats = await mapLimit(entries, 32, (e) =>
                fs.promises.stat(path.join(absDir, e.name)).catch(() => null));
            const loops = await linkLoopsIn(rootDir, dir, absDir, entries);
            const result = [];
            entries.forEach((e, i) => {
                const st = stats[i];
                let isDir = e.isDirectory();
                if (e.isSymbolicLink()) {
                    if (!st) return;            // broken link: hidden, as before
                    if (loops.has(e.name)) return; // link back onto the current path: hidden (cycle)
                    isDir = st.isDirectory();
                }
                if (e.name.startsWith('.') && isDir && SKIP_DIRS.has(e.name)) return;
                const entryPath = dir ? dir + '/' + e.name : e.name;
                result.push({
                    name: e.name,
                    type: isDir ? 'dir' : 'file',
                    path: entryPath.replace(/\\/g, '/'),
                    size: st && !isDir ? st.size : null,
                    mtime: st ? st.mtime.toISOString() : null,
                    ext: !isDir ? path.extname(e.name).toLowerCase() : null
                });
            });
            // One collator instead of localeCompare(..., options) per comparison (same order, far cheaper)
            result.sort((a, b) => {
                if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
                return BROWSE_COLLATOR.compare(a.name, b.name);
            });

            jsonResponse(res, 200, { dir: dir, entries: result });
        } catch (e) {
            jsonResponse(res, 404, { error: 'Directory not found: ' + dir });
        }
        return;
    }

    // POST /api/assets/approve — copy staging asset to shared_assets
    if (pathname === '/api/assets/approve' && method === 'POST') {
        readBody(req, (body) => {
            let payload;
            try { payload = JSON.parse(body); } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON' });
                return;
            }
            const { sourcePath, targetDir } = payload;
            if (!sourcePath) {
                jsonResponse(res, 400, { error: 'sourcePath required' });
                return;
            }
            const srcAbs = path.resolve(BASE_DIR, sourcePath);
            const dstDirAbs = path.resolve(BASE_DIR, targetDir || 'shared_assets/3d');

            if (!isInsideDir(BASE_DIR, srcAbs) || !isInsideDir(BASE_DIR, dstDirAbs)) {
                jsonResponse(res, 403, { error: 'Access denied' });
                return;
            }
            if (!fs.existsSync(srcAbs)) {
                jsonResponse(res, 404, { error: 'Source file not found' });
                return;
            }

            fs.mkdirSync(dstDirAbs, { recursive: true });
            const dstPath = path.join(dstDirAbs, path.basename(sourcePath));
            fs.copyFileSync(srcAbs, dstPath);

            // Also copy preview image if exists (.glb.png pattern)
            const previewSrc = srcAbs + '.png';
            if (fs.existsSync(previewSrc)) {
                fs.copyFileSync(previewSrc, dstPath + '.png');
            }

            jsonResponse(res, 200, {
                status: 'approved',
                source: sourcePath,
                destination: path.relative(BASE_DIR, dstPath).replace(/\\/g, '/')
            });
        });
        return;
    }

    // POST /api/assets/delete — delete file(s) within allowed directories
    if (pathname === '/api/assets/delete' && method === 'POST') {
        readBody(req, (body) => {
            let payload;
            try { payload = JSON.parse(body); } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON' });
                return;
            }
            const paths = Array.isArray(payload.paths) ? payload.paths : (payload.path ? [payload.path] : []);
            if (paths.length === 0) {
                jsonResponse(res, 400, { error: 'No paths provided' });
                return;
            }

            // Resolve the root directory based on browse root
            const DELETE_ROOTS = {
                'project': BASE_DIR,
                'development': path.dirname(BASE_DIR),
                'comfyui': settings.get().comfyui.dir,
            };
            const rootParam = payload.root || 'project';
            const rootDir = DELETE_ROOTS[rootParam];
            if (!rootDir) {
                jsonResponse(res, 400, { error: 'Invalid root: ' + rootParam });
                return;
            }

            const results = [];
            for (const p of paths) {
                const normalized = path.normalize(p).replace(/\\/g, '/');
                if (normalized.indexOf('..') !== -1) {
                    results.push({ path: p, error: 'Path traversal not allowed' });
                    continue;
                }
                const absPath = path.resolve(rootDir, normalized);
                if (!isInsideDir(rootDir, absPath)) {
                    results.push({ path: p, error: 'Access denied' });
                    continue;
                }
                // Safety: only allow deletion within assets/ or output/ directories
                if (!normalized.startsWith('assets/') && !normalized.startsWith('output/')) {
                    results.push({ path: p, error: 'Deletion only allowed within assets/ or output/ directories' });
                    continue;
                }
                try {
                    const st = fs.statSync(absPath);
                    if (st.isDirectory()) {
                        fs.rmSync(absPath, { recursive: true, force: true });
                    } else {
                        fs.unlinkSync(absPath);
                    }
                    results.push({ path: p, status: 'deleted' });
                } catch (e) {
                    results.push({ path: p, error: e.message });
                }
            }
            const deleted = results.filter(r => r.status === 'deleted').length;
            const errors = results.filter(r => r.error).length;
            jsonResponse(res, 200, { deleted, errors, results });
        });
        return;
    }

    // POST /api/open-path — open any path in Explorer
    if (pathname === '/api/open-path' && method === 'POST') {
        readBody(req, (body) => {
            let payload;
            try { payload = JSON.parse(body); } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON' });
                return;
            }
            // Accept `path` (preferred) or legacy `filePath`, relative to an optional browse root
            const targetPath = payload.path || payload.filePath || '';
            const OPEN_ROOTS = {
                project: BASE_DIR,
                development: path.dirname(BASE_DIR),
                comfyui: settings.get().comfyui.dir
            };
            const rootDir = OPEN_ROOTS[payload.root] || BASE_DIR;
            const absPath = resolveInside(rootDir, targetPath);
            if (!absPath) {
                jsonResponse(res, 403, { error: 'Access denied' });
                return;
            }
            try {
                // Files are selected in their folder; folders are opened
                launch.openInExplorer(absPath);
                jsonResponse(res, 200, { status: 'opened', path: targetPath });
            } catch (err) {
                jsonResponse(res, err.status || 500, { error: err.message });
            }
        });
        return;
    }

    // GET /api/browse-file?path=relative/path&root=comfyui — serve a file from any browse root
    if (pathname === '/api/browse-file' && method === 'GET') {
        const rootParam = url.searchParams.get('root') || 'project';
        const BROWSE_ROOTS = {
            'project': BASE_DIR,
            'development': path.dirname(BASE_DIR),
            'comfyui': settings.get().comfyui.dir,
        };
        const rootDir = BROWSE_ROOTS[rootParam] || BASE_DIR;
        const filePath = url.searchParams.get('path') || '';
        const absPath = path.resolve(rootDir, filePath);

        if (!isInsideDir(rootDir, absPath)) {
            jsonResponse(res, 403, { error: 'Access denied' });
            return;
        }

        const ext = path.extname(absPath).toLowerCase();
        fs.readFile(absPath, (err, data) => {
            if (err) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
            res.end(data);
        });
        return;
    }

    // ---- Pipeline Asset Tracker APIs ----

    const PIPELINE_DIR = path.join(BASE_DIR, 'pipeline');
    const TRACKER_PATH = path.join(PIPELINE_DIR, 'tracker.json');
    const CONCEPTS_UNAPPROVED = path.join(PIPELINE_DIR, 'concepts', 'unapproved');
    const CONCEPTS_APPROVED = path.join(PIPELINE_DIR, 'concepts', 'approved');
    const CONCEPTS_REJECTED = path.join(PIPELINE_DIR, 'concepts', 'rejected');
    const CONCEPTS_GENERATED = path.join(PIPELINE_DIR, 'concepts', 'generated');
    const COMFYUI_OUTPUT = path.join(BASE_DIR, 'assets', 'models', 'hunyuan', 'comfyui-output');
    const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

    /** Scan generated folder for images — checks both flat files and subfolders */
    function scanGeneratedImages(dir) {
        const results = []; // [{filename, actualPath, subfolder}]
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isFile() && IMAGE_EXTS.includes(path.extname(entry.name).toLowerCase())) {
                    results.push({ filename: entry.name, actualPath: path.join(dir, entry.name), subfolder: null });
                } else if (entry.isDirectory()) {
                    try {
                        for (const sf of fs.readdirSync(path.join(dir, entry.name))) {
                            if (IMAGE_EXTS.includes(path.extname(sf).toLowerCase())) {
                                results.push({ filename: sf, actualPath: path.join(dir, entry.name, sf), subfolder: entry.name });
                            }
                        }
                    } catch {}
                }
            }
        } catch {}
        return results;
    }

    /** Find matching GLB for a concept name — checks subfolder first, then ComfyUI output */
    function findModelForConcept(baseName) {
        const candidates = [baseName + '.glb', baseName + '_1.glb'];
        const subDir = path.join(CONCEPTS_GENERATED, baseName);
        // Check subfolder first
        if (fs.existsSync(subDir)) {
            for (const c of candidates) {
                const p = path.join(subDir, c);
                if (fs.existsSync(p)) return { glbFile: c, glbPath: p, location: 'subfolder' };
            }
        }
        // Fall back to ComfyUI output
        for (const c of candidates) {
            const p = path.join(COMFYUI_OUTPUT, c);
            if (fs.existsSync(p)) return { glbFile: c, glbPath: p, location: 'comfyui' };
        }
        return null;
    }

    const PIPELINE_STAGES = [
        'concept', 'curated', 'queued', 'converting', 'raw',
        'modeling', 'rigging', 'review', 'approved', 'synced'
    ];

    function readTracker() {
        try {
            return JSON.parse(fs.readFileSync(TRACKER_PATH, 'utf8'));
        } catch {
            return { schemaVersion: 1, stages: PIPELINE_STAGES, assets: {} };
        }
    }

    function writeTracker(tracker) {
        fs.writeFileSync(TRACKER_PATH, JSON.stringify(tracker, null, 2));
    }

    // ---- Concept Metadata (per-image flags: starred, games, packages) ----
    const METADATA_PATH = path.join(PIPELINE_DIR, 'concepts', 'metadata.json');
    const CONCEPT_STAGE_ORDER = { unapproved: 0, approved: 1, generated: 2, rejected: -1 };
    const CONCEPT_FOLDER_MAP = {
        'unapproved': CONCEPTS_UNAPPROVED,
        'approved': CONCEPTS_APPROVED,
        'rejected': CONCEPTS_REJECTED,
        'generated': CONCEPTS_GENERATED
    };

    function readConceptMeta() {
        try {
            return JSON.parse(fs.readFileSync(METADATA_PATH, 'utf8'));
        } catch {
            return { schemaVersion: 1, images: {}, packages: {} };
        }
    }

    function writeConceptMeta(meta) {
        fs.writeFileSync(METADATA_PATH, JSON.stringify(meta, null, 2));
    }

    function getImageMeta(meta, filename) {
        return meta.images[filename] || { starred: false, games: [], packages: [], farthestStage: 'unapproved' };
    }

    function updateFarthestStage(meta, filename, newFolder) {
        const entry = meta.images[filename] || { starred: false, games: [], packages: [], farthestStage: 'unapproved' };
        const currentOrd = CONCEPT_STAGE_ORDER[entry.farthestStage] || 0;
        const newOrd = CONCEPT_STAGE_ORDER[newFolder] || 0;
        if (newOrd > currentOrd) {
            entry.farthestStage = newFolder;
        }
        meta.images[filename] = entry;
    }

    // ---- Art Inbox (drop folder for new concept art, sorted into the pipeline from Lumina) ----
    const INBOX_DIR = path.join(PIPELINE_DIR, 'inbox');
    const INBOX_DESTS = ['unapproved', 'approved', 'rejected'];
    const CONCEPT_CATEGORIES = ['characters', 'enemies', 'creatures', 'weapons', 'props', 'environment', 'vehicles', 'effects', 'ui', 'uncategorized'];

    /** True if a concept image with this filename already exists in any concept folder */
    function conceptFileExists(filename) {
        const baseName = filename.replace(/\.[^.]+$/, '');
        for (const dir of Object.values(CONCEPT_FOLDER_MAP)) {
            if (fs.existsSync(path.join(dir, filename))) return true;
        }
        return fs.existsSync(path.join(CONCEPTS_GENERATED, baseName, filename));
    }

    // GET /api/pipeline/inbox — list images waiting to be sorted
    if (pathname === '/api/pipeline/inbox' && method === 'GET') {
        try {
            if (!fs.existsSync(INBOX_DIR)) fs.mkdirSync(INBOX_DIR, { recursive: true });
            const images = fs.readdirSync(INBOX_DIR)
                .filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase()))
                .map(f => {
                    const stat = fs.statSync(path.join(INBOX_DIR, f));
                    return {
                        filename: f,
                        size: stat.size,
                        modified: stat.mtime.toISOString(),
                        url: `/api/pipeline/inbox/image?file=${encodeURIComponent(f)}`
                    };
                })
                .sort((a, b) => a.modified.localeCompare(b.modified));
            jsonResponse(res, 200, { dir: INBOX_DIR, images, categories: CONCEPT_CATEGORIES });
        } catch (e) {
            jsonResponse(res, 500, { error: e.message });
        }
        return;
    }

    // GET /api/pipeline/inbox/image?file=... — serve an inbox image
    if (pathname === '/api/pipeline/inbox/image' && method === 'GET') {
        const file = url.searchParams.get('file');
        if (!file) { res.writeHead(400); res.end('Bad request'); return; }
        const absPath = path.resolve(INBOX_DIR, file);
        if (!absPath.startsWith(path.resolve(INBOX_DIR) + path.sep)) {
            res.writeHead(403); res.end('Access denied'); return;
        }
        fs.readFile(absPath, (err, data) => {
            if (err) { res.writeHead(404); res.end('Not found'); return; }
            res.writeHead(200, { 'Content-Type': MIME[path.extname(absPath).toLowerCase()] || 'application/octet-stream' });
            res.end(data);
        });
        return;
    }

    // POST /api/pipeline/inbox/sort — rename + tag an inbox image and move it into a concept folder
    // Body: { file, name, games: [gameId], category, starred, dest: 'unapproved'|'approved'|'rejected' }
    if (pathname === '/api/pipeline/inbox/sort' && method === 'POST') {
        readJsonBody(req, (body) => {
            const { file, name, games, category, starred, dest } = body;
            if (!file || !INBOX_DESTS.includes(dest)) {
                jsonResponse(res, 400, { error: 'file and dest (unapproved|approved|rejected) required' });
                return;
            }
            const src = path.resolve(INBOX_DIR, file);
            if (!src.startsWith(path.resolve(INBOX_DIR) + path.sep) || !fs.existsSync(src)) {
                jsonResponse(res, 404, { error: 'Inbox file not found' });
                return;
            }
            const ext = path.extname(file).toLowerCase();
            const baseName = String(name || path.basename(file, path.extname(file)))
                .trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]/g, '');
            if (!baseName) { jsonResponse(res, 400, { error: 'Name must contain letters or numbers' }); return; }
            const newFilename = baseName + ext;
            if (conceptFileExists(newFilename)) {
                jsonResponse(res, 409, { error: `"${newFilename}" already exists in the pipeline — pick another name` });
                return;
            }
            try {
                fs.renameSync(src, path.join(CONCEPT_FOLDER_MAP[dest], newFilename));
                const meta = readConceptMeta();
                meta.images[newFilename] = {
                    starred: !!starred,
                    games: Array.isArray(games) ? games : [],
                    packages: [],
                    category: CONCEPT_CATEGORIES.includes(category) ? category : 'uncategorized',
                    farthestStage: 'unapproved',
                    source: 'inbox',
                    originalName: file,
                    importedAt: new Date().toISOString().slice(0, 16) + 'Z'
                };
                updateFarthestStage(meta, newFilename, dest);
                writeConceptMeta(meta);
                jsonResponse(res, 200, { ok: true, filename: newFilename, folder: dest, metadata: meta.images[newFilename] });
            } catch (e) {
                jsonResponse(res, 500, { error: e.message });
            }
        });
        return;
    }

    // POST /api/pipeline/inbox/open — reveal the inbox folder in Explorer
    if (pathname === '/api/pipeline/inbox/open' && method === 'POST') {
        if (!fs.existsSync(INBOX_DIR)) fs.mkdirSync(INBOX_DIR, { recursive: true });
        exec(`explorer "${INBOX_DIR}"`);
        jsonResponse(res, 200, { ok: true, dir: INBOX_DIR });
        return;
    }

    // ---- Model Flags & Collections (stars, polish, game tags for 3D models — stored on disk) ----
    // Keys are "<root>:<relative/path>" so the same filename under different browse roots stays distinct.
    const MODEL_FLAGS_PATH = path.join(PIPELINE_DIR, 'model-flags.json');
    const MODEL_ROOTS = {
        'comfyui': settings.get().comfyui.dir,
        'project': BASE_DIR,
        'development': path.dirname(BASE_DIR)
    };
    // Folders scanned for models when building a game / highlights collection
    const MODEL_SCAN_DIRS = [
        ['comfyui', 'output'],
        ['project', 'assets/models'],
        ['project', 'pipeline/concepts/generated'],
        ['project', 'shared_assets/3d']
    ];
    const MODEL_FILE_EXTS = ['.glb', '.gltf', '.fbx', '.obj'];
    const UNTEXTURED_VARIANT_RE = /_0000\d+_?$/;

    function readModelFlags() {
        try {
            return JSON.parse(fs.readFileSync(MODEL_FLAGS_PATH, 'utf8'));
        } catch {
            return { schemaVersion: 1, migrated: false, models: {} };
        }
    }

    function writeModelFlags(store) {
        fs.writeFileSync(MODEL_FLAGS_PATH, JSON.stringify(store, null, 2));
    }

    function resolveModelKey(key) {
        const m = /^([a-z]+):(.+)$/.exec(key || '');
        if (!m || !MODEL_ROOTS[m[1]]) return null;
        const rootDir = path.resolve(MODEL_ROOTS[m[1]]);
        const abs = path.resolve(rootDir, m[2]);
        if (!abs.startsWith(rootDir + path.sep)) return null;
        return { root: m[1], rel: m[2], abs };
    }

    /** Concept art tags by lowercase base name — models inherit games/stars from their concept image */
    function getConceptTags() {
        const tags = {};
        const meta = readConceptMeta();
        for (const [filename, entry] of Object.entries(meta.images || {})) {
            if ((entry.games && entry.games.length) || entry.starred) {
                tags[filename.replace(/\.[^.]+$/, '').toLowerCase()] = { games: entry.games || [], starred: !!entry.starred };
            }
        }
        return tags;
    }

    /** "princess1_1.glb" → concept "princess1"; tries the exact base name first */
    function conceptTagsForModel(fileName, conceptTags) {
        const base = fileName.replace(/\.[^.]+$/, '').toLowerCase();
        return conceptTags[base] || conceptTags[base.replace(/_\d+$/, '')] || null;
    }

    // Cycle-safe by construction: readdir dirents report junctions/symlinks as links (not
    // directories), so links are never descended (see docs/fix-reports/lockups.md, Symlink loop).
    function walkModels(rootKey, relDir, depth, out) {
        if (depth > 4) return;
        const absDir = path.join(MODEL_ROOTS[rootKey], relDir);
        let entries;
        try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const rel = relDir + '/' + e.name;
            if (e.isDirectory()) {
                if (e.name.startsWith('.') || e.name === 'temp') continue;
                walkModels(rootKey, rel, depth + 1, out);
                continue;
            }
            const ext = path.extname(e.name).toLowerCase();
            if (!MODEL_FILE_EXTS.includes(ext)) continue;
            if (UNTEXTURED_VARIANT_RE.test(e.name.replace(/\.[^.]+$/, ''))) continue;
            out.push({ root: rootKey, path: rel, name: e.name, ext, abs: path.join(absDir, e.name) });
        }
    }

    /** All known models with effective tags (own tags ∪ concept tags) */
    function collectTaggedModels() {
        const store = readModelFlags();
        const conceptTags = getConceptTags();
        const found = [];
        for (const [rootKey, dir] of MODEL_SCAN_DIRS) walkModels(rootKey, dir, 0, found);
        const seen = new Set(found.map(f => f.root + ':' + f.path));
        // Flagged models outside the scanned folders
        for (const key of Object.keys(store.models)) {
            if (seen.has(key)) continue;
            const r = resolveModelKey(key);
            if (r && fs.existsSync(r.abs)) {
                found.push({ root: r.root, path: r.rel, name: path.basename(r.rel), ext: path.extname(r.rel).toLowerCase(), abs: r.abs });
            }
        }
        return found.map(f => {
            const key = f.root + ':' + f.path;
            const own = store.models[key] || {};
            const concept = conceptTagsForModel(f.name, conceptTags);
            const conceptGames = concept ? concept.games : [];
            const ownGames = own.games || [];
            let size = null, mtime = null;
            try { const st = fs.statSync(f.abs); size = st.size; mtime = st.mtime.toISOString(); } catch {}
            return {
                key, root: f.root, path: f.path, name: f.name, ext: f.ext, type: 'file', size, mtime,
                games: Array.from(new Set(ownGames.concat(conceptGames))),
                ownGames, conceptGames,
                starred: !!own.starred || !!(concept && concept.starred),
                polish: !!own.polish
            };
        });
    }

    // GET /api/models/flags — stored model flags + concept tags models inherit
    if (pathname === '/api/models/flags' && method === 'GET') {
        const store = readModelFlags();
        jsonResponse(res, 200, { models: store.models, migrated: !!store.migrated, conceptTags: getConceptTags() });
        return;
    }

    // PUT /api/models/flags — { keys: [...], starred?, polish?, addGames?: [], removeGames?: [] }
    if (pathname === '/api/models/flags' && method === 'PUT') {
        readJsonBody(req, (body) => {
            const keys = Array.isArray(body.keys) ? body.keys : [];
            if (!keys.length || !keys.every(k => resolveModelKey(k))) {
                jsonResponse(res, 400, { error: 'keys must be "<root>:<path>" model references' });
                return;
            }
            const store = readModelFlags();
            const updated = {};
            for (const key of keys) {
                const entry = store.models[key] || {};
                if (typeof body.starred === 'boolean') entry.starred = body.starred;
                if (typeof body.polish === 'boolean') entry.polish = body.polish;
                let games = entry.games || [];
                if (Array.isArray(body.addGames)) games = Array.from(new Set(games.concat(body.addGames)));
                if (Array.isArray(body.removeGames)) games = games.filter(g => !body.removeGames.includes(g));
                entry.games = games;
                if (!entry.starred) delete entry.starred;
                if (!entry.polish) delete entry.polish;
                if (!entry.games.length) delete entry.games;
                if (Object.keys(entry).length) store.models[key] = entry; else delete store.models[key];
                updated[key] = store.models[key] || {};
            }
            writeModelFlags(store);
            jsonResponse(res, 200, { ok: true, models: updated });
        });
        return;
    }

    // POST /api/models/flags/migrate — import old browser-stored flags ({ path: {starred, polish} }, no root)
    if (pathname === '/api/models/flags/migrate' && method === 'POST') {
        readJsonBody(req, (body) => {
            const legacy = body.legacy || {};
            const store = readModelFlags();
            const unresolved = [];
            let imported = 0;
            for (const [rel, flags] of Object.entries(legacy)) {
                const root = Object.keys(MODEL_ROOTS).find(r => {
                    const resolved = resolveModelKey(r + ':' + rel);
                    return resolved && fs.existsSync(resolved.abs);
                });
                if (!root) { unresolved.push(rel); continue; }
                const key = root + ':' + rel;
                const entry = store.models[key] || {};
                if (flags.starred) entry.starred = true;
                if (flags.polish) entry.polish = true;
                store.models[key] = entry;
                imported++;
            }
            store.migrated = true;
            writeModelFlags(store);
            jsonResponse(res, 200, { ok: true, imported, unresolved });
        });
        return;
    }

    // GET /api/models/collection?game=<id> | ?starred=1 — models for a game or highlights, plus counts
    if (pathname === '/api/models/collection' && method === 'GET') {
        try {
            const game = url.searchParams.get('game');
            const starred = url.searchParams.get('starred') === '1';
            const all = collectTaggedModels();
            const counts = { __starred: 0, __untagged: 0 };
            for (const m of all) {
                if (m.starred) counts.__starred++;
                if (!m.games.length) counts.__untagged++;
                for (const g of m.games) counts[g] = (counts[g] || 0) + 1;
            }
            let items = [];
            if (game === '__untagged') items = all.filter(m => !m.games.length);
            else if (game) items = all.filter(m => m.games.includes(game));
            else if (starred) items = all.filter(m => m.starred);
            jsonResponse(res, 200, { items, counts, total: all.length });
        } catch (e) {
            jsonResponse(res, 500, { error: e.message });
        }
        return;
    }

    // GET /api/pipeline — list all assets with optional stage filter
    if (pathname === '/api/pipeline' && method === 'GET') {
        const tracker = readTracker();
        const stageFilter = url.searchParams.get('stage');
        let assets = Object.values(tracker.assets);
        if (stageFilter) {
            assets = assets.filter(a => a.stage === stageFilter);
        }
        jsonResponse(res, 200, { stages: tracker.stages, assets, total: assets.length });
        return;
    }

    // GET /api/pipeline/stats — stage counts
    if (pathname === '/api/pipeline/stats' && method === 'GET') {
        const tracker = readTracker();
        const counts = {};
        for (const stage of PIPELINE_STAGES) counts[stage] = 0;
        for (const asset of Object.values(tracker.assets)) {
            if (counts[asset.stage] !== undefined) counts[asset.stage]++;
        }
        jsonResponse(res, 200, { counts, total: Object.keys(tracker.assets).length });
        return;
    }

    // GET /api/pipeline/:id — single asset (excludes reserved sub-routes)
    const pipelineGetMatch = pathname.match(/^\/api\/pipeline\/(?!concepts|stats)([a-z0-9_-]+)$/i);
    if (pipelineGetMatch && method === 'GET') {
        const tracker = readTracker();
        const asset = tracker.assets[pipelineGetMatch[1]];
        if (!asset) { jsonResponse(res, 404, { error: 'Asset not found' }); return; }
        jsonResponse(res, 200, asset);
        return;
    }

    // POST /api/pipeline — create asset
    if (pathname === '/api/pipeline' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const data = JSON.parse(body);
                if (!data.id || !data.name) {
                    jsonResponse(res, 400, { error: 'id and name are required' });
                    return;
                }
                const tracker = readTracker();
                if (tracker.assets[data.id]) {
                    jsonResponse(res, 409, { error: 'Asset already exists' });
                    return;
                }
                const now = new Date().toISOString();
                tracker.assets[data.id] = {
                    id: data.id,
                    name: data.name,
                    stage: data.stage || 'concept',
                    priority: data.priority || 2,
                    targetGame: data.targetGame || null,
                    category: data.category || 'uncategorized',
                    conceptImage: data.conceptImage || null,
                    conceptPrompt: data.conceptPrompt || null,
                    conceptSource: data.conceptSource || null,
                    rejectionNote: null,
                    comfyWorkflow: data.comfyWorkflow || null,
                    rawModel: null,
                    blendFile: null,
                    exportedModel: null,
                    approvedPath: null,
                    notes: data.notes || null,
                    history: [
                        { from: null, to: data.stage || 'concept', at: now }
                    ]
                };
                writeTracker(tracker);
                jsonResponse(res, 201, tracker.assets[data.id]);
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // PUT /api/pipeline/:id — update asset (stage change, fields, notes)
    const pipelinePutMatch = pathname.match(/^\/api\/pipeline\/(?!concepts|stats)([a-z0-9_-]+)$/i);
    if (pipelinePutMatch && method === 'PUT') {
        readBody(req, (body) => {
            try {
                const data = JSON.parse(body);
                const tracker = readTracker();
                const asset = tracker.assets[pipelinePutMatch[1]];
                if (!asset) { jsonResponse(res, 404, { error: 'Asset not found' }); return; }

                const now = new Date().toISOString();

                // Stage transition
                if (data.stage && data.stage !== asset.stage) {
                    if (!PIPELINE_STAGES.includes(data.stage)) {
                        jsonResponse(res, 400, { error: 'Invalid stage: ' + data.stage });
                        return;
                    }
                    asset.history.push({
                        from: asset.stage,
                        to: data.stage,
                        at: now,
                        note: data.transitionNote || null
                    });
                    asset.stage = data.stage;
                }

                // Update allowed fields
                const updatable = [
                    'name', 'priority', 'targetGame', 'category',
                    'conceptImage', 'conceptPrompt', 'conceptSource',
                    'rejectionNote', 'comfyWorkflow', 'rawModel',
                    'blendFile', 'exportedModel', 'approvedPath', 'notes'
                ];
                for (const key of updatable) {
                    if (data[key] !== undefined) asset[key] = data[key];
                }

                writeTracker(tracker);
                jsonResponse(res, 200, asset);
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // DELETE /api/pipeline/:id — remove asset
    const pipelineDelMatch = pathname.match(/^\/api\/pipeline\/(?!concepts|stats)([a-z0-9_-]+)$/i);
    if (pipelineDelMatch && method === 'DELETE') {
        const tracker = readTracker();
        const id = pipelineDelMatch[1];
        if (!tracker.assets[id]) { jsonResponse(res, 404, { error: 'Asset not found' }); return; }
        delete tracker.assets[id];
        writeTracker(tracker);
        jsonResponse(res, 200, { deleted: id });
        return;
    }

    // ---- Concept Image Management APIs ----

    // GET /api/pipeline/concepts?folder=unapproved|approved|generated|rejected — list images
    if (pathname === '/api/pipeline/concepts' && method === 'GET') {
        const folder = url.searchParams.get('folder') || 'unapproved';
        const folderMap = {
            'unapproved': CONCEPTS_UNAPPROVED,
            'approved': CONCEPTS_APPROVED,
            'rejected': CONCEPTS_REJECTED,
            'generated': CONCEPTS_GENERATED
        };
        const targetDir = folderMap[folder];
        if (!targetDir) { jsonResponse(res, 400, { error: 'Invalid folder' }); return; }

        try {
            // Build file list — generated folder supports subfolders
            let fileEntries;
            if (folder === 'generated') {
                fileEntries = scanGeneratedImages(targetDir);
            } else {
                fileEntries = fs.readdirSync(targetDir)
                    .filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase()))
                    .map(f => ({ filename: f, actualPath: path.join(targetDir, f), subfolder: null }));
            }
            const images = fileEntries.map(fe => {
                const stat = fs.statSync(fe.actualPath);
                const entry = {
                    filename: fe.filename,
                    folder: folder,
                    size: stat.size,
                    modified: stat.mtime.toISOString(),
                    url: `/api/pipeline/concepts/image?folder=${folder}&file=${encodeURIComponent(fe.filename)}`
                };
                // For generated folder, find matching 3D model
                if (folder === 'generated') {
                    const baseName = fe.filename.replace(/\.[^.]+$/, '');
                    const model = findModelForConcept(baseName);
                    if (model) {
                        entry.hasModel = true;
                        entry.modelFile = model.glbFile;
                        const thumbPath = path.join(path.dirname(model.glbPath), model.glbFile + '.png');
                        entry.hasModelThumb = fs.existsSync(thumbPath);
                        try { entry.modelSize = fs.statSync(model.glbPath).size; } catch (_) {}
                    } else {
                        entry.hasModel = false;
                        entry.modelFile = baseName + '.glb';
                        entry.hasModelThumb = false;
                    }
                }
                return entry;
            }).sort((a, b) => new Date(b.modified) - new Date(a.modified));

            // Also get counts for all folders
            const counts = {};
            for (const [name, dir] of Object.entries(folderMap)) {
                try {
                    if (name === 'generated') {
                        counts[name] = scanGeneratedImages(dir).length;
                    } else {
                        counts[name] = fs.readdirSync(dir).filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase())).length;
                    }
                } catch { counts[name] = 0; }
            }

            // Merge per-image metadata
            const meta = readConceptMeta();
            for (const img of images) {
                const m = getImageMeta(meta, img.filename);
                img.starred = m.starred;
                img.games = m.games;
                img.packages = m.packages;
                img.farthestStage = m.farthestStage;
            }
            // Count starred across all folders
            let starredCount = 0;
            let allCount = 0;
            for (const [name, dir] of Object.entries(folderMap)) {
                try {
                    const ff = name === 'generated'
                        ? scanGeneratedImages(dir).map(e => e.filename)
                        : fs.readdirSync(dir).filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase()));
                    allCount += ff.length;
                    for (const f of ff) { if (meta.images[f] && meta.images[f].starred) starredCount++; }
                } catch {}
            }
            counts.__starred = starredCount;
            counts.__all = allCount;

            jsonResponse(res, 200, { folder, images, counts, packages: meta.packages || {} });
        } catch (e) {
            jsonResponse(res, 200, { folder, images: [], counts: { unapproved: 0, approved: 0, generated: 0, rejected: 0, __starred: 0, __all: 0 }, packages: {} });
        }
        return;
    }

    // GET /api/pipeline/concepts/find-art?name=baseName — find concept art across all folders
    // Handles case differences and number variants (mermanknightFemale3 → mermanKnightFemale1.png)
    if (pathname === '/api/pipeline/concepts/find-art' && method === 'GET') {
        const name = url.searchParams.get('name');
        if (!name) { res.writeHead(400); res.end('name required'); return; }
        const exts = ['.png', '.jpg', '.jpeg', '.webp'];
        const nameLower = name.toLowerCase();
        // Strip trailing digits to get the "class" prefix for fuzzy matching
        const namePrefix = nameLower.replace(/\d+$/, '');

        // Phase 1: Try exact name match across all folders
        const searchDirs = [CONCEPTS_GENERATED, CONCEPTS_APPROVED, CONCEPTS_UNAPPROVED];
        let found = null;
        for (const dir of searchDirs) {
            for (const ext of exts) {
                // Exact match (flat file)
                const flat = path.join(dir, name + ext);
                if (fs.existsSync(flat)) { found = flat; break; }
                // Exact match (subfolder)
                const sub = path.join(dir, name, name + ext);
                if (fs.existsSync(sub)) { found = sub; break; }
            }
            if (found) break;
        }

        // Phase 2: Case-insensitive + number-variant fuzzy match
        if (!found) {
            for (const dir of searchDirs) {
                try {
                    const entries = fs.readdirSync(dir);
                    // Sort so exact-length matches come first, then shorter names
                    const candidates = entries.filter(f => {
                        const fLower = f.toLowerCase().replace(/\.[^.]+$/, '');
                        return fLower === nameLower || fLower.replace(/\d+$/, '') === namePrefix;
                    }).sort((a, b) => {
                        // Prefer case-insensitive exact match, then closest number
                        const aLower = a.toLowerCase().replace(/\.[^.]+$/, '');
                        const bLower = b.toLowerCase().replace(/\.[^.]+$/, '');
                        if (aLower === nameLower) return -1;
                        if (bLower === nameLower) return 1;
                        return a.localeCompare(b);
                    });
                    for (const c of candidates) {
                        const cPath = path.join(dir, c);
                        const stat = fs.statSync(cPath);
                        if (stat.isFile() && exts.includes(path.extname(c).toLowerCase())) {
                            found = cPath; break;
                        } else if (stat.isDirectory()) {
                            // Check inside subfolder
                            try {
                                for (const sf of fs.readdirSync(cPath)) {
                                    if (exts.includes(path.extname(sf).toLowerCase())) {
                                        found = path.join(cPath, sf); break;
                                    }
                                }
                            } catch {}
                        }
                        if (found) break;
                    }
                } catch {}
                if (found) break;
            }
        }

        if (!found) { res.writeHead(404); res.end('No concept art found'); return; }
        const ext = path.extname(found).toLowerCase();
        fs.readFile(found, (err, data) => {
            if (err) { res.writeHead(404); res.end('Read error'); return; }
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'image/png' });
            res.end(data);
        });
        return;
    }

    // GET /api/pipeline/concepts/image?folder=...&file=... — serve actual image
    if (pathname === '/api/pipeline/concepts/image' && method === 'GET') {
        const folder = url.searchParams.get('folder') || 'unapproved';
        const file = url.searchParams.get('file');
        const folderMap = {
            'unapproved': CONCEPTS_UNAPPROVED,
            'approved': CONCEPTS_APPROVED,
            'rejected': CONCEPTS_REJECTED,
            'generated': CONCEPTS_GENERATED
        };
        const targetDir = folderMap[folder];
        if (!targetDir || !file) { res.writeHead(400); res.end('Bad request'); return; }

        let absPath = path.resolve(targetDir, file);
        if (!isInsideDir(targetDir, absPath)) {
            res.writeHead(403); res.end('Access denied'); return;
        }
        // For generated folder, try subfolder path if flat file not found
        if (folder === 'generated' && !fs.existsSync(absPath)) {
            const baseName = file.replace(/\.[^.]+$/, '');
            const subPath = path.resolve(targetDir, baseName, file);
            if (isInsideDir(targetDir, subPath) && fs.existsSync(subPath)) {
                absPath = subPath;
            }
        }

        const ext = path.extname(absPath).toLowerCase();
        fs.readFile(absPath, (err, data) => {
            if (err) { res.writeHead(404); res.end('Not found'); return; }
            res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
            res.end(data);
        });
        return;
    }

    // GET /api/pipeline/concepts/model-thumb?file=modelName.glb — serve 3D model thumbnail
    if (pathname === '/api/pipeline/concepts/model-thumb' && method === 'GET') {
        const file = url.searchParams.get('file');
        if (!file) { res.writeHead(400); res.end('file required'); return; }
        // Derive concept name from model file (strip .glb and _1 suffix)
        const conceptName = file.replace(/\.glb$/, '').replace(/_1$/, '');
        // Try generated subfolder first, then comfyui-output
        const subThumb = path.resolve(CONCEPTS_GENERATED, conceptName, file + '.png');
        const comfyThumb = path.resolve(COMFYUI_OUTPUT, file + '.png');
        const thumbPath = (isInsideDir(CONCEPTS_GENERATED, subThumb) && fs.existsSync(subThumb))
            ? subThumb : comfyThumb;
        if (!isInsideDir(CONCEPTS_GENERATED, thumbPath) && !isInsideDir(COMFYUI_OUTPUT, thumbPath)) {
            res.writeHead(403); res.end('Access denied'); return;
        }
        fs.readFile(thumbPath, (err, data) => {
            if (err) { res.writeHead(404); res.end('No thumbnail'); return; }
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(data);
        });
        return;
    }

    // GET /api/pipeline/concepts/metadata — return full concept metadata
    if (pathname === '/api/pipeline/concepts/metadata' && method === 'GET') {
        const meta = readConceptMeta();
        jsonResponse(res, 200, { images: meta.images || {}, packages: meta.packages || {} });
        return;
    }

    // PUT /api/pipeline/concepts/metadata/:filename — update single image metadata
    const metaMatch = pathname.match(/^\/api\/pipeline\/concepts\/metadata\/(.+)$/);
    if (metaMatch && method === 'PUT') {
        readBody(req, (body) => {
            try {
                const updates = JSON.parse(body);
                const filename = decodeURIComponent(metaMatch[1]);
                const meta = readConceptMeta();
                const entry = meta.images[filename] || { starred: false, games: [], packages: [], farthestStage: 'unapproved' };
                if (typeof updates.starred === 'boolean') entry.starred = updates.starred;
                if (Array.isArray(updates.games)) entry.games = updates.games;
                if (Array.isArray(updates.packages)) entry.packages = updates.packages;
                meta.images[filename] = entry;
                writeConceptMeta(meta);
                jsonResponse(res, 200, { ok: true, metadata: entry });
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // GET /api/pipeline/concepts/all — list images from ALL folders with metadata
    if (pathname === '/api/pipeline/concepts/all' && method === 'GET') {
        try {
            const meta = readConceptMeta();
            const allImages = [];
            const counts = { __starred: 0, __all: 0 };
            for (const [folder, dir] of Object.entries(CONCEPT_FOLDER_MAP)) {
                try {
                    const fileEntries = folder === 'generated'
                        ? scanGeneratedImages(dir)
                        : fs.readdirSync(dir).filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase()))
                            .map(f => ({ filename: f, actualPath: path.join(dir, f), subfolder: null }));
                    counts[folder] = fileEntries.length;
                    for (const fe of fileEntries) {
                        const stat = fs.statSync(fe.actualPath);
                        const m = getImageMeta(meta, fe.filename);
                        const entry = {
                            filename: fe.filename, folder, size: stat.size,
                            modified: stat.mtime.toISOString(),
                            url: `/api/pipeline/concepts/image?folder=${folder}&file=${encodeURIComponent(fe.filename)}`,
                            starred: m.starred, games: m.games, packages: m.packages, farthestStage: m.farthestStage
                        };
                        if (folder === 'generated') {
                            const baseName = fe.filename.replace(/\.[^.]+$/, '');
                            const model = findModelForConcept(baseName);
                            if (model) {
                                entry.hasModel = true;
                                entry.modelFile = model.glbFile;
                                entry.hasModelThumb = fs.existsSync(path.join(path.dirname(model.glbPath), model.glbFile + '.png'));
                                try { entry.modelSize = fs.statSync(model.glbPath).size; } catch {}
                            } else {
                                entry.hasModel = false;
                                entry.modelFile = baseName + '.glb';
                                entry.hasModelThumb = false;
                            }
                        }
                        if (m.starred) counts.__starred++;
                        counts.__all++;
                        allImages.push(entry);
                    }
                } catch { counts[folder] = 0; }
            }
            allImages.sort((a, b) => new Date(b.modified) - new Date(a.modified));
            jsonResponse(res, 200, { images: allImages, counts, packages: meta.packages || {} });
        } catch (e) {
            jsonResponse(res, 500, { error: e.message });
        }
        return;
    }

    // POST /api/pipeline/concepts/sync-models — restructure generated folder + copy models from ComfyUI
    if (pathname === '/api/pipeline/concepts/sync-models' && method === 'POST') {
        try {
            const results = { migrated: 0, modelsFound: 0, modelsCopied: 0, errors: [] };
            const entries = fs.readdirSync(CONCEPTS_GENERATED, { withFileTypes: true });

            // Phase 1: Migrate flat PNGs into subfolders
            for (const entry of entries) {
                if (!entry.isFile() || !IMAGE_EXTS.includes(path.extname(entry.name).toLowerCase())) continue;
                const baseName = entry.name.replace(/\.[^.]+$/, '');
                const subDir = path.join(CONCEPTS_GENERATED, baseName);
                try {
                    if (!fs.existsSync(subDir)) fs.mkdirSync(subDir, { recursive: true });
                    const src = path.join(CONCEPTS_GENERATED, entry.name);
                    const dest = path.join(subDir, entry.name);
                    if (!fs.existsSync(dest)) {
                        fs.renameSync(src, dest);
                        results.migrated++;
                    }
                } catch (e) {
                    results.errors.push({ file: entry.name, phase: 'migrate', error: e.message });
                }
            }

            // Phase 2: For each concept subfolder, find and copy matching models from ComfyUI output
            const subDirs = fs.readdirSync(CONCEPTS_GENERATED, { withFileTypes: true }).filter(e => e.isDirectory());
            for (const dir of subDirs) {
                const baseName = dir.name;
                const subDir = path.join(CONCEPTS_GENERATED, baseName);
                // Check if GLB already exists in subfolder
                const existingGlbs = fs.readdirSync(subDir).filter(f => f.endsWith('.glb'));
                if (existingGlbs.length > 0) { results.modelsFound++; continue; }

                // Search ComfyUI output for matching GLB
                const candidates = [baseName + '.glb', baseName + '_1.glb'];
                for (const candidate of candidates) {
                    const comfySrc = path.join(COMFYUI_OUTPUT, candidate);
                    if (fs.existsSync(comfySrc)) {
                        results.modelsFound++;
                        try {
                            // Copy GLB
                            fs.copyFileSync(comfySrc, path.join(subDir, candidate));
                            results.modelsCopied++;
                            // Copy thumbnail if exists
                            const thumbSrc = comfySrc + '.png';
                            if (fs.existsSync(thumbSrc)) {
                                fs.copyFileSync(thumbSrc, path.join(subDir, candidate + '.png'));
                            }
                        } catch (e) {
                            results.errors.push({ file: candidate, phase: 'copy-model', error: e.message });
                        }
                        break; // stop after first match
                    }
                }
            }

            jsonResponse(res, 200, {
                ok: true,
                migrated: results.migrated,
                modelsFound: results.modelsFound,
                modelsCopied: results.modelsCopied,
                errors: results.errors,
                totalConcepts: subDirs.length
            });
        } catch (e) {
            jsonResponse(res, 500, { error: e.message });
        }
        return;
    }

    // POST /api/pipeline/concepts/move — move image(s) between any folders
    if (pathname === '/api/pipeline/concepts/move' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const { files, from, to } = JSON.parse(body);
                if (!files || !Array.isArray(files) || !from || !to) {
                    jsonResponse(res, 400, { error: 'files array, from, and to required' });
                    return;
                }
                const srcDir = CONCEPT_FOLDER_MAP[from];
                const destDir = CONCEPT_FOLDER_MAP[to];
                if (!srcDir || !destDir) { jsonResponse(res, 400, { error: 'Invalid folder name' }); return; }
                const meta = readConceptMeta();
                const results = [];
                for (const file of files) {
                    let src = path.resolve(srcDir, file);
                    // For generated folder, check subfolder path
                    if (from === 'generated' && !fs.existsSync(src)) {
                        const baseName = file.replace(/\.[^.]+$/, '');
                        const subSrc = path.resolve(srcDir, baseName, file);
                        if (isInsideDir(srcDir, subSrc) && fs.existsSync(subSrc)) src = subSrc;
                    }
                    const dest = path.resolve(destDir, file);
                    if (!isInsideDir(srcDir, src)) {
                        results.push({ file, ok: false, error: 'invalid path' });
                        continue;
                    }
                    try {
                        // When moving TO generated, create subfolder structure
                        if (to === 'generated') {
                            const baseName = file.replace(/\.[^.]+$/, '');
                            const subDir = path.join(destDir, baseName);
                            if (!fs.existsSync(subDir)) fs.mkdirSync(subDir, { recursive: true });
                            const subDest = path.join(subDir, file);
                            fs.renameSync(src, subDest);
                        } else {
                            fs.renameSync(src, dest);
                        }
                        updateFarthestStage(meta, file, to);
                        results.push({ file, ok: true, action: 'moved', from, to });
                    } catch (e) {
                        results.push({ file, ok: false, error: e.message });
                    }
                }
                writeConceptMeta(meta);
                jsonResponse(res, 200, { results });
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // POST /api/pipeline/concepts/packages — create a concept art package
    if (pathname === '/api/pipeline/concepts/packages' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const { name, color } = JSON.parse(body);
                if (!name) { jsonResponse(res, 400, { error: 'name required' }); return; }
                const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
                const meta = readConceptMeta();
                if (!meta.packages) meta.packages = {};
                if (meta.packages[id]) { jsonResponse(res, 409, { error: 'Package already exists' }); return; }
                meta.packages[id] = { id, name, color: color || '#a78bfa', created: new Date().toISOString() };
                writeConceptMeta(meta);
                jsonResponse(res, 201, { ok: true, package: meta.packages[id] });
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // DELETE /api/pipeline/concepts/packages/:id — delete a package
    const pkgDelMatch = pathname.match(/^\/api\/pipeline\/concepts\/packages\/([a-z0-9-]+)$/);
    if (pkgDelMatch && method === 'DELETE') {
        const pkgId = pkgDelMatch[1];
        const meta = readConceptMeta();
        if (!meta.packages || !meta.packages[pkgId]) { jsonResponse(res, 404, { error: 'Package not found' }); return; }
        delete meta.packages[pkgId];
        // Remove from all images
        for (const fn of Object.keys(meta.images)) {
            const img = meta.images[fn];
            if (img.packages) img.packages = img.packages.filter(p => p !== pkgId);
        }
        writeConceptMeta(meta);
        jsonResponse(res, 200, { ok: true, deleted: pkgId });
        return;
    }

    // POST /api/pipeline/concepts/approve — move image(s) from output to pre-render
    if (pathname === '/api/pipeline/concepts/approve' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const { files } = JSON.parse(body);
                if (!files || !Array.isArray(files) || files.length === 0) {
                    jsonResponse(res, 400, { error: 'files array required' });
                    return;
                }
                const meta = readConceptMeta();
                const results = [];
                for (const file of files) {
                    const src = path.resolve(CONCEPTS_UNAPPROVED, file);
                    const dest = path.resolve(CONCEPTS_APPROVED, file);
                    if (!isInsideDir(CONCEPTS_UNAPPROVED, src)) {
                        results.push({ file, ok: false, error: 'invalid path' });
                        continue;
                    }
                    try {
                        fs.renameSync(src, dest);
                        updateFarthestStage(meta, file, 'approved');
                        results.push({ file, ok: true, action: 'approved' });
                    } catch (e) {
                        results.push({ file, ok: false, error: e.message });
                    }
                }
                writeConceptMeta(meta);
                jsonResponse(res, 200, { results });
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // POST /api/pipeline/concepts/reject — move image(s) from output to rejected
    if (pathname === '/api/pipeline/concepts/reject' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const { files, note } = JSON.parse(body);
                if (!files || !Array.isArray(files) || files.length === 0) {
                    jsonResponse(res, 400, { error: 'files array required' });
                    return;
                }
                const results = [];
                for (const file of files) {
                    const src = path.resolve(CONCEPTS_UNAPPROVED, file);
                    const dest = path.resolve(CONCEPTS_REJECTED, file);
                    if (!isInsideDir(CONCEPTS_UNAPPROVED, src)) {
                        results.push({ file, ok: false, error: 'invalid path' });
                        continue;
                    }
                    try {
                        fs.renameSync(src, dest);
                        results.push({ file, ok: true, action: 'rejected', note: note || null });
                    } catch (e) {
                        results.push({ file, ok: false, error: e.message });
                    }
                }
                jsonResponse(res, 200, { results });
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // ---- ComfyUI Generation API ----

    const COMFYUI_URL = 'http://127.0.0.1:8189';
    const WORKFLOW_PATH = path.join(PIPELINE_DIR, 'workflows', 'hunyuan_character.json');
    const FACE_PRESETS = { npc: 20000, player: 85000 };

    // POST /api/pipeline/generate — queue a 3D generation job in ComfyUI
    if (pathname === '/api/pipeline/generate' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const data = JSON.parse(body);
                const modelName = data.modelName;
                const faceCount = data.faceCount || FACE_PRESETS.npc;
                const imageFile = data.imageFile; // filename in pre-render folder

                if (!modelName || !imageFile) {
                    jsonResponse(res, 400, { error: 'modelName and imageFile are required' });
                    return;
                }

                // Read workflow template
                let workflow;
                try {
                    workflow = JSON.parse(fs.readFileSync(WORKFLOW_PATH, 'utf8'));
                } catch (e) {
                    jsonResponse(res, 500, { error: 'Workflow template not found: ' + e.message });
                    return;
                }

                // Swap values in workflow
                workflow['32'].inputs.string = modelName;       // String Constant — model name
                workflow['30'].inputs.value = faceCount;         // INT Constant — face count
                workflow['14'].inputs.image = imageFile;         // Load Image — concept art

                // Randomize seeds so we don't get cached results
                workflow['37'].inputs.seed = Math.floor(Math.random() * 9999999999999);
                workflow['20'].inputs.seed = Math.floor(Math.random() * 9999999999999);

                // Step 1: Upload the image to ComfyUI
                const imagePath = path.join(CONCEPTS_APPROVED, imageFile);
                if (!fs.existsSync(imagePath)) {
                    jsonResponse(res, 400, { error: 'Image not found in pre-render: ' + imageFile });
                    return;
                }

                const imageBuffer = fs.readFileSync(imagePath);
                const boundary = '----LuminaUpload' + Date.now();
                const uploadBody = Buffer.concat([
                    Buffer.from(
                        `--${boundary}\r\n` +
                        `Content-Disposition: form-data; name="image"; filename="${imageFile}"\r\n` +
                        `Content-Type: image/png\r\n\r\n`
                    ),
                    imageBuffer,
                    Buffer.from(`\r\n--${boundary}--\r\n`)
                ]);

                const uploadUrl = new URL(COMFYUI_URL + '/upload/image');
                const uploadReq = http.request({
                    hostname: uploadUrl.hostname,
                    port: uploadUrl.port,
                    path: uploadUrl.pathname,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'multipart/form-data; boundary=' + boundary,
                        'Content-Length': uploadBody.length
                    }
                }, (uploadRes) => {
                    let uploadData = '';
                    uploadRes.on('data', chunk => { uploadData += chunk; });
                    uploadRes.on('end', () => {
                        if (uploadRes.statusCode !== 200) {
                            jsonResponse(res, 502, { error: 'ComfyUI image upload failed', detail: uploadData });
                            return;
                        }

                        // Step 2: Queue the workflow
                        const promptBody = JSON.stringify({ prompt: workflow });
                        const promptUrl = new URL(COMFYUI_URL + '/prompt');
                        const promptReq = http.request({
                            hostname: promptUrl.hostname,
                            port: promptUrl.port,
                            path: promptUrl.pathname,
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Content-Length': Buffer.byteLength(promptBody)
                            }
                        }, (promptRes) => {
                            let promptData = '';
                            promptRes.on('data', chunk => { promptData += chunk; });
                            promptRes.on('end', () => {
                                try {
                                    const result = JSON.parse(promptData);
                                    // Update or create tracker entry — links 2D concept to 3D model
                                    const tracker = readTracker();
                                    const now = new Date().toISOString();
                                    if (tracker.assets[modelName]) {
                                        // Existing asset — update stage and link
                                        const prev = tracker.assets[modelName].stage;
                                        tracker.assets[modelName].stage = 'converting';
                                        tracker.assets[modelName].conceptImage = 'pipeline/concepts/generated/' + imageFile;
                                        tracker.assets[modelName].rawModel = 'output/' + modelName + '.glb';
                                        tracker.assets[modelName].history.push({
                                            from: prev,
                                            to: 'converting',
                                            at: now,
                                            note: 'ComfyUI generation queued (' + faceCount + ' faces)'
                                        });
                                    } else {
                                        // Auto-create tracker entry with 2D→3D link
                                        tracker.assets[modelName] = {
                                            id: modelName,
                                            name: modelName,
                                            stage: 'converting',
                                            priority: faceCount >= 85000 ? 1 : 2,
                                            targetGame: null,
                                            category: 'uncategorized',
                                            conceptImage: 'pipeline/concepts/generated/' + imageFile,
                                            conceptPrompt: null,
                                            conceptSource: 'chatgpt',
                                            rejectionNote: null,
                                            comfyWorkflow: 'workflows/hunyuan_character.json',
                                            rawModel: 'output/' + modelName + '.glb',
                                            blendFile: null,
                                            exportedModel: null,
                                            approvedPath: null,
                                            faceCount: faceCount,
                                            notes: null,
                                            history: [
                                                { from: null, to: 'converting', at: now, note: 'ComfyUI generation queued (' + faceCount + ' faces) from ' + imageFile }
                                            ]
                                        };
                                    }
                                    writeTracker(tracker);

                                    // Move concept image from pre-render to generated
                                    const srcImg = path.join(CONCEPTS_APPROVED, imageFile);
                                    const destImg = path.join(CONCEPTS_GENERATED, imageFile);
                                    try {
                                        if (fs.existsSync(srcImg)) fs.renameSync(srcImg, destImg);
                                    } catch (moveErr) {
                                        // Non-fatal — image stays in pre-render
                                    }

                                    jsonResponse(res, 200, {
                                        ok: true,
                                        promptId: result.prompt_id,
                                        modelName: modelName,
                                        faceCount: faceCount,
                                        imageFile: imageFile
                                    });
                                } catch (e) {
                                    jsonResponse(res, 502, { error: 'ComfyUI prompt failed', detail: promptData });
                                }
                            });
                        });
                        promptReq.on('error', (e) => {
                            jsonResponse(res, 502, { error: 'ComfyUI connection failed: ' + e.message });
                        });
                        promptReq.write(promptBody);
                        promptReq.end();
                    });
                });
                uploadReq.on('error', (e) => {
                    jsonResponse(res, 502, { error: 'ComfyUI not reachable: ' + e.message });
                });
                uploadReq.write(uploadBody);
                uploadReq.end();

            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid JSON: ' + e.message });
            }
        });
        return;
    }

    // GET /api/pipeline/generate/queue — check ComfyUI queue status
    if (pathname === '/api/pipeline/generate/queue' && method === 'GET') {
        const queueUrl = new URL(COMFYUI_URL + '/queue');
        http.get({ hostname: queueUrl.hostname, port: queueUrl.port, path: queueUrl.pathname }, (queueRes) => {
            let data = '';
            queueRes.on('data', chunk => { data += chunk; });
            queueRes.on('end', () => {
                try {
                    jsonResponse(res, 200, JSON.parse(data));
                } catch {
                    jsonResponse(res, 502, { error: 'Invalid response from ComfyUI' });
                }
            });
        }).on('error', (e) => {
            jsonResponse(res, 502, { error: 'ComfyUI not reachable: ' + e.message });
        });
        return;
    }

    // GET /api/pipeline/generate/presets — return face count presets
    if (pathname === '/api/pipeline/generate/presets' && method === 'GET') {
        jsonResponse(res, 200, { presets: FACE_PRESETS });
        return;
    }

    // POST /api/pipeline/generate/resolve-names — auto-assign model names for selected concepts
    if (pathname === '/api/pipeline/generate/resolve-names' && method === 'POST') {
        readBody(req, (body) => {
            try {
                const { files } = JSON.parse(body);
                if (!Array.isArray(files) || files.length === 0) {
                    jsonResponse(res, 400, { error: 'files array required' });
                    return;
                }

                // Collect all existing model base names from every source
                const existingNames = new Set();

                // 1. Recursively scan assets/models/hunyuan/ for .glb files
                const hunyuanDir = path.join(BASE_DIR, 'assets', 'models', 'hunyuan');
                (function scanDir(dir) {
                    try {
                        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                            const fullPath = path.join(dir, entry.name);
                            // Handle symlinks/junctions (common on Windows)
                            const isDir = entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(fullPath).isDirectory());
                            if (isDir) scanDir(fullPath);
                            else if (entry.name.endsWith('.glb')) {
                                existingNames.add(entry.name.replace(/\.glb$/, '').toLowerCase());
                            }
                        }
                    } catch (_) {}
                })(hunyuanDir);

                // 2. Pipeline tracker model IDs
                const tracker = readTracker();
                for (const id of Object.keys(tracker.assets || {})) {
                    existingNames.add(id.toLowerCase());
                }

                // 3. Generated concepts folder (already sent for generation)
                try {
                    for (const f of fs.readdirSync(CONCEPTS_GENERATED)) {
                        existingNames.add(f.replace(/\.[^.]+$/, '').toLowerCase());
                    }
                } catch (_) {}

                // 4. Approved concepts folder (queued but not yet generated)
                try {
                    for (const f of fs.readdirSync(CONCEPTS_APPROVED)) {
                        existingNames.add(f.replace(/\.[^.]+$/, '').toLowerCase());
                    }
                } catch (_) {}

                // 5. Unapproved concepts folder (pending review)
                try {
                    for (const f of fs.readdirSync(CONCEPTS_UNAPPROVED)) {
                        existingNames.add(f.replace(/\.[^.]+$/, '').toLowerCase());
                    }
                } catch (_) {}

                // Build map of used numbers per className+gender prefix
                const usedNumbers = {};
                existingNames.forEach(name => {
                    const m = name.match(/^([a-z]+?)(male|female)(\d+)/i);
                    if (m) {
                        const key = m[1].toLowerCase() + m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
                        if (!usedNumbers[key]) usedNumbers[key] = new Set();
                        usedNumbers[key].add(parseInt(m[3]));
                    }
                });

                // Assign lowest-available model name to each file
                const assignments = [];
                for (const file of files) {
                    const base = file.replace(/\.[^.]+$/, '');
                    const m = base.match(/^([a-z]+?)(Male|Female)/i);
                    if (m) {
                        const className = m[1].toLowerCase();
                        const gender = m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
                        const key = className + gender;
                        if (!usedNumbers[key]) usedNumbers[key] = new Set();

                        let n = 1;
                        while (usedNumbers[key].has(n)) n++;
                        usedNumbers[key].add(n); // reserve for subsequent files in batch

                        assignments.push({
                            file: file,
                            modelName: className + gender + n,
                            className: className,
                            gender: gender,
                            number: n
                        });
                    } else {
                        // Non-standard name — use base, add suffix if collision
                        let candidate = base;
                        let suffix = 1;
                        while (existingNames.has(candidate.toLowerCase())) {
                            candidate = base + '_' + suffix;
                            suffix++;
                        }
                        existingNames.add(candidate.toLowerCase());
                        assignments.push({
                            file: file,
                            modelName: candidate,
                            className: '',
                            gender: '',
                            number: 0
                        });
                    }
                }

                jsonResponse(res, 200, { assignments });
            } catch (e) {
                jsonResponse(res, 400, { error: 'Invalid request: ' + e.message });
            }
        });
        return;
    }

    // The dashboard is the only UI: send the root URL to it
    if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(302, { Location: '/lumina%20dashboard.html' });
        res.end();
        return;
    }

    // Static file serving — launcher dir first, then games dir (for game assets)
    let decodedPath;
    try { decodedPath = decodeURIComponent(pathname); } catch {
        res.writeHead(400); res.end('Bad request'); return;
    }
    const relPath = decodedPath.replace(/^\/+/, '');
    // Never serve dotfiles/dot-folders or Lumina's private data and server code
    const firstSeg = relPath.split(/[\\/]/)[0].toLowerCase();
    if (relPath.split(/[\\/]/).some(seg => seg.startsWith('.')) || ['data', 'server', '_temp'].includes(firstSeg)) {
        res.writeHead(404); res.end('Not found'); return;
    }
    const filePath = resolveInside(LAUNCHER_DIR, relPath);
    const gamePath = resolveInside(GAMES_DIR, relPath);
    const ext = path.extname(relPath).toLowerCase();
    const send = (data) => {
        // no-cache: always revalidate so dashboard updates show without a hard reload
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(data);
    };
    const notFound = () => { res.writeHead(404); res.end('Not found'); };

    if (!filePath) { notFound(); return; }
    fs.readFile(filePath, (err, data) => {
        if (!err) { send(data); return; }
        // Fall back to games directory (e.g. zelda/ iframe assets)
        if (!gamePath) { notFound(); return; }
        fs.readFile(gamePath, (err2, data2) => {
            if (err2) { notFound(); return; }
            send(data2);
        });
    });
});

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`\n  \u26A0 Port ${PORT} is already in use.`);
        console.error(`  Kill the other process or use a different port.\n`);
    } else {
        console.error('Server error:', err);
    }
    process.exit(1);
});

server.listen(PORT, HOST, () => {
    // Start route-module background work (scanners, pollers, receivers)
    for (const { name, mod } of routeModules) {
        if (typeof mod.init !== 'function') continue;
        try { mod.init(routeCtx); }
        catch (err) { console.error(`[ROUTES] init ${name} failed:`, err.message); }
    }
    console.log(`\n  \uD83D\uDC8E Lumina — Studio Dashboard running at http://localhost:${PORT}\n`);
    if (IS_PKG) {
        exec(`start http://localhost:${PORT}`);
    }
    // Start Claude Count subsystem
    claudeMonitor.start();
    console.log('  \u2699  Claude Count monitor started (polling every 3s)');
});

module.exports = { server, PORT };
