import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { ChatInputCommandInteraction } from 'discord.js';
import link from '../../commands/link.js';
import status from '../../commands/status.js';
import unlink from '../../commands/unlink.js';
import type { BotContext } from '../../context.js';
import { createDatabase, type Repos } from '../../db/database.js';
import { LeetCodeApiError, LeetCodeUserNotFoundError, type AcSubmission, type DailyProblem, type LeetCodeClient } from '../../types.js';

const GUILD = 'g1';
const WS = 1_765_411_200;

interface Sent { kind: string; payload: Record<string, unknown> }
function fakeInteraction(opts: { guildId?: string | null; userId?: string; username?: string }) {
  const sent: Sent[] = [];
  const i = {
    guildId: opts.guildId === undefined ? GUILD : opts.guildId,
    user: { id: opts.userId ?? '111' },
    options: { getString: () => opts.username ?? '' },
    async reply(p: Record<string, unknown>) { sent.push({ kind: 'reply', payload: p }); },
    async deferReply(p?: Record<string, unknown>) { sent.push({ kind: 'defer', payload: p ?? {} }); },
    async editReply(p: Record<string, unknown>) { sent.push({ kind: 'edit', payload: p }); },
  };
  return { interaction: i as unknown as ChatInputCommandInteraction, sent };
}

const lastContent = (sent: Sent[]): string => String(sent.at(-1)?.payload.content ?? '');
const noPing = (sent: Sent[]): void => {
  for (const s of sent.filter((x) => x.kind !== 'defer')) {
    assert.deepEqual((s.payload.allowedMentions as { parse: unknown[] }).parse, [], s.kind);
  }
};

