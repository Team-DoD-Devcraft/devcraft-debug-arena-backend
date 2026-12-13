import { ChallengeError } from '../challenges/validation.js';
import type { TierName } from '../leaderboard/models.js';
import type { LeaderboardService } from '../leaderboard/service.js';

const TIER_DISCOUNT_PERCENT: Record<TierName, number> = {
  top_10: 20,
  top_25: 10,
  participant: 0,
  none: 0,
};

export interface MentorshipRewardEntitlement {
  userId: string;
  rank: number;
  weeklyXp: number;
  tier: TierName;
  suggestedDiscountPercent: number;
}

export interface MentorshipWeeklyRewardsPayload {
  snapshotId: string;
  weekKey: string;
  version: number;
  status: 'provisional' | 'finalized' | 'superseded';
  policyVersion: number;
  eligiblePopulation: number;
  frozenAt: Date;
  entitlements: MentorshipRewardEntitlement[];
}

export class MentorshipRewardAdapter {
  constructor(private readonly leaderboardService: LeaderboardService) {}

  async getWeeklyEntitlements(
    weekKey: string,
    options?: { version?: number; requireFinalized?: boolean },
  ): Promise<MentorshipWeeklyRewardsPayload> {
    const snapshot = await this.leaderboardService.getWeeklySnapshot(weekKey, options?.version);
    if (options?.requireFinalized && snapshot.status !== 'finalized') {
      throw new ChallengeError(409, 'Weekly standings are still provisional until the 24-hour freeze window closes');
    }

    const entries = snapshot.entries as Array<{ userId: string; rank: number; xp: number; tier: TierName }>;
    const entitlements: MentorshipRewardEntitlement[] = entries
      .filter(entry => entry.tier === 'top_10' || entry.tier === 'top_25')
      .map(entry => ({
        userId: entry.userId,
        rank: entry.rank,
        weeklyXp: entry.xp,
        tier: entry.tier,
        suggestedDiscountPercent: TIER_DISCOUNT_PERCENT[entry.tier],
      }));

    return {
      snapshotId: 'snapshotId' in snapshot ? String(snapshot.snapshotId) : `provisional:${snapshot.weekKey}`,
      weekKey: String(snapshot.weekKey),
      version: Number(snapshot.version),
      status: snapshot.status as 'provisional' | 'finalized' | 'superseded',
      policyVersion: Number(snapshot.policyVersion),
      eligiblePopulation: Number(snapshot.eligiblePopulation),
      frozenAt: snapshot.frozenAt as Date,
      entitlements,
    };
  }

  async publishToMentorship(
    endpoint: URL,
    weekKey: string,
    bearerToken?: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ delivered: boolean; snapshotId: string; version: number; count: number }> {
    const payload = await this.getWeeklyEntitlements(weekKey, { requireFinalized: true });
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `${payload.weekKey}:v${payload.version}`,
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new ChallengeError(503, `Mentorship reward delivery failed (HTTP ${response.status})`);
    }
    return {
      delivered: true,
      snapshotId: payload.snapshotId,
      version: payload.version,
      count: payload.entitlements.length,
    };
  }
}
