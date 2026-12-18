# Changelog

## Unreleased

### Added (v0.4.12 — worker profiles relay; IMAGE_REFERENCES §8.1, branch `feat/image-refs-auto`)

- `GET /v3/task/next?profiles=a,b` and `POST /v3/beacon {profiles: [...]}` (worker bundle 3.1.0): the hub passes the
  list to `/internal/gen/claim` and `/internal/gen/beacon` as `profiles`, and keeps it in the GPU registry entry (`/health`).
  Only `<own worker type>/<name>`, at most 16, sorted and deduped; other values are dropped. A worker that sends no list
  (bundle < 3.1.0) → the field is not sent at all.
- Still stateless for tasks.
- `artifacts.lock.json`: worker `375276e` → `10e3270` (main, merge of `feat/image-refs-auto`); worker-bundle 3.0.1 → **3.1.0**,
  sha256_tree `c3b29f33…` → `9233f6d7…`, 8 files. Backend pin `c6fd3846`, workflows, installer-src 0.2.20 and
  install-manifests unchanged. The installer bundle carries the new worker bundle → nodes on installer 0.2.20 adopt it by
  the `installer-content` self-update (report `reports/2026-12-18/image-refs-auto.md` §8).

### Changed (v0.4.11 — IMAGE_REFERENCES stage 2; installer 0.2.20)

- `artifacts.lock.json`: backend `3f3f079b` → `c6fd3846` (main), worker `6f8f118` → `375276e` (main; only the node
  `comfyui-nodes/animastor-image-ref` 0.3.1 changed).
- `workflows`: 12 → 15 files, sha256_tree `eddf7f69…` → `d3b33a1f…`: `img-qwen-edit-quality`, `img-qwen-edit-draft`,
  `img-qwen-edit-outfit`.
- `install-manifests`: `046ce923…` → `5682ac49…`: `image/qwen-image-edit` r5 → **r7** (SFace model, Apache-2.0; the edit
  workflows; node `animastor-image-ref` 0.3.1 at worker `c1a30d6`), still `status: internal`. `image/qwen-image` r1 unchanged.
- `installer-src`: 0.2.18 → **0.2.20**, 41 files, `1fa8d3a6…` → `98c56471…`.
- worker-bundle (3.0.1) digest unchanged. Report `reports/2026-12-17/image-refs-stage2-release.md`.

### Changed (v0.4.10 — installer 0.2.18)

- `artifacts.lock.json`: backend `47511f76` → `3f3f079b` (main), worker `6f8f118` unchanged.
- `installer-src`: 0.2.17 → **0.2.18**, 41 files, sha256_tree `6d24ef41…` → `1fa8d3a6…`: a running worker is no longer listed as
  Missing with two profiles of one type; a `curl | bash` install records the sha256 of its bundle. npm `@animastor/installer@0.2.18`.
- worker-bundle (3.0.1), workflows and install-manifests (`046ce923…`) digests unchanged.
- The installer relies on the bootstrap script leaving the verified archive as `animastor-installer.tar.gz` next to the unpacked
  `animastor-installer/` — keep that name and place.
- **v0.4.9 is v0.4.8**: it was built from `1a507c7`, before this lock (same digest `be1ef592…`). Not deployed separately.
  Report `reports/2026-12-17/installer-0218.md`.

### Changed (v0.4.8 — image manifests pinned to Hugging Face commits)

- `artifacts.lock.json`: backend `8cdd50ff` → `47511f76` (main), worker `6f8f118` unchanged.
- `install-manifests`: 4 files, sha256_tree `9c1063f9…` → `046ce923…`: `image/qwen-image` **2026.12.17-r1**,
  `image/qwen-image-edit` **2026.12.17-r5**. Every model `revision` is a commit instead of `main`:
  `qwen-image-2512-Q4_K_M.gguf` was replaced upstream on 2026-10-29, so a clean install would fail the sha256.
- worker-bundle (3.0.1), workflows (12 files) and installer-src (0.2.17) digests unchanged; no npm release.
  animastor-docs `04-planning/INSTALLER_ARCHITECTURE.md`, Download Safety; report
  `reports/2026-12-17/installer-image-release.md`.

### Changed (v0.4.7 — IMAGE_REFERENCES stage 1: hero look portraits; artifacts repin to main)

- `artifacts.lock.json`: backend `665687a` → `8cdd50ff` (main; merge `3e8ffb12` + approve commit), worker
  `6f8f118` unchanged (node `comfyui-nodes/animastor-image-ref` 0.2.0; bundle 3.0.1).
