# Proposed SRS amendment for Module 03

**Status** — Draft for team and supervisor approval. The approved SRS remains the baseline until this amendment is accepted.

## Proposed requirements

| SRS reference | Proposed wording |
| --- | --- |
| D09 application storage | Module 03 shall use MongoDB Atlas as its sole application database. Require a replica set that supports multi-document transactions. Remove Redis 7, ioredis and Upstash from installation, development and deployment requirements. |
| D06 / DEV-FR-F03-005 / DEV-NFR-PERF-005 ranking freshness | Publish the global, daily, weekly, monthly and badge leaderboards once per configured local calendar day. The default publication slot is 00:00 Asia/Colombo. The timezone, hour and minute are configurable. The daily, weekly and monthly score windows use UTC calendar boundaries. Weeks start on Monday. |
| D06 publication and recovery | Use a MongoDB lease, a unique schedule key and a transaction to publish all boards together. On restart, process the most recent due slot. After a failed publication, keep serving the last successful snapshot with its cutoff and publication timestamp. The API also supplies the next scheduled time. |
| D08 and D13 learner progress | Apply committed personal XP, badges and debugging results immediately. Preserve authorized Socket.IO session events. Emit a leaderboard publication notification after the snapshot commits. |
| D09 request limits | Use a shared atomic MongoDB counter per client address with a 60-second window. Return HTTP 429 with Retry-After above the configured limit and fail closed with HTTP 503 when the counter store is unavailable. Use a TTL index for expired counter cleanup. |
| D06 Mentorship rewards | Keep finalized weekly reward snapshots separately versioned. The normal weekly freeze is 24 hours after the UTC week ends. Retries for the same week and version use the same idempotency key. Daily leaderboard publications do not issue rewards. The receiving service applies the key and reconciles corrected versions. |
| D10 and D11 runtime | Retain the secure Linux Docker evaluator and Socket.IO. The release topology uses one API instance for in-process event delivery. |

## MongoDB collections and acceptance evidence

- **leaderboard_publications** stores the schedule key, generation, cutoff, publication time and eligible population. Index the unique publication ID, the partial unique schedule key for building or published manifests, status and generation, and status and cutoff.
- **leaderboard_snapshot_entries** stores one ranked row per learner, period and publication. Index publication, period, rank and learner for ordering. Enforce uniqueness on publication, period and learner. Index the learner ID for erasure.
- **scheduler_locks** stores the owner, expiry and last successful schedule key under a unique lock key. **rate_limit_counters** uses a unique counter key and a TTL index on expiry. **weekly_snapshots** retains the unique week and version pair and supports finalized lookup and erasure.
- **Acceptance** requires local replica-set tests for stable rankings, live progression, competition ranks, period boundaries, restart recovery, rollback and concurrent publication. Run the disposable demo smoke check and the backend and frontend build checks.

## Release evidence pending

Retain D14 targets for the 10,000-learner workload, including a top-100 read at 50 ms or less, a session commit-to-client broadcast at 100 ms or less, and 99.5% availability. Measure indexed MongoDB reads, end-to-end API latency, snapshot transaction duration and recovery on isolated staging Atlas. Run the real Docker isolation checks and exercise the central identity, roster, certification and Mentorship services. Local automated results do not establish production performance or availability.