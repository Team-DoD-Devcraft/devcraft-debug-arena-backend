# DevCraft Module 03 — Phase 0 architecture decision register

**Status: awaiting team review.** The team selected full SRS implementation for Debug Arena and Leaderboard and accepted the overall architecture direction. The fourteen policy and implementation choices below are open. No individual choice, vendor, threshold, or spending commitment is recorded as approved.

## Summary for the team

“Blocks” identifies the first piece of work whose outcome depends on a choice. A hosting decision, for example, blocks deployment but need not hold up writing a scoring contract. Implementation itself awaits separate approval.

| ID | Decision to make | Blocks |
|---|---|---|
| D01 | What does a second successful run earn? | XP ledger rules and scoring tests |
| D02 | Which instant counts as submission, including at the deadline? | Session and scoring implementation |
| D03 | Which failures cost a heart, and when can a player surrender? | Session transitions and evaluator verdicts |
| D04 | What repository can a learner edit, and how long does each tier allow? | Challenge publishing and evaluator fixtures |
| D05 | How are achievements, badges, tiers, and streak bonuses defined? | Badge grants, bonus awards, and tier standings |
| D06 | Who is ranked, how do ties work, and when does a week close? | Leaderboard and Mentorship reward contracts |
| D07 | Which central credential and user ID identify a learner? | Authenticated APIs, sockets, and user references |
| D08 | Who records XP and supplies platform totals? | Cross-module awards and profile integration |
| D09 | Who hosts Redis, and how does it recover? | Infrastructure provisioning and staging load tests |
| D10 | Where and how can hidden Jest tests run within the limits? | Evaluator implementation and challenge certification |
| D11 | Which Node.js and Express versions will the team support? | Dependency changes, CI baseline, and deployment image |
| D12 | Who owns each data set, and when is it deleted? | Production schema lifecycle, retention jobs, and release |
| D13 | Which real-time events can clients rely on? | Socket gateway and frontend integration |
| D14 | How will performance, security, and uptime be measured? | Performance test design and release sign-off |

**Reading the entries.** “Documented” states the source baseline. Recommendations, alternatives, approval participants, and proposed test procedures are for discussion. An alternative that changes a mandatory rule needs a specification amendment. Acceptance tests below are planned checks. No test result or approval is implied.

**Sources.** The three authoritative files are in the sibling frontend repository. Section numbers below refer to the October 2026 SRS v1.0; ER and Class refer to the two master specifications. The frontend and backend source describe the current implementation only. [Software requirements specification](../../devcraft/docs/DEVCRAFT_SOFTWARE_REQUIREMENTS_SPECIFICATION_SRS.pdf) · [Master ER specification](../../devcraft/docs/MASTER_ER_SPECIFICATION.md) · [Master class specification](../../devcraft/docs/MASTER_CLASS_SPECIFICATION.md)

**Terms.** A *session* is one timed playthrough. An *attempt* is one submitted fix within it. An *XP event* is the durable record of one award. A *projection* is a view, such as a ranking, that can be rebuilt from those records.

## D01 — XP scoring and repeat-success policy

- **Requirement.** SRS DEV-FR-F03-004 and TC-F03-02; ER Feature 03 session-to-XP relationship; Class `XPService` and `XPEvent`.
- **Documented.** Passing all tests earns `baseXP + 2 × remainingSeconds + 50 × remainingHearts`. The acceptance example uses 120 seconds and two hearts and updates both the leaderboard and user profile.
- **Unspecified.** Whether the same learner can earn another bounty in a new session on the same challenge, whether practice runs exist, and whether awards are limited per period.
- **Recommendation.** Award the formula once per winning session. Count distinct challenges solved separately. Record the challenge revision, base XP, scoring seconds, hearts, and winning attempt so a player can understand the award.
- **Alternatives.** Mark repeat runs as practice before they start, or credit only the improvement over a personal best. Both alter repeat-win rewards and need an explicit interpretation of F03-004. The frontend's fixed first-solve award also omits the mandatory bonuses.
- **Technical consequences.** A unique winning-session reference prevents duplicate credit on retry. Awarding every new win allows repeated practice to affect competitive rankings and discounts.
- **Required team approval.** Module 03 and the team members responsible for platform XP and Mentorship rewards should agree on repeat eligibility before real XP accrues.
- **Acceptance tests.** Base 100, 120 seconds and two hearts yields 440 XP. Deliver the same winning verdict twice and observe one award. Win a second session on the same challenge and verify the approved repeat rule and one distinct solve.

