import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { MAX_EXTRAS_PER_DAY, type GuildSettings } from '../../types.js';
import { BACKOFF_MS } from './index.js';
import { nextRotationFor } from './window.js';
import { CHANNEL, GUILD, at, discordError, makeHarness, sentTitle, type Harness } from './testkit.js';

let h: Harness;
afterEach(() => h?.dispose());

const today = () => h.db.daily.latest(GUILD);

describe('rotation at the boundary', () => {
  test('start() catches up immediately, then rotates at the next boundary with a fresh problem', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();

    assert.equal(h.discord.sent.length, 1);
    const first = today();
    assert.equal(first?.dayKey, '2026-12-11');
    assert.equal(first?.windowStart, at('2026-12-11T08:00:00+08:00'));
    assert.equal(first?.windowEnd, at('2026-12-12T08:00:00+08:00'));
    assert.equal(first?.messageId, 'm1');
    assert.equal(h.pending().length, 1, 'exactly one timer per guild');

    await h.advanceTo(at('2026-12-12T07:59:59+08:00'));
    assert.equal(h.discord.sent.length, 1, 'nothing before the boundary');

    await h.advanceTo(at('2026-12-12T08:00:30+08:00'));
    assert.equal(h.discord.sent.length, 2);
    const second = today();
    assert.equal(second?.dayKey, '2026-12-12');
    assert.notEqual(second?.titleSlug, first?.titleSlug);
    assert.equal(second?.messageId, 'm2');
    assert.equal(h.pending().length, 1, 're-armed after firing');

    await h.advanceTo(at('2026-12-13T08:01:00+08:00'));
    assert.equal(h.discord.sent.length, 3);
    assert.equal(h.discord.sent.length, h.db.daily.recentSlugs(GUILD, 10).length);
  });

  test('announcement content: quiet single embed, role mention only in content, no inline fields', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { mentionRoleId: '777', difficultyPool: ['HARD'] } });
    h.svc.start();
    await h.settle();

    const msg = h.discord.sent[0]!;
    assert.equal(msg.channelId, CHANNEL);
    assert.equal(msg.payload.content, '<@&777>');
    assert.deepEqual(msg.payload.allowedMentions, { parse: [], roles: ['777'] });
    assert.equal(msg.payload.embeds.length, 1);
    const embed = msg.payload.embeds[0]!.toJSON() as Record<string, any>;
    assert.equal(embed.title, '#201 Problem 201');
    assert.equal(embed.url, 'https://leetcode.com/problems/problem-201/');
    assert.equal(embed.color, 0xa65d57);
    assert.equal(embed.description, '困難 · 2026-12-11');
    assert.equal(embed.fields, undefined);
    assert.equal(embed.footer.text, '下次換題 2026-12-12 08:00（台北時間）· /link 綁定帳號 · /status 看進度');
  });

  test('difficulty colors are the muted ones', async () => {
    const colors: Record<string, number> = {};
    for (const d of ['EASY', 'MEDIUM', 'HARD'] as const) {
      h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { difficultyPool: [d] } });
      h.svc.start();
      await h.settle();
      colors[d] = (h.discord.sent[0]!.payload.embeds[0]!.toJSON() as { color: number }).color;
      h.dispose();
    }
    assert.deepEqual(colors, { EASY: 0x5b8a72, MEDIUM: 0xb08d57, HARD: 0xa65d57 });
  });

  test('no role configured: nobody is pinged', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    const msg = h.discord.sent[0]!;
    assert.equal(msg.payload.content, undefined, 'no content line at all');
    assert.deepEqual(msg.payload.allowedMentions, { parse: [] });
  });
});

