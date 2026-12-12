// /settings: admin command for the daily-problem settings of one guild.
//
// Subcommands: show, pool, rotate-hour, channel, role, enable, disable.
//
// This file only writes settings (`ctx.db.settings.update`) and then calls `ctx.daily.reschedule(guildId)`
// where the DailyService needs to recompute its timers. The wording of the replies follows the rule in the
// header of services/daily/index.ts: a new rotateHour never interrupts or re-announces the running problem
// and applies from the next rotation; a channel change does not re-post an announced day; a pool change only
// affects the next pick. Next-rotation times always come from `nextRotationFor` (after `reschedule`), never
// from plain `nextRotationAt`, because the running problem keeps its own window.
//
// The logic lives in exported pure functions (applyPoolOptions, validateRotateHour, formatSettings,
// missingChannelPermissions) so it can be tested without Discord; `execute` is a thin dispatcher.

import {
  ChannelType,
  type ChatInputCommandInteraction,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import type { BotContext } from '../context.js';
import { ALL_DIFFICULTIES, type Difficulty, type GuildSettings } from '../types.js';
import { nextRotationFor } from '../services/daily/index.js';
import { formatTaipei, nowSec } from '../utils/time.js';
import { defineCommand } from './_define.js';

// ---------------------------------------------------------------------------------------------------
// zh-TW strings
// ---------------------------------------------------------------------------------------------------

const MSG = {
  guildOnly: '這個指令只能在伺服器內使用。',
  noPermission: '你需要「管理伺服器」權限才能使用這個指令。',
  internalError: '設定時發生錯誤，請稍後再試。',
  rescheduleFailed: '⚠️ 設定已儲存，但重新排程時發生錯誤，排程可能要等到下次重新啟動才會更新。',
  poolEmpty: '難度池至少要保留一個難度，未儲存任何變更。',
  poolUnchangedHint: '提示：用 `easy`、`medium`、`hard` 選項加入（true）或移除（false）難度。',
  poolNote: '只會影響下一次選題，目前這一題不變。',
  channelNote: '若今天的題目已發送過，不會重新發送；新頻道從下一次換題開始收到題目。',
  enableNote: '若今天的題目還沒發送過，會在此時發送一次。',
  hourInvalid: '小時必須是 0 到 23 之間的整數。',
  channelNotText: '請選擇文字頻道或公告頻道。',
  channelUnreadable: '無法確認我在該頻道的權限，請改選其他頻道，或確認我已在伺服器中。',
  roleEveryone: '不能把 @everyone 設為提及身分組。',
  notConfigured: '尚未設定',
  none: '無',
  enabled: '啟用',
  disabled: '停用',
  noChannelWarn: '⚠️ 尚未設定頻道，請先使用 `/settings channel`。',
} as const;

const DIFFICULTY_LABEL: Record<Difficulty, string> = {
  EASY: '簡單 Easy',
  MEDIUM: '中等 Medium',
  HARD: '困難 Hard',
};

const PERMISSION_LABEL = {
  ViewChannel: '檢視頻道',
  SendMessages: '傳送訊息',
  EmbedLinks: '嵌入連結',
} as const;

const REQUIRED_CHANNEL_PERMISSIONS = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
] as const;

// ---------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------

export type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

export interface PoolOptions {
  easy?: boolean | null;
  medium?: boolean | null;
  hard?: boolean | null;
}

const POOL_OPTION_KEYS: Record<Difficulty, keyof PoolOptions> = {
  EASY: 'easy',
  MEDIUM: 'medium',
  HARD: 'hard',
};

/** Canonical order (EASY, MEDIUM, HARD), no duplicates, unknown values dropped. */
export function normalizePool(pool: readonly Difficulty[]): Difficulty[] {
  return ALL_DIFFICULTIES.filter((d) => pool.includes(d));
}

/**
 * Apply the `/settings pool` options to the current pool. Only options that are provided
 * (true/false, not undefined/null) change membership. Rejects a result with no difficulty left.
 */
export function applyPoolOptions(
  current: readonly Difficulty[],
  opts: PoolOptions,
): Result<{ pool: Difficulty[]; changed: boolean; touched: boolean }> {
  const before = normalizePool(current);
  const next = new Set<Difficulty>(before);
  let touched = false;
  for (const d of ALL_DIFFICULTIES) {
    const wanted = opts[POOL_OPTION_KEYS[d]];
    if (wanted === true) {
      next.add(d);
      touched = true;
    } else if (wanted === false) {
      next.delete(d);
      touched = true;
    }
  }
  const pool = normalizePool([...next]);
  if (pool.length === 0) return { ok: false, error: MSG.poolEmpty };
  const changed = pool.length !== before.length || pool.some((d, i) => d !== before[i]);
  return { ok: true, pool, changed, touched };
}

