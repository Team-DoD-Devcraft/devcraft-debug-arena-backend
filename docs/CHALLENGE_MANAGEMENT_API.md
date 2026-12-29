# Debug Arena challenge management

A curator creates a draft, edits its content, and attaches a private Jest suite. Learners see a challenge only after a trusted evaluation certifies that exact draft and publication succeeds. With an empty CERTIFICATION_URL, Docker certifies the nine bundled challenge definitions against their repository-owned private suites and reference files. An explicitly configured remote provider supplies evidence through the existing trust channel.

## Access and persistence

Use the central bearer JWT and authorization mappings described in the [backend README](../README.md). Catalog reads accept learner or curator access. Authoring requires curator access, including administrators mapped to that class. A service role alone has no authoring privileges. The server takes attribution from the signed subject. Identity, publication state, evidence, and timestamps supplied by callers are rejected.

| Collection | Key and relationships | Visibility |
|---|---|---|
| `debug_challenges` | Unique slug, immutable display order through this API, current revision pointer, last allocated revision number, catalog version, last catalog curator and timestamps. Index on display order and slug. | Learners see slug and display order. A null pointer removes the challenge from the catalog. |
| `debug_challenge_revisions` | Unique pair of challenge ID and revision number. Contains draft version, public instructional content, repository, runtime digest, curator, certification evidence, publication time and timestamps. | Learner responses use a field allowlist. Runtime digest, curator, evidence and internal state are private. A once-published revision remains immutable after replacement or retirement. |
| `debug_challenge_test_suites` | Unique revision ID. Embeds cases with unique test IDs, descriptions and private Jest source. Stores suite digest, reference-fix digest, curator, timestamps and a seal applied at publication. | Curator suite endpoints only. Learner queries never join this collection. Reference-fix content is kept outside this API. |

Creation, cloning, suite replacement and publication use MongoDB transactions. Deploy against a replica set with these indexes available. The catalog pointer and revision/suite seals commit together. A failed publication leaves the previous revision current. No seed or publication runs during startup.

## Endpoints

All paths below are relative to `/api/v1`. Supply JSON for writes. IDs are 24-digit hexadecimal MongoDB object IDs.

| Method and path | Request | Success |
|---|---|---|
| GET `/arena/challenges` | Optional `difficulty`, `tech`, `limit` and `cursor` | 200 with `items` and `nextCursor`. Filters match exactly and combine. Default page size 20, range 1–100. |
| GET `/arena/challenges/{slug}` | Current slug | 200 with the public revision, starter files and diagnostics. Reads have no gameplay side effects. |
| POST `/admin/arena/challenges` | `{slug, displayOrder?, content}` | 201 with `slug, id, revisionNumber, draftVersion, catalogVersion`. Starts at revision 1, draft version 1, catalog version 0. |
| POST `/admin/arena/challenges/{slug}/revisions` | `{sourceRevisionId}` belonging to this challenge | 201 with successor identifiers and versions. Copies content and any suite into a new draft with no certification. |
| GET `/admin/arena/revisions/{id}` | Revision ID | 200 with authoring content, versions, curator, `publishedAt` and `isCurrent`. |
| PATCH `/admin/arena/revisions/{id}` | `{draftVersion, content: {changedFields}}` | 200 with `id, draftVersion`. Arrays and the optional guidance object are replaced as units. |
| GET `/admin/arena/revisions/{id}/tests` | Revision ID | 200 with `revisionId, draftVersion, cases, suiteDigest, referenceFixDigest`. An absent suite returns 404. |
| PUT `/admin/arena/revisions/{id}/tests` | `{draftVersion, cases, referenceFixDigest}` | 200 with the updated draft version and suite digest. Replaces the entire private suite. |
| POST `/admin/arena/revisions/{id}/publish` | `{draftVersion, catalogVersion}` | 200 with `id, catalogVersion, publishedAt` upon trusted certification. |
| POST `/admin/arena/revisions/{id}/retire` | `{catalogVersion}` | 200 with `id, catalogVersion, retired: true`. Both the pointer and expected version must match. |

