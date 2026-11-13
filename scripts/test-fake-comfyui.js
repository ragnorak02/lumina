#!/usr/bin/env node
/**
 * Self-test for scripts/fake-comfyui.js.
 * Spawns the fake on --port (default 8299) as a child process, then:
 *   upload (multipart) -> queue -> /queue shows it -> history {} before delay
 *   -> history success after delay -> /view GLB (magic, version, length, chunks) + PNG
 * Then repeats with --fail and checks status_str 'error'.
 * Usage: node scripts/test-fake-comfyui.js [--port 8299]
 */
'use strict';

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const argPort = process.argv.indexOf('--port');
const PORT = argPort > 0 ? parseInt(process.argv[argPort + 1], 10) : 8299;
const FAKE = path.join(__dirname, 'fake-comfyui.js');
const DELAY = 400;

let failures = 0, passes = 0;
function check(cond, msg) {
  if (cond) { passes++; console.log(`  PASS ${msg}`); }
  else { failures++; console.log(`  FAIL ${msg}`); }
}

function request(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}
const json = (r) => JSON.parse(r.body.toString('utf8'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function startFake(extra) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FAKE, '--port', String(PORT), '--delay', String(DELAY), ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const onData = (d) => { out += d; if (out.includes('listening on')) resolve(child); };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => reject(new Error(`fake exited early (${code}): ${out}`)));
    setTimeout(() => reject(new Error('fake did not start: ' + out)), 5000);
  });
}
function stopFake(child) {
  return new Promise((resolve) => { child.removeAllListeners('exit'); child.on('exit', resolve); child.kill(); });
}

function validateGlb(buf) {
  const res = { ok: false };
  if (buf.length < 20) return res;
  res.magic = buf.readUInt32LE(0) === 0x46546c67;
  res.version = buf.readUInt32LE(4);
  res.length = buf.readUInt32LE(8) === buf.length;
  const jsonLen = buf.readUInt32LE(12);
  res.jsonType = buf.readUInt32LE(16) === 0x4e4f534a;
  res.aligned = jsonLen % 4 === 0;
  const binOff = 20 + jsonLen;
  const binLen = buf.readUInt32LE(binOff);
  res.binType = buf.readUInt32LE(binOff + 4) === 0x004e4942;
  res.binAligned = binLen % 4 === 0 && binOff + 8 + binLen === buf.length;
  try { res.gltf = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8')); } catch { res.gltf = null; }
  res.ok = res.magic && res.version === 2 && res.length && res.jsonType && res.aligned && res.binType && res.binAligned && !!res.gltf;
  return res;
}

function workflow(assetId, run) {
  return {
    14: { class_type: 'LoadImage', inputs: { image: 'test.png' } },
    30: { class_type: 'PrimitiveInt', inputs: { value: 20000 } },
    32: { class_type: 'PrimitiveString', inputs: { string: `lumina/${assetId}/${run}/model` } },
    44: { class_type: 'Hy3D21ExportMesh', inputs: { filename_prefix: ['32', 0] } },
    46: { class_type: 'SaveImage', inputs: { filename_prefix: `lumina/${assetId}/${run}/mv/MV` } },
  };
}

async function upload() {
  const boundary = '----luminaTest' + Date.now();
  const png = require('./fake-comfyui').buildPng();
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="test_concept.png"\r\nContent-Type: image/png\r\n\r\n`),
    png,
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n--${boundary}--\r\n`),
  ]);
  return request('POST', '/upload/image', body, { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length });
}

async function queue(wf) {
  const body = Buffer.from(JSON.stringify({ prompt: wf, client_id: 'test' }));
  return request('POST', '/prompt', body, { 'Content-Type': 'application/json', 'Content-Length': body.length });
}

