// DailyService: per-guild rotation timers, problem picking, announcement. Owned by `daily-rotation`.
//
// ── Model ────────────────────────────────────────────────────────────────────────────────────────
// A saved DailyProblem owns its window [windowStart, windowEnd) and its dayKey. The current problem of a
// guild is the saved one whose stored window contains "now"; settings only decide the window of the NEXT
// problem. One setTimeout per active guild (enabled, channel set, visible to the client) fires at the
// current window's end; the handler is idempotent ("make sure today's problem exists and is announced"),
// so an early or duplicate fire is harmless. All work for one guild runs through a promise queue.
//
// ── Announcement invariant ──────────────────────────────────────────────────────────────────────
// `messageId === null` means "never announced". A problem is announced only while its messageId is null,
// and the id is stored right after the send. So a dayKey is announced at most once, whatever combination of
// timer, restart, reschedule, /daily today or /status happens. The only exception is an explicit
// `rotate({ force: true })`, which replaces the day's problem and therefore announces the new one. A forced
// replacement also clears that dayKey's solve records (`solves.clearDay`) once the new problem is saved
// (a LeetCode failure keeps them); non-forced rotation and first creation never touch solves.
//
// ── Forced replacement presentation ─────────────────────────────────────────────────────────────
// A forced replacement posts a NEW message ("↻ 今日題目已更換", the new problem's embed plus a line
// "取代：#<old> <title>" linking the old message when it exists) and then, best effort, edits the OLD message
// into a retired card (gray, strikethrough title, "已更換為 …" with a jump link to the new message). Order:
// save new problem -> post new message -> edit old one. The mention role is NOT pinged again on a
// replacement. If the old message is gone or not editable, or the old problem was never announced
// (messageId null), the rotation still succeeds (no edit / no jump link). If the replacement could not be
// posted right away, the pending replacement is kept in memory and used by the later (retry/catch-up)
// announcement of that day; after a restart it falls back to a plain announcement. With
// `announce: false` the old message is left as it is. The old message is looked up in the guild's current
// channel, so a channel change between the two posts just logs and skips the edit.
// Restart / missed timer: the current window gets one problem and at most one announcement; days missed
// while the bot was down are not back-filled.
//
// ── rotateHour changed mid-day (the rule) ───────────────────────────────────────────────────────
// A new rotateHour NEVER replaces, re-announces or cuts short the problem that is already running. It
// takes effect at the next rotation: the running problem's window is re-ended at the first new-rotateHour
// boundary after "now" that falls on a Taipei date later than the problem's dayKey (the date condition
// keeps dayKeys unique when the hour is moved later). `reschedule(guildId)` applies this synchronously (it
// rewrites windowEnd of the saved problem, keeping its messageId) and then re-arms the timer, so that one
// call is sufficient. Examples, today = 2026-12-11 08:00 window, change made at 14:00:
//   8 -> 10  : today ends 12-12 10:00      (next day is 26 h long, then 24 h days)
//   8 -> 20  : today ends 12-12 20:00      (36 h: 12-11 20:00 is on the same date as today's dayKey)
//   8 -> 6   : today ends 12-12 06:00      (22 h)
// If the hour is changed without calling reschedule (e.g. straight in the database), the next catch-up
// builds the next window from the old window's end, never reusing a dayKey.
// reschedule() also catches up: if the current problem exists but was never announced (guild just enabled,
// channel just set) it is announced now, once. A channel change after the day was announced does not
// re-post; the new channel gets the next rotation. A difficulty-pool change only affects the next pick.
//
// What a settings command should tell the admin after changing rotateHour (zh-TW, HH = new hour, padded):
//   ✅ 輪替時間已改為每天 HH:00（台北時間）。目前這一題不會被中斷或重發，新的時間從下一次換題開始，
//   下次換題時間：{formatTaipei(nextRotationFor(ctx.db.daily, guildId, hour, nowSec()))}（台北時間）。
// (`nextRotationFor` lives in ./window.ts; call it after `ctx.daily.reschedule`.)
//
// ── Failure handling ────────────────────────────────────────────────────────────────────────────
// LeetCode errors (or an empty list) leave the day without a problem; the guild is retried after 1, 5, 15
// minutes, then every 15 minutes, never later than the window end. Discord errors "missing access /
// permissions / unknown channel" (or a channel that is not a text channel of the guild) are logged, the
// problem stays saved (messageId null, so a restart or reschedule tries again) and nothing is retried in
// a loop; other Discord errors (network, 5xx) use the same backoff as LeetCode failures.
//
// ── Extra problems (/daily add) ─────────────────────────────────────────────────────────────────
// `addExtra` adds one more problem to the current day (at most MAX_EXTRAS_PER_DAY), stored in
// `db.extras` under the main problem's dayKey and sharing its window. It first makes sure the main problem
// exists and is announced (like a non-forced rotate); if that announcement fails transiently, nothing is
// added. It never edits or re-posts the main problem or earlier extras, never clears solves and never
// pings a role. A LeetCode failure or an exhausted pool saves nothing. A failed post keeps the extra saved
// with messageId null and is not retried. Extras expire with the day: the automatic rotation posts exactly
// one problem. A forced rotate replaces only the main problem (the new one never duplicates an extra).
//
// `now` (ms, like Date.now), `random` and `log` are injectable for tests.
import type { BotContext } from '../../context.js';
import { MAX_EXTRAS_PER_DAY, type DailyProblem, type DailyService, type GuildSettings } from '../../types.js';
import { buildAnnouncement, buildExtraAnnouncement, buildRetiredMessage, messageUrl } from './embed.js';
import { pickProblem, type PickConstraints } from './picker.js';
import { firstBoundaryAfter, resolveWindow } from './window.js';

