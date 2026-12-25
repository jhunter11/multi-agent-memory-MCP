/**
 * The public question sets of `benchmark-public.mjs`, and the measures of `report-public.mjs`.
 *
 * Each set becomes stores of records with questions. A question names the records that hold
 * its evidence. Nothing here opens a network connection, so you download the files yourself.
 * docs/benchmark.md has the addresses.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const BEIR = 'https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/';
const beirFiles = (name, corpus, queries, labels) => ({
  [`${name}/corpus.jsonl`]: corpus,
  [`${name}/queries.jsonl`]: queries,
  [`${name}/qrels/test.tsv`]: labels
});

/** The files of each set below the data folder, with their SHA-256 hashes. */
export const SETS = {
  longmemeval: {
    title: 'LongMemEval-S',
    source:
      'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json',
    files: {
      'longmemeval_s_cleaned.json':
        'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442'
    },
    read: readLongMemEval
  },
  locomo: {
    title: 'LoCoMo',
    source:
      'https://raw.githubusercontent.com/snap-research/locomo/cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc/data/locomo10.json',
    files: {
      'locomo10.json': '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4'
    },
    read: readLoCoMo
  },
  arguana: {
    title: 'ArguAna',
    source: `${BEIR}arguana.zip`,
    files: beirFiles(
      'arguana',
      '0627982cec4ee896df6dc98604ef6b499c83fd87a19eaaeb3f23b88bbef6cbce',
      'f8b7c903f95d9a2d291de3915a8fac25085e9db679f19f59fea4145bfd1df618',
      '0c47b481fa8b47fb9ca5e74bc8a017bdea14518c0e4a5d21345291180b3aca76'
    ),
    read: (data) => readBeir(data, 'arguana', 'unseen')
  },
  scifact: {
    title: 'SciFact',
    source: `${BEIR}scifact.zip`,
    files: beirFiles(
      'scifact',
      'dec31c8182f3d744c7d2c09423756fd1d17cbef75808db13ba01cc0aab4d1ac6',
      '8ff84a7c903f722981cd8d595c022660140c51867b27608a6d4910db86080313',
      '0864bb985e0ca2367ba217977e72004d549054b2b06666ed9d4825ac7c21284c'
    ),
    read: (data) => readBeir(data, 'scifact', 'tuning')
  },
  nfcorpus: {
    title: 'NFCorpus',
    source: `${BEIR}nfcorpus.zip`,
    files: beirFiles(
      'nfcorpus',
      '10cc83ef1826b1425e6a87090b5140b39b27755d5a27e48215a88611c899991f',
      'd024e6621b84925d485ae473d316a0c3af31c62c8068a59fb29d22f7613aef2a',
      'f8fba6ef3d4dd9c3a242a8ba4ae38276fc3622fce7dcbae764766d564542fd2a'
    ),
    read: (data) => readBeir(data, 'nfcorpus', 'tuning')
  }
};

/** Stops when a file is missing or is not the file that the published results used. */
export async function checkFiles(name, data) {
  for (const [file, expected] of Object.entries(SETS[name].files)) {
    const hash = createHash('sha256');
    try {
      for await (const part of createReadStream(join(data, file))) hash.update(part);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`${join(data, file)} is missing. Get it from ${SETS[name].source}`);
    }
    if (hash.digest('hex') !== expected)
      throw new Error(`${join(data, file)} differs from the file of the published results.`);
  }
}

/** Settings came from the `tuning` questions. The hash decides, so nobody can pick them. */
const isTuning = (id) =>
  BigInt('0x' + createHash('sha256').update(`split1:${id}`).digest('hex')) % 1000n < 330n;
const TUNING_CONVERSATIONS = new Set([0, 3, 6]);

const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const lines = async (path) => (await readFile(path, 'utf8')).split('\n').filter(Boolean);

/**
 * One store for each question, one record for each chat session. A record holds the messages
 * of the user, as in the session index of the authors. The 30 questions without an answer
 * have no evidence to find.
 */
