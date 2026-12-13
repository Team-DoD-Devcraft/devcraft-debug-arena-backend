# DevCraft Debug Arena Backend

The Module 03 service uses Node.js 24, Express 4, TypeScript and Mongoose. MongoDB Atlas is the permanent data store. Redis 7 supplies shared API rate limits. The React frontend lives in a separate repository. [Owner-approved architecture decisions](docs/APPROVED_ARCHITECTURE_DECISIONS.md)

## Local setup

1. Select Node.js 24.x and npm. The repository declares the major in `.nvmrc`. Run the following commands from the backend repository root.
2. Install the dependencies from the lockfile.

   ```sh
   npm ci
   ```

3. If `.env` is missing, copy `.env.example` to `.env`. In PowerShell, run `if (!(Test-Path .env)) { Copy-Item .env.example .env }`. On macOS or Linux, run `cp -n .env.example .env`.
4. Set `MONGO_URI` in your local `.env` to the team's Atlas connection string. Use a database user with access to `devcraft_debug_arena` and an IP on the Atlas access list. Percent-encode special characters in the username or password. Keep credentials in your local environment.
5. Add `REDIS_URL` from the example to an existing local environment. With Docker Compose available, run `docker compose up -d --wait redis` to start development Redis on loopback. Run `docker compose down` to stop it. Production requires a private TLS Redis endpoint from the deployment owner.

| Variable | Local value | Purpose |
| --- | --- | --- |
| `PORT` | `5003` | HTTP listener port |
| `MONGO_URI` | Your Atlas connection string | Required for server startup. Mongoose selects `devcraft_debug_arena` explicitly. |
| `NODE_ENV` | `development` | Accepts `development`, `test`, or `production` |
| `FRONTEND_URL` | `http://localhost:5173` | Browser origin permitted by CORS |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Development Compose service. Use a provider-issued `rediss://` URL with scoped access in production. |
| `RATE_LIMIT_PER_MINUTE` | `120` | Shared fixed-window quota per client IP, starting with its first request. |

## Challenge management

Curators can create versioned challenge drafts, manage private behavioral test suites and retire published content. Learner catalog reads expose only current public content. Publication requires a trusted evaluator certificate; when `CERTIFICATION_URL` is configured, publication verifies drafts against that remote trust endpoint (otherwise returning 503). The optional frontend import command defaults to a draft preview. [Challenge management API and import guide](docs/CHALLENGE_MANAGEMENT_API.md)

## Arena, XP, leaderboards, and real-time API

Learners can start timed 3-heart debugging sessions, submit code fixes for Docker container evaluation (`--network=none`, `--read-only`, `--cap-drop=ALL`, `<= 3000 ms`, `<= 128 MB`), earn XP bounties and distinct-solve badges, query Redis-backed global/daily/weekly/monthly/badge leaderboards, and receive real-time session updates over Socket.IO 4.x. Build the evaluator container image with `docker build -f Dockerfile.evaluator -t devcraft-arena-evaluator:latest .` (requires Docker Desktop + WSL2 on Windows 11). If Docker is unavailable, submissions fail safely as `infra_error` without executing untrusted code on the host. External services (`workspace`, `dojo`) can post idempotent XP events and Dojo 7-day streak bonuses. See [Arena and Leaderboard API](docs/ARENA_AND_LEADERBOARD_API.md), [Evaluator Security](docs/EVALUATOR_SECURITY.md), and the [SRS Compliance Matrix](docs/SRS_COMPLIANCE_MATRIX.md).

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

API requests share counters in Redis across backend replicas. One Lua operation increments a namespaced counter, sets its 60-second expiry on creation, and reads the retry interval. Excess requests receive 429 with `Retry-After`; unavailable Redis returns 503. Health probes remain reachable during Redis outages. Browser CORS preflights are handled by CORS middleware. The API uses the direct peer IP with Express proxy trust disabled. If deployed behind a gateway, the gateway shares a bucket until trusted proxy addresses and forwarding behavior are configured for that deployment. [Redis counter pattern](https://redis.io/docs/latest/commands/incr/)

## Verify Atlas connectivity

Run `npm run db:check` from the repository root. It uses the same connection settings as the server, checks the selected database name, sends a read-only `ping`, prints the verified database name, and disconnects. A failed check exits with a nonzero status. A successful ping verifies connectivity without exercising collection permissions.

## Run the backend

```sh
npm run dev
```

The development server watches for source changes. Restart it after editing `.env`. Startup waits for a successful MongoDB ping before opening HTTP. Redis connects in the background and retries after disconnects. Ctrl+C or SIGTERM drains active HTTP requests for up to five seconds and closes Redis and Mongoose.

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

`GET /api/health/ready` checks the selected MongoDB database with a three-second ping and Redis with a two-second command timeout in parallel. It returns HTTP 200 with `{"status":"ready"}` when both pass, or HTTP 503 with `{"status":"unavailable"}` when either fails. The HTTP process remains live through dependency outages. The standalone `db:check` remains MongoDB-only.

The automated tests start loopback HTTP servers, generate ephemeral signing keys, emulate Redis commands and Lua, and mock MongoDB health probes. Challenge persistence tests use a disposable local replica set with a cached MongoDB test binary. They require no provider credentials or Atlas test records.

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
    redis.ts             Redis connection, ping, rate-limit Lua, and ZSET store
  jobs/
    scheduler.ts         Background outbox reconciliation, weekly snapshot, and opt-in retention loops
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
    models.ts            Versioned WeeklySnapshot schema
    periods.ts           UTC day, Monday-to-Monday week, and month helpers
    service.ts           Redis ZSET rankings, ties, stale fallback, weekly snapshots
    routes.ts            Public leaderboard, snapshot, rebuild, and mentorship reward endpoints
  middleware/
    errors.ts            JSON error and 404 handlers
    identity.ts          JWT authentication and role/scope authorization
    rate-limit.ts        Redis-backed HTTP admission control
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
- `Dockerfile`, `compose.yaml`, `docs/DEPLOYMENT.md` — production Node 24 containerization and TLS Redis setup
- `scripts/benchmark-d14.mjs` (`npm run benchmark:d14`) — D14 throughput, top-100 read latency, Socket.IO fan-out, and availability harness
