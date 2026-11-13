/* ============================================================
   asset_scanner.js — Scans for 3D model files and builds asset_index.json

   Scans these directories for .glb, .gltf, .fbx, .obj, .blend files:
     - assets/models/hunyuan/
     - game assets/free 3d graphics/
     - public/assets/models/

   Usage:  node scanners/asset_scanner.js
   Or via server API: POST /api/assets/rebuild-3d-index
   ============================================================ */

const fs = require('fs');
const path = require('path');

const BASE_DIR = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(BASE_DIR, 'indexes', 'asset_index.json');

const MODEL_EXTENSIONS = new Set(['.glb', '.gltf', '.fbx', '.obj', '.blend']);
const PREVIEW_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];

// Directories to scan (relative to BASE_DIR)
const SCAN_DIRS = [
    'assets/models/hunyuan',
    'game assets/free 3d graphics',
    'public/assets/models'
];

// Auto-categorize based on filename/path keywords
const CATEGORY_RULES = [
    { pattern: /knight|character|player|hero|npc|taig/i, category: 'Characters' },
    { pattern: /sword|katana|club|axe|bow|staff|weapon|dagger|short.?sword/i, category: 'Weapons' },
    { pattern: /helmet|armor|shield|shoulder.?pad|gauntlet|boots/i, category: 'Armor' },
    { pattern: /dragon|slime|goblin|skeleton|wolf|spider|monster|creature|whelp/i, category: 'Monsters' },
    { pattern: /tree|rock|cliff|grass|bush|flower|foliage|plant|terrain/i, category: 'World' },
    { pattern: /house|building|tavern|castle|tower|wall|gate|bridge/i, category: 'Buildings' },
    { pattern: /barrel|crate|chest|table|chair|pot|lamp|torch|sign|fence/i, category: 'Objects' },
    { pattern: /crystal|gem|coin|potion|scroll|key|ring/i, category: 'Items' }
];

function guessCategory(filename, dirPath) {
    var combined = filename + ' ' + dirPath;
    for (var i = 0; i < CATEGORY_RULES.length; i++) {
        if (CATEGORY_RULES[i].pattern.test(combined)) {
            return CATEGORY_RULES[i].category;
        }
    }
    return 'Uncategorized';
}

function findPreview(filePath) {
    var dir = path.dirname(filePath);
    var base = path.basename(filePath);

    // Check for file.glb.png pattern
    for (var i = 0; i < PREVIEW_EXTENSIONS.length; i++) {
        var candidate = filePath + PREVIEW_EXTENSIONS[i];
        if (fs.existsSync(candidate)) return candidate;
    }

    // Check for same-name preview
    var nameNoExt = path.basename(filePath, path.extname(filePath));
    for (var j = 0; j < PREVIEW_EXTENSIONS.length; j++) {
        var candidate2 = path.join(dir, nameNoExt + PREVIEW_EXTENSIONS[j]);
        if (fs.existsSync(candidate2)) return candidate2;
    }

    // Check previews/ subfolder
    var previewDir = path.join(dir, 'previews');
    if (fs.existsSync(previewDir)) {
        for (var k = 0; k < PREVIEW_EXTENSIONS.length; k++) {
            var candidate3 = path.join(previewDir, nameNoExt + PREVIEW_EXTENSIONS[k]);
            if (fs.existsSync(candidate3)) return candidate3;
        }
    }

    return null;
}

/* Directory links are not followed (readdir reports junctions/symlinks as links, not
   directories), and every real path is visited once, so link cycles such as
   assets/models/hunyuan/comfyui-output -> ComfyUI output -> 3D/hunyuan -> back here
   can never recurse. */
function realKey(p) {
    try {
        var r = fs.realpathSync.native(p);
        return process.platform === 'win32' ? r.toLowerCase() : r;
    } catch (e) { return null; }
}

function scanDirectory(dirPath, visited) {
    var results = [];
    visited = visited || new Set();
    var key = realKey(dirPath);
    if (!key || visited.has(key)) return results;
    visited.add(key);

    var entries;
    try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); }
    catch (e) { return results; }

    for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        var fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
            // Recurse into subdirectories
            results = results.concat(scanDirectory(fullPath, visited));
        } else if (entry.isFile()) {
            var ext = path.extname(entry.name).toLowerCase();
            if (MODEL_EXTENSIONS.has(ext)) {
                results.push(fullPath);
            }
        }
    }
    return results;
}

function buildAssetEntry(filePath) {
    var stat;
    try { stat = fs.statSync(filePath); }
    catch (e) { return null; }

    var relativePath = path.relative(BASE_DIR, filePath).replace(/\\/g, '/');
    var ext = path.extname(filePath).toLowerCase().replace('.', '');
    var nameNoExt = path.basename(filePath, path.extname(filePath));

    // Clean up display name: Hy3D_00001_ -> Hy3D 00001, KnightCharacter -> Knight Character
    var displayName = nameNoExt
        .replace(/_+$/, '')           // trailing underscores
        .replace(/_/g, ' ')           // underscores to spaces
        .replace(/([a-z])([A-Z])/g, '$1 $2')  // camelCase split
        .replace(/\s+/g, ' ')
        .trim();

    var id = nameNoExt.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_+$/, '');
    var category = guessCategory(nameNoExt, path.dirname(relativePath));

    var previewPath = findPreview(filePath);
    var previewRelative = previewPath ? path.relative(BASE_DIR, previewPath).replace(/\\/g, '/') : null;

    // Determine source based on directory
    var source = 'unknown';
    if (relativePath.indexOf('assets/models/hunyuan') === 0) source = 'hunyuan';
    else if (relativePath.indexOf('game assets') === 0) source = 'free-pack';
    else if (relativePath.indexOf('public/') === 0) source = 'custom';

    return {
        id: id,
        displayName: displayName,
        fileName: path.basename(filePath),
        version: '1.0',
        category: category,
        fileType: ext,
        sourcePath: relativePath,
        previewPath: previewRelative,
        fileSize: stat.size,
        source: source,
        textured: false,
        animated: false,
        polyCount: null,
        scaleNotes: null,
        status: 'ready',
        usedInGames: [],
        tags: [category.toLowerCase(), ext, source],
        createdAt: stat.birthtime ? stat.birthtime.toISOString() : stat.mtime.toISOString(),
        indexedAt: new Date().toISOString()
    };
}

function scan() {
    var allFiles = [];
    var visited = new Set();

    for (var i = 0; i < SCAN_DIRS.length; i++) {
        var dirPath = path.join(BASE_DIR, SCAN_DIRS[i]);
        var found = scanDirectory(dirPath, visited);
        allFiles = allFiles.concat(found);
    }

    // Deduplicate by preferring GLB > FBX > OBJ > BLEND for same base name
    var byName = {};
    var FORMAT_PRIORITY = { glb: 0, gltf: 1, fbx: 2, obj: 3, blend: 4 };

    var assets = [];
    for (var j = 0; j < allFiles.length; j++) {
        var entry = buildAssetEntry(allFiles[j]);
        if (entry) assets.push(entry);
    }

    var index = {
        version: 1,
        generatedAt: new Date().toISOString(),
        description: '3D asset catalog — auto-generated by asset_scanner.js',
        scanDirs: SCAN_DIRS,
        assetCount: assets.length,
        assets: assets
    };

    // Write index
    fs.mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
    fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2));

    console.log('[AssetScanner] Found ' + assets.length + ' 3D assets, wrote ' + INDEX_PATH);
    return index;
}

// Run directly
if (require.main === module) {
    scan();
}

module.exports = { scan, INDEX_PATH };
