import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DailyProblem } from '../../types.js';
import { formatTaipei } from '../../utils/time.js';
import { buildStatusView, FIELD_VALUE_MAX, fitLines, TEXT } from './render.js';
import type { SolveEntry } from './types.js';

const WS = 1_765_411_200; // 2025-12-11 00:00 UTC = 08:00 Taipei
const problem: DailyProblem = {
  guildId: 'g', dayKey: '2025-12-11', windowStart: WS, windowEnd: WS + 86_400, titleSlug: 'two-sum',
  frontendId: '1', title: 'Two Sum', difficulty: 'EASY', url: 'https://leetcode.com/problems/two-sum/', messageId: null,
};
const entry = (id: string, state: SolveEntry['state'], extra: Partial<SolveEntry> = {}): SolveEntry => ({
  discordUserId: id, leetcodeUsername: `lc_${id}`, state, ...extra,
});

describe('buildStatusView', () => {
  it('shows problem number, title and link', () => {
    const v = buildStatusView(problem, []);
    assert.match(v.description, /\[1\. Two Sum\]\(https:\/\/leetcode\.com\/problems\/two-sum\/\)/);
    assert.equal(v.url, problem.url);
  });
  it('groups users, solved sorted earliest first with Taipei time', () => {
    const v = buildStatusView(problem, [
      entry('2', 'solved', { solvedAt: WS + 7200 }),
      entry('3', 'not_solved'),
      entry('1', 'solved', { solvedAt: WS + 60 }),
      entry('4', 'unknown', { reason: 'boom' }),
    ]);
    assert.equal(v.fields.length, 3);
    const [solved, notSolved, unknown] = v.fields;
    assert.match(solved!.name, /\(2\)/);
    assert.equal(solved!.value, `<@1> · ${formatTaipei(WS + 60)}\n<@2> · ${formatTaipei(WS + 7200)}`);
    assert.equal(notSolved!.value, '<@3>');
    assert.match(unknown!.value, /<@4> \(`lc_4`\) boom/);
    assert.equal(v.footer, TEXT.footerLinked(4, 2));
  });
  it('omits empty groups and hints at /link when nobody is linked', () => {
    const v = buildStatusView(problem, []);
    assert.deepEqual(v.fields, []);
    assert.match(v.footer, /\/link/);
  });
});

describe('embed truncation', () => {
  it('fitLines keeps everything when it fits', () => {
    assert.equal(fitLines(['a', 'b']), 'a\nb');
  });
  it('fitLines truncates with an "and N more" line and stays within the limit', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}-${'x'.repeat(30)}`);
    const out = fitLines(lines, 200);
    assert.ok(out.length <= 200);
    const parts = out.split('\n');
    const kept = parts.length - 1;
    assert.equal(parts.at(-1), TEXT.more(100 - kept));
    assert.ok(kept > 0 && kept < 100);
  });
  it('a huge guild stays inside Discord embed limits', () => {
    const users: SolveEntry[] = [];
    for (let i = 0; i < 300; i++) {
      const id = String(100000000000000000n + BigInt(i));
      users.push(entry(id, 'solved', { solvedAt: WS + i }));
      users.push(entry(id + '1', 'not_solved'));
      users.push(entry(id + '2', 'unknown', { reason: 'r'.repeat(80) }));
    }
    const v = buildStatusView(problem, users);
    assert.equal(v.fields.length, 3);
    for (const f of v.fields) {
      assert.ok(f.value.length <= FIELD_VALUE_MAX, `${f.name} length ${f.value.length}`);
      assert.match(f.value, /…以及其他 \d+ 人$/);
    }
    const total = v.title.length + v.description.length + v.footer.length + v.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000);
    assert.ok(v.description.length <= 4096 && v.footer.length <= 2048);
  });
});