/** Validates a rotation hour: an integer number in 0..23. */
export function validateRotateHour(value: unknown): Result<{ hour: number }> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 23) {
    return { ok: false, error: MSG.hourInvalid };
  }
  return { ok: true, hour: value };
}

/** "08:00" */
export function formatHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

export function formatPool(pool: readonly Difficulty[]): string {
  return normalizePool(pool)
    .map((d) => DIFFICULTY_LABEL[d])
    .join('、');
}

/** Multi-line zh-TW summary of a guild's settings. `nextRotation` is Unix seconds from `nextRotationFor`. */
export function formatSettings(settings: GuildSettings, nextRotation: number): string {
  const lines = [
    '**目前設定**',
    `頻道：${settings.channelId ? `<#${settings.channelId}>` : MSG.notConfigured}`,
    `狀態：${settings.enabled ? MSG.enabled : MSG.disabled}`,
    `輪替時間：每天 ${formatHour(settings.rotateHour)}（台北時間）`,
    `難度池：${formatPool(settings.difficultyPool)}`,
    `提及身分組：${settings.mentionRoleId ? `<@&${settings.mentionRoleId}>` : MSG.none}`,
    `下次換題：${formatTaipei(nextRotation)}（台北時間）`,
  ];
  return lines.join('\n');
}

/** Minimal shape of discord.js `PermissionsBitField` that we need. */
export interface PermissionChecker {
  has(permission: bigint): boolean;
}

/** zh-TW names of the required channel permissions that are missing. Empty = all present. */
export function missingChannelPermissions(perms: PermissionChecker | null | undefined): string[] {
  if (!perms) return REQUIRED_CHANNEL_PERMISSIONS.map(([name]) => PERMISSION_LABEL[name]);
  return REQUIRED_CHANNEL_PERMISSIONS.filter(([, flag]) => !perms.has(flag)).map(([name]) => PERMISSION_LABEL[name]);
}

// ---------------------------------------------------------------------------------------------------
// Discord glue
// ---------------------------------------------------------------------------------------------------

const NO_MENTIONS = { parse: [] as never[] };

async function respond(interaction: ChatInputCommandInteraction, content: string, ephemeral: boolean): Promise<void> {
  await interaction.reply({
    content,
    allowedMentions: NO_MENTIONS,
    ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
  });
}

const fail = (interaction: ChatInputCommandInteraction, content: string) => respond(interaction, content, true);

/** Writes the patch, then (optionally) reschedules. Returns a warning line if rescheduling failed. */
function save(
  ctx: BotContext,
  guildId: string,
  patch: Partial<Omit<GuildSettings, 'guildId'>>,
  reschedule: boolean,
): { settings: GuildSettings; warning: string } {
  const settings = ctx.db.settings.update(guildId, patch);
  if (!reschedule) return { settings, warning: '' };
  try {
    ctx.daily.reschedule(guildId);
    return { settings, warning: '' };
  } catch (err) {
    console.error('[settings] reschedule failed', err);
    return { settings, warning: `\n${MSG.rescheduleFailed}` };
  }
}

/** Next rotation of the guild as the DailyService sees it. Call after `reschedule`. */
function nextRotationText(ctx: BotContext, guildId: string, rotateHour: number): string {
  return `下次換題時間：${formatTaipei(nextRotationFor(ctx.db.daily, guildId, rotateHour, nowSec()))}（台北時間）`;
}

type Handler = (ctx: BotContext, interaction: ChatInputCommandInteraction, guildId: string) => Promise<void>;

