import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/store/index.ts';

type Store = ReturnType<typeof createStore>;
async function using(run: (s: Store) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'current-truth-'));
  const s = createStore(join(dir, 'm.sqlite'));
  try {
    await run(s);
  } finally {
    s.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const add = (s: Store, title: string, body: string, supersedes: string | null = null) =>
  s.write({ kind: 'fact', scope: 'tests', title, body, source: 'test', supersedes }).id;
const recall = async (s: Store, task: string, extra: object = {}) =>
  (
    await s.recallMeta({
      task,
      entryScope: 'tests',
      strategy: 'meta',
      maxHops: 0,
      budgetBytes: 100_000,
      ...extra
    })
  ).hits;

test('old wording leads to the entry at the end of the replacement chain', () =>
  using(async (s) => {
    for (let i = 0; i < 20; i++) add(s, `unrelated ${i}`, `filler text number ${i}`);
    const first = add(s, 'walrus harbor plan', 'The walrus uses the harbor.');
    assert.equal((await recall(s, 'walrus harbor'))[0]!.entry.id, first, 'control');
    const second = add(s, 'marine mammal site', 'It moved to the bay.', first);
    const third = add(s, 'animal location', 'It moved to the reef.', second);
    const ids = (await recall(s, 'walrus harbor')).map((h) => h.entry.id);
    assert.equal(ids[0], third);
    assert.match((await recall(s, 'walrus harbor'))[0]!.why, /replaced-text/);
    for (const strategy of ['lexical', 'fusion', 'concept', 'information'])
      assert.equal((await recall(s, 'walrus harbor', { strategy }))[0]!.entry.id, third, strategy);
    assert.ok(!ids.includes(first) && !ids.includes(second));
    const history = await recall(s, 'walrus harbor', { includeSuperseded: true });
    assert.ok(history.some((h) => h.entry.id === first));
  }));

test('a direct match ranks above an entry that only inherits the same words', () =>
  using(async (s) => {
    for (let i = 0; i < 20; i++) add(s, `unrelated ${i}`, `filler text number ${i}`);
    const direct = add(s, 'walrus harbor plan', 'The walrus uses the harbor.');
    const old = add(s, 'walrus harbor plan', 'The walrus uses the harbor.');
    const current = add(s, 'animal location', 'It moved to the reef.', old);
    const ids = (await recall(s, 'walrus harbor')).map((h) => h.entry.id);
    assert.deepEqual(ids.slice(0, 2), [direct, current]);
  }));

test('memory_relate with supersedes hides the target, once, and refuses a cycle', () =>
  using(async (s) => {
    const old = add(s, 'old walrus', 'old');
    const now = add(s, 'new walrus', 'new');
    const other = add(s, 'other walrus', 'other');
    s.relate(now, old, 'refers_to');
    assert.equal(s.get(old)!.supersededBy, null, 'other link kinds do not hide');
    const edge = s.relate(now, old, 'supersedes');
    assert.equal(s.get(old)!.supersededBy, now);
    const { updatedAt } = s.get(old)!;
    assert.deepEqual(s.relate(now, old, 'supersedes'), edge);
    s.relate(other, old, 'supersedes');
    assert.equal(s.get(old)!.supersededBy, now, 'the first replacement stays');
    assert.equal(s.get(old)!.updatedAt, updatedAt);
    assert.throws(() => s.relate(old, now, 'supersedes'), /already replaces/);
    assert.throws(() => s.relate(now, now, 'supersedes'), /already replaces/);
    assert.equal(s.get(now)!.supersededBy, null);
  }));

test('a link made before the fix is repaired when it is made again', () =>
  using(async (s) => {
    const old = add(s, 'old walrus', 'old');
    const now = add(s, 'new walrus', 'new');
    s.upsertEdge({
      fromId: now,
      toId: old,
      kind: 'supersedes',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    assert.equal(s.get(old)!.supersededBy, null, 'control');
    s.relate(now, old, 'supersedes');
    assert.equal(s.get(old)!.supersededBy, now);
    assert.equal(s.allEdges().length, 1);
  }));

test('one long title and source from the queue app does not stop recall', () =>
  using(async (s) => {
    const id = add(s, 'walrus', 'harbor walrus');
    const e = s.get(id)!;
    const long = { ...e, id: 'queue_' + '1'.padStart(32, '0'), source: 's'.repeat(2000) };
    s.upsertEntry({ ...long, title: `Task disregarded: ${'x'.repeat(1024)}` });
    assert.ok((await recall(s, 'walrus')).some((h) => h.entry.id === id));
    assert.equal(s.allEntries().length, 2);
    assert.throws(() => add(s, 'x'.repeat(301), 'b'), 'writes keep the short limit');
  }));

test('an identifier with one direct match keeps the exact route', () =>
  using(async (s) => {
    const direct = add(s, 'part jx-4412', 'The part.');
    for (let i = 0; i < 8; i++) add(s, `current ${i}`, 'text', add(s, `was jx-4412 ${i}`, 'text'));
    const hits = await recall(s, 'jx-4412');
    assert.equal(hits[0]!.entry.id, direct);
    assert.ok(hits.every((h) => /^fts5/.test(h.why) && !/concept|hdc/.test(h.why)));
  }));

test('a broken chain, an unreadable row and a task event are handled', () =>
  using(async (s) => {
    const now = add(s, 'new walrus', 'new');
    const old = s.get(add(s, 'old giraffe', 'old'))!;
    const lost = 'mem_' + '0'.repeat(26);
    s.upsertEntry({ ...old, supersededBy: lost, updatedAt: '2999-01-01T00:00:00.000Z' });
    assert.deepEqual(await recall(s, 'giraffe'), []);
    s.relate(now, old.id, 'supersedes');
    assert.equal(s.get(old.id)!.supersededBy, now, 'a dead pointer is repaired');
    assert.equal((await recall(s, 'giraffe'))[0]!.entry.id, now);

    const db = (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db;
    const bad = add(s, 'bad walrus', 'bad');
    db.prepare('UPDATE entries SET title = ? WHERE id = ?').run('x'.repeat(5000), bad);
    assert.ok((await recall(s, 'walrus')).some((h) => h.entry.id === now));
    assert.throws(() => s.allEntries(), 'an export does not lose the row silently');
    db.prepare('UPDATE entries SET title = ?, scope = ? WHERE id = ?').run(
      'task',
      'operator/queue',
      bad
    );
    assert.throws(() => s.relate(now, bad, 'supersedes'), /task event/);
  }));

test('relate waits for another writer', () =>
  using(async (s) => {
    const a = add(s, 'a', 'a');
    const b = add(s, 'b', 'b');
    const db = (s as unknown as { db: { name: string; pragma(q: string, o: object): unknown } }).db;
    assert.ok(Number(db.pragma('busy_timeout', { simple: true })) >= 1000, 'control');
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const D=require('better-sqlite3');const d=new D(process.argv[1]);d.exec('BEGIN IMMEDIATE');process.stdout.write('held');setTimeout(()=>{d.exec('COMMIT');d.close()},600)`,
        db.name
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    const done = once(holder, 'exit');
    await once(holder.stdout, 'data');
    const start = performance.now();
    s.relate(a, b, 'refers_to');
    assert.ok(performance.now() - start > 200, 'it waited');
    await done;
  }));
