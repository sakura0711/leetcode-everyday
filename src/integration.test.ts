// Cross-module test: real DailyService + real solve checker + real sqlite, with fake LeetCode data and a fake
// Discord client. Each feature session tested its own module against fakes; this checks the seams between them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BotContext } from './context.js';
import { createDatabase } from './db/database.js';
import { createDailyService, nextRotationFor } from './services/daily/index.js';
import { createSolveChecker } from './services/solve/index.js';
import type { AcSubmission, Difficulty, LeetCodeClient, LeetCodeProblem } from './types.js';
import { formatTaipei, getRotationWindow } from './utils/time.js';

const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

const problem = (id: number, slug: string, difficulty: Difficulty): LeetCodeProblem => ({
  frontendId: String(id),
  title: slug,
  titleSlug: slug,
  difficulty,
  paidOnly: false,
  url: `https://leetcode.com/problems/${slug}/`,
  topicTags: [],
});

const POOL: LeetCodeProblem[] = [
  problem(1, 'two-sum', 'EASY'),
  problem(9, 'palindrome-number', 'EASY'),
  problem(13, 'roman-to-integer', 'EASY'),
  problem(2, 'add-two-numbers', 'MEDIUM'),
];

function setup() {
  let clockMs = Date.parse('2026-12-11T10:00:00+08:00');
  const sent: { guildId: string; payload: unknown }[] = [];
  let msgSeq = 0;

  const channel = {
    guildId: 'g1',
    isTextBased: () => true,
    isDMBased: () => false,
    send: async (payload: unknown) => {
      sent.push({ guildId: 'g1', payload });
      return { id: `m${++msgSeq}` };
    },
  };
  const client = {
    guilds: { cache: new Map([['g1', {}]]) },
    channels: { fetch: async (id: string) => (id === 'c1' ? channel : null) },
  };

  const acByUser = new Map<string, AcSubmission[]>();
  const leetcode: LeetCodeClient = {
    listProblems: async (d) => POOL.filter((p) => p.difficulty === d),
    getProblem: async (slug) => POOL.find((p) => p.titleSlug === slug) ?? null,
    getRecentAc: async (username) => acByUser.get(username) ?? [],
  };

  const db = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY', 'MEDIUM', 'HARD'] });
  db.settings.update('g1', { channelId: 'c1', difficultyPool: ['EASY'], rotateHour: 8 });

  const ctx = { client, config: {}, db, leetcode, commands: new Map() } as unknown as BotContext;
  const silent = { info() {}, warn() {}, error() {} };
  ctx.daily = createDailyService(ctx, { now: () => clockMs, random: () => 0, log: silent });
  const checker = createSolveChecker(ctx, { now: () => clockMs });

  return { ctx, db, sent, acByUser, checker, setNow: (iso: string) => (clockMs = Date.parse(iso)), nowSec: () => Math.floor(clockMs / 1000) };
}

const ac = (slug: string, iso: string): AcSubmission => ({ id: `${slug}-${iso}`, title: slug, titleSlug: slug, timestamp: at(iso) });

test('daily problem is created inside the Taipei window, announced exactly once, and respects the pool', async () => {
  const t = setup();
  const p = await t.ctx.daily.ensureToday('g1');
  assert.ok(p);
  assert.equal(p.difficulty, 'EASY');
  assert.equal(p.dayKey, '2026-12-11');
  assert.equal(p.windowStart, at('2026-12-11T08:00:00+08:00'));
  assert.equal(p.windowEnd, at('2026-12-12T08:00:00+08:00'));
  assert.equal(t.sent.length, 0, 'ensureToday must not announce');

  await t.ctx.daily.rotate('g1');
  await t.ctx.daily.rotate('g1');
  assert.equal(t.sent.length, 1, 'announced once even when rotate is called twice');
  assert.equal(t.db.daily.get('g1', '2026-12-11')?.messageId, 'm1');
});

test('who solved today: solved / not solved / unknown, recorded and cleared on forced rotation', async () => {
  const t = setup();
  const today = await t.ctx.daily.ensureToday('g1');
  assert.ok(today);
  const slug = today.titleSlug;

  t.db.links.set('g1', 'alice-id', 'alice');
  t.db.links.set('g1', 'bob-id', 'bob');
  t.db.links.set('g1', 'carol-id', 'carol');
  // alice solved it at 09:00 today (inside the window).
  t.acByUser.set('alice', [ac(slug, '2026-12-11T09:00:00+08:00'), ac('other', '2026-12-10T20:00:00+08:00')]);
  // bob has history that reaches back before the window start and no match: provably not solved.
  t.acByUser.set('bob', [ac('other', '2026-12-11T07:00:00+08:00'), ac('other-2', '2026-12-09T12:00:00+08:00')]);
  // carol: empty list (private profile or nothing visible) must be "unknown", never "not solved".
  t.acByUser.set('carol', []);

  const report = await t.checker.checkGuild('g1');
  const state = (id: string) => report.users.find((u) => u.discordUserId === id)?.state;
  assert.equal(state('alice-id'), 'solved');
  assert.equal(state('bob-id'), 'not_solved');
  assert.equal(state('carol-id'), 'unknown');
  assert.equal(t.db.solves.listForDay('g1', today.dayKey).length, 1);

  // Yesterday's accepted submission of the same problem does not count.
  t.acByUser.set('bob', [ac(slug, '2026-12-10T22:00:00+08:00'), ac('other', '2026-12-09T12:00:00+08:00')]);
  const again = await createSolveChecker(t.ctx).checkGuild('g1');
  assert.equal(again.users.find((u) => u.discordUserId === 'bob-id')?.state, 'not_solved');

  // Force-rotating replaces the problem; alice's old solve must not carry over to the new problem.
  const replaced = await t.ctx.daily.rotate('g1', { force: true });
  assert.ok(replaced);
  assert.notEqual(replaced.titleSlug, slug);
  assert.equal(t.db.solves.listForDay('g1', today.dayKey).length, 0);
  const after = await createSolveChecker(t.ctx).checkGuild('g1');
  assert.equal(after.users.find((u) => u.discordUserId === 'alice-id')?.state, 'not_solved');
});

