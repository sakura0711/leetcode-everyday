import { Events, type Client } from 'discord.js';
import type { BotContext } from '../context.js';
import { defineEvent } from './_define.js';

async function registerSlashCommands(ctx: BotContext, client: Client<true>): Promise<void> {
  const body = [...ctx.commands.values()].map((c) => c.data.toJSON());
  if (ctx.config.devGuildId) {
    await client.application.commands.set(body, ctx.config.devGuildId);
    console.log(`[ready] registered ${body.length} commands to dev guild ${ctx.config.devGuildId}`);
  } else {
    await client.application.commands.set(body);
    console.log(`[ready] registered ${body.length} global commands`);
  }
}

export default defineEvent({
  name: Events.ClientReady,
  once: true,
  async execute(ctx, client: Client<true>) {
    console.log(`[ready] logged in as ${client.user.tag}`);
    try {
      await registerSlashCommands(ctx, client);
    } catch (err) {
      // Previously registered commands keep working, so the daily schedule must still start.
      console.error('[ready] command registration failed', err);
    }
    ctx.daily.start();
  },
});
