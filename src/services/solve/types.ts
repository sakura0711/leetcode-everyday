import type { DailyProblem } from '../../types.js';

export type SolveState = 'solved' | 'not_solved' | 'unknown';

export interface SolveEntry {
  discordUserId: string;
  leetcodeUsername: string;
  state: SolveState;
  /** Unix seconds of the earliest accepted submission inside the window. Only set when state is 'solved'. */
  solvedAt?: number;
  /** User-facing zh-TW explanation. Only set when state is 'unknown'. */
  reason?: string;
}

export interface SolveReport {
  /** null when the guild has no problem for the current window yet (nothing to check). */
  problem: DailyProblem | null;
  /** One entry per linked user, in link order. Empty when `problem` is null. */
  users: SolveEntry[];
}
