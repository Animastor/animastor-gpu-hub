# @animastor/gpu-hub

GPU Hub — standalone HTTP relay between GPU workers and the Animastor backend gen core (protocol 3), plus worker onboarding artifacts (bootstrap installer, worker bundle, workflows). The hub keeps no task state: no queues, no running records, no result copies, no retries.

**Job Protocol v2 was removed in v0.4.0** (ORCHESTRATION_V2 §12, legacy removal step 6): `POST /task`, `GET /task/next`, `POST /task/result`, `POST /task/error`, `POST /beacon`, `DELETE /queue/clear` answer `404`; the `@animastor/contracts` dependency and the hub → backend `/gpu/task/*` callbacks are gone. Workers need bundle ≥ 2.4.0 (protocol 3); the served bundle is 3.0.0 (protocol 3 only).

## Standalone run

```bash
npm ci
npm start          # node server.js
```

Tests:

```bash
npm test           # zero-dependency suite: package smoke, import isolation,
                   # protocol-2 removal guard, 11-route freeze, Redis ownership,
                   # artifact resolution, bootstrap, v3 relay / logs, access log
```

## Required env

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `5000` | HTTP listen port |
| `REDIS_URL` | — **required** | Redis connection. Unset → one `[FATAL]` line, exit 1 (no default host since v0.3.5) |
| `BACKEND_URL` | — **required** | Still required at start (v0.3.5 owner decision) but **unused since v0.4.0** — the result/error callbacks went with protocol 2. Candidate for removal |
| `BACKEND_INTERNAL_URL` | — (empty) | Protocol 3 relay target inside the docker network (e.g. `http://animastor-backend:3000`). Empty → `/v3/*` answer `503 v3_not_configured` |
| `GPU_HUB_API_KEY` | — (empty) | Key the hub sends to the backend on the relay (`x-api-key`). Empty → `/v3/*` answer `503 hub_api_key_not_configured` |
| `GPU_TIMEOUT_MS` / `GPU_TIMEOUT` | `600000` | A GPU registry entry without a beacon for this long is pruned (worker offline) |
| `SHARE_FEATURES_ENABLED` | `0` | Worker-sharing V1 kill-switch (default OFF): `share_policy` marker in the heartbeat |

## Exposed port

`5000` (HTTP only; in production always behind the nginx `/gpu/` proxy).

## HTTP contract

Frozen route set (11 routes, guarded by the route-freeze test):

- `GET /worker-source` — deprecated legacy `worker.cjs` (backward compat)
- `GET /worker-bundle`, `GET /worker-bundle/sha256` — worker runtime bundle
- `GET /workflow/:id` — baseline workflow by allowlisted id
- `GET /installer`, `GET /installer/bundle`, `GET /installer/sha256` — private worker onboarding installer
- `GET /health` — `{gpus}` (size of the GPU registry)

Protocol 3 relay (ORCHESTRATION_V2 §8, no task state in the hub):

- `GET /v3/task/next?type=…` — worker credential → `POST {BACKEND_INTERNAL_URL}/internal/gen/claim {worker_id, worker_type}` (x-api-key); the backend answer is returned as is (`{task}` / `{task:null}`). Relay timeout 10 s, no retries; backend unreachable → `503 backend_unavailable`; backend rejects the hub key → `502`.
- `POST /v3/beacon` — worker credential → `POST /internal/gen/beacon {worker_id, current_job_id}` → `{cancel:[…]}`. The hub also refreshes its heartbeat key `animastor:worker:heartbeat:{type}:{id}` (EX 30, `protocol_version: 3`, `current_job_id`) and the GPU registry entry.
- `POST /v3/logs` — worker credential, gzip body ≤ 128 KiB → `POST /internal/workers/{worker_id}/logs`; nothing stored in the hub.

Results (`PUT upload_url`) and errors (`POST error_url`) go from the worker straight to the backend.

## Redis dependency

Hub connects to a single Redis instance (`REDIS_URL`). Hub-owned keys: `animastor:gpu-hub:workers` (GPU registry, `/health`) and `animastor:worker:heartbeat:{type}:{id}` — both written only by `/v3/beacon`. The backend-owned `animastor:worker-auth` mirror is **read-only** for the hub — the hub never writes it (guarded). The protocol-2 families (`queue:*` incl. `:ws:`/`:policy:`, `processing`, `processing-claimed`, `running`, `dead-letter`, `job:*`, `result:*`, `error:*`, `stale-dispatch-signal:*`) are no longer read or written.

## Backend callback

None since v0.4.0. The hub only forwards the worker's `/v3/*` calls to `BACKEND_INTERNAL_URL` (synchronous relay, no retries).

## Job Protocol v2 (removed)

Removed in v0.4.0 together with the `@animastor/contracts` dependency; guarded by `tests/run-all.cjs` («protocol 2 removed») and `tests/v3-relay.cjs` (removed routes → 404, no Redis access).

## Security warning

The hub exposes worker onboarding artifacts and the worker-credential-gated `/v3/*` relay. **Do not expose the hub directly to the internet.** In production it is reachable only through the internal docker network and the authenticated nginx `/gpu/` proxy prefix. Running it publicly without an API key and reverse proxy is unsafe.
