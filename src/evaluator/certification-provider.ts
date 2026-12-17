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

  if (starterRun.verdict !== 'failed_assertion' && starterRun.verdict !== 'failed_compile') {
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

  if (referenceRun.verdict !== 'passed') {
    return null;
  }

  return {
    ...expected,
    evidenceId: randomUUID(),
    starterFailedIntendedTest: true,
    referencePassedAll: true,
  };
}
