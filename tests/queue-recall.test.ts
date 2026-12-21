import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool, createToolContext } from '../src/mcp/tools.ts';
import { createStore } from '../src/store/index.ts';
import { outdatedQueueEvents } from '../src/store/queue.ts';

type Store = ReturnType<typeof createStore>;
const T0 = '2026-01-01T00:00:00.000Z';
const at = (minute: number) => new Date(Date.parse(T0) + minute * 60_000).toISOString();
const qid = (n: number) => 'queue_' + n.toString(16).padStart(32, '0');
const event = (taskId: string, n: number, previous: number | null, extra: object = {}) => ({
  schema: 'global-memory-queue/v1',
  taskId,
  eventId: `${taskId}-e${n}`,
  previousEventId: previous === null ? null : `${taskId}-e${previous}`,
  title: `Polish violet lantern ${taskId}`,
  project: 'Synthetic',
  details: 'Violet lantern polish work.',
  status: 'pending',
  scheduledFor: null,
  actor: 'Test',
  source: 'synthetic',
  note: `step ${n}`,
  occurredAt: '2026-01-01T00:00:00Z',
  ...extra
});
const row = (n: number, minute: number, body: unknown) => ({
  id: qid(n),
  body: typeof body === 'string' ? body : JSON.stringify(body),
  created_at: at(minute)
});
type Row = ReturnType<typeof row>;
const hidden = (rows: Row[]) => [...outdatedQueueEvents(rows)].sort();
const put = (s: Store, r: Row, scope = 'operator/queue') => {
  s.upsertEntry({
    id: r.id,
    kind: 'observation',
    scope,
    title: 'Task: violet lantern polish',
    body: r.body,
    source: 'synthetic',
    trust: 0.8,
    tags: [],
    createdAt: r.created_at,
    updatedAt: r.created_at,
    supersededBy: null
  });
  return r.id;
};
const note = (s: Store, title: string, supersedes: string | null = null) =>
  s.write({
    title,
    body: title + ' evidence.',
    scope: 'tests',
    source: 't',
    kind: 'fact',
    supersedes
  }).id;
const ask = { task: 'violet lantern polish', entryScope: 'tests', budgetBytes: 900_000 };
const STRATEGIES = ['meta', 'fusion', 'concept', 'lexical', 'information'] as const;
const recall = async (s: Store, extra: object = {}) =>
  (await s.recallMeta({ ...ask, ...extra })).hits.map((h) => h.entry.id);
const using = async (run: (s: Store) => unknown) => {
  const s = createStore(':memory:');
  try {
    await run(s);
  } finally {
    s.close();
  }
};

test('every recall path returns only the latest event of each task', () =>
  using(async (s) => {
    for (const r of [
      row(1, 1, event('a', 1, null)),
      row(2, 2, event('b', 1, null)),
      row(3, 3, event('a', 2, 1)),
      row(4, 4, event('b', 2, 1)),
      row(5, 5, event('a', 3, 2, { status: 'completed' })),
      row(6, 6, event('c', 1, null))
    ])
      put(s, r);
    const expected = [qid(4), qid(5), qid(6)];
    for (const strategy of STRATEGIES)
      assert.deepEqual((await recall(s, { strategy })).sort(), expected, strategy);
    assert.deepEqual(
      s
        .recall(ask)
        .hits.map((h) => h.entry.id)
        .sort(),
      expected,
      'legacy'
    );
    const brief = await s.recallBrief(ask, 5, 240);
    assert.deepEqual(brief.hits.map((h) => h.id).sort(), expected, 'compact');
  }));

test('history stays stored and reachable, and recall changes no row', () =>
  using(async (s) => {
    for (const n of [1, 2, 3]) put(s, row(n, n, event('a', n, n === 1 ? null : n - 1)));
    const dump = () => JSON.stringify([s.allEntries(), s.allEdges(), s.allFeedback()]);
    const before = dump();
    assert.deepEqual(await recall(s), [qid(3)]);
    s.recall(ask);
    assert.equal(dump(), before);
    const all = [qid(1), qid(2), qid(3)];
    assert.deepEqual((await recall(s, { includeSuperseded: true })).sort(), all);
    assert.deepEqual(
      s
        .search({ query: ask.task })
        .map((h) => h.entry.id)
        .sort(),
      all
    );
    assert.deepEqual(
      s
        .list({ scope: 'operator/queue' })
        .map((e) => e.id)
        .sort(),
      all
    );
    assert.equal(s.get(qid(1))?.id, qid(1));
  }));

