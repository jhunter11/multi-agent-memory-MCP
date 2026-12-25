import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import type { LocalModels, Reader } from '../src/store/local-models.ts';
import { createStore } from '../src/store/index.ts';
import { rank } from '../src/store/ranking.ts';
import { cutPassages, focus, terms } from '../src/store/text.ts';

/** Words of one group mean the same to the fake embedder, and only to it. */
const MEANING = [
  ['walrus', 'pinniped'],
  ['harbor', 'port', 'dock'],
  ['budget', 'spending', 'cost'],
  ['lantern', 'lamp']
];
type Scores = (query: string, texts: string[]) => Promise<number[]>;
/** The fake tokens are the characters, so a fake reader can see the text again. */
const text = (tokens: Uint16Array) => String.fromCharCode(...tokens);
const reader = (scores: Scores, plan: Partial<Reader> = {}): Reader => ({
  depth: 30,
  passages: 2,
  weight: 0.5,
  score: (query, passages) => scores(text(query), passages.map(text)),
  ...plan
});
function fakeModels(
  options: {
    key?: string;
    vocabulary?: string;
    readers?: Reader[];
    before?: () => Promise<void>;
  } = {}
) {
  const seen: string[] = [];
  const tokenized: string[] = [];
  const models: LocalModels = {
    key: options.key ?? 'fake',
    vocabulary: options.vocabulary ?? 'characters',
    readers: options.readers ?? [],
    tokenize(text) {
      tokenized.push(text);
      return Uint16Array.from(text, (c) => c.charCodeAt(0));
    },
    async embed(texts) {
      await options.before?.();
      return texts.map((text) => {
        seen.push(text);
        const v = new Float32Array(384);
        v[383] = 0.1;
        for (const w of terms(text.slice(0, 2000))) {
          const group = MEANING.findIndex((g) => g.includes(w));
          if (group >= 0) v[group] = 1;
        }
        const n = Math.hypot(...v);
        return v.map((x) => x / n);
      });
    }
  };
  return { models, seen, tokenized };
}
type Store = ReturnType<typeof createStore>;
const add = (s: Store, title: string, body: string, extra: object = {}) =>
  s.write({ kind: 'fact', scope: 'tests', title, body, source: 'test', ...extra });
const ask = async (s: Store, task: string, extra: object = {}) =>
  (await s.recallFindings({ task, entryScope: 'tests', ...extra }, 5)).hits;
const filler = 'Paint the fence and sweep the yard before noon. ';

test('passages cover a body exactly, stay short and never split a character', () => {
  const bodies = [
    '',
    'short',
    filler.repeat(200),
    '🧪'.repeat(3000),
    'a\n\n'.repeat(900),
    JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ key: `value ${i}`, n: i })))
  ];
  for (const body of bodies) {
    const cuts = cutPassages(body);
    assert.equal(cuts.map(([a, b]) => body.slice(a, b)).join(''), body);
    for (const [a, b] of cuts) {
      assert.ok(b - a <= 1120);
      assert.ok(!/^[\uDC00-\uDFFF]/.test(body.slice(a, b)), 'no half character');
    }
  }
  const [start, end] = focus(
    'x '.repeat(400) + 'The dock closes.',
    [0, 816],
    60,
    new Map([['dock', 1]])
  );
  assert.ok(end - start <= 60 * 1.15);
});

test('a meaning match finds an answer at the end of a long record and shows that passage', async () => {
  const { models } = fakeModels();
  const s = createStore(':memory:', { models });
  try {
    for (let i = 0; i < 12; i++) add(s, `note ${i}`, filler.repeat(3));
    const long = add(s, 'log', filler.repeat(120) + '\n\nThe pinniped sleeps at the dock.');
    const [first] = await ask(s, 'walrus harbor');
    assert.equal(first?.entry.id, long.id);
    assert.match(long.body.slice(...first!.passage!), /pinniped sleeps/);
    assert.deepEqual(await ask(s, 'walrus harbor', { strategy: 'lexical' }), [], 'control');
    const search = await s.searchFindings({ query: 'walrus harbor' });
    assert.deepEqual(search.hits, [], 'search needs one of the words');
  } finally {
    s.close();
  }
});