const handlers: Record<string, Handler> = {
  async show(ctx, interaction, guildId) {
    const settings = ctx.db.settings.get(guildId);
    const next = nextRotationFor(ctx.db.daily, guildId, settings.rotateHour, nowSec());
    await respond(interaction, formatSettings(settings, next), true);
  },

  async pool(ctx, interaction, guildId) {
    const current = ctx.db.settings.get(guildId);
    const result = applyPoolOptions(current.difficultyPool, {
      easy: interaction.options.getBoolean('easy'),
      medium: interaction.options.getBoolean('medium'),
      hard: interaction.options.getBoolean('hard'),
    });
    if (!result.ok) return fail(interaction, result.error);
    if (!result.touched) {
      return respond(interaction, `目前難度池：${formatPool(current.difficultyPool)}\n${MSG.poolUnchangedHint}`, true);
    }
    const { settings, warning } = save(ctx, guildId, { difficultyPool: result.pool }, true);
    await respond(
      interaction,
      `✅ 難度池已更新：${formatPool(result.pool)}。${MSG.poolNote}\n${nextRotationText(ctx, guildId, settings.rotateHour)}${warning}`,
      false,
    );
  },

  async 'rotate-hour'(ctx, interaction, guildId) {
    const result = validateRotateHour(interaction.options.getInteger('hour', true));
    if (!result.ok) return fail(interaction, result.error);
    const { warning } = save(ctx, guildId, { rotateHour: result.hour }, true);
    await respond(
      interaction,
      `✅ 輪替時間已改為每天 ${formatHour(result.hour)}（台北時間）。目前這一題不會被中斷或重發，` +
        `新的時間從下一次換題開始，${nextRotationText(ctx, guildId, result.hour)}。${warning}`,
      false,
    );
  },

  async channel(ctx, interaction, guildId) {
    const channel = interaction.options.getChannel('channel', true);
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      return fail(interaction, MSG.channelNotText);
    }
    const me = interaction.guild?.members.me ?? (await interaction.guild?.members.fetchMe());
    if (!me || !('permissionsFor' in channel)) return fail(interaction, MSG.channelUnreadable);
    const missing = missingChannelPermissions(channel.permissionsFor(me));
    if (missing.length > 0) {
      return fail(interaction, `我在 <#${channel.id}> 缺少以下權限：${missing.join('、')}。請調整頻道權限後再試一次。`);
    }
    const { settings, warning } = save(ctx, guildId, { channelId: channel.id }, true);
    await respond(
      interaction,
      `✅ 每日題目頻道已設為 <#${channel.id}>。${MSG.channelNote}\n${nextRotationText(ctx, guildId, settings.rotateHour)}${warning}`,
      false,
    );
  },

  async role(ctx, interaction, guildId) {
    const role = interaction.options.getRole('role');
    if (role && role.id === guildId) return fail(interaction, MSG.roleEveryone);
    save(ctx, guildId, { mentionRoleId: role ? role.id : null }, false);
    await respond(interaction, role ? `提及身分組已設為 <@&${role.id}>。` : '已清除提及身分組。', false);
  },

  async enable(ctx, interaction, guildId) {
    const { settings, warning } = save(ctx, guildId, { enabled: true }, true);
    const tail = settings.channelId
      ? `${MSG.enableNote}\n${nextRotationText(ctx, guildId, settings.rotateHour)}`
      : MSG.noChannelWarn;
    await respond(interaction, `✅ 每日題目已啟用。${tail}${warning}`, false);
  },

  async disable(ctx, interaction, guildId) {
    const { warning } = save(ctx, guildId, { enabled: false }, true);
    await respond(interaction, `每日題目已停用。${warning}`, false);
  },
};

export const command = defineCommand({
  data: new SlashCommandBuilder()
    .setName('settings')
    .setDescription('管理每日 LeetCode 題目的設定')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('show').setDescription('顯示目前設定'))
    .addSubcommand((s) =>
      s
        .setName('pool')
        .setDescription('調整每日題目的難度池（不填任何選項則顯示目前難度池）')
        .addBooleanOption((o) => o.setName('easy').setDescription('true 加入、false 移除簡單題'))
        .addBooleanOption((o) => o.setName('medium').setDescription('true 加入、false 移除中等題'))
        .addBooleanOption((o) => o.setName('hard').setDescription('true 加入、false 移除困難題')),
    )
    .addSubcommand((s) =>
      s
        .setName('rotate-hour')
        .setDescription('設定每日輪替的小時（台北時間 UTC+8）')
        .addIntegerOption((o) =>
          o.setName('hour').setDescription('0 到 23').setMinValue(0).setMaxValue(23).setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('channel')
        .setDescription('設定發送每日題目的頻道')
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('文字頻道或公告頻道')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('role')
        .setDescription('設定每日題目要提及的身分組（不填則清除）')
        .addRoleOption((o) => o.setName('role').setDescription('要提及的身分組')),
    )
    .addSubcommand((s) => s.setName('enable').setDescription('啟用每日題目'))
    .addSubcommand((s) => s.setName('disable').setDescription('停用每日題目')),

  async execute(ctx, interaction) {
    try {
      if (!interaction.guildId) return await fail(interaction, MSG.guildOnly);
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        return await fail(interaction, MSG.noPermission);
      }
      const handler = handlers[interaction.options.getSubcommand()];
      if (!handler) return await fail(interaction, MSG.internalError);
      await handler(ctx, interaction, interaction.guildId);
    } catch (err) {
      console.error('[settings] command failed', err);
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ content: MSG.internalError, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
        } else {
          await fail(interaction, MSG.internalError);
        }
      } catch (replyErr) {
        console.error('[settings] failed to report error', replyErr);
      }
    }
  },
});

export default command;