test('links decide the order when timestamps tie or run backward', () => {
  const tie = [
    row(9, 5, event('a', 1, null)),
    row(5, 5, event('a', 2, 1)),
    row(1, 5, event('a', 3, 2))
  ];
  assert.deepEqual(hidden(tie), [qid(5), qid(9)]);
  const backward = [
    row(1, 9, event('a', 1, null)),
    row(2, 5, event('a', 2, 1)),
    row(3, 1, event('a', 3, 2))
  ];
  assert.deepEqual(hidden(backward), [qid(1), qid(2)]);
  assert.deepEqual(hidden([...backward].reverse()), [qid(1), qid(2)], 'input order is irrelevant');
});

test('conflicts and missing predecessors stay visible', () => {
  const root = row(1, 1, event('a', 1, null));
  assert.deepEqual(
    hidden([root, row(2, 2, event('a', 2, 1)), row(3, 3, event('a', 3, 1))]),
    [qid(1)],
    'both sides of a fork'
  );
  assert.deepEqual(
    hidden([
      root,
      row(2, 2, event('a', 2, 1)),
      row(3, 3, event('a', 3, 1)),
      row(4, 4, event('a', 4, 3)),
      row(5, 5, event('a', 5, 2))
    ]),
    [qid(1), qid(2)],
    'the losing side of a fork and its successor stay visible'
  );
  assert.deepEqual(hidden([root, row(2, 2, event('a', 3, 2))]), [], 'missing predecessor');
  assert.deepEqual(hidden([root, row(2, 2, event('a', 2, null))]), [], 'second root');
  assert.deepEqual(
    hidden([row(1, 1, event('a', 1, 2)), row(2, 2, event('a', 2, 1))]),
    [],
    'a cycle'
  );
  const other = event('b', 2, null, { previousEventId: 'a-e1' });
  assert.deepEqual(hidden([root, row(2, 2, other)]), [], 'a link into another task');
});

test('an event the app rejects never hides a valid event', () => {
  const root = row(1, 1, event('a', 1, null));
  const next = (extra: object) => event('a', 2, 1, extra);
  assert.deepEqual(hidden([root, row(2, 2, next({}))]), [qid(1)], 'control');
  for (const bad of [
    'not json',
    '[]',
    'null',
    next({ schema: 'global-memory-queue/v2' }),
    next({ status: 'done' }),
    next({ status: 7 }),
    next({ status: 'scheduled' }),
    next({ scheduledFor: '2026-02-01T00:00:00Z' }),
    next({ status: 'scheduled', dueDate: '2026-02-30' }),
    next({ status: 'scheduled', scheduledFor: '2026-02-01 10:00' }),
    next({ title: ' ' }),
    next({ actor: null }),
    next({ note: 'x'.repeat(2001) }),
    next({ eventId: 'a e2' }),
    next({ eventId: '\uFEFFa-e2' }),
    next({ title: '\u0085' }),
    next({ occurredAt: '0001-01-01T00:00:00+01:00' }),
    next({ occurredAt: '9999-12-31T23:59:59-01:00' }),
    JSON.stringify(next({ project: 'DATE' })).replace('"DATE"', '"\\/Date(0)\\/"'),
    next({ occurredAt: '2026-01-01T25:00:00Z' }),
    next({ occurredAt: '2026-01-01T00:00:00' })
  ])
    assert.deepEqual(hidden([root, row(2, 2, bad)]), [], JSON.stringify(bad).slice(0, 80));
});

test('a task with an unreadable event is left alone', () => {
  const rows = [row(1, 1, event('a', 1, null)), row(2, 2, event('a', 2, 1))];
  const other = [row(3, 3, event('b', 1, null)), row(4, 4, event('b', 2, 1))];
  // The app reads a raw line break inside a string. JSON.parse does not.
  const raw = JSON.stringify(event('a', 3, 2)).replace('Synthetic', 'Syn\nthetic');
  assert.deepEqual(hidden([...rows, ...other]), [qid(1), qid(3)], 'control');
  assert.deepEqual(hidden([...rows, ...other, row(5, 5, raw)]), [qid(3)]);
});

