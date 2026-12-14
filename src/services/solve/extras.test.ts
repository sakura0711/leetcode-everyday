import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { ChatInputCommandInteraction } from 'discord.js';
import status from '../../commands/status.js';
import type { BotContext } from '../../context.js';
import { createDatabase, type Repos } from '../../db/database.js';
import { LeetCodeApiError, type AcSubmission, type DailyProblem, type LeetCodeClient } from '../../types.js';
import { DIFFICULTY_COLOR } from '../daily/embed.js';
import { REASON_API_ERROR, REASON_HISTORY_TOO_SHORT } from './classify.js';
import { createSolveChecker } from './index.js';
import { buildProgressViews, MAX_EMBEDS } from './render.js';
import type { ProblemProgress, SolveEntry } from './types.js';

const GUILD = 'g1';
const DAY = '2025-12-11';
const WS = 1_765_411_200;
const WE = WS + 86_400;
const sub = (titleSlug: string, timestamp: number): AcSubmission => ({ id: `${titleSlug}-${timestamp}`, title: titleSlug, titleSlug, timestamp });
const OLD = sub('old-filler', WS - 100);

const makeProblem = (slug: string, frontendId = '1'): DailyProblem => ({
  guildId: GUILD, dayKey: DAY, windowStart: WS, windowEnd: WE, titleSlug: slug, frontendId,
  title: slug, difficulty: 'MEDIUM', url: `https://leetcode.com/problems/${slug}/`, messageId: null,
});

