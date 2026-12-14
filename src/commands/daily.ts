// /daily today   : show the current problem (visible to the channel)
// /daily rotate  : (Manage Server) force a new problem for the current window and announce it
// /daily add     : (Manage Server) add one more problem to today, keeping the existing ones
import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { buildProblemEmbed, messageUrl, problemLabel } from '../services/daily/embed.js';
import { MAX_EXTRAS_PER_DAY, type DailyProblem } from '../types.js';
import { nowSec } from '../utils/time.js';
import { defineCommand } from './_define.js';

const TEXT = {
  description: '每日 LeetCode 題目',
  todayDescription: '顯示今天的題目',
  rotateDescription: '（管理員）立刻換一題並公告到每日題目頻道',
  addDescription: '（管理員）保留原題目，今天再加一題',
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
  added: (label: string, nth: number) => `已加題：${label}（今日第 ${nth} 題）`,
  addedButNotPosted: (label: string) =>
    `已加入「${label}」，但無法發送到頻道（可用 /daily today 查看）。請確認頻道仍然存在，且機器人有檢視頻道與發送訊息的權限。`,
  addLimit: `今天的加題已達上限（${MAX_EXTRAS_PER_DAY} 題），明天再來吧。`,
  addFailed: '加題失敗：目前無法取得可用的題目，請稍後再試一次。',
} as const;

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('daily')
    .setDescription(TEXT.description)
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('today').setDescription(TEXT.todayDescription))
    .addSubcommand((s) => s.setName('rotate').setDescription(TEXT.rotateDescription))
    .addSubcommand((s) => s.setName('add').setDescription(TEXT.addDescription)),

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
      const { channelId } = ctx.db.settings.get(guildId);
      const link = (p: DailyProblem) =>
        p.messageId && channelId ? { announcementUrl: messageUrl(guildId, channelId, p.messageId) } : {};
      const extras = ctx.db.extras.list(guildId, problem.dayKey);
      await interaction.editReply({
        embeds: [
          buildProblemEmbed(problem, link(problem)),
          ...extras.map((p, i) => buildProblemEmbed(p, { ...link(p), extraNumber: i + 1 })),
        ],
      });
      return;
    }

    if (sub === 'rotate' || sub === 'add') {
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

      if (sub === 'add') {
        const extra = await ctx.daily.addExtra(guildId);
        if (!extra) {
          // null means either the daily limit or nothing to add; tell them apart for the reply.
          const today = ctx.db.daily.latest(guildId);
          const full =
            today !== null &&
            nowSec() < today.windowEnd &&
            ctx.db.extras.list(guildId, today.dayKey).length >= MAX_EXTRAS_PER_DAY;
          await interaction.editReply({ content: full ? TEXT.addLimit : TEXT.addFailed });
          return;
        }
        if (extra.messageId === null) {
          await interaction.editReply({ content: TEXT.addedButNotPosted(problemLabel(extra)) });
          return;
        }
        // The main problem is today's first, so the n-th extra is problem n + 1.
        const position = ctx.db.extras.list(guildId, extra.dayKey).findIndex((p) => p.titleSlug === extra.titleSlug);
        await interaction.editReply({ content: TEXT.added(problemLabel(extra), position + 2) });
        return;
      }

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
