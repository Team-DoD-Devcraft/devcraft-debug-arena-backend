import { binding, digest } from '../challenges/certification.js';
import { localChallengeDrafts } from '../challenges/trusted-drafts.mjs';
import { randomUUID } from 'node:crypto';
import type {
  CertificationBinding,
  CertificationEvidence,
  CertificationProvider,
} from '../challenges/certification.js';
import { isDigest, type Content, type StarterFile, type Suite } from '../challenges/validation.js';
import type { CodeEvaluator } from './types.js';

function isValidEvidence(raw: unknown, expected: Readonly<CertificationBinding>): raw is CertificationEvidence {
  if (!raw || typeof raw !== 'object') return false;
  const ev = raw as Record<string, unknown>;
  return (
    typeof ev.evidenceId === 'string' &&
    ev.evidenceId.trim().length > 0 &&
    ev.revisionId === expected.revisionId &&
    ev.draftVersion === expected.draftVersion &&
    isDigest(ev.starterDigest) &&
    isDigest(ev.suiteDigest) &&
    isDigest(ev.referenceFixDigest) &&
    isDigest(ev.runtimeDigest) &&
    ev.starterFailedIntendedTest === true &&
    ev.referencePassedAll === true
  );
}

export function createHttpCertificationProvider(
  endpoint: URL,
  bearerToken?: string,
  fetchImpl: typeof fetch = fetch,
): CertificationProvider {
  return async (expected: Readonly<CertificationBinding>): Promise<CertificationEvidence | null> => {
    if (!isDigest(expected.runtimeDigest)) return null;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      },
      body: JSON.stringify(expected),
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404 || response.status === 409) {
      return null;
    }
    if (!response.ok) {
      throw new Error('Certification lookup failed');
    }
    const payload = (await response.json()) as unknown;
    return isValidEvidence(payload, expected) ? payload : null;
  };
}

export async function certifyDraftWithEvaluator(
  evaluator: CodeEvaluator,
  expected: Readonly<CertificationBinding>,
  content: Content,
  suite: Suite,
  referenceFiles: StarterFile[],
): Promise<CertificationEvidence | null> {
  if (!isDigest(content.runtimeDigest) || expected.runtimeDigest !== content.runtimeDigest) return null;
  const actual = binding(expected.revisionId, expected.draftVersion, content, suite);
  if (Object.entries(actual).some(([k, v]) => expected[k as keyof CertificationBinding] !== v)
      || digest(referenceFiles) !== expected.referenceFixDigest || !suite.cases.length) return null;
  const starterEditable = content.starterFiles.filter(file => content.editablePaths.includes(file.path));
  const starterRun = await evaluator.evaluate({
    sessionId: 'certify-starter',
    attemptId: 'starter',
    challengeSlug: 'certification',
    revisionId: expected.revisionId,
    difficulty: content.difficulty,
    runtimeDigest: content.runtimeDigest,
    starterFiles: content.starterFiles,
    editablePaths: content.editablePaths,
    submittedFiles: starterEditable,
    testCases: suite.cases,
  });

  if (starterRun.verdict !== 'failed_assertion' || !starterRun.failedTests.some(failure =>
    suite.cases.some(test => test.testId === failure.testId))) {
    return null;
  }

  const referenceRun = await evaluator.evaluate({
    sessionId: 'certify-reference',
    attemptId: 'reference',
    challengeSlug: 'certification',
    revisionId: expected.revisionId,
    difficulty: content.difficulty,
    runtimeDigest: content.runtimeDigest,
    starterFiles: content.starterFiles,
    editablePaths: content.editablePaths,
    submittedFiles: referenceFiles,
    testCases: suite.cases,
  });

  if (referenceRun.verdict !== 'passed' || referenceRun.passedTests !== suite.cases.length
      || referenceRun.totalTests !== suite.cases.length || referenceRun.failedTests.length !== 0) {
    return null;
  }

  return {
    ...expected,
    evidenceId: randomUUID(),
    starterFailedIntendedTest: true,
    referencePassedAll: true,
  };
}

export function trustedDraftProvider(evaluator: CodeEvaluator, runtimeId: string): CertificationProvider {
  const drafts = localChallengeDrafts(runtimeId);
  return async expected => {
    if (expected.runtimeDigest !== runtimeId) return null;
    for (const { content, suite, referenceFiles } of drafts) {
      const candidate = binding(expected.revisionId, expected.draftVersion, content, suite);
      if (Object.entries(candidate).every(([k, v]) => expected[k as keyof CertificationBinding] === v)) {
        return certifyDraftWithEvaluator(evaluator, expected, content, suite, referenceFiles);
      }
    }
    return null;
  };
}
