import { additionalDraftSpecs } from './additional-draft-specs.mjs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { durations, isDigest, parseContent, parseDraftContent, parseSuite } from '../src/challenges/validation.ts';

function digestContent(files) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

function challengeSpecs(runtimeDigest) {
  const specs = [
    {
      slug: 'react-counter-bug',
      displayOrder: 0,
      content: {
        title: 'React Counter Bug',
        technology: 'React',
        difficulty: 'Beginner',
        description:
          'Clicking the +2 button only increments once instead of twice. Fix the batched state updates by using functional state updates.',
        prompt: 'The +2 button only increases the counter by 1. Fix the state updates so one click adds 2.',
        expectedBehavior: ['0', '→', '2', '→', '4'],
        starterFiles: [
          {
            path: 'Counter.jsx',
            content:
              "export function addTwoStep(count) {\n  let next = count;\n  const setCount = v => { next = typeof v === 'function' ? v(next) : v; };\n  setCount(count + 1);\n  setCount(count + 1);\n  return next;\n}\n",
          },
        ],
        editablePaths: ['Counter.jsx'],
        terminalLogs: [],
        browserLogs: ['AssertionError: Counter still increases by 1 instead of 2 on a single +2 click.'],
        baseXP: 100,
        timeLimitSeconds: durations.Beginner,
        runtimeDigest,
        guidance: {
          shortProblem: 'Clicking +2 adds only 1. Make every click increase count by 2.',
          bugLine: 'setCount(count + 1);',
          practise: ['React state updates', 'Batched state updates', 'Functional updates'],
          hint: 'Think about how React batches state updates. Both calls read the same `count` value from this render.',
          checkMessage: 'Counter increases by 2 on each click.',
          insight: 'Functional state updates use the latest pending state when React batches updates.',
          tip: 'Trace how state changes across consecutive setCount calls before submitting.',
        },
      },
      referenceFiles: [
        {
          path: 'Counter.jsx',
          content:
            "export function addTwoStep(count) {\n  let next = count;\n  const setCount = v => { next = typeof v === 'function' ? v(next) : v; };\n  setCount(prev => prev + 1);\n  setCount(prev => prev + 1);\n  return next;\n}\n",
        },
      ],
      cases: [
        {
          testId: 'adds-two-from-zero',
          description: 'Increments 0 to 2 in a single batched click',
          testScript: 'test("adds two from 0", () => expect(observe(0)).toBe(2));',
        },
        {
          testId: 'adds-two-from-five',
          description: 'Increments 5 to 7 in a single batched click',
          testScript: 'test("adds two from 5", () => expect(observe(5)).toBe(7));',
        },
      ],
    },
    {
      slug: 'missing-effect-dependency',
      displayOrder: 1,
      content: {
        title: 'Missing Effect Dependency',
        technology: 'React',
        difficulty: 'Intermediate',
        description:
          "A useEffect isn't re-running when a value changes, causing stale data to be shown. Repair the effect dependency tracking.",
        prompt: 'The greeting stays stale when `name` changes. Ensure the greeting updates for every new name.',
        expectedBehavior: ['Amaya', '→', 'Nethmi', '→', 'Hello, Nethmi!'],
        starterFiles: [
          {
            path: 'Greeting.jsx',
            content:
              "export function renderGreeting(names) {\n  let message = '';\n  let initialized = false;\n  for (const name of names) {\n    if (!initialized) {\n      message = `Hello, ${name}!`;\n      initialized = true;\n    }\n  }\n  return message;\n}\n",
          },
        ],
        editablePaths: ['Greeting.jsx'],
        terminalLogs: [],
        browserLogs: ['Stale UI: Expected "Hello, Nethmi!" after prop update, received "Hello, Amaya!".'],
        baseXP: 150,
        timeLimitSeconds: durations.Intermediate,
        runtimeDigest,
        guidance: {
          shortProblem: 'The greeting stays stale when `name` changes. Always reflect the latest name.',
          bugLine: 'if (!initialized) {',
          practise: ['useEffect dependencies', 'Preventing stale state', 'Debugging re-renders'],
          hint: 'An empty dependency array runs once. Recompute the message whenever the input name changes.',
          checkMessage: 'Greeting updates whenever the name prop changes.',
          insight: 'Every value an effect reads from props or state belongs in its dependency array.',
          tip: 'Compare every prop/state read against the update condition.',
        },
      },
      referenceFiles: [
        {
          path: 'Greeting.jsx',
          content:
            "export function renderGreeting(names) {\n  let message = '';\n  for (const name of names) {\n    message = `Hello, ${name}!`;\n  }\n  return message;\n}\n",
        },
      ],
      cases: [
        {
          testId: 'updates-on-prop-change',
          description: 'Reflects the latest name prop after multiple renders',
          testScript: 'test("updates greeting", () => expect(observe(["Amaya", "Nethmi"])).toBe("Hello, Nethmi!"));',
        },
        {
          testId: 'handles-single-render',
          description: 'Renders initial greeting on mount',
          testScript: 'test("initial render", () => expect(observe(["Kasun"])).toBe("Hello, Kasun!"));',
        },
      ],
    },
    {
      slug: 'api-response-handling',
      displayOrder: 2,
      content: {
        title: 'API Response Handling',
        technology: 'Node.js',
        difficulty: 'Intermediate',
        description:
          'The handler crashes with a TypeError when the upstream API returns an error status. Guard non-OK responses and return a clear error.',
        prompt: 'Check `res.ok` before reading `data.user.name` and return a user-friendly error message on 404/500.',
        expectedBehavior: ['200', '→', 'name', '·', '404', '→', 'User not found'],
        starterFiles: [
          {
            path: 'getUserName.js',
            content:
              "export function handleUserResponse(res) {\n  const data = res.body;\n  return data.user.name;\n}\n",
          },
        ],
        editablePaths: ['getUserName.js'],
        terminalLogs: ['TypeError: Cannot read properties of undefined (reading "name") on HTTP 404'],
        browserLogs: [],
        baseXP: 150,
        timeLimitSeconds: durations.Intermediate,
        runtimeDigest,
        guidance: {
          shortProblem: 'A 404 response crashes with a TypeError. Handle failed responses gracefully.',
          bugLine: 'return data.user.name;',
          practise: ['Error handling', 'HTTP status guards', 'Null-safe parsing'],
          hint: 'fetch only rejects on network failure. Check `res.ok` before accessing `res.body.user.name`.',
          checkMessage: 'Error responses return a friendly message without crashing.',
          insight: 'Always verify `res.ok` (and payload shape) before reading nested response properties.',
          tip: 'Test both 200 OK payloads and 404/500 error responses.',
        },
      },
      referenceFiles: [
        {
          path: 'getUserName.js',
          content:
            "export function handleUserResponse(res) {\n  if (!res || !res.ok) return 'User not found';\n  return res.body?.user?.name ?? 'User not found';\n}\n",
        },
      ],
      cases: [
        {
          testId: 'returns-name-on-200',
          description: 'Returns user name for 200 OK response',
          testScript: 'test("200 OK", () => expect(observe({ ok: true, status: 200, body: { user: { name: "Nadia" } } })).toBe("Nadia"));',
        },
        {
          testId: 'handles-404-gracefully',
          description: 'Returns friendly message on 404 without throwing',
          testScript: 'test("404 fallback", () => expect(observe({ ok: false, status: 404, body: {} })).toBe("User not found"));',
        },
      ],
    },
    {
      slug: 'rate-limit-window-bug',
      displayOrder: 3,
      content: {
        title: 'Sliding Window Quota Off-By-One',
        technology: 'JavaScript',
        difficulty: 'Advanced',
        description:
          'An API quota filter admits one extra request at the exact boundary and fails to evict expired timestamps cleanly.',
        prompt: 'Fix `allowRequest(timestamps, now, windowMs, limit)` so requests strictly older than `now - windowMs` are evicted and the limit is enforced accurately.',
        expectedBehavior: ['Within limit', '→', 'true', '·', 'At limit', '→', 'false'],
        starterFiles: [
          {
            path: 'quota.js',
            content:
              "export function allowRequest(timestamps, now, windowMs, limit) {\n  const active = timestamps.filter(ts => ts >= now - windowMs);\n  return active.length <= limit;\n}\n",
          },
        ],
        editablePaths: ['quota.js'],
        terminalLogs: ['QuotaLeakError: Allowed 4th request when limit=3 inside active window'],
        browserLogs: [],
        baseXP: 250,
        timeLimitSeconds: durations.Advanced,
        runtimeDigest,
        guidance: {
          shortProblem: 'Allows one extra request when active count already equals `limit`.',
          bugLine: 'return active.length <= limit;',
          practise: ['Boundary conditions', 'Rate limiting', 'Off-by-one defects'],
          hint: 'If `active.length === limit`, the next incoming request would exceed the quota.',
          checkMessage: 'Quota enforces exact request limit within the active window.',
          insight: 'Strict `< limit` comparison prevents off-by-one quota leaks at boundary capacity.',
          tip: 'Check both expired timestamps (`ts <= now - windowMs`) and full-bucket capacity.',
        },
      },
      referenceFiles: [
        {
          path: 'quota.js',
          content:
            "export function allowRequest(timestamps, now, windowMs, limit) {\n  const active = timestamps.filter(ts => ts > now - windowMs);\n  return active.length < limit;\n}\n",
        },
      ],
      cases: [
        {
          testId: 'rejects-at-limit',
          description: 'Rejects when active window already holds limit requests',
          testScript: 'test("rejects at limit", () => expect(observe([900, 950, 990], 1000, 200, 3)).toBe(false));',
        },
        {
          testId: 'evicts-expired-boundary',
          description: 'Evicts timestamp at exact window boundary and admits new request',
          testScript: 'test("evicts boundary", () => expect(observe([800, 950, 990], 1000, 200, 3)).toBe(true));',
        },
      ],
    },
  ];

  return specs;
}

