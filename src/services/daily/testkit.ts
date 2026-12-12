// Test helpers for the daily service: fake LeetCode, fake Discord, hand-driven clock + timers. No network.
import { mock } from 'node:test';
import type { BotContext } from '../../context.js';
import { createDatabase, type Repos } from '../../db/database.js';
import {
  LeetCodeApiError,
  type DailyService,
  type Difficulty,
  type GuildSettings,
  type LeetCodeClient,
  type LeetCodeProblem,
} from '../../types.js';
import { createDailyService } from './index.js';

export const GUILD = 'g1';
export const CHANNEL = 'c1';
export const at = (iso: string): number => Math.floor(new Date(iso).getTime() / 1000);

export const problem = (id: number, difficulty: Difficulty = 'EASY'): LeetCodeProblem => ({
  frontendId: String(id),
  title: `Problem ${id}`,
  titleSlug: `problem-${id}`,
  difficulty,
  paidOnly: false,
  url: `https://leetcode.com/problems/problem-${id}/`,
  topicTags: [],
});

export class FakeLeetCode implements LeetCodeClient {
  lists: Record<Difficulty, LeetCodeProblem[]> = { EASY: [], MEDIUM: [], HARD: [] };
  /** When true every call throws a LeetCodeApiError. */
  down = false;
  calls = 0;
  async listProblems(d: Difficulty): Promise<LeetCodeProblem[]> {
    this.calls++;
    if (this.down) throw new LeetCodeApiError('boom', 503);
    return this.lists[d];
  }
  async getProblem(): Promise<LeetCodeProblem | null> {
    return null;
  }
  async getRecentAc(): Promise<never[]> {
    return [];
  }
}

export interface SentMessage {
  channelId: string;
  id: string;
  payload: { content?: string; embeds: { toJSON(): Record<string, unknown> }[]; allowedMentions: Record<string, unknown> };
}

export class FakeDiscord {
  sent: SentMessage[] = [];
  /** Error thrown by `send`, once per entry (consumed in order); `null` entries mean "succeed". */
  sendErrors: (Error | null)[] = [];
  /** Channel ids that exist. */
  channels = new Set<string>([CHANNEL]);
  guilds = new Set<string>([GUILD]);
  /** Edits applied to old messages, in order. */
  edits: { id: string; payload: any }[] = [];
  /** Message ids that no longer exist (fetch fails with Unknown Message). */
  deletedMessages = new Set<string>();
  /** When set, `edit` throws it (e.g. missing permission). */
  editError: Error | null = null;
  private seq = 0;

  client = {
    guilds: { cache: { has: (id: string) => this.guilds.has(id) } },
    channels: {
      fetch: async (id: string) => {
        if (!this.channels.has(id)) return null;
        return {
          id,
          guildId: GUILD,
          isTextBased: () => true,
          isDMBased: () => false,
          messages: {
            fetch: async (messageId: string) => {
              if (this.deletedMessages.has(messageId) || !this.sent.some((m) => m.id === messageId)) {
                throw Object.assign(new Error('Unknown Message'), { code: 10008 });
              }
              return {
                id: messageId,
                edit: async (payload: unknown) => {
                  if (this.editError) throw this.editError;
                  this.edits.push({ id: messageId, payload });
                },
              };
            },
          },
          send: async (payload: SentMessage['payload']) => {
            const err = this.sendErrors.shift();
            if (err) throw err;
            const message = { id: `m${++this.seq}` };
            this.sent.push({ channelId: id, id: message.id, payload });
            return message;
          },
        };
      },
    },
  };
}

/** Error shaped like discord.js' DiscordAPIError (only `code` matters to the service). */
export const discordError = (code: number, message = 'discord error'): Error => Object.assign(new Error(message), { code });

interface Timer {
  at: number;
  fn: () => void;
}

