// Shared contracts. Every feature module codes against these types.
// Changing a type here affects every module: do it only in the foundation, not in a feature session.

export type Difficulty = 'EASY' | 'MEDIUM' | 'HARD';
export const ALL_DIFFICULTIES: readonly Difficulty[] = ['EASY', 'MEDIUM', 'HARD'];

export interface LeetCodeProblem {
  frontendId: string;
  title: string;
  titleSlug: string;
  difficulty: Difficulty;
  paidOnly: boolean;
  url: string;
  topicTags: string[];
}

export interface AcSubmission {
  id: string;
  title: string;
  titleSlug: string;
  /** Unix seconds. */
  timestamp: number;
}

/** Thrown by LeetCodeClient when the username does not exist or the profile is not public. */
export class LeetCodeUserNotFoundError extends Error {
  constructor(public readonly username: string) {
    super(`LeetCode user not found or profile is private: ${username}`);
    this.name = 'LeetCodeUserNotFoundError';
  }
}

/** Thrown by LeetCodeClient for HTTP/GraphQL/rate-limit failures. */
export class LeetCodeApiError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'LeetCodeApiError';
  }
}

export interface LeetCodeClient {
  /** All free (non-paid-only) problems of one difficulty. Implementations must cache (suggested TTL: 6h). */
  listProblems(difficulty: Difficulty): Promise<LeetCodeProblem[]>;
  getProblem(titleSlug: string): Promise<LeetCodeProblem | null>;
  /**
   * Recent accepted submissions, newest first. LeetCode only exposes ~20, so callers must treat
   * "oldest returned submission is newer than the window start" as "cannot be certain".
   * @throws LeetCodeUserNotFoundError | LeetCodeApiError
   */
  getRecentAc(username: string, limit?: number): Promise<AcSubmission[]>;
}

export interface GuildSettings {
  guildId: string;
  /** Channel that receives the daily post. null = not configured yet. */
  channelId: string | null;
  /** 0-23, Asia/Taipei. The day's problem rotates at this hour. */
  rotateHour: number;
  /** Non-empty subset of difficulties the daily problem is drawn from. */
  difficultyPool: Difficulty[];
  mentionRoleId: string | null;
  /** false = do not rotate/post. */
  enabled: boolean;
}

export interface DailyProblem {
  guildId: string;
  /** Taipei calendar date (YYYY-MM-DD) of the rotation window's start. See utils/time.ts. */
  dayKey: string;
  /** Unix seconds, inclusive. */
  windowStart: number;
  /** Unix seconds, exclusive. */
  windowEnd: number;
  titleSlug: string;
  frontendId: string;
  title: string;
  difficulty: Difficulty;
  url: string;
  /** Discord message id of the announcement, if one was posted. */
  messageId: string | null;
}

export interface UserLink {
  guildId: string;
  discordUserId: string;
  leetcodeUsername: string;
}

export interface SolveRecord {
  guildId: string;
  dayKey: string;
  discordUserId: string;
  /** Unix seconds of the accepted submission. */
  solvedAt: number;
}

/** Owned by the daily-rotation module. Other modules call it, never re-implement it. */
export interface DailyService {
  /** Start timers for all enabled guilds. Called once on ClientReady. */
  start(): void;
  stop(): void;
  /** Call after channelId / rotateHour / enabled / difficultyPool changed so timers are recomputed. */
  reschedule(guildId: string): void;
  /**
   * Return today's problem for the guild, creating (but NOT announcing) it if the current window has none.
   * Returns null when the guild has no usable pool/problem.
   */
  ensureToday(guildId: string): Promise<DailyProblem | null>;
  /**
   * Pick a problem for the current window and (unless announce === false) post it to the guild channel.
   * force === true replaces an existing problem of the current window.
   */
  rotate(guildId: string, opts?: { force?: boolean; announce?: boolean }): Promise<DailyProblem | null>;
  /**
   * Add one EXTRA problem to the current day and post it, leaving the main problem and earlier extras
   * untouched. Makes sure the main problem exists (and is announced) first. Returns null when the day
   * already has MAX_EXTRAS_PER_DAY extras or no unused problem can be picked.
   */
  addExtra(guildId: string): Promise<DailyProblem | null>;
}

/** Upper bound of extra problems per guild per day (spam guard). */
export const MAX_EXTRAS_PER_DAY = 5;