test('an uncertain event also protects the event IDs it may have claimed', () => {
  const rows = [row(1, 1, event('a', 1, null)), row(3, 3, event('a', 2, 1))];
  const claim = JSON.stringify({ ...event('b', 1, null), eventId: 'a-e2' });
  const raw = claim.replace('Synthetic', 'Syn\nthetic');
  assert.deepEqual(hidden(rows), [qid(1)], 'control');
  assert.deepEqual(hidden([...rows, row(2, 2, raw)]), []);
  // The app reads every one of these spellings as a-e2.
  for (const id of [
    '\\u0061-e2',
    '\\u  61-e2',
    '\\u61  -e2',
    '\\u 61 -e2',
    '\\u\t\t61-e2',
    '\\u61\0\0-e2',
    'a\\u002de2',
    ' a-e2',
    '\\ta-e2\\n'
  ])
    assert.deepEqual(hidden([...rows, row(2, 2, raw.replace('a-e2', id))]), [], JSON.stringify(id));
  assert.deepEqual(hidden([...rows, row(2, 2, claim.replace('"a-e2"', "'a-e2'"))]), [], 'quotes');
  assert.deepEqual(hidden([...rows, row(9, 9, raw)]), [], 'arrives later');
  assert.deepEqual(hidden([...rows, row(2, 2, claim)]), [], 'a readable claim is a conflict');
  const longer = [...rows, row(4, 4, event('a', 3, 2)), row(5, 5, event('c', 1, null))];
  const other = [...longer, row(6, 6, event('c', 2, 1))];
  assert.deepEqual(hidden(other), [qid(1), qid(3), qid(5)], 'control');
  for (const id of ['a-e1', 'a-e2', 'a-e3'])
    assert.deepEqual(hidden([...other, row(2, 2, raw.replace('a-e2', id))]), [qid(5)], id);
  const two = [row(2, 2, raw), row(7, 7, raw.replace('a-e2', 'c-e2'))];
  assert.deepEqual(hidden([...other, ...two]), [], 'two damaged events');
  assert.deepEqual(hidden([...rows, row(2, 2, 'Handoff: a and a-e2 are done')]), [qid(1)], 'prose');
});

test('JSON that only one reader accepts hides nothing', () => {
  const next = JSON.stringify(event('a', 2, 1));
  const add = (field: string) => next.replace('"note"', field + ',"note"');
  for (const body of [
    add('"extra":' + '['.repeat(120) + ']'.repeat(120)),
    add('"extra":1e999'),
    add('"note":1e999'),
    add('"__type":"x"')
  ])
    assert.deepEqual(
      hidden([row(1, 1, event('a', 1, null)), row(2, 2, body)]),
      [],
      body.slice(-90)
    );
});

test('long inner whitespace stays fast', () => {
  const slow = event('a', 1, null, { note: 'x' + ' '.repeat(63_000) + 'x' });
  const start = performance.now();
  hidden([row(1, 1, slow)]);
  assert.ok(performance.now() - start < 500);
});

test('scheduled events count, and optional fields compare as the app does', () => {
  const root = event('a', 1, null);
  for (const extra of [{ dueDate: '2026-02-28' }, { scheduledFor: '2026-02-01T10:00:00-05:00' }])
    assert.deepEqual(
      hidden([row(1, 1, root), row(2, 2, event('a', 2, 1, { status: 'scheduled', ...extra }))]),
      [qid(1)]
    );
  const chain = [row(1, 1, root), row(2, 2, event('a', 2, 1))];
  for (const same of [
    { dueDate: '' },
    { scheduledFor: '' },
    { previousEventId: '' },
    { title: ` ${root.title} ` }
  ])
    assert.deepEqual(hidden([...chain, row(3, 3, { ...root, ...same })]), [qid(1), qid(3)]);
  const moved = { ...root, occurredAt: '2026-01-01T01:00:00+01:00' };
  assert.deepEqual(hidden([...chain, row(3, 3, moved)]), [qid(1)], 'other offset is a conflict');
});

test('repeated receipts follow the first copy unless they conflict', () => {
  const chain = [row(1, 1, event('a', 1, null)), row(2, 2, event('a', 2, 1))];
  assert.deepEqual(hidden([...chain, row(3, 3, event('a', 1, null))]), [qid(1), qid(3)]);
  assert.deepEqual(hidden([...chain, row(3, 3, event('a', 2, 1))]), [qid(1)]);
  const spelled = (occurredAt: string) => event('a', 1, null, { occurredAt });
  for (const again of ['2026-01-01T00:00:00.0000000+00:00', '2026-01-01T00:00:00.000-00:00'])
    assert.deepEqual(hidden([...chain, row(3, 3, spelled(again))]), [qid(1), qid(3)], again);
  const conflict = event('a', 1, null, { note: 'other text' });
  assert.deepEqual(hidden([...chain, row(3, 3, conflict)]), [qid(1)], 'the conflict stays visible');
});

