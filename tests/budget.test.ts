import { test } from 'node:test';
import assert from 'node:assert';
import { newRound, spend, admitTurn, DEFAULT_LIMITS } from '../src/budget.ts';

test('a round stops at its turn ceiling and at its depth ceiling', () => {
  let r = newRound();
  for (let i = 0; i < 12; i++) r = spend(r, 1);
  assert.equal(admitTurn(r, 0).allow, false);
  assert.match(admitTurn(r, 0).reason!, /round turn budget/);
  const deep = spend(spend(newRound(), 1), 2);
  assert.equal(admitTurn(deep, 0).allow, false);
  assert.match(admitTurn(deep, 0).reason!, /cascade depth/);
});

test('it warns before it stops, and the daily ceiling stops too', () => {
  let r = newRound();
  for (let i = 0; i < 10; i++) r = spend(r, 1);
  assert.deepEqual(admitTurn(r, 0), { allow: true, warn: true });
  assert.equal(admitTurn(newRound(), 200).allow, false);
  assert.match(admitTurn(newRound(), 200).reason!, /daily turn budget/);
});

test('a fresh round admits without warning', () => {
  assert.deepEqual(admitTurn(newRound(), 0), { allow: true, warn: false });
});

test('the defaults are the ones the spec fixes', () => {
  assert.deepEqual(DEFAULT_LIMITS, { maxRoundTurns: 12, maxDepth: 2, maxDailyTurns: 200 });
});

test('spend records the deepest point reached, not the latest', () => {
  const r = spend(spend(newRound(), 2), 1);
  assert.equal(r.depth, 2);
  assert.equal(r.turns, 2);
});

test('spend does not mutate the round it is given', () => {
  const first = newRound();
  spend(first, 1);
  assert.deepEqual(first, { turns: 0, depth: 0 });
});

test('custom limits override the defaults', () => {
  const limits = { maxRoundTurns: 1, maxDepth: 9, maxDailyTurns: 9 };
  assert.equal(admitTurn(spend(newRound(), 1), 0, limits).allow, false);
});
