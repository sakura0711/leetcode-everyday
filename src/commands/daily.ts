// /daily today   : show the current problem (visible to the channel)
// /daily rotate  : (Manage Server) force a new problem for the current window and announce it
import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { buildProblemEmbed, messageUrl, problemLabel } from '../services/daily/embed.js';
import { defineCommand } from './_define.js';

const TEXT = {
  description: '每日 LeetCode 題目',
  todayDescription: '顯示今天的題目',
  rotateDescription: '（管理員）立刻換一題並公告到每日題目頻道',
  guildOnly: '這個指令只能在伺服器裡使用。',
  noProblem: '目前無法取得今天的題目，可能是 LeetCode 暫時連不上，或難度範圍內沒有可用的題目。請稍後再試一次。',
  needPermission: '你需要「管理伺服器」權限才能使用這個指令。',
  disabled: '這個伺服器的每日題目目前是停用狀態，請先在設定中啟用。',
  noChannel: '還沒有設定每日題目的發送頻道，請先到設定中指定頻道。',
  rotateFailed: '換題失敗：目前無法從 LeetCode 取得題目，請稍後再試一次。',
  rotatedButNotPosted: (title: string) =>
    `已換成「${title}」，但無法發送到頻道。請確認頻道仍然存在，且機器人有檢視頻道與發送訊息的權限。`,
  rotated: (label: string, old: string | null, oldMarked: boolean) =>
    old === null
      ? `已公告今日題目：${label}`
      : `已更換今日題目：${label}（原題 ${old}${oldMarked ? ' 已標示為已更換' : ''}）`,
} as const;

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('daily')
    .setDescription(TEXT.description)
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('today').setDescription(TEXT.todayDescription))
    .addSubcommand((s) => s.setName('rotate').setDescription(TEXT.rotateDescription)),

  async execute(ctx, interaction) {
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ content: TEXT.guildOnly, flags: MessageFlags.Ephemeral });
      return;
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'today') {
      await interaction.deferReply();
      const problem = await ctx.daily.ensureToday(guildId);
      if (!problem) {
        await interaction.editReply({ content: TEXT.noProblem });
        return;
      }
      const channelId = ctx.db.settings.get(guildId).channelId;
      const announcementUrl =
        problem.messageId && channelId ? messageUrl(guildId, channelId, problem.messageId) : undefined;
      await interaction.editReply({ embeds: [buildProblemEmbed(problem, announcementUrl ? { announcementUrl } : {})] });
      return;
    }

    if (sub === 'rotate') {
      // Subcommands cannot carry their own default permission, so this is checked at runtime.
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({ content: TEXT.needPermission, flags: MessageFlags.Ephemeral });
        return;
      }
      const settings = ctx.db.settings.get(guildId);
      if (!settings.enabled) {
        await interaction.reply({ content: TEXT.disabled, flags: MessageFlags.Ephemeral });
        return;
      }
      if (!settings.channelId) {
        await interaction.reply({ content: TEXT.noChannel, flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const before = ctx.db.daily.latest(guildId);
      const problem = await ctx.daily.rotate(guildId, { force: true, announce: true });
      if (!problem) {
        await interaction.editReply({ content: TEXT.rotateFailed });
        return;
      }
      const label = problemLabel(problem);
      if (problem.messageId === null) {
        await interaction.editReply({ content: TEXT.rotatedButNotPosted(label) });
        return;
      }
      const replaced = before && before.dayKey === problem.dayKey && before.titleSlug !== problem.titleSlug ? before : null;
      await interaction.editReply({
        content: TEXT.rotated(label, replaced ? `#${replaced.frontendId}` : null, replaced?.messageId != null),
      });
    }
  },
});
