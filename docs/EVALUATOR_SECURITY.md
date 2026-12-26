# Evaluator Isolation & Security Architecture (`D10`, `DEV-NFR-PERF-003`)

## Two-Boundary Execution Model

1. **Trusted Host Boundary (`src/evaluator/docker-evaluator.ts`, `src/evaluator/judge-worker.ts`)**:
   - Transpiles learner `.js`, `.jsx`, `.json`, and `.css` files with TypeScript without executing them.
   - Retains all hidden `ChallengeTestCase` scripts, `referenceFixDigest`, environment secrets, database URIs, and Redis credentials strictly on the host.
   - Runs hidden assertions inside a dedicated host `worker_threads` judge (`judge-worker.ts`) that sends JSON-RPC invocations (`observe`, `inspect`, `module`) to the container over `stdin`/`stdout` and receives only JSON-serialized primitive/data responses.
   - Enforces a hard **3,000 ms** wall-clock cutoff and **64 KiB** output ceiling across the entire run, forcibly removing the container (`docker rm -f`) on timeout or output overflow.

2. **Untrusted Container Boundary (`Dockerfile.evaluator`, `src/evaluator/learner-runner.mjs`)**:
   - Base image `node:24-alpine` containing **only** `learner-runner.mjs` (zero `node_modules`, zero `.env`, zero hidden tests).
   - Launched with hardened Docker flags:
     - `--rm --init` (ephemeral destruction + zombie reaping)
     - `--network=none` (no outbound/inbound network)
     - `--read-only` (immutable root filesystem)
     - `--cap-drop=ALL` and `--security-opt=no-new-privileges:true`
     - `--user=65534:65534` (`nobody`, non-root)
     - `--memory=128m --memory-swap=128m` (128 MB hard RAM ceiling, zero swap)
     - `--cpus=0.5` and `--pids-limit=32`
     - `--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m`
     - No host `-v` mounts, no Docker socket, no environment secrets (`-e NODE_NO_WARNINGS=1` only).
   - Inside the container, learner code runs inside `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })` with `--disallow-code-generation-from-strings` and `--max-old-space-size=96`.

## Fail-Closed Policy

- `EVALUATOR_MODE` defaults to `docker` and **never** silently falls back to host execution when Docker is missing, the daemon is stopped, or the image is absent — submissions safely settle as `infra_error` without deducting learner hearts.
- The public arena server requires Docker in every environment. It resolves the configured image at startup and passes the certified image ID to Docker with `--pull=never`. A missing pinned image or mismatched revision fails closed.

## Windows 11 / WSL2 Setup

1. Install WSL2 from an elevated PowerShell terminal and reboot:
   ```powershell
   wsl --install
   ```
2. Install **Docker Desktop for Windows** with the **WSL 2 backend** enabled, then start Docker Desktop and verify Linux containers are active:
   ```powershell
   docker info --format '{{.OSType}} {{.ServerVersion}}'
   ```
3. Build the pinned learner evaluator image from the backend repository root:
   ```powershell
   docker build -f Dockerfile.evaluator -t devcraft-arena-evaluator:latest .
   ```
   Or using Docker Compose:
   ```powershell
   docker compose --profile evaluator build evaluator
   ```

## Production Deployment Requirements

- Dedicated Linux container host (or microVM/sandbox worker pool) with `EVALUATOR_MODE=docker` and a pinned `EVALUATOR_IMAGE`.
- Disable Docker socket mounting into the API container if running the API itself in a container; use a dedicated sandbox dispatcher daemon or isolated worker host so the API cannot manage arbitrary host containers.
- Run live container security tests (network block, read-only rootfs, 128 MB OOM kill, fork-bomb `--pids-limit`, and 3,000 ms wall cutoff) on the target Linux/WSL2 host before release (`D14`).
