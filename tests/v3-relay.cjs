#!/usr/bin/env node
'use strict';

/**
 * Protocol 3 relay (ORCHESTRATION_V2 ADR §8, invariant I6) + the protocol-2
 * removal guard (v0.4.0, §12 step 6). Behavioural, in-process: real express app from
 * buildHubApp, recording in-memory Redis, mocked backend (stub fetch and one
 * real refused connection). Exit 0 = all passed.
 *
 *  - GET /v3/task/next → POST {BACKEND_INTERNAL_URL}/internal/gen/claim
 *    {worker_id, worker_type} with x-api-key; the backend answer goes back as is;
 *  - POST /v3/beacon → POST /internal/gen/beacon {worker_id, current_job_id};
 *    {cancel:[…]} back to the worker; the hub refreshes ONLY its own heartbeat
 *    key and the GPU registry (gpu-hub:workers, /health);
 *  - no BACKEND_INTERNAL_URL → 503 v3_not_configured; backend down / timeout → 503
 *    backend_unavailable, exactly one attempt (no retries of its own);
 *  - the v3 path writes NOTHING to Redis except those two keys;
 *  - the removed protocol-2 routes (POST /task, GET /task/next, POST
 *    /task/result, POST /task/error, POST /beacon, DELETE /queue/clear) → 404
 *    with zero Redis access and no backend call; the source carries none of the
 *    protocol-2 Redis families.
 */

const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const { buildHubApp, WORKER_AUTH_MIRROR_KEY } = require(path.join(__dirname, '..', 'gpu-hub.js'));

const WORKER_ID = '11111111-2222-4333-8444-555555555555';
const SECRET = Buffer.from('test-secret-not-real');
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const TOKEN = `wrk.${b64url(WORKER_ID)}.${b64url(SECRET)}`;
const HUB_KEY = 'hub-key-test-only';

const WRITE_OPS = new Set(['set', 'setex', 'setnx', 'del', 'unlink', 'hset', 'hsetnx', 'hdel', 'hincrby', 'lpush', 'rpush', 'lrem', 'ltrim',
  'rpoplpush', 'lmove', 'expire', 'pexpire', 'incr', 'incrby', 'sadd', 'srem', 'zadd', 'zrem', 'eval', 'multi']);

function recordingRedis() {
  const kv = new Map();
  const hashes = new Map();
  const calls = [];
  const h = (k) => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };
  const impl = {
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { kv.set(k, String(v)); return 'OK'; },
    async del(...ks) { let n = 0; for (const k of ks) { if (kv.delete(k)) n++; } return n; },
    async hget(k, f) { const m = hashes.get(k); return m && m.has(f) ? m.get(f) : null; },
    async hset(k, f, v) { h(k).set(f, v); return 1; },
    async hdel(k, f) { const m = hashes.get(k); return m && m.delete(f) ? 1 : 0; },
    async hgetall(k) { const m = hashes.get(k); return m ? Object.fromEntries(m) : {}; },
    async scan() { return ['0', []]; },
    async hscan() { return ['0', []]; },
    async lrange() { return []; },
    async llen() { return 0; },
    async hlen() { return 0; },
    async rpush() { return 0; },
    async lrem() { return 0; },
    async expire() { return 1; },
  };
  const proxy = new Proxy(impl, {
    get(target, prop) {
      if (typeof prop !== 'string' || !(prop in target)) {
        if (typeof prop === 'string' && prop !== 'then') {
          return async (...args) => { calls.push({ op: prop, args }); return null; };
        }
        return undefined;
      }
      return async (...args) => { calls.push({ op: prop, args }); return target[prop](...args); };
    },
  });
  return { redis: proxy, calls, kv, writes: () => calls.filter((c) => WRITE_OPS.has(c.op.toLowerCase())) };
}

function backendStub(handler) {
  const posts = [];
  const fetchImpl = async (url, opts) => {
    posts.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return handler(url, opts, posts.length);
  };
  return { posts, fetchImpl };
}

function jsonResponse(status, obj) {
  const text = JSON.stringify(obj);
  return { ok: status >= 200 && status < 300, status, text: async () => text, headers: { get: () => 'application/json; charset=utf-8' } };
}