export { nextRotationFor } from './window.js';

export interface DailyServiceOptions {
  /** Current time in milliseconds (default Date.now). */
  now?: () => number;
  /** Uniform [0, 1) (default Math.random). */
  random?: () => number;
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
}

/** Retry delays after a failure; the last one repeats. */
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** Timers fire this long after the boundary so an early timer can never see the old window. */
const SLACK_MS = 50;
const MAX_DELAY_MS = 2 ** 31 - 1;
/** Discord error codes that retrying cannot fix: unknown channel, missing access, missing permissions. */
const PERMANENT_DISCORD_CODES = new Set([10003, 50001, 50013]);

type AnnounceResult = 'sent' | 'skipped' | 'permanent' | 'transient';

const isPermanentDiscordError = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && PERMANENT_DISCORD_CODES.has((err as { code?: number }).code as number);

export function createDailyService(ctx: BotContext, opts: DailyServiceOptions = {}): DailyService {
  const nowMs = opts.now ?? (() => Date.now());
  const random = opts.random ?? Math.random;
  const log = opts.log ?? console;
  const nowS = (): number => Math.floor(nowMs() / 1000);

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const failures = new Map<string, { dayKey: string; count: number }>();
  const queues = new Map<string, Promise<void>>();
  /** Per guild: the problem a forced rotation replaced, until the replacement has been announced. */
  const replacements = new Map<string, { dayKey: string; problem: DailyProblem }>();
  let running = false;

  /** Runs `fn` after every earlier job of the same guild; a failing job does not block the queue. */
  function enqueue<T>(guildId: string, fn: () => Promise<T>): Promise<T> {
    const run = (queues.get(guildId) ?? Promise.resolve()).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(guildId, tail);
    void tail.then(() => {
      if (queues.get(guildId) === tail) queues.delete(guildId);
    });
    return run;
  }

  const isVisible = (guildId: string): boolean => ctx.client.guilds.cache.has(guildId);
  const isActive = (s: GuildSettings): boolean => s.enabled && s.channelId !== null && isVisible(s.guildId);

  function clearTimer(guildId: string): void {
    const t = timers.get(guildId);
    if (t !== undefined) clearTimeout(t);
    timers.delete(guildId);
  }

  /** (Re)arm the guild's single timer: at the window end, or sooner when a retry is due. */
  function arm(guildId: string, retry: boolean): void {
    clearTimer(guildId);
    if (!running) return;
    const settings = ctx.db.settings.get(guildId);
    if (!isActive(settings)) return;
    const { window } = resolveWindow(ctx.db.daily, guildId, settings.rotateHour, nowS());
    let at = window.end * 1000;
    if (retry) {
      const n = failures.get(guildId)?.count ?? 1;
      at = Math.min(at, nowMs() + (BACKOFF_MS[Math.min(n, BACKOFF_MS.length) - 1] as number));
    }
    const delay = Math.min(MAX_DELAY_MS, Math.max(SLACK_MS, at - nowMs() + SLACK_MS));
    const timer = setTimeout(() => {
      timers.delete(guildId);
      void enqueue(guildId, () => syncGuild(guildId)).catch((err) => log.error(`[daily] ${guildId}: sync failed`, err));
    }, delay);
    timer.unref?.();
    timers.set(guildId, timer);
  }

  const pick = (settings: GuildSettings, constraints: PickConstraints) =>
    pickProblem({ leetcode: ctx.leetcode, daily: ctx.db.daily, extras: ctx.db.extras, random }, settings, constraints);

  const extraSlugs = (guildId: string, dayKey: string): string[] =>
    ctx.db.extras.list(guildId, dayKey).map((p) => p.titleSlug);

  /** Saved problem of the current window, or a freshly picked one (not announced). Throws on LeetCode failure. */
  async function getOrCreate(guildId: string, force: boolean): Promise<DailyProblem> {
    const before = ctx.db.settings.get(guildId);
    const current = resolveWindow(ctx.db.daily, guildId, before.rotateHour, nowS()).existing;
    if (current && !force) return current;

    const picked = await pick(before, {
      never: current ? extraSlugs(guildId, current.dayKey) : [],
      avoid: current ? [current.titleSlug] : [],
    });

    // Resolve the window again: the clock and the settings may have moved while LeetCode answered.
    const settings = ctx.db.settings.get(guildId);
    const { window, existing } = resolveWindow(ctx.db.daily, guildId, settings.rotateHour, nowS());
    if (existing && !force) return existing;
    const problem: DailyProblem = {
      guildId,
      dayKey: window.dayKey,
      windowStart: window.start,
      windowEnd: window.end,
      titleSlug: picked.titleSlug,
      frontendId: picked.frontendId,
      title: picked.title,
      difficulty: picked.difficulty,
      url: picked.url,
      messageId: null,
    };
    ctx.db.daily.save(problem);
    // Solves are keyed by dayKey only: after a forced replacement the old solvers did not solve this problem.
    // Cleared only after the new problem is saved, so a LeetCode failure never wipes records.
    if (existing && force) {
      ctx.db.solves.clearDay(guildId, window.dayKey);
      // Remember what was replaced until the replacement is posted. If an earlier replacement of this day is
      // still unposted, keep its (announced) predecessor so that message is the one that gets retired.
      const pending = replacements.get(guildId);
      const keep = pending && pending.dayKey === window.dayKey && existing.messageId === null ? pending.problem : existing;
      replacements.set(guildId, { dayKey: window.dayKey, problem: keep });
    }
    return problem;
  }

  /** The configured channel if it is a text channel of this guild, else null. Throws on fetch errors. */
  async function fetchChannel(guildId: string, channelId: string) {
    const channel = await ctx.client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || channel.isDMBased() || !('send' in channel) || channel.guildId !== guildId) {
      log.warn(`[daily] ${guildId}: channel ${channelId} is missing or not a guild text channel`);
      return null;
    }
    return channel;
  }

  /** Posts the problem unless it was already announced. Never throws. */
  async function announce(problem: DailyProblem): Promise<AnnounceResult> {
    const { guildId } = problem;
    if (problem.messageId !== null) return 'skipped';
    const settings = ctx.db.settings.get(guildId);
    if (settings.channelId === null) {
      log.warn(`[daily] ${guildId}: no channel configured, ${problem.dayKey} stays unannounced`);
      return 'skipped';
    }
    try {
      const channel = await fetchChannel(guildId, settings.channelId);
      if (!channel) return 'permanent';
      const entry = replacements.get(guildId);
      const replaced = entry && entry.dayKey === problem.dayKey ? entry.problem : undefined;
      const oldId = replaced?.messageId ?? null;
      const message = await channel.send(
        buildAnnouncement(
          problem,
          settings.mentionRoleId,
          replaced && { problem: replaced, ...(oldId ? { messageUrl: messageUrl(guildId, channel.id, oldId) } : {}) },
        ),
      );
      ctx.db.daily.setMessageId(guildId, problem.dayKey, message.id);
      if (replaced) {
        replacements.delete(guildId);
        // Best effort: a deleted old message or a missing permission must never fail the rotation.
        if (oldId) {
          try {
            const old = await channel.messages.fetch(oldId);
            await old.edit(buildRetiredMessage(replaced, problem, messageUrl(guildId, channel.id, message.id)));
          } catch (err) {
            log.warn(`[daily] ${guildId}: could not mark message ${oldId} as replaced`, err);
          }
        }
      }
      return 'sent';
    } catch (err) {
      if (isPermanentDiscordError(err)) {
        log.warn(`[daily] ${guildId}: cannot post to channel ${settings.channelId} (${String((err as Error).message)})`);
        return 'permanent';
      }
      log.error(`[daily] ${guildId}: announcing ${problem.dayKey} failed, will retry`, err);
      return 'transient';
    }
  }

  const noteFailure = (guildId: string, dayKey: string): void => {
    const prev = failures.get(guildId);
    failures.set(guildId, { dayKey, count: prev && prev.dayKey === dayKey ? prev.count + 1 : 1 });
  };

  /** Announce the main problem outside the timer job, re-arming the timer (with backoff if it failed). */
  async function announceMain(problem: DailyProblem): Promise<AnnounceResult> {
    const { guildId } = problem;
    const result = await announce(problem);
    if (result === 'transient') noteFailure(guildId, problem.dayKey);
    if (running && isActive(ctx.db.settings.get(guildId))) arm(guildId, result === 'transient');
    return result;
  }

  /** Posts a saved extra once. Never throws, never retries. */
  async function postExtra(problem: DailyProblem, extraNumber: number): Promise<void> {
    const { guildId, dayKey, titleSlug } = problem;
    const { channelId } = ctx.db.settings.get(guildId);
    if (channelId === null) {
      log.warn(`[daily] ${guildId}: no channel configured, extra ${titleSlug} stays unposted`);
      return;
    }
    try {
      const channel = await fetchChannel(guildId, channelId);
      if (!channel) return;
      const message = await channel.send(buildExtraAnnouncement(problem, extraNumber));
      ctx.db.extras.setMessageId(guildId, dayKey, titleSlug, message.id);
    } catch (err) {
      log.warn(`[daily] ${guildId}: could not post extra ${titleSlug} of ${dayKey}`, err);
    }
  }

  async function addExtraNow(guildId: string): Promise<DailyProblem | null> {
    const main = await getOrCreate(guildId, false);
    if (main.messageId === null && (await announceMain(main)) === 'transient') return null;

    const extras = ctx.db.extras.list(guildId, main.dayKey);
    if (extras.length >= MAX_EXTRAS_PER_DAY) return null;
    const picked = await pick(ctx.db.settings.get(guildId), {
      never: [main.titleSlug, ...extras.map((p) => p.titleSlug)],
    });

    // The day may have rolled over while LeetCode answered: never attach an extra to a finished day.
    const { rotateHour } = ctx.db.settings.get(guildId);
    const current = resolveWindow(ctx.db.daily, guildId, rotateHour, nowS()).existing;
    if (!current || current.dayKey !== main.dayKey) return null;

    const extra: DailyProblem = {
      guildId,
      dayKey: current.dayKey,
      windowStart: current.windowStart,
      windowEnd: current.windowEnd,
      titleSlug: picked.titleSlug,
      frontendId: picked.frontendId,
      title: picked.title,
      difficulty: picked.difficulty,
      url: picked.url,
      messageId: null,
    };
    ctx.db.extras.add(extra);
    await postExtra(extra, extras.length + 1);
    return ctx.db.extras.list(guildId, extra.dayKey).find((p) => p.titleSlug === extra.titleSlug) ?? extra;
  }

  /** The timer / catch-up job: make sure the current window has a problem and that it was announced. */
  async function syncGuild(guildId: string): Promise<void> {
    const settings = ctx.db.settings.get(guildId);
    if (!isActive(settings)) {
      clearTimer(guildId);
      failures.delete(guildId);
      return;
    }
    const dayKey = resolveWindow(ctx.db.daily, guildId, settings.rotateHour, nowS()).window.dayKey;
    let retry: boolean;
    try {
      const problem = await getOrCreate(guildId, false);
      retry = (await announce(problem)) === 'transient';
    } catch (err) {
      log.error(`[daily] ${guildId}: could not prepare ${dayKey}, will retry`, err);
      retry = true;
    }
    if (retry) noteFailure(guildId, dayKey);
    else failures.delete(guildId);
    arm(guildId, retry);
  }

  const kick = (guildId: string): void => {
    void enqueue(guildId, () => syncGuild(guildId)).catch((err) => log.error(`[daily] ${guildId}: sync failed`, err));
  };

  return {
    start() {
      running = true;
      for (const settings of ctx.db.settings.listActive()) {
        if (isVisible(settings.guildId)) kick(settings.guildId);
      }
    },

    stop() {
      running = false;
      for (const guildId of [...timers.keys()]) clearTimer(guildId);
      failures.clear();
    },

    reschedule(guildId) {
      const settings = ctx.db.settings.get(guildId);
      // Synchronous part: the running problem keeps running, but now ends at the new rotateHour's boundary.
      const { existing } = resolveWindow(ctx.db.daily, guildId, settings.rotateHour, nowS());
      if (existing) {
        const windowEnd = firstBoundaryAfter(nowS(), settings.rotateHour, existing.dayKey);
        if (windowEnd !== existing.windowEnd) ctx.db.daily.save({ ...existing, windowEnd });
      }
      clearTimer(guildId);
      failures.delete(guildId);
      if (running && isActive(settings)) kick(guildId);
    },

    ensureToday(guildId) {
      return enqueue(guildId, async () => {
        try {
          return await getOrCreate(guildId, false);
        } catch (err) {
          log.error(`[daily] ${guildId}: ensureToday failed`, err);
          return null;
        }
      });
    },

    addExtra(guildId) {
      return enqueue(guildId, async () => {
        try {
          return await addExtraNow(guildId);
        } catch (err) {
          log.error(`[daily] ${guildId}: addExtra failed`, err);
          return null;
        }
      });
    },

    rotate(guildId, rotateOpts = {}) {
      const force = rotateOpts.force === true;
      const shouldAnnounce = rotateOpts.announce !== false;
      return enqueue(guildId, async () => {
        let problem: DailyProblem;
        try {
          problem = await getOrCreate(guildId, force);
        } catch (err) {
          log.error(`[daily] ${guildId}: rotate failed`, err);
          return null;
        }
        if (shouldAnnounce) await announceMain(problem);
        return ctx.db.daily.get(guildId, problem.dayKey) ?? problem;
      });
    },
  };
}
