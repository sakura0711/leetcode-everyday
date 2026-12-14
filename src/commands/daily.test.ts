import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import type { BotContext } from '../context.js';
import type { DailyProblem, GuildSettings } from '../types.js';
import { nowSec } from '../utils/time.js';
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
  sub: 'today' | 'rotate' | 'add';
  manageGuild?: boolean;
  guildId?: string | null;
  settings?: Partial<GuildSettings>;
  ensureToday?: DailyProblem | null;
  rotate?: DailyProblem | null;
  before?: DailyProblem | null;
  extras?: DailyProblem[];
  addExtra?: DailyProblem | null;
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
    db: {
      settings: { get: () => settings },
      daily: { latest: () => opts.before ?? null },
      extras: { list: () => opts.extras ?? [] },
    },
    daily: {
      addExtra: async () => (calls.push('addExtra'), opts.addExtra ?? null),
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
  test('guild-only with today, rotate and add subcommands', () => {
    const json = daily.data.toJSON() as { name: string; dm_permission?: boolean; options?: { name: string }[] };
    assert.equal(json.name, 'daily');
    assert.equal(json.dm_permission, false);
    assert.deepEqual(json.options?.map((o) => o.name), ['today', 'rotate', 'add']);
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

describe('/daily today with extras', () => {
  test('one embed for the main problem and one per extra, each with its own jump link', async () => {
    const extras = [
      { ...problem, titleSlug: 'b', frontendId: '2', title: 'B', messageId: 'm2' },
      { ...problem, titleSlug: 'c', frontendId: '3', title: 'C', messageId: null },
    ];
    const t = setup({ sub: 'today', ensureToday: { ...problem, messageId: 'm1' }, extras });
    await t.run();
    const embeds = t.replies[1]?.payload.embeds.map((e: any) => e.toJSON());
    assert.deepEqual(embeds.map((e: any) => e.title), ['#1 Two Sum', '#2 B', '#3 C']);
    assert.match(embeds[0].description, /channels\/g1\/c1\/m1/);
    assert.match(embeds[1].description, /加題 1 .*channels\/g1\/c1\/m2/);
    assert.match(embeds[2].description, /加題 2$/);
  });
});

describe('/daily add', () => {
  const extra = { ...problem, titleSlug: 'b', frontendId: '2', title: 'B', messageId: 'm2' };
  const running = { ...problem, windowEnd: nowSec() + 3600 };
  const five = Array.from({ length: 5 }, (_, i) => ({ ...extra, titleSlug: `x${i}` }));

  test('without Manage Server: refused, nothing added', async () => {
    const t = setup({ sub: 'add', manageGuild: false, addExtra: extra });
    await t.run();
    assert.deepEqual(t.calls, []);
    assert.match(t.replies[0]?.payload.content, /管理伺服器/);
    assert.equal(t.replies[0]?.payload.flags, MessageFlags.Ephemeral);
  });

  test('disabled / no channel: refused before adding', async () => {
    for (const settings of [{ enabled: false }, { channelId: null }]) {
      const t = setup({ sub: 'add', manageGuild: true, settings });
      await t.run();
      assert.deepEqual(t.calls, []);
      assert.equal(t.replies[0]?.kind, 'reply');
    }
  });

  test('success: ephemeral reply with the position in today', async () => {
    const t = setup({ sub: 'add', manageGuild: true, addExtra: extra, extras: [extra] });
    await t.run();
    assert.deepEqual(t.calls, ['addExtra']);
    assert.equal(t.replies[0]?.payload.flags, MessageFlags.Ephemeral);
    assert.equal(t.replies[1]?.payload.content, '已加題：#2 B（今日第 2 題）');
  });

  test('saved but not posted: says so', async () => {
    const t = setup({ sub: 'add', manageGuild: true, addExtra: { ...extra, messageId: null } });
    await t.run();
    assert.match(t.replies[1]?.payload.content, /無法發送到頻道/);
  });

  test('limit and failure have different messages', async () => {
    const full = setup({ sub: 'add', manageGuild: true, addExtra: null, before: running, extras: five });
    await full.run();
    assert.match(full.replies[1]?.payload.content, /上限（5 題）/);
    const failed = setup({ sub: 'add', manageGuild: true, addExtra: null, before: running, extras: [] });
    await failed.run();
    assert.match(failed.replies[1]?.payload.content, /加題失敗/);
    const stale = setup({ sub: 'add', manageGuild: true, addExtra: null, before: { ...problem, windowEnd: 2 }, extras: five });
    await stale.run();
    assert.match(stale.replies[1]?.payload.content, /加題失敗/, 'yesterday being full is not today being full');
  });
});