test('old meaning leads to the current record, and trust orders equal matches', async () => {
  const { models } = fakeModels();
  const s = createStore(':memory:', { models });
  try {
    for (let i = 0; i < 12; i++) add(s, `note ${i}`, filler);
    const old = add(s, 'a', 'The pinniped sleeps at the dock.');
    const now = add(s, 'b', 'It moved away.', { supersedes: old.id });
    assert.equal((await ask(s, 'walrus harbor'))[0]?.entry.id, now.id);
    const x = add(s, 'c', 'Lamp rule.');
    const y = add(s, 'c', 'Lamp rule.');
    s.feedback(x.id, 'unhelpful', null);
    assert.deepEqual(
      (await ask(s, 'lantern')).slice(0, 2).map((h) => h.entry.id),
      [y.id, x.id]
    );
  } finally {
    s.close();
  }
});

test('only new text costs model time, and another model rebuilds the index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-hybrid-'));
  const path = join(dir, 'm.sqlite');
  try {
    const first = fakeModels();
    let s = createStore(path, { models: first.models });
    const a = add(s, 'a', 'The pinniped sleeps.');
    add(s, 'b', 'The lamp is on.');
    await ask(s, 'walrus');
    assert.equal(first.seen.length, 3, 'two records and the question');
    s.feedback(a.id, 'helpful', null);
    await ask(s, 'walrus');
    assert.equal(first.seen.length, 4, 'feedback changes no text');
    s.upsertEntry({
      ...s.get(a.id)!,
      body: 'The lamp is off.',
      updatedAt: '2999-01-01T00:00:00.000Z'
    });
    assert.notEqual((await ask(s, 'walrus'))[0]?.passage, undefined);
    assert.equal(first.seen.length, 6, 'the changed record and the question');
    s.close();

    const second = fakeModels();
    s = createStore(path, { models: second.models });
    await ask(s, 'walrus');
    assert.equal(second.seen.length, 1, 'the index survives a restart');
    s.close();

    const other = fakeModels({ key: 'other' });
    s = createStore(path, { models: other.models });
    assert.equal((await s.prepare()).embedded, 2);
    s.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('two processes and two calls at once can share one index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-hybrid-'));
  const path = join(dir, 'm.sqlite');
  const stores = [1, 2].map(() => createStore(path, { models: fakeModels().models }));
  try {
    const e = add(stores[0]!, 'a', 'The pinniped sleeps.');
    const runs = await Promise.all([...stores, ...stores].map((s) => ask(s, 'walrus')));
    for (const hits of runs) assert.equal(hits[0]?.entry.id, e.id);
  } finally {
    stores.forEach((s) => s.close());
    rmSync(dir, { recursive: true });
  }
});

test('the reranker decides among candidates, and a failure keeps the first order', async () => {
  const run = async (scores?: Scores, weight = 0.5) => {
    const fakes = fakeModels({ readers: scores ? [reader(scores, { weight })] : [] });
    const s = createStore(':memory:', { models: fakes.models });
    try {
      add(s, 'walrus walrus', 'walrus walrus');
      add(s, 'walrus', 'The answer: walrus count is nine.');
      const hits = await ask(s, 'walrus count');
      return hits[0]!.entry.title;
    } finally {
      s.close();
    }
  };
  const exact = async (_: string, texts: string[]) =>
    texts.map((t) => (t.startsWith('walrus walrus') ? 5 : -5));
  assert.equal(await run(), 'walrus');
  assert.equal(await run(exact), 'walrus walrus');
  assert.equal(await run(exact, 0.8), 'walrus walrus');
  assert.equal(await run(exact, 0), 'walrus', 'the reader says how much its scores count');
  assert.equal(
    await run(async () => {
      throw new Error('broken model');
    }),
    'walrus'
  );
});

