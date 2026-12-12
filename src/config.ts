import 'dotenv/config';
import { z } from 'zod';
import { ALL_DIFFICULTIES, type Difficulty } from './types.js';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const envSchema = z.object({
  DISCORD_TOKEN: z.string().min(1, 'DISCORD_TOKEN is required'),
  DEV_GUILD_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  DATABASE_PATH: z.preprocess(emptyToUndefined, z.string().default('data/bot.db')),
  DEFAULT_ROTATE_HOUR: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(23).default(8)),
  DEFAULT_DIFFICULTY_POOL: z.preprocess(emptyToUndefined, z.string().default('EASY,MEDIUM,HARD')),
  LEETCODE_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().default('https://leetcode.com')),
});

export interface Config {
  discordToken: string;
  devGuildId: string | undefined;
  databasePath: string;
  defaultRotateHour: number;
  defaultDifficultyPool: Difficulty[];
  leetcodeBaseUrl: string;
}

export function parseDifficultyList(raw: string): Difficulty[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const bad = parts.filter((p) => !(ALL_DIFFICULTIES as readonly string[]).includes(p));
  if (bad.length > 0 || parts.length === 0) {
    throw new Error(`Invalid difficulty list "${raw}" (allowed: ${ALL_DIFFICULTIES.join(', ')})`);
  }
  return [...new Set(parts)] as Difficulty[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`Invalid environment configuration:\n  ${msg}`);
  }
  const e = parsed.data;
  return {
    discordToken: e.DISCORD_TOKEN,
    devGuildId: e.DEV_GUILD_ID,
    databasePath: e.DATABASE_PATH,
    defaultRotateHour: e.DEFAULT_ROTATE_HOUR,
    defaultDifficultyPool: parseDifficultyList(e.DEFAULT_DIFFICULTY_POOL),
    leetcodeBaseUrl: e.LEETCODE_BASE_URL.replace(/\/+$/, ''),
  };
}
