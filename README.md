# DevCraft Debug Arena Backend

Module 03 uses Node.js 24, Express 4, TypeScript and Mongoose. MongoDB Atlas is the sole application database for challenges, sessions, progression, rate limits, and leaderboard snapshots. The React frontend lives in a separate repository. [Deployment guide](docs/DEPLOYMENT.md) ? [Proposed SRS amendment](docs/PROPOSED_SRS_AMENDMENT.md)

## Local setup

1. Select Node.js 24.x and npm. The repository declares the major in `.nvmrc`. Run the following commands from the backend repository root.
2. Install the dependencies from the lockfile.

   ```sh
   npm ci
   ```

3. If `.env` is missing, copy `.env.example` to `.env`. In PowerShell, run `if (!(Test-Path .env)) { Copy-Item .env.example .env }`. On macOS or Linux, run `cp -n .env.example .env`.
4. Set `MONGO_URI` in your local `.env` to the team's Atlas connection string. Use a database user with access to `devcraft_debug_arena` and an IP on the Atlas access list. Percent-encode special characters in the username or password. Keep credentials in your local environment.
5. For a self-contained demo, use `npm run demo:local` from the backend repository. The demo starts a disposable local MongoDB replica set and reads its seeded data there. The smoke check is `npm run demo:local -- --smoke`.

| Variable | Local value | Purpose |
| --- | --- | --- |
| `PORT` | `5003` | HTTP listener port |
| `MONGO_URI` | Your Atlas connection string | Required for server startup. Mongoose selects `devcraft_debug_arena` explicitly. |
| `NODE_ENV` | `development` | Accepts `development`, `test`, `staging`, `production` |
| `FRONTEND_URL` | `http://localhost:5173` | Browser origin permitted by CORS |
| `RATE_LIMIT_PER_MINUTE` | `120` | Shared 60-second quota per client IP, starting with its first request. |
| `LEADERBOARD_TIMEZONE` | `Asia/Colombo` | Timezone for the daily publication schedule. |
| `LEADERBOARD_PUBLISH_HOUR`, `LEADERBOARD_PUBLISH_MINUTE` | `0`, `0` | Local time of the publication slot. |

## Challenge management

Curators can create versioned challenge drafts, manage private behavioral test suites and retire published content. Learner catalog reads expose only current public content. Publication requires a trusted evaluator certificate; when `CERTIFICATION_URL` is configured, publication verifies drafts against that remote trust endpoint (otherwise returning 503). The optional frontend import command defaults to a draft preview. [Challenge management API and import guide](docs/CHALLENGE_MANAGEMENT_API.md)

## Arena, XP, leaderboards, and real-time API

Learners can start timed 3-heart debugging sessions, submit code fixes for Docker container evaluation (`--network=none`, `--read-only`, `--cap-drop=ALL`, `<= 3000 ms`, `<= 128 MB`), earn XP bounties and distinct-solve badges, query MongoDB snapshots for global, daily, weekly, monthly and badge leaderboards, and receive real-time session updates over Socket.IO 4.x. Build the evaluator container image with `docker build -f Dockerfile.evaluator -t devcraft-arena-evaluator:latest .` on a Docker-capable Linux runner. If Docker is unavailable, submissions fail safely as `infra_error` without executing untrusted code on the host. External services (`workspace`, `dojo`) can post idempotent XP events and Dojo 7-day streak bonuses. See [Arena and Leaderboard API](docs/ARENA_AND_LEADERBOARD_API.md), [Evaluator Security](docs/EVALUATOR_SECURITY.md), and the [SRS Compliance Matrix](docs/SRS_COMPLIANCE_MATRIX.md).

A new leaderboard snapshot is scheduled every 24 hours at midnight `Asia/Colombo` by default. Daily, weekly, and monthly ranking periods use UTC calendar boundaries, with weeks starting Monday. Personal XP, badges and session results update immediately. The leaderboard shows the published snapshot and its timestamps. [API details](docs/ARENA_AND_LEADERBOARD_API.md)

## Identity and authorization

Central identity supplies values for the following settings. Local development may leave the entire block blank to work on health or infrastructure. In that case identity-protected requests return 503. Production requires a complete verifier and at least one enabled access mapping at startup.

| Setting | Contract |
| --- | --- |
| `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_JWKS_URL` | Exact issuer, expected API audience and trusted HTTPS public signing-key endpoint. |
| `AUTH_ALGORITHMS` | Explicit comma-separated asymmetric signing algorithms supported by the adapter. |
| `AUTH_ROLES_CLAIM`, `AUTH_SCOPES_CLAIM` | Literal claim names (including URI namespaces) or dotted nested paths. Values may be string arrays or space-delimited strings. |
| `AUTH_LEARNER_ROLES`, `AUTH_CURATOR_ROLES`, `AUTH_SERVICE_ROLES` | Comma-separated aliases from the central issuer. One matching alias enables evaluation of that policy. Map central administrator aliases to curator where authorized. An empty role list disables the corresponding policy. |
| `AUTH_LEARNER_SCOPES`, `AUTH_CURATOR_SCOPES`, `AUTH_SERVICE_SCOPES` | Every configured scope for that policy is required. The service policy requires a nonempty scope list. Each route can require additional scopes. |