test('a second reader sees the best passage of the best records only', async () => {
  const asked: string[][] = [];
  const first = reader(async (_, texts) =>
    texts.map((t) => (/needle/.test(t) ? 9 : t.length / 1e4))
  );
  const second = reader(
    async (_, texts) => {
      asked.push(texts);
      // It stops after two texts and likes the second one.
      return [1, 2];
    },
    { depth: 3, passages: 1, weight: 0.8 }
  );
  const s = createStore(':memory:', { models: fakeModels({ readers: [first, second] }).models });
  try {
    for (let i = 0; i < 6; i++) add(s, `lamp ${i}`, `lamp ${'x'.repeat(i)}`);
    const long = add(s, 'lamp log', `lamp\n\n${filler.repeat(40)}\n\nneedle lamp`);
    const hits = await ask(s, 'lamp');
    assert.equal(asked[0]!.length, 3, 'three records, one passage each');
    assert.match(asked[0]![0]!, /^lamp log\n[^]*needle lamp$/, 'the passage that reader one liked');
    const [a, b] = asked[0]!.map((t) => t.split('\n')[0]);
    assert.deepEqual(
      hits.slice(0, 2).map((h) => h.entry.title),
      [b, a],
      'records that nobody read again stay below'
    );
    const shown = hits.find((h) => h.entry.id === long.id)!;
    assert.match(long.body.slice(...shown.passage!), /needle/);
  } finally {
    s.close();
  }
});

test('a passage becomes tokens once, until its text or the vocabulary changes', () =>
  onDisk(async (path, index) => {
    const any = reader(async (_, texts) => texts.map(() => 1));
    let made: string[] = [];
    const open = (vocabulary = 'characters') => {
      const fakes = fakeModels({ readers: [any], vocabulary });
      made = fakes.tokenized;
      return createStore(path, { models: fakes.models });
    };
    /** What a recall made for the first record. */
    const work = async (s: Store) => {
      assert.equal((await ask(s, 'lamp')).length, 2);
      return made.splice(0).filter((t) => t.startsWith('a\n'));
    };
    let s = open();
    const e = add(s, 'a', 'The lamp is on.');
    add(s, 'b', 'Another lamp.');
    assert.deepEqual(await work(s), ['a\nThe lamp is on.']);
    s.feedback(e.id, 'helpful', null);
    assert.deepEqual(await work(s), [], 'feedback changes no text');
    s.close();
    s = open();
    assert.deepEqual(await work(s), [], 'the tokens survive a restart');
    s.upsertEntry({ ...s.get(e.id)!, body: 'Lamp off.', updatedAt: '2999-01-01T00:00:00.000Z' });
    assert.deepEqual(await work(s), ['a\nLamp off.']);
    s.close();
    s = open('other');
    assert.deepEqual(await work(s), ['a\nLamp off.']);
    assert.deepEqual(await work(s), []);
    s.close();

    const db = new Database(index);
    db.exec('ALTER TABLE passages DROP COLUMN tokens');
    db.close();
    s = open('other');
    assert.deepEqual((await s.prepare()).problems, []);
    assert.deepEqual(made.splice(0).sort(), ['a\nLamp off.', 'b\nAnother lamp.']);
    assert.deepEqual(await work(s), [], 'setup makes the tokens for a file from version 0.3.0');
    s.close();
  }));

test('a reranker that is installed later reads the real text', () =>
  onDisk(async (path) => {
    let s = fileStore(path);
    add(s, 'a', 'The lamp is on.');
    add(s, 'b', 'Another lamp.');
    await s.prepare();
    s.close();
    const asked: string[] = [];
    const later = reader(async (_, texts) => {
      asked.push(...texts);
      return texts.map(() => 1);
    });
    s = createStore(path, { models: fakeModels({ readers: [later] }).models });
    await ask(s, 'lamp');
    assert.deepEqual(asked.sort(), ['a\nThe lamp is on.', 'b\nAnother lamp.']);
    s.close();
  }));

