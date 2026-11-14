/* ============================================================
   server/lib/git-changes.js — "what changed" in a time window

   changes(cwd, { from, to, uncommitted }) runs git (through
   server/lib/launch.js gitCapture: execFile, no shell, timeout) on the
   repo that contains `cwd`, collects commits in [from, to] with
   --numstat, optionally adds uncommitted work (git diff --numstat HEAD
   + untracked files, flagged), and groups files into areas with
   AREA_RULES.

   Weighting for pct: text files count their changed lines (added +
   removed). Binary files and asset files (models, images, audio — even
   text formats such as .obj/.gltf/.svg) count by file: each weighs as
   much as the average changed text file in the same result (1 when there
   are none). pct = an area's share of the total weight.
   ============================================================ */
'use strict';

const path = require('path');
const { gitCapture } = require('./launch');

/* ------------------------------------------------------------
   AREAS + AREA_RULES — first matching rule wins. Paths are tested
   lower-case with forward slashes, relative to the repo root. A trailing
   ".import" or ".uid" (Godot sidecar files) is stripped first, so
   "hero.png.import" counts as art and "player.gd.uid" as code.
   ------------------------------------------------------------ */
const AREAS = [
    { id: 'tests',     label: 'Tests' },
    { id: 'docs',      label: 'Docs' },
    { id: 'audio',     label: 'Audio' },
    { id: 'animation', label: 'Animation' },
    { id: 'art',       label: '3D models & art' },
    { id: 'ui',        label: 'UI' },
    { id: 'battle',    label: 'Battle/combat' },
    { id: 'code',      label: 'Gameplay & server code' },
    { id: 'config',    label: 'Config/data' },
    { id: 'other',     label: 'Other' }
];

const ART_EXT = 'glb|gltf|fbx|obj|mtl|blend|blend1|dae|3ds|usd|usdz|vox|png|jpe?g|webp|gif|bmp|tga|psd|kra|aseprite|ase|exr|hdr|ktx2?|dds|svg|ico|xcf';
const AUDIO_EXT = 'wav|ogg|mp3|flac|opus|m4a|aiff?|mid|midi';
const BATTLE_WORDS = 'battle|combat|atb|enem(y|ies)|abilit(y|ies)|boss|weapon|damage|hitbox|hurtbox|attack|spell|skill_?tree|limit_?break';