test('changing the rotation hour mid-day keeps the running problem and shows the real next rotation', async () => {
  const t = setup();
  await t.ctx.daily.rotate('g1');
  assert.equal(t.sent.length, 1);
  const before = t.db.daily.get('g1', '2026-12-11');
  assert.ok(before);

  // Same call sequence as /settings rotate-hour: save, reschedule, then ask for the next rotation.
  t.db.settings.update('g1', { rotateHour: 10 });
  t.ctx.daily.reschedule('g1');
  const next = nextRotationFor(t.db.daily, 'g1', 10, t.nowSec());
  assert.equal(formatTaipei(next), '2026-12-12 10:00');

  const after = t.db.daily.get('g1', '2026-12-11');
  assert.equal(after?.titleSlug, before.titleSlug, 'running problem is not replaced');
  assert.equal(after?.windowEnd, at('2026-12-12T10:00:00+08:00'));
  assert.equal(after?.messageId, before.messageId, 'running problem is not re-announced');
  assert.equal(t.sent.length, 1);

  // At 09:00 the next day we are still inside the stretched window; /status must use the stored bounds.
  t.setNow('2026-12-12T09:00:00+08:00');
  const stillToday = await t.ctx.daily.ensureToday('g1');
  assert.equal(stillToday?.dayKey, '2026-12-11');
  // Plain hour math would already say a new day started; the stored window is what counts.
  assert.equal(getRotationWindow(t.nowSec(), 10).dayKey, '2026-12-11');
  assert.equal(getRotationWindow(t.nowSec(), 8).dayKey, '2026-12-12');
});

// The scheduler paths (start / reschedule) must skip disabled guilds and guilds without a channel. The /daily
// rotate command also refuses them; DailyService.rotate() itself is the explicit "post now" primitive.
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

test('disabled guilds and guilds without a channel are never announced by start() or reschedule()', async () => {
  const disabled = setup();
  disabled.db.settings.update('g1', { enabled: false });
  disabled.ctx.daily.start();
  disabled.ctx.daily.reschedule('g1');
  await flush();
  assert.equal(disabled.sent.length, 0);
  disabled.ctx.daily.stop();

  const noChannel = setup();
  noChannel.db.settings.update('g1', { channelId: null });
  noChannel.ctx.daily.start();
  noChannel.ctx.daily.reschedule('g1');
  await flush();
  assert.equal(noChannel.sent.length, 0);
  noChannel.ctx.daily.stop();
});

test('start() catches up an active guild with exactly one announcement, even across a restart', async () => {
  const t = setup();
  t.ctx.daily.start();
  await flush();
  assert.equal(t.sent.length, 1);
  t.ctx.daily.stop();

  // "Restart": a fresh service over the same database must not post the same day again.
  t.ctx.daily = createDailyService(t.ctx, { now: () => Date.parse('2026-12-11T10:30:00+08:00'), random: () => 0, log: { info() {}, warn() {}, error() {} } });
  t.ctx.daily.start();
  await flush();
  assert.equal(t.sent.length, 1);
  t.ctx.daily.stop();
});

test('/daily add: the main problem stays, extras are judged separately and survive a forced rotate', async () => {
  const t = setup();
  t.db.settings.update('g1', { difficultyPool: ['EASY'] });
  await t.ctx.daily.rotate('g1');
  const main = t.db.daily.get('g1', '2026-12-11');
  assert.ok(main);
  const extra = await t.ctx.daily.addExtra('g1');
  assert.ok(extra);
  assert.notEqual(extra.titleSlug, main.titleSlug);
  assert.equal(t.sent.length, 2, 'one main announcement plus one extra announcement');
  assert.equal(t.db.daily.get('g1', '2026-12-11')?.titleSlug, main.titleSlug);
  assert.equal(t.db.daily.get('g1', '2026-12-11')?.messageId, main.messageId);

  t.db.links.set('g1', 'alice-id', 'alice');
  // alice solved only the extra one.
  t.acByUser.set('alice', [ac(extra.titleSlug, '2026-12-11T09:30:00+08:00'), ac('older', '2026-12-09T12:00:00+08:00')]);
  const report = await t.checker.checkGuild('g1');
  assert.equal(report.users[0]?.state, 'not_solved', 'main problem');
  assert.equal(report.extras?.[0]?.problem.titleSlug, extra.titleSlug);
  assert.equal(report.extras?.[0]?.users[0]?.state, 'solved', 'extra problem');

  const replaced = await t.ctx.daily.rotate('g1', { force: true });
  assert.notEqual(replaced?.titleSlug, extra.titleSlug);
  assert.deepEqual(t.db.extras.list('g1', '2026-12-11').map((p) => p.titleSlug), [extra.titleSlug]);
});