export function productionChallengeMetadata() {
  return challengeSpecs().map(({ slug, content }) => ({ slug, title: content.title }));
}

export function productionChallengeDrafts(runtimeDigest) {
  return buildDrafts(challengeSpecs(runtimeDigest), parseContent);
}

export function localChallengeDrafts(runtimeDigest) {
  return buildDrafts([...challengeSpecs(runtimeDigest), ...additionalDraftSpecs(runtimeDigest)], parseDraftContent);
}

function buildDrafts(specs, validateContent) {
  return specs.map(spec => {
    const content = validateContent(spec.content);
    const referenceFixDigest = digestContent(spec.referenceFiles);
    const suite = parseSuite({ cases: spec.cases, referenceFixDigest });
    return {
      slug: spec.slug,
      displayOrder: spec.displayOrder,
      content,
      suite,
      referenceFiles: spec.referenceFiles,
    };
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--apply')) {
    throw new Error('Use --apply or omit arguments for validation preview.');
  }
  const apply = args.includes('--apply');
  const digest = process.env.CHALLENGE_RUNTIME_DIGEST;
  if (apply && !isDigest(digest)) {
    throw new Error('Supply CHALLENGE_RUNTIME_DIGEST for the actual pinned evaluator image.');
  }

  const drafts = digest === undefined ? buildDrafts(challengeSpecs(), parseDraftContent) : productionChallengeDrafts(digest);
  if (!apply) {
    for (const draft of drafts) {
      console.log(
        `Validated draft: ${draft.slug} | ${draft.content.technology} | ${draft.content.difficulty} | ${draft.content.baseXP} XP | ${draft.content.timeLimitSeconds}s | ${draft.suite.cases.length} private tests`,
      );
    }
    return;
  }

  const origin = URL.parse(process.env.CHALLENGE_IMPORT_ORIGIN ?? '');
  if (!origin || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/'
      || !(origin.protocol === 'https:' || (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw new Error('Provide an HTTPS API origin or a loopback HTTP origin in CHALLENGE_IMPORT_ORIGIN.');
  }
  const token = process.env.CHALLENGE_CURATOR_TOKEN;
  if (!token) throw new Error('Supply CHALLENGE_CURATOR_TOKEN.');

  for (const draft of drafts) {
    const createRes = await fetch(new URL('/api/v1/admin/arena/challenges', origin), {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ slug: draft.slug, displayOrder: draft.displayOrder, content: draft.content }),
    });
    if (createRes.status === 409) {
      console.log('Existing slug, skipped:', draft.slug);
      continue;
    }
    if (createRes.status !== 201) {
      throw new Error(`Draft creation failed for ${draft.slug} (HTTP ${createRes.status})`);
    }
    const { id, draftVersion } = await createRes.json();
    const suiteRes = await fetch(new URL(`/api/v1/admin/arena/challenges/${id}/tests`, origin), {
      method: 'PUT',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ draftVersion, ...draft.suite }),
    });
    if (!suiteRes.ok) {
      throw new Error(`Private suite upload failed for ${draft.slug} (HTTP ${suiteRes.status})`);
    }
    console.log('Created certified-ready draft + private suite (un-published until certified):', draft.slug, id);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
