import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import type { BotContext } from '../context.js';
import { createDatabase, type Repos } from '../db/database.js';
import type { Difficulty, GuildSettings } from '../types.js';
import command, {
  applyPoolOptions,
  formatHour,
  formatPool,
  formatSettings,
  missingChannelPermissions,
  normalizePool,
  validateRotateHour,
} from './settings.js';

const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const GUILD = 'g1';
const ALL: Difficulty[] = ['EASY', 'MEDIUM', 'HARD'];

// ---------------------------------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------------------------------

test('normalizePool: canonical order, dedupe, drops unknown', () => {
  assert.deepEqual(normalizePool(['HARD', 'EASY', 'HARD']), ['EASY', 'HARD']);
  assert.deepEqual(normalizePool(['HARD', 'MEDIUM', 'EASY']), ALL);
  assert.deepEqual(normalizePool(['NOPE' as Difficulty, 'MEDIUM']), ['MEDIUM']);
  assert.deepEqual(normalizePool([]), []);
});

test('applyPoolOptions: no options touches nothing', () => {
  const r = applyPoolOptions(['EASY', 'MEDIUM'], {});
  assert.ok(r.ok);
  assert.deepEqual(r.pool, ['EASY', 'MEDIUM']);
  assert.equal(r.touched, false);
  assert.equal(r.changed, false);
  const n = applyPoolOptions(['EASY'], { easy: null, medium: null, hard: null });
  assert.ok(n.ok && !n.touched && !n.changed);
});

test('applyPoolOptions: true adds, false removes, only provided options change', () => {
  const add = applyPoolOptions(['EASY'], { hard: true });
  assert.ok(add.ok);
  assert.deepEqual(add.pool, ['EASY', 'HARD']);
  assert.ok(add.changed && add.touched);

  const remove = applyPoolOptions(ALL, { medium: false });
  assert.ok(remove.ok);
  assert.deepEqual(remove.pool, ['EASY', 'HARD']);

  const mixed = applyPoolOptions(['EASY', 'MEDIUM'], { easy: false, hard: true });
  assert.ok(mixed.ok);
  assert.deepEqual(mixed.pool, ['MEDIUM', 'HARD']);
});

test('applyPoolOptions: keeps EASY, MEDIUM, HARD order regardless of input or insertion order', () => {
  const r = applyPoolOptions(['HARD'], { easy: true, medium: true });
  assert.ok(r.ok);
  assert.deepEqual(r.pool, ['EASY', 'MEDIUM', 'HARD']);
  const r2 = applyPoolOptions(['HARD', 'EASY'], { medium: true });
  assert.ok(r2.ok);
  assert.deepEqual(r2.pool, ['EASY', 'MEDIUM', 'HARD']);
});

test('applyPoolOptions: setting a value already present is a touched no-op', () => {
  const r = applyPoolOptions(['EASY', 'MEDIUM'], { easy: true, hard: false });
  assert.ok(r.ok);
  assert.deepEqual(r.pool, ['EASY', 'MEDIUM']);
  assert.ok(r.touched);
  assert.equal(r.changed, false);
});

test('applyPoolOptions: rejects an empty result', () => {
  assert.equal(applyPoolOptions(['EASY'], { easy: false }).ok, false);
  assert.equal(applyPoolOptions(ALL, { easy: false, medium: false, hard: false }).ok, false);
  const r = applyPoolOptions(['MEDIUM'], { medium: false, hard: false });
  assert.ok(!r.ok);
  assert.match(r.error, /至少/);
});

test('applyPoolOptions: removing one and adding another leaves a non-empty pool', () => {
  const r = applyPoolOptions(['EASY'], { easy: false, hard: true });
  assert.ok(r.ok);
  assert.deepEqual(r.pool, ['HARD']);
});

test('applyPoolOptions does not mutate its input', () => {
  const input: Difficulty[] = ['EASY', 'MEDIUM'];
  applyPoolOptions(input, { hard: true, easy: false });
  assert.deepEqual(input, ['EASY', 'MEDIUM']);
});

test('validateRotateHour: accepts 0..23 integers', () => {
  for (let h = 0; h <= 23; h++) {
    const r = validateRotateHour(h);
    assert.ok(r.ok);
    assert.equal(r.hour, h);
  }
});

test('validateRotateHour: rejects out of range, non-integers and non-numbers', () => {
  for (const bad of [-1, 24, 100, 1.5, 7.0000001, NaN, Infinity, -Infinity, '8', null, undefined, {}, true]) {
    const r = validateRotateHour(bad);
    assert.equal(r.ok, false, `expected ${String(bad)} to be rejected`);
  }
});

