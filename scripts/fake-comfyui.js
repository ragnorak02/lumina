#!/usr/bin/env node
/**
 * Fake ComfyUI server for testing the Lumina character pipeline offline.
 * Contract: docs/pipeline-contract.md, section "Fake ComfyUI".
 *
 * Usage: node scripts/fake-comfyui.js --port 8299 [--delay 1500] [--fail]
 *
 *   POST /upload/image   (multipart)  -> {name, subfolder:'', type:'input'}
 *   POST /prompt         {prompt}     -> {prompt_id, number, node_errors:{}}
 *   GET  /queue                       -> {queue_running:[...], queue_pending:[...]}
 *   GET  /history/:id                 -> {} until delay passes, then {[id]: entry}
 *   GET  /history                     -> all finished entries
 *   GET  /view?filename&subfolder&type -> tiny GLB (one triangle) or 1x1 PNG
 *   GET  /system_stats                -> minimal JSON
 *
 * Output subfolder/filename are derived from the queued workflow:
 *   node 32 inputs.string            = model prefix, e.g. lumina/<id>/<run>/model
 *   node 44 inputs.filename_prefix   = fallback when node 32 missing
 *   node 46 inputs.filename_prefix   = MV prefix,    e.g. lumina/<id>/<run>/mv/MV
 * Built-in Node modules only. Binds 127.0.0.1.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

// ── Args ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = { port: 8299, delay: 1500, fail: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = parseInt(argv[++i], 10);
    else if (a === '--delay') opts.delay = parseInt(argv[++i], 10);
    else if (a === '--fail') opts.fail = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  if (!Number.isFinite(opts.port)) opts.port = 8299;
  if (!Number.isFinite(opts.delay) || opts.delay < 0) opts.delay = 1500;
  return opts;
}

// ── Binary fixtures ─────────────────────────────────────────────────────────
/** Minimal valid binary glTF 2.0: one triangle, POSITION only, 4-byte aligned chunks. */
function buildGlb() {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const bin = Buffer.from(positions.buffer); // 36 bytes (already 4-aligned)
  const gltf = {
    asset: { version: '2.0', generator: 'lumina fake-comfyui' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'FakeTriangle' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length, target: 34962 }],
    accessors: [{
      bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3',
      min: [0, 0, 0], max: [1, 1, 0],
    }],
  };
  let json = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (json.length % 4)) % 4;
  json = Buffer.concat([json, Buffer.alloc(jsonPad, 0x20)]); // pad JSON with spaces
  const binPad = (4 - (bin.length % 4)) % 4;
  const binChunk = Buffer.concat([bin, Buffer.alloc(binPad, 0)]);

  const total = 12 + 8 + json.length + 8 + binChunk.length;
  const out = Buffer.alloc(total);
  let o = 0;
  out.writeUInt32LE(0x46546c67, o); o += 4; // 'glTF'
  out.writeUInt32LE(2, o); o += 4;
  out.writeUInt32LE(total, o); o += 4;
  out.writeUInt32LE(json.length, o); o += 4;
  out.writeUInt32LE(0x4e4f534a, o); o += 4; // 'JSON'
  json.copy(out, o); o += json.length;
  out.writeUInt32LE(binChunk.length, o); o += 4;
  out.writeUInt32LE(0x004e4942, o); o += 4; // 'BIN\0'
  binChunk.copy(out, o);
  return out;
}

