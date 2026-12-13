import { ChallengeError, record } from '../challenges/validation.js';
import type { XPService } from '../progression/service.js';

export interface CentralRosterEntry {
  userId: string;
  username?: string | null;
  displayName?: string | null;
  profileImage?: string | null;
  eligible?: boolean;
}

export class CentralRosterAdapter {
  constructor(
    private readonly xpService: XPService,
    private readonly onSynced?: (userId: string) => Promise<void>,
  ) {}

  async syncBatch(rawBody: unknown): Promise<{ synced: number; users: string[] }> {
    const body = record(rawBody, ['users']);
    if (!Array.isArray(body.users) || body.users.length === 0 || body.users.length > 500) {
      throw new ChallengeError(422, 'Provide between 1 and 500 roster users');
    }

    const syncedIds: string[] = [];
    for (const rawUser of body.users) {
      const entry = record(rawUser, ['userId', 'username', 'displayName', 'profileImage', 'eligible']);
      if (typeof entry.userId !== 'string' || !entry.userId.trim()) {
        throw new ChallengeError(422, 'Each roster entry requires a nonblank userId');
      }
      const userId = entry.userId.trim();
      await this.xpService.syncRoster(userId, {
        ...(entry.username !== undefined ? { username: entry.username } : {}),
        ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
        ...(entry.profileImage !== undefined ? { profileImage: entry.profileImage } : {}),
        ...(entry.eligible !== undefined ? { eligible: entry.eligible } : {}),
      });
      if (this.onSynced) {
        await this.onSynced(userId);
      }
      syncedIds.push(userId);
    }

    return { synced: syncedIds.length, users: syncedIds };
  }

  async pullAndSync(endpoint: URL, bearerToken?: string, fetchImpl: typeof fetch = fetch) {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new ChallengeError(503, `Central roster pull failed (HTTP ${response.status})`);
    }
    const payload = (await response.json()) as unknown;
    return this.syncBatch(payload);
  }
}