function setup({ config = {}, fetchImpl } = {}) {
  const r = recordingRedis();
  const app = buildHubApp({
    redis: r.redis,
    config: { BACKEND_URL: 'http://backend.invalid', GPU_HUB_API_KEY: HUB_KEY, BACKEND_INTERNAL_URL: 'http://backend-internal.test:3000/', ...config },
    fetchImpl,
    intervals: false,
  });
  const secretHash = crypto.createHash('sha256').update(SECRET).digest('hex');
  r.redis.hset(WORKER_AUTH_MIRROR_KEY, secretHash, JSON.stringify({ worker_id: WORKER_ID, workspace_id: 'ws-1', worker_type: 'audio', mode: 'private' }));
  r.calls.length = 0;   // the mirror seeding above is test setup, not hub behaviour
  return { app, ...r };
}

async function call(app, method, p, { body, auth = true, apiKey } = {}) {
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = `Bearer ${TOKEN}`;
    if (apiKey) headers['x-api-key'] = apiKey;
    const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const TASK = {
  job_id: '7c0d9a3e-1111-4222-8333-444455556666', attempt: 1, kind: 'audio_chunk', params: { '3': { class_type: 'SaveAudio', inputs: { b: 2, a: 1 } } },
  timeout_ms: 600000, upload_token: 'v1.1.sig', upload_url: 'https://animastor.org/internal/gen/jobs/x/result?attempt=1', protocol_version: 3,
};

const HB_KEY = `animastor:worker:heartbeat:audio:${WORKER_ID}`;

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('/v3/task/next relays to /internal/gen/claim {worker_id, worker_type} with x-api-key; body back byte-for-byte', async () => {
  const raw = JSON.stringify({ task: TASK });
  const b = backendStub(async () => ({ ok: true, status: 200, text: async () => raw, headers: { get: () => 'application/json; charset=utf-8' } }));
  const s = setup({ fetchImpl: b.fetchImpl });
  const r = await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.text, raw, 'relayed body must be the backend body as is');
  assert.strictEqual(b.posts.length, 1);
  assert.strictEqual(b.posts[0].url, 'http://backend-internal.test:3000/internal/gen/claim');
  assert.deepStrictEqual(b.posts[0].body, { worker_id: WORKER_ID, worker_type: 'audio' });
  assert.strictEqual(b.posts[0].headers['x-api-key'], HUB_KEY);
  assert.deepStrictEqual(s.writes(), [], `v3 next wrote to Redis: ${JSON.stringify(s.writes())}`);
  assert.deepStrictEqual([...new Set(s.calls.map((c) => c.op))], ['hget'], 'only the worker-auth mirror read');
});

test('/v3/task/next {task:null} passes through; no Redis write', async () => {
  const b = backendStub(async () => jsonResponse(200, { task: null }));
  const s = setup({ fetchImpl: b.fetchImpl });
  const r = await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { task: null });
  assert.deepStrictEqual(s.writes(), []);
});

test('/v3/task/next type ≠ credential type → 409, backend not called', async () => {
  const b = backendStub(async () => jsonResponse(200, { task: null }));
  const s = setup({ fetchImpl: b.fetchImpl });
  const r = await call(s.app, 'GET', '/v3/task/next?type=image');
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.error, 'worker_type_mismatch');
  assert.strictEqual(b.posts.length, 0);
});

test('/v3/* without a worker credential → 401, backend not called', async () => {
  const b = backendStub(async () => jsonResponse(200, { task: null }));
  const s = setup({ fetchImpl: b.fetchImpl });
  assert.strictEqual((await call(s.app, 'GET', '/v3/task/next?type=audio', { auth: false })).status, 401);
  assert.strictEqual((await call(s.app, 'POST', '/v3/beacon', { auth: false, body: {} })).status, 401);
  assert.strictEqual(b.posts.length, 0);
  assert.deepStrictEqual(s.writes(), []);
});

