// Window resolution for the daily service. See the header comment of ./index.ts for the rules.
// Pure functions over the DailyRepo + utils/time.ts; no timers, no Discord.
import type { DailyRepo } from '../../db/database.js';
import type { DailyProblem } from '../../types.js';
import { DAY_SEC, getRotationWindow, nextRotationAt, type RotationWindow } from '../../utils/time.js';

export interface ResolvedWindow {
  window: RotationWindow;
  /** The saved problem of this window, or null when the window has none yet. */
  existing: DailyProblem | null;
}

/** Taipei calendar date (YYYY-MM-DD) of an instant. */
export function taipeiDate(sec: number): string {
  return getRotationWindow(sec, 0).dayKey;
}

/**
 * First `rotateHour` boundary strictly after `afterSec` that falls on a Taipei date later than `dayKey`.
 * The date condition keeps `dayKey` (the date a window starts on) unique when the hour is moved later.
 */
export function firstBoundaryAfter(afterSec: number, rotateHour: number, dayKey: string): number {
  let end = nextRotationAt(afterSec, rotateHour);
  while (taipeiDate(end) <= dayKey) end += DAY_SEC;
  return end;
}

/**
 * The window "today" is in for a guild.
 *  1. A saved problem whose stored window has not ended is the current one: its stored bounds win over
 *     whatever `rotateHour` says now (a settings change never cuts a running day short).
 *  2. Otherwise the window comes from `rotateHour`, but it never starts before the end of the previous
 *     saved window and never reuses its dayKey (only reachable when the hour was changed without a
 *     reschedule, e.g. directly in the database).
 */
export function resolveWindow(daily: DailyRepo, guildId: string, rotateHour: number, nowSec: number): ResolvedWindow {
  const latest = daily.latest(guildId);
  if (latest && nowSec < latest.windowEnd) {
    return { window: { dayKey: latest.dayKey, start: latest.windowStart, end: latest.windowEnd }, existing: latest };
  }
  const w = getRotationWindow(nowSec, rotateHour);
  if (!latest) return { window: w, existing: null };
  if (w.dayKey > latest.dayKey) {
    return { window: { dayKey: w.dayKey, start: Math.max(w.start, latest.windowEnd), end: w.end }, existing: null };
  }
  // Hour moved later without a reschedule: the computed window would reuse the latest dayKey.
  const start = latest.windowEnd;
  const dayKey = taipeiDate(start);
  return { window: { dayKey, start, end: firstBoundaryAfter(start, rotateHour, dayKey) }, existing: null };
}

/** Unix seconds of the next rotation for a guild (after any `reschedule` has been applied). */
export function nextRotationFor(daily: DailyRepo, guildId: string, rotateHour: number, nowSec: number): number {
  return resolveWindow(daily, guildId, rotateHour, nowSec).window.end;
}
