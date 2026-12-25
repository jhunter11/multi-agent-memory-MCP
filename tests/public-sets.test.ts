import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// @ts-expect-error The benchmark scripts have no type declarations.
import * as sets from '../scripts/public-sets.mjs';

const { SETS, allFound, checkFiles, ndcg, ranksOf } = sets;

async function withFiles(files: Record<string, unknown>, work: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'public-sets-'));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(join(dir, file, '..'), { recursive: true });
      const text = typeof content === 'string' ? content : JSON.stringify(content);
      await writeFile(join(dir, file), text);
    }
    await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the measures follow their definitions', () => {
  assert.deepEqual(ranksOf(['a', 'b', 'c'], ['b', 'x', 'a']), [3, 1, 0]);
  assert.equal(allFound([3, 1], 5), 1);
  assert.equal(allFound([3, 6], 5), 0);
  assert.equal(allFound([3, 0], 5), 0);
  assert.equal(ndcg([1, 2], 10), 1);
  assert.equal(ndcg([0, 11], 10), 0);
  assert.equal(ndcg([3], 10), 0.5);
  // The better grade is at place 2, so the gain is (1 + 2 / log2(3)) of the best (2 + 1 / log2(3)).
  const best = 2 + 1 / Math.log2(3);
  assert.ok(Math.abs(ndcg([1, 2], 10, [1, 2]) - (1 + 2 / Math.log2(3)) / best) < 1e-12);
});

test('LongMemEval keeps the user side and drops questions without an answer', async () => {
  const item = {
    question_id: 'q1',
    question_type: 'multi-session',
    question: 'Which plant?',
    haystack_session_ids: ['s1', 's2'],
    haystack_dates: ['2023/05/01', '2023/05/02'],
    haystack_sessions: [
      [
        { role: 'user', content: 'I bought a fern.' },
        { role: 'assistant', content: 'Nice.' },
        { role: 'user', content: 'It is green.' }
      ],
      [{ role: 'user', content: 'Hello.' }]
    ],
    answer_session_ids: ['s1', 'gone']
  };
  const items = [item, { ...item, question_id: 'q2_abs' }];
  await withFiles({ 'longmemeval_s_cleaned.json': items }, async (dir) => {
    const { stores, questions } = await SETS.longmemeval.read(dir);
    assert.equal(stores.length, 1);
    assert.equal(stores[0].records[0].body, 'I bought a fern.\nIt is green.');
    assert.equal(questions.length, 1);
    assert.deepEqual(questions[0].evidence, ['s1']);
  });
});

test('LoCoMo gives one record per turn and skips questions without evidence', async () => {
  const turn = { speaker: 'Ann', dia_id: 'D1:1', text: 'Look!', blip_caption: 'a red car' };
  const qa = { question: 'Which car?', answer: 'red', evidence: ['D1:1; D9:9'], category: 1 };
  const item = {
    sample_id: 'conv-1',
    conversation: { session_1_date_time: '8 May', session_1: [turn] },
    qa: [qa, { ...qa, category: 5 }, { ...qa, evidence: [] }]
  };
  await withFiles({ 'locomo10.json': [item, item] }, async (dir) => {
    const { stores, questions } = await SETS.locomo.read(dir);
    assert.deepEqual(stores[0].records, [
      { id: 'D1:1', title: 'Ann, 8 May', body: 'Look! [shared image: a red car]' }
    ]);
    assert.deepEqual(
      questions.map((q: { split: string; type: string }) => [q.split, q.type]),
      [
        ['tuning', 'multi-hop'],
        ['unseen', 'multi-hop']
      ]
    );
    assert.deepEqual(questions[0].evidence, ['D1:1']);
  });
});

test('a missing file names its source, and a changed file stops the run', async () => {
  await withFiles({}, async (dir) => {
    await assert.rejects(checkFiles('locomo', dir), /is missing\. Get it from https:/u);
  });
  await withFiles({ 'locomo10.json': '[]' }, async (dir) => {
    await assert.rejects(checkFiles('locomo', dir), /differs from the file/u);
  });
});
