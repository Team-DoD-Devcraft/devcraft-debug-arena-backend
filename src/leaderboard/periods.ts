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