describe('restart catch-up and no double announcement', () => {
  test('restart inside an announced window does nothing, then rotates on time', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.restart();
    await h.advanceTo(at('2026-12-11T12:00:00+08:00'));
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 1);
    await h.advanceTo(at('2026-12-12T08:01:00+08:00'));
    assert.equal(h.discord.sent.length, 2);
  });

  test('bot down for several days: exactly one problem and one announcement on start', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.svc.stop();
    await h.advanceTo(at('2026-12-15T15:00:00+08:00'));
    h.restart();
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 2);
    assert.equal(today()?.dayKey, '2026-12-15');
    assert.equal(h.db.daily.get(GUILD, '2026-12-13'), null, 'missed days are not back-filled');
  });

  test('a problem created by ensureToday (never announced) is announced once by the catch-up', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    const p = await h.svc.ensureToday(GUILD);
    assert.equal(p?.messageId, null);
    assert.equal(h.discord.sent.length, 0, 'ensureToday never announces');
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 1);
    assert.equal(sentTitle(h.discord.sent[0]!), `#${p?.frontendId} ${p?.title}`);
    h.svc.reschedule(GUILD);
    h.restart();
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 1, 'still once after reschedule and restart');
  });

  test('concurrent rotate/start/reschedule calls for one day announce once', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    h.svc.reschedule(GUILD);
    await Promise.all([h.svc.rotate(GUILD), h.svc.rotate(GUILD), h.svc.ensureToday(GUILD)]);
    await h.settle();
    assert.equal(h.discord.sent.length, 1);
  });

  test('an early timer fire (before the boundary) changes nothing', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.svc.reschedule(GUILD);
    await h.settle();
    assert.equal(h.discord.sent.length, 1);
    assert.equal(h.pending().length, 1);
  });
});

describe('LeetCode failures', () => {
  test('retries after 1, 5, 15, 15 minutes, saves nothing meanwhile, announces once when it recovers', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.leetcode.down = true;
    h.svc.start();
    await h.settle();
    assert.equal(h.db.daily.get(GUILD, '2026-12-11'), null);
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      const [d] = h.pending();
      assert.ok(d !== undefined, 'a retry timer is pending');
      delays.push(Math.floor(d / 1000));
      await h.advanceToMs(h.clock() + d);
    }
    assert.deepEqual(delays, [60, 300, 900, 900]);
    assert.equal(h.discord.sent.length, 0);

    h.leetcode.down = false;
    await h.advanceTo(h.clock() / 1000 + 15 * 60 + 5);
    assert.equal(h.discord.sent.length, 1);
    assert.equal(today()?.dayKey, '2026-12-11');
    assert.equal(h.pending().length, 1);
    assert.ok((h.pending()[0] ?? 0) > 60 * 60 * 1000, 'back on the normal boundary timer');
    await h.advanceTo(at('2026-12-12T07:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1);
  });

  test('the backoff constants match the documented 1 / 5 / 15 minutes', () => {
    assert.deepEqual([...BACKOFF_MS], [60_000, 300_000, 900_000]);
  });

  test('outage across the boundary: still one announcement per dayKey, the new day gets its own', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.leetcode.down = true;
    await h.advanceTo(at('2026-12-12T08:30:00+08:00'));
    assert.equal(h.discord.sent.length, 1, 'new day not posted while LeetCode is down');
    h.leetcode.down = false;
    await h.advanceTo(at('2026-12-12T09:00:00+08:00'));
    assert.equal(h.discord.sent.length, 2);
    assert.equal(today()?.dayKey, '2026-12-12');
    assert.equal(h.db.daily.get(GUILD, '2026-12-11')?.messageId, 'm1');
  });

  test('retries never run past the window end', async () => {
    h = makeHarness({ startIso: '2026-12-12T07:55:00+08:00' });
    h.leetcode.down = true;
    h.svc.start();
    await h.settle();
    h.leetcode.down = false;
    // Window of 12-11 (from 08:00) ends at 08:00; the 1-minute retry (07:56) must still be the next timer.
    await h.advanceTo(at('2026-12-12T07:57:00+08:00'));
    assert.equal(h.discord.sent.length, 1);
    assert.equal(today()?.dayKey, '2026-12-11');
  });

  test('ensureToday returns null when LeetCode is down or has no problems', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.leetcode.down = true;
    assert.equal(await h.svc.ensureToday(GUILD), null);
    h.leetcode.down = false;
    h.leetcode.lists.EASY = [];
    assert.equal(await h.svc.ensureToday(GUILD), null);
    assert.equal(h.db.daily.latest(GUILD), null);
  });
});

