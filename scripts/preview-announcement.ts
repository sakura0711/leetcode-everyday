// Prints the Discord payloads of the daily announcement for sample problems, so they can be eyeballed.
// Run: npx tsx scripts/preview-announcement.ts
import { buildAnnouncement, buildExtraAnnouncement, buildRetiredMessage, messageUrl } from '../src/services/daily/embed.js';
import type { DailyProblem } from '../src/types.js';

const GUILD = '111111111111111111';
const CHANNEL = '222222222222222222';
const ROLE = '333333333333333333';

const base = {
  guildId: GUILD,
  dayKey: '2026-12-11',
  windowStart: Math.floor(Date.parse('2026-12-11T08:00:00+08:00') / 1000),
  windowEnd: Math.floor(Date.parse('2026-12-12T08:00:00+08:00') / 1000),
} as const;

const oldProblem: DailyProblem = {
  ...base,
  titleSlug: 'two-furthest-houses-with-different-colors',
  frontendId: '2078',
  title: 'Two Furthest Houses With Different Colors',
  difficulty: 'EASY',
  url: 'https://leetcode.com/problems/two-furthest-houses-with-different-colors/',
  messageId: '444444444444444441',
};
const newProblem: DailyProblem = {
  ...base,
  titleSlug: 'minimum-xor-sum-of-two-arrays',
  frontendId: '1879',
  title: 'Minimum XOR Sum of Two Arrays',
  difficulty: 'HARD',
  url: 'https://leetcode.com/problems/minimum-xor-sum-of-two-arrays/',
  messageId: '444444444444444442',
};

const show = (title: string, payload: unknown): void => {
  console.log(`\n=== ${title} ===`);
  console.log(JSON.stringify(payload, (_k, v) => (v && typeof v.toJSON === 'function' ? v.toJSON() : v), 2));
};

show('1. Normal announcement (role configured)', buildAnnouncement(oldProblem, ROLE));
show('2. Forced replacement: new message (no role ping)', buildAnnouncement(newProblem, ROLE, {
  problem: oldProblem,
  messageUrl: messageUrl(GUILD, CHANNEL, oldProblem.messageId!),
}));
show('3. Forced replacement: old message edit (retired)', buildRetiredMessage(oldProblem, newProblem, messageUrl(GUILD, CHANNEL, newProblem.messageId!)));
show('4. Extra problem (/daily add)', buildExtraAnnouncement(newProblem, 1));