async function readLongMemEval(data) {
  const stores = [];
  const questions = [];
  for (const item of await json(join(data, 'longmemeval_s_cleaned.json'))) {
    const id = item.question_id;
    if (id.endsWith('_abs')) continue;
    const records = item.haystack_sessions.map((session, i) => ({
      id: item.haystack_session_ids[i],
      title: `Chat session ${item.haystack_dates[i]}`,
      body: session
        .filter((turn) => turn.role === 'user')
        .map((turn) => turn.content)
        .join('\n')
    }));
    const known = new Set(records.map((r) => r.id));
    stores.push({ id, records });
    questions.push({
      id,
      store: id,
      group: id,
      type: item.question_type,
      split: isTuning(id) ? 'tuning' : 'unseen',
      text: item.question,
      evidence: [...new Set(item.answer_session_ids)].filter((x) => known.has(x)).sort()
    });
  }
  return { stores, questions };
}

const LOCOMO_TYPES = { 1: 'multi-hop', 2: 'temporal', 3: 'open-domain', 4: 'single-hop' };

/**
 * One store for each conversation, one record for each turn. Category 5 has no answer,
 * and a few other questions name no evidence.
 */
async function readLoCoMo(data) {
  const stores = [];
  const questions = [];
  (await json(join(data, 'locomo10.json'))).forEach((item, n) => {
    const records = [];
    for (let k = 1; item.conversation[`session_${k}`]; k++)
      for (const turn of item.conversation[`session_${k}`])
        records.push({
          id: turn.dia_id,
          title: `${turn.speaker}, ${item.conversation[`session_${k}_date_time`]}`,
          body: turn.text + (turn.blip_caption ? ` [shared image: ${turn.blip_caption}]` : '')
        });
    const known = new Set(records.map((r) => r.id));
    stores.push({ id: item.sample_id, records });
    item.qa.forEach((qa, i) => {
      if (!LOCOMO_TYPES[qa.category]) return;
      const named = qa.evidence.flatMap((text) => text.match(/D\d+:\d+/g) ?? []);
      const evidence = [...new Set(named)].filter((x) => known.has(x)).sort();
      if (!evidence.length) return;
      questions.push({
        id: `${item.sample_id}-${i}`,
        store: item.sample_id,
        group: item.sample_id,
        type: LOCOMO_TYPES[qa.category],
        split: TUNING_CONVERSATIONS.has(n) ? 'tuning' : 'unseen',
        text: qa.question,
        evidence
      });
    });
  });
  return { stores, questions };
}

/** One store with all documents, and the test questions. Two sets helped to choose the settings. */
async function readBeir(data, name, split) {
  const records = (await lines(join(data, name, 'corpus.jsonl'))).map((line) => {
    const { _id: id, title, text } = JSON.parse(line);
    return { id, title: title || text.slice(0, 80), body: text || title };
  });
  const labels = new Map();
  for (const line of (await lines(join(data, name, 'qrels/test.tsv'))).slice(1)) {
    const [question, record, grade] = line.split('\t');
    if (Number(grade) <= 0) continue;
    if (!labels.has(question)) labels.set(question, new Map());
    labels.get(question).set(record, Number(grade));
  }
  const questions = [];
  for (const line of await lines(join(data, name, 'queries.jsonl'))) {
    const { _id: id, text } = JSON.parse(line);
    if (!labels.has(id)) continue;
    const evidence = [...labels.get(id).keys()].sort();
    const grades = evidence.map((record) => labels.get(id).get(record));
    questions.push({
      id,
      store: name,
      group: id,
      type: name,
      split,
      text,
      evidence,
      ...(grades.some((g) => g !== 1) && { grades })
    });
  }
  return { stores: [{ id: name, records }], questions };
}

/** The place of each piece of evidence in a ranked list, from 1. Zero means that it is absent. */
export const ranksOf = (evidence, ranked) => evidence.map((id) => ranked.indexOf(id) + 1);

/** 1 when the first `k` results contain all the evidence, or else 0. */
export const allFound = (ranks, k) => Number(ranks.every((rank) => rank > 0 && rank <= k));

/** Normalized discounted cumulative gain: evidence counts more near the top. */
export function ndcg(ranks, k, grades = ranks.map(() => 1)) {
  const gain = (grade, rank) => grade / Math.log2(rank + 1);
  const found = ranks.reduce((s, r, i) => s + (r > 0 && r <= k ? gain(grades[i], r) : 0), 0);
  const best = [...grades].sort((a, b) => b - a).slice(0, k);
  return found / best.reduce((s, grade, i) => s + gain(grade, i + 1), 0);
}
