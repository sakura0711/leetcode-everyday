// Picks the day's problem: pool -> LeetCode lists -> drop recent repeats -> uniform random.
import type { DailyRepo } from '../../db/database.js';
import type { GuildSettings, LeetCodeClient, LeetCodeProblem } from '../../types.js';

/** How many past days of a guild count as "recently used". */
export const RECENT_DAYS = 90;

/** LeetCode answered, but with no usable problem for the pool. Treated like an outage (retried). */
export class NoProblemsAvailableError extends Error {
  constructor(message = 'LeetCode returned no free problems for the configured difficulty pool') {
    super(message);
    this.name = 'NoProblemsAvailableError';
  }
}

export interface PickDeps {
  leetcode: Pick<LeetCodeClient, 'listProblems'>;
  daily: Pick<DailyRepo, 'recentSlugs'>;
  random: () => number;
}

function chooseUniform<T>(items: readonly T[], random: () => number): T {
  const i = Math.min(items.length - 1, Math.max(0, Math.floor(random() * items.length)));
  return items[i] as T;
}

/**
 * @param exclude slugs that must not be chosen even when the pool is exhausted (the problem being replaced).
 * @throws whatever `listProblems` throws, or NoProblemsAvailableError.
 */
export async function pickProblem(
  deps: PickDeps,
  settings: Pick<GuildSettings, 'guildId' | 'difficultyPool'>,
  exclude: readonly string[] = [],
): Promise<LeetCodeProblem> {
  const pool = [...new Set(settings.difficultyPool)];
  const lists = await Promise.all(pool.map((d) => deps.leetcode.listProblems(d)));

  const bySlug = new Map<string, LeetCodeProblem>();
  for (const p of lists.flat()) {
    if (!p.paidOnly && pool.includes(p.difficulty) && !bySlug.has(p.titleSlug)) bySlug.set(p.titleSlug, p);
  }
  const all = [...bySlug.values()];
  if (all.length === 0) throw new NoProblemsAvailableError();

  const recent = deps.daily.recentSlugs(settings.guildId, RECENT_DAYS);
  const blocked = new Set([...recent, ...exclude]);
  const fresh = all.filter((p) => !blocked.has(p.titleSlug));
  if (fresh.length > 0) return chooseUniform(fresh, deps.random);

  // Pool exhausted: allow repeats, but still avoid the replaced problem and the most recent one.
  const notExcluded = all.filter((p) => !exclude.includes(p.titleSlug));
  const base = notExcluded.length > 0 ? notExcluded : all;
  const notLatest = base.filter((p) => p.titleSlug !== recent[0]);
  return chooseUniform(notLatest.length > 0 ? notLatest : base, deps.random);
}
