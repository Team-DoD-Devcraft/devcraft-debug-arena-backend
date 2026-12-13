import type { Difficulty, StarterFile, TestCase } from '../challenges/validation.js';

export type EvaluationVerdict =
  | 'passed'
  | 'failed_assertion'
  | 'failed_compile'
  | 'failed_resource_limit'
  | 'infra_error';

export interface FailedTestSummary {
  testId: string;
  description: string;
  message: string;
}

export interface EvaluationDiagnostics {
  terminalLogs: string[];
  browserLogs: string[];
  compilerErrors: string[];
}

export interface EvaluationResult {
  verdict: EvaluationVerdict;
  passedTests: number;
  totalTests: number;
  failedTests: FailedTestSummary[];
  diagnostics: EvaluationDiagnostics;
  executionTimeMs: number;
  queueTimeMs: number;
  memoryBytes: number;
}

export interface EvaluationRequest {
  sessionId: string;
  attemptId: string;
  challengeSlug: string;
  revisionId: string;
  difficulty?: Difficulty;
  runtimeDigest: string;
  starterFiles: StarterFile[];
  editablePaths: string[];
  submittedFiles: StarterFile[];
  testCases: TestCase[];
  timeoutMs?: number;
}

export interface CodeEvaluator {
  evaluate(request: EvaluationRequest): Promise<EvaluationResult>;
}