const AREA_RULES = [
    // Tests
    { area: 'tests', re: /(^|\/)(tests?|__tests__|spec|specs)\// },
    { area: 'tests', re: /(\.|_)(test|spec)\.[a-z0-9]+$/ },
    { area: 'tests', re: /(^|\/)test_[^/]+$/ },
    // Docs
    // (by extension only: data files under docs/ count as Config/data, images as art)
    { area: 'docs', re: /\.(md|markdown|mdx|rst|txt|adoc|pdf|docx?)$/ },
    // Audio
    { area: 'audio', re: new RegExp('\\.(' + AUDIO_EXT + ')$') },
    { area: 'audio', re: /(^|\/)(audio|sfx|sounds?|music)\// },
    // Animation: animation folders, Godot/Unity animation resources, AnimationPlayer libraries
    { area: 'animation', re: /(^|\/)anim(ation)?s?\// },
    { area: 'animation', re: /\.(anim|animlib|controller|overridecontroller|bvh)$/ },
    { area: 'animation', re: /(^|[\/_.\-])anim(ation)?(s|_?library|_?player|_?tree)?[_.\-][^/]*\.(tres|res|tscn|gd|json)$/ },
    // 3D models & art: art files anywhere, resources under assets/, anything under art folders, shaders/materials
    { area: 'art', re: new RegExp('\\.(' + ART_EXT + ')$') },
    { area: 'art', re: /(^|\/)(assets|asset_packs)\/.*\.(bin|tres|res|mesh|meshlib|scn|material)$/ },
    { area: 'art', re: /(^|\/)(models?|meshes|textures?|sprites?|art|materials?|shaders?|vfx|particles|concepts?|refimages|brand|shared_assets\/(3d|2d|textures))\// },
    { area: 'art', re: /\.(gdshader|gdshaderinc|shader|material|mat)$/ },
    // UI: UI folders (Godot scenes/scripts too), web front-end (js/css/html), fonts, themes
    { area: 'ui', re: /(^|\/)(ui|hud|gui|menus?|screens?|widgets?|dialogs?|themes?|overlays?|css|styles?|fonts?|frontend|views?|components?|tabs)\// },
    { area: 'ui', re: /\.(css|scss|sass|less|html?|vue|svelte|jsx|tsx|ttf|otf|woff2?|fnt)$/ },
    { area: 'ui', re: /(^|\/)js\// },
    { area: 'ui', re: /(^|[\/_.\-])(hud|menu|ui|theme)[_.\-][^/]*$/ },
    // Battle/combat: code, scenes and data whose path names the fight systems
    { area: 'battle', re: new RegExp('(^|[\\/_.\\-])(' + BATTLE_WORDS + ')') },
    // Code: gameplay scripts and scenes, server and tooling
    { area: 'code', re: /\.(gd|cs|gdextension|tscn|scn|js|mjs|cjs|ts|py|cpp|cc|c|h|hpp|rs|go|lua|java|kt|swift|ps1|psm1|bat|cmd|sh)$/ },
    // Config/data
    { area: 'config', re: /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|godot|tres|res|csv|tsv|xml|env|lock|plist|properties)$/ },
    { area: 'config', re: /(^|\/)(\.gitignore|\.gitattributes|\.editorconfig|\.npmrc|dockerfile|makefile|license)$/ },
    { area: 'config', re: /(^|\/)(data|config|settings)\// }
];

// Asset files weigh by file even when git sees text (.obj/.gltf/.svg would otherwise swamp the code)
const ASSET_FILE_RE = new RegExp('\\.(' + ART_EXT + '|' + AUDIO_EXT + '|bin)$');
const SIDECAR_RE = /\.(import|uid)$/;

const AREA_LABEL = Object.fromEntries(AREAS.map(a => [a.id, a.label]));

function normFile(file) {
    return String(file || '').replace(/\\/g, '/').toLowerCase().replace(SIDECAR_RE, '');
}

function areaOf(file) {
    const p = normFile(file);
    for (const r of AREA_RULES) if (r.re.test(p)) return r.area;
    return 'other';
}

/* ---------------- git ---------------- */

const SEP_REC = '\x1e';
const SEP_FLD = '\x1f';

function toIso(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v);
    return Number.isFinite(n) ? new Date(n).toISOString() : null;
}

/** "a\tb\tpath" numstat line -> { added, removed, binary, file } */
function parseNumstat(line) {
    const m = String(line || '').match(/^(-|\d+)\t(-|\d+)\t(.+)$/);
    if (!m) return null;
    let file = m[3].trim();
    if (file.includes(' => ')) {   // rename notation, should not appear with --no-renames
        file = file.replace(/\{[^}]* => ([^}]*)\}/g, '$1').replace(/^.* => /, '').replace(/\/\//g, '/');
    }
    if (file.startsWith('"') && file.endsWith('"')) { try { file = JSON.parse(file); } catch { /* keep */ } }
    const binary = m[1] === '-' && m[2] === '-';
    return { added: binary ? 0 : Number(m[1]), removed: binary ? 0 : Number(m[2]), binary, file };
}

function unavailable(reason, extra) {
    return Object.assign({ available: false, reason }, extra || {});
}

async function repoInfo(cwd) {
    const top = await gitCapture(cwd, ['rev-parse', '--show-toplevel']);
    if (top.missing) return { error: unavailable('Git is not installed (or not on PATH), so changes cannot be shown.') };
    if (!top.ok) return { error: unavailable('This folder is not inside a git repository.') };
    const root = path.resolve(top.stdout.trim());
    const head = await gitCapture(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const branch = head.ok ? await gitCapture(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) : null;
    return { root, hasCommits: head.ok, branch: branch && branch.ok ? branch.stdout.trim() : null };
}

/**
 * @param {string} cwd  folder inside a git repo (validated by the caller)
 * @param {object} o
 *   from, to      ISO / ms window (to defaults to now)
 *   uncommitted   true -> include `git diff --numstat HEAD` + untracked files (flagged)
 *   maxCommits    cap (default 500)
 */
async function changes(cwd, o = {}) {
    const from = toIso(o.from);
    const to = toIso(o.to) || new Date().toISOString();
    if (!from) return unavailable('A start time ("from") is needed.');
    let info;
    try { info = await repoInfo(cwd); } catch (err) { return unavailable(err.message || 'Folder not found.'); }
    if (info.error) return info.error;

    const sub = path.relative(info.root, path.resolve(cwd));
    const scoped = !!sub && !sub.startsWith('..') && !path.isAbsolute(sub);
    const pathspec = scoped ? ['--', '.'] : [];
    const result = {
        available: true,
        repo: info.root,
        scope: scoped ? sub.replace(/\\/g, '/') : null,
        branch: info.branch,
        from, to,
        commits: [],
        uncommitted: null,
        areas: [],
        totals: { files: 0, added: 0, removed: 0, commits: 0 },
        truncated: false
    };
    const files = new Map();   // path -> { file, added, removed, binary, area, commits:Set, uncommitted }
    const touch = (s, commitIdx, isUncommitted) => {
        let f = files.get(s.file);
        if (!f) { f = { file: s.file, added: 0, removed: 0, binary: false, area: areaOf(s.file), commits: new Set(), uncommitted: false }; files.set(s.file, f); }
        f.added += s.added; f.removed += s.removed; f.binary = f.binary || s.binary;
        if (commitIdx !== null) f.commits.add(commitIdx);
        if (isUncommitted) f.uncommitted = true;
    };

    if (info.hasCommits) {
        const max = Math.max(1, Math.min(2000, Number(o.maxCommits) || 500));
        // %x1e / %x1f are expanded by git into record / field separators
        const log = await gitCapture(cwd, ['-c', 'core.quotepath=off', 'log', '--no-color', '--no-renames', '--numstat',
            '--since=' + from, '--until=' + to, '-n', String(max + 1),
            '--format=%x1e%H%x1f%aI%x1f%an%x1f%s', ...pathspec], { timeoutMs: 15000 });
        if (!log.ok) return unavailable(log.timedOut ? 'Git took too long to answer.' : 'Git could not read the history: ' + (log.stderr.trim().split('\n')[0] || 'unknown error'));
        const recs = log.stdout.split(SEP_REC).filter(r => r.trim());
        if (recs.length > max) { result.truncated = true; recs.length = max; }
        for (const rec of recs) {
            const lines = rec.split('\n');
            const [hash, at, author, subject] = lines[0].split(SEP_FLD);
            const idx = result.commits.length;
            const c = { hash: String(hash).slice(0, 10), at, author, subject: subject || '', files: 0, added: 0, removed: 0 };
            for (const l of lines.slice(1)) {
                const s = parseNumstat(l);
                if (!s) continue;
                c.files++; c.added += s.added; c.removed += s.removed;
                touch(s, idx, false);
            }
            result.commits.push(c);
        }
    }

    if (o.uncommitted) {
        const u = { files: 0, added: 0, removed: 0, untracked: 0 };
        if (info.hasCommits) {
            const diff = await gitCapture(cwd, ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-renames', '--numstat', 'HEAD', ...pathspec]);
            if (diff.ok) {
                for (const l of diff.stdout.split('\n')) {
                    const s = parseNumstat(l);
                    if (!s) continue;
                    u.files++; u.added += s.added; u.removed += s.removed;
                    touch(s, null, true);
                }
            }
        }
        const untracked = await gitCapture(cwd, ['-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', ...pathspec]);
        if (untracked.ok) {
            const list = untracked.stdout.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 2000);
            for (const file of list) {
                // ls-files prints paths relative to cwd; make them repo-relative like numstat
                const rel = scoped ? path.posix.join(sub.replace(/\\/g, '/'), file) : file;
                u.files++; u.untracked++;
                touch({ file: rel, added: 0, removed: 0, binary: true }, null, true);
            }
        }
        result.uncommitted = u;
    }

    if (!info.hasCommits) result.note = 'The repository has no commits yet.';

    const all = [...files.values()];
    const byFile = f => f.binary || f.added + f.removed === 0 || ASSET_FILE_RE.test(normFile(f.file));
    const text = all.filter(f => !byFile(f));
    const avg = text.length ? Math.max(1, Math.round(text.reduce((s, f) => s + f.added + f.removed, 0) / text.length)) : 1;
    const weight = f => byFile(f) ? avg : f.added + f.removed;
    const totalW = all.reduce((s, f) => s + weight(f), 0) || 1;

    const byArea = new Map();
    for (const f of all) {
        let a = byArea.get(f.area);
        if (!a) { a = { area: f.area, label: AREA_LABEL[f.area], files: 0, binaryFiles: 0, added: 0, removed: 0, weight: 0, uncommittedFiles: 0, commitIdx: new Set(), list: [] }; byArea.set(f.area, a); }
        a.files++; a.added += f.added; a.removed += f.removed; a.weight += weight(f);
        if (f.binary) a.binaryFiles++;
        if (f.uncommitted) a.uncommittedFiles++;
        for (const i of f.commits) a.commitIdx.add(i);
        a.list.push(f);
    }
    result.areas = [...byArea.values()].map(a => ({
        area: a.area,
        label: a.label,
        files: a.files,
        binaryFiles: a.binaryFiles,
        added: a.added,
        removed: a.removed,
        pct: Math.round(a.weight / totalW * 1000) / 10,
        uncommittedFiles: a.uncommittedFiles,
        commits: [...a.commitIdx].sort((x, y) => x - y).map(i => ({ hash: result.commits[i].hash, subject: result.commits[i].subject, at: result.commits[i].at })),
        topFiles: a.list.sort((x, y) => weight(y) - weight(x)).slice(0, 8).map(f => ({ file: f.file, added: f.added, removed: f.removed, binary: f.binary, uncommitted: f.uncommitted }))
    })).sort((x, y) => y.pct - x.pct || y.files - x.files);
    result.totals = {
        files: all.length,
        added: all.reduce((s, f) => s + f.added, 0),
        removed: all.reduce((s, f) => s + f.removed, 0),
        commits: result.commits.length
    };
    return result;
}

module.exports = { changes, areaOf, AREAS, AREA_RULES, toIso };