describe('commands', () => {
  let db: Repos;
  let acCalls: Array<[string, number | undefined]>;
  let acImpl: (u: string) => AcSubmission[] | Error;
  let problem: DailyProblem | null;
  let ctx: BotContext;

  beforeEach(() => {
    db = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY'] });
    acCalls = [];
    acImpl = () => [];
    problem = {
      guildId: GUILD, dayKey: '2025-12-11', windowStart: WS, windowEnd: WS + 86_400, titleSlug: 'two-sum', frontendId: '1',
      title: 'Two Sum', difficulty: 'EASY', url: 'https://leetcode.com/problems/two-sum/', messageId: null,
    };
    const leetcode: LeetCodeClient = {
      listProblems: async () => [],
      getProblem: async () => null,
      async getRecentAc(u, limit) {
        acCalls.push([u, limit]);
        const r = acImpl(u);
        if (r instanceof Error) throw r;
        return r;
      },
    };
    ctx = {
      db, leetcode,
      daily: { start() {}, stop() {}, reschedule() {}, ensureToday: async () => problem, rotate: async () => null },
    } as unknown as BotContext;
  });

  it('all three commands are guild-only', () => {
    assert.equal(link.data.toJSON().dm_permission, false);
    assert.equal(unlink.data.toJSON().dm_permission, false);
    assert.equal(status.data.toJSON().dm_permission, false);
  });

  describe('/link', () => {
    it('rejects an invalid username without calling LeetCode', async () => {
      const { interaction, sent } = fakeInteraction({ username: 'bad name!' });
      await link.execute(ctx, interaction);
      assert.equal(acCalls.length, 0);
      assert.equal(db.links.get(GUILD, '111'), null);
      assert.match(lastContent(sent), /格式不正確/);
      noPing(sent);
    });
    it('verifies with getRecentAc(username, 1), accepts an empty list, stores and confirms ephemerally', async () => {
      const { interaction, sent } = fakeInteraction({ username: 'Neal_Wu' });
      await link.execute(ctx, interaction);
      assert.deepEqual(acCalls, [['Neal_Wu', 1]]);
      assert.equal(db.links.get(GUILD, '111')?.leetcodeUsername, 'Neal_Wu');
      assert.equal(sent[0]?.kind, 'defer');
      assert.ok(sent[0]!.payload.flags, 'deferred ephemerally');
      assert.match(lastContent(sent), /已綁定/);
      noPing(sent);
    });
    it('rejects unknown users and does not store', async () => {
      acImpl = (u) => new LeetCodeUserNotFoundError(u);
      const { interaction, sent } = fakeInteraction({ username: 'ghost' });
      await link.execute(ctx, interaction);
      assert.equal(db.links.get(GUILD, '111'), null);
      assert.match(lastContent(sent), /找不到/);
    });
    it('does not store when LeetCode is down', async () => {
      acImpl = () => new LeetCodeApiError('503', 503);
      const { interaction, sent } = fakeInteraction({ username: 'someone' });
      await link.execute(ctx, interaction);
      assert.equal(db.links.get(GUILD, '111'), null);
      assert.match(lastContent(sent), /稍後再試/);
    });
    it('replaces an existing link', async () => {
      db.links.set(GUILD, '111', 'oldname');
      const { interaction, sent } = fakeInteraction({ username: 'newname' });
      await link.execute(ctx, interaction);
      assert.equal(db.links.get(GUILD, '111')?.leetcodeUsername, 'newname');
      assert.match(lastContent(sent), /更新/);
    });
    it('refuses outside a guild', async () => {
      const { interaction, sent } = fakeInteraction({ guildId: null, username: 'x' });
      await link.execute(ctx, interaction);
      assert.equal(acCalls.length, 0);
      assert.match(lastContent(sent), /伺服器/);
    });
  });

  describe('/unlink', () => {
    it('removes the link', async () => {
      db.links.set(GUILD, '111', 'me');
      const { interaction, sent } = fakeInteraction({});
      await unlink.execute(ctx, interaction);
      assert.equal(db.links.get(GUILD, '111'), null);
      assert.match(lastContent(sent), /已取消綁定/);
      assert.ok(sent[0]!.payload.flags);
      noPing(sent);
    });
    it('says so when there was no link', async () => {
      const { interaction, sent } = fakeInteraction({});
      await unlink.execute(ctx, interaction);
      assert.match(lastContent(sent), /沒有綁定/);
    });
  });

  describe('/status', () => {
    it('defers, then edits with an embed and no pings', async () => {
      db.links.set(GUILD, '1', 'alice');
      db.links.set(GUILD, '2', 'bob');
      const filler: AcSubmission = { id: 'z', title: 'Z', titleSlug: 'z', timestamp: WS - 5 };
      acImpl = (u) => (u === 'alice' ? [{ id: 'a', title: 'Two Sum', titleSlug: 'two-sum', timestamp: WS + 60 }, filler] : [filler]);
      const { interaction, sent } = fakeInteraction({});
      await status.execute(ctx, interaction);
      assert.equal(sent[0]?.kind, 'defer');
      const edit = sent.at(-1)!;
      assert.equal(edit.kind, 'edit');
      noPing(sent);
      type EmbedJson = { description: string; fields: Array<{ name: string; value: string }>; footer: { text: string } };
      const embed = (edit.payload.embeds as Array<{ toJSON(): EmbedJson }>)[0]!.toJSON();
      assert.match(embed.description, /1\. Two Sum/);
      assert.equal(embed.fields.length, 2);
      assert.match(embed.fields[0]!.value, /<@1>/);
      assert.match(embed.fields[1]!.value, /<@2>/);
      assert.match(embed.footer.text, /2/);
    });
    it('tells the user when there is no problem yet', async () => {
      problem = null;
      const { interaction, sent } = fakeInteraction({});
      await status.execute(ctx, interaction);
      assert.match(lastContent(sent), /還沒有題目/);
    });
    it('reports a failure instead of throwing', async () => {
      ctx.daily.ensureToday = async () => { throw new Error('db down'); };
      const origError = console.error;
      console.error = () => {};
      try {
        const { interaction, sent } = fakeInteraction({});
        await status.execute(ctx, interaction);
        assert.match(lastContent(sent), /發生錯誤/);
      } finally {
        console.error = origError;
      }
    });
  });
});
