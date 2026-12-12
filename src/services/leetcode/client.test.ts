import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Config } from '../../config.js';
import { LeetCodeApiError, LeetCodeUserNotFoundError } from '../../types.js';
import { createLeetCodeClient, type LeetCodeClientOptions } from './index.js';
import { RequestGate, parseRetryAfter } from './transport.js';

const config: Config = {
  discordToken: 'test',
  devGuildId: undefined,
  databasePath: ':memory:',
  defaultRotateHour: 8,
  defaultDifficultyPool: ['EASY'],
  leetcodeBaseUrl: 'https://lc.test',
};

interface Call {
  url: string;
  headers: Record<string, string>;
  body: { query: string; variables: Record<string, any> };
}

type Responder = (call: Call, index: number) => Response | Promise<Response>;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function html(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } });
}

function setup(responder: Responder, extra: LeetCodeClientOptions = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const client = createLeetCodeClient(config, {
    fetch: async (url, init) => {
      const call: Call = {
        url,
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)),
      };
      calls.push(call);
      return responder(call, calls.length - 1);
    },
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    minSpacingMs: 0,
    ...extra,
  });
  return {
    client,
    calls,
    sleeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function q(id: string, slug: string, difficulty: string, paidOnly = false, tags: string[] = []) {
  return {
    frontendQuestionId: id,
    title: `Title ${slug}`,
    titleSlug: slug,
    difficulty,
    paidOnly,
    topicTags: tags.map((t) => ({ name: t, slug: t.toLowerCase() })),
  };
}
const page = (total: number, questions: unknown[]) => ({ data: { problemsetQuestionList: { total, questions } } });

describe('listProblems', () => {
  it('paginates with skip/limit until total, sends the difficulty filter, maps and filters paid-only', async () => {
    const all = [
      q('1', 'a', 'Medium', false, ['Array', 'Hash Table']),
      q('2', 'b', 'Medium', true),
      q('3', 'c', 'Medium'),
      q('4', 'd', 'Medium', true),
      q('5', 'e', 'Medium'),
    ];
    const { client, calls } = setup((call) => {
      const { skip } = call.body.variables;
      return json(page(5, all.slice(skip, skip + 2))); // server returns 2 rows per page
    });
    const res = await client.listProblems('MEDIUM');
    assert.deepEqual(res.map((p) => p.titleSlug), ['a', 'c', 'e']);
    assert.deepEqual(calls.map((c) => c.body.variables.skip), [0, 2, 4]);
    for (const c of calls) {
      assert.equal(c.url, 'https://lc.test/graphql');
      assert.deepEqual(c.body.variables.filters, { difficulty: 'MEDIUM' });
      assert.equal(c.body.variables.limit, 100);
      assert.match(c.body.query, /questionList\(/);
    }
    assert.deepEqual(res[0], {
      frontendId: '1',
      title: 'Title a',
      titleSlug: 'a',
      difficulty: 'MEDIUM',
      paidOnly: false,
      url: 'https://lc.test/problems/a/',
      topicTags: ['Array', 'Hash Table'],
    });
  });

  it('stops on an empty page even if total is larger, and de-duplicates slugs', async () => {
    const { client, calls } = setup((call) =>
      call.body.variables.skip === 0 ? json(page(50, [q('1', 'a', 'Easy'), q('1', 'a', 'Easy')])) : json(page(50, [])),
    );
    const res = await client.listProblems('EASY');
    assert.equal(res.length, 1);
    assert.equal(calls.length, 2);
  });

  it('maps Easy/Medium/Hard to upper case and drops rows of another difficulty', async () => {
    for (const [raw, want] of [['Easy', 'EASY'], ['Medium', 'MEDIUM'], ['Hard', 'HARD']] as const) {
      const { client } = setup(() => json(page(2, [q('1', 'x', raw), q('2', 'y', 'Weird')])));
      const res = await client.listProblems(want);
      assert.deepEqual(res.map((p) => [p.titleSlug, p.difficulty]), [['x', want]]);
    }
  });

  it('caches per difficulty for 6h, then reloads', async () => {
    const { client, calls, advance } = setup(() => json(page(1, [q('1', 'a', 'Easy')])));
    await client.listProblems('EASY');
    await client.listProblems('EASY');
    assert.equal(calls.length, 1);
    await client.listProblems('HARD'); // different key
    assert.equal(calls.length, 2);
    advance(6 * 60 * 60 * 1000 - 1);
    await client.listProblems('EASY');
    assert.equal(calls.length, 2);
    advance(2);
    await client.listProblems('EASY');
    assert.equal(calls.length, 3);
  });

  it('returns copies so callers cannot corrupt the cache', async () => {
    const { client } = setup(() => json(page(1, [q('1', 'a', 'Easy')])));
    const first = await client.listProblems('EASY');
    first.pop();
    assert.equal((await client.listProblems('EASY')).length, 1);
  });

  it('de-duplicates concurrent in-flight loads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { client, calls } = setup(async () => {
      await gate;
      return json(page(1, [q('1', 'a', 'Easy')]));
    });
    const p1 = client.listProblems('EASY');
    const p2 = client.listProblems('EASY');
    const p3 = client.listProblems('EASY');
    release();
    const [a, b, c] = await Promise.all([p1, p2, p3]);
    assert.equal(calls.length, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });

  it('does not cache a failure; a later call retries', async () => {
    let fail = true;
    const { client, calls } = setup(() => (fail ? json({ errors: [{ message: 'boom' }] }, 400) : json(page(1, [q('1', 'a', 'Easy')]))));
    await assert.rejects(client.listProblems('EASY'), (e: unknown) => e instanceof LeetCodeApiError && e.status === 400);
    fail = false;
    assert.equal((await client.listProblems('EASY')).length, 1);
    assert.equal(calls.length, 2);
  });

  it('serves the stale list when a refresh fails', async () => {
    let fail = false;
    const { client, advance } = setup(() => (fail ? json({}, 400) : json(page(1, [q('1', 'a', 'Easy')]))));
    await client.listProblems('EASY');
    advance(7 * 60 * 60 * 1000);
    fail = true;
    assert.equal((await client.listProblems('EASY')).length, 1);
  });

  it('turns GraphQL errors into LeetCodeApiError', async () => {
    const { client } = setup(() => json({ errors: [{ message: 'nope' }], data: null }));
    await assert.rejects(client.listProblems('EASY'), (e: unknown) => e instanceof LeetCodeApiError && /nope/.test(e.message) && e.status === 200);
  });
});

