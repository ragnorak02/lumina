/* ============================================================
   scanners/games_scanner.js — async port of server.js getGames()
   and discoverGameArt(). Produces exactly the /api/games entry
   shape, without sync fs or execSync.

   Differences from the old version (intentional):
   - completion never comes from CLAUDE.md checkboxes (CLAUDE.md
     rule: no markdown metrics). It is game.config.json
     meta.progressPercent, then project_status.json
     health.progressPercent, then 0.
   - the 'hwarangs-path' unity/placeholder hack is gone (that id never
     matched anyway; the real id is 'hwarang-s-path', a Godot project).
   ============================================================ */
'use strict';

const path = require('path');
const fsp = require('fs').promises;
const { createLimiter, exists, readJson, readdirSafe, gitLog } = require('./scan_util');

const fsLimit = createLimiter(16);

const ART_EXTS = new Set(['.png', '.jpg', '.jpeg', '.svg', '.gif', '.webp']);
const CODE_EXTS = new Set(['.gd', '.js', '.cs', '.tscn', '.tres', '.gdshader']);
const SKIP_DIRS = new Set(['.git', '.godot', '.claude', 'node_modules', '.import', 'addons']);

/* Icon/color fallbacks for games without them in config (from server.js) */
const GAME_ICONS = {
    akma: '⚔️', crystal3d: '💎', finalfantasy3d: '✨',
    fishing: '🎣', 'hwarangs-path': '🏹', kingdomdefense: '🏰',
    mechwar: '🤖', monsterbattle: '👾', pocketdragon: '🐉',
    smashland: '💥', zelda: '🗡️',
    lastfantasy: '⚔️', drift: '🏎️', rythemwar: '🥁'
};
const GAME_COLORS = {
    akma: '#8b0000', crystal3d: '#4a1a6b', finalfantasy3d: '#1a3a6b',
    fishing: '#1a5a5a', 'hwarangs-path': '#6b3a1a', kingdomdefense: '#2a5a1a',
    mechwar: '#4a4a4a', monsterbattle: '#2c1a4a', pocketdragon: '#8b3a00',
    smashland: '#6b1a3a', zelda: '#2e5930',
    lastfantasy: '#1a1a6b', drift: '#3a3a3a', rythemwar: '#6b1a4a'
};

async function listNames(dir) {
    try { return await fsLimit(() => fsp.readdir(dir)); } catch { return null; }
}

/** Async port of discoverGameArt (same priority order and output). */
async function discoverGameArt(folderPath, folderName, config, rootNames) {
    let thumbnail = null;
    const gallery = [];
    try {
        if (config && config.thumbnail && await exists(path.join(folderPath, config.thumbnail))) {
            thumbnail = folderName + '/' + config.thumbnail;
        }
        if (!thumbnail && await exists(path.join(folderPath, 'assets', 'sprites', 'ui', 'icon.png'))) {
            thumbnail = folderName + '/assets/sprites/ui/icon.png';
        }
        const lower = new Set((rootNames || []).map((n) => n.toLowerCase()));
        if (!thumbnail && lower.has('icon.png')) thumbnail = folderName + '/icon.png';
        if (!thumbnail && lower.has('icon.svg')) thumbnail = folderName + '/icon.svg';
        if (!thumbnail && config && config.launch && config.launch.projectSubdir) {
            if (await exists(path.join(folderPath, config.launch.projectSubdir, 'icon.svg'))) {
                thumbnail = folderName + '/' + config.launch.projectSubdir + '/icon.svg';
            }
        }

        const seen = new Set();
        const addImage = (rel) => {
            if (gallery.length >= 8 || seen.has(rel)) return;
            seen.add(rel);
            gallery.push(rel);
        };
        const isArt = (f) => ART_EXTS.has(path.extname(f).toLowerCase()) && !f.endsWith('.import');

        const [refNames, aiNames] = await Promise.all([
            listNames(path.join(folderPath, 'refImages')),
            listNames(path.join(folderPath, 'aiReferenceMaterial'))
        ]);
        (refNames || []).forEach((f) => { if (isArt(f)) addImage(folderName + '/refImages/' + f); });
        (rootNames || []).forEach((f) => {
            if (isArt(f) && f !== 'icon.png' && f !== 'icon.svg') addImage(folderName + '/' + f);
        });
        (aiNames || []).forEach((f) => { if (isArt(f)) addImage(folderName + '/aiReferenceMaterial/' + f); });

        if (!thumbnail && gallery.length > 0) thumbnail = gallery[0];
        if (!thumbnail && rootNames) {
            const png = rootNames.find((f) => f.toLowerCase().endsWith('.png'));
            if (png) thumbnail = folderName + '/' + png;
        }
        return { thumbnail, gallery };
    } catch {
        return { thumbnail: null, gallery: [] };
    }
}