describe('picking', () => {
  test('never repeats a recent problem while fresh ones exist, whatever the random value', async () => {
    for (const r of [0, 0.5, 0.999]) {
      h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', easy: 3 });
      ['problem-2', 'problem-1'].forEach((slug, i) =>
        h.db.daily.save({ guildId: GUILD, dayKey: `2026-12-0${i + 8}`, windowStart: 0, windowEnd: 1, titleSlug: slug, frontendId: '1', title: slug, difficulty: 'EASY', url: `https://leetcode.com/problems/${slug}/`, messageId: 'x' }),
      );
      h.setRandom(() => r);
      assert.equal((await h.svc.ensureToday(GUILD))?.titleSlug, 'problem-3');
      h.dispose();
    }
  });

  test('uses the injected random to choose uniformly across the pool', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { difficultyPool: ['EASY', 'HARD'] }, easy: 2 });
    h.setRandom(() => 0.999);
    const p = await h.svc.ensureToday(GUILD);
    assert.equal(p?.titleSlug, 'problem-202', 'last of EASY(2)+HARD(2)');
    assert.equal(p?.difficulty, 'HARD');
  });

  test('pool exhausted: repeats are allowed but not the latest problem', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', easy: 3 });
    ['problem-1', 'problem-2', 'problem-3'].forEach((slug, i) =>
      h.db.daily.save({ guildId: GUILD, dayKey: `2026-12-0${i + 6}`, windowStart: 0, windowEnd: 1, titleSlug: slug, frontendId: String(i + 1), title: slug, difficulty: 'EASY', url: `https://leetcode.com/problems/${slug}/`, messageId: 'x' }),
    );
    h.setRandom(() => 0.999);
    const p = await h.svc.ensureToday(GUILD);
    assert.equal(p?.titleSlug, 'problem-2', 'problem-3 was yesterday-most-recent, so it is skipped');
  });

  test('a single-problem pool still produces a problem every day', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', easy: 1 });
    h.svc.start();
    await h.advanceTo(at('2026-12-12T08:01:00+08:00'));
    assert.equal(h.discord.sent.length, 2);
    assert.equal(today()?.titleSlug, 'problem-1');
  });

  test('paid-only problems are never picked', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', easy: 2 });
    h.leetcode.lists.EASY = h.leetcode.lists.EASY.map((p, i) => ({ ...p, paidOnly: i === 0 }));
    const p = await h.svc.ensureToday(GUILD);
    assert.equal(p?.titleSlug, 'problem-2');
  });
});

