export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function utcDayRange(date: Date): { key: string; start: Date; end: Date } {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
  const end = new Date(start.getTime() + 86_400_000);
  return { key: utcDayKey(start), start, end };
}

export function utcWeekWindow(date: Date): { key: string; start: Date; end: Date; freezeAt: Date } {
  const dayOfWeek = date.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const start = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() - daysSinceMonday,
    0, 0, 0, 0,
  ));
  const end = new Date(start.getTime() + 7 * 86_400_000);
  const freezeAt = new Date(end.getTime() + 86_400_000); // Freeze 24h after Monday 00:00 UTC close.
  return { key: utcDayKey(start), start, end, freezeAt };
}

export function parseWeekKey(weekKey: string): { key: string; start: Date; end: Date; freezeAt: Date } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekKey)) return null;
  const parsed = new Date(`${weekKey}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || utcDayKey(parsed) !== weekKey || parsed.getUTCDay() !== 1) {
    return null;
  }
  const end = new Date(parsed.getTime() + 7 * 86_400_000);
  const freezeAt = new Date(end.getTime() + 86_400_000);
  return { key: weekKey, start: parsed, end, freezeAt };
}

export function utcMonthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function utcMonthRange(date: Date): { key: string; start: Date; end: Date } {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { key: utcMonthKey(start), start, end };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
  const rawHour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: get('minute'),
    second: get('second'),
  };
}

function resolveZonedInstant(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  // Iterative fixed-point resolution handles arbitrary UTC offsets (including Asia/Colombo +05:30 and DST zones).
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const targetMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    const p = zonedParts(new Date(guess), timeZone);
    const actualMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetMs - actualMs;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function dailyScheduleWindow(
  now: Date,
  timeZone = 'Asia/Colombo',
  hour = 0,
  minute = 0,
): { scheduleKey: string; cutoffAt: Date; nextScheduledAt: Date; timeZone: string } {
  const p = zonedParts(now, timeZone);
  const todayTarget = resolveZonedInstant(p.year, p.month, p.day, hour, minute, timeZone);
  let cutoffAt: Date;
  let nextScheduledAt: Date;
  if (now.getTime() >= todayTarget.getTime()) {
    cutoffAt = todayTarget;
    const tomorrowUtc = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    nextScheduledAt = resolveZonedInstant(
      tomorrowUtc.getUTCFullYear(),
      tomorrowUtc.getUTCMonth() + 1,
      tomorrowUtc.getUTCDate(),
      hour,
      minute,
      timeZone,
    );
  } else {
    nextScheduledAt = todayTarget;
    const yesterdayUtc = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
    cutoffAt = resolveZonedInstant(
      yesterdayUtc.getUTCFullYear(),
      yesterdayUtc.getUTCMonth() + 1,
      yesterdayUtc.getUTCDate(),
      hour,
      minute,
      timeZone,
    );
  }
  const cp = zonedParts(cutoffAt, timeZone);
  const scheduleKey = `${cp.year}-${String(cp.month).padStart(2, '0')}-${String(cp.day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { scheduleKey, cutoffAt, nextScheduledAt, timeZone };
}
