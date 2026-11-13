/* ============================================================
   server/lib/comfy-client.js — small async ComfyUI HTTP client

   createComfyClient({ baseUrl })   baseUrl: string or () => string
     uploadImage(buf, filename)     → { name, subfolder, type }
     queuePrompt(workflow)          → promptId
     getHistory(promptId)           → history entry | null
     getQueue()                     → { queue_running, queue_pending }
     download({filename, subfolder, type}) → Buffer

   Helpers (pure):
     listOutputFiles(entry)         → [{ node, filename, subfolder, type }]
     classifyOutput(filename)       → 'model' | 'preview' | 'mv' | null
     historyError(entry)            → error text | null
     isComplete(entry)              → true when ComfyUI finished the prompt

   Uses only the HTTP API — no filesystem access to ComfyUI.
   Every request has a timeout; failures throw ComfyError (status 502).
   ============================================================ */
'use strict';

const path = require('path');

class ComfyError extends Error {
    constructor(message, detail) {
        super(message);
        this.status = 502;
        this.detail = detail;
    }
}

const DEFAULT_TIMEOUT = 15000;
const DOWNLOAD_TIMEOUT = 5 * 60 * 1000;

const IMAGE_TYPES = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'
};

function createComfyClient(opts = {}) {
    const getBase = typeof opts.baseUrl === 'function' ? opts.baseUrl : () => opts.baseUrl;
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT;

    function base() {
        const b = String(getBase() || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(b)) throw new ComfyError('ComfyUI URL is not configured (settings.comfyui.url)');
        return b;
    }

    async function request(p, init = {}, ms = timeoutMs) {
        const url = base() + p;
        let res;
        try {
            res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
        } catch (err) {
            const why = err && err.name === 'TimeoutError' ? 'timed out' : (err.cause && err.cause.code) || err.message;
            throw new ComfyError(`ComfyUI not reachable (${why})`);
        }
        return res;
    }

    async function json(p, init, ms) {
        const res = await request(p, init, ms);
        const text = await res.text();
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        if (!res.ok) {
            const msg = body && body.error
                ? (typeof body.error === 'string' ? body.error : body.error.message || JSON.stringify(body.error))
                : `HTTP ${res.status}`;
            throw new ComfyError(`ComfyUI ${p.split('?')[0]} failed: ${msg}`, body || text.slice(0, 2000));
        }
        if (body === null) throw new ComfyError(`ComfyUI ${p.split('?')[0]} returned invalid JSON`);
        return body;
    }

    return {
        async uploadImage(buf, filename) {
            const name = path.basename(String(filename || 'image.png'));
            const type = IMAGE_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
            const form = new FormData();
            form.append('image', new Blob([buf], { type }), name);
            form.append('overwrite', 'true');
            const out = await json('/upload/image', { method: 'POST', body: form }, 60000);
            if (!out.name) throw new ComfyError('ComfyUI upload returned no file name', out);
            return { name: out.name, subfolder: out.subfolder || '', type: out.type || 'input' };
        },

        async queuePrompt(workflow) {
            const out = await json('/prompt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: workflow, client_id: 'lumina' })
            });
            if (!out.prompt_id) throw new ComfyError('ComfyUI did not return a prompt_id', out);
            return String(out.prompt_id);
        },

        async getHistory(promptId) {
            const out = await json('/history/' + encodeURIComponent(promptId));
            return (out && out[promptId]) || null;
        },

        async getQueue() {
            return json('/queue');
        },

        async download({ filename, subfolder, type }) {
            const qs = new URLSearchParams({ filename: filename || '', subfolder: subfolder || '', type: type || 'output' });
            const res = await request('/view?' + qs.toString(), {}, DOWNLOAD_TIMEOUT);
            if (!res.ok) throw new ComfyError(`ComfyUI /view failed for ${filename}: HTTP ${res.status}`);
            return Buffer.from(await res.arrayBuffer());
        }
    };
}

/** Every file a history entry lists: any array value whose items carry `filename`. */
function listOutputFiles(entry) {
    const files = [];
    const outputs = (entry && entry.outputs) || {};
    for (const [node, out] of Object.entries(outputs)) {
        if (!out || typeof out !== 'object') continue;
        for (const val of Object.values(out)) {
            if (!Array.isArray(val)) continue;
            for (const item of val) {
                if (item && typeof item === 'object' && typeof item.filename === 'string' && item.filename) {
                    files.push({ node, filename: item.filename, subfolder: item.subfolder || '', type: item.type || 'output' });
                }
            }
        }
    }
    return files;
}

function classifyOutput(filename) {
    const n = String(filename).toLowerCase();
    if (n.endsWith('.glb') || n.endsWith('.gltf')) return 'model';
    if (n.endsWith('.glb.png')) return 'preview';
    if (/\.(png|jpe?g|webp)$/.test(n)) return 'mv';
    return null;
}

function historyError(entry) {
    const st = entry && entry.status;
    if (!st || st.status_str !== 'error') return null;
    const msgs = Array.isArray(st.messages) ? st.messages : [];
    for (const m of msgs) {
        if (Array.isArray(m) && m[0] === 'execution_error' && m[1]) {
            const d = m[1];
            return [d.node_type && `${d.node_type} (node ${d.node_id})`, d.exception_message].filter(Boolean).join(': ') || 'ComfyUI execution error';
        }
    }
    return 'ComfyUI execution error';
}

function isComplete(entry) {
    if (!entry) return false;
    const st = entry.status;
    if (st && (st.completed === true || st.status_str === 'success')) return true;
    // Older ComfyUI builds have no status block; outputs present means done
    return !st && entry.outputs && Object.keys(entry.outputs).length > 0;
}

module.exports = { createComfyClient, listOutputFiles, classifyOutput, historyError, isComplete, ComfyError };
