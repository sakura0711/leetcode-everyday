import { Events, MessageFlags, type Interaction } from 'discord.js';
import { defineEvent } from './_define.js';

export default defineEvent({
  name: Events.InteractionCreate,
  async execute(ctx, interaction: Interaction) {
    try {
      if (interaction.isChatInputCommand()) {
        const command = ctx.commands.get(interaction.commandName);
        if (!command) return;
        await command.execute(ctx, interaction);
      } else if (interaction.isAutocomplete()) {
        await ctx.commands.get(interaction.commandName)?.autocomplete?.(ctx, interaction);
      }
    } catch (err) {
      console.error('[interaction] unhandled error', err);
      if (!interaction.isRepliable()) return;
      const payload = { content: 'Something went wrong. Please try again later.', flags: MessageFlags.Ephemeral } as const;
      try {
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
        else await interaction.reply(payload);
      } catch (replyErr) {
        console.error('[interaction] failed to report error', replyErr);
      }
    }
  },
});
