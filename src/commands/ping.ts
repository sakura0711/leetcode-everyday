import { SlashCommandBuilder } from 'discord.js';
import { defineCommand } from './_define.js';

export default defineCommand({
  data: new SlashCommandBuilder().setName('ping').setDescription('Check that the bot is alive'),
  async execute(ctx, interaction) {
    await interaction.reply({ content: `pong (${Math.round(ctx.client.ws.ping)} ms)`, ephemeral: true });
  },
});
