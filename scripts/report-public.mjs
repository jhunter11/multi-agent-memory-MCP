/**
 * Computes the tables of docs/benchmark.md and README.md from the saved ranks in
 * benchmark/public.
 * It needs no model and no question set.
 *
 * node scripts/report-public.mjs           prints the tables
 * node scripts/report-public.mjs --write   puts them into the two pages
 * node scripts/report-public.mjs --check   fails if a page has other numbers
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { SETS, allFound, ndcg } from './public-sets.mjs';

const [START, END] = ['<!-- public results: start -->', '<!-- public results: end -->'];
const COLUMNS = {
  words: 'Words only',
  previous: '0.2.0',
  cpu: '0.5.0, processor',
  gpu: '0.5.0, graphics card'
};
const SYSTEMS = Object.keys(COLUMNS);

const results = {};
for (const name of Object.keys(SETS)) {
  const file = new URL(`../benchmark/public/${name}.json`, import.meta.url);
  if (!existsSync(file)) continue;
  const saved = JSON.parse(await readFile(file, 'utf8'));
  for (const system of SYSTEMS)
    if (!saved.systems.includes(system)) throw new Error(`${name} has no result for ${system}`);
  results[name] = saved.questions;
}

const mean = (values) => values.reduce((s, v) => s + v, 0) / values.length;
const quality = (system) => (q) => 100 * ndcg(q.ranks[system], 10, q.grades);
const complete = (system) => (q) => 100 * allFound(q.ranks[system], 5);
const completeChats = (system) => (q) => 100 * allFound(q.chats[system], 5);
/** Without the tuning questions, except in the sets that have no others. */
const fair = (name) => {
  const unseen = results[name].filter((q) => q.split === 'unseen');
  return unseen.length ? unseen : results[name];
};
const title = (name) =>
  SETS[name].title + (results[name].some((q) => q.split === 'unseen') ? '' : ' (tuned)');

/** Small, fast and repeatable random numbers (mulberry32). */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The mean change per question with its 95% bootstrap interval. It draws whole groups,
 * because the questions about one conversation depend on each other.
 */
function change(questions, before, after) {
  const groups = new Map();
  for (const q of questions) {
    const group = groups.get(q.group) ?? { sum: 0, count: 0 };
    group.sum += after(q) - before(q);
    group.count++;
    groups.set(q.group, group);
  }
  const all = [...groups.values()];
  const next = random(1);
  const means = Array.from({ length: 10_000 }, () => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < all.length; i++) {
      const group = all[Math.floor(next() * all.length)];
      sum += group.sum;
      count += group.count;
    }
    return sum / count;
  }).sort((a, b) => a - b);
  const signed = (v) => (v < 0 ? '' : '+') + v.toFixed(1);
  const centre = mean(questions.map((q) => after(q) - before(q)));
  return `${signed(centre)} (${signed(means[249])} to ${signed(means[9749])})`;
}

const count = (n) => n.toLocaleString('en-US');
const table = (head, rows) =>
  [head, head.map((_, i) => (i ? '---:' : '---')), ...rows]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n');
const scores = (questions, measure) =>
  SYSTEMS.map((system) => mean(questions.map(measure(system))).toFixed(1));

const names = Object.keys(results);
const headings = Object.values(COLUMNS);
const { locomo, longmemeval } = results;
/** Where the last piece of evidence is, for a question that needs at most five. */
const PLACES = [
  ['First 5', (rank) => rank <= 5],
  ['6 to 10', (rank) => rank <= 10],
  ['11 to 100', (rank) => rank <= 100],
  ['Not in the first 100', () => true]
];
const places = (questions) => {
  const counts = PLACES.map(() => 0);
  for (const { ranks } of questions) {
    const last = Math.max(...ranks.gpu.map((rank) => rank || Infinity));
    counts[PLACES.findIndex(([, fits]) => fits(last))]++;
  }
  return counts.map((n) => ((100 * n) / questions.length).toFixed(1));
};
const possible = (questions) => questions.filter((q) => q.evidence.length <= 5);
const types = [...new Set(locomo.map((q) => q.type))].sort();
const tables = [
  '**Ranking quality (nDCG@10):**',
  table(
    ['Set', 'Questions', ...headings],
    names.map((name) => {
      const questions = fair(name);
      return [title(name), count(questions.length), ...scores(questions, quality)];
    })
  ),
  '**Change of that quality with the graphics card, and its 95% interval:**',
  table(
    ['Set', 'From 0.2.0', 'From 0.5.0 on the processor'],
    names.map((name) => [
      title(name),
      ...['previous', 'cpu'].map((before) => change(fair(name), quality(before), quality('gpu')))
    ])
  ),
  '**Questions with all the evidence in the first five results, in percent, all questions:**',
  table(
    ['Set', 'Questions', ...headings],
    [
      ['LongMemEval-S, by chat', count(longmemeval.length), ...scores(longmemeval, complete)],
      ['LoCoMo, by message', count(locomo.length), ...scores(locomo, complete)],
      ['LoCoMo, by chat', count(locomo.length), ...scores(locomo, completeChats)]
    ]
  ),
  '**LoCoMo by type of question, same measure, by message:**',
  table(
    ['Type', 'Questions', ...headings],
    types.map((type) => {
      const questions = locomo.filter((q) => q.type === type);
      return [type, count(questions.length), ...scores(questions, complete)];
    })
  ),
  '**Place of the last piece of evidence with the graphics card, in percent of the questions that need five or fewer:**',
  table(
    ['Questions', 'Number', ...PLACES.map(([label]) => label)],
    [
      ['LongMemEval-S', longmemeval],
      ['LoCoMo', locomo],
      ...types.map((type) => [`LoCoMo, ${type}`, locomo.filter((q) => q.type === type)])
    ].map(([label, all]) => [label, count(possible(all).length), ...places(possible(all))])
  )
].join('\n\n');

const summary = table(
  ['Test', 'Questions', ...headings],
  [
    ...['longmemeval', 'locomo'].map((name) => {
      const questions = fair(name);
      const label = `${SETS[name].title}, ranking quality`;
      return [label, count(questions.length), ...scores(questions, quality)];
    }),
    ['LongMemEval-S, all evidence', count(longmemeval.length), ...scores(longmemeval, complete)],
    ['LoCoMo, all evidence', count(locomo.length), ...scores(locomo, complete)]
  ]
);

/** The formatter pads the columns, so only the content counts. */
const content = (text) => text.replace(/\s+/g, ' ').replace(/-{3,}/g, '---');
for (const [name, wanted] of [
  ['docs/benchmark.md', tables],
  ['README.md', summary]
]) {
  const file = fileURLToPath(new URL(`../${name}`, import.meta.url));
  const page = await readFile(file, 'utf8');
  const [from, to] = [page.indexOf(START), page.indexOf(END)];
  if (from < 0 || to < from) throw new Error(`${name} has no place for the results`);
  if (process.argv.includes('--write')) {
    await writeFile(
      file,
      `${page.slice(0, from + START.length)}\n\n${wanted}\n\n${page.slice(to)}`
    );
    process.stdout.write(`Updated ${name}. Run npm run format.\n`);
  } else if (process.argv.includes('--check')) {
    if (content(page.slice(from + START.length, to)) !== content(`\n${wanted}\n`))
      throw new Error(`${name} differs from benchmark/public. Run report:public -- --write.`);
    process.stdout.write(`${name} agrees with ${names.length} result files\n`);
  } else process.stdout.write(`${wanted}\n\n`);
}
