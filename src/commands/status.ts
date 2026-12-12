import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { buildStatusView, getSolveChecker } from '../services/solve/index.js';
import { defineCommand } from './_define.js';

const TEXT = {
  description: '查看今日 LeetCode 題目的完成狀況',
  guildOnly: '此指令只能在伺服器中使用。',
  noProblem: '今天還沒有題目。請管理員先完成頻道與題庫設定，或稍後再試。',
  failed: '查詢完成狀況時發生錯誤，請稍後再試。',
} as const;

const EMBED_COLOR = 0xffa116; // LeetCode orange
const NO_PING = { parse: [] as never[] };

export default defineCommand({
  data: new SlashCommandBuilder().setName('status').setDescription(TEXT.description).setDMPermission(false),
  async execute(ctx, interaction) {
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ content: TEXT.guildOnly, flags: MessageFlags.Ephemeral, allowedMentions: NO_PING });
      return;
    }
    await interaction.deferReply();
    try {
      const report = await getSolveChecker(ctx).checkGuild(guildId);
      if (!report.problem) {
        await interaction.editReply({ content: TEXT.noProblem, allowedMentions: NO_PING });
        return;
      }
      const view = buildStatusView(report.problem, report.users);
      const embed = new EmbedBuilder()
        .setColor(EMBED_COLOR)
        .setTitle(view.title)
        .setURL(view.url)
        .setDescription(view.description)
        .setFooter({ text: view.footer });
      if (view.fields.length > 0) embed.addFields(view.fields);
      await interaction.editReply({ embeds: [embed], allowedMentions: NO_PING });
    } catch (err) {
      console.error('[status] failed', err);
      await interaction.editReply({ content: TEXT.failed, allowedMentions: NO_PING });
    }
  },
});