export interface Harness {
  db: Repos;
  leetcode: FakeLeetCode;
  discord: FakeDiscord;
  ctx: BotContext;
  svc: DailyService;
  logs: string[];
  /** Virtual clock, ms. */
  clock: () => number;
  /** Replaces the service with a new instance on the same db / fakes (a "restart"). */
  restart: () => DailyService;
  /** Delays (ms from now) of the pending timers, ascending. */
  pending: () => number[];
  /** Runs everything up to `targetSec`: fires due timers in order, letting async work settle in between. */
  advanceTo: (targetSec: number) => Promise<void>;
  /** Same, with an exact millisecond target. */
  advanceToMs: (targetMs: number) => Promise<void>;
  settle: () => Promise<void>;
  /** Set a random sequence; defaults to 0. */
  setRandom: (fn: () => number) => void;
  settings: (patch?: Partial<GuildSettings>) => GuildSettings;
  dispose: () => void;
}

export function makeHarness(opts: { startIso: string; settings?: Partial<GuildSettings>; easy?: number } = { startIso: '2026-12-11T10:00:00+08:00' }): Harness {
  let nowMs = new Date(opts.startIso).getTime();
  const timers = new Set<Timer>();
  const realSetImmediate = setImmediate;

  mock.method(globalThis, 'setTimeout', ((fn: () => void, delay: number) => {
    const t: Timer = { at: nowMs + delay, fn };
    timers.add(t);
    return Object.assign(t, { unref() {}, ref() {} });
  }) as unknown as typeof setTimeout);
  mock.method(globalThis, 'clearTimeout', ((t: Timer) => {
    timers.delete(t);
  }) as unknown as typeof clearTimeout);

  const db = createDatabase(':memory:', { rotateHour: 8, difficultyPool: ['EASY'] });
  db.settings.update(GUILD, { channelId: CHANNEL, mentionRoleId: null, ...opts.settings });
  const leetcode = new FakeLeetCode();
  const n = opts.easy ?? 10;
  leetcode.lists.EASY = Array.from({ length: n }, (_, i) => problem(i + 1, 'EASY'));
  leetcode.lists.MEDIUM = Array.from({ length: n }, (_, i) => problem(100 + i + 1, 'MEDIUM'));
  leetcode.lists.HARD = Array.from({ length: n }, (_, i) => problem(200 + i + 1, 'HARD'));
  const discord = new FakeDiscord();
  const logs: string[] = [];
  const log = {
    info: (...a: unknown[]) => void logs.push(a.map(String).join(' ')),
    warn: (...a: unknown[]) => void logs.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void logs.push(a.map(String).join(' ')),
  };
  const ctx = { client: discord.client, db, leetcode } as unknown as BotContext;

  let random: () => number = () => 0;
  const make = (): DailyService => {
    const svc = createDailyService(ctx, { now: () => nowMs, random: () => random(), log });
    ctx.daily = svc;
    return svc;
  };

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => realSetImmediate(r));
  };

  const h: Harness = {
    db,
    leetcode,
    discord,
    ctx,
    svc: make(),
    logs,
    clock: () => nowMs,
    restart() {
      h.svc.stop();
      h.svc = make();
      return h.svc;
    },
    pending: () => [...timers].map((t) => t.at - nowMs).sort((a, b) => a - b),
    async advanceTo(targetSec) {
      await h.advanceToMs(targetSec * 1000);
    },
    async advanceToMs(targetMs) {
      for (;;) {
        await settle();
        const due = [...timers].filter((t) => t.at <= targetMs).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due);
        nowMs = Math.max(nowMs, due.at);
        due.fn();
      }
      nowMs = Math.max(nowMs, targetMs);
      await settle();
    },
    settle,
    setRandom: (fn) => {
      random = fn;
    },
    settings: (patch) => (patch ? db.settings.update(GUILD, patch) : db.settings.get(GUILD)),
    dispose() {
      h.svc.stop();
      mock.restoreAll();
      db.close();
    },
  };
  return h;
}

/** Slug shown in the title of a sent embed, e.g. "#3. Problem 3" -> "problem-3". */
export const sentTitle = (m: SentMessage): string => String(m.payload.embeds[0]?.toJSON().title);