test('formatHour zero-pads', () => {
  assert.equal(formatHour(0), '00:00');
  assert.equal(formatHour(8), '08:00');
  assert.equal(formatHour(23), '23:00');
});

test('formatPool lists in canonical order', () => {
  assert.equal(formatPool(['HARD', 'EASY']), '簡單 Easy、困難 Hard');
});

const baseSettings: GuildSettings = {
  guildId: GUILD,
  channelId: '123',
  rotateHour: 8,
  difficultyPool: ['EASY', 'MEDIUM'],
  mentionRoleId: '456',
  enabled: true,
};

test('formatSettings: shows every field and the next rotation', () => {
  const text = formatSettings(baseSettings, at('2026-12-12T08:00:00+08:00'));
  assert.match(text, /<#123>/);
  assert.match(text, /啟用/);
  assert.match(text, /08:00/);
  assert.match(text, /簡單 Easy、中等 Medium/);
  assert.doesNotMatch(text, /困難/);
  assert.match(text, /<@&456>/);
  assert.match(text, /2026-12-12 08:00/);
  assert.match(text, /台北時間/);
});

test('formatSettings: unconfigured channel, no role, disabled', () => {
  const text = formatSettings(
    { ...baseSettings, channelId: null, mentionRoleId: null, enabled: false, rotateHour: 0 },
    at('2026-12-12T00:00:00+08:00'),
  );
  assert.match(text, /尚未設定/);
  assert.match(text, /停用/);
  assert.match(text, /提及身分組：無/);
  assert.match(text, /每天 00:00/);
  assert.match(text, /2026-12-12 00:00/);
});

test('formatSettings prints exactly the next rotation it is given (Taipei time)', () => {
  const text = formatSettings({ ...baseSettings, rotateHour: 23 }, at('2026-12-12T20:00:00+08:00'));
  assert.match(text, /下次換題：2026-12-12 20:00（台北時間）/);
});

test('missingChannelPermissions', () => {
  const granting = (...flags: bigint[]) => ({ has: (p: bigint) => flags.includes(p) });
  const all = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
  assert.deepEqual(missingChannelPermissions(granting(...all)), []);
  assert.deepEqual(missingChannelPermissions(granting(PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages)), [
    '嵌入連結',
  ]);
  assert.deepEqual(missingChannelPermissions(granting()), ['檢視頻道', '傳送訊息', '嵌入連結']);
  assert.deepEqual(missingChannelPermissions(null), ['檢視頻道', '傳送訊息', '嵌入連結']);
  assert.deepEqual(missingChannelPermissions(undefined), ['檢視頻道', '傳送訊息', '嵌入連結']);
});

// ---------------------------------------------------------------------------------------------------
// Command definition
// ---------------------------------------------------------------------------------------------------

test('command definition: guild-only, ManageGuild default permission, expected subcommands', () => {
  const json = command.data.toJSON();
  assert.equal(json.name, 'settings');
  assert.equal(json.default_member_permissions, PermissionFlagsBits.ManageGuild.toString());
  assert.equal(json.dm_permission, false);
  const subs = (json.options ?? []).map((o) => o.name);
  assert.deepEqual(subs, ['show', 'pool', 'rotate-hour', 'channel', 'role', 'enable', 'disable']);
});

test('command definition: rotate-hour has Discord min/max 0..23 and is required', () => {
  const json = command.data.toJSON();
  const sub = json.options?.find((o) => o.name === 'rotate-hour') as unknown as { options: Record<string, unknown>[] };
  const hour = sub.options[0]!;
  assert.equal(hour.min_value, 0);
  assert.equal(hour.max_value, 23);
  assert.equal(hour.required, true);
});

test('command definition: channel option is limited to text/announcement channels', () => {
  const json = command.data.toJSON();
  const sub = json.options?.find((o) => o.name === 'channel') as unknown as { options: Record<string, unknown>[] };
  assert.deepEqual(sub.options[0]!.channel_types, [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
});

// ---------------------------------------------------------------------------------------------------
// execute() with a fake interaction
// ---------------------------------------------------------------------------------------------------

interface FakeOpts {
  sub: string;
  bools?: Record<string, boolean>;
  hour?: number;
  channel?: unknown;
  role?: { id: string } | null;
  canManage?: boolean;
  guildId?: string | null;
  botGranted?: bigint[];
}

interface Reply {
  content?: string;
  flags?: unknown;
  allowedMentions?: unknown;
}

function makeHarness() {
  const db: Repos = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY', 'MEDIUM', 'HARD'] });
  let reschedules: string[] = [];
  const ctx = {
    db,
    daily: {
      start() {},
      stop() {},
      reschedule: (g: string) => void reschedules.push(g),
      ensureToday: async () => null,
      rotate: async () => null,
    },
  } as unknown as BotContext;

  function run(o: FakeOpts) {
    const replies: Reply[] = [];
    const channel =
      o.channel ??
      ({
        id: 'c1',
        type: ChannelType.GuildText,
        permissionsFor: () => ({
          has: (p: bigint) =>
            (o.botGranted ?? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]).includes(p),
        }),
      } as const);
    const interaction = {
      guildId: o.guildId === undefined ? GUILD : o.guildId,
      memberPermissions: { has: (p: bigint) => (o.canManage ?? true) && p === PermissionFlagsBits.ManageGuild },
      guild: { members: { me: { id: 'bot' }, fetchMe: async () => ({ id: 'bot' }) } },
      replied: false,
      deferred: false,
      options: {
        getSubcommand: () => o.sub,
        getBoolean: (n: string) => o.bools?.[n] ?? null,
        getInteger: () => o.hour ?? null,
        getChannel: () => channel,
        getRole: () => o.role ?? null,
      },
      reply: async (r: Reply) => {
        replies.push(r);
      },
      followUp: async (r: Reply) => {
        replies.push(r);
      },
    } as unknown as ChatInputCommandInteraction;
    return {
      replies,
      done: command.execute(ctx, interaction),
    };
  }

  return {
    ctx,
    db,
    run,
    reschedules: () => reschedules,
    resetReschedules: () => (reschedules = []),
  };
}

const isEphemeral = (r: Reply) => r.flags === MessageFlags.Ephemeral;

test('execute: without ManageGuild nothing is written or rescheduled', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'pool', bools: { easy: false }, canManage: false });
  await done;
  assert.equal(replies.length, 1);
  assert.ok(isEphemeral(replies[0]!));
  assert.match(replies[0]!.content!, /管理伺服器/);
  assert.deepEqual(h.db.settings.get(GUILD).difficultyPool, ALL);
  assert.equal(h.reschedules().length, 0);
});

