# DevCraft Cross-Module Integration Contracts

All server-to-server endpoints require a central JWT carrying the `service` role and explicit scopes configured via `AUTH_SERVICE_ROLES` and `AUTH_SERVICE_SCOPES`.

## 1. Central Authentication (JWT / JWKS)

- **Backend verifier**: `src/config/identity.ts` + `src/middleware/identity.ts` + `src/realtime/gateway.ts`.
- **Required claims**: `sub` (non-empty stable user ID), `iss` (`AUTH_ISSUER`), `aud` (`AUTH_AUDIENCE`), `iat`, `exp` (max lifetime `<= 24h`), roles (`AUTH_ROLES_CLAIM`), scopes (`AUTH_SCOPES_CLAIM`).
- **Signing**: Asymmetric only (`RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA/Ed25519`) fetched via HTTPS `AUTH_JWKS_URL`.
- **Frontend handoff**: Central Auth sets `devcraft_access_token` in `sessionStorage` via `setArenaAccessToken(token, true)` and clears it via `clearStoredUser()` / `setArenaAccessToken(null)`. `localStorage.devcraft_user` is strictly display metadata and never grants API authorization.

## 2. Guided Workspace XP Ingestion

- **Endpoint**: `POST /api/v1/xp/workspace/events` (or `POST /api/v1/xp/events`)
- **Required scopes**: `internal` (from `AUTH_SERVICE_SCOPES`) + `xp:write` + `xp:workspace`
- **Payload**:
  ```json
  {
    "userId": "user-123",
    "producer": "workspace",
    "sourceType": "workspace",
    "sourceEventId": "ws-evt-unique-id",
    "amount": 120,
    "awardedAt": "2026-12-13T10:00:00.000Z"
  }
  ```
- **Guarantees**: Deduplicates on `(producer, sourceEventId)` (`201` created, `200` duplicate replay, `409` conflicting payload).

## 3. Theory Dojo XP & Streak Bonus Ingestion

- **Endpoint**: `POST /api/v1/xp/dojo/events`
- **Required scopes**: `internal` + `xp:write` + `xp:dojo`
- **Payload (`sourceType: "dojo"` or `"dojo_streak_bonus"`)**:
  - For 7-day verified streak bonuses, pass `"sourceType": "dojo_streak_bonus"`, `"streakDays": 7` (multiple of 7), `"amount": 50`. Awarded once per milestone per learner.

## 4. Launchpad (Total XP & Rank Read)

- **Endpoints** (learner JWT):
  - `GET /api/v1/arena/me/progress` -> `{ totalXp, arenaXp, dailyXp, weeklyXp, monthlyXp, solved, solvedSlugs, activeBadgeCount, streakMilestones }` (updates immediately on every XP award)
  - `GET /api/v1/leaderboards/global?limit=10` -> `{ items, you: { rank, xp }, totalEligible, lastUpdatedAt, nextUpdateAt, cutoffAt, scheduleTimezone, updateIntervalHours, stale, asOf }` (reads latest 24-hour published snapshot)

## 5. Mentorship Weekly Standings & Reward Eligibility

- **Pull endpoint**: `GET /api/v1/internal/mentorship/weekly-rewards/:weekKey` (`curator` or `service` with `rewards:read` / `leaderboard:read` / `leaderboard:write`)
  - Returns finalized weekly standings (`weekly_snapshots`) with `top_10` -> `20%` discount, `top_25` -> `10%` discount, `participant`/`none` -> `0%`. Daily leaderboard publications do not create new reward entitlements for the same finalized week and version.
- **Push webhook** (`MENTORSHIP_REWARD_WEBHOOK_URL`): `MentorshipRewardAdapter.publishToMentorship()` sends an `Idempotency-Key` for the finalized week and version. The receiving Mentorship service must honor that key so retries do not issue the same reward twice.

## 6. Central `USER` Roster Synchronization

- **Single upsert**: `PUT /api/v1/internal/roster/:userId`
- **Batch sync**: `POST /api/v1/internal/roster/batch`
- **Required role/scope**: `curator` or `service` with `roster:write`
- **Payload**:
  ```json
  {
    "entries": [
      {
        "userId": "user-123",
        "username": "nadia",
        "displayName": "Nadia Patel",
        "profileImage": "https://cdn.example/avatar.png",
        "eligible": true
      }
    ]
  }
  ```