List order is ascending display order, then slug. Pass the opaque continuation token back with the same filters. The last page returns null. Re-fetch curator metadata after a version conflict. Two competing replacements based on one catalog version cannot both succeed.

## Request and response examples

Illustrative create request. Replace the example hash with the digest of the approved runtime image.

```json
{
  "slug": "react-counter-bug",
  "displayOrder": 0,
  "content": {
    "title": "React Counter Bug",
    "technology": "React",
    "difficulty": "Beginner",
    "description": "The counter increments only once.",
    "prompt": "Repair the +2 action.",
    "expectedBehavior": ["0", "2", "4"],
    "starterFiles": [{"path": "Counter.jsx", "content": "export const next = count => count + 1;"}],
    "editablePaths": ["Counter.jsx"],
    "terminalLogs": [],
    "browserLogs": ["Expected 2 after one click; observed 1."],
    "baseXP": 100,
    "timeLimitSeconds": 300,
    "runtimeDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

Example draft response and subsequent patch payload:

```json
{"slug":"react-counter-bug","id":"665000000000000000000001","revisionNumber":1,"draftVersion":1,"catalogVersion":0}
```

```json
{"draftVersion":1,"content":{"prompt":"Make one click add two to the current count."}}
```

Example private suite replacement after the patch. Its test source is stored as text. The example assumes a future judge fixture named `observe`.

```json
{
  "draftVersion": 2,
  "cases": [{"testId":"one-click","description":"A single click adds two","testScript":"test('increments', () => expect(observe()).toBe(2));"}],
  "referenceFixDigest":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

Example list response for a certified revision:

```json
{
  "items":[{
    "slug":"react-counter-bug","displayOrder":0,"revisionId":"665000000000000000000001","revisionNumber":1,
    "title":"React Counter Bug","technology":"React","difficulty":"Beginner",
    "description":"The counter increments only once.","baseXP":100,"timeLimitSeconds":300
  }],
  "nextCursor":null
}
```

Detail adds prompt, expectedBehavior, starterFiles, editablePaths, terminalLogs, browserLogs and optional guidance. Frontend adapters can map slug to the existing challenge ID, technology to tech, and the first file's path/content to the single-file editor for the three legacy fixtures. Base XP is the configured bounty base.

## Validation and certification

- Tier durations are Beginner 300, Intermediate 180 and Advanced 120 seconds. Base XP and display order are nonnegative safe integers. Slugs and test identifiers use lowercase letters, digits and single hyphen separators, up to 80 characters.
- Use canonical relative paths with forward slashes and .js, .jsx, .json or .css extensions. Paths use ASCII letters, digits, underscores, dots and hyphens in segments, up to 240 bytes. Traversal, absolute paths, Windows device names, backslashes, case collisions and file/directory conflicts are rejected.
- Declare 1–32 distinct editable paths present in the manifest. Each file may contain up to 64 KiB of valid UTF-8. The decoded editable total is at most 256 KiB. Read-only context brings the overall manifest ceiling to 64 files and 512 KiB. Empty file contents are allowed.
- Provide both diagnostic arrays. Each holds up to 32 lines of 1,024 bytes. At least one scenario line is required to publish. Expected behavior has 1–32 entries with the same line limit. Title, technology, description and prompt allow 160, 64, 4,096 and 8,192 bytes respectively.
- Optional guidance carries shortProblem, bugLine, practise, hint, checkMessage, insight and tip. Imported samples retain these instructional fields. Guidance is public learner content.
- A private suite holds 1–32 cases with unique IDs. Descriptions are bounded to 1,024 bytes; each test definition to 32 KiB and all definitions together to 256 KiB. Runtime and reference-fix digests use `sha256:` plus 64 lowercase hex digits.
- Curator JSON transport is bounded at 4 MiB to allow JSON escaping and metadata. Decoded content limits are checked independently. The generic Phase 1 parser retains its original limit.
- Certification binds the exact revision ID and draft version, ordered starter paths/content and editable allowlist, ordered suite cases, reference-fix digest and runtime digest. A trusted lookup must confirm the starter failed the intended test and the reference fix passed every case. Edits and suite replacements advance the version and invalidate evidence. A test provider is injected only by automated tests; HTTP clients cannot supply evidence or select a provider.

## Errors

Errors use `{"error":"message"}`. The API avoids echoing request bodies, test definitions, database URIs, driver diagnostics and reference solutions.

| Status | Meaning |
|---|---|
| 400 | Invalid JSON, unsupported request keys, malformed revision ID, cursor or filters. |
| 401 / 403 | Missing or invalid identity / insufficient access. |
| 404 | Resource unavailable. Unknown, unpublished and retired learner slugs use the same response. |
| 409 | Duplicate slug, stale version, immutable revision, stale retirement or mismatched certification. |
| 413 | Transport or content byte limit exceeded. |
| 422 | Invalid content, tier, path, suite, or incomplete publication prerequisites. |
| 429 | Existing Redis rate limit reached. |
| 503 | Required storage, rate limiter, identity service or trusted certification unavailable. |

## Explicit frontend draft import

Run `npm run import:challenge-drafts` for a local, read-only preview. The importer reads literal data from the sibling frontend's TypeScript fixture through its syntax tree. It does not execute the frontend module, use its validation regexes, or send preview requests.

For an intentional import, provide `CHALLENGE_IMPORT_ORIGIN` (HTTPS API origin or loopback HTTP), `CHALLENGE_CURATOR_TOKEN` (central curator bearer token), and `CHALLENGE_RUNTIME_DIGEST` (actual pinned runtime). Run `npm run import:challenge-drafts -- --apply`. Use a development/test API first. The importer forwards the token only to the given origin, refuses redirects, and uses the authenticated draft creation endpoint. Existing slugs are skipped. A run interrupted after one draft can be repeated.

The imported slugs are react-counter-bug (300 s), missing-effect-dependency (180 s), and api-response-handling (180 s). The importer creates no suites or publications. A curator must review the content and provide real behavioral tests and a reference-fix digest.

## Verification

Run `npm run typecheck`, `npm run build`, and `npm test` on Node 24. Catalog integration tests start their own single-member MongoDB 7.0.24 replica set on loopback using mongodb-memory-server-core. Its binary is cached in the ignored .npm-cache/mongodb-binaries directory; a cold test run requires download access or the cached binary. Tests use a generated replica-set URI and never load the application's Atlas configuration.

## Publication review for the nine Atlas drafts

The read-only inventory found all nine existing revisions at draft version 1 and catalog version 0. Each starter, editable path list, suite and reference digest matched the trusted definitions. Each revision needs its runtime digest set. The Docker image ID used in disposable certification was `sha256:bbaaa122bfefaa6522a870a1f3a90e6e970e89efe489acb974bac870387c7118`.

| Challenge slug | Existing revision ID |
| --- | --- |
| react-counter-bug | 6b23f70afc214830a9f5f945 |
| missing-effect-dependency | 6b23f70bfc214830a9f5f948 |
| api-response-handling | 6b23f70cfc214830a9f5f94b |
| rate-limit-window-bug | 6b23f70dfc214830a9f5f94e |
| incorrect-array-filtering | 6b240b74363f63d52226d950 |
| incorrect-loop-condition | 6b240b75363f63d52226d953 |
| async-await-bug | 6b240b76363f63d52226d956 |
| race-condition | 6b240b77363f63d52226d959 |
| incorrect-state-management | 6b240b78363f63d52226d95c |

After review and authorization, use the Atlas-backed arena API with a central access token carrying the configured curator role and scopes. Local student signup issues the student role and `arena:play` scope. The repository's disposable browser test uses an ephemeral test issuer key for its curator. A shared deployment requires an authorized curator from its own identity provider.

1. Verify `docker image inspect --format '{{.Id}}' devcraft-arena-evaluator:local` on the execution host and pin `EVALUATOR_IMAGE` to the reviewed ID. Start the updated backend with `EVALUATOR_MODE=docker` and an empty `CERTIFICATION_URL` for built-in certification.
2. For each row, GET `/api/v1/admin/arena/revisions/{id}`. Confirm the slug, unpublished status, reviewed content and versions. If anything has changed since review, reconcile the current revision before writing.
3. PATCH that same URL with `{"draftVersion":1,"content":{"runtimeDigest":"<reviewed Docker image ID>"}}`. Capture the returned version. This preserves the challenge, revision and private suite.
4. POST `/api/v1/admin/arena/revisions/{id}/publish` with the returned draft version and reviewed catalog version, normally `{"draftVersion":2,"catalogVersion":0}`. The server runs the starter and reference against its trusted suite and seals the suite in the publication transaction. Record the revision ID, returned catalog version and publication timestamp.
5. Confirm the first slug in the authenticated learner catalog before continuing. On an interrupted response, re-read the revision. An already current, published revision is complete. A pinned but unpublished revision can resume at publication after checking its version. A conflict or failed certification warrants inspection before proceeding to the next row.
6. After all nine succeed, check the learner catalog and the signed-in **Available Challenges** section with draft preview disabled.

To repeat the disposable checks from the backend on Node 24, run `npm run verify:docker`. For the browser integration, build the sibling central auth backend and the arena backend, then run `npm run verify:browser` with the sibling frontend dependencies and Microsoft Edge installed.

## Operator workflow for the December 2026 runtime change

Use a fresh PowerShell window on the deployment host. Build the reviewed backend
as a separately tagged maintenance image. Run it as a one-off Arena container
using the deployment's existing network, trusted CA, worker secret and MongoDB
configuration. The command requires the configured evaluator pin to match
`sha256:74b8c59794959d28fb4eb08f49aa1e187f85ee8d591ce287e4fa20a2c56b62b5`.
It selects and checks `devcraft_debug_arena` and disables automatic collection
and index creation. No curator token or Docker socket is required.

```powershell
Set-Location D:\workspace\04_Development\University_projects\devcraft-debug-arena-backend
docker build -t devcraft-arena-recert:reviewed .
if ($LASTEXITCODE) { throw 'Maintenance build failed' }
Set-Location ..\devcraft\deployment
$env:ARENA_IMAGE = 'devcraft-arena-recert:reviewed'
docker compose run --rm --no-deps -T arena npm run challenges:recertify
```

Save the dry-run inventory, revision IDs and catalog versions. Investigate
unexpected counts, digests or active sessions before approving. The dry-run
reads catalog and session metadata and performs no worker calls. During apply,
each challenge commits independently. The command clones the current revision
and private suite, edits the runtime binding and calls the standard publisher
with the observed catalog version. Trusted reference and starter evaluations
must both produce the expected outcomes through the authenticated HTTPS worker.
Any stale version or failed certification stops the command. Earlier committed
challenges stay published and a retry skips them. Run the dry-run again before
retrying. Keep the same reviewed maintenance image throughout.

**Apply only after manual approval**, in the same PowerShell window:

```powershell
docker compose run --rm --no-deps -T arena npm run challenges:recertify -- --apply
```

Repeat the dry-run to verify every intended slug reports `already current`.
Compare IDs and versions against the saved inventory and the apply output.
Close the maintenance shell when finished. New sessions use the current revision.
Active and pending sessions keep their original revision and reward eligibility.
With the old image missing, evaluation on those sessions remains unavailable.
Allow normal expiry or voluntary surrender. Coordinate a maintenance window if
learners still have active sessions. Do not rewrite attempts or replay rewards.

**Rollback.** Stop further apply runs and retain the inventory and previous
immutable revisions. If necessary, a curator can retire the affected current
revision using its current catalog version to pause new starts. Restoring play
on the old runtime requires recovering the exact old image and verifying its
ID on the dedicated worker. Coordinate the Arena and worker pins in maintenance,
then use the existing curator clone endpoint with the recorded historical
source revision ID and publish the clone with fresh trusted certification and
the current catalog version. Verify every slug before reopening. While the old
image is unavailable, rollback to playable old challenges is blocked. Restoring
a whole database would also rewind unrelated learner and reward history.