describe('rotateHour changes', () => {
  async function runningDay(startIso = '2026-12-11T14:00:00+08:00') {
    h = makeHarness({ startIso });
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 1);
    return today()!;
  }

  test('8 -> 20 mid-day: today is not replaced or re-announced and runs until 12-12 20:00 (36 h)', async () => {
    const day = await runningDay();
    h.settings({ rotateHour: 20 });
    h.svc.reschedule(GUILD);
    await h.settle();

    const kept = today()!;
    assert.equal(kept.titleSlug, day.titleSlug);
    assert.equal(kept.messageId, 'm1');
    assert.equal(kept.windowStart, at('2026-12-11T08:00:00+08:00'));
    assert.equal(kept.windowEnd, at('2026-12-12T20:00:00+08:00'));
    assert.equal(nextRotationFor(h.db.daily, GUILD, 20, h.clock() / 1000), at('2026-12-12T20:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1);

    await h.advanceTo(at('2026-12-12T09:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1, 'the old 08:00 boundary no longer rotates');
    await h.advanceTo(at('2026-12-12T20:00:30+08:00'));
    assert.equal(h.discord.sent.length, 2);
    const next = today()!;
    assert.equal(next.dayKey, '2026-12-12');
    assert.equal(next.windowStart, at('2026-12-12T20:00:00+08:00'));
    assert.equal(next.windowEnd, at('2026-12-13T20:00:00+08:00'));
    assert.equal(h.db.daily.recentSlugs(GUILD, 10).length, 2);
  });

  test('8 -> 10 mid-day: today ends at 12-12 10:00', async () => {
    await runningDay();
    h.settings({ rotateHour: 10 });
    h.svc.reschedule(GUILD);
    assert.equal(today()!.windowEnd, at('2026-12-12T10:00:00+08:00'), 'applied synchronously by reschedule');
    await h.advanceTo(at('2026-12-12T09:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1);
    await h.advanceTo(at('2026-12-12T10:00:30+08:00'));
    assert.equal(h.discord.sent.length, 2);
    assert.equal(today()!.dayKey, '2026-12-12');
  });

  test('8 -> 6 mid-day: day is shortened to end at 12-12 06:00, and the 08:00 boundary is not used', async () => {
    await runningDay();
    h.settings({ rotateHour: 6 });
    h.svc.reschedule(GUILD);
    assert.equal(today()!.windowEnd, at('2026-12-12T06:00:00+08:00'));
    await h.advanceTo(at('2026-12-12T06:00:30+08:00'));
    assert.equal(h.discord.sent.length, 2);
    assert.equal(today()!.windowStart, at('2026-12-12T06:00:00+08:00'));
  });

  test('the next day after a change always has a dayKey nobody used before', async () => {
    await runningDay();
    h.settings({ rotateHour: 20 });
    h.svc.reschedule(GUILD);
    for (const iso of ['2026-12-12T20:01:00+08:00', '2026-12-13T20:01:00+08:00', '2026-12-14T20:01:00+08:00']) {
      await h.advanceTo(at(iso));
    }
    const keys = h.db.daily.recentSlugs(GUILD, 20);
    assert.equal(keys.length, 4);
    assert.equal(new Set(keys).size, 4);
    assert.equal(h.discord.sent.length, 4);
  });

  test('reschedule is idempotent when the hour did not change', async () => {
    const day = await runningDay();
    h.svc.reschedule(GUILD);
    h.svc.reschedule(GUILD);
    await h.settle();
    assert.deepEqual(today(), day);
    assert.equal(h.discord.sent.length, 1);
  });

  test('hour changed behind the back (no reschedule) then restart: one announcement, no reused dayKey', async () => {
    await runningDay('2026-12-11T10:00:00+08:00');
    h.svc.stop();
    h.settings({ rotateHour: 20 });
    await h.advanceTo(at('2026-12-12T09:00:00+08:00'));
    h.restart();
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 2);
    const t = today()!;
    assert.equal(t.dayKey, '2026-12-12');
    assert.equal(t.windowStart, at('2026-12-12T08:00:00+08:00'), 'starts where the previous window ended');
    assert.equal(t.windowEnd, at('2026-12-13T20:00:00+08:00'));
    assert.equal(h.db.daily.get(GUILD, '2026-12-11')?.messageId, 'm1');
  });

  test('a change while the guild has no problem yet just uses the new hour', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { enabled: false } });
    h.svc.start();
    h.settings({ rotateHour: 20, enabled: true });
    h.svc.reschedule(GUILD);
    await h.settle();
    assert.equal(today()!.dayKey, '2026-12-10');
    assert.equal(today()!.windowEnd, at('2026-12-11T20:00:00+08:00'));
  });
});

describe('inactive guilds', () => {
  test('disabled guild: no timer, no post', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { enabled: false } });
    h.svc.start();
    await h.advanceTo(at('2026-12-14T00:00:00+08:00'));
    assert.equal(h.discord.sent.length, 0);
    assert.equal(h.pending().length, 0);
  });

  test('guild without a channel: no timer, no post', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { channelId: null } });
    h.svc.start();
    await h.advanceTo(at('2026-12-14T00:00:00+08:00'));
    assert.equal(h.discord.sent.length, 0);
    assert.equal(h.pending().length, 0);
  });

  test('guild the client cannot see is skipped', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.discord.guilds.clear();
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 0);
    assert.equal(h.pending().length, 0);
  });

  test('enabling a guild and calling reschedule announces today once; disabling clears the timer', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { enabled: false } });
    h.svc.start();
    await h.settle();
    h.settings({ enabled: true });
    h.svc.reschedule(GUILD);
    await h.settle();
    assert.equal(h.discord.sent.length, 1);
    assert.equal(h.pending().length, 1);
    h.settings({ enabled: false });
    h.svc.reschedule(GUILD);
    await h.settle();
    assert.equal(h.pending().length, 0);
    await h.advanceTo(at('2026-12-13T00:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1);
  });

  test('stop() clears every timer and nothing re-arms', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    assert.equal(h.pending().length, 1);
    h.svc.stop();
    assert.equal(h.pending().length, 0);
    await h.advanceTo(at('2026-12-13T00:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1);
  });

  test('ensureToday works for a disabled guild and does not announce', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { enabled: false, channelId: null } });
    const p = await h.svc.ensureToday(GUILD);
    assert.equal(p?.dayKey, '2026-12-11');
    assert.equal(h.discord.sent.length, 0);
    assert.equal((await h.svc.ensureToday(GUILD))?.titleSlug, p?.titleSlug, 'same problem the second time');
  });
});

