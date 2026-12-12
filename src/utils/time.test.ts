import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTaipei, getRotationWindow, nextRotationAt } from './time.js';

const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

test('window containing 2026-12-11 19:21 Taipei with rotateHour 8 starts at 08:00 that day', () => {
  const w = getRotationWindow(at('2026-12-11T19:21:00+08:00'), 8);
  assert.equal(w.dayKey, '2026-12-11');
  assert.equal(w.start, at('2026-12-11T08:00:00+08:00'));
  assert.equal(w.end, at('2026-12-12T08:00:00+08:00'));
});

test('07:59 Taipei still belongs to the previous day window', () => {
  const w = getRotationWindow(at('2026-12-11T07:59:59+08:00'), 8);
  assert.equal(w.dayKey, '2026-12-10');
});

test('exactly 08:00 Taipei starts a new window', () => {
  const w = getRotationWindow(at('2026-12-11T08:00:00+08:00'), 8);
  assert.equal(w.dayKey, '2026-12-11');
  assert.equal(w.start, at('2026-12-11T08:00:00+08:00'));
});

test('rotateHour 0 follows the Taipei calendar day', () => {
  const w = getRotationWindow(at('2026-12-11T00:00:00+08:00'), 0);
  assert.equal(w.dayKey, '2026-12-11');
  assert.equal(getRotationWindow(at('2026-12-10T23:59:59+08:00'), 0).dayKey, '2026-12-10');
});

test('rotateHour 23 crosses the date line correctly', () => {
  const w = getRotationWindow(at('2026-12-11T22:00:00+08:00'), 23);
  assert.equal(w.dayKey, '2026-12-10');
  assert.equal(w.end, at('2026-12-11T23:00:00+08:00'));
});

test('nextRotationAt is strictly after now', () => {
  const now = at('2026-12-11T08:00:00+08:00');
  assert.equal(nextRotationAt(now, 8), at('2026-12-12T08:00:00+08:00'));
});

test('invalid rotateHour throws', () => {
  assert.throws(() => getRotationWindow(0, 24), RangeError);
  assert.throws(() => getRotationWindow(0, 1.5), RangeError);
});

test('formatTaipei', () => {
  assert.equal(formatTaipei(at('2026-12-11T08:00:00+08:00')), '2026-12-11 08:00');
});
