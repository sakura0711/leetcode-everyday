import { Client, Events, GatewayIntentBits } from 'discord.js';
import { loadConfig } from './config.js';
import type { BotContext } from './context.js';
import { createDatabase } from './db/database.js';
import { loadCommands, registerEvents } from './loader.js';
import { createDailyService } from './services/daily/index.js';
import { createLeetCodeClient } from './services/leetcode/index.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDatabase(config.databasePath, {
    rotateHour: config.defaultRotateHour,
    difficultyPool: config.defaultDifficultyPool,
  });
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  // An 'error' event without a listener is thrown and would take the whole process down.
  client.on(Events.Error, (err) => console.error('[discord] client error', err));

  const ctx = {
    client,
    config,
    db,
    leetcode: createLeetCodeClient(config),
    commands: await loadCommands(),
  } as BotContext;
  ctx.daily = createDailyService(ctx);

  const eventCount = await registerEvents(ctx);
  console.log(`[boot] ${ctx.commands.size} commands, ${eventCount} event handlers`);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[boot] ${signal} received, shutting down`);
    ctx.daily.stop();
    await client.destroy();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await client.login(config.discordToken);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