describe('Discord failures', () => {
  test('missing permission: problem stays saved, no crash, no retry loop', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.discord.sendErrors.push(discordError(50013, 'Missing Permissions'));
    h.svc.start();
    await h.settle();
    assert.equal(today()?.messageId, null);
    assert.ok(h.logs.some((l) => l.includes('cannot post')));
    assert.ok((h.pending()[0] ?? 0) > 60 * 60 * 1000, 'next timer is the boundary, not a retry');
    await h.advanceTo(at('2026-12-12T08:01:00+08:00'));
    assert.equal(h.discord.sent.length, 1, 'next day posts normally');
    assert.equal(today()?.dayKey, '2026-12-12');
    assert.equal(h.db.daily.get(GUILD, '2026-12-11')?.messageId, null);
  });

  test('deleted channel: logged, problem saved, restart does not crash and retries once', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.discord.channels.clear();
    h.svc.start();
    await h.settle();
    assert.equal(today()?.dayKey, '2026-12-11');
    assert.equal(today()?.messageId, null);
    h.discord.channels.add(CHANNEL);
    h.restart();
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 1, 'recovered channel gets the unannounced day exactly once');
  });

  test('transient Discord error is retried with backoff and posted once', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.discord.sendErrors.push(new Error('socket hang up'));
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 0);
    const [d] = h.pending();
    assert.ok(d !== undefined && d >= 60_000 && d < 61_000);
    await h.advanceTo(h.clock() / 1000 + 61);
    assert.equal(h.discord.sent.length, 1);
    assert.equal(today()?.messageId, 'm1');
  });
});

describe('rotate / ensureToday', () => {
  test('rotate() without force returns the existing problem and does not re-announce', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    const a = await h.svc.rotate(GUILD);
    const b = await h.svc.rotate(GUILD);
    assert.equal(a?.titleSlug, b?.titleSlug);
    assert.equal(h.discord.sent.length, 1);
  });

  test('rotate({ announce: false }) creates the problem silently', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    const p = await h.svc.rotate(GUILD, { announce: false });
    assert.equal(p?.messageId, null);
    assert.equal(h.discord.sent.length, 0);
  });

  test('rotate({ force: true }) replaces the current window problem and announces the new one', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    const before = today()!;
    const forced = await h.svc.rotate(GUILD, { force: true });
    assert.ok(forced);
    assert.notEqual(forced.titleSlug, before.titleSlug);
    assert.equal(forced.dayKey, before.dayKey);
    assert.equal(forced.windowStart, before.windowStart);
    assert.equal(forced.windowEnd, before.windowEnd);
    assert.equal(forced.messageId, 'm2');
    assert.equal(h.discord.sent.length, 2);
    assert.equal(h.db.daily.recentSlugs(GUILD, 10).length, 1, 'still one row for the day');
    assert.equal((await h.svc.ensureToday(GUILD))?.titleSlug, forced.titleSlug);
  });

  test('force-rotating a single-problem pool does not crash (repeat allowed when nothing else exists)', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', easy: 1 });
    const a = await h.svc.rotate(GUILD);
    const b = await h.svc.rotate(GUILD, { force: true });
    assert.equal(a?.titleSlug, b?.titleSlug);
  });

  test('force rotate when LeetCode is down keeps the old problem and returns null', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    const a = await h.svc.rotate(GUILD);
    h.leetcode.down = true;
    assert.equal(await h.svc.rotate(GUILD, { force: true }), null);
    assert.equal(today()?.titleSlug, a?.titleSlug);
    assert.equal(h.discord.sent.length, 1);
  });

  test('force rotate whose announcement fails returns the problem with messageId null', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    await h.svc.rotate(GUILD);
    h.discord.sendErrors.push(discordError(50001, 'Missing Access'));
    const forced = await h.svc.rotate(GUILD, { force: true });
    assert.equal(forced?.messageId, null);
  });

  test('force rotate clears the day\'s solve records; other days are untouched', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    await h.svc.rotate(GUILD);
    h.db.solves.record({ guildId: GUILD, dayKey: '2026-12-11', discordUserId: 'u1', solvedAt: 5 });
    h.db.solves.record({ guildId: GUILD, dayKey: '2026-12-10', discordUserId: 'u1', solvedAt: 4 });
    await h.svc.rotate(GUILD); // not forced: keeps records
    assert.equal(h.db.solves.listForDay(GUILD, '2026-12-11').length, 1);
    await h.svc.rotate(GUILD, { force: true });
    assert.deepEqual(h.db.solves.listForDay(GUILD, '2026-12-11'), []);
    assert.equal(h.db.solves.listForDay(GUILD, '2026-12-10').length, 1);
  });

  test('a failed force rotate keeps the solve records', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    await h.svc.rotate(GUILD);
    h.db.solves.record({ guildId: GUILD, dayKey: '2026-12-11', discordUserId: 'u1', solvedAt: 5 });
    h.leetcode.down = true;
    assert.equal(await h.svc.rotate(GUILD, { force: true }), null);
    assert.equal(h.db.solves.listForDay(GUILD, '2026-12-11').length, 1);
  });

  test('creating the first problem of a day does not touch solves', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.db.solves.record({ guildId: GUILD, dayKey: '2026-12-11', discordUserId: 'u1', solvedAt: 5 });
    await h.svc.rotate(GUILD, { force: true });
    assert.equal(h.db.solves.listForDay(GUILD, '2026-12-11').length, 1, 'no problem existed, nothing replaced');
  });
});

