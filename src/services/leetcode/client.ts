// Real LeetCodeClient. See queries.ts for the verified GraphQL contract and server limits.
import type { Config } from '../../config.js';
import {
  ALL_DIFFICULTIES,
  LeetCodeApiError,
  LeetCodeUserNotFoundError,
  type AcSubmission,
  type Difficulty,
  type LeetCodeClient,
  type LeetCodeProblem,
} from '../../types.js';
import {
  MAX_PAGE_SIZE,
  MAX_RECENT_AC,
  PROBLEM_LIST_QUERY,
  QUESTION_QUERY,
  RECENT_AC_QUERY,
  USER_EXISTS_QUERY,
  type ProblemListData,
  type QuestionData,
  type RawTag,
  type RecentAcData,
  type UserExistsData,
} from './queries.js';
import { LeetCodeTransport, unwrap, type FetchLike } from './transport.js';

export interface LeetCodeClientOptions {
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: FetchLike;
  /** Wall clock in ms. Defaults to Date.now. */
  now?: () => number;
  /** Delay function used for backoff and request spacing. Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Max requests in flight. Default 2. */
  maxConcurrent?: number;
  /** Minimum gap between request starts in ms. Default 250. */
  minSpacingMs?: number;
  /** Retries for 429 / 5xx / network errors. Default 2. */
  maxRetries?: number;
  /** First backoff delay in ms (doubles each retry). Default 500. */
  backoffBaseMs?: number;
  /** Problem-list cache TTL in ms. Default 6 h. */
  problemsTtlMs?: number;
  /** Per-username recent-AC cache TTL in ms. Default 30 s. */
  recentAcTtlMs?: number;
  requestTimeoutMs?: number;
}

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PROBLEMS_TTL_MS = 6 * 60 * 60 * 1000;
const RECENT_AC_TTL_MS = 30 * 1000;
/** Safety net against an endless pagination loop (4138 problems / 100 = 42 pages today). */
const MAX_PAGES = 200;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

interface Cached<T> {
  value: T;
  expiresAt: number;
}

function toDifficulty(raw: unknown): Difficulty | null {
  const up = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return (ALL_DIFFICULTIES as readonly string[]).includes(up) ? (up as Difficulty) : null;
}

function tagNames(tags: RawTag[] | null | undefined): string[] {
  return (tags ?? []).map((t) => t.name).filter((n): n is string => typeof n === 'string' && n !== '');
}

