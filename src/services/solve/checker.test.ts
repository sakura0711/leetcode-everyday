import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createDatabase, type Repos } from '../../db/database.js';
import {
  LeetCodeApiError,
  LeetCodeUserNotFoundError,
  type AcSubmission,
  type DailyProblem,
  type DailyService,
  type LeetCodeClient,
} from '../../types.js';
import { REASON_API_ERROR, REASON_HISTORY_TOO_SHORT, REASON_NO_VISIBLE_AC, REASON_USER_NOT_FOUND } from './classify.js';
import { createSolveChecker } from './index.js';

const GUILD = 'g1';
const WS = 1_765_411_200;
const WE = WS + 86_400;
const sub = (titleSlug: string, timestamp: number): AcSubmission => ({ id: `${titleSlug}-${timestamp}`, title: titleSlug, titleSlug, timestamp });
const OLD = sub('old-filler', WS - 100); // proves the history reaches before the window

const makeProblem = (over: Partial<DailyProblem> = {}): DailyProblem => ({
  guildId: GUILD, dayKey: '2025-12-11', windowStart: WS, windowEnd: WE, titleSlug: 'two-sum', frontendId: '1',
  title: 'Two Sum', difficulty: 'EASY', url: 'https://leetcode.com/problems/two-sum/', messageId: null, ...over,
});

type Behavior = AcSubmission[] | Error | ((limit: number | undefined) => Promise<AcSubmission[]>);
class FakeLeetCode implements LeetCodeClient {
  behaviors = new Map<string, Behavior>();
  calls: string[] = [];
  active = 0;
  peak = 0;
  delayMs = 0;
  async listProblems(): Promise<never[]> { throw new Error('unused'); }
  async getProblem(): Promise<null> { throw new Error('unused'); }
  async getRecentAc(username: string, limit?: number): Promise<AcSubmission[]> {
    this.calls.push(username);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    try {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      const b = this.behaviors.get(username) ?? [OLD];
      if (b instanceof Error) throw b;
      return typeof b === 'function' ? await b(limit) : b;
    } finally {
      this.active--;
    }
  }
}

const fakeDaily = (get: () => DailyProblem | null): DailyService => ({
  start() {}, stop() {}, reschedule() {},
  async ensureToday() { return get(); },
  async rotate() { throw new Error('unused'); },
  async addExtra() { throw new Error('unused'); },
});

