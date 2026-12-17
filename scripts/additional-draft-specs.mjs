import { durations } from '../src/challenges/validation.ts';

// Private authoring fixtures. Only the content projection is available to draft preview.
const definitions = [
  {
    slug: "incorrect-array-filtering",
    title: "Incorrect Array Filtering",
    technology: "JavaScript",
    difficulty: "Beginner",
    file: "queue.js",
    description: "A triage dashboard lists tickets that belong to another team and tickets that have already closed. The queue should show only open tickets assigned to the selected team.",
    prompt: "Return the IDs of open tickets for the requested team in their original order. Return an empty list when nothing matches.",
    expected: ["Both the team and open status must match.","Keep the original order of the matching IDs."],
    starter: `export default function queue(tickets, team) {
  return tickets
    .filter(ticket => ticket.team === team || ticket.status === 'open')
    .map(ticket => ticket.id);
}
`,
    bug: "ticket.team === team || ticket.status === 'open'",
    fix: "ticket.team === team && ticket.status === 'open'",
    log: "Queue for red: expected [7], received [7,8,9].",
    hint: "Trace a closed ticket on the right team and an open ticket on a different team.",
    insight: "An inclusive OR accepts either match. A queue with two eligibility rules needs both to hold for the same ticket.",
    skills: ["Predicate composition","Stable array filtering"],
    cases: [
      ["mixed-queue","Exclude closed and off-team tickets",[[{"id":7,"team":"red","status":"open"},{"id":8,"team":"blue","status":"open"},{"id":9,"team":"red","status":"closed"}],"red"],[7]],
      ["preserve-order","Preserve source order",[[{"id":4,"team":"a","status":"open"},{"id":2,"team":"a","status":"open"}],"a"],[4,2]],
      ["no-matches","Handle a queue with no eligible tickets",[[{"id":2,"team":"a","status":"closed"}],"a"],[]],
    ],
  },
  {
    slug: "incorrect-loop-condition",
    title: "Incorrect Loop Condition",
    technology: "JavaScript",
    difficulty: "Beginner",
    file: "meter.js",
    description: "A meter report omits the last interval from every batch. Single-interval reports consequently show zero usage.",
    prompt: "Calculate total usage from all interval readings, including the last one. Empty batches total zero and negative adjustments count toward the total.",
    expected: ["Count each reading exactly once.","Include negative adjustments and handle empty batches."],
    starter: `export default function totalUsage(readings) {
  let total = 0;
  for (let index = 0; index < readings.length - 1; index++) {
    total += readings[index];
  }
  return total;
}
`,
    bug: "index < readings.length - 1",
    fix: "index < readings.length",
    log: "Usage summary for [8, -2, 5]: expected 11, received 6.",
    hint: "Trace the index on the last valid array element.",
    insight: "The last valid index is length minus one. An exclusive upper bound must allow the loop to visit that index.",
    skills: ["Loop boundaries","Aggregation"],
    cases: [
      ["last-reading","Include the final interval",[[8,-2,5]],11],
      ["singleton","Include a single reading",[[14]],14],
      ["empty","Handle an empty batch",[[]],0],
    ],
  },
  {
    slug: "async-await-bug",
    title: "Async/Await Bug",
    technology: "JavaScript",
    difficulty: "Intermediate",
    file: "receipts.js",
    description: "A batch receipt is marked ready before its asynchronous line checks finish. The report counts pending promises as accepted lines, including rejected quantities.",
    prompt: "Wait for the quantity checks and return the IDs of accepted lines in input order. A quantity must be greater than zero.",
    expected: ["Return IDs only after all asynchronous decisions resolve.","Exclude zero and negative quantities."],
    starter: `async function accepts(line) {
  return line.quantity > 0;
}

export default async function receipt(lines) {
  const decisions = lines.map(line => accepts(line));
  return lines.filter((line, index) => decisions[index]).map(line => line.id);
}
`,
    bug: "lines.map(line => accepts(line))",
    fix: "await Promise.all(lines.map(line => accepts(line)))",
    log: "Receipt for quantities [2, 0, 1]: expected 2 accepted lines, received 3.",
    hint: "Check the type of each element in decisions before using it as a predicate.",
    insight: "An unresolved promise is truthy even when its eventual value is false. Awaiting the batch preserves the association between each decision and its input.",
    skills: ["Promise aggregation","Order-preserving asynchronous work"],
    cases: [
      ["mixed-lines","Resolve decisions in input order",[[{"id":"C","quantity":2},{"id":"A","quantity":0},{"id":"B","quantity":1}]],["C","B"]],
      ["all-rejected","Reject nonpositive quantities",[[{"id":"X","quantity":-1},{"id":"Y","quantity":0}]],[]],
      ["empty-receipt","Resolve an empty receipt",[[]],[]],
    ],
  },
  {
    slug: "race-condition",
    title: "Race Condition",
    technology: "Node.js",
    difficulty: "Advanced",
    file: "credits.js",
    description: "Concurrent credit deliveries share one in-memory Node.js account. Handlers read the same balance before yielding for acknowledgement, so later writes discard earlier credits.",
    prompt: "Keep the asynchronous acknowledgement for each delivery. Apply each signed delta exactly once after acknowledgement and return the settled balance when all handlers finish.",
    expected: ["Overlapping deliveries contribute every delta.","Preserve the opening balance when there are no deliveries."],
    starter: `async function acknowledge() {
  await Promise.resolve();
}

export default async function settle(opening, deltas) {
  let balance = opening;
  await Promise.all(deltas.map(async delta => {
    const previous = balance;
    await acknowledge();
    balance = previous + delta;
  }));
  return balance;
}
`,
    bug: `    const previous = balance;
    await acknowledge();
    balance = previous + delta;`,
    fix: `    await acknowledge();
    balance += delta;`,
    log: "Concurrent deliveries +4 and +7 to 10 credits: expected 21, received 17.",
    hint: "Mark the last read of the balance before each handler yields.",
    insight: "Single-threaded JavaScript still interleaves handlers at await points. Reading and updating shared state in one synchronous step after acknowledgement prevents lost updates within this process.",
    skills: ["Event-loop interleaving","Read-modify-write operations"],
    cases: [
      ["overlap","Keep two overlapping deliveries",[10,[4,7]],21],
      ["signed-deltas","Apply signed and repeated deliveries",[12,[3,-2,3,0]],16],
      ["no-deliveries","Keep the opening balance",[9,[]],9],
    ],
  },
  {
    slug: "incorrect-state-management",
    title: "Incorrect State Management",
    technology: "React",
    difficulty: "Advanced",
    file: "history.jsx",
    description: "A React reducer edits a nested checklist in place. The undo timeline keeps references to earlier renders, so toggling an item changes previously recorded snapshots.",
    prompt: "Repair the toggle reducer so the timeline preserves each render. Toggle only the selected item; unknown IDs leave the state values unchanged.",
    expected: ["Old snapshots retain their original checked flags.","Repeated toggles and independent items produce separate history entries."],
    starter: `function toggle(state, id) {
  const next = { ...state };
  const item = next.items.find(item => item.id === id);
  if (item) item.checked = !item.checked;
  return next;
}

export default function history(ids, actions) {
  let state = { items: ids.map(id => ({ id, checked: false })) };
  const snapshots = [state];
  for (const id of actions) {
    state = toggle(state, id);
    snapshots.push(state);
  }
  return snapshots.map(snapshot => snapshot.items.map(item => item.checked));
}
`,
    bug: `  const next = { ...state };
  const item = next.items.find(item => item.id === id);
  if (item) item.checked = !item.checked;
  return next;`,
    fix: `  return { ...state, items: state.items.map(item =>
    item.id === id ? { ...item, checked: !item.checked } : item) };`,
    log: "Undo trace after toggling A once: the initial snapshot already shows A checked.",
    hint: "A shallow copy of the state object still points to the same nested items.",
    insight: "React state history relies on treating prior snapshots as immutable. Replace the changed item and its containing array so updates cannot rewrite earlier renders.",
    skills: ["Reducer purity","Nested state updates","Snapshot history"],
    cases: [
      ["undo-history","Preserve the initial render",[["a"],["a"]],[[false],[true]]],
      ["independent-items","Preserve successive snapshots",[["a","b"],["b","a","b"]],[[false,false],[false,true],[true,true],[true,false]]],
      ["unknown-id","Ignore unknown items",[["a"],["missing"]],[[false],[false]]],
    ],
  },
];

