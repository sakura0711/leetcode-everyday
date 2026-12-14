// Pure view-model for the /status embed (no discord.js import, so it is trivially testable).
// Discord limits respected: field value <= 1024, title <= 256, description <= 4096, footer <= 2048, at most
// 10 embeds and 6000 characters per message.
// Two layouts: buildStatusView (one embed, used when the day has no extra problems) and buildProgressViews
// (one quiet embed per problem, styled like the announcements, used when there are extras).

import { formatTaipei } from '../../utils/time.js';
import type { DailyProblem } from '../../types.js';
import type { ProblemProgress, SolveEntry } from './types.js';

export const TEXT = {
  title: '今日 LeetCode 題目',
  solved: '✅ 已完成',
  notSolved: '⏳ 尚未完成',
  unknown: '❓ 無法確認',
  deadline: '截止',
  difficulty: { EASY: '簡單', MEDIUM: '中等', HARD: '困難' },
  footerLinked: (n: number, solved: number) => `已綁定 ${n} 人，已完成 ${solved} 人`,
  footerNobody: '目前沒有人綁定帳號，使用 /link 綁定你的 LeetCode 帳號',
  more: (n: number) => `…以及其他 ${n} 人`,
  mainLabel: '今日題目',
  extraLabel: (n: number) => `加題 ${n}`,
  quietSolved: '已完成',
  quietNotSolved: '尚未完成',
  quietUnknown: '無法確認',
  overflowTitle: '其他加題',
  overflowSolved: (solved: number, total: number) => `已完成 ${solved}/${total}`,
  moreProblems: (n: number) => `…以及其他 ${n} 題`,
} as const;

export const FIELD_VALUE_MAX = 1024;
const TITLE_MAX = 256;

export interface StatusField {
  name: string;
  value: string;
}

export interface StatusView {
  title: string;
  url: string;
  description: string;
  fields: StatusField[];
  footer: string;
}

/** Join items with `separator`; when they exceed `max`, keep as many leading items as fit plus an "and N more" item. */
export function fitLines(
  lines: readonly string[],
  max: number = FIELD_VALUE_MAX,
  separator = '\n',
  more: (n: number) => string = TEXT.more,
): string {
  const all = lines.join(separator);
  if (all.length <= max) return all;
  for (let keep = lines.length - 1; keep >= 0; keep--) {
    const text = [...lines.slice(0, keep), more(lines.length - keep)].join(separator);
    if (text.length <= max) return text;
  }
  return more(lines.length).slice(0, max);
}

const mention = (id: string): string => `<@${id}>`;

export function buildStatusView(problem: DailyProblem, users: readonly SolveEntry[]): StatusView {
  const solved = users
    .filter((u) => u.state === 'solved')
    .sort((a, b) => (a.solvedAt ?? 0) - (b.solvedAt ?? 0));
  const notSolved = users.filter((u) => u.state === 'not_solved');
  const unknown = users.filter((u) => u.state === 'unknown');

  const fields: StatusField[] = [];
  if (solved.length > 0) {
    fields.push({
      name: `${TEXT.solved} (${solved.length})`,
      value: fitLines(solved.map((u) => `${mention(u.discordUserId)} · ${formatTaipei(u.solvedAt ?? 0)}`)),
    });
  }
  if (notSolved.length > 0) {
    fields.push({
      name: `${TEXT.notSolved} (${notSolved.length})`,
      value: fitLines(notSolved.map((u) => mention(u.discordUserId))),
    });
  }
  if (unknown.length > 0) {
    fields.push({
      name: `${TEXT.unknown} (${unknown.length})`,
      value: fitLines(unknown.map((u) => `${mention(u.discordUserId)} (\`${u.leetcodeUsername}\`) ${u.reason ?? ''}`.trimEnd())),
    });
  }

  return {
    title: `${TEXT.title}`.slice(0, TITLE_MAX),
    url: problem.url,
    description:
      `[${problem.frontendId}. ${problem.title}](${problem.url})\n` +
      `${TEXT.difficulty[problem.difficulty]} · ${TEXT.deadline} ${formatTaipei(problem.windowEnd)}`,
    fields,
    footer: users.length === 0 ? TEXT.footerNobody : TEXT.footerLinked(users.length, solved.length),
  };
}

export const MAX_EMBEDS = 10;
/** Below Discord's 6000 per message, leaving some slack. */
export const MESSAGE_BUDGET = 5800;
const COMPACT_TITLE_MAX = 100;

export interface ProgressView {
  title: string;
  /** Absent on the overflow summary. */
  url?: string;
  /** Picks the embed color. Absent on the overflow summary. */
  difficulty?: DailyProblem['difficulty'];
  description: string;
  footer?: string;
}

