/* ============================================================
   server/lib/settings.js — Lumina's own settings file
   data/lumina.settings.json holds machine paths, scan roots,
   devices and per-project overrides (pin, hide, rename, run...).
   Lumina only ever writes this file — never files inside projects.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
    version: 1,
    // Folders scanned for projects (depth = how many levels below the root)
    roots: [
        { path: 'Z:\\Development', depth: 1 },
        { path: '{lumina}\\games', depth: 1, kind: 'game' }
    ],
    // Folder names never treated as projects (case-insensitive)
    ignore: ['node_modules', '.git', '.claude', '.skills', '.vscode', 'screenshots'],
    godotExe: 'C:\\Users\\nick\\Downloads\\Godot_v4.6-stable_win64.exe\\Godot_v4.6-stable_win64.exe',
    godotConsoleExe: 'Z:\\Godot\\Godot_v4.6-stable_win64_console.exe',
    comfyui: { dir: 'Z:\\ComfyUI-Hunyuan', url: 'http://127.0.0.1:8189' },
    claude: { skipPermissions: true },
    chatgpt: { url: 'https://chatgpt.com/' },
    devices: [
        {
            id: 'batocera',
            name: 'Batocera',
            type: 'batocera',
            host: '192.168.68.215',
            user: 'root',
            projectPath: 'Z:\\Development\\RaspberryPi'
        }
    ],
    // Per-project overrides keyed by project id:
    // { pinned, hidden, name, icon, color, run, url }
    projects: {}
};

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, extra) {
    if (!isPlainObject(base) || !isPlainObject(extra)) return extra === undefined ? base : extra;
    const out = { ...base };
    for (const key of Object.keys(extra)) {
        out[key] = isPlainObject(base[key]) && isPlainObject(extra[key])
            ? deepMerge(base[key], extra[key])
            : extra[key];
    }
    return out;
}

class Settings {
    constructor(baseDir) {
        this.baseDir = baseDir;
        // LUMINA_SETTINGS: alternate settings file (load tests / spare instances).
        // Lumina's per-instance state that belongs with the settings (projects-seen.json)
        // is kept next to it, so a test instance never touches data/.
        this.file = process.env.LUMINA_SETTINGS
            ? path.resolve(process.env.LUMINA_SETTINGS)
            : path.join(baseDir, 'data', 'lumina.settings.json');
        this.dataDir = path.dirname(this.file);
        this.data = null;
        this.load();
    }

    load() {
        let stored = {};
        try {
            stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (err) {
            if (err.code !== 'ENOENT') console.warn('[SETTINGS] Could not read settings, using defaults:', err.message);
        }
        this.data = deepMerge(DEFAULTS, stored);
        if (!fs.existsSync(this.file)) this.save();
        return this.data;
    }

    get() {
        return this.data;
    }

    /** Resolve "{lumina}" placeholders in a configured path. */
    resolvePath(p) {
        return path.resolve(String(p || '').replace('{lumina}', this.baseDir));
    }

    /** Merge a partial object into the settings and persist it. */
    update(patch) {
        this.data = deepMerge(this.data, patch || {});
        this.save();
        return this.data;
    }

    /** Merge overrides for one project (null value removes a key). */
    updateProject(id, patch) {
        const current = { ...(this.data.projects[id] || {}) };
        for (const [k, v] of Object.entries(patch || {})) {
            if (v === null) delete current[k];
            else current[k] = v;
        }
        const projects = { ...this.data.projects, [id]: current };
        if (!Object.keys(current).length) delete projects[id];
        this.data.projects = projects;
        this.save();
        return current;
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
            fs.renameSync(tmp, this.file);
        } catch (err) {
            console.error('[SETTINGS] Save failed:', err.message);
        }
    }
}

module.exports = { Settings, DEFAULTS };
