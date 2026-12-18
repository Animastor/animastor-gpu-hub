// ======================================================
// GPU HUB - v0.4.0 (protocol 3 only — Job Protocol v2 removed)
// ======================================================
// ORCHESTRATION_V2 §8/§12 (legacy removal step 6): the hub is a stateless
// relay between GPU workers and the backend gen core. It keeps NO task state:
// no queues, no running/processing records, no dedup, no result copies, no
// retries and no callbacks of its own.
//   - worker identity comes ONLY from a Bearer credential resolved via the
//     backend-maintained Redis mirror `animastor:worker-auth` (hub has no pg);
//     NO CREDENTIAL → 401 on every worker-facing endpoint (PW-4, fail closed);
//   - /v3/task/next, /v3/beacon, /v3/logs are forwarded to the backend
//     (BACKEND_INTERNAL_URL, x-api-key); results and errors go from the worker
//     straight to the backend (upload_url / error_url);
//   - the hub's own Redis writes: the heartbeat key
//     `animastor:worker:heartbeat:<type>:<id>` (UI status, worker counts) and
//     the GPU registry `animastor:gpu-hub:workers` (/health), both refreshed by
//     /v3/beacon;
//   - onboarding artifacts: worker bundle, workflows, installer (+ sha256).
// Removed with protocol 2 (v0.4.0): POST /task, GET /task/next,
// POST /task/result, POST /task/error, POST /beacon, DELETE /queue/clear and
// the Redis families queue:* (incl. :ws:/:policy:), processing,
// processing-claimed, running, dead-letter, job:*, result:*, error:*,
// stale-dispatch-signal:*, plus the hub → backend /gpu/task/* forwarding.

const express = require("express")
const cors = require("cors")
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const zlib = require("zlib")
const { buildTarGz, walkDir } = require("./tarball")
const { buildBootstrapScript, buildWindowsBootstrapScript, BOOTSTRAP_VERSION } = require("./bootstrap")

// ======================================================
// CONSTANTS
// ======================================================

// SYNC: backend/src/services/worker-auth.js — mirror key + value shape
// ({ worker_id, workspace_id, worker_type, mode, name }).
const WORKER_AUTH_MIRROR_KEY = 'animastor:worker-auth';

// ======================================================
// WORKER TOKEN (mirror fast-path)
// ======================================================
// SYNC: backend/src/storage/postgres/repositories/worker-repo.js — token
// format `wrk.<worker_id_b64url>.<secret_b64url>`; the mirror field is the
// SHA-256 of the secret. The hub NEVER resolves identity from query/body.

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function b64urlDecode(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Parse a raw worker token → { workerId, secretHash } or null. */
function parseWorkerToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'wrk') return null;
  try {
    const workerId = b64urlDecode(parts[1]).toString('utf8');
    const secret = b64urlDecode(parts[2]);
    if (!workerId || secret.length === 0) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workerId)) return null;
    return { workerId, secretHash: sha256(secret) };
  } catch (_) {
    return null;
  }
}

/** Authorization header only — tokens are never accepted in query/body. */
function extractBearerToken(req) {
  const header = req && req.headers && req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Resolve a worker credential via the Redis auth mirror. FAIL CLOSED:
 * malformed token, missing mirror entry, corrupt JSON, worker_id mismatch or
 * missing ownership all yield null — never an identity.
 *
 * Ownership model (PW-4): private/share identities MUST carry a workspace;
 * only mode='system' (Animastor-operated pool) is workspace-less. A missing
 * credential is NEVER system/share — it is UNAUTHORIZED (caller answers 401).
 * @returns {Promise<{worker_id,workspace_id,worker_type,mode,name}|null>}
 */
async function authenticateWorkerMirror(redis, token) {
  const parsed = parseWorkerToken(token);
  if (!parsed) return null;
  try {
    const raw = await redis.hget(WORKER_AUTH_MIRROR_KEY, parsed.secretHash);
    if (!raw) return null;
    const identity = JSON.parse(raw);
    if (!identity || typeof identity !== 'object') return null;
    // Cross-check the mirror value against the token's self-locator.
    if (identity.worker_id !== parsed.workerId) return null;
    if (!identity.worker_type) return null;
    if (identity.mode !== 'system' && !identity.workspace_id) return null;
    // SH-1: the optional share_policy fact rides the mirror (D4). Fail
    // closed on any malformed shape and re-check expiry ON READ — a stale
    // mirror can never extend a policy past its expires_at (§7.2).
    identity.share_policy = sanitizeSharePolicy(identity.share_policy);
    return identity;
  } catch (_) {
    return null;
  }
}

/**
 * SH-1/SH-2: validate the mirror's optional share_policy payload.
 *   share_policy: { policy_id, scope_kind: 'public'|'users', expires_at: ms|null }
 * V2 admits BOTH scopes (public = spare capacity for the system pool;
 * users = spare capacity for the policy's own granted audience lane).
 * Any other shape/scope fails closed; expiry is re-checked against the
 * local clock on EVERY auth resolution — an expired (stale) mirror entry
 * is treated as "no policy" and can never extend sharing (the backend
 * periodic resync + point updates are the transport; PG is the source of
 * truth).
 * @returns {object|null}
 */
function sanitizeSharePolicy(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.policy_id !== 'string' || !raw.policy_id) return null;
  if (raw.scope_kind !== 'public' && raw.scope_kind !== 'users') return null;
  if (raw.expires_at != null && typeof raw.expires_at !== 'number') return null;
  const policy = {
    policy_id: raw.policy_id,
    scope_kind: raw.scope_kind,
    expires_at: raw.expires_at != null ? Number(raw.expires_at) : null,
  };
  return activeSharePolicy(policy);
}

/**
 * Expiry re-check on read (§7.2): a policy is active only while
 * `expires_at` is in the future (or NULL = "until stopped"). Composed with
 * the kill-switch + private-mode gate by callers — this function is the
 * single point that can never be fooled by a stale mirror timestamp.
 * @returns {object|null}
 */
function activeSharePolicy(policy, now = Date.now()) {
  if (!policy) return null;
  if (policy.expires_at != null && Number(policy.expires_at) <= now) return null;
  return policy;
}

/**
 * FAIL-CLOSED worker gate for the worker-facing endpoints. No Bearer
 * credential → 401 (there is no uncredentialed lane); an invalid/revoked
 * one → 401 as well. Returns the registry identity or null after answering.
 * @returns {Promise<object|null>}
 */
async function requireWorkerCredential(redis, req, res) {
  const token = extractBearerToken(req);
  if (!token) {
    return (res.status(401).json({
      error: 'worker_authentication_failed',
      message: 'Worker authentication failed — check ANIMASTOR_WORKER_TOKEN',
    }), null);
  }
  const auth = await authenticateWorkerMirror(redis, token);
  if (!auth) {
    return (res.status(401).json({ error: 'invalid_worker_credential' }), null);
  }
  // access log (v0.3.3): the token-derived worker id, never the token itself
  if (res && res.locals) res.locals.hubWorkerId = auth.worker_id || null;
  return auth;
}

