/* ============================================================
   scanners/project_scanner.js — discovers every project under the
   configured roots (settings.roots) and builds both /api/projects
   and the /api/games list, asynchronously and cached.

   - fs.promises only; git via async execFile (max 4 at once).
   - Cache is refreshed when a root folder changes (fs.watch,
     debounced), when a watched game file changes, on demand
     (invalidate / ?refresh=1) and stale-while-revalidate after TTL.
   - Read-only towards project folders: Lumina never writes there.
     The only file written is data/projects-seen.json (first-seen
     times used for the `isNew` flag).
   ============================================================ */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { mapLimit, readJson, readdirSafe, statSafe, slugify, gitLog } = require('./scan_util');
const { buildGame, isGameFolder, normalizeEngine } = require('./games_scanner');

const TTL_MS = 60 * 1000;          // background refresh after this age
const GIT_TTL_MS = 60 * 1000;
const DEBOUNCE_MS = 1500;
const NEW_MS = 3 * 24 * 3600 * 1000;
const PALETTE = ['blue', 'teal', 'green', 'gold', 'orange', 'red', 'purple', 'slate'];
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.psd', '.tga']);
const WATCHED_GAME_FILES = new Set(['game.config.json', 'project_status.json', 'claude.md', 'project.godot',
    'game_direction.md', 'test_plan.md', 'status.html', 'achievements.json', 'achievements_integration.md', 'tests']);

const TYPE_LABELS = {
    godot: 'Godot', unity: 'Unity', html5: 'HTML5 game', electron: 'Electron app', next: 'Next.js app',
    vite: 'Vite app', mobile: 'Capacitor app', pwa: 'PWA', web: 'Web app', scripts: 'Python scripts',
    asset: 'Image folder', docs: 'Docs', node: 'Node project', folder: 'Folder', empty: 'Empty folder',
    lumina: 'Lumina', skills: 'Claude skills', batocera: 'Batocera', workrepo: 'Work repo', unknown: 'Game'
};
const DEFAULT_ICONS = {
    game: 'gamepad', device: 'gamepad', tool: 'gear', asset: 'camera', docs: 'edit'
};
const TYPE_ICONS = { electron: 'code', next: 'code', vite: 'code', mobile: 'phone', pwa: 'phone', web: 'grid', scripts: 'terminal', skills: 'claude' };

/* Built-in knowledge about specific folders in Z:\Development (by id).
   lumina.project.json and the user's settings override these. */
const KNOWN = {
    iris: { type: 'workrepo', canRun: false, run: null, description: 'Work repo (built by an external toolchain)' },
    taxvision: { type: 'workrepo', canRun: false, run: null, description: 'Work repo (built by an external toolchain)' },
    claudecount: { category: 'tool' },
    'claude-skills': { category: 'tool', type: 'skills', canRun: false, run: null }
};

function colorFor(id) {
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length];
}

function initialsFor(name) {
    const words = String(name).replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s_\-.']+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    const w = words[0] || '?';
    return (w[0].toUpperCase() + (w[1] || '').toUpperCase());
}