/**
 * Newest code file below `root` (depth <= 4), same semantics as the old
 * synchronous depth-first walk: the first file (in walk order) with the
 * strictly greatest mtime wins. Directories are read in parallel, then
 * combined in entry order so the result is deterministic.
 */
async function newestCodeFile(dir, depth, scanRoot) {
    if (depth > 4) return null;
    let entries;
    try { entries = await fsLimit(() => fsp.readdir(dir, { withFileTypes: true })); } catch { return null; }
    const parts = await Promise.all(entries.map(async (de) => {
        const full = path.join(dir, de.name);
        if (de.isDirectory()) {
            return SKIP_DIRS.has(de.name) ? null : newestCodeFile(full, depth + 1, scanRoot);
        }
        if (de.isFile() && CODE_EXTS.has(path.extname(de.name).toLowerCase())) {
            try {
                const st = await fsLimit(() => fsp.stat(full));
                return { mtime: st.mtimeMs, file: path.relative(scanRoot, full).replace(/\\/g, '/') };
            } catch { return null; }
        }
        return null;
    }));
    let best = null;
    for (const p of parts) if (p && p.mtime > (best ? best.mtime : 0)) best = p;
    return best;
}

function normalizeEngine(config) {
    let engine = 'Unknown';
    let engineType = 'unknown';
    if (config.engine && typeof config.engine === 'object' && config.engine.name) {
        engine = config.engine.name + ' ' + (config.engine.version || '');
        engineType = config.engine.name.toLowerCase();
    } else if (typeof config.engine === 'string') {
        engine = config.engine;
        const el = engine.toLowerCase();
        if (el.indexOf('godot') !== -1) {
            engineType = 'godot';
            if (config.engineVersion) engine = 'Godot ' + config.engineVersion;
        } else if (el.indexOf('unity') !== -1) {
            engineType = 'unity';
            if (config.engineVersion) engine = 'Unity ' + config.engineVersion;
        } else if (el.indexOf('html') !== -1) {
            engineType = 'html';
            engine = 'HTML5/JS';
        }
    }
    return { engine, engineType };
}

/** True when the folder qualifies for /api/games (same rule as before). */
function isGameFolder(names) {
    return names.some((n) => {
        const l = n.toLowerCase();
        return l === 'game.config.json' || l === 'claude.md' || l === 'project.godot';
    });
}

/**
 * Build one /api/games entry. `gamesDir` is lumina/games, `folderName`
 * the game folder, `rootNames` its readdir names (already listed by the
 * project scanner), `git` an optional pre-fetched gitLog() result.
 */
