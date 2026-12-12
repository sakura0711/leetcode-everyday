// "Who solved today's problem" service.
//
// Decisions (see classify.ts for the exact `unknown` rule):
// - The window comes from the stored DailyProblem (windowStart/windowEnd), never recomputed from settings,
//   so a rotateHour change cannot move a past day's window.
// - A user already present in `solves` for the day is `solved` with no API call.
// - Non-solved outcomes (not_solved and unknown, including API failures) are cached per
//   (guild, day, problem, username) for 60 s; solved outcomes are persisted instead. Concurrent identical
//   lookups share one request.
// - At most 3 LeetCode requests are in flight per checker.
// - A single user's failure never throws out of checkGuild.
// - `opts.now` is a millisecond clock (Date.now-compatible); it only drives the cache TTL.

import type { BotContext } from '../../context.js';
import { LeetCodeApiError, LeetCodeUserNotFoundError, type DailyProblem, type UserLink } from '../../types.js';
import {
  classify,
  RECENT_AC_LIMIT,
  REASON_API_ERROR,
  REASON_UNEXPECTED,
  REASON_USER_NOT_FOUND,
  type Classification,
} from './classify.js';
import { mapLimit } from './concurrency.js';
import type { SolveEntry, SolveReport } from './types.js';

export * from './types.js';
export { classify, RECENT_AC_LIMIT } from './classify.js';
export type { Classification } from './classify.js';
export { isValidLeetCodeUsername, USERNAME_MAX_LENGTH } from './username.js';
export { buildStatusView } from './render.js';
export type { StatusView, StatusField } from './render.js';

export const CHECK_CONCURRENCY = 3;
export const NOT_SOLVED_CACHE_TTL_MS = 60_000;

export type SolveCheckerContext = Pick<BotContext, 'db' | 'leetcode' | 'daily'>;

export interface SolveChecker {
  checkGuild(guildId: string): Promise<SolveReport>;
}

interface CacheEntry {
  outcome: Classification;
  expiresAt: number;
}

export function createSolveChecker(ctx: SolveCheckerContext, opts: { now?: () => number } = {}): SolveChecker {
  const now = opts.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<Classification>>();

  const fetchOutcome = async (problem: DailyProblem, username: string): Promise<Classification> => {
    try {
      const subs = await ctx.leetcode.getRecentAc(username, RECENT_AC_LIMIT);
      return classify(subs, problem, RECENT_AC_LIMIT);
    } catch (err) {
      if (err instanceof LeetCodeUserNotFoundError) return { state: 'unknown', reason: REASON_USER_NOT_FOUND };
      if (err instanceof LeetCodeApiError) return { state: 'unknown', reason: REASON_API_ERROR };
      console.error('[solve] unexpected error while checking', username, err);
      return { state: 'unknown', reason: REASON_UNEXPECTED };
    }
  };

  const lookup = (problem: DailyProblem, username: string): Promise<Classification> => {
    const key = `${problem.guildId}|${problem.dayKey}|${problem.titleSlug}|${username}`;
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return Promise.resolve(hit.outcome);
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = fetchOutcome(problem, username)
      .then((outcome) => {
        if (outcome.state !== 'solved') cache.set(key, { outcome, expiresAt: now() + NOT_SOLVED_CACHE_TTL_MS });
        return outcome;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  const pruneCache = (): void => {
    const t = now();
    for (const [k, v] of cache) if (v.expiresAt <= t) cache.delete(k);
  };

  const checkUser = async (
    guildId: string,
    problem: DailyProblem,
    link: UserLink,
    recorded: ReadonlyMap<string, number>,
  ): Promise<SolveEntry> => {
    const base = { discordUserId: link.discordUserId, leetcodeUsername: link.leetcodeUsername };
    const already = recorded.get(link.discordUserId);
    if (already !== undefined) return { ...base, state: 'solved', solvedAt: already };

    const outcome = await lookup(problem, link.leetcodeUsername);
    if (outcome.state === 'solved') {
      try {
        // A forced rotation may have replaced the problem while LeetCode was answering. Records are keyed by
        // dayKey only, so writing one now would credit the user with the new problem.
        const current = ctx.db.daily.get(guildId, problem.dayKey);
        if (!current || current.titleSlug === problem.titleSlug) {
          ctx.db.solves.record({ guildId, dayKey: problem.dayKey, discordUserId: link.discordUserId, solvedAt: outcome.solvedAt });
        }
      } catch (err) {
        console.error('[solve] failed to persist solve record', err);
      }
      return { ...base, state: 'solved', solvedAt: outcome.solvedAt };
    }
    if (outcome.state === 'unknown') return { ...base, state: 'unknown', reason: outcome.reason };
    return { ...base, state: 'not_solved' };
  };

  return {
    async checkGuild(guildId) {
      const problem = await ctx.daily.ensureToday(guildId);
      if (!problem) return { problem: null, users: [] };
      pruneCache();
      const links = ctx.db.links.listByGuild(guildId);
      const recorded = new Map(ctx.db.solves.listForDay(guildId, problem.dayKey).map((r) => [r.discordUserId, r.solvedAt]));
      const users = await mapLimit(links, CHECK_CONCURRENCY, (link) => checkUser(guildId, problem, link, recorded));
      return { problem, users };
    },
  };
}

const checkers = new WeakMap<object, SolveChecker>();

/** One checker (and therefore one cache) per bot context, shared by all commands. */
export function getSolveChecker(ctx: BotContext): SolveChecker {
  let checker = checkers.get(ctx);
  if (!checker) {
    checker = createSolveChecker(ctx);
    checkers.set(ctx, checker);
  }
  return checker;
}