## D02 — Timer and submission deadline rules

- **Requirement.** SRS DEV-FR-F03-001 and 004; UI-03 in §3.1.3; ER `DebugSession.timeRemainingSeconds`.
- **Documented.** The challenge has an active countdown. The HUD shows remaining time with a red pulse below 60 seconds. Remaining seconds affect the bounty.
- **Unspecified.** Start instant, authoritative clock, rounding, exact deadline boundary, and treatment of queue delays or a submission still under evaluation at expiry.
- **Recommendation.** Start the server clock when a session is created. Admit a complete valid submission received by the server strictly before its deadline. Freeze its hearts and whole seconds remaining, rounded down, at receipt. Keep the session pending until that verdict settles. Reloading, opening a hint, or retrying a request preserves the deadline.
- **Alternatives.** Use evaluation completion time, which charges the player for queue delay, or add a documented grace period for transmission. Either changes the competitive outcome near expiry.
- **Technical consequences.** Persist UTC start, deadline, admission time, and state version. Return server time for countdown display. A retried submission retains its original timestamp.
- **Required team approval.** Module 03, frontend integration, and QA should agree on the timing diagram, including late verdicts.
- **Acceptance tests.** Admit a submission one millisecond before the deadline with zero whole seconds of time bonus. Reject one at the exact deadline. An admitted passing submission still wins after expiry. Reconnect and verify the original deadline. Check the HUD at 60 and 59 seconds.

## D03 — Heart deduction and surrender policies

- **Requirement.** SRS DEV-FR-F03-002 and TC-F03-01; Class `DebuggingService` includes surrender.
- **Documented.** Each session starts with three hearts. A submission that fails the challenge tests consumes one. Reaching zero hearts immediately ends the run with zero bounty.
- **Unspecified.** Penalties for compile errors, limits, or infrastructure faults; whether a pending submission may be cancelled; precedence when a late failure both ends the clock and spends the last heart.
- **Recommendation.** Charge one heart per judged learner failure, including a reproducible compilation or resource-limit failure attributable to the submission. Retry or report judge faults without charging a heart. Permit surrender from an active session for zero XP. Allow one pending submission per session and settle it before surrender. On a late failing verdict apply the penalty once, then select no-hearts if zero, expired if time is up, otherwise allow another fix.
- **Alternatives.** Charge only failed behavioral assertions and let compile errors be corrected freely. Allow surrender during judging with an explicit cancellation rule. Agree how each would affect game fairness.
- **Technical consequences.** Store a failure classification. Commit the attempt verdict and session transition together. Ignore duplicate callbacks after settlement.
- **Required team approval.** Module 03 and the evaluator/QA reviewers should approve the verdict-to-penalty table and precedence.
- **Acceptance tests.** Three distinct wrong fixes produce 3 → 2 → 1 → 0 and zero XP. A duplicated verdict consumes one heart in total. Simulate judge unavailability, surrender, and a last-heart failure received before expiry but judged afterward.

## D04 — Challenge duration and repository format

- **Requirement.** SRS DEV-FR-F03-001 and 003, §§2.2, 3.1.3 and 6.2; ER `DebugChallenge` and `ChallengeTestCase`.
- **Documented.** Faulty MERN repositories have difficulty-dependent limits of 60–300 seconds. The scenario includes broken code, prompt, base XP, mock error logs, and one or more hidden tests. The SRS describes a timed challenge generator.
- **Unspecified.** Exact tier mapping, whether bugs are generated dynamically, repository delivery format, editable paths, languages/dependencies, and size limits. Two existing Intermediate samples use 480 seconds.
- **Recommendation.** Begin with curated, immutable revisions. Each has a public file manifest, editable paths, starter content, scenario logs, difficulty, and duration; each also references a private test suite and pinned runtime. Keep stable frontend slugs. Curators should play-test each tier before selecting exact times within the SRS range.
- **Alternatives.** Generate faulty variants at session start from approved mutations and persist the variant seed and suite. Distribute a downloadable archive or stream individual files. Each option must preserve reproducibility.
- **Technical consequences.** Pin each session to a revision. An edit or retirement must preserve earlier results. The two 480-second samples need new limits; their current source patterns cannot certify behavioral correctness.
- **Required team approval.** Module 03, content curators, and frontend/evaluator reviewers should agree on tiers, generation scope, and the file contract.
- **Acceptance tests.** Reject 59 and 301 seconds, accept the allowed endpoints, and reject publication with no tests. Confirm that a known faulty repository fails and a reviewed fix passes. Publish a newer revision and finish an existing session against the older one.