test('the rerankers read the current text of an edited record', () =>
  onDisk(async (path, index) => {
    let asked: string[] = [];
    const likes = reader(async (_, texts) => {
      asked.push(...texts);
      return texts.map((t) => (/old/.test(t) ? 9 : 0));
    });
    let delay = 0;
    /** Only the next batch is slow. */
    const before = () => new Promise<void>((done) => (setTimeout(done, delay), (delay = 0)));
    const s = createStore(path, { models: fakeModels({ readers: [likes], before }).models });
    const made = Array.from({ length: 40 }, (_, i) => add(s, `lamp ${i}`, `The old lamp ${i}.`));
    await s.prepare();
    /** An import can change a text in place. */
    const edit = (records: typeof made) =>
      records.forEach((e, i) =>
        s.upsertEntry({ ...e, body: `A lamp ${i}.`, updatedAt: `2999-01-01T00:00:${10 + i}.000Z` })
      );
    const check = async (what: string) => {
      asked = [];
      await ask(s, 'lamp');
      const now = new Map(made.map((e) => [e.title, s.get(e.id)!.body]));
      assert.ok(asked.length >= 30);
      for (const t of asked)
        assert.equal(t, `${t.split('\n')[0]}\n${now.get(t.split('\n')[0]!)}`, what);
    };
    await check('control');

    const other = new Database(index);
    other.exec('BEGIN IMMEDIATE');
    edit(made.slice(0, 1));
    await check('while another process writes the index');
    other.close();
    await check('after that');

    delay = 1_600;
    edit(made);
    await check('while some records still wait for a vector');
    s.close();
  }));

test('damaged tokens cost no reranking, and the file starts again', () =>
  onDisk(async (path, index) => {
    const same = reader(async (_, texts) => texts.map(() => 1));
    const open = () => createStore(path, { models: fakeModels({ readers: [same] }).models });
    let s = open();
    for (let i = 0; i < 6; i++) add(s, `lamp ${i}`, 'Paint the lamp before noon. '.repeat(200));
    /** Breaks the chain of pages of one record behind its vectors. */
    const damage = () => {
      const db = new Database(index);
      db.pragma('wal_checkpoint(TRUNCATE)');
      const size = db.pragma('page_size', { simple: true }) as number;
      const pages = db
        .prepare(
          `SELECT pageno, substr(path, 1, instr(path, '+')) AS record FROM dbstat
           WHERE name = 'passages' AND pagetype = 'overflow' ORDER BY path`
        )
        .all() as { pageno: number; record: string }[];
      db.close();
      const { pageno } = pages.filter((p) => p.record === pages[0]!.record).at(-2)!;
      const bytes = readFileSync(index);
      bytes.writeUInt32BE(0x7fffffff, (pageno - 1) * size);
      writeFileSync(index, bytes);
    };
    const note = async () =>
      (await s.recallFindings({ task: 'lamp', entryScope: 'tests' }, 5)).note;
    await s.prepare();
    s.close();
    damage();
    s = open();
    assert.equal(await note(), null);
    assert.equal(await note(), null);
    assert.ok(existsSync(index + '.damaged.sqlite'));
    s.close();
    damage();
    s = open();
    assert.deepEqual(await s.prepare(), { embedded: 6, removed: 0, problems: [] });
    s.close();
  }));

test('an open process of an old build leaves the tokens of a new vocabulary alone', () =>
  onDisk(async (path) => {
    const asked: string[] = [];
    /** The tokens of the new build are one higher. */
    const build = (vocabulary: string, by: number) => {
      const same: Reader = {
        ...reader(async () => []),
        score: async (_, passages) =>
          passages.map((p) => asked.push(String.fromCharCode(...p.map((c) => c - by))))
      };
      const { models } = fakeModels({ vocabulary, readers: [same] });
      const tokenize = (t: string) => Uint16Array.from(t, (c) => c.charCodeAt(0) + by);
      return createStore(path, { models: { ...models, tokenize } });
    };
    const old = build('old', 0);
    add(old, 'a', 'The lamp is on.');
    await ask(old, 'lamp');
    const next = build('new', 1);
    await ask(next, 'lamp');
    add(old, 'b', 'Another lamp.');
    for (const s of [old, next, old]) await ask(s, 'lamp');
    next.close();
    old.close();
    const again = build('new', 1);
    await ask(again, 'lamp');
    again.close();
    assert.deepEqual([...new Set(asked)].sort(), ['a\nThe lamp is on.', 'b\nAnother lamp.']);
  }));