export function createLeetCodeClient(config: Config, options: LeetCodeClientOptions = {}): LeetCodeClient {
  const baseUrl = config.leetcodeBaseUrl.replace(/\/+$/, '');
  const now = options.now ?? Date.now;
  const problemsTtl = options.problemsTtlMs ?? PROBLEMS_TTL_MS;
  const recentAcTtl = options.recentAcTtlMs ?? RECENT_AC_TTL_MS;

  const transport = new LeetCodeTransport({
    baseUrl,
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    now,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    maxConcurrent: options.maxConcurrent ?? 2,
    minSpacingMs: options.minSpacingMs ?? 250,
    maxRetries: options.maxRetries ?? 2,
    backoffBaseMs: options.backoffBaseMs ?? 500,
    maxRetryDelayMs: 30_000,
    requestTimeoutMs: options.requestTimeoutMs ?? 15_000,
    userAgent: DEFAULT_USER_AGENT,
  });

  const problemUrl = (titleSlug: string) => `${baseUrl}/problems/${titleSlug}/`;

  // ---- listProblems ----

  const problemCache = new Map<Difficulty, Cached<LeetCodeProblem[]>>();
  const problemInFlight = new Map<Difficulty, Promise<LeetCodeProblem[]>>();

  async function loadProblems(difficulty: Difficulty): Promise<LeetCodeProblem[]> {
    const bySlug = new Map<string, LeetCodeProblem>();
    let skip = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = unwrap(
        await transport.post<ProblemListData>(PROBLEM_LIST_QUERY, {
          categorySlug: '',
          skip,
          limit: MAX_PAGE_SIZE,
          filters: { difficulty },
        }),
      );
      const list = data.problemsetQuestionList;
      if (!list || !Array.isArray(list.questions)) {
        throw new LeetCodeApiError('LeetCode problem list response had an unexpected shape');
      }
      const rows = list.questions;
      for (const q of rows) {
        if (q.paidOnly !== false || !q.titleSlug || !q.title) continue; // free problems only
        if (toDifficulty(q.difficulty) !== difficulty) continue;
        bySlug.set(q.titleSlug, {
          frontendId: String(q.frontendQuestionId ?? ''),
          title: q.title,
          titleSlug: q.titleSlug,
          difficulty,
          paidOnly: false,
          url: problemUrl(q.titleSlug),
          topicTags: tagNames(q.topicTags),
        });
      }
      skip += rows.length;
      const total = typeof list.total === 'number' ? list.total : 0;
      if (rows.length === 0 || skip >= total) break;
    }
    return [...bySlug.values()];
  }

  async function listProblems(difficulty: Difficulty): Promise<LeetCodeProblem[]> {
    if (!(ALL_DIFFICULTIES as readonly string[]).includes(difficulty)) {
      throw new LeetCodeApiError(`Unknown difficulty: ${String(difficulty)}`);
    }
    const hit = problemCache.get(difficulty);
    if (hit && hit.expiresAt > now()) return hit.value.slice();

    let pending = problemInFlight.get(difficulty);
    if (!pending) {
      pending = loadProblems(difficulty)
        .then((value) => {
          problemCache.set(difficulty, { value, expiresAt: now() + problemsTtl });
          return value;
        })
        .finally(() => problemInFlight.delete(difficulty));
      problemInFlight.set(difficulty, pending);
    }
    try {
      return (await pending).slice();
    } catch (err) {
      // A stale list is better than failing the daily post when LeetCode is having a bad moment.
      if (hit) return hit.value.slice();
      throw err;
    }
  }

  // ---- getProblem ----

  async function getProblem(titleSlug: string): Promise<LeetCodeProblem | null> {
    const slug = titleSlug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) return null;
    const data = unwrap(await transport.post<QuestionData>(QUESTION_QUERY, { titleSlug: slug }));
    const q = data.question;
    if (!q) return null;
    const difficulty = toDifficulty(q.difficulty);
    if (!q.titleSlug || !q.title || !difficulty) {
      throw new LeetCodeApiError(`LeetCode returned an incomplete problem for "${slug}"`);
    }
    return {
      frontendId: String(q.questionFrontendId ?? ''),
      title: q.title,
      titleSlug: q.titleSlug,
      difficulty,
      paidOnly: q.isPaidOnly === true,
      url: problemUrl(q.titleSlug),
      topicTags: tagNames(q.topicTags),
    };
  }

  // ---- getRecentAc ----

  /** Caches the full (<= 20 row) list per lower-cased username; `limit` only slices it. Not-found is cached too. */
  type RecentAcEntry = { list: AcSubmission[] } | { notFound: true };
  const recentCache = new Map<string, Cached<RecentAcEntry>>();
  const recentInFlight = new Map<string, Promise<RecentAcEntry>>();

  async function loadRecentAc(username: string): Promise<RecentAcEntry> {
    const data = unwrap(
      await transport.post<RecentAcData>(RECENT_AC_QUERY, { username, limit: MAX_RECENT_AC }),
    );
    const raw = data.recentAcSubmissionList;
    if (!Array.isArray(raw)) throw new LeetCodeApiError('LeetCode recent submissions response had an unexpected shape');

    const list: AcSubmission[] = [];
    for (const r of raw) {
      const timestamp = Number(r.timestamp);
      if (!r.titleSlug || r.id === undefined || !Number.isFinite(timestamp)) continue;
      list.push({ id: String(r.id), title: r.title ?? r.titleSlug, titleSlug: r.titleSlug, timestamp });
    }
    list.sort((a, b) => b.timestamp - a.timestamp);

    if (list.length > 0) return { list };

    // LeetCode answers an unknown user with [] and no error, so an empty list needs a second look.
    const res = await transport.post<UserExistsData>(USER_EXISTS_QUERY, { username });
    if (res.data && res.data.matchedUser === null) return { notFound: true };
    if (res.data?.matchedUser) return { list };
    unwrap(res); // neither branch matched: surfaces GraphQL errors / missing data as LeetCodeApiError
    return { list };
  }

  async function getRecentAc(username: string, limit: number = MAX_RECENT_AC): Promise<AcSubmission[]> {
    const name = username.trim();
    if (name === '' || name.length > 100) throw new LeetCodeUserNotFoundError(username);
    const n = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), MAX_RECENT_AC) : MAX_RECENT_AC;
    const key = name.toLowerCase();

    let entry: RecentAcEntry;
    const hit = recentCache.get(key);
    if (hit && hit.expiresAt > now()) {
      entry = hit.value;
    } else {
      let pending = recentInFlight.get(key);
      if (!pending) {
        pending = loadRecentAc(name)
          .then((value) => {
            recentCache.set(key, { value, expiresAt: now() + recentAcTtl });
            return value;
          })
          .finally(() => recentInFlight.delete(key));
        recentInFlight.set(key, pending);
      }
      entry = await pending;
    }

    if ('notFound' in entry) throw new LeetCodeUserNotFoundError(username);
    return entry.list.slice(0, n).map((s) => ({ ...s }));
  }

  return { listProblems, getProblem, getRecentAc };
}
