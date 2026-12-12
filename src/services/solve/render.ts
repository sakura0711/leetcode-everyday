// Pure view-model for the /status embed (no discord.js import, so it is trivially testable).
// Discord limits respected: field value <= 1024, title <= 256, description <= 4096, footer <= 2048, total <= 6000.

import { formatTaipei } from '../../utils/time.js';
import type { DailyProblem } from '../../types.js';
import type { SolveEntry } from './types.js';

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

/** Join lines with "\n"; when they exceed `max`, keep as many leading lines as fit plus an "and N more" line. */
export function fitLines(lines: readonly string[], max: number = FIELD_VALUE_MAX): string {
  const all = lines.join('\n');
  if (all.length <= max) return all;
  for (let keep = lines.length - 1; keep >= 0; keep--) {
    const text = [...lines.slice(0, keep), TEXT.more(lines.length - keep)].join('\n');
    if (text.length <= max) return text;
  }
  return TEXT.more(lines.length).slice(0, max);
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