test('warming and the first recall take turns', () =>
  onDisk(async (path) => {
    const writer = fileStore(path);
    const e = add(writer, 'a', 'The pinniped sleeps.');
    writer.close();
    const same = reader(async (_, texts) => texts.map(() => 1));
    const s = createStore(path, { models: fakeModels({ readers: [same] }).models });
    const found = s.recallFindings({ task: 'walrus', entryScope: 'tests' }, 5);
    await s.warm();
    assert.deepEqual([(await found).note, (await found).hits[0]?.entry.id], [null, e.id]);
    s.close();
  }));

test('setup can name a model folder without a change to the environment', async () => {
  const asked: string[] = [];
  const loadModels = async (root: string) => (asked.push(root), fakeModels().models);
  const s = createStore(':memory:', { modelRoot: 'chosen', loadModels });
  add(s, 'a', 'The lamp is on.');
  await s.prepare();
  s.close();
  assert.deepEqual(asked, ['chosen']);
});

test('a store that stays open sees what other processes write', () =>
  onDisk(async (path) => {
    const [reader, writer] = [fileStore(path), fileStore(path)];
    const old = add(writer, 'a', 'The pinniped sleeps.');
    assert.equal((await ask(reader, 'walrus'))[0]?.entry.id, old.id);
    const now = add(writer, 'b', 'It moved.', { supersedes: old.id });
    assert.equal((await ask(reader, 'walrus'))[0]?.entry.id, now.id);
    const other = add(writer, 'c', 'Nothing here.');
    writer.relate(now.id, other.id, 'contradicts');
    const [hit] = await ask(reader, 'walrus');
    assert.deepEqual(hit!.conflicts, [other.id]);
    add(reader, 'd', 'A walrus and a pinniped.');
    assert.equal((await ask(reader, 'walrus')).length >= 3, true, 'and its own writes');
    reader.close();
    writer.close();
  }));

test('a broken embedder falls back to words and says so', async () => {
  const { models } = fakeModels();
  models.embed = async () => {
    throw new Error('broken model');
  };
  const s = createStore(':memory:', { models });
  try {
    const e = add(s, 'walrus', 'walrus');
    const found = await s.recallFindings({ task: 'walrus', entryScope: 'tests' }, 5);
    assert.equal(found.hits[0]?.entry.id, e.id);
    assert.match(found.note ?? '', /word matches only/);
    const lexical = await s.recallMeta({
      task: 'walrus',
      entryScope: 'tests',
      strategy: 'lexical'
    });
    assert.equal(lexical.vectorStatus, 'disabled: lexical strategy');
  } finally {
    s.close();
  }
});

test('a near scope and a recent date break ties, and never outrank a clear match', async () => {
  const s = createStore(':memory:');
  try {
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const base = { kind: 'fact' as const, source: 't', trust: 0.5, supersededBy: null };
    const put = (n: number, scope: string, days: number, body: string) => {
      const id = 'queue_' + String(n).padStart(32, '0');
      s.upsertEntry({
        ...base,
        tags: [],
        id,
        scope,
        title: 'lamp',
        body,
        createdAt: at(days),
        updatedAt: at(days)
      });
      return id;
    };
    const far = put(1, 'other', 1, 'lamp rule');
    const near = put(2, 'tests/deep', 1, 'lamp rule');
    const old = put(3, 'other', 400, 'lamp rule');
    const best = put(4, 'other', 400, 'lamp rule amber');
    const order = (await ask(s, 'lamp rule amber')).map((h) => h.entry.id);
    assert.deepEqual(order, [best, near, far, old]);
  } finally {
    s.close();
  }
});

