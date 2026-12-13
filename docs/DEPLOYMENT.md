# Deployment & Infrastructure Guide (`Task C`, `D09`, `D11`)

## 1. Environment Separation Matrix

| Environment | `NODE_ENV` | Command | Database | Redis | Evaluator | Central Auth |
|---|---|---|---|---|---|---|
| **Local Demo** | `development` (refuses `staging`/`production`) | `npm run demo:local` | Disposable `MongoMemoryReplSet` | `ioredis-mock` | `IsolatedProcessEvaluator` (seeded fixtures only) | Ephemeral ES256 JWKS |
| **Development** | `development` | `npm run dev` | MongoDB Atlas (`devcraft_debug_arena`) | `redis://127.0.0.1:6379` | `docker` (or `isolated-process-dev` opt-in) | Optional (returns 503 if blank) |
| **Staging** | `staging` | `npm run build && npm start` | MongoDB Atlas (`devcraft_debug_arena`) | `rediss://...` TLS required | `EVALUATOR_MODE=docker` enforced | Required (HTTPS JWKS) |
| **Production** | `production` | `npm run build && npm start` | MongoDB Atlas (`devcraft_debug_arena`) | `rediss://...` TLS required | `EVALUATOR_MODE=docker` enforced | Required (HTTPS JWKS) |

## 2. Build & Start Commands

### Backend (`devcraft-debug-arena-backend`)
```sh
npm ci
npm run typecheck
npm run build
npm start
```
Or via container (`Dockerfile`):
```sh
docker build -t devcraft-arena-api:latest .
docker build -f Dockerfile.evaluator -t devcraft-arena-evaluator:latest .
```

### Frontend (`devcraft`)
```sh
npm ci
npx tsc --noEmit
npm run lint
npm run build
```
Set `VITE_ARENA_API_URL=https://api.devcraft.example` before `npm run build` so REST calls and Socket.IO target the deployed backend.

## 3. Managed MongoDB Atlas & Redis TLS Setup

### MongoDB Atlas
- Target database: `devcraft_debug_arena` (selected explicitly in `src/config/database.ts`).
- Ensure replica set URI (`mongodb+srv://...`) is configured in `MONGO_URI` with IP allowlist and least-privilege DB user.
- Verify read-only connectivity without mutating records: `npm run db:check`.

### Managed Redis 7 (TLS)
1. Provision a Redis `7.x` instance with TLS enabled (for example Upstash, Redis Cloud, AWS ElastiCache with in-transit encryption, or Azure Cache for Redis).
2. Copy the `rediss://` connection string (not `redis://`) into `REDIS_URL`.
3. Keep `REDIS_TLS_REJECT_UNAUTHORIZED=true` (default in `src/config/redis.ts`, enforces `TLSv1.2+`).
4. Verify `/api/health/ready` returns `200 {"status":"ready"}` (checks MongoDB 3s ping + Redis 2s ping in parallel).

## 4. Production Evaluator & Reverse Proxy Requirements

- **Evaluator Host**: Linux host with Docker daemon running `devcraft-arena-evaluator:latest`. `DockerEvaluator` launches ephemeral containers with `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--memory=128m`, `--cpus=0.5`, `--pids-limit=64`, and non-root UID `65534`. Never mount `/var/run/docker.sock` inside untrusted containers.
- **Socket.IO & CORS**: Set `FRONTEND_URL` to the exact HTTPS frontend origin. Configure your reverse proxy (Nginx/ALB/Cloudflare) to forward WebSocket `Upgrade` and `Connection` headers on `/socket.io/*` with sticky sessions if running multiple API replicas.
- **Health Endpoints**:
  - `GET /api/health` -> `200 {"status":"ok"}` (liveness, exempt from rate limiting).
  - `GET /api/health/ready` -> `200 {"status":"ready"}` or `503 {"status":"unavailable"}`.
- **Templates**: Use [.env.example](../.env.example), [.env.staging.example](../.env.staging.example), and [.env.production.example](../.env.production.example). Never commit `.env` files.
