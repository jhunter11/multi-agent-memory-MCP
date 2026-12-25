/**
 * Ranks the records of a public question set with the built engine, and saves the place of
 * each piece of evidence. `report-public.mjs` turns the saved files into tables.
 * For LoCoMo, `chats` has the places of the chat sessions that hold the evidence.
 *
 * node scripts/benchmark-public.mjs <set> --data <folder> --models <folder>
 *   [--jobs 3] [--previous <dist folder of version 0.2.0>] [--out <file>]
 *
 * Systems in the result:
 *   words     word search alone
 *   previous  the default ranking of version 0.2.0, only with --previous
 *   cpu       this version without a graphics card
 *   gpu       this version with one, when the card models are installed
 */
import { fork } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { SETS, checkFiles, ranksOf } from './public-sets.mjs';

/** Places after this one count as absent. */
const DEPTH = 100;
/** Every record has the same date and trust, so only the text decides. */
const DATE = '2026-01-01T00:00:00.000Z';
const SCOPE = 'benchmark';
/** The chat sessions of LoCoMo turns: `D3:12` is turn 12 of session D3. */
const chatsOf = (turns) => [...new Set(turns.map((turn) => turn.split(':')[0]))];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' },
    models: { type: 'string' },
    previous: { type: 'string' },
    out: { type: 'string' },
    jobs: { type: 'string', default: '3' },
    part: { type: 'string' }
  }
});
const [name] = positionals;
if (!SETS[name] || !values.data || !values.models) {
  process.stderr.write(
    `Usage: benchmark-public.mjs <${Object.keys(SETS).join('|')}> --data <folder> --models <folder>\n`
  );
  process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));

if (values.part) await runPart(...values.part.split('/').map(Number));
else await runAll();

/** Shares the questions between processes and puts the answers back in order. */
async function runAll() {
  await checkFiles(name, values.data);
  const jobs = Math.max(1, Number(values.jobs) || 1);
  const parts = await Promise.all(
    Array.from(
      { length: jobs },
      (_, i) =>
        new Promise((done, failed) => {
          const args = [...process.argv.slice(2), '--part', `${i}/${jobs}`];
          const child = fork(fileURLToPath(import.meta.url), args);
          let answer;
          child.on('message', (message) => (answer = message));
          child.on('error', failed);
          child.on('exit', (code) =>
            code === 0 && answer ? done(answer) : failed(new Error(`Part ${i} ended with ${code}`))
          );
        })
    )
  );
  const systems = parts[0].systems;
  if (parts.some((p) => p.systems.join() !== systems.join()))
    throw new Error('The graphics card worked for a part of the questions only.');
  const questions = parts.flatMap((p) => p.questions).sort((a, b) => a.at - b.at);
  const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const head = {
    schema: 'public-benchmark/v1',
    set: name,
    version,
    ...(values.previous && { previous: '0.2.0' }),
    embedder: parts[0].embedder,
    depth: DEPTH,
    systems
  };
  const out = resolve(values.out ?? resolve(root, `benchmark/public/${name}.json`));
  await mkdir(dirname(out), { recursive: true });
  const rows = questions.map(({ at: _, ...question }) => JSON.stringify(question));
  await writeFile(
    out,
    `${JSON.stringify(head).slice(0, -1)},"questions":[\n${rows.join(',\n')}\n]}\n`
  );
  process.stdout.write(`${questions.length} questions, ${systems.join(', ')}: ${out}\n`);
}

