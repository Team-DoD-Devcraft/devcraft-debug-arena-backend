# Debug Arena, XP, Leaderboard & Real-Time API

All paths below are relative to `/api/v1` unless noted. Requests require a central bearer JWT unless specified (`GET /api/health` and `GET /api/health/ready` remain unauthenticated).

## Arena Sessions & Attempts (`D01`, `D02`, `D03`, `D10`)

Requires `learner` or `curator` access. All session reads and mutations enforce strict owner-only access (`principal.subject === session.userId`).

| Method and path | Request | Success |
|---|---|---|
| POST `/arena/sessions` | `{challengeSlug}` (or `{slug}`) | 201 with session (`id`, `status`, `livesRemaining: 3`, `deadlineAt`, `serverTime`, `stateVersion: 1`) and public `challenge` content |
| GET `/arena/sessions` | Optional `limit` (1–100) | 200 with `{items}` (learner's session history) |
| GET `/arena/sessions/active` | — | 200 with active/pending session and `attempts`, or 404 if none |
| GET `/arena/sessions/:sessionId` | Session ObjectId | 200 with session, `serverTime`, and `attempts` |
| POST `/arena/sessions/:sessionId/attempts` | `{files: [{path, content}]}` or `{code}` + optional `Idempotency-Key` header | 201 (or 200 on idempotent replay) with `{session, attempt, xpAward?, serverTime}` |
| POST `/arena/sessions/:sessionId/surrender` | — | 200 with `{status: "surrendered", xpAwarded: 0, ...}` |

### Session & Scoring Rules

- **One active session per learner**: Enforced with a partial unique index on `debug_sessions` (`status in ["active", "pending_evaluation"]`).
- **One pending submission per session**: Starting a session or surrendering while `status === "pending_evaluation"` returns `409`.
- **Deadline admission**: Submissions are admitted only when `receivedAt < deadlineAt`. Remaining seconds are floored at receipt (`Math.floor((deadlineAt - receivedAt) / 1000)`). A submission received 1 ms before the deadline qualifies with `0` time bonus; a submission at or after the deadline fails with `409`.
- **Isolated evaluation**: Candidate code is transpiled and executed in a disposable child process (`--max-old-space-size=128`, 3,000 ms hard timeout, stripped environment, isolated VM context). Hidden tests run in a separate trusted judge scope.
- **Hearts & precedence**: Starts at 3 hearts. Learner assertion, compile, and resource-limit failures deduct 1 heart (`3 -> 2 -> 1 -> 0` ends as `no_lives` with `0` XP). Infrastructure faults (`infra_error`) preserve hearts. On a late failure, `no_lives` takes precedence over `expired`. A timely passing submission settled after `deadlineAt` still wins.
- **Bounty formula**: `earnedXP = baseXP + (2 * receiptRemainingSeconds) + (50 * receiptLivesRemaining)`.

## Learner Progression, XP Ledger & Badges (`D01`, `D05`, `D08`)

| Method and path | Access | Request / Purpose |
|---|---|---|
| GET `/arena/me/progress` | `learner`, `curator` | Total XP, Arena XP, daily/weekly/monthly UTC XP, distinct solves, active badges, streak milestones |
| GET `/arena/me/xp` | `learner`, `curator` | Append-only XP event ledger history for the authenticated learner |
| GET `/arena/me/badges` | `learner`, `curator` | Earned and catalog badges (`first-fix` at 1, `five-fixes` at 5, `ten-fixes` at 10 distinct solves) |
| POST `/xp/events` | `service` (`xp:write` scope) | External Workspace (`workspace`) and Dojo (`dojo`, `dojo_streak_bonus`) XP ingestion. Deduplicates on `(producer, sourceEventId)`, rejects conflicting replays with `409`, and grants `50` XP once per 7-day Dojo streak milestone. |
| POST `/xp/workspace/events` | `service` (`xp:write` scope) | Dedicated Guided Workspace XP ingestion endpoint (same deduplication and ledger guarantees as `/xp/events`). |
| POST `/xp/dojo/events` | `service` (`xp:write` scope) | Dedicated Theory Dojo XP ingestion endpoint including 7-day streak bonus handling. |
| POST `/admin/xp/corrections` | `curator` | Records a linked compensating `correction` event, recomputes totals/badges, and triggers weekly snapshot versioning if applicable |
| PUT `/internal/roster/:userId` | `curator` or `service` (`roster:write`) | Upserts central `USER` public display fields and `eligible` status |
| POST `/internal/roster/batch` | `curator` or `service` (`roster:write`) | Batch synchronization of central `USER` roster entries and eligibility flags |

## Leaderboards & Weekly Snapshots (`D05`, `D06`, `D09`)

| Method and path | Access | Purpose |
|---|---|---|
| GET `/leaderboards/:period` | `learner`, `curator`, `service` | `period` in `global \| daily \| weekly \| monthly \| badges`. Optional `limit` (1–100). Returns competition ranks (`1, 1, 3`), stable `userId` ties, `you` across full eligible population, and `stale` flag during ≤60 s Redis outages. |
| GET `/leaderboards/weekly/snapshots/:weekKey` | `learner`, `curator`, `service` | `weekKey` is Monday `YYYY-MM-DD` (UTC). Optional `?version=N`. Returns finalized snapshot (auto-finalizing after 24h freeze window) or provisional preview. |
| POST `/internal/leaderboards/weekly/:weekKey/finalize` | `curator` or `service` (`leaderboard:write`) | Finalizes or reissues a versioned weekly snapshot (`top_10`, `top_25`, `participant`, `none` tiers) |
| POST `/internal/leaderboards/rebuild` | `curator` or `service` (`leaderboard:write`) | Rebuilds Redis ZSET generations from MongoDB ledger and drains pending outbox events |
| GET `/internal/mentorship/weekly-rewards/:weekKey` | `curator` or `service` (`leaderboard:read`) | Returns mentorship reward entitlements computed from a finalized weekly snapshot (`top_10` -> 20% discount, `top_25` -> 10% discount) |

## Socket.IO Real-Time Events (`D07`, `D13`)

- Connect with `auth: { token: "<JWT>" }` or `Authorization: Bearer <JWT>`.
- Sockets automatically disconnect when the JWT `exp` timestamp is reached.
- Emit `session:join` with `{ sessionId }` (owner-only; foreign joins return `{ ok: false, error: "Forbidden" }`).
- Server emits committed events to `session:<sessionId>` with `{ eventId, sessionId, version, serverTime, ... }`:
  - `attempt.evaluated`
  - `diagnostics.available`
  - `session.updated`
  - `xp.awarded`

## Retention & Privacy (`D12`)

Requires `curator` or `service` (`privacy:write` scope):

- `POST /internal/retention/run`: Purges diagnostics after 14 days, raw submission files after 30 days (unless under active appeal), and compacts XP events older than 730 days into `openingBalanceXP`.
- `POST /internal/privacy/erase/:userId`: Strips PII, removes learner from leaderboards, anonymizes audit records, and stores an erasure tombstone.
- `POST /internal/privacy/reapply-erasures`: Reapplies recorded erasure tombstones after backup restoration.

Set `ENABLE_RETENTION_SCHEDULER=true` to run automatic hourly retention passes in the background (disabled by default to protect shared development databases). Outbox reconciliation and frozen-week snapshot finalization run automatically in `BackgroundScheduler`.