/** Valid 1x1 RGBA PNG (opaque mid-grey), with correct CRCs. */
function buildPng() {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.from([0, 128, 128, 128, 255]); // filter byte + RGBA
  const idat = require('zlib').deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const GLB = buildGlb();
const PNG = buildPng();

// ── Prefix helpers ──────────────────────────────────────────────────────────
/** 'lumina/a/run-001/model' -> {subfolder:'lumina/a/run-001', base:'model'} */
function splitPrefix(prefix, fallbackBase) {
  const p = String(prefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!p) return { subfolder: '', base: fallbackBase };
  const i = p.lastIndexOf('/');
  if (i < 0) return { subfolder: '', base: p };
  return { subfolder: p.slice(0, i), base: p.slice(i + 1) || fallbackBase };
}

function prefixesFromWorkflow(wf) {
  const node = (id) => (wf && typeof wf === 'object' && wf[id] && wf[id].inputs) || {};
  let model = node('32').string;
  if (typeof model !== 'string' || !model) {
    const fp = node('44').filename_prefix;
    model = typeof fp === 'string' ? fp : 'model';
  }
  let mv = node('46').filename_prefix;
  if (typeof mv !== 'string' || !mv) mv = 'MV';
  return { model, mv };
}

// ── Multipart (enough for ComfyUI-style uploads) ────────────────────────────
function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from('--' + (m[1] || m[2]).trim());
  const parts = {};
  let pos = body.indexOf(boundary);
  while (pos >= 0) {
    const start = pos + boundary.length;
    if (body.slice(start, start + 2).toString() === '--') break;
    const next = body.indexOf(boundary, start);
    if (next < 0) break;
    let part = body.slice(start, next);
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
    if (part.slice(-2).toString() === '\r\n') part = part.slice(0, -2);
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd >= 0) {
      const head = part.slice(0, headEnd).toString('utf8');
      const data = part.slice(headEnd + 4);
      const name = /name="([^"]*)"/i.exec(head);
      const filename = /filename="([^"]*)"/i.exec(head);
      if (name) parts[name[1]] = { filename: filename ? filename[1] : null, data };
    }
    pos = next;
  }
  return parts;
}

