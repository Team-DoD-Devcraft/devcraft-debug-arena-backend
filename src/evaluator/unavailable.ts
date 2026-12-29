import type { CodeEvaluator, EvaluationResult } from './types.js';
import { infraResult } from './worker-protocol.js';

export class UnavailableEvaluator implements CodeEvaluator {
  async evaluate(): Promise<EvaluationResult> {
    return infraResult('Evaluator worker unavailable.');
  }
}
