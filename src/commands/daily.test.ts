import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import type { BotContext } from '../context.js';
import type { DailyProblem, GuildSettings } from '../types.js';
import daily from './daily.js';

const problem: DailyProblem = {
  guildId: 'g1',
  dayKey: '2026-12-11',
  windowStart: 1,
  windowEnd: 2,
  titleSlug: 'two-sum',
  frontendId: '1',
  title: 'Two Sum',
  difficulty: 'EASY',
  url: 'https://leetcode.com/problems/two-sum/',
  messageId: null,
};

function setup(opts: {
  sub: 'today' | 'rotate';
  manageGuild?: boolean;
  guildId?: string | null;
  settings?: Partial<GuildSettings>;
  ensureToday?: DailyProblem | null;
  rotate?: DailyProblem | null;
  before?: DailyProblem | null;
}) {
  const calls: string[] = [];
  const replies: { kind: string; payload: any }[] = [];
  const settings: GuildSettings = {
    guildId: 'g1',
    channelId: 'c1',
    rotateHour: 8,
    difficultyPool: ['EASY'],
    mentionRoleId: null,
    enabled: true,
    ...opts.settings,
  };
  const ctx = {
    db: { settings: { get: () => settings }, daily: { latest: () => opts.before ?? null } },
    daily: {
      ensureToday: async () => (calls.push('ensureToday'), opts.ensureToday ?? null),
      rotate: async (_g: string, o: unknown) => (calls.push(`rotate:${JSON.stringify(o)}`), opts.rotate ?? null),
    },
  } as unknown as BotContext;
  const interaction = {
    guildId: opts.guildId === undefined ? 'g1' : opts.guildId,
    options: { getSubcommand: () => opts.sub },
    memberPermissions: { has: (p: bigint) => opts.manageGuild === true && p === PermissionFlagsBits.ManageGuild },
    reply: async (p: unknown) => void replies.push({ kind: 'reply', payload: p }),
    deferReply: async (p?: unknown) => void replies.push({ kind: 'defer', payload: p }),
    editReply: async (p: unknown) => void replies.push({ kind: 'edit', payload: p }),
  };
  const run = () => daily.execute(ctx, interaction as never);
  return { run, calls, replies };
}

describe('/daily definition', () => {
  test('guild-only with today and rotate subcommands', () => {
    const json = daily.data.toJSON() as { name: string; dm_permission?: boolean; options?: { name: string }[] };
    assert.equal(json.name, 'daily');
    assert.equal(json.dm_permission, false);
    assert.deepEqual(json.options?.map((o) => o.name), ['today', 'rotate']);
  });
});

describe('/daily today', () => {
  test('defers publicly, then shows the problem embed', async () => {
    const t = setup({ sub: 'today', ensureToday: problem });
    await t.run();
    assert.deepEqual(t.calls, ['ensureToday']);
    assert.equal(t.replies[0]?.kind, 'defer');
    assert.equal(t.replies[0]?.payload, undefined, 'public (not ephemeral)');
    const embed = t.replies[1]?.payload.embeds[0].toJSON();
    assert.equal(embed.title, '#1 Two Sum');
    assert.doesNotMatch(embed.description, /discord\.com/, 'no jump link while unannounced');
  });

  test('announced problem: the embed links to the announcement message', async () => {
    const t = setup({ sub: 'today', ensureToday: { ...problem, messageId: 'm5' } });
    await t.run();
    const embed = t.replies[1]?.payload.embeds[0].toJSON();
    assert.match(embed.description, /\(https:\/\/discord\.com\/channels\/g1\/c1\/m5\)/);
    assert.doesNotMatch(embed.description, /取代/);
  });

  test('friendly message when no problem can be produced', async () => {
    const t = setup({ sub: 'today', ensureToday: null });
    await t.run();
    assert.match(t.replies[1]?.payload.content, /目前無法取得今天的題目/);
  });

  test('anyone can use it (no permission needed)', async () => {
    const t = setup({ sub: 'today', ensureToday: problem, manageGuild: false });
    await t.run();
    assert.equal(t.replies[1]?.kind, 'edit');
  });

  test('outside a guild it refuses', async () => {
    const t = setup({ sub: 'today', guildId: null });
    await t.run();
    assert.deepEqual(t.calls, []);
    assert.equal(t.replies[0]?.payload.flags, MessageFlags.Ephemeral);
  });
});

describe('/daily rotate', () => {
  test('without Manage Server: ephemeral refusal, nothing rotated', async () => {
    const t = setup({ sub: 'rotate', manageGuild: false, rotate: problem });
    await t.run();
    assert.deepEqual(t.calls, []);
    assert.equal(t.replies.length, 1);
    assert.equal(t.replies[0]?.payload.flags, MessageFlags.Ephemeral);
    assert.match(t.replies[0]?.payload.content, /管理伺服器/);
  });

  test('with permission: defers ephemerally, forces and announces, reports the channel', async () => {
    const t = setup({ sub: 'rotate', manageGuild: true, rotate: { ...problem, messageId: 'm9' } });
    await t.run();
    assert.deepEqual(t.calls, ['rotate:{"force":true,"announce":true}']);
    assert.equal(t.replies[0]?.kind, 'defer');
    assert.equal(t.replies[0]?.payload.flags, MessageFlags.Ephemeral);
    assert.equal(t.replies[1]?.payload.content, '已公告今日題目：#1 Two Sum');
  });

  test('replacing an announced problem names the old one as marked replaced', async () => {
    const old = { ...problem, titleSlug: 'old', frontendId: '2078', title: 'Old One', messageId: 'm1' };
    const t = setup({ sub: 'rotate', manageGuild: true, before: old, rotate: { ...problem, messageId: 'm2' } });
    await t.run();
    assert.equal(t.replies[1]?.payload.content, '已更換今日題目：#1 Two Sum（原題 #2078 已標示為已更換）');
  });

  test('announcement could not be posted: says so', async () => {
    const t = setup({ sub: 'rotate', manageGuild: true, rotate: problem });
    await t.run();
    assert.match(t.replies[1]?.payload.content, /無法發送到頻道/);
  });

  test('LeetCode unreachable: failure message', async () => {
    const t = setup({ sub: 'rotate', manageGuild: true, rotate: null });
    await t.run();
    assert.match(t.replies[1]?.payload.content, /換題失敗/);
  });

  test('no channel configured / disabled guild: refuses before rotating', async () => {
    const a = setup({ sub: 'rotate', manageGuild: true, settings: { channelId: null } });
    await a.run();
    assert.deepEqual(a.calls, []);
    assert.match(a.replies[0]?.payload.content, /頻道/);
    const b = setup({ sub: 'rotate', manageGuild: true, settings: { enabled: false } });
    await b.run();
    assert.deepEqual(b.calls, []);
    assert.match(b.replies[0]?.payload.content, /停用/);
  });
});