async function successFlow() {
  console.log(`\n[success mode] fake on :${PORT}, delay ${DELAY}ms`);
  const child = await startFake([]);
  try {
    const stats = await request('GET', '/system_stats');
    check(stats.status === 200 && json(stats).system, 'GET /system_stats returns JSON');

    const up = await upload();
    const upj = up.status === 200 ? json(up) : {};
    check(up.status === 200 && upj.name === 'test_concept.png' && upj.subfolder === '' && upj.type === 'input', `POST /upload/image -> ${JSON.stringify(upj)}`);

    const q = await queue(workflow('testAsset', 'run-001'));
    const id = q.status === 200 ? json(q).prompt_id : null;
    check(!!id, `POST /prompt -> prompt_id ${id}`);

    const qs = json(await request('GET', '/queue'));
    check(Array.isArray(qs.queue_running) && qs.queue_running.length === 1 && qs.queue_running[0][1] === id, 'GET /queue shows the prompt running');

    const early = json(await request('GET', `/history/${id}`));
    check(Object.keys(early).length === 0, 'GET /history/:id is {} before delay');

    await wait(DELAY + 150);
    const h = json(await request('GET', `/history/${id}`));
    const e = h[id];
    check(e && e.status.status_str === 'success' && e.status.completed === true, 'history status success/completed');
    const mesh = e && e.outputs['44']['3d'][0];
    const mv = e && e.outputs['46'].images[0];
    check(mesh && mesh.filename === 'model_00001_.glb' && mesh.subfolder === 'lumina/testAsset/run-001' && mesh.type === 'output', `node 44 output ${JSON.stringify(mesh)}`);
    check(mv && mv.filename === 'MV_00001_.png' && mv.subfolder === 'lumina/testAsset/run-001/mv', `node 46 output ${JSON.stringify(mv)}`);

    const qs2 = json(await request('GET', '/queue'));
    check(qs2.queue_running.length === 0 && qs2.queue_pending.length === 0, 'GET /queue empty after completion');

    const g = await request('GET', `/view?filename=${encodeURIComponent(mesh.filename)}&subfolder=${encodeURIComponent(mesh.subfolder)}&type=output`);
    const v = validateGlb(g.body);
    check(g.status === 200 && v.magic, `GLB magic 'glTF' (${g.body.length} bytes)`);
    check(v.version === 2 && v.length, 'GLB version 2 and header length == file length');
    check(v.jsonType && v.aligned && v.binType && v.binAligned, 'GLB JSON + BIN chunks typed and 4-byte aligned');
    check(v.gltf && v.gltf.asset.version === '2.0' && v.gltf.accessors[0].count === 3, 'GLB JSON is glTF 2.0 with one 3-vertex accessor');

    const p = await request('GET', `/view?filename=${encodeURIComponent(mv.filename)}&subfolder=${encodeURIComponent(mv.subfolder)}&type=output`);
    check(p.status === 200 && p.body.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && p.body.readUInt32BE(16) === 1 && p.body.readUInt32BE(20) === 1, `PNG signature + 1x1 IHDR (${p.body.length} bytes)`);

    const bad = await request('GET', '/history/does-not-exist');
    check(bad.status === 200 && Object.keys(json(bad)).length === 0, 'unknown prompt id -> {}');
  } finally { await stopFake(child); }
}

async function failFlow() {
  console.log(`\n[fail mode] fake on :${PORT} --fail`);
  const child = await startFake(['--fail']);
  try {
    const id = json(await queue(workflow('testAsset', 'run-002'))).prompt_id;
    await wait(DELAY + 150);
    const e = json(await request('GET', `/history/${id}`))[id];
    check(e && e.status.status_str === 'error', `--fail -> status_str 'error'`);
  } finally { await stopFake(child); }
}

(async () => {
  if ([3001, 8189].includes(PORT)) { console.error('Refusing reserved port'); process.exit(2); }
  try {
    await successFlow();
    await failFlow();
  } catch (e) { failures++; console.log('  FAIL ' + e.message); }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