// ======================================================
// ACCESS LOG (v0.3.3, reports/2026-11-07/orch-v2-image-scene-run.md О3)
// ======================================================
// One line per request: method, path (no query string), status, worker_id
// (token-derived), duration. Never headers, bodies or the query string
// (tokens / keys / user data). Idle traffic — an EMPTY task poll
// ({"task":null} from /v3/task/next), a 2xx beacon and
// /health — is not logged one by one but folded into one summary line per
// interval (default 60 s), so the log shows work, errors and rejections.
const ACCESS_SUMMARY_MS = 60_000;
const EMPTY_POLL_BODY = '{"task":null}';
const IDLE_PATHS = new Set(['/v3/beacon', '/health']);

function createAccessLog({ log = (line) => console.log(line), now = () => Date.now() } = {}) {
  let idle = new Map();       // "METHOD path status" → count
  let idleWorkers = new Set();
  let since = now();

  function middleware(req, res, next) {
    const start = now();
    const origSend = res.send;
    res.send = function sendTap(body) {
      try {
        const text = typeof body === 'string' ? body : (Buffer.isBuffer(body) ? body.toString('utf8', 0, 64) : null);
        if (text !== null && text.trim() === EMPTY_POLL_BODY) res.locals.hubEmptyPoll = true;
      } catch (_) { /* never breaks the response */ }
      return origSend.call(this, body);
    };
    res.on('finish', () => {
      try {
        const p = String(req.path || req.originalUrl || '').split('?')[0];
        const workerId = (res.locals && res.locals.hubWorkerId) || null;
        const status = res.statusCode;
        const isIdle = (res.locals && res.locals.hubEmptyPoll === true && status === 200)
          || (IDLE_PATHS.has(p) && status >= 200 && status < 300);
        if (isIdle) {
          const k = `${req.method} ${p}${res.locals && res.locals.hubEmptyPoll ? ' empty' : ` ${status}`}`;
          idle.set(k, (idle.get(k) || 0) + 1);
          if (workerId) idleWorkers.add(workerId);
          return;
        }
        log(`[HTTP] ${req.method} ${p} → ${status} worker=${workerId || '-'} ${Math.max(0, now() - start)}ms`);
      } catch (_) { /* logging never breaks the hub */ }
    });
    next();
  }

  /** Print (and reset) the idle summary; nothing when there was no idle traffic. */
  function flush() {
    const t = now();
    if (idle.size > 0) {
      const parts = [...idle.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, n]) => `${k} ×${n}`);
      log(`[HTTP] idle ${Math.round((t - since) / 1000)}s: ${parts.join(', ')} (workers ${idleWorkers.size})`);
    }
    idle = new Map();
    idleWorkers = new Set();
    since = t;
  }

  return { middleware, flush };
}

// ======================================================
// ARTIFACT DIR ENV → CONFIG FORWARDING
// ======================================================
// server.js used to build `config` by hand and silently dropped these keys,
// which made the config-override branch of resolveArtifactDir() unreachable
// inside a shipped container (verified: WORKER_BUNDLE_DIR=... changed
// nothing). Both entrypoints spread this helper into `config` so an explicit
// env override is always honored (and fails loudly when it points nowhere).
const ARTIFACT_DIR_ENV_KEYS = [
  "WORKER_BUNDLE_DIR",
  "WORKFLOW_DIR",
  "INSTALLER_SRC_DIR",
  "INSTALLER_MANIFESTS_DIR",
  "INSTALLER_WORKFLOWS_DIR",
  "INSTALLER_PKG_DIR",
];

// Infra endpoints have NO defaults (owner decision, VBook v4 step 6 Q2): a short
// docker name like `animastor-redis` / `animastor-backend` falls through to the
// host's DNS search domain (wildcard) when the container is absent, and the hub
// would then send the Redis password / callbacks to a stranger. A missing value
// is a FATAL start error, printed in one line before any connection is opened.
const REQUIRED_INFRA_ENV_KEYS = ["REDIS_URL", "BACKEND_URL"];

function requiredInfraEnv(env = process.env) {
  const missing = REQUIRED_INFRA_ENV_KEYS.filter((k) => !(typeof env[k] === "string" && env[k].trim()));
  if (missing.length) {
    return { ok: false, missing, message: `[FATAL] ${missing.map((k) => `${k} is not set`).join("; ")} — the hub has no default infra hosts; set them in the compose environment` };
  }
  return { ok: true, REDIS_URL: env.REDIS_URL.trim(), BACKEND_URL: env.BACKEND_URL.trim() };
}

function requireInfraEnvOrExit(env = process.env) {
  const r = requiredInfraEnv(env);
  if (!r.ok) {
    console.error(r.message);
    process.exit(1);
  }
  return r;
}

function artifactDirEnvConfig(env = process.env) {
  const out = {};
  for (const key of ARTIFACT_DIR_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.trim()) out[key] = value.trim();
  }
  return out;
}

// ======================================================
// HUB APP FACTORY (testable; server.js starts it)
// ======================================================