describe('extra problems', () => {
  let db: Repos;
  let clock: number;
  let calls: string[];
  let ac: Map<string, AcSubmission[] | Error>;
  let ctx: BotContext;
  const main = makeProblem('main-problem');

  const link = (id: string, name = `user_${id}`) => db.links.set(GUILD, id, name);
  const addExtra = (slug: string) => db.extras.add(makeProblem(slug, '9'));
  const checker = () => createSolveChecker(ctx, { now: () => clock });
  const states = (users: SolveEntry[]) => users.map((u) => u.state);

  beforeEach(() => {
    db = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY'] });
    db.daily.save(main);
    clock = 1_000_000_000_000;
    calls = [];
    ac = new Map();
    const leetcode: LeetCodeClient = {
      listProblems: async () => [],
      getProblem: async () => null,
      async getRecentAc(username) {
        calls.push(username);
        await new Promise((r) => setTimeout(r, 2));
        const b = ac.get(username) ?? [OLD];
        if (b instanceof Error) throw b;
        return b;
      },
    };
    ctx = { db, leetcode, daily: { ensureToday: async () => main } } as unknown as BotContext;
  });

  it('no extras -> empty array', async () => {
    link('1');
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(r.extras, []);
    assert.equal(r.users.length, 1);
  });

  it('classifies each extra as solved / not solved / unknown, independently of the main problem', async () => {
    link('1', 'onlyExtra');
    link('2', 'onlyMain');
    link('3', 'short');
    addExtra('extra-a');
    ac.set('onlyExtra', [sub('extra-a', WS + 10), OLD]);
    ac.set('onlyMain', [sub('main-problem', WS + 20), OLD]);
    ac.set('short', [sub('something', WS + 30)]);
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(states(r.users), ['not_solved', 'solved', 'unknown']);
    assert.equal(r.extras.length, 1);
    assert.equal(r.extras[0]!.problem.titleSlug, 'extra-a');
    assert.deepEqual(states(r.extras[0]!.users), ['solved', 'not_solved', 'unknown']);
    assert.equal(r.extras[0]!.users[2]!.reason, REASON_HISTORY_TOO_SHORT);
    // stored separately
    assert.deepEqual(db.solves.listForDay(GUILD, DAY).map((s) => s.discordUserId), ['2']);
    assert.deepEqual(db.extras.listSolves(GUILD, DAY, 'extra-a').map((s) => [s.discordUserId, s.solvedAt]), [['1', WS + 10]]);
  });

  it('keeps add order and applies the window to extras', async () => {
    link('1');
    for (const s of ['extra-c', 'extra-a', 'extra-b']) addExtra(s);
    ac.set('user_1', [sub('extra-a', WS - 1), sub('extra-b', WS), OLD]);
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(r.extras.map((e) => e.problem.titleSlug), ['extra-c', 'extra-a', 'extra-b']);
    assert.deepEqual(r.extras.map((e) => e.users[0]!.state), ['not_solved', 'not_solved', 'solved']);
  });

  it('fetches each user once per check no matter how many problems', async () => {
    for (const id of ['1', '2', '3', '4']) link(id);
    link('5', 'user_1'); // same LeetCode account as member 1
    for (let i = 0; i < 4; i++) addExtra(`extra-${i}`);
    await checker().checkGuild(GUILD);
    assert.deepEqual([...calls].sort(), ['user_1', 'user_2', 'user_3', 'user_4']);
  });

  it('skips the fetch when everything is recorded, fetches once when only some is', async () => {
    link('1');
    link('2');
    addExtra('extra-a');
    for (const id of ['1', '2']) db.solves.record({ guildId: GUILD, dayKey: DAY, discordUserId: id, solvedAt: WS + 1 });
    db.extras.recordSolve({ guildId: GUILD, dayKey: DAY, titleSlug: 'extra-a', discordUserId: '1', solvedAt: WS + 2 });
    const r = await checker().checkGuild(GUILD);
    assert.deepEqual(calls, ['user_2']);
    assert.equal(r.extras[0]!.users[0]!.solvedAt, WS + 2);
    assert.deepEqual(states(r.users), ['solved', 'solved']);
    assert.deepEqual(states(r.extras[0]!.users), ['solved', 'not_solved']);
  });

  it('caches non-solved results for 60 s; a newly added extra triggers one fetch', async () => {
    link('1');
    addExtra('extra-a');
    const c = checker();
    await c.checkGuild(GUILD);
    await c.checkGuild(GUILD);
    assert.equal(calls.length, 1);
    addExtra('extra-b');
    ac.set('user_1', [sub('extra-b', WS + 5), sub('extra-a', WS + 6), OLD]);
    const r = await c.checkGuild(GUILD);
    assert.equal(calls.length, 2);
    // the fresh list is used for every unrecorded problem, including the cached one
    assert.deepEqual(r.extras.map((e) => e.users[0]!.state), ['solved', 'solved']);
    clock += 61_000;
    await c.checkGuild(GUILD);
    assert.equal(calls.length, 3); // main is still unsolved
  });

  it('a failed fetch keeps fresh cached results and marks only the rest unknown', async () => {
    link('1');
    const c = checker();
    await c.checkGuild(GUILD);
    addExtra('extra-a');
    ac.set('user_1', new LeetCodeApiError('429', 429));
    const r = await c.checkGuild(GUILD);
    assert.equal(r.users[0]!.state, 'not_solved');
    assert.equal(r.extras[0]!.users[0]!.state, 'unknown');
    assert.equal(r.extras[0]!.users[0]!.reason, REASON_API_ERROR);
  });

  describe('/status', () => {
    interface EmbedJson {
      title?: string;
      url?: string;
      description?: string;
      color?: number;
      fields?: { name: string; value: string }[];
      footer?: { text: string };
    }
    const run = async (): Promise<EmbedJson[]> => {
      let payload: { embeds?: { toJSON(): EmbedJson }[]; allowedMentions?: { parse: unknown[] } } = {};
      const interaction = {
        guildId: GUILD,
        async deferReply() {},
        async editReply(p: typeof payload) { payload = p; },
      } as unknown as ChatInputCommandInteraction;
      await status.execute({ ...ctx }, interaction); // fresh context object = fresh checker
      assert.deepEqual(payload.allowedMentions?.parse, []);
      return payload.embeds!.map((e) => e.toJSON());
    };
    const size = (embeds: EmbedJson[]): number =>
      embeds.reduce(
        (n, e) =>
          n +
          (e.title?.length ?? 0) +
          (e.description?.length ?? 0) +
          (e.footer?.text.length ?? 0) +
          (e.fields ?? []).reduce((m, f) => m + f.name.length + f.value.length, 0),
        0,
      );
    const assertWithinLimits = (embeds: EmbedJson[]): void => {
      assert.ok(embeds.length <= MAX_EMBEDS, `${embeds.length} embeds`);
      assert.ok(size(embeds) <= 6000, `total ${size(embeds)}`);
      for (const e of embeds) {
        assert.ok((e.title?.length ?? 0) <= 256);
        assert.ok((e.description?.length ?? 0) <= 4096);
        assert.ok((e.fields?.length ?? 0) <= 25);
      }
    };

    it('0 extras: the single-embed layout is unchanged', async () => {
      link('1');
      const embeds = await run();
      assert.equal(embeds.length, 1);
      assert.equal(embeds[0]!.title, '今日 LeetCode 題目');
      assert.equal(embeds[0]!.color, 0xffa116);
      assert.equal(embeds[0]!.fields?.[0]?.name, '⏳ 尚未完成 (1)');
    });

    it('5 extras: one quiet embed per problem, main first, extras labelled in order', async () => {
      link('1');
      link('2', 'short');
      for (let i = 0; i < 5; i++) addExtra(`extra-${i}`);
      ac.set('user_1', [sub('extra-0', WS + 60), OLD]);
      ac.set('short', [sub('something', WS + 30)]);
      const embeds = await run();
      assert.equal(embeds.length, 6);
      assert.match(embeds[0]!.title!, /^今日題目 · #1 main-problem$/);
      assert.match(embeds[1]!.title!, /^加題 1 · #9 extra-0$/);
      assert.match(embeds[5]!.title!, /^加題 5 · /);
      for (const e of embeds) {
        assert.equal(e.color, DIFFICULTY_COLOR.MEDIUM);
        assert.equal(e.fields, undefined);
        assert.ok(e.url);
        assert.doesNotMatch(e.title! + e.description!, /[✅⏳❓]/u);
      }
      assert.match(embeds[1]!.description!, /已完成 \(1\)：<@1> /);
      assert.match(embeds[0]!.description!, new RegExp(REASON_HISTORY_TOO_SHORT)); // reason once, on the main problem
      assert.doesNotMatch(embeds[1]!.description!, new RegExp(REASON_HISTORY_TOO_SHORT));
      assert.equal(embeds[0]!.footer, undefined);
      assert.match(embeds[5]!.footer!.text, /已綁定 2 人/);
      assertWithinLimits(embeds);
    });

    it('5 extras with nobody linked: hint at /link', async () => {
      for (let i = 0; i < 5; i++) addExtra(`extra-${i}`);
      const embeds = await run();
      assert.equal(embeds.length, 6);
      assert.match(embeds[5]!.footer!.text, /\/link/);
    });

    it('5 extras and many users stay within limits, truncating lists', async () => {
      for (let i = 0; i < 200; i++) link(String(100000000000000000n + BigInt(i)), `user_${i}`);
      for (let i = 0; i < 5; i++) addExtra(`extra-${i}`);
      for (let i = 0; i < 200; i += 3) ac.set(`user_${i}`, [sub('main-problem', WS + i + 1), sub('extra-1', WS + i + 1), OLD]);
      for (let i = 1; i < 200; i += 3) ac.set(`user_${i}`, new LeetCodeApiError('down'));
      const embeds = await run();
      assert.equal(embeds.length, 6);
      assertWithinLimits(embeds);
      assert.match(embeds[0]!.description!, /…以及其他 \d+ 人/);
      for (const e of embeds) assert.match(e.description!, /尚未完成 \(\d+\)：/);
    });

    it('more problems than a message holds: the tail is summarised', () => {
      const users: SolveEntry[] = Array.from({ length: 100 }, (_, i) => ({
        discordUserId: String(100000000000000000n + BigInt(i)),
        leetcodeUsername: `user_${i}`,
        state: 'not_solved' as const,
      }));
      const extras: ProblemProgress[] = Array.from({ length: 40 }, (_, i) => ({
        problem: { ...makeProblem(`a-rather-long-problem-slug-${i}`), title: 'T'.repeat(150) },
        users,
      }));
      const views = buildProgressViews(main, users, extras);
      assert.equal(views.length, MAX_EMBEDS);
      assert.equal(views.at(-1)!.title, '其他加題');
      assert.match(views.at(-1)!.description, /…以及其他 \d+ 題/);
      assertWithinLimits(views.map((v) => ({ title: v.title, description: v.description, ...(v.footer ? { footer: { text: v.footer } } : {}) })));
    });
  });
});