/** A store in a file, for the tests that open its index from outside. */
async function onDisk(run: (path: string, index: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'memory-hybrid-'));
  const path = join(dir, 'm.sqlite');
  await run(path, path + '.passages.sqlite');
  // After a failure the store is still open, and the error is more useful than a clean folder.
  rmSync(dir, { recursive: true });
}
const fileStore = (path: string, options: Parameters<typeof fakeModels>[0] = {}) =>
  createStore(path, { models: fakeModels(options).models });

test('a damaged index starts again, keeps the damaged file and finds the answer', () =>
  onDisk(async (path, index) => {
    let s = fileStore(path);
    const e = add(s, 'a', 'The pinniped sleeps.');
    await s.prepare();
    s.close();
    const otherShape = () => {
      const db = new Database(index);
      db.exec('CREATE TABLE passages (id TEXT)');
      db.close();
    };
    for (const damage of [() => writeFileSync(index, 'not a database'.repeat(500)), otherShape]) {
      for (const end of ['', '-wal', '-shm']) rmSync(index + end, { force: true });
      damage();
      s = fileStore(path);
      assert.equal((await ask(s, 'walrus'))[0]?.entry.id, e.id);
      s.close();
      assert.ok(existsSync(index + '.damaged.sqlite'));
    }
  }));

test('damage that only a write meets costs no answer, and the next open repairs it', () =>
  onDisk(async (path, index) => {
    let s = fileStore(path);
    for (let i = 0; i < 400; i++) add(s, `note ${i}`, 'Lamp.');
    const e = add(s, 'a', 'The pinniped sleeps.');
    await s.prepare();
    s.close();
    const breakKeys = () => {
      const db = new Database(index);
      db.pragma('wal_checkpoint(TRUNCATE)');
      const page = db
        .prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'sqlite_autoindex_passages_1'")
        .pluck()
        .get() as number;
      const size = db.pragma('page_size', { simple: true }) as number;
      db.close();
      const bytes = readFileSync(index);
      bytes.fill(0xff, (page - 1) * size, page * size);
      writeFileSync(index, bytes);
    };
    breakKeys();
    s = fileStore(path);
    add(s, 'b', 'The dock closes.');
    assert.equal((await ask(s, 'walrus'))[0]?.entry.id, e.id);
    s.close();
    assert.ok(existsSync(index + '.damaged.sqlite'));
    s = fileStore(path);
    assert.equal((await s.prepare()).embedded, 402);
    s.close();
    breakKeys();
    s = fileStore(path);
    const again = await s.prepare();
    assert.deepEqual(
      [again.embedded, again.problems],
      [402, ['The reranker is not installed, so the order is less exact.']],
      'setup repairs the file in one run'
    );
    s.close();
  }));

test('a store that stays open repairs its index at the next recall', () =>
  onDisk(async (path, index) => {
    const s = fileStore(path);
    const e = add(s, 'a', 'The pinniped sleeps.');
    assert.equal((await ask(s, 'walrus'))[0]?.entry.id, e.id);
    const breaks = ['DROP TABLE passages', 'CREATE TABLE passages (id TEXT)'];
    for (const last of [1, 2]) {
      const other = new Database(index);
      breaks.slice(0, last).forEach((sql) => other.exec(sql));
      other.close();
      const found = await s.recallFindings({ task: 'walrus', entryScope: 'tests' }, 5);
      assert.match(found.note ?? '', /word matches only/);
      assert.equal((await ask(s, 'walrus'))[0]?.entry.id, e.id);
    }
    assert.ok(
      existsSync(index + '.damaged.sqlite'),
      'a file with a wrong table stays for a person'
    );
    s.close();
  }));