test('execute: outside a guild is rejected', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'show', guildId: null });
  await done;
  assert.equal(replies.length, 1);
  assert.ok(isEphemeral(replies[0]!));
  assert.equal(h.reschedules().length, 0);
});

test('execute show: ephemeral, no mentions, no reschedule', async () => {
  const h = makeHarness();
  h.db.settings.update(GUILD, { channelId: '999', mentionRoleId: '777' });
  const { replies, done } = h.run({ sub: 'show' });
  await done;
  assert.equal(replies.length, 1);
  assert.ok(isEphemeral(replies[0]!));
  assert.deepEqual(replies[0]!.allowedMentions, { parse: [] });
  assert.match(replies[0]!.content!, /<#999>/);
  assert.match(replies[0]!.content!, /<@&777>/);
  assert.match(replies[0]!.content!, /08:00/);
  assert.equal(h.reschedules().length, 0);
});

test('execute pool: change saves in canonical order and reschedules exactly once', async () => {
  const h = makeHarness();
  h.db.settings.update(GUILD, { difficultyPool: ['EASY'] });
  const { replies, done } = h.run({ sub: 'pool', bools: { hard: true, medium: true } });
  await done;
  assert.deepEqual(h.db.settings.get(GUILD).difficultyPool, ALL);
  assert.deepEqual(h.reschedules(), [GUILD]);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0]!.allowedMentions, { parse: [] });
  assert.match(replies[0]!.content!, /簡單 Easy、中等 Medium、困難 Hard/);
});

test('execute pool: removing a difficulty persists', async () => {
  const h = makeHarness();
  await h.run({ sub: 'pool', bools: { hard: false } }).done;
  assert.deepEqual(h.db.settings.get(GUILD).difficultyPool, ['EASY', 'MEDIUM']);
  assert.equal(h.reschedules().length, 1);
});

test('execute pool: emptying the pool is rejected without write or reschedule', async () => {
  const h = makeHarness();
  h.db.settings.update(GUILD, { difficultyPool: ['MEDIUM'] });
  const { replies, done } = h.run({ sub: 'pool', bools: { medium: false } });
  await done;
  assert.deepEqual(h.db.settings.get(GUILD).difficultyPool, ['MEDIUM']);
  assert.equal(h.reschedules().length, 0);
  assert.equal(replies.length, 1);
  assert.ok(isEphemeral(replies[0]!));
  assert.match(replies[0]!.content!, /至少/);
});