## D05 — Badge, achievement and tier definitions

- **Requirement.** SRS DEV-FR-F03-005 and DEV-FR-F05-005; Class `LeaderboardService` computes tier cutoffs and `XPService` awards streak bonuses.
- **Documented.** Badge standings, tier cutoffs, and streak bonuses are required capabilities. Mentorship uses learning milestones for discounts. Its top-10% example and the Community verified-mentor credential have separate meanings.
- **Unspecified.** Badge names, grant/revocation criteria, how badges order learners, tier boundaries, streak amounts, and a platform level formula. The frontend's recent solve cards and rank milestones establish display behavior only.
- **Recommendation.** Use “achievement” for a recorded accomplishment, “badge” for a grant under a named rule, and “tier” for a bracket in a specified board and period. Have the team define the initial catalog, thresholds, tie behavior, and worked examples. Version rules and record evidence for each grant. Take streak eligibility from Dojo.
- **Alternatives.** Rank learners by badge count, weighted badge points, or XP within each badge group. Use fixed XP bands or population percentiles for tiers. Selecting a metric changes who leads.
- **Technical consequences.** Each metric needs a defined ranking key and query. Versioned policies allow a weekly reward to be explained after thresholds change. An achievement feed can be derived from session history.
- **Required team approval.** Module 03, Dojo, and Mentorship should agree on rules and bonus values. Community should confirm the distinction from verified-mentor status. No badge thresholds or tier names are approved here.
- **Acceptance tests.** For each approved rule supply one eligible and one ineligible learner, a tie at the cutoff, and a duplicate grant event. A duplicate must yield one grant/bonus. Reconstruct a past award after a policy change using its recorded version.

## D06 — Global, daily and weekly leaderboard policies

- **Requirement.** SRS DEV-FR-F03-005 and DEV-NFR-PERF-005; Class cross-module weekly standings relationship with `RewardService`.
- **Documented.** Redis sorted sets provide real-time global, daily, and badge standings across users. Weekly standings trigger Mentorship reward evaluation. The global top-100 query has a 50 ms ceiling.
- **Unspecified.** Eligibility of zero-XP accounts, event date used for a period, timezone, week start, ties, late events, and reward cutoff rounding. Monthly rankings exist in the frontend; the three authoritative documents give no monthly obligation.
- **Recommendation.** Global uses lifetime platform XP. Daily uses UTC calendar days; weekly uses Monday 00:00 UTC through the next Monday, excluding the endpoint. Assign verified awards by occurrence time and include eligible accounts with zero XP. Give equal XP the same competition rank (1, 2, 2, 4), with stable user-ID ordering for display. Freeze a weekly snapshot after an agreed lateness window; handle later corrections through a versioned reissue agreed with Mentorship.
- **Alternatives.** Rank only active earners, use rolling windows or local calendar weeks, or break ties by time of attainment. Monthly could be a compatibility extension. These choices change percentile eligibility.
- **Technical consequences.** Including all eligible accounts requires an identity roster and account lifecycle events. The personal row uses the full population. A weekly snapshot must retain the population, period, tie rule, and policy version used for discounts.
- **Required team approval.** Module 03, central identity, and Mentorship should approve eligibility, cutoff rounding, late corrections, and ties. Frontend reviewers should confirm monthly scope.
- **Acceptance tests.** Place awards on both sides of UTC midnight and Monday rollover. Test zero XP, ties at the discount boundary, and a learner outside the top 100. Re-read a finalized week after live scores change and verify identical placements for the original snapshot.

## D07 — Central authentication and user identity integration

