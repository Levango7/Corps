/** 一周毫秒数；周键与回访窗口共用，避免两处各写一份。 */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** ISO 周一开始的日期，作为同一工作区一周内的幂等键。 */
export function weeklyDelegationId(now = new Date()): string {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const offset = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - offset);
  return `weekly-${day.toISOString().slice(0, 10)}`;
}

/** 上一 ISO 周的委托键；回访只回看上一周，不做无限回溯。 */
export function previousWeeklyDelegationId(now = new Date()): string {
  return weeklyDelegationId(new Date(now.getTime() - WEEK_MS));
}