test('execute pool: no options only shows the pool', async () => {
  const h = makeHarness();
  h.db.settings.update(GUILD, { difficultyPool: ['HARD'] });
  const { replies, done } = h.run({ sub: 'pool' });
  await done;
  assert.deepEqual(h.db.settings.get(GUILD).difficultyPool, ['HARD']);
  assert.equal(h.reschedules().length, 0);
  assert.ok(isEphemeral(replies[0]!));
  assert.match(replies[0]!.content!, /困難 Hard/);
});

test('execute rotate-hour: saves, reschedules once, reports hour, next rotation and Taipei note', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'rotate-hour', hour: 3 });
  await done;
  assert.equal(h.db.settings.get(GUILD).rotateHour, 3);
  assert.deepEqual(h.reschedules(), [GUILD]);
  const text = replies[0]!.content!;
  assert.match(text, /03:00/);
  assert.match(text, /輪替時間已改為每天 03:00（台北時間）/);
  assert.match(text, /目前這一題不會被中斷或重發，新的時間從下一次換題開始/);
  assert.match(text, /下次換題時間：\d{4}-\d{2}-\d{2} 03:00（台北時間）/);
  assert.deepEqual(replies[0]!.allowedMentions, { parse: [] });
});

test('execute rotate-hour: next rotation is read after reschedule (running problem keeps its own window)', async () => {
  const h = makeHarness();
  const problem = {
    guildId: GUILD,
    dayKey: '2026-12-11',
    windowStart: at('2026-12-11T08:00:00+08:00'),
    windowEnd: at('2026-12-12T08:00:00+08:00'),
    titleSlug: 'two-sum',
    frontendId: '1',
    title: 'Two Sum',
    difficulty: 'EASY' as const,
    url: 'https://leetcode.com/problems/two-sum/',
    messageId: null,
  };
  // The real DailyService rewrites the running problem's windowEnd inside reschedule(); simulate that.
  const newEnd = at('2099-01-02T20:00:00+08:00');
  h.db.daily.save({ ...problem, windowStart: at('2099-01-01T08:00:00+08:00'), windowEnd: at('2099-01-02T08:00:00+08:00'), dayKey: '2099-01-01' });
  (h.ctx.daily as { reschedule: (g: string) => void }).reschedule = () => {
    h.db.daily.save({ ...problem, windowStart: at('2099-01-01T08:00:00+08:00'), windowEnd: newEnd, dayKey: '2099-01-01' });
  };
  const { replies, done } = h.run({ sub: 'rotate-hour', hour: 20 });
  await done;
  assert.match(replies[0]!.content!, /下次換題時間：2099-01-02 20:00（台北時間）/);
});

test('execute show: next rotation comes from the running problem window, not plain hour math', async () => {
  const h = makeHarness();
  h.db.daily.save({
    guildId: GUILD,
    dayKey: '2099-01-01',
    windowStart: at('2099-01-01T08:00:00+08:00'),
    windowEnd: at('2099-01-02T20:00:00+08:00'),
    titleSlug: 'two-sum',
    frontendId: '1',
    title: 'Two Sum',
    difficulty: 'EASY',
    url: 'https://leetcode.com/problems/two-sum/',
    messageId: null,
  });
  const { replies, done } = h.run({ sub: 'show' });
  await done;
  assert.match(replies[0]!.content!, /下次換題：2099-01-02 20:00（台北時間）/);
});

test('execute pool/channel/enable replies state their effect and the next rotation', async () => {
  const h = makeHarness();
  const pool = h.run({ sub: 'pool', bools: { hard: false } });
  await pool.done;
  assert.match(pool.replies[0]!.content!, /只會影響下一次選題/);
  assert.match(pool.replies[0]!.content!, /下次換題時間：\d{4}-\d{2}-\d{2} 08:00/);
  const channel = h.run({ sub: 'channel' });
  await channel.done;
  assert.match(channel.replies[0]!.content!, /不會重新發送/);
  assert.match(channel.replies[0]!.content!, /下次換題時間：/);
  const enable = h.run({ sub: 'enable' });
  await enable.done;
  assert.match(enable.replies[0]!.content!, /發送一次/);
  assert.match(enable.replies[0]!.content!, /下次換題時間：/);
});

test('execute rotate-hour: invalid hour never writes or reschedules', async () => {
  for (const bad of [24, -1, 1.5, NaN]) {
    const h = makeHarness();
    const { replies, done } = h.run({ sub: 'rotate-hour', hour: bad });
    await done;
    assert.equal(h.db.settings.get(GUILD).rotateHour, 8, `hour ${bad}`);
    assert.equal(h.reschedules().length, 0, `hour ${bad}`);
    assert.ok(isEphemeral(replies[0]!));
    assert.match(replies[0]!.content!, /0 到 23/);
  }
});

