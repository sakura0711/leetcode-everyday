// "Who solved today's problem" service.
//
// Decisions (see classify.ts for the exact `unknown` rule):
// - The window comes from the stored DailyProblem (windowStart/windowEnd), never recomputed from settings,
//   so a rotateHour change cannot move a past day's window.
// - A user already present in `solves` for the day is `solved` with no API call.
// - Extra problems of the day (db.extras) are checked with exactly the same rules as the main problem; their
//   solves are stored separately.
// - A user's submissions are fetched at most once per check, and not at all when every problem is already recorded
//   or freshly cached. Whenever a fetch is needed, every unrecorded problem is re-classified from that fresh list;
//   if the fetch fails, problems that still have a fresh cache entry keep it.
// - Non-solved outcomes (not_solved and unknown, including API failures) are cached per
//   (guild, day, problem, username) for 60 s; solved outcomes are persisted instead. Concurrent fetches of the
//   same username share one request.
// - At most 3 LeetCode requests are in flight per checkGuild call.
// - A single user's failure never throws out of checkGuild.
// - `opts.now` is a millisecond clock (Date.now-compatible); it only drives the cache TTL.

import type { BotContext } from '../../context.js';
import {
  LeetCodeApiError,
  LeetCodeUserNotFoundError,
  type AcSubmission,
  type DailyProblem,
  type SolveRecord,
  type UserLink,
} from '../../types.js';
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
export { buildStatusView, buildProgressViews } from './render.js';
export type { StatusView, StatusField, ProgressView } from './render.js';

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

/** Result of one getRecentAc call: the list, or the outcome every problem gets because the call failed. */
type Fetched = { ok: true; subs: AcSubmission[] } | { ok: false; failure: Classification };

/** One problem to check, with its already-recorded solves (discordUserId -> solvedAt). */
interface Task {
  problem: DailyProblem;
  recorded: ReadonlyMap<string, number>;
  record(discordUserId: string, solvedAt: number): void;
}

const toRecorded = (rows: SolveRecord[]): Map<string, number> => new Map(rows.map((r) => [r.discordUserId, r.solvedAt]));

export function createSolveChecker(ctx: SolveCheckerContext, opts: { now?: () => number } = {}): SolveChecker {
  const now = opts.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<Fetched>>();

  const fetchSubs = async (username: string): Promise<Fetched> => {
    try {
      return { ok: true, subs: await ctx.leetcode.getRecentAc(username, RECENT_AC_LIMIT) };
    } catch (err) {
      let reason = REASON_UNEXPECTED;
      if (err instanceof LeetCodeUserNotFoundError) reason = REASON_USER_NOT_FOUND;
      else if (err instanceof LeetCodeApiError) reason = REASON_API_ERROR;
      else console.error('[solve] unexpected error while checking', username, err);
      return { ok: false, failure: { state: 'unknown', reason } };
    }
  };

  const sharedFetch = (username: string): Promise<Fetched> => {
    let pending = inflight.get(username);
    if (!pending) {
      pending = fetchSubs(username).finally(() => inflight.delete(username));
      inflight.set(username, pending);
    }
    return pending;
  };

  const cacheKey = (p: DailyProblem, username: string): string => `${p.guildId}|${p.dayKey}|${p.titleSlug}|${username}`;

  const cachedOutcome = (key: string): Classification | undefined => {
    const hit = cache.get(key);
    return hit && hit.expiresAt > now() ? hit.outcome : undefined;
  };

  const pruneCache = (): void => {
    const t = now();
    for (const [k, v] of cache) if (v.expiresAt <= t) cache.delete(k);
  };

  /** Classify one user against every task; returns one entry per task, in task order. */
  const checkUser = async (
    link: UserLink,
    tasks: readonly Task[],
    fetchOnce: (username: string) => Promise<Fetched>,
  ): Promise<SolveEntry[]> => {
    const { discordUserId, leetcodeUsername } = link;
    const outcomes: (Classification | undefined)[] = tasks.map((t) => {
      const solvedAt = t.recorded.get(discordUserId);
      if (solvedAt !== undefined) return { state: 'solved', solvedAt };
      return cachedOutcome(cacheKey(t.problem, leetcodeUsername));
    });

    if (outcomes.includes(undefined)) {
      const fetched = await fetchOnce(leetcodeUsername);
      tasks.forEach((task, i) => {
        if (task.recorded.has(discordUserId)) return;
        let outcome: Classification;
        if (fetched.ok) outcome = classify(fetched.subs, task.problem, RECENT_AC_LIMIT);
        else if (outcomes[i] === undefined) outcome = fetched.failure;
        else return;
        outcomes[i] = outcome;
        if (outcome.state !== 'solved') {
          cache.set(cacheKey(task.problem, leetcodeUsername), { outcome, expiresAt: now() + NOT_SOLVED_CACHE_TTL_MS });
          return;
        }
        try {
          task.record(discordUserId, outcome.solvedAt);
        } catch (err) {
          console.error('[solve] failed to persist solve record', err);
        }
      });
    }

    return outcomes.map((outcome) => ({ discordUserId, leetcodeUsername, ...(outcome as Classification) }));
  };

  return {
    async checkGuild(guildId) {
      const problem = await ctx.daily.ensureToday(guildId);
      if (!problem) return { problem: null, users: [], extras: [] };
      pruneCache();
      const { dayKey } = problem;
      const links = ctx.db.links.listByGuild(guildId);
      const extras = ctx.db.extras.list(guildId, dayKey);
      const tasks: Task[] = [
        {
          problem,
          recorded: toRecorded(ctx.db.solves.listForDay(guildId, dayKey)),
          // A forced rotation may have replaced the problem while LeetCode was answering. Records are keyed by
          // dayKey only, so writing one now would credit the user with the new problem.
          record: (discordUserId, solvedAt) => {
            const current = ctx.db.daily.get(guildId, dayKey);
            if (!current || current.titleSlug === problem.titleSlug) {
              ctx.db.solves.record({ guildId, dayKey, discordUserId, solvedAt });
            }
          },
        },
        ...extras.map(
          (extra): Task => ({
            problem: extra,
            recorded: toRecorded(ctx.db.extras.listSolves(guildId, dayKey, extra.titleSlug)),
            record: (discordUserId, solvedAt) =>
              void ctx.db.extras.recordSolve({ guildId, dayKey, titleSlug: extra.titleSlug, discordUserId, solvedAt }),
          }),
        ),
      ];

      // Per-check memo: two members linked to the same LeetCode account still cost one request.
      const memo = new Map<string, Promise<Fetched>>();
      const fetchOnce = (username: string): Promise<Fetched> => {
        let p = memo.get(username);
        if (!p) memo.set(username, (p = sharedFetch(username)));
        return p;
      };
      const perUser = await mapLimit(links, CHECK_CONCURRENCY, (link) => checkUser(link, tasks, fetchOnce));
      const column = (i: number): SolveEntry[] => perUser.map((entries) => entries[i] as SolveEntry);

      return { problem, users: column(0), extras: extras.map((extra, i) => ({ problem: extra, users: column(i + 1) })) };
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