`GET /api/auth/me` verifies the bearer token and returns the authenticated external `subject` and local `access` classes. The verifier requires a nonblank subject, valid signature, issuer, audience, issued-at time and expiry, with a maximum 24-hour lifespan. Remote keys are cached for ten minutes. An unknown key ID can trigger a refresh after a 30-second cooldown; coordinate key overlap with central identity. Invalid tokens receive 401, insufficient access receives 403, and an unavailable required signing-key service receives 503. [JOSE remote signing keys](https://github.com/panva/jose/blob/main/docs/jwks/remote/functions/createRemoteJWKSet.md)

## Rate limits

API requests share MongoDB counters keyed by the direct peer IP. An atomic update increments or resets the 60-second window. The TTL index removes expired counters. Excess requests receive HTTP 429 with `Retry-After`. Counter-store failures return HTTP 503. Health probes and CORS preflights bypass this limit. Express proxy trust is disabled, so traffic through a common proxy can share one counter.

## Verify Atlas connectivity

Run `npm run db:check` from the repository root. It uses the same connection settings as the server, checks the selected database name, sends a read-only `ping`, prints the verified database name, and disconnects. A failed check exits with a nonzero status. A successful ping verifies connectivity without exercising collection permissions.

## Run the backend

```sh
npm run dev
```

The development server watches for source changes. Restart it after editing `.env`. Startup verifies MongoDB connectivity and initializes application storage before opening HTTP. Shutdown closes the realtime gateway, drains HTTP with a five-second connection cutoff, and releases Mongoose.

To type-check, compile, and run the compiled server, use the following commands. Type-checking and compilation work without a `.env` file or an Atlas connection.

```sh
npm run typecheck
npm test
npm run build
npm start
```

## Health check

Open `http://localhost:5003/api/health` or send `GET /api/health`. A running API returns HTTP 200 with the following JSON.

```json
{ "status": "ok" }
```

This endpoint checks that the HTTP service is responding. Unknown routes return HTTP 404 with a JSON error.

`GET /api/health/ready` pings the selected MongoDB database with a three-second timeout. It returns HTTP 200 with `{"status":"ready"}` on success or HTTP 503 with `{"status":"unavailable"}` on failure. Liveness remains available through dependency outages.

The automated tests use loopback HTTP servers, ephemeral signing keys and disposable MongoDB replica sets. They use the cached MongoDB binary when available and require no Atlas test records or provider credentials. [Verification status](docs/IMPLEMENTATION_STATUS.md)

## Source layout

```text
src/
  app.ts                 Express app and middleware registration
  server.ts              Database startup, HTTP/Socket.IO listener, and shutdown
  lifecycle.ts           Bounded HTTP/Socket.IO drain and dependency cleanup
  arena/
    models.ts            DebugSession and DebugAttempt schemas and indexes
    service.ts           Session lifecycle, deadlines, hearts, surrender, settlement
    routes.ts            Learner arena session and attempt endpoints
  challenges/
    catalog.ts           Versioned draft, suite, publication, and catalog service
    certification.ts     Content and suite cryptographic binding
    models.ts            Challenge, revision, and private suite schemas
    routes.ts            Curator and learner catalog endpoints
    validation.ts        Strict manifest, path, tier, and suite limits
  config/
    database.ts          Mongoose connection and database selection
    env.ts               Environment loading and validation
    identity.ts          External token contract and access mappings
  jobs/
    scheduler.ts         Daily snapshot publication, weekly finalization, and optional retention
  evaluator/
    types.ts             CodeEvaluator and EvaluationResult contracts
    docker-evaluator.ts  Hardened Docker container supervisor and host judge orchestrator
    judge-worker.ts      Trusted host worker running hidden Jest-style test assertions
    learner-runner.mjs   Zero-dependency container-side learner VM runner
    worker.ts            Legacy dev-only child-process worker
    sandbox.ts           Legacy dev-only child-process supervisor (`isolated-process-dev` opt-in)
    certification-provider.ts  Remote certification lookup and evaluator-backed certification
  integrations/
    central-roster.ts    Central USER roster batch sync adapter
    xp-producers.ts      Guided Workspace & Theory Dojo XP ingestion adapters
    mentorship-rewards.ts Weekly leaderboard entitlement & Mentorship webhook adapter
  leaderboard/
    models.ts            Publication, ranked entry, lease, and weekly snapshot schemas
    periods.ts           UTC ranking periods and configured publication schedule
    service.ts           Snapshot publication, competition ranks, and weekly rewards
    routes.ts            Public leaderboard, snapshot, rebuild, and mentorship reward endpoints
  middleware/
    errors.ts            JSON error and 404 handlers
    identity.ts          JWT authentication and role/scope authorization
    rate-limit.ts        MongoDB-backed HTTP admission control
  progression/
    models.ts            LearnerProfile, ChallengeSolve, XPEvent, BadgeGrant, OutboxEvent
    service.ts           Append-only XP ledger, idempotency, badges, and streaks
    routes.ts            Learner progress, Workspace/Dojo XP ingestion, corrections, roster sync
  realtime/
    gateway.ts           Authenticated Socket.IO 4.x session rooms and expiry enforcement
  retention/
    service.ts           14d/30d/730d data retention compaction and GDPR erasure
    routes.ts            Internal retention and privacy erasure endpoints
  routes/
    health.ts            Liveness and dependency readiness endpoints
  scripts/
    check-database.ts    Standalone Atlas verification
```

Operational helpers outside `src/`:
- `Dockerfile`, `compose.yaml`, `docs/DEPLOYMENT.md` — Node 24 containerization, evaluator image and Atlas deployment
- `scripts/benchmark-d14.mjs` (`npm run benchmark:d14`) — D14 throughput, top-100 read latency, Socket.IO fan-out, and availability harness
