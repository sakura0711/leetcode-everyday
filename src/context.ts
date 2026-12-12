import type { Client } from 'discord.js';
import type { Config } from './config.js';
import type { Repos } from './db/database.js';
import type { Command } from './commands/_define.js';
import type { DailyService, LeetCodeClient } from './types.js';

/** Everything a command or event needs. Passed explicitly, never imported as a global. */
export interface BotContext {
  client: Client;
  config: Config;
  db: Repos;
  leetcode: LeetCodeClient;
  daily: DailyService;
  commands: Map<string, Command>;
}