describe('createSolveChecker', () => {
  let db: Repos;
  let lc: FakeLeetCode;
  let clock: number;
  let problem: DailyProblem | null;
  const checker = () => createSolveChecker({ db, leetcode: lc, daily: fakeDaily(() => problem) }, { now: () => clock });
  const link = (id: string, name = `user_${id}`) => db.links.set(GUILD, id, name);

  beforeEach(() => {
    db = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY'] });
    lc = new FakeLeetCode();
    clock = 1_000_000_000_000;
    problem = makeProblem();
  });

  it('reports "no problem" when ensureToday returns null and never calls LeetCode', async () => {
    problem = null;
    link('1');
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(r, { problem: null, users: [], extras: [] });
    assert.equal(lc.calls.length, 0);
  });

  it('does not record a solve when the problem was replaced during the lookup', async () => {
    db.daily.save(makeProblem());
    link('1');
    lc.behaviors.set('user_1', async () => {
      db.daily.save(makeProblem({ titleSlug: 'add-two-numbers' }));
      db.solves.clearDay(GUILD, '2025-12-11');
      return [sub('two-sum', WS + 600), OLD];
    });
    await checker().checkGuild(GUILD);
    assert.deepEqual(db.solves.listForDay(GUILD, '2025-12-11'), []);
  });

  it('returns an empty user list when nobody is linked', async () => {
    const r = await checker().checkGuild(GUILD);
    assert.equal(r.problem?.titleSlug, 'two-sum');
    assert.deepEqual(r.users, []);
  });

  it('solved inside the window: reports solved and records it', async () => {
    link('1');
    lc.behaviors.set('user_1', [sub('two-sum', WS + 600), OLD]);
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(r.users, [{ discordUserId: '1', leetcodeUsername: 'user_1', state: 'solved', solvedAt: WS + 600 }]);
    assert.deepEqual(db.solves.listForDay(GUILD, '2025-12-11').map((s) => [s.discordUserId, s.solvedAt]), [['1', WS + 600]]);
  });

  it('asks LeetCode for 20 submissions', async () => {
    link('1');
    let seen: number | undefined;
    lc.behaviors.set('user_1', async (limit) => { seen = limit; return [OLD]; });
    await checker().checkGuild(GUILD);
    assert.equal(seen, 20);
  });

  it('solved before the window start -> not_solved, nothing recorded', async () => {
    link('1');
    lc.behaviors.set('user_1', [sub('two-sum', WS - 1), OLD]);
    const r = await checker().checkGuild(GUILD);
    assert.equal(r.users[0]?.state, 'not_solved');
    assert.equal(db.solves.listForDay(GUILD, '2025-12-11').length, 0);
  });

  it('solved after the window end -> not_solved', async () => {
    link('1');
    lc.behaviors.set('user_1', [sub('two-sum', WE + 1), OLD]);
    assert.equal((await checker().checkGuild(GUILD)).users[0]?.state, 'not_solved');
  });

  it('same problem solved yesterday only -> not_solved', async () => {
    link('1');
    lc.behaviors.set('user_1', [sub('other', WS + 5), sub('two-sum', WS - 86_000), OLD]);
    assert.equal((await checker().checkGuild(GUILD)).users[0]?.state, 'not_solved');
  });

  it('uses the stored window, not a recomputed one', async () => {
    link('1');
    problem = makeProblem({ windowStart: WS + 3600, windowEnd: WE + 3600 }); // e.g. rotateHour was 9 when it was picked
    lc.behaviors.set('user_1', [sub('two-sum', WS + 60), OLD]); // inside the default window, before the stored one
    assert.equal((await checker().checkGuild(GUILD)).users[0]?.state, 'not_solved');
  });

  it('history too short -> unknown with a reason', async () => {
    link('1');
    lc.behaviors.set('user_1', [sub('other', WS + 50), sub('other', WS + 10)]);
    const u = (await checker().checkGuild(GUILD)).users[0]!;
    assert.equal(u.state, 'unknown');
    assert.equal(u.reason, REASON_HISTORY_TOO_SHORT);
  });

  it('an empty submission list (private profile) -> unknown, and is cached for 60 s', async () => {
    link('1');
    lc.behaviors.set('user_1', []);
    const c = checker();
    const u = (await c.checkGuild(GUILD)).users[0]!;
    assert.equal(u.state, 'unknown');
    assert.equal(u.reason, REASON_NO_VISIBLE_AC);
    await c.checkGuild(GUILD);
    assert.equal(lc.calls.length, 1);
  });

  it('user not found -> unknown telling the user to check the username / make the profile public', async () => {
    link('1', 'ghost');
    lc.behaviors.set('ghost', new LeetCodeUserNotFoundError('ghost'));
    const u = (await checker().checkGuild(GUILD)).users[0]!;
    assert.equal(u.state, 'unknown');
    assert.equal(u.reason, REASON_USER_NOT_FOUND);
    assert.match(u.reason!, /使用者名稱/);
    assert.match(u.reason!, /公開/);
  });

  it('API errors are isolated per user and never throw', async () => {
    link('1', 'boom');
    link('2', 'fine');
    link('3', 'weird');
    lc.behaviors.set('boom', new LeetCodeApiError('429', 429));
    lc.behaviors.set('fine', [sub('two-sum', WS + 5), OLD]);
    lc.behaviors.set('weird', new TypeError('unexpected'));
    const origError = console.error;
    console.error = () => {};
    try {
      const r = await checker().checkGuild(GUILD);
      const by = Object.fromEntries(r.users.map((u) => [u.discordUserId, u]));
      assert.equal(by['1']?.state, 'unknown');
      assert.equal(by['1']?.reason, REASON_API_ERROR);
      assert.equal(by['2']?.state, 'solved');
      assert.equal(by['3']?.state, 'unknown');
    } finally {
      console.error = origError;
    }
  });

  it('already-recorded users are solved without any API call', async () => {
    link('1');
    link('2');
    db.solves.record({ guildId: GUILD, dayKey: '2025-12-11', discordUserId: '1', solvedAt: WS + 42 });
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(lc.calls, ['user_2']);
    assert.deepEqual(r.users[0], { discordUserId: '1', leetcodeUsername: 'user_1', state: 'solved', solvedAt: WS + 42 });
  });

  it('a recorded solve is reused on the next call (solved users are not refetched)', async () => {
    link('1');
    lc.behaviors.set('user_1', [sub('two-sum', WS + 9), OLD]);
    const c = checker();
    await c.checkGuild(GUILD);
    await c.checkGuild(GUILD);
    assert.equal(lc.calls.length, 1);
  });

  it('caches non-solved results for 60 s, then refetches', async () => {
    link('1');
    link('2', 'short');
    lc.behaviors.set('short', [sub('other', WS + 5)]); // unknown is cached too
    const c = checker();
    await c.checkGuild(GUILD);
    clock += 59_000;
    await c.checkGuild(GUILD);
    assert.equal(lc.calls.length, 2, 'second call within TTL must not hit LeetCode');
    clock += 2_000; // 61 s since the first fetch
    await c.checkGuild(GUILD);
    assert.equal(lc.calls.length, 4);
  });

  it('a cached not_solved flips to solved after the TTL once the user solves', async () => {
    link('1');
    const c = checker();
    assert.equal((await c.checkGuild(GUILD)).users[0]?.state, 'not_solved');
    lc.behaviors.set('user_1', [sub('two-sum', WS + 700), OLD]);
    assert.equal((await c.checkGuild(GUILD)).users[0]?.state, 'not_solved'); // stale on purpose
    clock += 60_001;
    assert.equal((await c.checkGuild(GUILD)).users[0]?.state, 'solved');
  });

  it('cache is keyed by day/problem: a new problem is fetched immediately', async () => {
    link('1');
    const c = checker();
    await c.checkGuild(GUILD);
    problem = makeProblem({ dayKey: '2025-12-12', windowStart: WE, windowEnd: WE + 86_400, titleSlug: 'add-two-numbers' });
    await c.checkGuild(GUILD);
    assert.equal(lc.calls.length, 2);
  });

  it('never runs more than 3 LeetCode requests at once', async () => {
    for (let i = 0; i < 10; i++) link(String(i));
    lc.delayMs = 10;
    const r = await checker().checkGuild(GUILD);
    assert.equal(r.users.length, 10);
    assert.equal(lc.calls.length, 10);
    assert.equal(lc.peak, 3);
  });

  it('concurrent /status calls share in-flight lookups', async () => {
    link('1');
    lc.delayMs = 10;
    const c = checker();
    await Promise.all([c.checkGuild(GUILD), c.checkGuild(GUILD), c.checkGuild(GUILD)]);
    assert.equal(lc.calls.length, 1);
  });

  it("ignores other guilds' links and solves", async () => {
    link('1');
    db.links.set('other-guild', '9', 'someone');
    db.solves.record({ guildId: 'other-guild', dayKey: '2025-12-11', discordUserId: '1', solvedAt: WS + 1 });
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(r.users.map((u) => u.discordUserId), ['1']);
    assert.equal(r.users[0]?.state, 'not_solved');
  });
});