test('BACKEND_INTERNAL_URL not set → 503 v3_not_configured on both endpoints, no Redis write', async () => {
  const b = backendStub(async () => jsonResponse(200, { task: null }));
  const s = setup({ config: { BACKEND_INTERNAL_URL: null }, fetchImpl: b.fetchImpl });
  const n = await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.strictEqual(n.status, 503);
  assert.strictEqual(n.json.error, 'v3_not_configured');
  assert.match(n.json.message, /BACKEND_INTERNAL_URL/);
  const bc = await call(s.app, 'POST', '/v3/beacon', { body: { current_job_id: null } });
  assert.strictEqual(bc.status, 503);
  assert.strictEqual(bc.json.error, 'v3_not_configured');
  assert.strictEqual(b.posts.length, 0);
  assert.deepStrictEqual(s.writes(), []);
});

test('backend refuses the connection (real socket) → 503 backend_unavailable, one attempt, no Redis write', async () => {
  const s = setup({ config: { BACKEND_INTERNAL_URL: 'http://127.0.0.1:1' } });   // real fetch, port 1 refuses
  const r = await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.json.error, 'backend_unavailable');
  assert.deepStrictEqual(s.writes(), []);
});

test('backend error → exactly one relay attempt (no hub retries)', async () => {
  const b = backendStub(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  const s = setup({ fetchImpl: b.fetchImpl });
  const r = await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.strictEqual(r.status, 503);
  assert.strictEqual(b.posts.length, 1);
});

test('backend hangs → relay aborts at the timeout → 503 (timeout in the message)', async () => {
  const b = backendStub((url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const s = setup({ config: { V3_RELAY_TIMEOUT_MS: 150 }, fetchImpl: b.fetchImpl });
  const t0 = Date.now();
  const r = await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.strictEqual(r.status, 503);
  assert.match(r.json.message, /timeout 150ms/);
  assert.ok(Date.now() - t0 < 3000, 'aborted near the configured timeout');
});

test('default relay timeout is 10 s', async () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'gpu-hub.js'), 'utf8');
  assert.match(src, /V3_RELAY_TIMEOUT_MS\) : 10000;/);
});

test('backend 503 (orch v2 disabled) / 403 pass through as is; backend 401 (hub key) → 502', async () => {
  for (const [status, body, expect] of [[503, { code: 'orch_v2_disabled' }, 503], [403, { code: 'unknown_worker' }, 403], [401, { code: 'unauthorized' }, 502]]) {
    const b = backendStub(async () => jsonResponse(status, body));
    const s = setup({ fetchImpl: b.fetchImpl });
    const r = await call(s.app, 'GET', '/v3/task/next?type=audio');
    assert.strictEqual(r.status, expect, `backend ${status} → ${r.status}`);
    if (expect !== 502) assert.deepStrictEqual(r.json, body);
    else assert.strictEqual(r.json.error, 'backend_rejected_hub_key');
  }
});