describe('getProblem', () => {
  it('maps a question, including paid-only', async () => {
    const { client, calls } = setup(() =>
      json({
        data: {
          question: {
            questionFrontendId: '2212',
            title: 'Archery',
            titleSlug: 'archery',
            difficulty: 'Medium',
            isPaidOnly: true,
            topicTags: [{ name: 'Array', slug: 'array' }],
          },
        },
      }),
    );
    const p = await client.getProblem(' Archery ');
    assert.deepEqual(p, {
      frontendId: '2212',
      title: 'Archery',
      titleSlug: 'archery',
      difficulty: 'MEDIUM',
      paidOnly: true,
      url: 'https://lc.test/problems/archery/',
      topicTags: ['Array'],
    });
    assert.deepEqual(calls[0]?.body.variables, { titleSlug: 'archery' });
  });

  it('returns null for a missing problem and for junk slugs (without a request)', async () => {
    const { client, calls } = setup(() => json({ data: { question: null } }));
    assert.equal(await client.getProblem('does-not-exist'), null);
    assert.equal(calls.length, 1);
    assert.equal(await client.getProblem(''), null);
    assert.equal(await client.getProblem('a"} { evil'), null);
    assert.equal(calls.length, 1);
  });
});

describe('getRecentAc', () => {
  const sub = (id: string, slug: string, ts: string) => ({ id, title: slug, titleSlug: slug, timestamp: ts });
  const recent = (list: unknown[]) => json({ data: { recentAcSubmissionList: list } });

  it('converts timestamps to numbers, sorts newest first, clamps limit and sends standard headers', async () => {
    const { client, calls } = setup(() => recent([sub('1', 'a', '1700000000'), sub('3', 'c', '1700000300'), sub('2', 'b', '1700000100')]));
    const res = await client.getRecentAc('Alice', 2);
    assert.deepEqual(res, [
      { id: '3', title: 'c', titleSlug: 'c', timestamp: 1700000300 },
      { id: '2', title: 'b', titleSlug: 'b', timestamp: 1700000100 },
    ]);
    assert.equal(typeof res[0]?.timestamp, 'number');
    const call = calls[0]!;
    assert.deepEqual(call.body.variables, { username: 'Alice', limit: 20 });
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.match(call.headers['User-Agent'] ?? '', /Mozilla\/5\.0/);
    assert.equal(call.headers['Referer'], 'https://lc.test/');
    assert.equal(Object.keys(call.headers).some((h) => /cookie|authorization/i.test(h)), false);
    assert.equal((await client.getRecentAc('alice', 999)).length, 3);
    assert.equal((await client.getRecentAc('alice', 0)).length, 1);
    assert.equal((await client.getRecentAc('alice', Number.NaN)).length, 3);
  });

  it('skips malformed rows', async () => {
    const { client } = setup(() => recent([sub('1', 'a', 'not-a-number'), sub('2', 'b', '1700000100')]));
    assert.deepEqual((await client.getRecentAc('u')).map((s) => s.id), ['2']);
  });

  it('caches per username (case-insensitive) for 30s', async () => {
    const { client, calls, advance } = setup(() => recent([sub('1', 'a', '1700000000')]));
    await client.getRecentAc('Bob');
    await client.getRecentAc('bob');
    assert.equal(calls.length, 1);
    await client.getRecentAc('carol');
    assert.equal(calls.length, 2);
    advance(30_001);
    await client.getRecentAc('bob');
    assert.equal(calls.length, 3);
  });

  it('de-duplicates concurrent lookups of one user', async () => {
    const { client, calls } = setup(async () => recent([sub('1', 'a', '1700000000')]));
    await Promise.all([client.getRecentAc('dan'), client.getRecentAc('DAN', 1), client.getRecentAc('dan', 5)]);
    assert.equal(calls.length, 1);
  });

  it('throws LeetCodeUserNotFoundError when the list is empty and matchedUser is null', async () => {
    const { client, calls } = setup((call) =>
      /matchedUser/.test(call.body.query)
        ? json({ errors: [{ message: 'That user does not exist.', path: ['matchedUser'] }], data: { matchedUser: null } })
        : recent([]),
    );
    await assert.rejects(client.getRecentAc('ghost'), (e: unknown) => e instanceof LeetCodeUserNotFoundError && e.username === 'ghost');
    assert.equal(calls.length, 2);
    await assert.rejects(client.getRecentAc('ghost'), LeetCodeUserNotFoundError); // negative result is cached
    assert.equal(calls.length, 2);
  });

  it('returns [] for an existing user with nothing visible', async () => {
    const { client } = setup((call) =>
      /matchedUser/.test(call.body.query) ? json({ data: { matchedUser: { username: 'LeetCode' } } }) : recent([]),
    );
    assert.deepEqual(await client.getRecentAc('leetcode'), []);
  });

  it('rejects an empty username without a request', async () => {
    const { client, calls } = setup(() => recent([]));
    await assert.rejects(client.getRecentAc('   '), LeetCodeUserNotFoundError);
    assert.equal(calls.length, 0);
  });

  it('surfaces GraphQL errors as LeetCodeApiError, not as user-not-found', async () => {
    const { client } = setup(() => json({ errors: [{ message: 'internal' }], data: null }));
    await assert.rejects(client.getRecentAc('eve'), (e: unknown) => e instanceof LeetCodeApiError && !(e instanceof LeetCodeUserNotFoundError));
  });
});