function buildHubApp({ redis, config = {}, fetchImpl, intervals = true } = {}) {
  if (!redis) throw new Error('buildHubApp: redis is required');

  const {
    // v0.4.0: BACKEND_URL is still required at start (requiredInfraEnv) but no
    // longer used — the hub → backend /gpu/task/* callbacks went with protocol 2.
    // A GPU registry entry older than this is pruned (worker offline).
    GPU_TIMEOUT_MS = 600000,
    // Required for the /v3 relay (the backend authenticates the hub by it).
    GPU_HUB_API_KEY = null,
    // SH-1 kill-switch (worker sharing V1) — SYNC: backend/src/config/
    // runtime-config.js shareFeaturesEnabled(). DEFAULT OFF: disabling
    // returns the system bit-for-bit to pre-sharing behavior — no lane-
    // priority step-2 pop, no share_policy markers in heartbeats.
    SHARE_FEATURES_ENABLED = /^(1|true|on)$/i.test(String(process.env.SHARE_FEATURES_ENABLED || '')),
  } = config;

  const doFetch = fetchImpl || ((url, options) => fetch(url, options));

  /**
   * SH-1/SH-2: effective share policy for an AUTHENTICATED worker identity
   * (kill-switch + mode + policy checks combined). Null for share/system
   * modes (their lane IS the system pool already) and whenever the
   * kill-switch is OFF — the system stays bit-for-bit as before. A 'public'
   * policy borrows from the system pool; a 'users' policy borrows from its
   * own audience lane (never the system pool).
   * @returns {object|null} { policy_id, scope_kind, expires_at } | null
   */
  function effectiveSharePolicy(auth) {
    if (!SHARE_FEATURES_ENABLED) return null;   // kill-switch: today's behavior
    if (!auth || auth.mode !== 'private') return null;
    return activeSharePolicy(auth.share_policy);
  }

  /**
   * Heartbeat share_policy marker (D3): present ONLY while the kill-switch
   * is on and the policy is effective — heartbeats of workers without a
   * policy stay byte-identical to pre-sharing payloads (§7.4).
   */
  function sharePolicyMarker(auth) {
    const p = effectiveSharePolicy(auth);
    return p ? { policy_id: p.policy_id, scope_kind: p.scope_kind, expires_at: p.expires_at } : null;
  }

  const app = express()
  // v0.3.3: access log first, so every route (incl. 401/404) is counted
  const accessLog = createAccessLog(config.ACCESS_LOG ? { log: config.ACCESS_LOG } : {});
  app.use(accessLog.middleware);
  app.locals.flushAccessLog = accessLog.flush;
  if (intervals) {
    const t = setInterval(accessLog.flush, Number(config.ACCESS_SUMMARY_MS) > 0 ? Number(config.ACCESS_SUMMARY_MS) : ACCESS_SUMMARY_MS);
    if (t.unref) t.unref();
  }
  app.use(cors())
  // /v3/logs carries a gzip body and its own 128 KiB wire limit: its route
  // reads the raw stream itself (registered in the v3 section below), so the
  // global JSON parser must not consume it first.
  app.use(express.json({
    limit: "500mb",
    type: (req) => path.posix.normalize(req.path) !== '/v3/logs',
  }))

  /** Headers for the hub→backend hop (key-authenticated when configured). */
  function backendHeaders() {
    const headers = { "Content-Type": "application/json" };
    if (GPU_HUB_API_KEY) headers['x-api-key'] = GPU_HUB_API_KEY;
    return headers;
  }

  // ======================================================
  // GPU REGISTRY (Redis-backed, survives restart)
  // ======================================================

  const GPU_REGISTRY_KEY = 'animastor:gpu-hub:workers';

  async function getGpuFromRedis(id) {
    try {
      const raw = await redis.hget(GPU_REGISTRY_KEY, id);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  async function getAllGpusFromRedis() {
    try {
      const raw = await redis.hgetall(GPU_REGISTRY_KEY);
      if (!raw) return new Map();
      const result = new Map();
      for (const [id, json] of Object.entries(raw)) {
        result.set(id, JSON.parse(json));
      }
      return result;
    } catch { return new Map(); }
  }

  async function setGpuInRedis(id, data) {
    try {
      await redis.hset(GPU_REGISTRY_KEY, id, JSON.stringify(data));
      // TTL: prune stale registrations automatically
      await redis.expire(GPU_REGISTRY_KEY, 900); // 15 min
    } catch {}
  }

  async function deleteGpuFromRedis(id) {
    try { await redis.hdel(GPU_REGISTRY_KEY, id); } catch {}
  }

  // ======================================================
  // GPU REGISTRY PRUNE (10s)
  // ======================================================
  // v0.4.0: the only interval left. A registry entry whose last /v3/beacon is
  // older than GPU_TIMEOUT_MS is removed (the worker went offline). There are
  // no running records any more — job liveness belongs to the backend.

  async function pruneStaleGpus(now = Date.now()) {
    const allGpus = await getAllGpusFromRedis();
    for (const [id, gpu] of allGpus) {
      if (now - Number(gpu && gpu.last_seen || 0) > GPU_TIMEOUT_MS) {
        console.log(`[GPU] worker offline: ${id} (last heartbeat ${Math.round((now - Number(gpu && gpu.last_seen || 0)) / 1000)}s ago)`)
        await deleteGpuFromRedis(id);
      }
    }
  }

  let intervalTimer = null;
  if (intervals) {
    intervalTimer = setInterval(() => {
      pruneStaleGpus().catch(err => console.error('Hub registry prune error:', err.message));
    }, 10000);
    if (intervalTimer.unref) intervalTimer.unref();
  }

  // ======================================================
  // HEARTBEAT KEY (written by /v3/beacon)
  // ======================================================

  const HEARTBEAT_TTL_SECONDS = 30;

  function heartbeatKey(type, id) {
    return `animastor:worker:heartbeat:${type}:${id}`;
  }

  // ======================================================
  // WORKER SOURCE (Experimental Beta — onboarding) — DEPRECATED
  // ======================================================
  // DEPRECATED (Private Worker Setup Contract Phase 3): serves worker.cjs
  // ONLY. The worker requires additional runtime files (worker-cleanup.cjs,
  // worker-cleanup-journal.cjs, package*.json, .env.example), so a
  // single-file install is broken. Canonical replacement: GET /worker-bundle
  // (full versioned bundle, sha256 published at /worker-bundle/sha256).
  // Kept for backward compatibility with the old instruction; no secrets
  // here — same file as worker/worker/worker.cjs, mounted read-only.

  const WORKER_SOURCE_PATH =
    config.WORKER_SOURCE_PATH || "/app/worker-source/worker.cjs";

  app.get("/worker-source", (req, res) => {
    fs.readFile(WORKER_SOURCE_PATH, (err, buf) => {
      if (err) {
        return res.status(404).json({ error: "worker_source_unavailable" });
      }
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="worker.cjs"');
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Deprecation", "true");
      res.setHeader("Link", '</worker-bundle>; rel="successor-version"');
      res.send(buf);
    });
  });

  // ======================================================
  // SETUP CONTRACT ARTIFACTS (Private Worker — Phase 3)
  // ======================================================
  // Public download endpoints behind the UI-safe setup contract metadata
  // served by the backend (GET /api/v1/private-worker/setup/*). Artifacts
  // carry NO secrets: the Worker Key is never part of any bundle — it is
  // entered interactively on the GPU machine. Integrity: every artifact
  // publishes a sha256 (signature infrastructure is a future extension).
  //
  //   GET /worker-bundle          full worker runtime bundle (tar.gz)
  //   GET /worker-bundle/sha256   bundle checksum + version metadata
  //   GET /workflow/:id           baseline workflow JSON (editable-baseline)
  //   GET /installer              installer package (tar.gz, self-contained)
  //   GET /installer/sha256       installer checksum + version metadata

  // ======================================================
  // ARTIFACT DIRECTORY RESOLUTION (Phase 10T precedence fix)
  // ======================================================
  // Order:
  //   1. explicit config/env override — MUST be a readable directory,
  //      otherwise startup fails LOUDLY (never a silent fallback);
  //   2. live bind mount at the frozen /app/... target — a mounted local
  //      source always beats the baked-in copy;
  //   3. baked-in /app/artifacts/<name> — only when nothing is mounted
  //      (images built with artifact bake-in keep working standalone);
  //   4. the frozen mount target — routes then answer the frozen 404
  //      tokens (DEPLOYMENT.md), never a stale baked-in artifact.
  // The previous shipped order was config > baked-in > mount, which
  // silently ignored local dev mounts (mounted installer 0.1.0 was served
  // as baked-in 1.3.0, mounted worker 2.1.1 as baked-in 2.1.0).
  const ARTIFACT_BASE = path.join(__dirname, "artifacts");

  function resolveArtifactDir(configKey, mountFallback, bakedInName) {
    let chosen;
    let source;
    const configured = config[configKey];
    if (configured) {
      let isDir = false;
      try { isDir = fs.statSync(configured).isDirectory(); } catch (_) {}
      if (!isDir) {
        throw new Error(
          `${configKey}="${configured}" is not a readable directory — ` +
          "refusing to start instead of silently serving baked-in/mount artifacts"
        );
      }
      chosen = configured;
      source = "config";
    } else if (fs.existsSync(mountFallback)) {
      chosen = mountFallback;
      source = "mount";
    } else if (bakedInName && fs.existsSync(path.join(ARTIFACT_BASE, bakedInName))) {
      chosen = path.join(ARTIFACT_BASE, bakedInName);
      source = "baked-in";
    } else {
      chosen = mountFallback;
      source = "missing → frozen 404";
    }
    console.log(`[ARTIFACTS] ${configKey} = ${chosen} (${source})`);
    return chosen;
  }

  const WORKER_BUNDLE_DIR =
    resolveArtifactDir("WORKER_BUNDLE_DIR", "/app/worker-bundle", "worker-bundle");
  const WORKFLOW_DIR =
    resolveArtifactDir("WORKFLOW_DIR", "/app/workflows", "workflows");
  const INSTALLER_SRC_DIR =
    resolveArtifactDir("INSTALLER_SRC_DIR", "/app/installer-src", "installer-src");
  const INSTALLER_MANIFESTS_DIR =
    resolveArtifactDir("INSTALLER_MANIFESTS_DIR", "/app/install-manifests", "install-manifests");
  const INSTALLER_WORKFLOWS_DIR =
    resolveArtifactDir("INSTALLER_WORKFLOWS_DIR", "/app/workflows", "workflows");
  // Canonical installer VERSION source (the package root). Separate mount:
  // the flat installer-src mount carries no package.json (the bake-in
  // Dockerfile flattens the canonical package.json into installer-src/), and
  // a file bind-mount nested inside the read-only installer-src dir mount is
  // rejected by runc — so the package root is mounted beside it instead.
  const INSTALLER_PKG_DIR =
    resolveArtifactDir("INSTALLER_PKG_DIR", "/app/installer-pkg", null);

  const artifactDirs = {
    WORKER_BUNDLE_DIR,
    WORKFLOW_DIR,
    INSTALLER_SRC_DIR,
    INSTALLER_MANIFESTS_DIR,
    INSTALLER_WORKFLOWS_DIR,
    INSTALLER_PKG_DIR,
  };

  // Versions have ONE canonical source each (no manual duplication):
  //   worker bundle → worker/worker/package.json (mounted as WORKER_BUNDLE_DIR)
  //   installer     → backend/src/installer/package.json (INSTALLER_SRC_DIR)
  // The hub reads them at request time; config overrides exist for tests.
  function readCanonicalVersion(dir, fallbackName) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (pkg && typeof pkg.version === "string" && pkg.version) {
        return { version: pkg.version, name: pkg.name || fallbackName, description: pkg.description || null };
      }
    } catch (_) { /* canonical package.json missing/unreadable */ }
    return null;
  }

  function workerBundleMeta() {
    const canonical = readCanonicalVersion(WORKER_BUNDLE_DIR, "animastor-worker");
    return {
      version: config.WORKER_BUNDLE_VERSION || (canonical && canonical.version) || null,
      name: (canonical && canonical.name) || "animastor-worker",
    };
  }

  function installerMeta() {
    // Version source: the canonical package root when it is mounted
    // (INSTALLER_PKG_DIR), else the package.json inside INSTALLER_SRC_DIR
    // (bake-in layout / deployments that keep it in the flat mount).
    const canonical =
      readCanonicalVersion(INSTALLER_PKG_DIR, "animastor-installer") ||
      readCanonicalVersion(INSTALLER_SRC_DIR, "animastor-installer");
    return {
      version: config.INSTALLER_VERSION || (canonical && canonical.version) || null,
      name: (canonical && canonical.name) || "animastor-installer",
      description: canonical && canonical.description,
    };
  }

  // A file is servable only if it cannot be a secret: `.env` and any
  // `.env.*` variant are NEVER included (defense in depth — the mounted
  // directory must not contain them, but we never trust the mount alone).
  function isServableBundleFile(relPath) {
    const base = relPath.split("/").pop();
    if (base === ".env" || /^\.env\..+$/.test(base)) return base === ".env.example";
    return true;
  }

  // Deterministic artifact cache: rebuilt only when the source tree changes
  // (fingerprint = sorted relpath + size + mtime of every included file).
  function cachedArtifact(cache, fingerprintFn, buildFn) {
    let fingerprint = null;
    try { fingerprint = fingerprintFn(); } catch (_) { return null; }
    if (!fingerprint) return null;
    if (cache.fingerprint === fingerprint) return cache.artifact;
    const artifact = buildFn();
    cache.fingerprint = fingerprint;
    cache.artifact = artifact;
    return artifact;
  }

  function dirFingerprint(dir, filter) {
    if (!fs.existsSync(dir)) return null;
    const files = walkDir(fs, dir).filter((f) => !filter || filter(f)).sort();
    if (files.length === 0) return null;
    const parts = [];
    for (const f of files) {
      const st = fs.statSync(path.join(dir, f));
      parts.push(`${f}:${st.size}:${st.mtimeMs}`);
    }
    return parts.join("|");
  }

  function buildBundleArtifact() {
    const files = walkDir(fs, WORKER_BUNDLE_DIR)
      .filter(isServableBundleFile)
      .sort();
    const entries = files.map((f) => ({
      name: `animastor-worker/${f}`,
      data: fs.readFileSync(path.join(WORKER_BUNDLE_DIR, f)),
    }));
    const buffer = buildTarGz(entries);
    return {
      buffer,
      sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
      files,
      bytes: buffer.length,
    };
  }

  const workerBundleCache = { fingerprint: null, artifact: null };

  app.get("/worker-bundle", (req, res) => {
    const meta = workerBundleMeta();
    const artifact = meta.version && cachedArtifact(
      workerBundleCache,
      () => dirFingerprint(WORKER_BUNDLE_DIR, isServableBundleFile),
      buildBundleArtifact
    );
    if (!artifact) {
      // No canonical version (package.json missing) or no files — never
      // serve a versionless artifact.
      return res.status(404).json({ error: "worker_bundle_unavailable" });
    }
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${meta.name}-${meta.version}.tar.gz"`
    );
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Animastor-Artifact-Version", meta.version);
    res.setHeader("X-Animastor-Sha256", artifact.sha256);
    res.send(artifact.buffer);
  });

  app.get("/worker-bundle/sha256", (req, res) => {
    const meta = workerBundleMeta();
    const artifact = meta.version && cachedArtifact(
      workerBundleCache,
      () => dirFingerprint(WORKER_BUNDLE_DIR, isServableBundleFile),
      buildBundleArtifact
    );
    if (!artifact) {
      return res.status(404).json({ error: "worker_bundle_unavailable" });
    }
    res.json({
      artifact: "worker-bundle",
      version: meta.version,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      files: artifact.files,
      signature: null, // future: signature + signature_algorithm
    });
  });

  // Baseline workflows (editable-baseline policy). The allowlist is derived
  // from the canonical install manifests — legacy/excluded workflow files
  // (old_*.json) are never served. The id is the manifest workflow id
  // without the "workflow:" prefix (e.g. img-qwen-image).
  const WORKFLOW_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

  function loadWorkflowAllowlist() {
    const allow = new Map();
    if (!fs.existsSync(INSTALLER_MANIFESTS_DIR)) return allow;
    for (const type of fs.readdirSync(INSTALLER_MANIFESTS_DIR).sort()) {
      const typeDir = path.join(INSTALLER_MANIFESTS_DIR, type);
      if (!fs.statSync(typeDir).isDirectory()) continue;
      for (const file of fs.readdirSync(typeDir).sort()) {
        if (!file.endsWith(".json")) continue;
        let manifest = null;
        try {
          manifest = JSON.parse(fs.readFileSync(path.join(typeDir, file), "utf8"));
        } catch (_) { continue; }
        const profileId = manifest.profile && manifest.profile.id;
        const artifacts =
          manifest.workflows && Array.isArray(manifest.workflows.artifacts)
            ? manifest.workflows.artifacts
            : [];
        for (const wf of artifacts) {
          if (!wf || !wf.id || !wf.filename) continue;
          allow.set(String(wf.id).replace(/^workflow:/, ""), {
            filename: wf.filename,
            name: wf.name || null,
            profile_id: profileId || null,
            baseline_sha256: wf.baseline_sha256 || null,
          });
        }
      }
    }
    return allow;
  }

  app.get("/workflow/:id", (req, res) => {
    const id = req.params.id;
    if (!WORKFLOW_ID_RE.test(id)) {
      return res.status(404).json({ error: "workflow_not_found" });
    }
    const meta = loadWorkflowAllowlist().get(id);
    if (!meta) {
      return res.status(404).json({ error: "workflow_not_found" });
    }
    const filePath = path.resolve(WORKFLOW_DIR, meta.filename);
    // Path traversal defense: resolved path must stay inside WORKFLOW_DIR.
    if (!filePath.startsWith(path.resolve(WORKFLOW_DIR) + path.sep)) {
      return res.status(404).json({ error: "workflow_not_found" });
    }
    fs.readFile(filePath, (err, buf) => {
      if (err) {
        return res.status(404).json({ error: "workflow_unavailable" });
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${meta.filename}"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader(
        "X-Animastor-Sha256",
        crypto.createHash("sha256").update(buf).digest("hex")
      );
      res.send(buf);
    });
  });

  // ======================================================
  // BOOTSTRAP INSTALLER (Private Worker onboarding — Phase 3.2)
  // ======================================================
  // GET /installer serves a small, auditable bootstrap LAUNCHER SCRIPT (not
  // a tarball): the user downloads and runs it on the GPU machine and it does
  // the whole flow — download the installer bundle (GET /installer/bundle),
  // verify its sha256 against the hub-published checksum (GET
  // /installer/sha256), unpack into a temp dir and run the real installer
  // CLI. The profile/mode selected in the web onboarding are embedded into
  // the script at download time (query params, validated against the
  // canonical manifest allowlist — they are NOT secrets). The Worker Key is
  // NEVER part of this exchange: the installer asks for it interactively.
  //
  // The launcher script ITSELF is the platform choice (the platform is
  // auto-detected by which script the user runs — never a CLI flag):
  //   ?platform=linux   → bash launcher (animastor-installer.sh, default)
  //   ?platform=windows → PowerShell launcher (animastor-installer.ps1)
  // Without ?platform the hub sniffs the User-Agent: a Windows browser
  // download gets the PowerShell launcher automatically.
  //
  //   GET /installer            bootstrap launcher script
  //                             ?profile=<id>&mode=<mode>&platform=<p>
  //   GET /installer/bundle     self-contained installer package (tar.gz)
  //   GET /installer/sha256     installer checksum + version metadata

  // This hub's own version (package.json) — embedded into the bootstrap for
  // the installer banner.
  const HUB_PACKAGE_VERSION = (() => {
    try { return require("./package.json").version || null; } catch (_) { return null; }
  })();

  // Modes the bootstrap may embed — mirrors the setup contract INSTALL_MODES.
  const BOOTSTRAP_MODES = new Set(["managed", "existing", "shared", "isolated"]);

  // Canonical profile allowlist from the install manifests (hidden/internal
  // profiles are never embeddable). Rebuilt with the same freshness rules as
  // the workflow allowlist.
  function loadProfileAllowlist() {
    const allow = new Set();
    if (!fs.existsSync(INSTALLER_MANIFESTS_DIR)) return allow;
    for (const type of fs.readdirSync(INSTALLER_MANIFESTS_DIR).sort()) {
      const typeDir = path.join(INSTALLER_MANIFESTS_DIR, type);
      if (!fs.statSync(typeDir).isDirectory()) continue;
      for (const file of fs.readdirSync(typeDir).sort()) {
        if (!file.endsWith(".json")) continue;
        let manifest = null;
        try {
          manifest = JSON.parse(fs.readFileSync(path.join(typeDir, file), "utf8"));
        } catch (_) { continue; }
        const id = manifest.profile && manifest.profile.id;
        const status = manifest.status;
        if (!id || status === "internal" || status === "hidden") continue;
        allow.add(id);
      }
    }
    return allow;
  }

  // The hub does not know its own public origin (it lives behind nginx), so
  // the bootstrap embeds it from the forwarded Host. Only a clean DNS-name
  // Host is accepted — anything else falls back to the canonical origin.
  const HOSTNAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;

  function publicHubUrl(req) {
    if (config.PUBLIC_HUB_URL) return String(config.PUBLIC_HUB_URL).replace(/\/$/, "");
    const host = req && req.headers && typeof req.headers.host === "string" ? req.headers.host : "";
    if (HOSTNAME_RE.test(host)) return `https://${host}/gpu`;
    return "https://animastor.org/gpu";
  }

  app.get("/installer", (req, res) => {
    const meta = installerMeta();
    if (!meta.version) {
      return res.status(404).json({ error: "installer_unavailable" });
    }
    // Optional onboarding context: profile/mode baked into the script so the
    // user never types them. Fail closed on invalid values (never silently
    // degrade — a wrong profile would produce a confusing install later).
    let profile = null;
    if (req.query.profile !== undefined) {
      const raw = String(req.query.profile);
      const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
      const allow = loadProfileAllowlist();
      if (ids.length === 0 || !ids.every((id) => allow.has(id))) {
        return res.status(400).json({ error: "invalid_profile" });
      }
      profile = ids.join(",");
    }
    let mode = null;
    if (req.query.mode !== undefined) {
      mode = String(req.query.mode);
      if (!BOOTSTRAP_MODES.has(mode)) {
        return res.status(400).json({ error: "invalid_mode" });
      }
    }
    // Platform choice (bash vs PowerShell launcher). Explicit query param
    // wins; otherwise a Windows User-Agent gets the PowerShell launcher.
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    const platformParam = req.query.platform !== undefined ? String(req.query.platform) : null;
    let targetPlatform = "linux";
    if (platformParam === "windows") targetPlatform = "windows";
    else if (platformParam === "linux") targetPlatform = "linux";
    else if (platformParam !== null) return res.status(400).json({ error: "invalid_platform" });
    else if (/Windows/i.test(ua)) targetPlatform = "windows";
    const common = {
      hubUrl: publicHubUrl(req),
      profile,
      mode,
      installerVersion: meta.version,
      // Shown in the installer banner (non-secret): this hub's package
      // version and the worker bundle version it serves.
      hubVersion: HUB_PACKAGE_VERSION,
      workerBundleVersion: workerBundleMeta().version,
    };
    const headers = {
      "Cache-Control": "no-store",
      "X-Animastor-Bootstrap-Version": BOOTSTRAP_VERSION,
      "X-Animastor-Artifact-Version": meta.version,
    };
    if (targetPlatform === "windows") {
      const script = buildWindowsBootstrapScript(common);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="animastor-installer.ps1"');
      Object.entries(headers).forEach(([k, v]) => res.setHeader(k, v));
      return res.send(script);
    }
    const script = buildBootstrapScript(common);
    res.setHeader("Content-Type", "text/x-shellscript; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="animastor-installer.sh"');
    Object.entries(headers).forEach(([k, v]) => res.setHeader(k, v));
    res.send(script);
  });

  // Installer package — self-contained: installer sources + canonical
  // install manifests + the full worker bundle + generated root
  // package.json/README. Layout mirrors the repo (src/installer/*,
  // ai/install-manifests/*, worker/worker/*) so install-manifest.js and the
  // engine resolve their inputs without modification. The version comes
  // from the canonical backend/src/installer/package.json — never hardcoded
  // here. No Worker Key, no .env, no credentials.
  function buildInstallerArtifact() {
    const meta = installerMeta();
    if (!meta.version) return null; // no canonical version → not publishable
    const entries = [];
    const srcFiles = walkDir(fs, INSTALLER_SRC_DIR).sort();
    for (const f of srcFiles) {
      entries.push({
        name: `animastor-installer/src/installer/${f}`,
        data: fs.readFileSync(path.join(INSTALLER_SRC_DIR, f)),
      });
    }
    const manifestFiles = walkDir(fs, INSTALLER_MANIFESTS_DIR).sort();
    for (const f of manifestFiles) {
      entries.push({
        name: `animastor-installer/ai/install-manifests/${f}`,
        data: fs.readFileSync(path.join(INSTALLER_MANIFESTS_DIR, f)),
      });
    }
    // Baseline workflows — the installer reads them from <repo>/backend/ai/workflows/.
    // Including them in the tarball lets the repo_path source work even when the
    // installer runs on a machine without a full Animastor checkout.
    let workflowFiles = [];
    try { workflowFiles = walkDir(fs, INSTALLER_WORKFLOWS_DIR).sort(); } catch (_) { /* dir may not exist in test */ }
    for (const f of workflowFiles) {
      entries.push({
        name: `animastor-installer/backend/ai/workflows/${f}`,
        data: fs.readFileSync(path.join(INSTALLER_WORKFLOWS_DIR, f)),
      });
    }
    // The engine deploys the worker bundle from <installer>/worker/worker/
    // (manifest worker_bundle.files). Without these files a distributed
    // installer could never install the worker offline — the install on the
    // GPU machine would always fail with "could not obtain bundle files".
    const workerFiles = walkDir(fs, WORKER_BUNDLE_DIR)
      .filter(isServableBundleFile)
      .sort();
    for (const f of workerFiles) {
      entries.push({
        name: `animastor-installer/worker/worker/${f}`,
        data: fs.readFileSync(path.join(WORKER_BUNDLE_DIR, f)),
      });
    }
    entries.push({
      name: "animastor-installer/package.json",
      data: JSON.stringify(
        {
          name: meta.name,
          version: meta.version,
          private: true,
          description: meta.description
            || "Animastor Private GPU Worker installer (setup contract distribution)",
          bin: { [meta.name]: "src/installer/cli.js" },
          engines: { node: ">=20" },
        },
        null,
        2
      ) + "\n",
    });
    entries.push({
      name: "animastor-installer/README.txt",
      data: [
        "Animastor Private GPU Worker installer",
        "",
        "Usage:",
        "  node src/installer/cli.js detect",
        "  node src/installer/cli.js plan --profile audio/qwen-tts",
        "  node src/installer/cli.js install --profile audio/qwen-tts --yes",
        "",
        "  Managed mode (default) starts ComfyUI and the worker automatically",
        "  and picks a free port when 8188 is already taken. Remembered across",
        "  re-runs — a bare re-run keeps the same wiring. Opt out with",
        "  --no-start-comfy / --no-start-worker, pin a port with --comfy-port N.",
        "",
        "  --accept-reference-runtime  install the manifest's known-working reference",
        "                              ComfyUI while the canonical pin is open (D1)",
        "",
        "The Worker Key is asked interactively on this machine (hidden input).",
        "It is never logged, never stored in installer state, never passed via argv.",
        "",
      ].join("\n"),
    });
    const buffer = buildTarGz(entries);
    return {
      buffer,
      sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
      bytes: buffer.length,
      files: entries.map((e) => e.name),
    };
  }

  const installerCache = { fingerprint: null, artifact: null };

  function installerFingerprint() {
    const a = dirFingerprint(INSTALLER_SRC_DIR);
    const b = dirFingerprint(INSTALLER_MANIFESTS_DIR);
    const c = dirFingerprint(WORKER_BUNDLE_DIR, isServableBundleFile);
    const d = dirFingerprint(INSTALLER_WORKFLOWS_DIR);
    const meta = installerMeta();
    return a && b && meta.version ? `${meta.version}|${a}|${b}|${c || "no-worker-bundle"}|${d || "no-workflows"}` : null;
  }

  app.get("/installer/bundle", (req, res) => {
    const meta = installerMeta();
    const artifact = cachedArtifact(installerCache, installerFingerprint, buildInstallerArtifact);
    if (!artifact) {
      return res.status(404).json({ error: "installer_unavailable" });
    }
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${meta.name}-${meta.version}.tar.gz"`
    );
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Animastor-Artifact-Version", meta.version);
    res.setHeader("X-Animastor-Sha256", artifact.sha256);
    res.send(artifact.buffer);
  });

  app.get("/installer/sha256", (req, res) => {
    const meta = installerMeta();
    const artifact = cachedArtifact(installerCache, installerFingerprint, buildInstallerArtifact);
    if (!artifact) {
      return res.status(404).json({ error: "installer_unavailable" });
    }
    res.json({
      artifact: "installer",
      version: meta.version,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      signature: null, // future: signature + signature_algorithm
    });
  });

  // ======================================================
  // HEALTH
  // ======================================================

  app.get("/health", async (req, res) => {
    // v0.4.0: no queues / running records any more — the registry size only.
    const gpuCount = (await getAllGpusFromRedis()).size;
    res.json({ gpus: gpuCount })
  })

  // ======================================================
  // PROTOCOL 3 — RELAY (ORCHESTRATION_V2 ADR §8, I6)
  // ======================================================
  // The hub keeps NO task state: no queue, no running record, no dedup, no
  // result copy, no retries of its own. It authenticates the worker (Bearer
  // credential gate) and forwards to the backend
  // (BACKEND_INTERNAL_URL, docker network, x-api-key). Results and errors go
  // from the worker straight to the backend (upload_url / error_url).
  //   GET  /v3/task/next?type=…  → POST {backend}/internal/gen/claim  {worker_id, worker_type}
  //   POST /v3/beacon            → POST {backend}/internal/gen/beacon {worker_id, current_job_id}
  // The ONLY Redis writes: /v3/beacon refreshes the hub's own heartbeat key
  // (UI status + worker counts) and the GPU registry (/health). Nothing
  // extends job liveness here — that belongs to the backend.

  const V3_RELAY_TIMEOUT_MS = Number(config.V3_RELAY_TIMEOUT_MS) > 0 ? Number(config.V3_RELAY_TIMEOUT_MS) : 10000;
  const V3_BACKEND = config.BACKEND_INTERNAL_URL ? String(config.BACKEND_INTERNAL_URL).replace(/\/+$/, "") : null;

  function v3Unavailable(res) {
    if (!V3_BACKEND) {
      res.status(503).json({ error: "v3_not_configured", message: "BACKEND_INTERNAL_URL is not set on the hub — protocol 3 is unavailable" });
      return true;
    }
    if (!GPU_HUB_API_KEY) {
      res.status(503).json({ error: "hub_api_key_not_configured", message: "GPU_HUB_API_KEY is required for the backend relay" });
      return true;
    }
    return false;
  }

  /** One relay hop, no retries. Resolves {status, body, contentType} or throws on network error / timeout. */
  async function relayToBackend(p, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), V3_RELAY_TIMEOUT_MS);
    try {
      const r = await doFetch(`${V3_BACKEND}${p}`, {
        method: "POST",
        headers: backendHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const body = await r.text();
      const contentType = (r.headers && typeof r.headers.get === "function" && r.headers.get("content-type")) || "application/json";
      return { status: r.status, body, contentType };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Backend answer → worker, as is. A rejected HUB key is the hub's misconfiguration, never the worker's: 502. */
  function forwardRelay(res, out, what) {
    if (out.status === 401) {
      console.error(`[V3] backend rejected the hub key on ${what} (HTTP 401) — check GPU_HUB_API_KEY on hub and backend`);
      return res.status(502).json({ error: "backend_rejected_hub_key" });
    }
    res.status(out.status).type(out.contentType).send(out.body);
  }

  function relayFailed(res, err, what) {
    const reason = err && err.name === "AbortError" ? `timeout ${V3_RELAY_TIMEOUT_MS}ms` : String((err && err.message) || err);
    console.warn(`[V3] ${what} relay failed: ${reason}`);
    return res.status(503).json({ error: "backend_unavailable", message: `backend ${what} relay failed: ${reason}` });
  }

  // v0.4.12 (IMAGE_REFERENCES §8.1): the worker's ready install profiles
  // (worker 3.1.0) ride the claim and the beacon to the backend, which hands a
  // job that needs a profile (image/qwen-image-edit) only to a worker that has
  // it. Only "<own type>/<name>", at most 16; anything else is dropped. No list
  // from the worker (older bundle) → the field is not sent at all.
  const PROFILE_RE = /^[a-z]+\/[a-z0-9][a-z0-9.-]{0,63}$/;
  function workerProfiles(raw, workerType) {
    if (raw === undefined || raw === null) return undefined;
    const list = Array.isArray(raw) ? raw : String(raw).split(",");
    const out = [];
    for (const v of list) {
      const p = typeof v === "string" ? v.trim() : "";
      if (PROFILE_RE.test(p) && p.startsWith(`${workerType}/`) && !out.includes(p)) out.push(p);
      if (out.length >= 16) break;
    }
    return out.sort();
  }

  app.get("/v3/task/next", async (req, res) => {
    const auth = await requireWorkerCredential(redis, req, res);
    if (!auth) return;
    if (v3Unavailable(res)) return;
    const { type } = req.query;
    if (type && auth.worker_type !== type) {
      return res.status(409).json({ error: "worker_type_mismatch", registered: auth.worker_type, requested: type });
    }
    let out;
    try {
      const profiles = workerProfiles(req.query.profiles, auth.worker_type);
      out = await relayToBackend("/internal/gen/claim", {
        worker_id: auth.worker_id, worker_type: auth.worker_type, ...(profiles ? { profiles } : {}),
      });
    } catch (err) {
      return relayFailed(res, err, "claim");
    }
    return forwardRelay(res, out, "claim");
  });

  app.post("/v3/beacon", async (req, res) => {
    const auth = await requireWorkerCredential(redis, req, res);
    if (!auth) return;
    if (v3Unavailable(res)) return;
    const { gpu, vram, version, image_tag } = req.body || {};
    const profiles = workerProfiles((req.body || {}).profiles, auth.worker_type);
    const currentJobId = typeof (req.body || {}).current_job_id === "string" && req.body.current_job_id ? req.body.current_job_id : null;
    // GPU registry (/health): registry identity is server-derived; gpu/vram are labels.
    await setGpuInRedis(auth.worker_id, {
      id: auth.worker_id,
      type: auth.worker_type,
      gpu: typeof gpu === "string" ? gpu.slice(0, 200) : null,
      vram: typeof vram === "string" ? vram.slice(0, 50) : null,
      version: version || null,
      image_tag: image_tag || null,
      protocol_version: 3,
      workspace_id: auth.workspace_id || null,
      ...(profiles ? { profiles } : {}),
      last_seen: Date.now(),
    });
    // The hub's own heartbeat (UI status, worker counts).
    try {
      const payload = {
        type: auth.worker_type,
        worker_id: auth.worker_id,
        ts: Date.now(),
        workspace_id: auth.workspace_id || null,
        mode: auth.mode || null,
        version: version || null,
        image_tag: image_tag || null,
        protocol_version: 3,
        current_job_id: currentJobId,
      };
      const marker = sharePolicyMarker(auth);
      if (marker) payload.share_policy = marker;
      await redis.set(heartbeatKey(auth.worker_type, auth.worker_id), JSON.stringify(payload), 'EX', HEARTBEAT_TTL_SECONDS);
    } catch (_) {}
    let out;
    try {
      out = await relayToBackend("/internal/gen/beacon", {
        worker_id: auth.worker_id, current_job_id: currentJobId, ...(profiles ? { profiles } : {}),
      });
    } catch (err) {
      return relayFailed(res, err, "beacon");
    }
    return forwardRelay(res, out, "beacon");
  });

  // POST /v3/logs — fresh worker logs (ORCHESTRATION_V2 §8.5).
  // The worker sends a gzip JSON body {worker_id, seq_from, seq_to, lines[]}
  // with its Bearer. The hub: authenticates with the SAME worker gate, keeps
  // NO copy (no Redis write), enforces a 128 KiB wire limit (413 beyond it)
  // and forwards the parsed body to the backend inside the docker network.
  // The backend URL identity is the token's worker_id — the body's worker_id
  // is a label and is never trusted.
  const V3_LOG_BODY_LIMIT = Number(config.V3_LOG_BODY_LIMIT) > 0 ? Number(config.V3_LOG_BODY_LIMIT) : 128 * 1024;
  const V3_LOG_INFLATED_LIMIT = Number(config.V3_LOG_INFLATED_LIMIT) > 0 ? Number(config.V3_LOG_INFLATED_LIMIT) : 1024 * 1024;

  /** Read the request body with a hard byte ceiling (413 semantics). */
  function readRawBodyLimited(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        // Drain the rest instead of destroying the socket: the caller still
        // needs to deliver the 413/400 answer over this connection.
        try { req.resume(); } catch (_) {}
        reject(err);
      };
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) return fail(Object.assign(new Error("payload too large"), { code: "too_large" }));
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });
      req.on("error", (err) => fail(err));
    });
  }

  function decodeLogBody(raw, encoding) {
    let buf = raw;
    const enc = String(encoding || "").toLowerCase();
    if (enc.includes("gzip")) {
      buf = zlib.gunzipSync(raw, { maxOutputLength: V3_LOG_INFLATED_LIMIT });
    } else if (enc.includes("deflate")) {
      buf = zlib.inflateSync(raw, { maxOutputLength: V3_LOG_INFLATED_LIMIT });
    } else if (buf.length > V3_LOG_INFLATED_LIMIT) {
      throw Object.assign(new Error("payload too large"), { code: "too_large" });
    }
    return JSON.parse(buf.toString("utf8"));
  }

  app.post("/v3/logs", async (req, res) => {
    const auth = await requireWorkerCredential(redis, req, res);
    if (!auth) return;
    if (v3Unavailable(res)) return;
    let raw;
    try {
      raw = await readRawBodyLimited(req, V3_LOG_BODY_LIMIT);
    } catch (err) {
      if (err && err.code === "too_large") {
        return res.status(413).json({ error: "payload_too_large", message: `limit ${V3_LOG_BODY_LIMIT} bytes` });
      }
      return res.status(400).json({ error: "bad_request", message: "could not read the body" });
    }
    let payload;
    try {
      payload = decodeLogBody(raw, req.headers["content-encoding"]);
    } catch (err) {
      if (err && (err.code === "too_large" || err.code === "ERR_BUFFER_TOO_LARGE" || err.code === "ERR_OUT_OF_RANGE")) {
        return res.status(413).json({ error: "payload_too_large" });
      }
      return res.status(400).json({ error: "invalid_json" });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.lines)) {
      return res.status(400).json({ error: "bad_request", message: "lines[] required" });
    }
    let out;
    try {
      out = await relayToBackend(`/internal/workers/${auth.worker_id}/logs`, payload);
    } catch (err) {
      return relayFailed(res, err, "logs");
    }
    return forwardRelay(res, out, "logs");
  });

  // Expose internals for tests / server.js lifecycle.
  app.__hub = {
    redis,
    pruneStaleGpus,
    artifactDirs,
    // Canonical origin embedded into the /installer bootstrap (tests pin the
    // fallback so the stale-domain regression cannot come back silently).
    publicHubUrl,
    stopIntervals: () => { if (intervalTimer) clearInterval(intervalTimer); },
  };

  return app
}