test('/v3/beacon relays {worker_id, current_job_id} → {cancel} back; writes ONLY the hub heartbeat key (EX 30) + GPU registry', async () => {
  const b = backendStub(async () => jsonResponse(200, { cancel: ['job-x'] }));
  const s = setup({ fetchImpl: b.fetchImpl });
  const r = await call(s.app, 'POST', '/v3/beacon', { body: { gpu: 'RTX', vram: '24GB', version: '3.0.0', current_job_id: 'job-x', worker_id: 'spoofed' } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { cancel: ['job-x'] });
  assert.strictEqual(b.posts.length, 1);
  assert.strictEqual(b.posts[0].url, 'http://backend-internal.test:3000/internal/gen/beacon');
  assert.deepStrictEqual(b.posts[0].body, { worker_id: WORKER_ID, current_job_id: 'job-x' }, 'identity from the token, never from the body');
  const w = s.writes();
  const keys = [...new Set(w.map((c) => c.args[0]))].sort();
  assert.deepStrictEqual(keys, ['animastor:gpu-hub:workers', `animastor:worker:heartbeat:audio:${WORKER_ID}`],
    `only the heartbeat key + GPU registry are written, got ${JSON.stringify(w.map((c) => c.op + ' ' + c.args[0]))}`);
  const hbw = w.filter((c) => c.args[0] === HB_KEY);
  assert.strictEqual(hbw.length, 1);
  assert.strictEqual(hbw[0].op, 'set');
  assert.deepStrictEqual(hbw[0].args.slice(2), ['EX', 30]);
  const hb = JSON.parse(hbw[0].args[1]);
  assert.strictEqual(hb.current_job_id, 'job-x');
  assert.strictEqual(hb.version, '3.0.0');
  assert.strictEqual(hb.mode, 'private');
  assert.strictEqual(hb.protocol_version, 3);
  // v0.4.0: /v3/beacon owns the GPU registry (the v2 /beacon that wrote it is gone)
  const reg = w.find((c) => c.op === 'hset' && c.args[0] === 'animastor:gpu-hub:workers');
  assert.ok(reg, 'registry hset');
  assert.strictEqual(reg.args[1], WORKER_ID, 'registry field = token worker_id, not the body id');
  const entry = JSON.parse(reg.args[2]);
  assert.strictEqual(entry.id, WORKER_ID);
  assert.strictEqual(entry.type, 'audio');
  assert.strictEqual(entry.gpu, 'RTX');
  assert.strictEqual(entry.vram, '24GB');
  assert.strictEqual(entry.protocol_version, 3);
  assert.ok(typeof entry.last_seen === 'number');
});

test('/v3/beacon with backend down → 503, heartbeat still refreshed (hub-own liveness for the UI)', async () => {
  const b = backendStub(async () => { throw new Error('ECONNREFUSED'); });
  const s = setup({ fetchImpl: b.fetchImpl });
  const r = await call(s.app, 'POST', '/v3/beacon', { body: { version: '3.0.0' } });
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.json.error, 'backend_unavailable');
  const hbw = s.writes().filter((c) => c.args[0] === HB_KEY);
  assert.strictEqual(hbw.length, 1);
  assert.strictEqual(JSON.parse(hbw[0].args[1]).current_job_id, null);
});

// ── protocol 2 removed (v0.4.0) ─────────────────────────────────────────

const REMOVED_ROUTES = [
  ['POST', '/task', { apiKey: HUB_KEY, auth: false, body: { protocol_version: 2, job_id: 'j' } }],
  ['GET', '/task/next?worker=w&type=audio', {}],
  ['POST', '/task/result', { body: { job_id: 'j', build_id: 'b', dispatch_id: 'd', protocol_version: 2, result_base64: 'x' } }],
  ['POST', '/task/error', { body: { job_id: 'j', build_id: 'b', dispatch_id: 'd', protocol_version: 2, reason: 'x' } }],
  ['POST', '/beacon', { body: { gpu: 'RTX', protocol_version: 2 } }],
  ['DELETE', '/queue/clear?book_id=book-1', { apiKey: HUB_KEY, auth: false }],
  ['DELETE', '/queue/clear', { apiKey: HUB_KEY, auth: false }],
];

test('removed protocol-2 routes → 404 (with and without credentials), zero Redis access, no backend call', async () => {
  const b = backendStub(async () => jsonResponse(200, { ok: true }));
  const s = setup({ fetchImpl: b.fetchImpl });
  for (const [method, p, opts] of REMOVED_ROUTES) {
    for (const auth of [true, false]) {
      const r = await call(s.app, method, p, { ...opts, auth });
      assert.strictEqual(r.status, 404, `${method} ${p} (auth=${auth}) → ${r.status}`);
    }
  }
  assert.deepStrictEqual(s.calls, [], `Redis touched: ${JSON.stringify(s.calls.map((c) => c.op + ' ' + c.args[0]))}`);
  assert.strictEqual(b.posts.length, 0, 'nothing forwarded to the backend');
});

test('GET /health → {gpus} from the registry only (no queues / running)', async () => {
  const s = setup();
  await s.redis.hset('animastor:gpu-hub:workers', WORKER_ID, JSON.stringify({ id: WORKER_ID, last_seen: Date.now() }));
  s.calls.length = 0;
  const r = await call(s.app, 'GET', '/health', { auth: false });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { gpus: 1 }, 'registry size, no queues / workspace_queues / running');
  assert.deepStrictEqual(s.calls.map((c) => c.op), ['hgetall'], 'one registry read, nothing else');
});

