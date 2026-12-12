import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { LeetCodeApiError, LeetCodeUserNotFoundError } from '../types.js';
import { isValidLeetCodeUsername, USERNAME_MAX_LENGTH } from '../services/solve/username.js';
import { defineCommand } from './_define.js';

const TEXT = {
  description: '綁定你的 LeetCode 帳號',
  optionDescription: '你的 LeetCode 使用者名稱',
  guildOnly: '此指令只能在伺服器中使用。',
  invalid: '使用者名稱格式不正確：只能包含英文字母、數字、底線 (_) 與連字號 (-)，長度 1 到 40 個字元。',
  notFound: '找不到這個 LeetCode 帳號，請檢查使用者名稱是否正確，並確認個人檔案已設為公開。',
  apiError: '目前無法連線到 LeetCode 驗證帳號，請稍後再試。',
  linked: (name: string) => `已綁定 LeetCode 帳號 \`${name}\`。使用 /status 查看今日題目的完成狀況。`,
  updated: (name: string, old: string) => `已將綁定的 LeetCode 帳號從 \`${old}\` 更新為 \`${name}\`。`,
  // LeetCode returns an empty list both for a private profile and for an account with no accepted submissions,
  // so the bot cannot tell them apart. The link is kept; the user is warned.
  privateWarning:
    '⚠️ 目前看不到這個帳號的任何 AC 紀錄。如果你的個人檔案是私人的，請到 LeetCode 設定改為公開，否則 /status 會一直顯示「無法確定」。如果你只是還沒解過題，可以忽略這則提醒。',
} as const;

const NO_PING = { parse: [] as never[] };

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('link')
    .setDescription(TEXT.description)
    .setDMPermission(false)
    .addStringOption((o) =>
      o
        .setName('username')
        .setDescription(TEXT.optionDescription)
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(USERNAME_MAX_LENGTH),
    ),
  async execute(ctx, interaction) {
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ content: TEXT.guildOnly, flags: MessageFlags.Ephemeral, allowedMentions: NO_PING });
      return;
    }
    const username = interaction.options.getString('username', true).trim();
    if (!isValidLeetCodeUsername(username)) {
      await interaction.reply({ content: TEXT.invalid, flags: MessageFlags.Ephemeral, allowedMentions: NO_PING });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const reply = (content: string) => interaction.editReply({ content, allowedMentions: NO_PING });

    let visibleAc = 0;
    try {
      // An empty list is still a valid account (zero accepted submissions or a private profile): link, but warn.
      visibleAc = (await ctx.leetcode.getRecentAc(username, 1)).length;
    } catch (err) {
      if (err instanceof LeetCodeUserNotFoundError) {
        await reply(TEXT.notFound);
        return;
      }
      if (err instanceof LeetCodeApiError) {
        await reply(TEXT.apiError);
        return;
      }
      throw err;
    }

    const previous = ctx.db.links.get(guildId, interaction.user.id);
    ctx.db.links.set(guildId, interaction.user.id, username);
    const confirmation =
      previous && previous.leetcodeUsername !== username ? TEXT.updated(username, previous.leetcodeUsername) : TEXT.linked(username);
    await reply(visibleAc === 0 ? `${confirmation}\n\n${TEXT.privateWarning}` : confirmation);
  },
});
