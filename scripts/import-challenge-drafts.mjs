import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { durations, isDigest, parseContent } from '../src/challenges/validation.ts';

const source = new URL('../../devcraft/src/modules/arena-simulator/data/challenges.ts', import.meta.url);
const supported = ['react-counter-bug', 'missing-effect-dependency', 'api-response-handling'];

// Read literal data through the parser. Never import or evaluate the frontend module.
export async function draftFixtures(runtimeDigest) {
  const file = ts.createSourceFile('challenges.ts', await readFile(source, 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = file.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations]).find(item => item.name.getText() === 'challenges');
  if (!declaration?.initializer || !ts.isArrayLiteralExpression(declaration.initializer)) throw Error('Invalid fixture array');
  return declaration.initializer.elements.map((item, displayOrder) => {
    if (!ts.isObjectLiteralExpression(item)) throw Error('Expected literal challenge');
    function literal(key, object = item) {
      const field = object.properties.find(prop => prop.name?.getText() === key);
      const expr = field && ts.isPropertyAssignment(field) && field.initializer;
      if (expr && ts.isStringLiteralLike(expr)) return expr.text;
      if (expr && ts.isNumericLiteral(expr)) return Number(expr.text);
      if (expr && ts.isArrayLiteralExpression(expr) && expr.elements.every(ts.isStringLiteralLike)) {
        return expr.elements.map(entry => entry.text);
      }
      throw Error('Expected literal field: ' + key);
    }
    const slug = literal('id');
    if (!supported.includes(slug)) throw Error('Unreviewed challenge fixture');
    const path = literal('fileName');
    const difficulty = literal('difficulty');
    const failure = item.properties.find(prop => prop.name?.getText() === 'failure');
    if (!failure || !ts.isPropertyAssignment(failure) || !ts.isObjectLiteralExpression(failure.initializer)) {
      throw Error('Expected authored scenario feedback');
    }
    const log = literal('message', failure.initializer);
    const guidance = Object.fromEntries(['shortProblem', 'bugLine', 'practise', 'hint', 'checkMessage', 'insight', 'tip']
      .map(key => [key, literal(key)]));
    const content = parseContent({ title: literal('title'), technology: literal('tech'), difficulty,
      description: literal('summary'), prompt: literal('problem'), expectedBehavior: literal('expected'),
      starterFiles: [{ path, content: literal('code') }], editablePaths: [path],
      terminalLogs: literal('tech') === 'Node.js' ? [log] : [], browserLogs: literal('tech') === 'React' ? [log] : [],
      baseXP: literal('xp'), timeLimitSeconds: durations[difficulty],
      runtimeDigest, guidance });
    return { slug, displayOrder, content };
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--apply')) throw Error('Use --apply or omit arguments for preview');
  const apply = args.includes('--apply');
  const digest = process.env.CHALLENGE_RUNTIME_DIGEST;
  if (apply && !isDigest(digest)) throw Error('Supply CHALLENGE_RUNTIME_DIGEST for the actual pinned image');
  const drafts = await draftFixtures(digest ?? 'sha256:' + '0'.repeat(64));
  if (!apply) {
    for (const draft of drafts) console.log('Draft preview:', draft.slug, draft.content.timeLimitSeconds, 'seconds');
    return;
  }
  const origin = URL.parse(process.env.CHALLENGE_IMPORT_ORIGIN ?? '');
  if (!origin || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/'
      || !(origin.protocol === 'https:' || (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw Error('Provide an HTTPS API origin or a loopback HTTP origin');
  }
  const token = process.env.CHALLENGE_CURATOR_TOKEN;
  if (!token) throw Error('Supply CHALLENGE_CURATOR_TOKEN');
  for (const draft of drafts) {
    const res = await fetch(new URL('/api/v1/admin/arena/challenges', origin), { method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(draft) });
    if (res.status === 409) { console.log('Existing slug, skipped:', draft.slug); continue; }
    if (res.status !== 201) throw Error('Draft creation failed for ' + draft.slug + ' (HTTP ' + res.status + ')');
    const { id } = await res.json();
    console.log('Created draft:', draft.slug, id);
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