test('registry prune: an entry older than GPU_TIMEOUT_MS is removed, a fresh one stays', async () => {
  const s = setup({ config: { GPU_TIMEOUT_MS: 1000 } });
  await s.redis.hset('animastor:gpu-hub:workers', 'old', JSON.stringify({ id: 'old', last_seen: Date.now() - 5000 }));
  await s.redis.hset('animastor:gpu-hub:workers', 'new', JSON.stringify({ id: 'new', last_seen: Date.now() }));
  s.calls.length = 0;
  await s.app.__hub.pruneStaleGpus();
  const dels = s.calls.filter((c) => c.op === 'hdel');
  assert.deepStrictEqual(dels.map((c) => c.args), [['animastor:gpu-hub:workers', 'old']]);
  assert.ok(await s.redis.hget('animastor:gpu-hub:workers', 'new'), 'fresh entry kept');
});

// v0.4.12 (IMAGE_REFERENCES §8.1): ready profiles of worker 3.1.0 → backend
test('/v3/task/next?profiles= → claim {profiles}: own type only, valid names, sorted, deduped', async () => {
  const b = backendStub(async () => jsonResponse(200, { task: null }));
  const s = setup({ fetchImpl: b.fetchImpl });
  const q = encodeURIComponent('audio/qwen-tts,image/qwen-image-edit,audio/BAD NAME,audio/a-voice,audio/qwen-tts');
  const r = await call(s.app, 'GET', `/v3/task/next?type=audio&profiles=${q}`);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(b.posts[0].body, { worker_id: WORKER_ID, worker_type: 'audio', profiles: ['audio/a-voice', 'audio/qwen-tts'] });
});

test('/v3/task/next without profiles= (worker < 3.1.0) → claim body has no profiles field', async () => {
  const b = backendStub(async () => jsonResponse(200, { task: null }));
  const s = setup({ fetchImpl: b.fetchImpl });
  await call(s.app, 'GET', '/v3/task/next?type=audio');
  assert.ok(!('profiles' in b.posts[0].body));
});

test('/v3/beacon {profiles: [...]} → backend beacon {profiles} + GPU registry; [] stays [] (worker without a list)', async () => {
  const b = backendStub(async () => jsonResponse(200, { cancel: [] }));
  const s = setup({ fetchImpl: b.fetchImpl });
  await call(s.app, 'POST', '/v3/beacon', { body: { version: '3.1.0', current_job_id: null, profiles: ['audio/qwen-tts', 'image/x', 42] } });
  assert.deepStrictEqual(b.posts[0].body, { worker_id: WORKER_ID, current_job_id: null, profiles: ['audio/qwen-tts'] });
  const reg = s.writes().find((c) => c.args[0] === 'animastor:gpu-hub:workers');
  assert.ok(reg && String(reg.args.slice(1).join(' ')).includes('audio/qwen-tts'), `registry: ${JSON.stringify(reg)}`);
  await call(s.app, 'POST', '/v3/beacon', { body: { version: '3.1.0', profiles: [] } });
  assert.deepStrictEqual(b.posts[1].body.profiles, []);
  await call(s.app, 'POST', '/v3/beacon', { body: { version: '3.0.1' } });
  assert.ok(!('profiles' in b.posts[2].body), 'an older worker sends no field and the hub adds none');
});

test('the source carries none of the protocol-2 Redis families / backend callbacks', async () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'gpu-hub.js'), 'utf8')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');   // code only, not the removal notes
  for (const needle of ['animastor:queue:', 'animastor:processing', 'animastor:running', 'animastor:dead-letter',
    'animastor:job:', 'animastor:result:', 'animastor:error:', 'stale-dispatch-signal', '/gpu/task/', "require('@animastor/contracts')"]) {
    assert.ok(!src.includes(needle), `still in gpu-hub.js: ${needle}`);
  }
});

(async () => {
  let failed = 0;
  for (const c of cases) {
    try { await c.fn(); console.log(`  ok  - ${c.name}`); }
    catch (err) { failed++; console.log(`  FAIL - ${c.name}\n         ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n         ') : err}`); }
  }
  console.log(`${cases.length - failed}/${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