// ======================================================
// STANDALONE START (server.js requires this module)
// ======================================================

if (require.main === module) {
  const infra = requireInfraEnvOrExit();
  const redis = new (require("ioredis"))(infra.REDIS_URL);
  const { PORT = 5000 } = process.env;

  const app = buildHubApp({
    redis,
    config: {
      ...artifactDirEnvConfig(),
      BACKEND_URL: infra.BACKEND_URL,
      // Protocol 3 relay target (ORCHESTRATION_V2 §8): the backend inside the docker
      // network, e.g. http://animastor-backend:3000. Unset → /v3/* answer 503.
      BACKEND_INTERNAL_URL: process.env.BACKEND_INTERNAL_URL || null,
      GPU_TIMEOUT_MS: Number(process.env.GPU_TIMEOUT_MS ?? process.env.GPU_TIMEOUT ?? 600000),
      GPU_HUB_API_KEY: process.env.GPU_HUB_API_KEY || null,
      PUBLIC_HUB_URL: process.env.PUBLIC_HUB_URL || null,
    },
  });

  const server = app.listen(PORT, () => {
    console.log("🚀 GPU HUB running on", PORT)
  })

  // Graceful shutdown
  process.on('SIGTERM', async () => {
    console.log("[SHUTDOWN] SIGTERM received, shutting down...");
    app.__hub.stopIntervals();
    server.close(() => {
      console.log("[SHUTDOWN] HTTP server closed");
    });
    try {
      await redis.quit();
      console.log("[SHUTDOWN] Redis connection closed");
    } catch (_) {}
    console.log("[SHUTDOWN] Goodbye");
    process.exit(0);
  });
}

module.exports = {
  createAccessLog,
  ACCESS_SUMMARY_MS,
  WORKER_AUTH_MIRROR_KEY,
  parseWorkerToken,
  extractBearerToken,
  authenticateWorkerMirror,
  requireWorkerCredential,
  buildHubApp,
  // Artifact dir env forwarding (server.js config seam)
  artifactDirEnvConfig,
  // Required infra env, no defaults (server.js start gate)
  REQUIRED_INFRA_ENV_KEYS,
  requiredInfraEnv,
  requireInfraEnvOrExit,
  // SH-1 test/ops surface (worker sharing V1)
  sanitizeSharePolicy,
  activeSharePolicy,
};