async function runPart(part, parts) {
  const load = (dist, file) => import(pathToFileURL(resolve(dist, 'store', file)).href);
  const dist = resolve(root, 'dist');
  const { createStore } = await load(dist, 'index.js');
  const { loadLocalModels } = await load(dist, 'local-models.js');
  const stop = (error) => {
    process.stderr.write(`The graphics card failed: ${error}\n`);
    process.exit(1);
  };
  const cpu = await loadLocalModels(values.models);
  const card = await loadLocalModels(values.models, {
    onGpuFailure: (error, inUse) => inUse && stop(error)
  });
  if (!cpu.readers.length) throw new Error('The reranker is not installed in the model folder.');
  const readers = { cpu: cpu.readers, ...(card.readers.length === 2 && { gpu: card.readers }) };

  // Chats repeat between the questions of LongMemEval, and each text needs one vector only.
  const vectors = new Map();
  const embed = async (texts) => {
    const fresh = [...new Set(texts)].filter((text) => !vectors.has(text));
    (await cpu.embed(fresh)).forEach((vector, i) => vectors.set(fresh[i], vector));
    return texts.map((text) => vectors.get(text));
  };
  const models = { ...cpu, embed };

  const old = values.previous && {
    ...(await load(values.previous, 'index.js')),
    ...(await load(values.previous, 'meta.js'))
  };
  const systems = ['words', ...(old ? ['previous'] : []), ...Object.keys(readers)];

  const set = await SETS[name].read(values.data);
  const mine = set.questions
    .map((question, at) => ({ ...question, at }))
    .filter(({ at }) => at % parts === part);
  const answers = [];
  for (const { id, records } of set.stores) {
    const questions = mine.filter((q) => q.store === id);
    if (!questions.length) continue;
    // A later record with the same ID replaces the earlier one.
    const rows = [...new Map(records.map((r) => [r.id, r])).values()].map((r, i) => ({
      id: r.id,
      entry: `mem_${String(i).padStart(26, '0')}`,
      title: r.title.trim().slice(0, 300) || '-',
      body: r.body.slice(0, 64_000) || '-'
    }));
    const store = fill(createStore(':memory:', { models }), rows);
    await store.prepare();
    const before = old && (await openPrevious(old, rows, embed));
    for (const { store: _, text, evidence, ...question } of questions) {
      const task = text.slice(0, 2000).trim();
      const ranks = {};
      const chats = {};
      for (const system of systems) {
        let found;
        if (system === 'previous') found = await before.rank(task);
        else {
          models.readers = readers[system] ?? cpu.readers;
          const { hits, note } = await store.recallFindings(
            {
              task,
              entryScope: SCOPE,
              maxHops: 0,
              strategy: system === 'words' ? 'lexical' : 'hybrid'
            },
            DEPTH + 1
          );
          if (note) throw new Error(note);
          found = hits.map((hit) => hit.entry.id);
        }
        // In ArguAna, the question itself is one of the records.
        const ranked = found
          .map((entry) => rows[Number(entry.slice(4))].id)
          .filter((record) => name !== 'arguana' || record !== question.id)
          .slice(0, DEPTH);
        ranks[system] = ranksOf(evidence, ranked);
        chats[system] = ranksOf(chatsOf(evidence), chatsOf(ranked));
      }
      answers.push({ ...question, evidence, ranks, ...(name === 'locomo' && { chats }) });
      if (answers.length % 50 === 0)
        process.stderr.write(`part ${part + 1}: ${answers.length} of ${mine.length}\n`);
    }
    store.close();
    before?.close();
  }
  process.send({ systems, embedder: cpu.key, questions: answers }, () => process.exit(0));
}

/** Writes the rows directly, because `write` would give each record its own date and ID. */
function fill(store, rows) {
  const insert = store.db.prepare(
    `INSERT INTO entries VALUES (?, 'observation', '${SCOPE}', ?, ?, 'benchmark', 0.5, '[]', ?, ?, NULL)`
  );
  store.db.transaction(() => {
    for (const { entry, title, body } of rows) insert.run(entry, title, body, DATE, DATE);
  })();
  return store;
}

/** The `meta` strategy of version 0.2.0, which was its default, with one vector per record. */
async function openPrevious({ createStore, MetaIndex }, rows, embed) {
  const store = fill(createStore(':memory:'), rows);
  const made = await embed(rows.map((r) => `${r.title}\n${r.body}`));
  const records = new Map(rows.map((r, i) => [r.entry, [...made[i]]]));
  const entries = rows.map(({ entry: id, title, body }) => ({
    id,
    kind: 'observation',
    scope: SCOPE,
    title,
    body,
    source: 'benchmark',
    trust: 0.5,
    tags: [],
    createdAt: DATE,
    updatedAt: DATE,
    supersededBy: null
  }));
  const index = new MetaIndex(entries, [], records);
  return {
    close: () => store.close(),
    async rank(task) {
      const [query] = await embed([task]);
      const vector = { records, query: [...query], status: 'local' };
      const request = { task, entryScope: SCOPE, strategy: 'meta', maxHops: 0 };
      return index.rank(request, store.metaLexical(task), vector).map((hit) => hit.id);
    }
  };
}