- `workflows`: 11 → 12 files, sha256_tree `eddf7f69…08eb` — new `img-qwen-image-portrait.json` (Qwen-Image 2512
  txt2img + `SaveImageAnimastorReference`; connector `conn-image-reference` stays in the backend).
- `install-manifests`: sha256_tree `9c1063f9…aba9f` — `image/qwen-image-edit` r2 → **r4** (Turbo LoRA for the
  portrait; workflow renamed `img-qwen-edit-portrait` → `img-qwen-image-portrait`), still `status: internal`
  (not in the setup UI and not embeddable in `/installer?profile=`; installed with
  `ANIMASTOR_PROFILE=image/qwen-image,image/qwen-image-edit`).
- worker-bundle and installer-src (0.2.17) digests unchanged. The first release with the stage-0 repin below.
  animastor-docs `architecture/IMAGE_REFERENCES.md` §9.4; report
  `reports/2026-12-11/image-refs-stage1-release.md`.

### Changed (IMAGE_REFERENCES stage 0 — artifacts repin to main)

- `artifacts.lock.json`:
  - worker `6f8f118` (main; node `comfyui-nodes/animastor-image-ref` 0.2.0 — portrait check by
    code, YuNet; bundle unchanged 3.0.1);
  - backend `665687a` (main; installer manifests).
- `install-manifests`: 3 → 4 files, sha256_tree `36df0d21…a588`:
  - new `image/qwen-image-edit.json` r2 (`status: internal`, hidden from the setup UI): Edit-2511,
    Lightning LoRA, mmproj, UNet 2512 for portraits, YuNet face model, node `animastor-image-ref`;
  - `image/qwen-image.json` r 2026.12.11-r1: text encoder from `Mungert/Qwen2.5-VL-7B-Instruct-GGUF`
    q8_0 rev `836d917` (8098525088 B, sha256 `0e7c41be…`) — the file the image nodes run.
- worker-bundle, workflows and installer-src digests unchanged. Not deployed: the hub rollout and
  the node install are a separate step with the owner. animastor-docs
  `architecture/IMAGE_REFERENCES.md` §8, §9.1; report `reports/2026-12-11/image-refs-stage0-final.md`.

### Removed (v0.4.0 — Job Protocol v2; ORCHESTRATION_V2 §12, legacy removal step 6) — BREAKING

The next release tag must be **v0.4.0** (removed endpoints; 0.x → minor bump).

- Routes: `POST /task`, `GET /task/next`, `POST /task/result`, `POST /task/error`,
  `POST /beacon`, `DELETE /queue/clear` → now `404` (express default; no Redis access,
  no backend call). Route freeze: 17 → 11 routes.
- Redis families no longer read or written: `queue:*` (incl. `:ws:` / `:policy:`),
  `processing`, `processing-claimed`, `running`, `dead-letter`, `job:*`, `result:*`,
  `error:*`, `stale-dispatch-signal:*`; the 10 s heartbeat/timeout/orphan sweep, the
  result ACK and stale-dispatch logic, the hub → backend `POST /gpu/task/result` /
  `/gpu/task/error` forwarding with its `animastor:error:*` fallback.
- `@animastor/contracts` dependency and `PROTOCOL_VERSION` export; config
  `GPU_HUB_ALLOW_OPEN` (only gated `/task` and `/queue/clear`), `ORPHAN_GRACE_MS`,
  `MAX_ORPHAN_REQUEUES` and the exported constants `PROCESSING_CLAIMED_KEY`,
  `DEAD_LETTER_KEY`, `ORPHAN_GRACE_MS`, `MAX_ORPHAN_REQUEUES`.

### Changed (v0.4.0)

- `POST /v3/beacon` now also writes the GPU registry `animastor:gpu-hub:workers`
  (only the removed v2 `/beacon` wrote it); a 10 s interval prunes entries older than
  `GPU_TIMEOUT_MS` (log `[GPU] worker offline: …`).
- `GET /health` → `{gpus}` only (the `queues` / `workspace_queues` / `running` fields
  described protocol-2 state).
- `BACKEND_URL` is still required at start but no longer used (follow-up: drop it —
  owner decision of v0.3.5 to revisit).
- CI and release smokes: the removed routes must answer `404`, `/v3/*` without a
  credential `401`; the in-container contracts parity step is gone.

Tests: `result-ack`, `stale-dispatch-409`, `task-error-forward` removed (protocol 2
only); `v3-relay` — the v2 beacon merge and `/queue/clear` cases replaced by guards
(removed routes → 404 with zero Redis access, `/health`, registry write + prune, no v2
families in the source); `access-log` — v2 path replaced by `/v3/task/next`, + a 404
case; `run-all` — contracts/parity group replaced by the «protocol 2 removed» group.
`npm test`: 46 passed / 0 failed (v3-relay 16/16, access-log 7/7, v3-logs 8/8).

