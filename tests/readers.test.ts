import assert from 'node:assert/strict';
import test from 'node:test';
import { joinPair, packRows, within } from '../src/store/local-models.js';

test('packed rows hold every pair once and never overflow', () => {
  const samples = [
    [],
    [512],
    [512, 1],
    Array.from({ length: 200 }, (_, i) => 1 + ((i * 7919) % 512)),
    new Array<number>(40).fill(3)
  ];
  for (const lengths of samples) {
    const rows = packRows(lengths, Infinity);
    assert.deepEqual(
      rows.flat().sort((a, b) => a - b),
      lengths.map((_, i) => i)
    );
    for (const row of rows) {
      assert.ok(row.length <= 8);
      assert.ok(row.reduce((sum, n) => sum + lengths[n]!, 0) <= 512);
    }
  }
  assert.equal(packRows([200, 300, 212, 312], 9).length, 2, 'long and short pairs share a row');
});

test('with little room, the first pairs go in and the last ones stay out', () => {
  const lengths = Array.from({ length: 300 }, (_, i) => 40 + ((i * 7919) % 470));
  for (const limit of [1, 8, 48]) {
    const rows = packRows(lengths, limit);
    const taken = rows.flat().sort((a, b) => a - b);
    assert.deepEqual(
      taken,
      taken.map((_, i) => i),
      'no pair is left out before one that is taken'
    );
    assert.ok(rows.length <= limit && taken.length < lengths.length);
    const used = taken.reduce((sum, n) => sum + lengths[n]!, 0);
    assert.ok(used > 0.75 * limit * 512 || limit === 1, `rows are ${used / limit} tokens full`);
  }
});

test('a pair always fits, and a long query leaves room for the passage', () => {
  const marks = { start: 1, end: 2, pad: 0 };
  const tokens = (n: number, value: number) => new Uint16Array(n).fill(value);
  assert.deepEqual(joinPair(tokens(2, 7), tokens(3, 8), marks), [1, 7, 7, 2, 8, 8, 8, 2]);
  const both = joinPair(tokens(900, 7), tokens(900, 8), marks);
  assert.equal(both.length, 512);
  assert.ok(both.filter((t) => t === 8).length >= 254);
  assert.equal(joinPair(tokens(10, 7), tokens(900, 8), marks).length, 512);
});

test('a graphics card that does not answer cannot hold a recall', async () => {
  await assert.rejects(within(new Promise(() => undefined), 20), /No answer after 20 ms/);
  assert.equal(await within(Promise.resolve(3), 20), 3);
});