- **Requirement.** SRS §§2.1 and 6.2, DEV-NFR-SEC-001; ER central `USER`; Class shared identity anchor.
- **Documented.** Authenticated sessions use signed JWTs expiring within 24 hours. Central passwords use bcrypt with a minimum cost of 12. User identity links sessions and XP events and provides public profile fields. The ER allows an ObjectId or UUID.
- **Unspecified.** Issuer, audience, signing algorithms, verification keys and rotation, subject format, curator roles, account deletion, and public-profile lookup. The frontend's local display profile cannot prove ownership.
- **Recommendation.** Use the team's central JWT and immutable subject ID for REST and Socket.IO. Verify signature, issuer, audience, expiry, and permitted lifetime. Obtain curator rights from central authorization. Resolve only approved public profile fields for boards. Central auth retains credentials.
- **Alternatives.** Central token introspection for each service, or a trusted gateway that issues short-lived signed internal identity assertions. Both need a documented failure and rotation policy.
- **Technical consequences.** Ownership checks must cover reads, writes, and room membership. An account rename affects display and preserves awards. Agree how disabling an account affects active sockets and future rankings.
- **Required team approval.** The central identity owner and all consuming modules should agree on the subject, claims, key lifecycle, and role/profile contracts.
- **Acceptance tests.** Reject invalid signatures, wrong audience, expired or overlong tokens, and unauthorized curator requests. A learner cannot read or subscribe to another learner's session. Rotate verification keys and rename a learner without losing their history.

## D08 — Shared XP ownership and external module integration

- **Requirement.** SRS DEV-FR-F03-004/005 and DEV-FR-F05-005; Class `EarnedXP`, `XPService`, central `User.addXP()`, and cross-module links from Workspace and Dojo.
- **Documented.** Workspace completions and Dojo quiz attempts feed XPService. XPService records awards, totals, daily XP, and streak bonuses. Central User exposes total XP and global rank. Weekly standings feed Mentorship, which owns discounts.
- **Unspecified.** Physical ledger owner, producer credentials, correction/retry rules, profile synchronization, and the meaning of the command's `debugResultId`.
- **Recommendation.** Assign one authoritative award ledger to Module 03's XPService. Producers send a stable source event ID and verified award under their own service identity. Link an Arena award to its winning attempt. Commit Arena settlement and the award together, then use a durable outgoing-event record to retry profile/ranking updates. Dojo supplies eligible streak events; Mentorship consumes finalized standings.
- **Alternatives.** Host the ledger centrally and have Module 03 submit verified wins through an idempotent contract. A shared event bus can replace direct service calls under either ownership model.
- **Technical consequences.** Producer and event ID form a unique award key. Conflicting reuse is an error. Expose profile rank through the ranking service or a refreshed projection, since one player's win can change another's rank.
- **Required team approval.** Workspace, Dojo, Module 03, Mentorship, and the central user owner should agree on the single writer, award authority, and correction/delivery contracts.
- **Acceptance tests.** Deliver a Workspace award twice and a Dojo award once. Verify two ledger records, correct total/daily XP, and consistent profile and board after a simulated delivery outage. Reject an unauthorized producer and a conflicting replay.

## D09 — Redis hosting and infrastructure

- **Requirement.** SRS §§2.1, 2.4 and 6, DEV-FR-F03-005, DEV-NFR-PERF-005 and DEV-NFR-REL-001.
- **Documented.** Redis 7.x serves sorted-set rankings, rate limiting, and active socket sessions. Atlas provides primary persistence. The SRS sets availability and ranking latency targets.
- **Unspecified.** Provider, region, cost, memory budget, high availability, eviction settings, access controls, recovery owners, and permissible stale-ranking interval.
- **Recommendation.** Select a private managed Redis 7.x deployment near the API if budget and hosting allow. Use encrypted connections and scoped credentials. Protect standings from eviction by short-lived workloads. Rebuild standings from durable awards into a fresh generation, reconcile totals, then switch readers. Assign a named operations owner during review.
- **Alternatives.** Self-host Redis with replication and tested failover, or use dedicated instances for standings and transient socket/rate-limit data. Compare cost, isolation, and recovery effort.
- **Technical consequences.** Redis loss can temporarily delay standings. Durable awards and replay checkpoints allow recovery. Define how clients see stale data and how admission limits behave during an outage.
- **Required team approval.** Module 03 and the team member responsible for deployment/budget should select hosting, capacity, recovery targets, and operating ownership.
- **Acceptance tests.** In an approved test environment interrupt Redis during award delivery. Restore or rebuild it, replay duplicates, and compare personal ranks and totals to the ledger. Validate failover and the D14 load target.

## D10 — Isolated Jest evaluation infrastructure