test('agents that open an index of version 0.3.0 together keep its vectors', () =>
  onDisk(async (path, index) => {
    const s = fileStore(path);
    for (let i = 0; i < 20; i++) add(s, `note ${i}`, `Lamp ${i}.`);
    await s.prepare();
    s.close();
    const db = new Database(index);
    db.exec('ALTER TABLE passages DROP COLUMN tokens');
    db.close();
    const program = `
      import { PassageIndex } from ${JSON.stringify(new URL('../src/store/passage-index.ts', import.meta.url).href)};
      const models = { key: 'fake', vocabulary: 'v', readers: [{}], tokenize: () => new Uint16Array(), embed: async () => { throw new Error('new work'); } };
      while (Date.now() < ${Date.now() + 1500});
      const index = PassageIndex.open(${JSON.stringify(index)}, models);
      process.stdout.write(String(index.vectors.size));
      index.close();`;
    const run = promisify(execFile);
    const answers = await Promise.all(
      Array.from({ length: 4 }, () =>
        run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program])
      )
    );
    assert.deepEqual(
      answers.map((a) => a.stdout),
      ['20', '20', '20', '20']
    );
    assert.equal(existsSync(index + '.damaged.sqlite'), false);
  }));

test('setup reports vectors that it could not save', () =>
  onDisk(async (path, index) => {
    const s = fileStore(path);
    add(s, 'a', 'The lamp is on.');
    await s.prepare();
    add(s, 'b', 'The pinniped sleeps.');
    const other = new Database(index);
    other.exec('BEGIN IMMEDIATE');
    await assert.rejects(s.prepare(), /locked/);
    other.exec('COMMIT');
    other.exec(
      "CREATE TRIGGER full BEFORE INSERT ON passages BEGIN SELECT RAISE(ABORT, 'full'); END"
    );
    assert.match((await s.prepare()).problems.join(), /1 of 2 records have no saved vectors/);
    assert.equal((await ask(s, 'walrus')).length > 0, true, 'recall still has them in memory');
    other.close();
    s.close();
  }));

test('a search without a word match does not disturb the next recall', async () => {
  let loads = 0;
  const { models } = fakeModels();
  const s = createStore(':memory:', {
    get models() {
      loads++;
      return models;
    }
  });
  try {
    const e = add(s, 'a', 'The pinniped sleeps.');
    assert.deepEqual((await s.searchFindings({ query: 'kangaroo' })).hits, []);
    assert.equal((await ask(s, 'walrus'))[0]?.entry.id, e.id);
    assert.ok(loads <= 1);
  } finally {
    s.close();
  }
});

test('a busy index file costs no answer', () =>
  onDisk(async (path, index) => {
    const s = fileStore(path);
    add(s, 'a', 'The lamp is on.');
    await s.prepare();
    const e = add(s, 'b', 'The pinniped sleeps.');
    const other = new Database(index);
    try {
      other.exec('BEGIN IMMEDIATE');
      const found = await s.recallFindings({ task: 'walrus', entryScope: 'tests' }, 5);
      assert.equal(found.hits[0]?.entry.id, e.id);
      assert.equal(found.note, 'The reranker is not installed, so the order is less exact.');
    } finally {
      other.close();
      s.close();
    }
  }));

test('a slow process with an old model cannot write into the index of a new model', () =>
  onDisk(async (path) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = fileStore(path, { key: 'old', before: () => gate });
    const e = add(slow, 'a', 'The pinniped sleeps.');
    const late = ask(slow, 'walrus');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const fresh = fileStore(path, { key: 'new' });
    assert.equal((await fresh.prepare()).embedded, 1);
    const index = new Database(path + '.passages.sqlite', { readonly: true });
    const stored = () => index.prepare('SELECT * FROM passages').all();
    const before = stored();
    index.pragma('data_version');
    release();
    await late;
    assert.deepEqual(stored(), before);
    assert.equal((await ask(fresh, 'walrus'))[0]?.entry.id, e.id);
    index.close();
    slow.close();
    fresh.close();
  }));