describe('retries and error mapping', () => {
  const ok = () => json({ data: { question: null } });

  it('retries 429 honoring Retry-After, then succeeds', async () => {
    const { client, calls, sleeps } = setup((_c, i) => (i < 2 ? json({}, 429, { 'retry-after': '3' }) : ok()));
    assert.equal(await client.getProblem('x'), null);
    assert.equal(calls.length, 3);
    assert.deepEqual(sleeps, [3000, 3000]);
  });

  it('uses exponential backoff without Retry-After (5xx), at most 2 retries', async () => {
    const { client, calls, sleeps } = setup(() => html('<h1>Bad gateway</h1>', 502));
    await assert.rejects(client.getProblem('x'), (e: unknown) => e instanceof LeetCodeApiError && e.status === 502);
    assert.equal(calls.length, 3);
    assert.deepEqual(sleeps, [500, 1000]);
  });

  it('429 that never recovers ends as LeetCodeApiError with status 429', async () => {
    const { client, calls } = setup(() => json({}, 429));
    await assert.rejects(client.getProblem('x'), (e: unknown) => e instanceof LeetCodeApiError && e.status === 429);
    assert.equal(calls.length, 3);
  });

  it('does not wait for an absurdly long Retry-After', async () => {
    const { client, calls, sleeps } = setup(() => json({}, 429, { 'retry-after': '3600' }));
    await assert.rejects(client.getProblem('x'), (e: unknown) => e instanceof LeetCodeApiError && e.status === 429);
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it('parses Retry-After as an HTTP date', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:07 GMT', now), 7000);
    assert.equal(parseRetryAfter('2', now), 2000);
    assert.equal(parseRetryAfter('garbage', now), null);
    assert.equal(parseRetryAfter(null, now), null);
  });

  it('maps a Cloudflare 403 HTML page to LeetCodeApiError without retrying', async () => {
    const { client, calls } = setup(() => html('<html><body><h1>Access denied</h1> Cloudflare Ray ID: abc. error code: 1010</body></html>', 403));
    await assert.rejects(client.getProblem('x'), (e: unknown) => {
      assert.ok(e instanceof LeetCodeApiError);
      assert.equal(e.status, 403);
      assert.match(e.message, /Cloudflare/);
      assert.match(e.message, /1010/);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('maps a 200 HTML challenge page to LeetCodeApiError', async () => {
    const { client } = setup(() => html('<html><title>Just a moment...</title></html>', 200));
    await assert.rejects(client.listProblems('EASY'), (e: unknown) => e instanceof LeetCodeApiError && e.status === 200 && /Cloudflare/.test(e.message));
  });

  it('maps plain-text Cloudflare 1015 (429) and retries it', async () => {
    const { client, calls } = setup((_c, i) => (i === 0 ? new Response('error code: 1015', { status: 429 }) : ok()));
    assert.equal(await client.getProblem('x'), null);
    assert.equal(calls.length, 2);
  });

  it('maps a non-JSON non-HTML body and a 400 GraphQL validation error', async () => {
    let r: () => Response = () => new Response('totally not json', { status: 200 });
    const { client } = setup(() => r());
    await assert.rejects(client.getProblem('x'), (e: unknown) => e instanceof LeetCodeApiError && /not JSON/.test(e.message));
    r = () => json({ errors: [{ message: 'Cannot query field "x"' }] }, 400);
    await assert.rejects(client.getProblem('x'), (e: unknown) => e instanceof LeetCodeApiError && e.status === 400 && /Cannot query field/.test(e.message));
  });

  it('wraps network failures (retrying them) in LeetCodeApiError', async () => {
    const { client, calls } = setup(() => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(client.getProblem('x'), (e: unknown) => e instanceof LeetCodeApiError && /fetch failed/.test(e.message) && e.status === undefined);
    assert.equal(calls.length, 3);
  });
});

describe('RequestGate', () => {
  it('never runs more than the allowed number of tasks at once', async () => {
    const gate = new RequestGate(2, 0, Date.now, async () => {});
    let active = 0;
    let peak = 0;
    const task = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    await Promise.all(Array.from({ length: 8 }, () => gate.run(task)));
    assert.equal(peak, 2);
  });

  it('spaces request starts', async () => {
    let t = 0;
    const waits: number[] = [];
    const gate = new RequestGate(2, 100, () => t, async (ms) => {
      waits.push(ms);
      t += ms;
    });
    await Promise.all([gate.run(async () => {}), gate.run(async () => {}), gate.run(async () => {})]);
    assert.deepEqual(waits, [100, 100]);
  });

  it('the client bounds concurrency across many getRecentAc calls', async () => {
    let active = 0;
    let peak = 0;
    const { client } = setup(
      async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return json({ data: { recentAcSubmissionList: [{ id: '1', title: 'a', titleSlug: 'a', timestamp: '1700000000' }] } });
      },
    );
    await Promise.all(Array.from({ length: 10 }, (_, i) => client.getRecentAc(`user${i}`)));
    assert.equal(peak, 2);
  });
});