interface Group {
  head: string;
  items: string[];
  separator: string;
}

/** Share `budget` characters between the groups: short groups take what they need, long ones split the rest. */
function fitGroups(groups: readonly Group[], budget: number): string[] {
  const full = groups.map((g) => g.head + g.items.join(g.separator));
  const out = [...full];
  let remaining = budget - Math.max(0, groups.length - 1); // newlines between groups
  const shortestFirst = groups.map((_, i) => i).sort((a, b) => full[a]!.length - full[b]!.length);
  shortestFirst.forEach((i, done) => {
    const share = Math.floor(remaining / (groups.length - done));
    const g = groups[i]!;
    if (full[i]!.length > share) out[i] = g.head + fitLines(g.items, Math.max(0, share - g.head.length), g.separator);
    remaining -= out[i]!.length;
  });
  return out;
}

/** Month-day and time: the window spans two calendar dates, the year is noise. */
const shortTaipei = (sec: number): string => formatTaipei(sec).slice(5);

function compactView(label: string, progress: ProblemProgress, main: boolean, budget: number, footer?: string): ProgressView {
  const { problem, users } = progress;
  const title = `${label} · #${problem.frontendId} ${problem.title}`.slice(0, COMPACT_TITLE_MAX);
  let first: string = TEXT.difficulty[problem.difficulty];
  if (main) first += ` · ${TEXT.deadline} ${formatTaipei(problem.windowEnd)}`;

  const solved = users.filter((u) => u.state === 'solved').sort((a, b) => (a.solvedAt ?? 0) - (b.solvedAt ?? 0));
  const notSolved = users.filter((u) => u.state === 'not_solved');
  const unknown = users.filter((u) => u.state === 'unknown');
  const groups: Group[] = [];
  if (solved.length > 0) {
    groups.push({
      head: `${TEXT.quietSolved} (${solved.length})：`,
      items: solved.map((u) => `${mention(u.discordUserId)} ${shortTaipei(u.solvedAt ?? 0)}`),
      separator: '、',
    });
  }
  if (notSolved.length > 0) {
    groups.push({
      head: `${TEXT.quietNotSolved} (${notSolved.length})：`,
      items: notSolved.map((u) => mention(u.discordUserId)),
      separator: ' ',
    });
  }
  if (unknown.length > 0) {
    // Reasons are about the account, not the problem, so they are spelled out once (on the main problem).
    groups.push({
      head: `${TEXT.quietUnknown} (${unknown.length})：${main ? '\n' : ''}`,
      items: unknown.map((u) =>
        main ? `${mention(u.discordUserId)} (\`${u.leetcodeUsername}\`) ${u.reason ?? ''}`.trimEnd() : mention(u.discordUserId),
      ),
      separator: main ? '\n' : ' ',
    });
  }

  const room = budget - title.length - (footer?.length ?? 0) - first.length - 1;
  return {
    title,
    url: problem.url,
    difficulty: problem.difficulty,
    description: [first, ...fitGroups(groups, room)].join('\n'),
    ...(footer ? { footer } : {}),
  };
}

/** One view per problem, main first. More than 10 problems: the tail is summarised in the 10th view. */
export function buildProgressViews(
  problem: DailyProblem,
  users: readonly SolveEntry[],
  extras: readonly ProblemProgress[],
): ProgressView[] {
  const all: ProblemProgress[] = [{ problem, users: [...users] }, ...extras];
  const shown = all.length > MAX_EMBEDS ? MAX_EMBEDS - 1 : all.length;
  const embeds = Math.min(all.length, MAX_EMBEDS);
  const budget = Math.min(4096, Math.floor(MESSAGE_BUDGET / embeds));
  const footer = users.length === 0 ? TEXT.footerNobody : `已綁定 ${users.length} 人`;

  const views = all
    .slice(0, shown)
    .map((p, i) =>
      compactView(i === 0 ? TEXT.mainLabel : TEXT.extraLabel(i), p, i === 0, budget, i === embeds - 1 ? footer : undefined),
    );
  if (all.length > shown) {
    const lines = all.slice(shown).map((p, i) => {
      const solved = p.users.filter((u) => u.state === 'solved').length;
      return (
        `${TEXT.extraLabel(shown + i)} · [#${p.problem.frontendId} ${p.problem.title}](${p.problem.url}) · ` +
        TEXT.overflowSolved(solved, p.users.length)
      );
    });
    views.push({
      title: TEXT.overflowTitle,
      description: fitLines(lines, budget - TEXT.overflowTitle.length - footer.length, '\n', TEXT.moreProblems),
      footer,
    });
  }
  return views;
}