test('supersession keeps its meaning for ordinary and queue entries', () =>
  using(async (s) => {
    const old = note(s, 'violet lantern polish old');
    const current = note(s, 'violet lantern polish new', old);
    put(s, row(1, 1, event('a', 1, null)));
    put(s, row(2, 2, event('a', 2, 1)));
    assert.deepEqual((await recall(s)).sort(), [current, qid(2)].sort());
    // Queue rules forbid this. If it happens, the explicit replacement wins and no old event returns.
    const summary = note(s, 'violet lantern polish summary', qid(2));
    assert.deepEqual((await recall(s)).sort(), [current, summary].sort());
  }));

test('only the exact queue scope is filtered', () =>
  using(async (s) => {
    put(s, row(1, 1, event('a', 1, null)), 'operator/queue/archive');
    put(s, row(2, 2, event('a', 2, 1)), 'operator/notes');
    assert.deepEqual((await recall(s)).sort(), [qid(1), qid(2)]);
  }));

test('graph expansion neither returns nor passes through an earlier event', () =>
  using(async (s) => {
    const seed = note(s, 'violet lantern polish seed');
    const far = s.write({
      title: 'Zebra',
      body: 'Remote.',
      scope: 'z',
      source: 't',
      kind: 'fact'
    }).id;
    put(s, row(1, 1, { ...event('a', 1, null), title: 'Unrelated', details: 'Nothing here.' }));
    put(s, row(2, 2, event('a', 2, 1)));
    s.relate(seed, qid(1), 'refers_to');
    s.relate(qid(1), far, 'refers_to');
    for (const strategy of STRATEGIES) {
      const ids = await recall(s, { strategy });
      assert.ok(ids.includes(seed) && !ids.includes(qid(1)) && !ids.includes(far), strategy);
      const history = await recall(s, { strategy, includeSuperseded: true });
      assert.ok(history.includes(qid(1)) && history.includes(far), `control: ${strategy}`);
    }
    const legacy = s.recall(ask).hits.map((h) => h.entry.id);
    assert.ok(!legacy.includes(qid(1)) && !legacy.includes(far));
  }));

test('a long task history no longer pushes out an ordinary answer', () =>
  using(async (s) => {
    const answer = note(s, 'violet lantern polish guide');
    for (let n = 1; n <= 300; n++) put(s, row(n, n, event('a', n, n === 1 ? null : n - 1)));
    const top = async (extra: object) =>
      (await s.recallBrief({ ...ask, budgetBytes: 4000, ...extra }, 5, 240)).hits.map((h) => h.id);
    const now = await top({});
    assert.ok(now.includes(answer) && now.includes(qid(300)));
    assert.equal(now.length, 2);
    assert.ok(
      !(await top({ includeSuperseded: true })).includes(answer),
      'control: history crowds'
    );
  }));

test('without outdated events the filter changes no result or score', () =>
  using(async (s) => {
    for (let n = 0; n < 40; n++)
      note(s, `violet lantern polish topic ${n} ${'word '.repeat(n % 7)}`);
    put(s, row(1, 1, event('a', 1, null)));
    for (const strategy of STRATEGIES) {
      const score = async (extra: object) =>
        (await s.recallMeta({ ...ask, strategy, ...extra })).hits.map((h) => [h.entry.id, h.score]);
      assert.deepEqual(await score({}), await score({ includeSuperseded: true }), strategy);
    }
  }));

test('the memory tools hide earlier events in recall and keep them in history', () =>
  using(async (s) => {
    put(s, row(1, 1, event('a', 1, null)));
    put(s, row(2, 2, event('a', 2, 1, { status: 'completed' })));
    const context = createToolContext(s, { origin: 'test', exportDirectory: '.' });
    const call = async (name: string, args: object) => {
      const result = await callTool(name, context, args);
      assert.notEqual(result.isError, true, result.content[0]?.text);
      return JSON.stringify(result);
    };
    const base = { task: ask.task, entryScope: 'tests' };
    for (const args of [{}, { view: 'full' }, { strategy: 'legacy' }]) {
      const text = await call('memory_recall', { ...base, ...args });
      assert.ok(text.includes(qid(2)) && !text.includes(qid(1)), JSON.stringify(args));
    }
    assert.ok((await call('memory_search', { query: ask.task })).includes(qid(1)));
    assert.ok((await call('memory_read', { id: qid(1) })).includes(qid(1)));
    assert.equal(s.allEntries().length, 2, 'the reader behind exports keeps every entry');
    const old = await call('memory_recall', {
      ...base,
      strategy: 'legacy',
      includeSuperseded: true
    });
    assert.ok(!old.includes(qid(1)), 'legacy ignores includeSuperseded');
  }));
