/* ============================================================
   server/routes/settings.js — read / replace Lumina's own settings
   (data/lumina.settings.json) for the header menu's Save / Load.
     GET  /api/settings              → current settings
     POST /api/settings {settings}   → replace known sections
   Only Lumina's own settings file is written.
   ============================================================ */
'use strict';

// Sections a backup may restore. Anything else in the upload is ignored.
const SECTIONS = ['roots', 'ignore', 'godotExe', 'godotConsoleExe', 'comfyui', 'claude', 'chatgpt', 'devices', 'projects'];
const OBJECT_SECTIONS = new Set(['comfyui', 'claude', 'chatgpt', 'projects']);
const ARRAY_SECTIONS = new Set(['roots', 'ignore', 'devices']);

module.exports = {
    async handle(req, res, url, ctx) {
        if (url.pathname !== '/api/settings') return false;

        if (req.method === 'GET') {
            ctx.jsonResponse(res, 200, ctx.settings.get());
            return true;
        }

        if (req.method === 'POST') {
            await new Promise((resolve) => {
                ctx.readBody(req, (raw) => {
                    let body;
                    try { body = JSON.parse(raw); } catch {
                        ctx.jsonResponse(res, 400, { error: 'Invalid JSON' });
                        return resolve();
                    }
                    const incoming = body && body.settings;
                    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
                        ctx.jsonResponse(res, 400, { error: 'Expected { settings: {...} }' });
                        return resolve();
                    }
                    const data = ctx.settings.get();
                    const applied = [];
                    for (const key of SECTIONS) {
                        if (!(key in incoming)) continue;
                        const v = incoming[key];
                        if (ARRAY_SECTIONS.has(key) && !Array.isArray(v)) continue;
                        if (OBJECT_SECTIONS.has(key) && (typeof v !== 'object' || v === null || Array.isArray(v))) continue;
                        if (!ARRAY_SECTIONS.has(key) && !OBJECT_SECTIONS.has(key) && typeof v !== 'string') continue;
                        data[key] = v;   // replace whole section (no merge) so a backup restores exactly
                        applied.push(key);
                    }
                    ctx.settings.save();
                    ctx.jsonResponse(res, 200, { ok: true, applied });
                    resolve();
                });
            });
            return true;
        }

        ctx.jsonResponse(res, 405, { error: 'Method not allowed' });
        return true;
    }
};
