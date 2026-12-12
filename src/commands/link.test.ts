import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BotContext } from '../context.js';
import { createDatabase } from '../db/database.js';
import { LeetCodeApiError, LeetCodeUserNotFoundError, type AcSubmission, type LeetCodeClient } from '../types.js';
import link from './link.js';

const sub: AcSubmission = { id: '1', title: 'Two Sum', titleSlug: 'two-sum', timestamp: 1_800_000_000 };

function run(getRecentAc: LeetCodeClient['getRecentAc'], username = 'alice') {
  const db = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY'] });
  const leetcode: LeetCodeClient = { listProblems: async () => [], getProblem: async () => null, getRecentAc };
  const ctx = { db, leetcode } as unknown as BotContext;
  const replies: string[] = [];
  const interaction = {
    guildId: 'g1',
    user: { id: 'u1' },
    options: { getString: () => username },
    reply: async (p: { content: string }) => void replies.push(p.content),
    deferReply: async () => undefined,
    editReply: async (p: { content: string }) => void replies.push(p.content),
  };
  const done = link.execute(ctx, interaction as never);
  return { db, replies, done };
}

test('/link with visible AC history links without a warning', async () => {
  const t = run(async () => [sub]);
  await t.done;
  assert.equal(t.db.links.get('g1', 'u1')?.leetcodeUsername, 'alice');
  assert.equal(t.replies.length, 1);
  assert.ok(t.replies[0]?.includes('已綁定'));
  assert.ok(!t.replies[0]?.includes('⚠️'));
});

test('/link with an empty AC list still links, and warns about a private profile', async () => {
  const t = run(async () => []);
  await t.done;
  assert.equal(t.db.links.get('g1', 'u1')?.leetcodeUsername, 'alice');
  assert.ok(t.replies[0]?.includes('已綁定'));
  assert.ok(t.replies[0]?.includes('⚠️'));
  assert.ok(t.replies[0]?.includes('公開'));
});

test('/link replacing an old username keeps the update message and still warns when empty', async () => {
  const t = run(async () => []);
  t.db.links.set('g1', 'u1', 'old-name');
  await t.done;
  assert.equal(t.db.links.get('g1', 'u1')?.leetcodeUsername, 'alice');
  assert.ok(t.replies[0]?.includes('更新為'));
  assert.ok(t.replies[0]?.includes('⚠️'));
});

test('/link does not store anything when the user is not found or LeetCode fails', async () => {
  const missing = run(async () => {
    throw new LeetCodeUserNotFoundError('alice');
  });
  await missing.done;
  assert.equal(missing.db.links.get('g1', 'u1'), null);
  assert.ok(missing.replies[0]?.includes('找不到'));

  const down = run(async () => {
    throw new LeetCodeApiError('boom', 503);
  });
  await down.done;
  assert.equal(down.db.links.get('g1', 'u1'), null);
  assert.ok(down.replies[0]?.includes('稍後再試'));
});

test('/link rejects an invalid username before calling LeetCode', async () => {
  let called = false;
  const t = run(async () => {
    called = true;
    return [];
  }, 'bad name!');
  await t.done;
  assert.equal(called, false);
  assert.equal(t.db.links.get('g1', 'u1'), null);
});
