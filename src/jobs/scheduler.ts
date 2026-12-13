import { utcWeekWindow } from '../leaderboard/periods.js';
import type { LeaderboardService, PublishResult } from '../leaderboard/service.js';
import type { RetentionService } from '../retention/service.js';

export interface SchedulerOptions {
  leaderboardCheckIntervalMs?: number;
  snapshotIntervalMs?: number;
  retentionIntervalMs?: number;
  enableRetention?: boolean;
  onLeaderboardPublished?: (result: PublishResult) => void;
}

export class BackgroundScheduler {
  private readonly timers: NodeJS.Timeout[] = [];
  private runningLeaderboard = false;
  private runningSnapshot = false;
  private runningRetention = false;

  constructor(
    private readonly leaderboardService: Pick<LeaderboardService, 'publishDailySnapshots' | 'getWeeklySnapshot'>,
    private readonly retentionService: Pick<RetentionService, 'runRetentionPass'>,
    private readonly options: SchedulerOptions = {},
  ) {}

  async tickDailyLeaderboard(now = new Date()): Promise<void> {
    if (this.runningLeaderboard) return;
    this.runningLeaderboard = true;
    try {
      const result = await this.leaderboardService.publishDailySnapshots(now, { force: false });
      if (result.published) {
        this.options.onLeaderboardPublished?.(result);
      }
    } catch (error) {
      console.warn('Daily leaderboard publication tick failed:', error instanceof Error ? error.message : 'Unknown error');
    } finally {
      this.runningLeaderboard = false;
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
        await this.leaderboardService.getWeeklySnapshot(previousWeek.key, undefined, now);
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
    // Recover missed publications or initialize the first snapshot immediately on startup.
    void this.tickDailyLeaderboard();

    const lbTimer = setInterval(() => { void this.tickDailyLeaderboard(); }, this.options.leaderboardCheckIntervalMs ?? 60_000);
    lbTimer.unref();
    this.timers.push(lbTimer);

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