const baseXP = { Beginner: 100, Intermediate: 150, Advanced: 250 };

export function additionalDraftSpecs(runtimeDigest) {
  return definitions.map((d, index) => ({
    slug: d.slug, displayOrder: 4 + index,
    content: {
      title: d.title, technology: d.technology, difficulty: d.difficulty, description: d.description,
      prompt: d.prompt, expectedBehavior: d.expected, starterFiles: [{ path: d.file, content: d.starter }],
      editablePaths: [d.file], baseXP: baseXP[d.difficulty], timeLimitSeconds: durations[d.difficulty], runtimeDigest,
      terminalLogs: d.technology === 'React' ? [] : [d.log], browserLogs: d.technology === 'React' ? [d.log] : [],
      guidance: { shortProblem: d.description, bugLine: d.bug.trim().split('\n')[0], practise: d.skills,
        hint: d.hint, checkMessage: d.expected[0], insight: d.insight, tip: d.expected[1] },
    },
    referenceFiles: [{ path: d.file, content: d.starter.replace(d.bug, d.fix) }],
    cases: d.cases.map(([testId, description, args, expected]) => ({ testId, description,
      testScript: 'test(' + JSON.stringify(description) + ', async () => expect(await observe(...' +
        JSON.stringify(args) + ')).toEqual(' + JSON.stringify(expected) + '));',
    })),
  }));
}
