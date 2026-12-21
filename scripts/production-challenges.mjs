import { pathToFileURL } from 'node:url';
import { isDigest } from '../src/challenges/validation.ts';
import { productionChallengeDrafts, productionDraftPreview } from '../src/challenges/trusted-drafts.mjs';
export { localChallengeDrafts, productionChallengeDrafts, productionChallengeMetadata } from '../src/challenges/trusted-drafts.mjs';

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

  const drafts = digest === undefined ? productionDraftPreview() : productionChallengeDrafts(digest);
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
    const suiteRes = await fetch(new URL(`/api/v1/admin/arena/revisions/${id}/tests`, origin), {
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
