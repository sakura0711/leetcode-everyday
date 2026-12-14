import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDatabase } from './database.js';

const defaults = { rotateHour: 8, difficultyPool: ['EASY', 'MEDIUM'] as const };
const make = () => createDatabase(':memory:', { rotateHour: defaults.rotateHour, difficultyPool: [...defaults.difficultyPool] });

test('settings: defaults are created lazily and updates persist', () => {
  const db = make();
  const s = db.settings.get('g1');
  assert.equal(s.rotateHour, 8);
  assert.deepEqual(s.difficultyPool, ['EASY', 'MEDIUM']);
  assert.equal(s.channelId, null);
  const u = db.settings.update('g1', { rotateHour: 6, channelId: 'c1', difficultyPool: ['HARD'] });
  assert.equal(u.rotateHour, 6);
  assert.deepEqual(db.settings.get('g1').difficultyPool, ['HARD']);
  assert.equal(db.settings.listActive().length, 1);
  db.settings.update('g1', { enabled: false });
  assert.equal(db.settings.listActive().length, 0);
  db.close();
});

test('settings: rejects invalid rotateHour and empty pool', () => {
  const db = make();
  assert.throws(() => db.settings.update('g1', { rotateHour: 24 }), RangeError);
  assert.throws(() => db.settings.update('g1', { difficultyPool: [] }), RangeError);
  db.close();
});

test('daily: save/get/latest/recentSlugs', () => {
  const db = make();
  const base = {
    guildId: 'g1', windowStart: 0, windowEnd: 86400, frontendId: '1', title: 'Two Sum',
    difficulty: 'EASY' as const, url: 'https://leetcode.com/problems/two-sum/', messageId: null,
  };
  db.daily.save({ ...base, dayKey: '2026-12-10', titleSlug: 'two-sum' });
  db.daily.save({ ...base, dayKey: '2026-12-11', titleSlug: 'add-two-numbers' });
  assert.equal(db.daily.get('g1', '2026-12-10')?.titleSlug, 'two-sum');
  assert.equal(db.daily.latest('g1')?.dayKey, '2026-12-11');
  assert.deepEqual(db.daily.recentSlugs('g1', 5), ['add-two-numbers', 'two-sum']);
  db.daily.setMessageId('g1', '2026-12-11', 'm1');
  assert.equal(db.daily.get('g1', '2026-12-11')?.messageId, 'm1');
  db.close();
});

test('links and solves', () => {
  const db = make();
  db.links.set('g1', 'u1', 'alice');
  db.links.set('g1', 'u1', 'alice2');
  assert.equal(db.links.get('g1', 'u1')?.leetcodeUsername, 'alice2');
  assert.equal(db.links.listByGuild('g1').length, 1);
  assert.equal(db.links.remove('g1', 'u1'), true);
  assert.equal(db.links.remove('g1', 'u1'), false);

  assert.equal(db.solves.record({ guildId: 'g1', dayKey: 'd', discordUserId: 'u1', solvedAt: 100 }), true);
  assert.equal(db.solves.record({ guildId: 'g1', dayKey: 'd', discordUserId: 'u1', solvedAt: 200 }), false);
  assert.equal(db.solves.listForDay('g1', 'd')[0]?.solvedAt, 100);
  db.solves.record({ guildId: 'g1', dayKey: 'd2', discordUserId: 'u1', solvedAt: 300 });
  assert.equal(db.solves.clearDay('g1', 'd'), 1);
  assert.equal(db.solves.listForDay('g1', 'd').length, 0);
  assert.equal(db.solves.listForDay('g1', 'd2').length, 1);
  db.close();
});

test('extras: stored beside the main problem, ordered, window follows the main row, solves per problem', () => {
  const db = make();
  const base = {
    guildId: 'g1', dayKey: '2026-12-12', windowStart: 100, windowEnd: 200, frontendId: '1', title: 'T',
    difficulty: 'EASY' as const, url: 'u', messageId: null,
  };
  db.daily.save({ ...base, titleSlug: 'main' });
  db.extras.add({ ...base, titleSlug: 'x1', windowStart: 0, windowEnd: 0 });
  db.extras.add({ ...base, titleSlug: 'x2' });
  assert.deepEqual(db.extras.list('g1', '2026-12-12').map((p) => p.titleSlug), ['x1', 'x2']);
  assert.equal(db.extras.list('g1', '2026-12-12')[0]?.windowStart, 100);
  db.daily.save({ ...base, titleSlug: 'main', windowEnd: 999 });
  assert.equal(db.extras.list('g1', '2026-12-12')[1]?.windowEnd, 999);
  assert.deepEqual(db.extras.recentSlugs('g1', 5), ['x2', 'x1']);
  db.extras.setMessageId('g1', '2026-12-12', 'x2', 'm9');
  assert.equal(db.extras.list('g1', '2026-12-12')[1]?.messageId, 'm9');
  assert.equal(db.daily.get('g1', '2026-12-12')?.titleSlug, 'main');

  const rec = { guildId: 'g1', dayKey: '2026-12-12', discordUserId: 'u1', solvedAt: 150 };
  assert.equal(db.extras.recordSolve({ ...rec, titleSlug: 'x1' }), true);
  assert.equal(db.extras.recordSolve({ ...rec, titleSlug: 'x1' }), false);
  assert.equal(db.extras.listSolves('g1', '2026-12-12', 'x1').length, 1);
  assert.equal(db.extras.listSolves('g1', '2026-12-12', 'x2').length, 0);
  assert.equal(db.solves.listForDay('g1', '2026-12-12').length, 0, 'extra solves do not count for the main problem');
  db.close();
});
