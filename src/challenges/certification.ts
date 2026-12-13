import { createHash } from 'node:crypto';
import type { Content, Suite } from './validation.js';

export function digest(data: unknown): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function suiteDigest(suite: Suite): string {
  return digest(suite.cases.map(test => [test.testId, test.description, test.testScript]));
}

export function binding(revisionId: string, draftVersion: number, content: Content, suite: Suite) {
  return { revisionId, draftVersion,
    starterDigest: digest([content.starterFiles.map(file => [file.path, file.content]), content.editablePaths]),
    suiteDigest: suiteDigest(suite), referenceFixDigest: suite.referenceFixDigest, runtimeDigest: content.runtimeDigest };
}
export type CertificationBinding = ReturnType<typeof binding>;
export interface CertificationEvidence extends CertificationBinding {
  evidenceId: string;
  starterFailedIntendedTest: true;
  referencePassedAll: true;
}
// Lookup only. The real judge and its trust channel belong to Prompt 2.
export type CertificationProvider = (expected: Readonly<CertificationBinding>) => Promise<CertificationEvidence | null>;