async function buildGame(gamesDir, gameId, folderName, rootNames, git) {
    const folderPath = path.join(gamesDir, folderName);
    // Windows file names are case-insensitive (the old existsSync checks were too)
    const lower = new Set(rootNames.map((n) => n.toLowerCase()));
    const has = (n) => lower.has(n.toLowerCase());

    const [configRaw, projectStatus, testResults] = await Promise.all([
        has('game.config.json') ? readJson(path.join(folderPath, 'game.config.json')) : null,
        has('project_status.json') ? readJson(path.join(folderPath, 'project_status.json')) : null,
        has('tests') ? readJson(path.join(folderPath, 'tests', 'test_results.json')) : null
    ]);
    const config = configRaw && typeof configRaw === 'object' ? configRaw : {};

    const { engine, engineType } = normalizeEngine(config);
    const meta = config.meta || config.metadata || config.extended || {};
    const version = meta.buildVersion || config.version || '0.0.0';
    const completion = meta.progressPercent != null ? meta.progressPercent : 0;
    const phase = meta.currentPhase || (completion > 50 ? 'Development' : completion > 10 ? 'Prototype' : 'Concept');

    // JSON-only completion: config first, then project_status.json
    let liveCompletion = completion;
    if (meta.progressPercent == null && projectStatus && projectStatus.health
        && typeof projectStatus.health.progressPercent === 'number') {
        liveCompletion = projectStatus.health.progressPercent;
    }

    let launchType = engineType;
    if (config.launch && config.launch.type) launchType = config.launch.type;
    if (gameId === 'zelda') launchType = 'html';

    const claudeMdPath = has('claude.md') ? folderName + '/claude.md'
        : has('CLAUDE.md') ? folderName + '/CLAUDE.md' : null;
    const gameDirectionPath = has('game_direction.md') ? folderName + '/game_direction.md' : null;
    const achievementsPath = has('achievements.json') ? folderName + '/achievements.json' : null;

    // tests/ contents (runner + results file) in one readdir
    const testNames = has('tests') ? ((await listNames(path.join(folderPath, 'tests'))) || []).map((n) => n.toLowerCase()) : [];
    const hasTestRunner = ['run-tests.bat', 'run-tests.sh', 'run-tests.mjs', 'run-tests.gd'].some((f) => testNames.includes(f));
    const hasTestResultsFile = testNames.includes('test_results.json');

    let tags = [];
    if (config.features && Array.isArray(config.features)) {
        tags = config.features.slice(0, 3);
    } else if (meta.features && Array.isArray(meta.features)) {
        tags = meta.features.slice(0, 3).map((f) => (f.length > 30 ? f.substring(0, 30) : f));
    }
    if (tags.length === 0 && config.genre) {
        tags = Array.isArray(config.genre) ? config.genre.slice(0, 3)
            : String(config.genre).split(/[,/]/).map((t) => t.trim()).slice(0, 3);
    }

    const complianceMap = {
        'CLAUDE.md': !!claudeMdPath,
        'game_direction.md': !!gameDirectionPath,
        'test_plan.md': has('test_plan.md'),
        'status.html': has('status.html'),
        'game.config.json': has('game.config.json'),
        'project_status.json': !!projectStatus,
        'achievements.json': !!achievementsPath,
        'achievements_integration.md': has('achievements_integration.md')
    };
    const dashMissing = Object.keys(complianceMap).filter((k) => !complianceMap[k]);

    const projSub = (config.launch && config.launch.projectSubdir) || '';
    const scanRoot = projSub ? path.join(folderPath, projSub) : folderPath;
    const [newest, art, gitInfo] = await Promise.all([
        newestCodeFile(scanRoot, 0, scanRoot),
        discoverGameArt(folderPath, folderName, config, rootNames),
        git !== undefined ? Promise.resolve(git) : (has('.git') ? gitLog(folderPath, 5) : Promise.resolve(null))
    ]);
    const lastCodeMtime = newest ? newest.mtime : 0;
    const lastCodeUpdate = lastCodeMtime > 0 ? new Date(lastCodeMtime).toISOString() : null;
    const daysSinceUpdate = lastCodeMtime > 0 ? Math.floor((Date.now() - lastCodeMtime) / 86400000) : null;
    const recentCommits = gitInfo && gitInfo.commits ? gitInfo.commits.slice(0, 5) : [];
    const lastCommitMsg = recentCommits.length ? (recentCommits[0].message || null) : null;

    const ps = projectStatus || {};
    const psf = ps.features || {};
    const psm = ps.milestones || {};
    const featureFlags = {
        controllerSupport: psf.controllerSupport || 'unknown',
        firstVisualUpgrade: psm.firstGraphicsPass !== undefined ? (psm.firstGraphicsPass ? 'complete' : 'missing') : 'unknown',
        achievements: psf.achievementsSystem || 'unknown',
        testingScripts: psf.testScripts || 'unknown',
        documentationComplete: (complianceMap['CLAUDE.md'] && complianceMap['game_direction.md'] && complianceMap['test_plan.md'])
            ? 'complete' : (complianceMap['CLAUDE.md'] ? 'partial' : 'missing')
    };

    const validation = { valid: true, errors: [] };
    if (!projectStatus) {
        validation.valid = false;
        validation.errors.push('project_status.json missing');
    } else {
        for (const k of ['schemaVersion', 'gameId', 'title', 'lastUpdated', 'health', 'tech', 'features', 'milestones', 'testing', 'links']) {
            if (!(k in projectStatus)) validation.errors.push('Missing key: ' + k);
        }
        if (projectStatus.features && typeof projectStatus.features === 'object') {
            const FEATURE_VALUES = new Set(['unknown', 'missing', 'partial', 'complete']);
            for (const fk of ['controllerSupport', 'achievementsSystem', 'testScripts', 'saveSystem', 'settingsMenu', 'audio', 'vfx']) {
                if (!(fk in projectStatus.features)) validation.errors.push('Missing feature: ' + fk);
                else if (!FEATURE_VALUES.has(projectStatus.features[fk])) validation.errors.push('Invalid feature value: ' + fk);
            }
        }
        if (validation.errors.length > 0) validation.valid = false;
    }

    const psTesting = projectStatus ? projectStatus.testing : null;
    const testStatus = psTesting ? psTesting.status : 'unknown';
    const healthColor = testStatus === 'pass' ? 'green' : (testStatus === 'fail' || testStatus === 'error') ? 'red' : 'gray';
    const phaseObj = projectStatus && projectStatus.phase && typeof projectStatus.phase === 'object' ? projectStatus.phase : null;

    return {
        id: gameId,
        name: config.title || config.name || folderName,
        folder: folderName,
        art,
        engine,
        engineType,
        genre: config.genre || 'Unknown',
        phase,
        version,
        completion: liveCompletion,
        status: 'active',
        icon: GAME_ICONS[gameId] || '🎮',
        color: GAME_COLORS[gameId] || '#333333',
        tags,
        hasTestRunner,
        health: {
            tests: {
                status: healthColor,
                total: testResults ? testResults.testsTotal : 0,
                passed: testResults ? testResults.testsPassed : 0,
                failed: testResults ? (testResults.testsFailed || 0) : 0,
                lastRun: (testResults && testResults.timestamp) || (psTesting && psTesting.lastRunAt) || null
            },
            build: 'unknown',
            lastCommit: meta.lastGameplayUpdate || null
        },
        files: {
            claudeMd: claudeMdPath,
            gameDirection: gameDirectionPath,
            gameConfig: complianceMap['game.config.json'] ? folderName + '/game.config.json' : null,
            projectStatus: projectStatus ? folderName + '/project_status.json' : null,
            testResults: hasTestResultsFile ? folderName + '/tests/test_results.json' : null,
            achievements: achievementsPath
        },
        launch: { type: launchType, projectDir: folderName },
        sharedAssetPackages: (config.sharedAssets && config.sharedAssets.packages) || [],
        subphase: projectStatus ? (projectStatus.subphaseIndex || (phaseObj && phaseObj.subphaseIndex) || null) : null,
        currentGoal: projectStatus ? ((phaseObj && phaseObj.currentGoal) || projectStatus.currentGoal || null) : null,
        currentTask: projectStatus ? ((phaseObj && phaseObj.currentTask) || projectStatus.currentTask || null) : null,
        workMode: projectStatus ? ((phaseObj && phaseObj.status) || projectStatus.workMode || null) : null,
        features: projectStatus ? projectStatus.features : null,
        milestones: projectStatus ? projectStatus.milestones : null,
        tech: projectStatus ? projectStatus.tech : null,
        testingStatus: projectStatus ? projectStatus.testing : null,
        projectHealth: projectStatus ? projectStatus.health : null,
        lastStatusUpdate: projectStatus ? projectStatus.lastUpdated : null,
        dashboard: {
            compliance: {
                hasClaudeMd: complianceMap['CLAUDE.md'],
                hasGameDirection: complianceMap['game_direction.md'],
                hasTestPlan: complianceMap['test_plan.md'],
                hasStatusHtml: complianceMap['status.html'],
                hasGameConfig: complianceMap['game.config.json'],
                hasProjectStatus: complianceMap['project_status.json'],
                hasAchievements: complianceMap['achievements.json'],
                hasAchievementsIntegration: complianceMap['achievements_integration.md'],
                missingFiles: dashMissing,
                complianceScore: 8 - dashMissing.length,
                complianceTotal: 8
            },
            dates: {
                lastCodeUpdate,
                daysSinceUpdate,
                lastCodeFile: newest ? newest.file : null,
                lastCommitMsg,
                recentCommits,
                lastStatusUpdate: ps.lastUpdated || null,
                lastGameplayUpdate: meta.lastGameplayUpdate || null,
                lastArtUpdate: meta.lastArtUpdate || null
            },
            featureFlags,
            categoryCompletion: { graphics: null, gameplay: null, menus: null, controls: null, music: null },
            validation
        }
    };
}

module.exports = { buildGame, isGameFolder, normalizeEngine, GAME_ICONS, GAME_COLORS };
