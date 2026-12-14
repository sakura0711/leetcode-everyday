// Discord presentation of a daily problem (zh-TW). Shared by the announcement and `/daily today`.
// Style: one quiet embed, muted colors, no emoji decoration, no inline field grid.
import { EmbedBuilder } from 'discord.js';
import type { DailyProblem, Difficulty } from '../../types.js';
import { formatTaipei } from '../../utils/time.js';

export const TEXT = {
  replacedContent: '↻ 今日題目已更換',
  extraContent: '＋ 今日加題',
  extra: '加題',
  replaces: '取代：',
  replacedBy: '已更換為 ',
  originalMessage: '查看原訊息',
  newMessage: '查看新訊息',
  announcement: '公告訊息',
  nextRotation: '下次換題',
  taipeiSuffix: '（台北時間）',
  hints: '/link 綁定帳號 · /status 看進度',
} as const;

export const DIFFICULTY_LABEL: Record<Difficulty, string> = {
  EASY: '簡單',
  MEDIUM: '中等',
  HARD: '困難',
};

/** Muted, desaturated: one per difficulty. */
export const DIFFICULTY_COLOR: Record<Difficulty, number> = {
  EASY: 0x5b8a72,
  MEDIUM: 0xb08d57,
  HARD: 0xa65d57,
};

/** Embed color of a retired (replaced) announcement. */
export const RETIRED_COLOR = 0x6b7280;

export const problemLabel = (p: Pick<DailyProblem, 'frontendId' | 'title'>): string => `#${p.frontendId} ${p.title}`;

export const messageUrl = (guildId: string, channelId: string, messageId: string): string =>
  `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

export interface EmbedOptions {
  /** The problem this one replaces (forced replacement); shown as a second description line. */
  replaces?: { problem: DailyProblem; messageUrl?: string };
  /** Jump link to the problem's own announcement (used by `/daily today`). */
  announcementUrl?: string;
  /** 1-based number of an extra problem (`/daily add`). */
  extraNumber?: number;
}

export function buildProblemEmbed(problem: DailyProblem, opts: EmbedOptions = {}): EmbedBuilder {
  let line = `${DIFFICULTY_LABEL[problem.difficulty]} · ${problem.dayKey}`;
  if (opts.extraNumber !== undefined) line += ` · ${TEXT.extra} ${opts.extraNumber}`;
  if (opts.announcementUrl) line += ` · [${TEXT.announcement}](${opts.announcementUrl})`;
  const lines = [line];
  if (opts.replaces) {
    let second = `${TEXT.replaces}${problemLabel(opts.replaces.problem)}`;
    if (opts.replaces.messageUrl) second += ` · [${TEXT.originalMessage}](${opts.replaces.messageUrl})`;
    lines.push(second);
  }
  return new EmbedBuilder()
    .setColor(DIFFICULTY_COLOR[problem.difficulty])
    .setTitle(problemLabel(problem))
    .setURL(problem.url)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `${TEXT.nextRotation} ${formatTaipei(problem.windowEnd)}${TEXT.taipeiSuffix}· ${TEXT.hints}` });
}

/**
 * Message body for the announcement. The role is pinged only on the normal announcement, never on a
 * replacement. Only the configured role may ever be pinged.
 */
export function buildAnnouncement(
  problem: DailyProblem,
  mentionRoleId: string | null,
  replaces?: { problem: DailyProblem; messageUrl?: string },
) {
  const embeds = [buildProblemEmbed(problem, replaces ? { replaces } : {})];
  if (replaces) return { content: TEXT.replacedContent, embeds, allowedMentions: { parse: [] as never[] } };
  if (mentionRoleId) return { content: `<@&${mentionRoleId}>`, embeds, allowedMentions: { parse: [] as never[], roles: [mentionRoleId] } };
  return { embeds, allowedMentions: { parse: [] as never[] } };
}

/** Message body for an extra problem. Never pings anyone. */
export function buildExtraAnnouncement(problem: DailyProblem, extraNumber: number) {
  return {
    content: TEXT.extraContent,
    embeds: [buildProblemEmbed(problem, { extraNumber })],
    allowedMentions: { parse: [] as never[] },
  };
}

/** Edit payload that visibly retires the announcement of a replaced problem. */
export function buildRetiredMessage(old: DailyProblem, replacement: DailyProblem, replacementUrl: string) {
  const embed = new EmbedBuilder()
    .setColor(RETIRED_COLOR)
    .setTitle(`~~${problemLabel(old)}~~`)
    .setURL(old.url)
    .setDescription(`${TEXT.replacedBy}${problemLabel(replacement)} · [${TEXT.newMessage}](${replacementUrl})`);
  return { content: '', embeds: [embed], allowedMentions: { parse: [] as never[] } };
}
