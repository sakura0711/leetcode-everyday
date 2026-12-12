import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AcSubmission } from '../../types.js';
import { classify, REASON_HISTORY_TOO_SHORT, REASON_NO_VISIBLE_AC } from './classify.js';
import { mapLimit } from './concurrency.js';
import { isValidLeetCodeUsername } from './username.js';

const WS = 1_000_000;
const WE = WS + 86_400;
const problem = { titleSlug: 'two-sum', windowStart: WS, windowEnd: WE };
const sub = (titleSlug: string, timestamp: number): AcSubmission => ({ id: `${titleSlug}-${timestamp}`, title: titleSlug, titleSlug, timestamp });
/** n filler submissions of other problems, all strictly before the window. */
const fillerBefore = (n: number): AcSubmission[] => Array.from({ length: n }, (_, i) => sub('other', WS - 10 - i));

describe('classify', () => {
  it('solved inside the window', () => {
    assert.deepEqual(classify([sub('two-sum', WS + 100), sub('x', WS - 5)], problem), { state: 'solved', solvedAt: WS + 100 });
  });
  it('window start is inclusive, end is exclusive', () => {
    assert.equal(classify([sub('two-sum', WS), sub('o', WS - 1)], problem).state, 'solved');
    assert.equal(classify([sub('two-sum', WE), sub('o', WS - 1)], problem).state, 'not_solved');
    assert.equal(classify([sub('two-sum', WE - 1), sub('o', WS - 1)], problem).state, 'solved');
  });
  it('earliest in-window submission wins', () => {
    const r = classify([sub('two-sum', WS + 500), sub('two-sum', WS + 50), sub('o', WS - 1)], problem);
    assert.deepEqual(r, { state: 'solved', solvedAt: WS + 50 });
  });
  it('solved before the window start is not solved (history reaches back)', () => {
    assert.deepEqual(classify([sub('two-sum', WS - 1), sub('o', WS - 2)], problem), { state: 'not_solved' });
  });
  it('solved after the window end does not count', () => {
    assert.deepEqual(classify([sub('two-sum', WE + 10), sub('o', WS - 2)], problem), { state: 'not_solved' });
  });
  it('same problem solved only yesterday is not solved', () => {
    assert.deepEqual(classify([sub('x', WS + 10), sub('two-sum', WS - 3600)], problem), { state: 'not_solved' });
  });
  it('other problems inside the window do not count', () => {
    assert.deepEqual(classify([sub('other', WS + 10), sub('o', WS - 1)], problem), { state: 'not_solved' });
  });
  it('history too short: oldest returned submission is newer than windowStart -> unknown', () => {
    const r = classify([sub('other', WS + 200), sub('other', WS + 100)], problem);
    assert.deepEqual(r, { state: 'unknown', reason: REASON_HISTORY_TOO_SHORT });
  });
  it('oldest exactly at windowStart and list not full -> not_solved', () => {
    assert.equal(classify([sub('other', WS + 5), sub('other', WS)], problem).state, 'not_solved');
  });
  it('full-size list with nothing older than windowStart -> unknown', () => {
    const full = Array.from({ length: 20 }, (_, i) => sub('other', WS + 100 - i)); // oldest = WS + 81 > WS
    assert.equal(classify(full, problem).state, 'unknown');
    const atEdge = Array.from({ length: 20 }, (_, i) => sub('other', WS + 19 - i)); // oldest == WS exactly
    assert.equal(classify(atEdge, problem).state, 'unknown');
  });
  it('full-size list that reaches before the window -> not_solved', () => {
    const list = [...Array.from({ length: 19 }, (_, i) => sub('other', WS + 100 - i)), sub('other', WS - 1)];
    assert.equal(list.length, 20);
    assert.equal(classify(list, problem).state, 'not_solved');
  });
  it('a match inside the window wins even when history is short', () => {
    assert.equal(classify([sub('two-sum', WS + 5)], problem).state, 'solved');
  });
  it('empty list (private profile or nothing visible) -> unknown, never not_solved', () => {
    assert.deepEqual(classify([], problem), { state: 'unknown', reason: REASON_NO_VISIBLE_AC });
    assert.match(REASON_NO_VISIBLE_AC, /公開/);
  });
  it('respects a custom limit', () => {
    assert.equal(classify(fillerBefore(3), problem, 3).state, 'not_solved'); // reaches before window
    const atStart = [sub('o', WS + 3), sub('o', WS + 2), sub('o', WS)];
    assert.equal(classify(atStart, problem, 3).state, 'unknown'); // full-size, none older than windowStart
    assert.equal(classify(atStart, problem, 5).state, 'not_solved'); // not full-size, oldest == windowStart
  });
});

describe('isValidLeetCodeUsername', () => {
  it('accepts letters, digits, _ and -, 1-40 chars', () => {
    for (const ok of ['a', 'Neal_Wu', 'user-123', 'A'.repeat(40)]) assert.equal(isValidLeetCodeUsername(ok), true, ok);
  });
  it('rejects everything else', () => {
    for (const bad of ['', 'A'.repeat(41), 'has space', 'a/b', 'a.b', '<@123>', '用戶', 'a\nb', '@x']) {
      assert.equal(isValidLeetCodeUsername(bad), false, JSON.stringify(bad));
    }
  });
});

describe('mapLimit', () => {
  it('keeps order, caps concurrency and handles empty input', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return n * 2;
    });
    assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14]);
    assert.equal(peak, 3);
    assert.deepEqual(await mapLimit([], 3, async (x) => x), []);
  });
});