test('a vector that is not a number matches nothing and disturbs nothing', () =>
  onDisk(async (path, index) => {
    let s = fileStore(path);
    for (let i = 0; i < 12; i++) add(s, `note ${i}`, filler);
    const bad = add(s, 'bad', 'The lamp is on.');
    const e = add(s, 'a', 'The pinniped sleeps.');
    await s.prepare();
    s.close();
    const db = new Database(index);
    db.prepare('UPDATE passages SET vectors = ? WHERE id = ?').run(
      Buffer.from(new Float32Array(384).fill(NaN).buffer),
      bad.id
    );
    db.close();
    s = fileStore(path);
    assert.equal((await ask(s, 'walrus'))[0]?.entry.id, e.id);
    s.close();
  }));

test('a record with an unreadable date changes no other place', async () => {
  const links = new Map();
  const records = Array.from({ length: 40 }, (_, i) => ({
    id: `r${i}`,
    scope: 'tests',
    trust: 0.5,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    supersededBy: null
  }));
  const order = async (createdAt: string) => {
    const hits = await rank({
      records: records.map((r) => (r.id === 'r20' ? { ...r, createdAt } : r)),
      links,
      terms: ['word'],
      lexical: new Map(records.map((r, i) => [r.id, 1 + ((i * 7) % 40)])),
      dense: undefined,
      scope: 'tests',
      now: Date.parse('2026-02-01'),
      maxHops: 0,
      graphDecay: 0,
      includeSuperseded: false,
      hidden: new Set(),
      wordsOnly: false
    });
    assert.ok(hits.every((h) => Number.isFinite(h.score)));
    return hits.map((h) => h.id).filter((id) => id !== 'r20');
  };
  assert.deepEqual(await order('no date'), await order('2025-01-01T00:00:00.000Z'));
});

test('the reranker cannot undo a match on the old wording of a current record', async () => {
  // It scores the current text, which no longer has the words of the question.
  let asked = 0;
  const dislikes = reader(async (_, texts) => {
    asked += texts.filter((t) => t.includes('moved away')).length;
    return texts.map((t) => (t.includes('moved away') ? -9 : 9));
  });
  const s = createStore(':memory:', { models: fakeModels({ readers: [dislikes] }).models });
  try {
    for (let i = 0; i < 12; i++) add(s, `lamp note ${i}`, filler);
    const old = add(s, 'a', 'The pinniped sleeps at the dock.');
    const now = add(s, 'b', 'It moved away.', { supersedes: old.id });
    assert.equal((await ask(s, 'pinniped dock lamp'))[0]?.entry.id, now.id);
    assert.equal(asked, 1, 'the reranker did read it');
  } finally {
    s.close();
  }
});

test('the reader hears about every missing part', async () => {
  const note = async (options: object, extra: object = {}) => {
    const s = createStore(':memory:', options);
    add(s, 'walrus', 'walrus');
    try {
      return (await s.recallFindings({ task: 'walrus', entryScope: 'tests', ...extra }, 5)).note;
    } finally {
      s.close();
    }
  };
  const all = fakeModels({ readers: [reader(async (_, texts) => texts.map(() => 0))] }).models;
  assert.equal(await note({ models: all }), null);
  assert.equal(await note({}, { strategy: 'lexical' }), null, 'the caller asked for words only');
  assert.match((await note({})) ?? '', /No local model is set up/);
  assert.match((await note({ models: fakeModels().models })) ?? '', /reranker is not installed/);
});

test('the pinned ONNX runtime has no telemetry client', () => {
  // Version 1.31.1 sends machine data to this host. Look before you raise the version.
  const require = createRequire(import.meta.url);
  const bin = join(dirname(require.resolve('onnxruntime-node/package.json')), 'bin');
  const files = readdirSync(bin, { recursive: true, withFileTypes: true }).filter(
    (file) => file.isFile() && /onnxruntime\.(?:dll|so|.*dylib)/.test(file.name)
  );
  assert.ok(files.length > 0);
  for (const file of files) {
    const bytes = readFileSync(join(file.parentPath, file.name));
    assert.equal(bytes.includes('events.data.microsoft.com'), false, file.name);
  }
});
