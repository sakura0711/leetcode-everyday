import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { defineCommand } from './_define.js';

const TEXT = {
  description: '取消綁定你的 LeetCode 帳號',
  guildOnly: '此指令只能在伺服器中使用。',
  removed: '已取消綁定你的 LeetCode 帳號。',
  none: '你目前沒有綁定任何 LeetCode 帳號。',
} as const;

export default defineCommand({
  data: new SlashCommandBuilder().setName('unlink').setDescription(TEXT.description).setDMPermission(false),
  async execute(ctx, interaction) {
    const base = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ ...base, content: TEXT.guildOnly });
      return;
    }
    const removed = ctx.db.links.remove(guildId, interaction.user.id);
    await interaction.reply({ ...base, content: removed ? TEXT.removed : TEXT.none });
  },
});