describe('forced replacement presentation', () => {
  const embedOf = (m: { payload: { embeds: { toJSON(): unknown }[] } }) => m.payload.embeds[0]!.toJSON() as Record<string, any>;

  async function replaced(settings: Partial<GuildSettings> = {}) {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings });
    h.svc.start();
    await h.settle();
    const old = today()!;
    const forced = (await h.svc.rotate(GUILD, { force: true }))!;
    return { old, forced };
  }

  test('new message: replaced header, no role ping, "取代" line with jump link to the old message', async () => {
    const { old, forced } = await replaced({ mentionRoleId: '777' });
    assert.equal(h.discord.sent.length, 2);
    const msg = h.discord.sent[1]!;
    assert.equal(msg.payload.content, '↻ 今日題目已更換');
    assert.doesNotMatch(msg.payload.content ?? '', /<@/);
    assert.deepEqual(msg.payload.allowedMentions, { parse: [] });
    const e = embedOf(msg);
    assert.equal(e.title, `#${forced.frontendId} ${forced.title}`);
    assert.equal(e.description, `簡單 · 2026-12-11\n取代：#${old.frontendId} ${old.title} · [查看原訊息](https://discord.com/channels/${GUILD}/${CHANNEL}/m1)`);
    assert.equal(e.footer.text.startsWith('下次換題 2026-12-12 08:00（台北時間）'), true);
    assert.equal(forced.messageId, 'm2');
  });

  test('old message is edited into a retired card: gray, strikethrough, link kept, jump link to the new one', async () => {
    const { old, forced } = await replaced({ mentionRoleId: '777' });
    assert.equal(h.discord.edits.length, 1);
    const edit = h.discord.edits[0]!;
    assert.equal(edit.id, 'm1');
    assert.equal(edit.payload.content, '');
    const e = edit.payload.embeds[0].toJSON();
    assert.equal(e.color, 0x6b7280);
    assert.equal(e.title, `~~#${old.frontendId} ${old.title}~~`);
    assert.equal(e.url, old.url);
    assert.equal(e.description, `已更換為 #${forced.frontendId} ${forced.title} · [查看新訊息](https://discord.com/channels/${GUILD}/${CHANNEL}/m2)`);
    assert.equal(e.footer, undefined);
    assert.deepEqual(edit.payload.allowedMentions, { parse: [] });
  });

  test('order: the new problem is saved and posted before the old message is edited', async () => {
    const { forced } = await replaced();
    assert.equal(h.db.daily.get(GUILD, forced.dayKey)?.messageId, 'm2');
    assert.equal(h.discord.sent.length, 2);
    assert.equal(h.discord.edits.length, 1);
  });

  test('a failing edit (missing permission) does not break the rotation', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.discord.editError = discordError(50013, 'Missing Permissions');
    const forced = await h.svc.rotate(GUILD, { force: true });
    assert.equal(forced?.messageId, 'm2');
    assert.equal(h.discord.edits.length, 0);
    assert.ok(h.logs.some((l) => l.includes('could not mark message m1')));
    await h.advanceTo(at('2026-12-12T08:01:00+08:00'));
    assert.equal(h.discord.sent.length, 3, 'timers keep working');
  });

  test('old message deleted: logged, rotation succeeds', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.discord.deletedMessages.add('m1');
    const forced = await h.svc.rotate(GUILD, { force: true });
    assert.equal(forced?.messageId, 'm2');
    assert.equal(h.discord.edits.length, 0);
  });

  test('old problem never announced: replacement still labelled, but no edit and no jump link', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    const old = await h.svc.ensureToday(GUILD);
    assert.equal(old?.messageId, null);
    await h.svc.rotate(GUILD, { force: true });
    assert.equal(h.discord.edits.length, 0);
    const e = embedOf(h.discord.sent[0]!);
    assert.equal(h.discord.sent[0]!.payload.content, '↻ 今日題目已更換');
    assert.equal(e.description, `簡單 · 2026-12-11\n取代：#${old!.frontendId} ${old!.title}`);
    assert.doesNotMatch(e.description, /discord\.com/);
  });

  test('replacement that could not be posted right away is presented as a replacement when it is finally posted', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.svc.start();
    await h.settle();
    h.discord.sendErrors.push(new Error('socket hang up'));
    const forced = await h.svc.rotate(GUILD, { force: true });
    assert.equal(forced?.messageId, null);
    assert.equal(h.discord.edits.length, 0, 'old message untouched until the new one exists');
    await h.advanceTo(h.clock() / 1000 + 61);
    assert.equal(h.discord.sent.length, 2);
    assert.equal(h.discord.sent[1]!.payload.content, '↻ 今日題目已更換');
    assert.equal(h.discord.edits.length, 1);
    assert.equal(h.discord.edits[0]!.id, 'm1');
  });

  test('a normal rotation the next day is a plain announcement, not a replacement', async () => {
    await replaced({ mentionRoleId: '777' });
    await h.advanceTo(at('2026-12-12T08:01:00+08:00'));
    assert.equal(h.discord.sent[2]!.payload.content, '<@&777>');
    assert.equal(h.discord.edits.length, 1);
  });
});

