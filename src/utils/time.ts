// Time model: all instants are Unix seconds. Taipei is a fixed UTC+8 (no DST), so plain arithmetic is exact.
// A "rotation window" is [start, start + 86400) where start is a Taipei wall-clock `rotateHour:00`.

export const TAIPEI_OFFSET_SEC = 8 * 3600;
export const DAY_SEC = 86400;

export interface RotationWindow {
  /** Taipei date (YYYY-MM-DD) on which the window starts. */
  dayKey: string;
  /** Unix seconds, inclusive. */
  start: number;
  /** Unix seconds, exclusive. */
  end: number;
}

export function assertRotateHour(hour: number): void {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError(`rotateHour must be an integer 0-23, got ${hour}`);
  }
}

/** The rotation window that contains `nowSec`. */
export function getRotationWindow(nowSec: number, rotateHour: number): RotationWindow {
  assertRotateHour(rotateHour);
  const shifted = nowSec + TAIPEI_OFFSET_SEC - rotateHour * 3600;
  const dayStartShifted = Math.floor(shifted / DAY_SEC) * DAY_SEC;
  const start = dayStartShifted + rotateHour * 3600 - TAIPEI_OFFSET_SEC;
  return {
    dayKey: new Date(dayStartShifted * 1000).toISOString().slice(0, 10),
    start,
    end: start + DAY_SEC,
  };
}

/** Unix seconds of the next rotation boundary strictly after `nowSec`. */
export function nextRotationAt(nowSec: number, rotateHour: number): number {
  return getRotationWindow(nowSec, rotateHour).end;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** "2026-12-11 08:00" in Taipei time, for messages. */
export function formatTaipei(sec: number): string {
  return new Date((sec + TAIPEI_OFFSET_SEC) * 1000).toISOString().slice(0, 16).replace('T', ' ');
}