- **Requirement.** SRS §§2.1, 2.5 and 6.1, DEV-FR-F03-002/003 and DEV-NFR-PERF-003; ER hidden Jest `ChallengeTestCase`; Class `CodeEvaluator` and `EvaluationResult`.
- **Documented.** Server test execution must be isolated with a hard cutoff of 3,000 ms and a memory cap of 128 MB or less. Hidden cases determine correctness. UI-03 requires learner-facing compiler, Jest, and terminal diagnostics. The accepted architecture places submitted code outside Express.
- **Unspecified.** Sandbox provider, supported MERN fixtures, what counts in the execution budget, test confidentiality boundary, and runner fault classification.
- **Recommendation.** Use a separate dispatcher and a disposable restricted sandbox per submission, supervised from outside. Keep hidden assertions and verdict authority in a trusted judge. Give the submission a bounded interface to the behavior being tested, a pinned runtime, no infrastructure credentials, and no external network. Time compilation and execution, enforce memory outside the submitted process, and return scrubbed diagnostics. Measure queue time separately.
- **Alternatives.** Reuse an existing isolated project runner if it meets these limits and confidentiality tests, or procure a dedicated sandbox service with independently verifiable controls. Compare compatibility, cold-start cost, and operating effort.
- **Technical consequences.** JSX transformations and Jest overhead can exhaust the budget. Benchmark representative React and Node cases before choosing the runtime. Agree on total budget accounting for all per-run judge and sandbox work. A runner outage must be distinguishable from a learner failure.
- **Required team approval.** Module 03, the Workspace runner owner, deployment lead, and QA should approve the isolation boundary, supported fixtures, accounting, and cost.
- **Acceptance tests.** In a future isolated test environment, verify known passing, failing, compilation-error, and resource-limit fixtures. Measure wall time, memory, cleanup, and API responsiveness. Verify learner-visible output contains no private tests or secrets and learner output cannot set the verdict.

## D11 — Node.js and Express version compatibility

- **Requirement.** SRS §2.4 specifies Node.js LTS 18.x, 20.x, or 24.x on Linux x86_64 or Docker, Express 4.x, and Socket.IO 4.x.
- **Documented.** Those are the SRS operating-environment versions. The backend currently declares Node `>=22.12.0`, Express `^5.3.0`, Express 5 types, and Mongoose 9. The Node range admits 24.x but also admits runtimes outside the SRS list. [Current backend manifest](../package.json)
- **Unspecified.** Whether the team accepts an Express 5 variance, which Node major CI/deployment will pin, and who maintains runtime updates.
- **Recommendation.** Target Node 24.x and Express 4.x for formal alignment. Before any dependency change, check Mongoose/TypeScript compatibility and audit asynchronous route error handling against Express 4 behavior. Pin CI and the deployment image to the agreed runtime.
- **Alternatives.** Keep Express 5 on Node 24.x with a recorded SRS variance, compatibility evidence, and the specification owner's approval.
- **Technical consequences.** Express and its type definitions must match. A change affects error propagation, middleware behavior, the lockfile, build image, and deployment checks.
- **Required team approval.** Module 03 and deployment reviewers should approve the version matrix. Refer any SRS variance to the team's specification owner.
- **Acceptance tests.** On the approved image, verify locked installation, type checking, startup, liveness/readiness, malformed JSON, a rejected asynchronous handler, and graceful shutdown. Record actual runtime versions in CI evidence.

## D12 — Database ownership and data retention

- **Requirement.** SRS §§2.4 and 6 require Atlas 6.0+ with a replica set and describe user/challenge data. ER Feature 03 defines challenges, cases, sessions, attempts and XP events. Class links the user and weekly reward consumer.
- **Documented.** A challenge owns one or more tests and may have many sessions. A session holds zero or more attempts with submitted code, time, outcome, and feedback. Users own session/award history. The ER permits new users with zero sessions; the SRS overview summarizes the link as one-to-many with a 1..* label.
- **Unspecified.** Physical collection ownership across services, raw-code and diagnostic retention, backups, account deletion, audit needs, and retention of closed reward weeks.
- **Recommendation.** Module 03 owns its challenge revisions, restricted test suites, sessions, attempts, and weekly snapshots in its separate database; assign XP ownership under D08. Central owns users and credentials. Allow zero-session accounts. Agree separate retention periods for raw source, diagnostics, scoring evidence, ledger events, snapshots, and backups. Permit raw source expiry while retaining authorized scoring evidence under the approved policy.
- **Alternatives.** Retain submission source through an agreed academic review window or delete it after a shorter appeals period. Keep the shared ledger in the central user service if D08 assigns ownership there.
- **Technical consequences.** Separate expiring code from records needed for scoring or replay. Retention must preserve approved appeals and weekly reward reproducibility. Define access, deletion, anonymization, and backup-expiry procedures before enabling automatic deletion.
- **Required team approval.** Module 03, central identity, Mentorship, and the team owner for student data should set durations, access, deletion authority, and backup recovery targets.
- **Acceptance tests.** Use synthetic records and an advanced test clock to verify each approved expiry. After source removal, reproduce an authorized weekly result from retained evidence. Verify account deletion handling and restoration within the agreed backup policy.