// ── Server ──────────────────────────────────────────────────────────────────
function createFakeComfy(options = {}) {
  const opts = Object.assign({ delay: 1500, fail: false, quiet: false }, options);
  const prompts = new Map(); // id -> {id, number, queuedAt, workflow, prefixes}
  const uploads = new Map(); // name -> size
  let counter = 0;
  const log = (...a) => { if (!opts.quiet) console.log(`[fake-comfyui ${new Date().toISOString().slice(11, 19)}]`, ...a); };

  const send = (res, status, obj, type = 'application/json') => {
    const body = Buffer.isBuffer(obj) ? obj : Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Access-Control-Allow-Origin': '*' });
    res.end(body);
  };
  const isDone = (p) => Date.now() - p.queuedAt >= opts.delay;

  function historyEntry(p) {
    if (opts.fail) {
      return {
        prompt: [p.number, p.id, p.workflow, {}, []],
        outputs: {},
        status: {
          status_str: 'error', completed: false,
          messages: [['execution_error', { prompt_id: p.id, node_id: '44', exception_message: 'Fake ComfyUI: forced failure (--fail)' }]],
        },
      };
    }
    const mdl = splitPrefix(p.prefixes.model, 'model');
    const mv = splitPrefix(p.prefixes.mv, 'MV');
    return {
      prompt: [p.number, p.id, p.workflow, {}, ['44', '46']],
      outputs: {
        44: { '3d': [{ filename: `${mdl.base}_00001_.glb`, subfolder: mdl.subfolder, type: 'output' }] },
        46: { images: [{ filename: `${mv.base}_00001_.png`, subfolder: mv.subfolder, type: 'output' }] },
      },
      status: { status_str: 'success', completed: true, messages: [] },
    };
  }

  function readBody(req, limit = 64 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    try {
      if (req.method === 'OPTIONS') return send(res, 204, Buffer.alloc(0));

      if (req.method === 'POST' && p === '/upload/image') {
        const body = await readBody(req);
        const parts = parseMultipart(body, req.headers['content-type']);
        const img = parts && parts.image;
        if (!img || !img.data.length) { log('POST /upload/image -> 400 (no image part)'); return send(res, 400, { error: 'no image part' }); }
        const name = (img.filename || 'upload.png').replace(/[\\/]/g, '_');
        const subfolder = parts.subfolder ? parts.subfolder.data.toString('utf8') : '';
        uploads.set(name, img.data.length);
        log(`POST /upload/image ${name} (${img.data.length} bytes)`);
        return send(res, 200, { name, subfolder, type: 'input' });
      }

      if (req.method === 'POST' && p === '/prompt') {
        const body = await readBody(req);
        let data;
        try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { log('POST /prompt -> 400 (bad json)'); return send(res, 400, { error: 'invalid json' }); }
        const workflow = data.prompt;
        if (!workflow || typeof workflow !== 'object') { log('POST /prompt -> 400 (no prompt)'); return send(res, 400, { error: 'no prompt', node_errors: {} }); }
        const id = crypto.randomUUID();
        const rec = { id, number: counter++, queuedAt: Date.now(), workflow, prefixes: prefixesFromWorkflow(workflow) };
        prompts.set(id, rec);
        log(`POST /prompt -> ${id} model=${rec.prefixes.model} mv=${rec.prefixes.mv}`);
        return send(res, 200, { prompt_id: id, number: rec.number, node_errors: {} });
      }

      if (req.method === 'GET' && p === '/queue') {
        const pending = [...prompts.values()].filter((x) => !isDone(x));
        const item = (x) => [x.number, x.id, x.workflow, {}, ['44', '46']];
        const out = { queue_running: pending.slice(0, 1).map(item), queue_pending: pending.slice(1).map(item) };
        log(`GET /queue running=${out.queue_running.length} pending=${out.queue_pending.length}`);
        return send(res, 200, out);
      }

      if (req.method === 'GET' && (p === '/history' || p.startsWith('/history/'))) {
        const id = decodeURIComponent(p.slice('/history/'.length));
        const out = {};
        if (p === '/history') { for (const x of prompts.values()) if (isDone(x)) out[x.id] = historyEntry(x); }
        else { const x = prompts.get(id); if (x && isDone(x)) out[id] = historyEntry(x); }
        log(`GET ${p} -> ${Object.keys(out).length ? (opts.fail ? 'error' : 'success') : '{}'}`);
        return send(res, 200, out);
      }

      if (req.method === 'GET' && p === '/view') {
        const filename = url.searchParams.get('filename') || '';
        const ext = filename.toLowerCase().split('.').pop();
        log(`GET /view filename=${filename} subfolder=${url.searchParams.get('subfolder') || ''} type=${url.searchParams.get('type') || ''}`);
        if (ext === 'glb') return send(res, 200, GLB, 'model/gltf-binary');
        if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') return send(res, 200, PNG, 'image/png');
        return send(res, 404, { error: 'not found' });
      }

      if (req.method === 'GET' && p === '/system_stats') {
        log('GET /system_stats');
        return send(res, 200, {
          system: { os: 'fake', python_version: 'fake', embedded_python: false, comfyui_version: 'fake-0.0.0' },
          devices: [{ name: 'fake-gpu', type: 'cpu', index: 0, vram_total: 0, vram_free: 0, torch_vram_total: 0, torch_vram_free: 0 }],
        });
      }

      if (req.method === 'POST' && (p === '/interrupt' || p === '/queue')) { log(`POST ${p}`); return send(res, 200, {}); }

      log(`${req.method} ${p} -> 404`);
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      log(`${req.method} ${p} -> 500 ${e.message}`);
      if (!res.headersSent) send(res, 500, { error: e.message });
    }
  });

  server.fake = { prompts, uploads, opts, GLB, PNG };
  return server;
}

module.exports = { createFakeComfy, buildGlb, buildPng, splitPrefix, prefixesFromWorkflow };

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node scripts/fake-comfyui.js --port 8299 [--delay ms] [--fail] [--quiet]');
    process.exit(0);
  }
  if ([3001, 8189].includes(opts.port)) {
    console.error(`Refusing port ${opts.port} (reserved for Lumina / real ComfyUI).`);
    process.exit(2);
  }
  const server = createFakeComfy(opts);
  server.on('error', (e) => { console.error(`[fake-comfyui] ${e.message}`); process.exit(1); });
  server.listen(opts.port, '127.0.0.1', () => {
    console.log(`[fake-comfyui] listening on http://127.0.0.1:${opts.port} delay=${opts.delay}ms fail=${opts.fail}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
