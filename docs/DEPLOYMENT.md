# Deployment & Infrastructure Guide (MongoDB-Only, 24h Leaderboards)

## 1. Environment Separation Matrix

| Environment | `NODE_ENV` | Command | Database | Leaderboard Refresh | Evaluator | Central Auth |
|---|---|---|---|---|---|---|
| **Local Demo** | `development` (refuses `staging`/`production`) | `npm run demo:local` | Disposable `MongoMemoryReplSet` | Initial snapshot + curator rebuild demo | `IsolatedProcessEvaluator` (seeded fixtures only) | Ephemeral ES256 JWKS |
| **Development** | `development` | `npm run dev` | MongoDB Atlas (`devcraft_debug_arena`) | 24h midnight `Asia/Colombo` scheduler | `docker` (or `isolated-process-dev` opt-in) | Optional (503 if blank) |
| **Staging** | `staging` | `npm run build && npm start` | MongoDB Atlas (`devcraft_debug_arena`) | 24h midnight `Asia/Colombo` scheduler | `EVALUATOR_MODE=docker` enforced | Required (HTTPS JWKS) |
| **Production** | `production` | `npm run build && npm start` | MongoDB Atlas (`devcraft_debug_arena`) | 24h midnight `Asia/Colombo` scheduler | `EVALUATOR_MODE=docker` enforced | Required (HTTPS JWKS) |

## 2. Build & Start Commands

### Backend (`devcraft-debug-arena-backend`)
```sh
npm ci
npm run typecheck
npm run build
npm start
```

### Frontend (`devcraft`)
```sh
npm ci
npx tsc --noEmit -p tsconfig.json
npm run lint
npm run build
```
Set `VITE_ARENA_API_URL=/` before `npm run build` for a same-origin deployment.

## 3. Atlas, rate limits and publication schedule

Use a transaction-capable MongoDB Atlas replica set. Supply `MONGO_URI` through the deployment environment and grant the application user access to `devcraft_debug_arena`, including the permissions needed to initialize collections and indexes. Verify networking, TLS and the Atlas IP access list. `npm run db:check` checks connectivity and database selection. Startup also initializes storage.

MongoDB stores request counters in `rate_limit_counters`. The atomic update enforces the 60-second window even if the TTL cleanup has yet to run. Express keys counters by direct peer IP, so confirm the effective limit at your gateway if it concentrates client traffic. Counter-store failures return HTTP 503.

The default publication slot is **00:00 Asia/Colombo every 24 hours**, equivalent to **18:30 UTC on the preceding date**. Set `LEADERBOARD_TIMEZONE`, `LEADERBOARD_PUBLISH_HOUR` and `LEADERBOARD_PUBLISH_MINUTE` to configure the local slot. Daily, weekly and monthly rankings use **UTC calendar periods**. The day and month begin at 00:00 UTC, and the week begins Monday at 00:00 UTC. The snapshot scores use the UTC period containing the scheduled cutoff.

The scheduler checks on startup and once per minute. Following downtime, it runs the latest due slot and retains the prior snapshot until the transaction commits. The MongoDB lease and unique schedule key coordinate publishers. The internal rebuild endpoint follows the same schedule in deployed environments. The isolated demo permits a curator to publish on demand.

## 4. Production runtime

- Run Node.js 24 on a Linux host with the Docker daemon and the separately managed evaluator worker built from `Dockerfile.evaluator-worker`. Staging and production enforce `EVALUATOR_MODE=docker` and require `EVALUATOR_RUNTIME_DIGEST`, `EVALUATOR_WORKER_URL`, and `EVALUATOR_WORKER_SHARED_SECRET_FILE`.
- Set `EVALUATOR_WORKER_BIND=0.0.0.0` for the worker container so the Docker health probe's `127.0.0.1` connection is accepted; retain isolation with the dedicated evaluator network and firewall rules rather than binding the service to an arbitrary host interface. Configure its TLS key/certificate files and `EVALUATOR_WORKER_TLS_SERVER_NAME` for the HTTPS probe. The probe keeps Node's standard public CA trust by default; set `EVALUATOR_WORKER_TLS_CA_FILE` to a mounted PEM bundle only for a private CA or self-signed certificate (do not use the leaf certificate as the CA bundle). Mount the shared secret and worker certificate into the API/worker processes without committing either file; `EVALUATOR_RUNTIME_DIGEST` must match the resolved learner runtime image ID from `EVALUATOR_IMAGE`, built from `Dockerfile.evaluator`, not the worker service image.
- Supply the central JWT issuer, audience, HTTPS JWKS endpoint and authorized role/scope mappings. Set the backend `FRONTEND_URL` to the browser origin and the frontend `VITE_ARENA_API_URL` to the backend origin.
- Run one API instance for in-process Socket.IO delivery. A multi-instance rollout needs cross-instance event delivery and a verified polling affinity configuration.
- `GET /api/health` reports process liveness. `GET /api/health/ready` reports MongoDB readiness and returns HTTP 503 if the database ping fails. Both probes bypass rate limiting.

Use the checked-in [development](../.env.example), [staging](../.env.staging.example) and [production](../.env.production.example) templates. Keep secrets in the deployment environment.

## 5. Verification and release limits

- The disposable MongoDB demo smoke check passed. Run it with `npm run demo:local -- --smoke`. The local D14 harness also published snapshots for 10,000 seeded learners during a short smoke run.
- Staging evidence is still pending for Atlas failover and permissions, sustained D14 performance and storage growth, live Linux Docker isolation, and the Central identity, roster, certification, Workspace, Dojo and Mentorship integrations.
- Verify the Mentorship consumer applies the week-and-version idempotency key on retries. [Implementation and verification status](IMPLEMENTATION_STATUS.md)
