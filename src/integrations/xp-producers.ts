import { ChallengeError, integer, record } from '../challenges/validation.js';
import type { XPService } from '../progression/service.js';

export interface WorkspaceStepPayload {
  userId: string;
  sourceEventId: string;
  amount: number;
  awardedAt?: string;
}

export interface DojoPayload {
  userId: string;
  sourceType: 'dojo' | 'dojo_streak_bonus';
  sourceEventId: string;
  amount?: number;
  streakDays?: number;
  awardedAt?: string;
}

export class WorkspaceXPIngestionAdapter {
  constructor(
    private readonly xpService: XPService,
    private readonly onRecorded?: (awardedAt: Date) => Promise<void>,
  ) {}

  async ingest(rawBody: unknown, authenticatedSubject: string) {
    const body = record(rawBody, ['userId', 'sourceEventId', 'amount', 'awardedAt']);
    const result = await this.xpService.recordExternalAward(
      {
        userId: body.userId,
        producer: 'workspace',
        sourceType: 'workspace',
        sourceEventId: body.sourceEventId,
        amount: integer(body.amount, 'amount'),
        ...(body.awardedAt !== undefined ? { awardedAt: body.awardedAt } : {}),
      },
      authenticatedSubject,
      'workspace',
    );
    if (!result.duplicate && this.onRecorded) {
      await this.onRecorded(new Date(String(result.event.awardedAt)));
    }
    return result;
  }
}

export class DojoXPIngestionAdapter {
  constructor(
    private readonly xpService: XPService,
    private readonly onRecorded?: (awardedAt: Date) => Promise<void>,
  ) {}

  async ingest(rawBody: unknown, authenticatedSubject: string) {
    const body = record(rawBody, ['userId', 'sourceType', 'sourceEventId', 'amount', 'streakDays', 'awardedAt']);
    if (body.sourceType !== 'dojo' && body.sourceType !== 'dojo_streak_bonus') {
      throw new ChallengeError(422, 'Dojo adapter accepts only dojo or dojo_streak_bonus events');
    }
    const result = await this.xpService.recordExternalAward(
      {
        userId: body.userId,
        producer: 'dojo',
        sourceType: body.sourceType,
        sourceEventId: body.sourceEventId,
        ...(body.amount !== undefined ? { amount: body.amount } : {}),
        ...(body.streakDays !== undefined ? { streakDays: body.streakDays } : {}),
        ...(body.awardedAt !== undefined ? { awardedAt: body.awardedAt } : {}),
      },
      authenticatedSubject,
      'dojo',
    );
    if (!result.duplicate && this.onRecorded) {
      await this.onRecorded(new Date(String(result.event.awardedAt)));
    }
    return result;
  }
}
