import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DailyProblem, Difficulty, GuildSettings, SolveRecord, UserLink } from '../types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id        TEXT PRIMARY KEY,
  channel_id      TEXT,
  rotate_hour     INTEGER NOT NULL,
  difficulty_pool TEXT NOT NULL,
  mention_role_id TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS daily_problems (
  guild_id     TEXT NOT NULL,
  day_key      TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL,
  title_slug   TEXT NOT NULL,
  frontend_id  TEXT NOT NULL,
  title        TEXT NOT NULL,
  difficulty   TEXT NOT NULL,
  url          TEXT NOT NULL,
  message_id   TEXT,
  PRIMARY KEY (guild_id, day_key)
);
CREATE TABLE IF NOT EXISTS user_links (
  guild_id          TEXT NOT NULL,
  discord_user_id   TEXT NOT NULL,
  leetcode_username TEXT NOT NULL,
  PRIMARY KEY (guild_id, discord_user_id)
);
CREATE TABLE IF NOT EXISTS solves (
  guild_id        TEXT NOT NULL,
  day_key         TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  solved_at       INTEGER NOT NULL,
  PRIMARY KEY (guild_id, day_key, discord_user_id)
);
-- Extra problems added on top of the day's main problem. Their window is the main problem's window.
CREATE TABLE IF NOT EXISTS extra_problems (
  guild_id    TEXT NOT NULL,
  day_key     TEXT NOT NULL,
  title_slug  TEXT NOT NULL,
  frontend_id TEXT NOT NULL,
  title       TEXT NOT NULL,
  difficulty  TEXT NOT NULL,
  url         TEXT NOT NULL,
  message_id  TEXT,
  PRIMARY KEY (guild_id, day_key, title_slug)
);
CREATE TABLE IF NOT EXISTS extra_solves (
  guild_id        TEXT NOT NULL,
  day_key         TEXT NOT NULL,
  title_slug      TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  solved_at       INTEGER NOT NULL,
  PRIMARY KEY (guild_id, day_key, title_slug, discord_user_id)
);
`;

export interface SettingsRepo {
  /** Returns the guild's settings; creates a row with defaults on first access. */
  get(guildId: string): GuildSettings;
  update(guildId: string, patch: Partial<Omit<GuildSettings, 'guildId'>>): GuildSettings;
  /** Guilds with enabled = true and a channel configured. */
  listActive(): GuildSettings[];
}

export interface DailyRepo {
  get(guildId: string, dayKey: string): DailyProblem | null;
  latest(guildId: string): DailyProblem | null;
  /** Insert or replace the problem of (guildId, dayKey). */
  save(problem: DailyProblem): void;
  setMessageId(guildId: string, dayKey: string, messageId: string): void;
  /** Most recent title slugs first; used to avoid repeats. */
  recentSlugs(guildId: string, limit: number): string[];
}

export interface LinkRepo {
  set(guildId: string, discordUserId: string, leetcodeUsername: string): void;
  get(guildId: string, discordUserId: string): UserLink | null;
  remove(guildId: string, discordUserId: string): boolean;
  listByGuild(guildId: string): UserLink[];
}

export interface SolveRepo {
  /** Idempotent: keeps the first record for (guild, day, user). Returns true when newly inserted. */
  record(rec: SolveRecord): boolean;
  listForDay(guildId: string, dayKey: string): SolveRecord[];
  /** Delete all records of a day (used when a forced rotation replaces the day's problem). Returns rows removed. */
  clearDay(guildId: string, dayKey: string): number;
}

export interface ExtraRepo {
  /** Store an extra problem of (guildId, dayKey). windowStart/windowEnd of the argument are ignored. */
  add(problem: DailyProblem): void;
  /** Extras of a day in the order they were added; windowStart/windowEnd come from the main problem. */
  list(guildId: string, dayKey: string): DailyProblem[];
  setMessageId(guildId: string, dayKey: string, titleSlug: string, messageId: string): void;
  /** Most recently added extra slugs first; used to avoid repeats. */
  recentSlugs(guildId: string, limit: number): string[];
  /** Idempotent, like SolveRepo.record but per extra problem. */
  recordSolve(rec: SolveRecord & { titleSlug: string }): boolean;
  listSolves(guildId: string, dayKey: string, titleSlug: string): SolveRecord[];
}

export interface Repos {
  settings: SettingsRepo;
  daily: DailyRepo;
  links: LinkRepo;
  solves: SolveRepo;
  extras: ExtraRepo;
  close(): void;
}

export interface Defaults {
  rotateHour: number;
  difficultyPool: Difficulty[];
}

interface SettingsRow {
  guild_id: string;
  channel_id: string | null;
  rotate_hour: number;
  difficulty_pool: string;
  mention_role_id: string | null;
  enabled: number;
}
interface DailyRow {
  guild_id: string;
  day_key: string;
  window_start: number;
  window_end: number;
  title_slug: string;
  frontend_id: string;
  title: string;
  difficulty: string;
  url: string;
  message_id: string | null;
}

const toSettings = (r: SettingsRow): GuildSettings => ({
  guildId: r.guild_id,
  channelId: r.channel_id,
  rotateHour: r.rotate_hour,
  difficultyPool: JSON.parse(r.difficulty_pool) as Difficulty[],
  mentionRoleId: r.mention_role_id,
  enabled: r.enabled === 1,
});

const toDaily = (r: DailyRow): DailyProblem => ({
  guildId: r.guild_id,
  dayKey: r.day_key,
  windowStart: r.window_start,
  windowEnd: r.window_end,
  titleSlug: r.title_slug,
  frontendId: r.frontend_id,
  title: r.title,
  difficulty: r.difficulty as Difficulty,
  url: r.url,
  messageId: r.message_id,
});

export function createDatabase(path: string, defaults: Defaults): Repos {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);

  const upsertSettings = db.prepare(`
    INSERT INTO guild_settings (guild_id, channel_id, rotate_hour, difficulty_pool, mention_role_id, enabled)
    VALUES (@guildId, @channelId, @rotateHour, @difficultyPool, @mentionRoleId, @enabled)
    ON CONFLICT(guild_id) DO UPDATE SET
      channel_id = excluded.channel_id, rotate_hour = excluded.rotate_hour,
      difficulty_pool = excluded.difficulty_pool, mention_role_id = excluded.mention_role_id,
      enabled = excluded.enabled`);
  const selectSettings = db.prepare('SELECT * FROM guild_settings WHERE guild_id = ?');

  const writeSettings = (s: GuildSettings): void => {
    upsertSettings.run({
      guildId: s.guildId,
      channelId: s.channelId,
      rotateHour: s.rotateHour,
      difficultyPool: JSON.stringify(s.difficultyPool),
      mentionRoleId: s.mentionRoleId,
      enabled: s.enabled ? 1 : 0,
    });
  };

  const settings: SettingsRepo = {
    get(guildId) {
      const row = selectSettings.get(guildId) as SettingsRow | undefined;
      if (row) return toSettings(row);
      const fresh: GuildSettings = {
        guildId,
        channelId: null,
        rotateHour: defaults.rotateHour,
        difficultyPool: [...defaults.difficultyPool],
        mentionRoleId: null,
        enabled: true,
      };
      writeSettings(fresh);
      return fresh;
    },
    update(guildId, patch) {
      const next: GuildSettings = { ...settings.get(guildId), ...patch, guildId };
      if (!Number.isInteger(next.rotateHour) || next.rotateHour < 0 || next.rotateHour > 23) {
        throw new RangeError(`rotateHour must be an integer 0-23, got ${next.rotateHour}`);
      }
      if (next.difficultyPool.length === 0) throw new RangeError('difficultyPool must not be empty');
      writeSettings(next);
      return next;
    },
    listActive() {
      const rows = db
        .prepare('SELECT * FROM guild_settings WHERE enabled = 1 AND channel_id IS NOT NULL')
        .all() as SettingsRow[];
      return rows.map(toSettings);
    },
  };

  const daily: DailyRepo = {
    get(guildId, dayKey) {
      const r = db.prepare('SELECT * FROM daily_problems WHERE guild_id = ? AND day_key = ?').get(guildId, dayKey) as
        | DailyRow
        | undefined;
      return r ? toDaily(r) : null;
    },
    latest(guildId) {
      const r = db
        .prepare('SELECT * FROM daily_problems WHERE guild_id = ? ORDER BY day_key DESC LIMIT 1')
        .get(guildId) as DailyRow | undefined;
      return r ? toDaily(r) : null;
    },
    save(p) {
      db.prepare(
        `INSERT OR REPLACE INTO daily_problems
         (guild_id, day_key, window_start, window_end, title_slug, frontend_id, title, difficulty, url, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(p.guildId, p.dayKey, p.windowStart, p.windowEnd, p.titleSlug, p.frontendId, p.title, p.difficulty, p.url, p.messageId);
    },
    setMessageId(guildId, dayKey, messageId) {
      db.prepare('UPDATE daily_problems SET message_id = ? WHERE guild_id = ? AND day_key = ?').run(
        messageId,
        guildId,
        dayKey,
      );
    },
    recentSlugs(guildId, limit) {
      const rows = db
        .prepare('SELECT title_slug FROM daily_problems WHERE guild_id = ? ORDER BY day_key DESC LIMIT ?')
        .all(guildId, limit) as { title_slug: string }[];
      return rows.map((r) => r.title_slug);
    },
  };

  const links: LinkRepo = {
    set(guildId, discordUserId, leetcodeUsername) {
      db.prepare(
        `INSERT INTO user_links (guild_id, discord_user_id, leetcode_username) VALUES (?, ?, ?)
         ON CONFLICT(guild_id, discord_user_id) DO UPDATE SET leetcode_username = excluded.leetcode_username`,
      ).run(guildId, discordUserId, leetcodeUsername);
    },
    get(guildId, discordUserId) {
      const r = db
        .prepare('SELECT * FROM user_links WHERE guild_id = ? AND discord_user_id = ?')
        .get(guildId, discordUserId) as { guild_id: string; discord_user_id: string; leetcode_username: string } | undefined;
      return r ? { guildId: r.guild_id, discordUserId: r.discord_user_id, leetcodeUsername: r.leetcode_username } : null;
    },
    remove(guildId, discordUserId) {
      return db.prepare('DELETE FROM user_links WHERE guild_id = ? AND discord_user_id = ?').run(guildId, discordUserId).changes > 0;
    },
    listByGuild(guildId) {
      const rows = db.prepare('SELECT * FROM user_links WHERE guild_id = ?').all(guildId) as {
        guild_id: string;
        discord_user_id: string;
        leetcode_username: string;
      }[];
      return rows.map((r) => ({ guildId: r.guild_id, discordUserId: r.discord_user_id, leetcodeUsername: r.leetcode_username }));
    },
  };

  const solves: SolveRepo = {
    record(rec) {
      return (
        db
          .prepare('INSERT OR IGNORE INTO solves (guild_id, day_key, discord_user_id, solved_at) VALUES (?, ?, ?, ?)')
          .run(rec.guildId, rec.dayKey, rec.discordUserId, rec.solvedAt).changes > 0
      );
    },
    listForDay(guildId, dayKey) {
      const rows = db
        .prepare('SELECT * FROM solves WHERE guild_id = ? AND day_key = ? ORDER BY solved_at')
        .all(guildId, dayKey) as { guild_id: string; day_key: string; discord_user_id: string; solved_at: number }[];
      return rows.map((r) => ({ guildId: r.guild_id, dayKey: r.day_key, discordUserId: r.discord_user_id, solvedAt: r.solved_at }));
    },
    clearDay(guildId, dayKey) {
      return db.prepare('DELETE FROM solves WHERE guild_id = ? AND day_key = ?').run(guildId, dayKey).changes;
    },
  };

  const extras: ExtraRepo = {
    add(p) {
      db.prepare(
        `INSERT INTO extra_problems (guild_id, day_key, title_slug, frontend_id, title, difficulty, url, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(p.guildId, p.dayKey, p.titleSlug, p.frontendId, p.title, p.difficulty, p.url, p.messageId);
    },
    list(guildId, dayKey) {
      const rows = db
        .prepare(
          `SELECT e.*, d.window_start, d.window_end FROM extra_problems e
           JOIN daily_problems d ON d.guild_id = e.guild_id AND d.day_key = e.day_key
           WHERE e.guild_id = ? AND e.day_key = ? ORDER BY e.rowid`,
        )
        .all(guildId, dayKey) as DailyRow[];
      return rows.map(toDaily);
    },
    setMessageId(guildId, dayKey, titleSlug, messageId) {
      db.prepare('UPDATE extra_problems SET message_id = ? WHERE guild_id = ? AND day_key = ? AND title_slug = ?').run(
        messageId,
        guildId,
        dayKey,
        titleSlug,
      );
    },
    recentSlugs(guildId, limit) {
      const rows = db
        .prepare('SELECT title_slug FROM extra_problems WHERE guild_id = ? ORDER BY day_key DESC, rowid DESC LIMIT ?')
        .all(guildId, limit) as { title_slug: string }[];
      return rows.map((r) => r.title_slug);
    },
    recordSolve(rec) {
      return (
        db
          .prepare(
            'INSERT OR IGNORE INTO extra_solves (guild_id, day_key, title_slug, discord_user_id, solved_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(rec.guildId, rec.dayKey, rec.titleSlug, rec.discordUserId, rec.solvedAt).changes > 0
      );
    },
    listSolves(guildId, dayKey, titleSlug) {
      const rows = db
        .prepare('SELECT * FROM extra_solves WHERE guild_id = ? AND day_key = ? AND title_slug = ? ORDER BY solved_at')
        .all(guildId, dayKey, titleSlug) as { guild_id: string; day_key: string; discord_user_id: string; solved_at: number }[];
      return rows.map((r) => ({ guildId: r.guild_id, dayKey: r.day_key, discordUserId: r.discord_user_id, solvedAt: r.solved_at }));
    },
  };

  return { settings, daily, links, solves, extras, close: () => db.close() };
}
