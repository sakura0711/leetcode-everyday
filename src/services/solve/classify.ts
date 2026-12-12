// Pure decision logic: given a user's recent AC submissions and the day's problem, what can we conclude?
//
// Rule for "unknown" (documented per docs/ARCHITECTURE.md, "Open design points"):
// LeetCode only exposes the newest ~20 accepted submissions, so a missing match proves "not solved" only when the
// returned history reaches back to (or past) the start of the window. With a list `subs` requested with `limit`:
//   0. an EMPTY list is unknown: LeetCode returns [] both for a private profile and for a user with no visible
//      submissions, and the client cannot tell them apart (it only throws UserNotFound for a nonexistent name);
//   1. a matching submission with windowStart <= timestamp < windowEnd  -> solved (earliest one wins);
//   2. otherwise, unknown if the oldest returned submission is NEWER than windowStart
//      (timestamp > windowStart: the history starts inside the window, anything earlier is invisible);
//   3. otherwise, unknown if the list is full-size (length >= limit) and no submission is OLDER than windowStart
//      (i.e. the list may have been cut off exactly at the window start);
//   4. otherwise not_solved (a non-empty history that reaches back to the window start, with no match).

import type { AcSubmission, DailyProblem } from '../../types.js';

/** How many recent AC submissions the checker asks LeetCode for. */
export const RECENT_AC_LIMIT = 20;

export const REASON_HISTORY_TOO_SHORT = '近期提交紀錄不足以涵蓋今日時段，無法確認';
export const REASON_NO_VISIBLE_AC = '沒有可見的 AC 紀錄，請確認個人檔案為公開（或尚未解過任何題目）';
export const REASON_USER_NOT_FOUND = '找不到此 LeetCode 帳號，請檢查使用者名稱是否正確，或將個人檔案設為公開';
export const REASON_API_ERROR = 'LeetCode 暫時無法查詢，請稍後再試';
export const REASON_UNEXPECTED = '查詢時發生未預期的錯誤';

export type Classification =
  | { state: 'solved'; solvedAt: number }
  | { state: 'not_solved' }
  | { state: 'unknown'; reason: string };

export type ProblemWindow = Pick<DailyProblem, 'titleSlug' | 'windowStart' | 'windowEnd'>;

export function classify(
  submissions: readonly AcSubmission[],
  problem: ProblemWindow,
  limit: number = RECENT_AC_LIMIT,
): Classification {
  let solvedAt: number | undefined;
  for (const s of submissions) {
    if (s.titleSlug !== problem.titleSlug) continue;
    if (s.timestamp < problem.windowStart || s.timestamp >= problem.windowEnd) continue;
    if (solvedAt === undefined || s.timestamp < solvedAt) solvedAt = s.timestamp;
  }
  if (solvedAt !== undefined) return { state: 'solved', solvedAt };

  if (submissions.length === 0) return { state: 'unknown', reason: REASON_NO_VISIBLE_AC };

  {
    let oldest = Infinity;
    let anyBefore = false;
    for (const s of submissions) {
      if (s.timestamp < oldest) oldest = s.timestamp;
      if (s.timestamp < problem.windowStart) anyBefore = true;
    }
    if (oldest > problem.windowStart) return { state: 'unknown', reason: REASON_HISTORY_TOO_SHORT };
    if (submissions.length >= limit && !anyBefore) return { state: 'unknown', reason: REASON_HISTORY_TOO_SHORT };
  }
  return { state: 'not_solved' };
}
