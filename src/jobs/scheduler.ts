import { utcWeekWindow } from '../leaderboard/periods.js';
import type { LeaderboardService } from '../leaderboard/service.js';
import type { RetentionService } from '../retention/service.js';

export interface SchedulerOptions {
  outboxIntervalMs?: number;
  snapshotIntervalMs?: number;
  retentionIntervalMs?: number;
  enableRetention?: boolean;
}

export class BackgroundScheduler {
  private readonly timers: NodeJS.Timeout[] = [];
  private runningOutbox = false;
  private runningSnapshot = false;
  private runningRetention = false;

  constructor(
    private readonly leaderboardService: Pick<LeaderboardService, 'flushOutbox' | 'finalizeWeeklySnapshot'>,
    private readonly retentionService: Pick<RetentionService, 'runRetentionPass'>,
    private readonly options: SchedulerOptions = {},
  ) {}

  async tickOutbox(now = new Date()): Promise<void> {
    if (this.runningOutbox) return;
    this.runningOutbox = true;
    try {
      await this.leaderboardService.flushOutbox(now);
    } catch (error) {
      console.warn('Outbox reconciliation tick failed:', error instanceof Error ? error.message : 'Unknown error');
    } finally {
      this.runningOutbox = false;
    }
  }

  async tickWeeklySnapshot(now = new Date()): Promise<void> {
    if (this.runningSnapshot) return;
    this.runningSnapshot = true;
    try {
      const currentWeek = utcWeekWindow(now);
      const previousWeekDate = new Date(currentWeek.start.getTime() - 86_400_000);
      const previousWeek = utcWeekWindow(previousWeekDate);
      if (now.getTime() >= previousWeek.freezeAt.getTime()) {
        await this.leaderboardService.finalizeWeeklySnapshot(previousWeek.key, now, false);
      }
    } catch (error) {
      console.warn('Weekly snapshot tick failed:', error instanceof Error ? error.message : 'Unknown error');
    } finally {
      this.runningSnapshot = false;
    }
  }

  async tickRetention(now = new Date()): Promise<void> {
    if (this.runningRetention) return;
    this.runningRetention = true;
    try {
      await this.retentionService.runRetentionPass(now);
    } catch (error) {
      console.warn('Retention pass tick failed:', error instanceof Error ? error.message : 'Unknown error');
    } finally {
      this.runningRetention = false;
    }
  }

  start(): void {
    const outboxTimer = setInterval(() => { void this.tickOutbox(); }, this.options.outboxIntervalMs ?? 15_000);
    outboxTimer.unref();
    this.timers.push(outboxTimer);

    const snapshotTimer = setInterval(() => { void this.tickWeeklySnapshot(); }, this.options.snapshotIntervalMs ?? 300_000);
    snapshotTimer.unref();
    this.timers.push(snapshotTimer);

    if (this.options.enableRetention) {
      const retentionTimer = setInterval(() => { void this.tickRetention(); }, this.options.retentionIntervalMs ?? 3_600_000);
      retentionTimer.unref();
      this.timers.push(retentionTimer);
    }
  }

  stop(): void {
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers.length = 0;
  }
}