## D13 — Socket.IO event contracts

- **Requirement.** SRS §§2.1 and 2.4, UI-03, DEV-FR-F03-003 and DEV-NFR-PERF-004.
- **Documented.** Socket.IO 4.x supports real-time services. Simulator state changes reach room participants within 100 ms on standard broadband. The Arena displays simulated terminal and browser-console feedback.
- **Unspecified.** Event names and payloads, room audience, ordering, delivery guarantees, reconnect behavior, and whether the timer needs a network tick.
- **Recommendation.** Start with owner-authorized session rooms. Publish `session.updated` (state, hearts, deadline), `attempt.evaluated` (attempt ID, verdict, public feedback), `diagnostics.available` (bounded public messages), and `xp.awarded` (award ID and bounty breakdown). Include event ID, session ID, committed state version and server time. Clients deduplicate by event ID, accept distinct events at the same version, and fetch the authoritative REST snapshot after a gap or reconnect. Render timer ticks locally.
- **Alternatives.** Publish one state-changed notification and fetch details via REST, or maintain a replayable per-session event stream. Compare latency and recovery complexity.
- **Technical consequences.** Authorize joins, expire access with the credential, and publish only committed results. The contract must distinguish game settlement from leaderboard projection freshness.
- **Required team approval.** Module 03, frontend integration, central identity, and QA should approve event examples, audiences, and recovery behavior.
- **Acceptance tests.** Disconnect on submission, reconnect after settlement, and recover the correct score. Deliver events twice and out of order. Deny unauthorized room joins. Measure committed state change to authorized client receipt using D14.

## D14 — Performance and security acceptance criteria

- **Requirement.** SRS §2.5; DEV-NFR-PERF-003/004/005, SEC-001/002 and REL-001; UI-03 and §7.1 supply the learner-facing acceptance context.
- **Documented.** Hard execution cutoff 3,000 ms, memory ≤128 MB, simulator broadcast latency ≤100 ms on standard broadband, global top-100 queries ≤50 ms, and platform uptime ≥99.5% during academic evaluation periods. Auth uses signed JWTs with lifetime ≤24 hours and central bcrypt cost ≥12. Browser live execution, if provided, requires isolation from parent storage and credentials.
- **Unspecified.** Representative population/concurrency, cold vs warm cache, measurement boundary, broadband profile, sampling method, uptime window, and review evidence.
- **Recommendation.** Agree a dated workload and measurement plan before optimizing. Measure top-100 query time and end-to-end API time separately, plus award-to-visible delay. Measure socket latency from committed change to receipt. Capture execution wall time and per-run memory independently of the learner process. Record maxima, distributions, breaches, and availability windows. Assign an owner to each evidence set.
- **Alternatives.** Use controlled staging broadband simulation or a repeatable distributed-client test. Report percentile targets as additional operating indicators; relaxing a documented ceiling requires formal review.
- **Technical consequences.** Correlate admission, judgment, commit, projection, and broadcast using IDs and timestamps. Keep learner source and hidden tests out of telemetry. Uptime requires observation over the agreed period as well as recovery drills.
- **Required team approval.** QA, Module 03, central identity, frontend integration, and deployment reviewers should sign the measurement boundary, workload, threat checks, and release evidence.
- **Acceptance tests.** Benchmark global top 100 while awards arrive and measure authorized socket delivery. Enforce the runner caps under controlled fixture loads. Exercise rejected credentials, cross-learner reads, private-suite access, Redis recovery, and worker loss. Collect uptime evidence for the agreed term window and run TC-F03-01/02 end to end.

## Recording the team's decision

At review, record the decision ID, chosen policy or alternative, approving participants, date, and any SRS amendment. Keep unresolved items open and update dependent contracts and test examples together. Suggested discussion order: settle game rules (D01–D04), shared rules and ownership (D05–D08 and D12), then runtime, infrastructure, event delivery, and release evidence (D09–D11 and D13–D14).