function samePath(a, b) {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function portFromScript(script, fallback) {
    const m = String(script || '').match(/(?:-p|--port)[\s=]+(\d{2,5})/);
    return m ? Number(m[1]) : fallback;
}

function htmlEntry(names) {
    const lower = names.map((n) => n.toLowerCase());
    for (const pick of ['index.html', 'main.html']) {
        const i = lower.indexOf(pick);
        if (i !== -1) return names[i];
    }
    const any = names.filter((n) => /\.html?$/i.test(n) && !/^status\.html$/i.test(n)).sort();
    return any[0] || null;
}

/* ---- Detection: markers -> category/type/run ---- */
async function detect(dir, folder, dirents, rootKind, ignore) {
    const names = dirents.map((d) => d.name);
    const lower = new Set(names.map((n) => n.toLowerCase()));
    const has = (n) => lower.has(n.toLowerCase());
    const hasMatch = (re) => names.some((n) => re.test(n));
    const files = dirents.filter((d) => d.isFile()).map((d) => d.name);
    const subdirs = dirents.filter((d) => d.isDirectory() && !d.name.startsWith('.') && !ignore.has(d.name.toLowerCase())).map((d) => d.name);
    const out = { category: 'tool', type: 'folder', entry: null, run: null, description: null, name: null, godotDir: null };

    /* Games */
    const hasGodot = has('project.godot');
    const hasConfig = has('game.config.json');
    if (rootKind === 'game' || hasGodot || hasConfig) {
        const config = hasConfig ? (await readJson(path.join(dir, 'game.config.json'))) || {} : {};
        const { engineType } = normalizeEngine(config);
        const sub = config.launch && config.launch.projectSubdir;
        out.category = 'game';
        out.name = config.title || config.name || null;
        out.description = config.subtitle || config.description || null;
        const entry = htmlEntry(files.filter((f) => !/^status\.html$/i.test(f)));
        const isUnity = has('Assets') && has('ProjectSettings') && !hasGodot;
        if (folder.toLowerCase() === 'zelda' || engineType === 'html' || (config.launch && config.launch.type === 'html')) {
            out.type = 'html5';
            out.entry = (config.launch && config.launch.entry) || entry || 'index.html';
            out.run = { kind: 'html', command: null, url: null, port: null };
        } else if (hasGodot || engineType === 'godot') {
            out.type = 'godot';
            out.godotDir = sub ? path.join(dir, sub) : dir;
            out.run = { kind: 'godot', command: null, url: null, port: null };
        } else if (isUnity || engineType === 'unity') {
            out.type = 'unity';
        } else if (names.length === 0) {
            out.type = 'empty';
        } else if (entry) {
            out.type = 'html5';
            out.entry = entry;
            out.run = { kind: 'html', command: null, url: null, port: null };
        } else {
            out.type = 'unknown';
        }
        return out;
    }

    /* Node / JS apps */
    if (has('package.json')) {
        const pkg = (await readJson(path.join(dir, 'package.json'))) || {};
        const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
        const scripts = pkg.scripts || {};
        out.description = pkg.description || null;
        const capacitor = !!deps['@capacitor/core'] || hasMatch(/^capacitor\.config\./i);
        if (deps.electron || deps['@electron-forge/cli']) {
            out.category = 'app';
            out.type = 'electron';
            out.run = { kind: 'electron', command: scripts.start ? 'npm start' : null, url: null, port: null };
            return out;
        }
        if (deps.next || hasMatch(/^next\.config\./i)) {
            const port = portFromScript(scripts.dev, 3000);
            out.category = 'app';
            out.type = 'next';
            out.run = { kind: 'npm', command: scripts.dev ? 'npm run dev' : 'npm start', url: 'http://localhost:' + port, port };
            return out;
        }
        if (deps.vite || hasMatch(/^vite\.config\./i)) {
            const port = portFromScript(scripts.dev, 5173);
            out.category = 'app';
            out.type = capacitor ? 'mobile' : 'vite';
            out.run = { kind: 'npm', command: scripts.dev ? 'npm run dev' : null, url: 'http://localhost:' + port, port };
            return out;
        }
        if (capacitor) {
            out.category = 'app';
            out.type = 'mobile';
            const entry = htmlEntry(files);
            if (entry) {
                out.entry = entry;
                out.run = { kind: 'html', command: null, url: null, port: null };
            }
            return out;
        }
        // plain package.json: fall through to web detection below, remember scripts
        out._npm = scripts.dev ? 'npm run dev' : scripts.start ? 'npm start' : null;
    }

    /* PWA: manifest + service worker */
    const hasManifest = has('manifest.json') || hasMatch(/\.webmanifest$/i);
    const hasSw = hasMatch(/^(service[-_]?worker|sw)\.js$/i);
    const rootEntry = htmlEntry(files);
    if (hasManifest && hasSw && rootEntry) {
        out.category = 'app';
        out.type = 'pwa';
        out.entry = rootEntry;
        out.run = { kind: 'static', command: null, url: null, port: null };
        if (has('manifest.json')) {
            const man = await readJson(path.join(dir, 'manifest.json'));
            if (man) { out.name = man.short_name || man.name || null; out.description = man.description || null; }
        }
        return out;
    }

    /* Static web (root, or one folder down) */
    let entry = rootEntry;
    if (!entry) {
        for (const sub of subdirs.slice().sort().slice(0, 30)) {
            const subNames = (await readdirSafe(path.join(dir, sub))).filter((d) => d.isFile()).map((d) => d.name);
            const lowerSub = subNames.map((n) => n.toLowerCase());
            const pick = lowerSub.indexOf('index.html') !== -1 ? subNames[lowerSub.indexOf('index.html')]
                : lowerSub.indexOf('main.html') !== -1 ? subNames[lowerSub.indexOf('main.html')] : null;
            if (pick) { entry = sub + '/' + pick; break; }
        }
    }
    if (entry) {
        out.category = 'app';
        out.type = 'web';
        out.entry = entry;
        out.run = { kind: 'html', command: null, url: null, port: null };
        return out;
    }

    if (out._npm) {
        out.category = 'app';
        out.type = 'node';
        out.run = { kind: 'npm', command: out._npm, url: null, port: null };
        return out;
    }
    if (has('package.json')) {
        out.category = 'app';
        out.type = 'node';
        return out;
    }

    /* Content-only folders */
    const meaningful = files.filter((f) => !/^(readme|claude)\.md$/i.test(f) && !f.startsWith('.'));
    if (files.some((f) => /\.py$/i.test(f))) {
        out.category = 'tool';
        out.type = 'scripts';
    } else if (meaningful.length && meaningful.some((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
        && meaningful.every((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()) || /\.(zip|7z|rar|txt)$/i.test(f))) {
        out.category = 'asset';
        out.type = 'asset';
    } else if (files.length && files.every((f) => /\.(md|txt)$/i.test(f)) && subdirs.length === 0) {
        out.category = 'docs';
        out.type = 'docs';
    }
    return out;
}

function normalizeRun(run) {
    if (run === null) return null;
    if (typeof run === 'string') return { kind: 'npm', command: run, url: null, port: null };
    if (run && typeof run === 'object') {
        return {
            kind: run.kind || (run.command ? 'npm' : run.url ? 'static' : null),
            command: run.command || null,
            url: run.url || null,
            port: Number.isInteger(run.port) ? run.port : (run.port ? Number(run.port) || null : null)
        };
    }
    return undefined;
}

class ProjectScanner {
    /** opts: { baseDir, gamesDir, settings } */
    constructor(opts) {
        this.baseDir = opts.baseDir;
        this.gamesDir = opts.gamesDir;
        this.settings = opts.settings;
        this.seenFile = path.join((this.settings && this.settings.dataDir) || path.join(this.baseDir, 'data'), 'projects-seen.json');
        this.seen = null;
        this.entries = null;          // raw scan entries (before overrides)
        this.scannedAt = null;
        this.games = null;
        this.gamesAt = 0;
        this.projectsPromise = null;
        this.gamesPromise = null;
        this.projectsStale = false;
        this.gamesStale = false;
        this.mustAwaitGames = false;
        this.gitCache = new Map();    // dir -> { at, value }
        this.watchers = new Map();    // dir -> FSWatcher
        this.timer = null;
        this.lastScanMs = null;
        this.lastGamesMs = null;
    }

    /* ---------------- public API ---------------- */

    start() {
        this.refreshProjects().then(() => this.refreshGames()).catch((err) => console.error('[PROJECTS] initial scan failed:', err.message));
    }

    stop() {
        for (const w of this.watchers.values()) { try { w.close(); } catch { /* ignore */ } }
        this.watchers.clear();
    }

    /** { scannedAt, projects: [Project] } with settings overrides applied. */
    async getProjects(opts = {}) {
        if (!this.entries || opts.force) await this.refreshProjects();
        else if (this.projectsStale || Date.now() - this.scannedAt > TTL_MS) this.refreshProjects().catch(() => {});
        return { scannedAt: new Date(this.scannedAt).toISOString(), projects: this.entries.map((e) => this.toProject(e)) };
    }

    /** One project (overrides applied) or null. Awaits the first scan. */
    async getProject(id) {
        if (!this.entries) await this.refreshProjects();
        const e = this.entries.find((x) => x.id === id);
        return e ? this.toProject(e) : null;
    }

    /** Raw entry incl. internal fields (godotDir, dir). */
    async getEntry(id) {
        if (!this.entries) await this.refreshProjects();
        return this.entries.find((x) => x.id === id) || null;
    }

    /** /api/games array (same shape as the old server.js getGames). */
    async getGames(opts = {}) {
        if (!this.games || opts.force || this.mustAwaitGames) {
            this.mustAwaitGames = false;
            await this.refreshGames();
        } else if (this.gamesStale || Date.now() - this.gamesAt > TTL_MS) {
            this.refreshGames().catch(() => {});
        }
        return this.games;
    }

    /** Mark caches stale. awaitGames: next /api/games waits for fresh data. */
    invalidate({ projects = true, games = true, awaitGames = false } = {}) {
        if (projects) this.projectsStale = true;
        if (games) this.gamesStale = true;
        if (awaitGames) this.mustAwaitGames = true;
        this.scheduleRefresh();
    }

    /* ---------------- scanning ---------------- */

    scheduleRefresh() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            const p = this.projectsStale ? this.refreshProjects() : Promise.resolve();
            p.then(() => (this.gamesStale ? this.refreshGames() : null)).catch((err) => console.error('[PROJECTS] refresh failed:', err.message));
        }, DEBOUNCE_MS);
        if (this.timer.unref) this.timer.unref();
    }

    refreshProjects() {
        if (this.projectsPromise) return this.projectsPromise;
        this.projectsStale = false;
        const t0 = Date.now();
        this.projectsPromise = this.scanProjects()
            .then((entries) => {
                this.entries = entries;
                this.scannedAt = Date.now();
                this.lastScanMs = this.scannedAt - t0;
                this.syncWatchers();
                return entries;
            })
            .finally(() => { this.projectsPromise = null; });
        return this.projectsPromise;
    }

    refreshGames() {
        if (this.gamesPromise) return this.gamesPromise;
        this.gamesStale = false;
        const t0 = Date.now();
        this.gamesPromise = (async () => {
            if (!this.entries) await this.refreshProjects();
            const gameEntries = this.entries.filter((e) => e.inGamesDir && isGameFolder(e.names));
            const games = await mapLimit(gameEntries, 6, async (e) => {
                try {
                    const git = e.hasGit ? await this.git(e.dir) : null;
                    return await buildGame(this.gamesDir, e.gameId, e.folder, e.names, git);
                } catch (err) {
                    console.error('[GAMES] ' + e.folder + ':', err.message);
                    return null;
                }
            });
            this.games = games.filter(Boolean);
            this.gamesAt = Date.now();
            this.lastGamesMs = this.gamesAt - t0;
            return this.games;
        })().finally(() => { this.gamesPromise = null; });
        return this.gamesPromise;
    }

    /** git log (5 commits) for a repo dir, cached for GIT_TTL_MS. */
    async git(dir) {
        const hit = this.gitCache.get(dir);
        if (hit && Date.now() - hit.at < GIT_TTL_MS) return hit.value;
        const value = await gitLog(dir, 5);
        this.gitCache.set(dir, { at: Date.now(), value });
        return value;
    }

    roots() {
        const s = this.settings.get();
        return (Array.isArray(s.roots) ? s.roots : []).map((r) => ({
            path: this.settings.resolvePath(r.path),
            kind: r.kind || null,
            depth: r.depth || 1
        }));
    }

    async loadSeen() {
        if (this.seen) return this.seen;
        this.seen = (await readJson(this.seenFile)) || {};
        return this.seen;
    }

    async saveSeen() {
        try {
            await fsp.mkdir(path.dirname(this.seenFile), { recursive: true });
            const tmp = this.seenFile + '.tmp';
            await fsp.writeFile(tmp, JSON.stringify(this.seen, null, 2));
            await fsp.rename(tmp, this.seenFile);
        } catch (err) {
            console.error('[PROJECTS] could not save projects-seen.json:', err.message);
        }
    }

    async scanProjects() {
        const s = this.settings.get();
        const ignore = new Set((s.ignore || []).map((n) => String(n).toLowerCase()));
        const devices = Array.isArray(s.devices) ? s.devices : [];
        const seen = await this.loadSeen();

        // Game roots first so game ids win collisions (e.g. akma)
        const roots = this.roots().sort((a, b) => (b.kind === 'game') - (a.kind === 'game'));
        const candidates = [];
        for (const root of roots) {
            const dirents = await readdirSafe(root.path);
            for (const d of dirents) {
                if (!d.isDirectory() || d.name.startsWith('.') || ignore.has(d.name.toLowerCase())) continue;
                candidates.push({ root, folder: d.name, dir: path.join(root.path, d.name) });
            }
        }

        const scanned = await mapLimit(candidates, 8, async (c) => {
            const dirents = await readdirSafe(c.dir);
            const names = dirents.map((d) => d.name);
            const det = await detect(c.dir, c.folder, dirents, c.root.kind, ignore);
            const hasGit = names.some((n) => n.toLowerCase() === '.git');
            const [override, dirStat, git] = await Promise.all([
                names.includes('lumina.project.json') ? readJson(path.join(c.dir, 'lumina.project.json')) : null,
                statSafe(c.dir),
                hasGit ? this.git(c.dir) : null
            ]);
            // lastModified: newest top-level entry (cheap, no deep walk)
            let newest = dirStat ? dirStat.mtimeMs : 0;
            const tops = dirents.filter((d) => !d.name.startsWith('.') && !ignore.has(d.name.toLowerCase())).slice(0, 300);
            const stats = await mapLimit(tops, 16, (d) => statSafe(path.join(c.dir, d.name)));
            for (const st of stats) if (st && st.mtimeMs > newest) newest = st.mtimeMs;
            return { c, names, det, hasGit, override, dirStat, git, newest };
        });

        const byId = new Map();
        const entries = [];
        let seenChanged = false;
        for (const r of scanned) {
            const { c, det } = r;
            const baseId = slugify(c.folder) || 'project';
            const inGamesDir = samePath(c.root.path, this.gamesDir);
            const e = {
                id: baseId,
                gameId: baseId,
                folder: c.folder,
                dir: c.dir,
                inGamesDir,
                names: r.names,
                hasGit: r.hasGit,
                name: det.name || c.folder,
                category: det.category,
                type: det.type,
                entry: det.entry,
                run: det.run,
                canRun: null,
                hidden: false,
                duplicateOf: null,
                description: det.description,
                godotDir: det.godotDir,
                deviceId: null,
                lastModified: r.newest ? new Date(r.newest).toISOString() : null,
                git: r.git ? {
                    branch: r.git.branch,
                    lastCommitAt: r.git.commits[0] ? r.git.commits[0].date : null,
                    lastCommitMsg: r.git.commits[0] ? r.git.commits[0].message : null
                } : null,
                fileOverride: r.override && typeof r.override === 'object' ? r.override : null,
                birth: r.dirStat ? (r.dirStat.birthtimeMs || r.dirStat.ctimeMs) : Date.now()
            };

            // Collisions: a game folder elsewhere with a games-root id is a stale duplicate
            if (byId.has(e.id)) {
                const owner = byId.get(e.id);
                if (owner.category === 'game' && e.category === 'game') {
                    e.duplicateOf = owner.id;
                    e.hidden = true;
                }
                let n = 2;
                let candidate = e.id + '-' + (slugify(path.basename(c.root.path)) || n);
                while (byId.has(candidate)) candidate = e.id + '-' + (n++);
                e.id = candidate;
            }

            // Built-in special cases
            if (samePath(c.dir, this.baseDir)) {
                Object.assign(e, { category: 'tool', type: 'lumina', hidden: true, canRun: false, run: null, name: 'Lumina' });
            }
            const device = devices.find((d) => d && d.projectPath && samePath(d.projectPath, c.dir));
            if (device) {
                Object.assign(e, { category: 'device', type: device.type || 'device', canRun: false, run: null, deviceId: device.id, name: device.name || e.name });
            }
            if (!inGamesDir && KNOWN[e.id]) Object.assign(e, KNOWN[e.id]);
            if (e.category === 'asset' || e.category === 'docs' || e.type === 'empty') e.hidden = true;

            if (!seen[e.id]) {
                seen[e.id] = new Date(Math.min(e.birth || Date.now(), Date.now())).toISOString();
                seenChanged = true;
            }
            byId.set(e.id, e);
            entries.push(e);
        }
        if (seenChanged) await this.saveSeen();
        return entries;
    }

    /** Apply lumina.project.json + settings.projects[id] to a raw entry. */
    toProject(e) {
        const s = this.settings.get();
        const user = (s.projects && s.projects[e.id]) || {};
        const file = e.fileOverride || {};
        let run = e.run ? Object.assign({}, e.run) : null;
        let canRun = e.canRun;
        let entry = e.entry;
        let category = e.category;

        // lumina.project.json (read-only, in the project root)
        if (typeof file.entry === 'string' && file.entry) {
            entry = file.entry.replace(/\\/g, '/').replace(/^\/+/, '');
            if (!run) run = { kind: 'html', command: null, url: null, port: null };
        }
        if (file.run !== undefined) { const r = normalizeRun(file.run); if (r !== undefined) { run = r; canRun = null; } }
        if (file.port) {
            run = run || { kind: 'npm', command: null, url: null, port: null };
            run.port = Number(file.port) || null;
            if (!run.url && run.port) run.url = 'http://localhost:' + run.port;
        }
        if (typeof file.url === 'string') { run = run || { kind: 'static', command: null, url: null, port: null }; run.url = file.url; }
        if (typeof file.category === 'string' && /^(game|app|device|tool|asset|docs)$/.test(file.category)) category = file.category;

        // User settings overrides
        if (user.run !== undefined) { const r = normalizeRun(user.run); if (r !== undefined) { run = r; canRun = null; } }
        if (typeof user.url === 'string') { run = run || { kind: 'static', command: null, url: null, port: null }; run.url = user.url; }

        // Static kinds are served by Lumina at /p/:id/<entry>
        if (run && (run.kind === 'html' || run.kind === 'static') && entry && !run.url) {
            run.url = '/p/' + encodeURIComponent(e.id) + '/' + entry.split('/').map(encodeURIComponent).join('/');
        }
        if (canRun === null || canRun === undefined) {
            canRun = !!(run && (
                run.kind === 'godot'
                || ((run.kind === 'html' || run.kind === 'static') && (entry || run.url))
                || ((run.kind === 'npm' || run.kind === 'electron') && run.command)
            ));
        }

        const name = user.name || file.name || e.name;
        const type = e.type;
        const firstSeen = this.seen && this.seen[e.id] ? Date.parse(this.seen[e.id]) : null;
        return {
            id: e.id,
            name,
            path: e.dir,
            category,
            type,
            typeLabel: TYPE_LABELS[type] || type,
            entry: entry || null,
            run: run ? { kind: run.kind || null, command: run.command || null, url: run.url || null, port: run.port || null }
                : { kind: null, command: null, url: null, port: null },
            canRun,
            pinned: !!user.pinned,
            hidden: user.hidden !== undefined ? !!user.hidden : !!e.hidden,
            isNew: !!(firstSeen && Date.now() - firstSeen < NEW_MS),
            duplicateOf: e.duplicateOf,
            lastModified: e.lastModified,
            git: e.git,
            icon: user.icon || file.icon || TYPE_ICONS[type] || DEFAULT_ICONS[category] || 'grid',
            color: user.color || file.color || colorFor(e.id),
            initials: initialsFor(name),
            description: file.description || e.description || null,
            gameId: e.inGamesDir && category === 'game' ? e.gameId : null,
            deviceId: e.deviceId
        };
    }

    /* ---------------- watching ---------------- */

    syncWatchers() {
        const wanted = new Map();
        for (const r of this.roots()) wanted.set(r.path, 'root');
        for (const e of this.entries || []) if (e.inGamesDir && e.category === 'game') wanted.set(e.dir, 'game');

        for (const [dir, w] of this.watchers) {
            if (!wanted.has(dir)) { try { w.close(); } catch { /* ignore */ } this.watchers.delete(dir); }
        }
        for (const [dir, kind] of wanted) {
            if (this.watchers.has(dir)) continue;
            try {
                const w = fs.watch(dir, { persistent: false }, (event, filename) => {
                    if (kind === 'root') {
                        // A folder appeared, vanished or was renamed
                        if (event === 'rename') this.invalidate({ projects: true, games: true });
                    } else if (!filename || WATCHED_GAME_FILES.has(String(filename).toLowerCase())) {
                        this.invalidate({ projects: event === 'rename', games: true });
                    }
                });
                w.on('error', () => { try { w.close(); } catch { /* ignore */ } this.watchers.delete(dir); });
                this.watchers.set(dir, w);
            } catch { /* folder may not exist */ }
        }
    }
}

module.exports = { ProjectScanner, detect, TYPE_LABELS };
