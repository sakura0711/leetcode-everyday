// Picks the day's problem: pool -> LeetCode lists -> drop recent repeats -> uniform random.
import type { DailyRepo, ExtraRepo } from '../../db/database.js';
import { MAX_EXTRAS_PER_DAY, type GuildSettings, type LeetCodeClient, type LeetCodeProblem } from '../../types.js';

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
  extras: Pick<ExtraRepo, 'recentSlugs'>;
  random: () => number;
}

function chooseUniform<T>(items: readonly T[], random: () => number): T {
  const i = Math.min(items.length - 1, Math.max(0, Math.floor(random() * items.length)));
  return items[i] as T;
}

export interface PickConstraints {
  /** Never chosen (today's other problems). */
  never?: readonly string[];
  /** Chosen only if nothing else exists (the main problem being replaced). */
  avoid?: readonly string[];
}

/**
 * @throws whatever `listProblems` throws, or NoProblemsAvailableError.
 */
export async function pickProblem(
  deps: PickDeps,
  settings: Pick<GuildSettings, 'guildId' | 'difficultyPool'>,
  { never = [], avoid = [] }: PickConstraints = {},
): Promise<LeetCodeProblem> {
  const pool = [...new Set(settings.difficultyPool)];
  const lists = await Promise.all(pool.map((d) => deps.leetcode.listProblems(d)));

  const bySlug = new Map<string, LeetCodeProblem>();
  for (const p of lists.flat()) {
    if (!p.paidOnly && pool.includes(p.difficulty) && !bySlug.has(p.titleSlug)) bySlug.set(p.titleSlug, p);
  }
  for (const slug of never) bySlug.delete(slug);
  const all = [...bySlug.values()];
  if (all.length === 0) throw new NoProblemsAvailableError();

  const recent = deps.daily.recentSlugs(settings.guildId, RECENT_DAYS);
  const recentExtras = deps.extras.recentSlugs(settings.guildId, RECENT_DAYS * MAX_EXTRAS_PER_DAY);
  const blocked = new Set([...recent, ...recentExtras, ...avoid]);
  const fresh = all.filter((p) => !blocked.has(p.titleSlug));
  if (fresh.length > 0) return chooseUniform(fresh, deps.random);

  // Pool exhausted: allow repeats, but still avoid the replaced problem and the most recent one.
  const notAvoided = all.filter((p) => !avoid.includes(p.titleSlug));
  const base = notAvoided.length > 0 ? notAvoided : all;
  const notLatest = base.filter((p) => p.titleSlug !== recent[0]);
  return chooseUniform(notLatest.length > 0 ? notLatest : base, deps.random);
}