describe('extra problems (/daily add)', () => {
  const extrasOf = (dayKey = '2026-12-11') => h.db.extras.list(GUILD, dayKey);
  const embedOf = (i: number) => h.discord.sent[i]!.payload.embeds[0]!.toJSON() as Record<string, any>;

  async function running(opts: { settings?: Partial<GuildSettings>; easy?: number } = {}) {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', ...opts });
    h.svc.start();
    await h.settle();
    return today()!;
  }

  test('main problem, its solves and the timer are untouched', async () => {
    const main = await running({ settings: { mentionRoleId: '777' } });
    h.db.solves.record({ guildId: GUILD, dayKey: main.dayKey, discordUserId: 'u1', solvedAt: 5 });
    const timers = h.pending();
    const extra = (await h.svc.addExtra(GUILD))!;

    assert.deepEqual(today(), main);
    assert.equal(h.db.solves.listForDay(GUILD, main.dayKey).length, 1);
    assert.deepEqual(h.pending(), timers);
    assert.equal(h.discord.edits.length, 0);
    assert.notEqual(extra.titleSlug, main.titleSlug);
    assert.equal(extra.messageId, 'm2');
    assert.equal(extra.windowStart, main.windowStart);
    assert.equal(extra.windowEnd, main.windowEnd);
  });

  test('announcement: same quiet style, numbered, no role ping', async () => {
    await running({ settings: { mentionRoleId: '777' } });
    const extra = (await h.svc.addExtra(GUILD))!;
    const msg = h.discord.sent[1]!;
    assert.equal(msg.payload.content, '＋ 今日加題');
    assert.deepEqual(msg.payload.allowedMentions, { parse: [] });
    const e = embedOf(1);
    assert.equal(e.title, `#${extra.frontendId} ${extra.title}`);
    assert.equal(e.description, '簡單 · 2026-12-11 · 加題 1');
    assert.equal(e.footer.text, embedOf(0).footer.text);
    assert.equal(e.color, 0x5b8a72);
  });

  test('several adds keep order, never duplicate, and stop at the limit', async () => {
    const main = await running();
    for (let i = 0; i < MAX_EXTRAS_PER_DAY; i++) assert.ok(await h.svc.addExtra(GUILD));
    assert.equal(await h.svc.addExtra(GUILD), null);
    const slugs = extrasOf().map((p) => p.titleSlug);
    assert.equal(slugs.length, MAX_EXTRAS_PER_DAY);
    assert.equal(new Set([main.titleSlug, ...slugs]).size, MAX_EXTRAS_PER_DAY + 1);
    assert.deepEqual(h.discord.sent.slice(1).map(sentTitle), extrasOf().map((p) => `#${p.frontendId} ${p.title}`));
    assert.match(embedOf(MAX_EXTRAS_PER_DAY).description, /加題 5$/);
  });

  test('concurrent adds do not pick the same problem', async () => {
    await running();
    await Promise.all([h.svc.addExtra(GUILD), h.svc.addExtra(GUILD), h.svc.addExtra(GUILD)]);
    assert.equal(new Set(extrasOf().map((p) => p.titleSlug)).size, 3);
  });

  test('exhausted pool: never repeats a problem of today, returns null and saves nothing', async () => {
    await running({ easy: 2 });
    assert.ok(await h.svc.addExtra(GUILD));
    assert.equal(await h.svc.addExtra(GUILD), null);
    assert.equal(extrasOf().length, 1);
    assert.equal(h.discord.sent.length, 2);
  });

  test('a day with no problem yet announces the main problem first, then the extra', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00', settings: { mentionRoleId: '777' } });
    const extra = await h.svc.addExtra(GUILD);
    assert.equal(h.discord.sent.length, 2);
    assert.equal(h.discord.sent[0]!.payload.content, '<@&777>');
    assert.equal(h.discord.sent[1]!.payload.content, '＋ 今日加題');
    assert.equal(today()?.messageId, 'm1');
    assert.equal(extra?.messageId, 'm2');
    h.svc.start();
    await h.settle();
    assert.equal(h.discord.sent.length, 2, 'catch-up does not re-announce');
  });

  test('main announcement failing transiently: no extra is added before it', async () => {
    h = makeHarness({ startIso: '2026-12-11T10:00:00+08:00' });
    h.discord.sendErrors.push(new Error('socket hang up'));
    assert.equal(await h.svc.addExtra(GUILD), null);
    assert.equal(extrasOf().length, 0);
  });

  test('LeetCode failure saves nothing and leaves the day and timer alone', async () => {
    const main = await running();
    const timers = h.pending();
    h.leetcode.down = true;
    assert.equal(await h.svc.addExtra(GUILD), null);
    assert.equal(extrasOf().length, 0);
    assert.deepEqual(today(), main);
    assert.deepEqual(h.pending(), timers);
    assert.equal(h.discord.sent.length, 1);
  });

  test('post failure keeps the extra unannounced, with no retry', async () => {
    await running();
    const timers = h.pending();
    h.discord.sendErrors.push(new Error('socket hang up'));
    const extra = await h.svc.addExtra(GUILD);
    assert.equal(extra?.messageId, null);
    assert.equal(extrasOf().length, 1);
    assert.deepEqual(h.pending(), timers);
    await h.advanceTo(at('2026-12-11T12:00:00+08:00'));
    assert.equal(h.discord.sent.length, 1);
  });

  test('force rotate replaces only the main problem, never with one of the extras', async () => {
    const main = await running({ easy: 3 });
    const extra = (await h.svc.addExtra(GUILD))!;
    h.db.extras.recordSolve({ guildId: GUILD, dayKey: main.dayKey, titleSlug: extra.titleSlug, discordUserId: 'u1', solvedAt: 5 });
    for (let i = 0; i < 4; i++) {
      const forced = (await h.svc.rotate(GUILD, { force: true }))!;
      assert.notEqual(forced.titleSlug, extra.titleSlug);
    }
    assert.deepEqual(extrasOf().map((p) => [p.titleSlug, p.messageId]), [[extra.titleSlug, extra.messageId]]);
    assert.equal(h.db.extras.listSolves(GUILD, main.dayKey, extra.titleSlug).length, 1);
    assert.ok(h.discord.edits.every((e) => e.id !== extra.messageId), 'extra messages are never retired');
  });

  test('extras expire with the day: the next rotation posts one problem and avoids past extras', async () => {
    const main = await running({ easy: 4 });
    const extra = (await h.svc.addExtra(GUILD))!;
    await h.advanceTo(at('2026-12-12T08:01:00+08:00'));
    assert.equal(h.discord.sent.length, 3);
    const next = today()!;
    assert.equal(next.dayKey, '2026-12-12');
    assert.equal(extrasOf('2026-12-12').length, 0);
    assert.ok(![main.titleSlug, extra.titleSlug].includes(next.titleSlug));
  });
});