### Changed (worker bundle 3.0.0 — artifacts repin, ORCHESTRATION_V2 §12 step 6)

- `artifacts.lock.json`: worker `0d979ff` (branch `chore/remove-protocol-v2`; bundle
  **3.0.0**, protocol 3 only, 8 files — `job-protocol-v2.cjs` removed), backend
  `8ee3b8c` (branch `chore/remove-protocol-v2`: the three install manifests no longer
  list `job-protocol-v2.cjs` in `worker_bundle.files`; installer-src 0.2.11 and
  workflows byte-identical to the previous pin `045328c`). Without the manifest change
  a fresh install of bundle 3.0.0 fails the installer's presence check. Re-pin to the
  merge commits after both branches are merged into `main`.

### Changed (release workflow — existing image_tag is refused)

- `ghcr-release.yml` fails when `image_tag` already exists in GHCR, before the
  build and again right before `docker push` (race with a parallel run).
  `.github/scripts/ghcr-tag-absent.sh`: manifest HEAD via the registry token
  endpoint; `404` → continue, `200` → fail, anything else / no credentials /
  timeout → fail (fail closed). Credentials go to curl through `-K -` (stdin),
  never argv. Tests: `tests/run-all.cjs` — 5 checks with a stub `curl`
  (404/200/401/403/500/000, token failure, no creds, no secret in argv/output,
  guard placement in the workflow). Reason: owner request after the v0.3.5
  release (a re-run on a taken tag would silently move it to another digest).

### Changed (v0.3.5, VBook v4 release — artifacts repin)

- `artifacts.lock.json`: worker `8745ca9` (main, merge of `feat/voice-references`;
  bundle 2.5.0, 9 files — only the result-contract comment in `worker.cjs` changed),
  backend `045328c` (main, merge of `feat/vbook-v4`): installer-src **0.2.11**,
  workflows 11 files (voice-reference + transcribe), install-manifests with
  `custom-node:animastor-voice-ref` (`SaveAudioAnimastorReference`, worker `6a88ad9`).

### Changed (v0.3.5, VBook v4 release — owner decision, step 6 Q2)

- **No default infra hosts.** `REDIS_URL` and `BACKEND_URL` are required; the
  `redis://animastor-redis:6379` / `http://animastor-backend:3000` fallbacks are
  gone from `server.js` and the standalone start of `gpu-hub.js`. A missing value
  prints one line `[FATAL] REDIS_URL is not set; BACKEND_URL is not set — …` and
  exits 1 before Redis is touched (`requiredInfraEnv` / `requireInfraEnvOrExit`).
  Reason: on a host with a wildcard DNS search domain a short docker name of an
  absent container resolves to a stranger's machine and would receive the Redis
  password / task callbacks. Deploy must set `BACKEND_URL` explicitly (prod
  compose relied on the default). CI smokes pass `BACKEND_URL`. Tests:
  `tests/run-all.cjs` — 5 checks (no literal fallbacks, FATAL for both entry
  points, partial env, helper).

### Added

- **Access log (v0.3.3, reports/2026-11-07/orch-v2-image-scene-run.md О3).** One
  line per request — `[HTTP] <METHOD> <path> → <status> worker=<worker_id|-> <ms>ms`
  — for `/v3/*` and the legacy paths; the path is printed without the query string,
  headers and bodies are never printed (no tokens or keys); `worker_id` is
  token-derived (`requireWorkerCredential`). Idle traffic — an empty task poll
  (`{"task":null}` from `/task/next` and `/v3/task/next`), a 2xx beacon, `/health` —
  is folded into one summary line per minute
  (`[HTTP] idle 60s: GET /v3/task/next empty ×12, POST /v3/beacon 200 ×6 (workers 2)`).
  `createAccessLog` exported; test `tests/access-log.cjs`.

### Fixed

- `gpu-hub.js` — `POST /beacon` (protocol 2 tick) and `POST /v3/beacon` share
  the heartbeat key `animastor:worker:heartbeat:{type}:{id}` and both rewrote
  it whole, so the v2 tick erased `protocol_version: 3` / `current_job_id`
  left by the v3 tick (reports/2026-11-06 §10). A v2 write now merges those
  two fields from a v3 record younger than the key's 30 s TTL; TTL and every
  other field stay as before. A worker with only the v2 beacon writes the key
  exactly as it did.