test('execute channel: saves and reschedules when the bot has the permissions', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'channel' });
  await done;
  assert.equal(h.db.settings.get(GUILD).channelId, 'c1');
  assert.deepEqual(h.reschedules(), [GUILD]);
  assert.match(replies[0]!.content!, /<#c1>/);
});

test('execute channel: missing permission is rejected with the missing names', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({
    sub: 'channel',
    botGranted: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
  });
  await done;
  assert.equal(h.db.settings.get(GUILD).channelId, null);
  assert.equal(h.reschedules().length, 0);
  assert.ok(isEphemeral(replies[0]!));
  assert.match(replies[0]!.content!, /嵌入連結/);
  assert.doesNotMatch(replies[0]!.content!, /傳送訊息/);
});

test('execute channel: no permissions at all lists all three', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'channel', botGranted: [] });
  await done;
  assert.match(replies[0]!.content!, /檢視頻道、傳送訊息、嵌入連結/);
  assert.equal(h.db.settings.get(GUILD).channelId, null);
});

test('execute channel: voice channel (or other non-text type) is rejected', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({
    sub: 'channel',
    channel: { id: 'v1', type: ChannelType.GuildVoice, permissionsFor: () => ({ has: () => true }) },
  });
  await done;
  assert.equal(h.db.settings.get(GUILD).channelId, null);
  assert.equal(h.reschedules().length, 0);
  assert.match(replies[0]!.content!, /文字頻道/);
});

test('execute channel: partial channel without permissionsFor is rejected', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'channel', channel: { id: 'c9', type: ChannelType.GuildText } });
  await done;
  assert.equal(h.db.settings.get(GUILD).channelId, null);
  assert.equal(h.reschedules().length, 0);
  assert.ok(isEphemeral(replies[0]!));
});

test('execute role: sets and clears without rescheduling', async () => {
  const h = makeHarness();
  await h.run({ sub: 'role', role: { id: 'r1' } }).done;
  assert.equal(h.db.settings.get(GUILD).mentionRoleId, 'r1');
  const { replies, done } = h.run({ sub: 'role' });
  await done;
  assert.equal(h.db.settings.get(GUILD).mentionRoleId, null);
  assert.match(replies[0]!.content!, /清除/);
  assert.equal(h.reschedules().length, 0);
});

test('execute role: @everyone (role id equals guild id) is rejected', async () => {
  const h = makeHarness();
  const { replies, done } = h.run({ sub: 'role', role: { id: GUILD } });
  await done;
  assert.equal(h.db.settings.get(GUILD).mentionRoleId, null);
  assert.ok(isEphemeral(replies[0]!));
});

test('execute enable/disable: toggles and reschedules once each', async () => {
  const h = makeHarness();
  await h.run({ sub: 'disable' }).done;
  assert.equal(h.db.settings.get(GUILD).enabled, false);
  assert.equal(h.reschedules().length, 1);
  const { replies, done } = h.run({ sub: 'enable' });
  await done;
  assert.equal(h.db.settings.get(GUILD).enabled, true);
  assert.equal(h.reschedules().length, 2);
  assert.match(replies[0]!.content!, /尚未設定頻道/);
});

test('execute: a throwing reschedule does not throw, and the setting stays saved', async () => {
  const h = makeHarness();
  (h.ctx.daily as { reschedule: (g: string) => void }).reschedule = () => {
    throw new Error('boom');
  };
  const { replies, done } = h.run({ sub: 'disable' });
  await assert.doesNotReject(done);
  assert.equal(h.db.settings.get(GUILD).enabled, false);
  assert.match(replies[0]!.content!, /重新排程/);
});

test('execute: a failing db write replies ephemerally instead of throwing', async () => {
  const h = makeHarness();
  (h.ctx.db.settings as { update: unknown }).update = () => {
    throw new Error('disk full');
  };
  const { replies, done } = h.run({ sub: 'disable' });
  await assert.doesNotReject(done);
  assert.equal(replies.length, 1);
  assert.ok(isEphemeral(replies[0]!));
  assert.equal(h.reschedules().length, 0);
});

test('execute: settings are per guild', async () => {
  const h = makeHarness();
  await h.run({ sub: 'rotate-hour', hour: 5 }).done;
  assert.equal(h.db.settings.get(GUILD).rotateHour, 5);
  assert.equal(h.db.settings.get('other').rotateHour, 8);
});
