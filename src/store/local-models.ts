import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import type { InferenceSession, Tensor } from 'onnxruntime-node';

/**
 * The models that recall runs on this machine.
 *
 * The embedder places a query near passages with the same meaning. A reranker
 * reads the query and a passage together, which is slower and much more exact,
 * so it only sees the best candidates. `scripts/prepare-meta.mjs` installs a small
 * reranker for the CPU. With a Windows graphics card, the shared recall process
 * runs two: the small one on more records, then a large one on the best of them.
 *
 * Nothing here opens a network connection. Keep `onnxruntime-node` at a version
 * without telemetry: 1.31.1 reports machine data to Microsoft. A test checks the binary.
 */

/** A text as numbers of the reranker vocabulary, without the marks around it. */
export type Tokens = Uint16Array;

/** One model that reads the query together with passages. */
export interface Reader {
  /** It reads at most this many of the best records. */
  depth: number;
  /** How many passages it reads of each: the nearest ones, or the best ones of the reader before. */
  passages: number;
  /** How much its scores count against the order before it, from 0 to 1. */
  weight: number;
  /** Its scores also compare passages of different queries. Automatic notes need that. */
  absolute?: boolean;
  /**
   * Higher is better. A reader takes as many of the first passages as it has room for,
   * so the result can be shorter.
   */
  score(query: Tokens, passages: readonly Tokens[]): Promise<number[]>;
}

export interface LocalModels {
  /** Names the embedding model and version. Vectors from another key are not comparable. */
  key: string;
  embed(texts: string[]): Promise<Float32Array[]>;
  tokenize(text: string): Tokens;
  /** Names the vocabulary of `tokenize`. */
  vocabulary: string;
  /** They read in this order. Empty without a reranker. */
  readers: readonly Reader[];
}

export const EMBEDDER = 'Xenova/all-MiniLM-L6-v2';
export const RERANKER = 'cross-encoder/ettin-reranker-17m-v1';
/** Uses the vocabulary of the small one. */
export const LARGE_RERANKER = 'cross-encoder/ettin-reranker-150m-v1';
/** Each reranker for the graphics card. The files come from `scripts/export-gpu-rerankers.py`. */
export const PACKED_FILE = 'onnx/packed_fp16.onnx';
export const DIMENSIONS = 384;
const MAX_TOKENS = 512;
const BATCH = 16;

// The tuning questions in docs/benchmark.md chose these numbers.
const CPU_READER = { depth: 30, passages: 2, weight: 0.5 };

/**
 * The graphics card plans its work again for each new input shape, which costs more
 * than the work. So every run has the same shape: rows of one width, with several
 * query-passage pairs in each. The model lets a pair attend only to itself.
 */
const ROW_TOKENS = 512;
const ROW_PAIRS = 8;
/**
 * Each reader takes as many passages as fit into its runs, so its time has a limit.
 * More rows in one run save a little time and need much more graphics memory.
 */
type GpuPlan = Omit<Reader, 'score'> & { runs: number; rowsPerRun: number };
const GPU_FIRST: GpuPlan = { depth: 200, passages: 3, weight: 0.5, runs: 6, rowsPerRun: 8 };
const GPU_SECOND: GpuPlan = {
  depth: 64,
  passages: 1,
  weight: 0.8,
  absolute: true,
  runs: 4,
  rowsPerRun: 4
};
/** A card that is full or lost can stall. */
const GPU_LIMIT_MS = 6000;

type Runtime = typeof import('onnxruntime-node');
type Encoder = (text: string, options?: object) => number[];
interface Marks {
  start: number;
  end: number;
  pad: number;
}

const json = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

async function openTokenizer(root: string): Promise<Encoder> {
  const { Tokenizer } = await import('@huggingface/tokenizers');
  const [vocabulary, config] = await Promise.all([
    json(join(root, 'tokenizer.json')),
    json(join(root, 'tokenizer_config.json'))
  ]);
  const tokenizer = new Tokenizer(vocabulary, config);
  return (text, options) => tokenizer.encode(text, options).ids;
}

const openModel = (
  ort: Runtime,
  path: string,
  options: InferenceSession.SessionOptions = {}
): Promise<InferenceSession> =>
  ort.InferenceSession.create(path, {
    // Several agents can recall at once, so one recall never takes every core.
    intraOpNumThreads: Math.max(1, Math.min(4, availableParallelism() >> 1)),
    logSeverityLevel: 3,
    ...options
  });

/** The query and a passage as one input. A long query leaves at least half of the room. */
export function joinPair(query: Tokens, passage: Tokens, { start, end }: Marks): number[] {
  const asked = query.subarray(0, MAX_TOKENS / 2 - 2);
  const room = MAX_TOKENS - asked.length - 3;
  return [start, ...asked, end, ...passage.subarray(0, room), end];
}

/** Runs one padded batch of a CPU model, which returns batch x width x size. */
async function run(ort: Runtime, session: InferenceSession, rows: number[][], pad: number) {
  const width = Math.max(...rows.map((r) => r.length));
  const ids = new BigInt64Array(rows.length * width).fill(BigInt(pad));
  const mask = new BigInt64Array(rows.length * width);
  rows.forEach((row, i) =>
    row.forEach((id, j) => {
      ids[i * width + j] = BigInt(id);
      mask[i * width + j] = 1n;
    })
  );
  const dims = [rows.length, width];
  const feeds: Record<string, Tensor> = {
    input_ids: new ort.Tensor('int64', ids, dims),
    attention_mask: new ort.Tensor('int64', mask, dims)
  };
  if (session.inputNames.includes('token_type_ids'))
    feeds['token_type_ids'] = new ort.Tensor('int64', new BigInt64Array(ids.length), dims);
  const output = (await session.run(feeds))[session.outputNames[0]!]!;
  return { data: output.data as Float32Array, width, size: output.dims[2]! };
}

/** Batches texts of similar length, because padding costs as much as text. */
async function batched<T>(rows: number[][], work: (batch: number[][]) => Promise<T[]>) {
  const order = rows.map((_, i) => i).sort((a, b) => rows[a]!.length - rows[b]!.length);
  const out: T[] = new Array(rows.length);
  for (let i = 0; i < order.length; i += BATCH) {
    const batch = order.slice(i, i + BATCH);
    (await work(batch.map((n) => rows[n]!))).forEach((value, j) => (out[batch[j]!] = value));
  }
  return out;
}

async function loadEmbedder(ort: Runtime, root: string): Promise<LocalModels['embed']> {
  const [encode, session] = await Promise.all([
    openTokenizer(root),
    openModel(ort, join(root, 'onnx/model_quantized.onnx'))
  ]);
  return (texts) =>
    batched(
      texts.map((t) => encode(t, { truncation: true, max_length: MAX_TOKENS })),
      async (rows) => {
        const { data, width, size } = await run(ort, session, rows, 0);
        if (size !== DIMENSIONS) throw new Error(`Embedding size ${size} is not ${DIMENSIONS}`);
        return rows.map((row, i) => {
          const sum = new Float32Array(size);
          for (let t = 0; t < row.length; t++)
            for (let k = 0; k < size; k++) sum[k]! += data[(i * width + t) * size + k]!;
          let length = 0;
          for (const x of sum) length += x * x;
          length = Math.sqrt(length);
          if (!Number.isFinite(length) || length === 0) throw new Error('Invalid embedding');
          return sum.map((x) => x / length);
        });
      }
    );
}

/** Reads the float32 tensors of a small safetensors file. */
async function tensors(path: string): Promise<Record<string, Float32Array>> {
  const file = await readFile(path);
  const start = 8 + Number(file.readBigUInt64LE(0));
  const header = JSON.parse(file.toString('utf8', 8, start)) as Record<
    string,
    { dtype: string; data_offsets: [number, number] }
  >;
  const out: Record<string, Float32Array> = {};
  for (const [name, tensor] of Object.entries(header)) {
    if (name === '__metadata__') continue;
    if (tensor.dtype !== 'F32') throw new Error(`${path}: ${name} is not float32`);
    const [from, to] = tensor.data_offsets;
    out[name] = new Float32Array(new Uint8Array(file.subarray(start + from, start + to)).buffer);
  }
  return out;
}
const erf = (x: number): number => {
  // Abramowitz and Stegun 7.1.26, error below 1.5e-7.
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const tail =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
    t *
    Math.exp(-x * x);
  return x < 0 ? tail - 1 : 1 - tail;
};
const gelu = (x: number): number => 0.5 * x * (1 + erf(x / Math.SQRT2));

/**
 * The published ONNX file ends at the token vectors. The scoring head is three
 * small layers in separate files: dense with GELU, layer norm, dense to one number.
 */
async function loadCpuReader(ort: Runtime, root: string, marks: Marks): Promise<Reader> {
  const [session, dense, norm, last] = await Promise.all([
    openModel(ort, join(root, 'onnx/model.onnx')),
    tensors(join(root, '2_Dense/model.safetensors')),
    tensors(join(root, '3_LayerNorm/model.safetensors')),
    tensors(join(root, '4_Dense/model.safetensors'))
  ]);
  const w1 = dense['linear.weight']!;
  const [scale, shift] = [norm['norm.weight']!, norm['norm.bias']!];
  const [w2, b2] = [last['linear.weight']!, last['linear.bias']!];
  return {
    ...CPU_READER,
    score: (query, passages) =>
      batched(
        passages.map((p) => joinPair(query, p, marks)),
        async (rows) => {
          const { data, width, size } = await run(ort, session, rows, marks.pad);
          return rows.map((_, i) => {
            const h = new Float64Array(size);
            for (let r = 0; r < size; r++) {
              let sum = 0;
              for (let k = 0; k < size; k++) sum += w1[r * size + k]! * data[i * width * size + k]!;
              h[r] = gelu(sum);
            }
            const mean = h.reduce((s, x) => s + x, 0) / size;
            const spread = Math.sqrt(h.reduce((s, x) => s + (x - mean) ** 2, 0) / size + 1e-5);
            let score = b2[0]!;
            for (let k = 0; k < size; k++)
              score += w2[k]! * (((h[k]! - mean) / spread) * scale[k]! + shift[k]!);
            if (!Number.isFinite(score)) throw new Error('Invalid reranker score');
            return score;
          });
        }
      )
  };
}

/** Puts pairs into rows, the longest first, each into the first row that has room. */
function pack(lengths: readonly number[]): number[][] {
  const rows: { pairs: number[]; used: number }[] = [];
  for (const n of lengths.map((_, i) => i).sort((a, b) => lengths[b]! - lengths[a]!)) {
    const length = lengths[n]!;
    const row = rows.find((r) => r.pairs.length < ROW_PAIRS && r.used + length <= ROW_TOKENS);
    if (row) {
      row.pairs.push(n);
      row.used += length;
    } else rows.push({ pairs: [n], used: length });
  }
  return rows.map((r) => r.pairs);
}

/** Rows with all pairs, or with as many of the first ones as fit into this many rows. */
export function packRows(lengths: readonly number[], limit: number): number[][] {
  let rows = pack(lengths);
  if (rows.length <= limit) return rows;
  let [fits, tooMany] = [0, lengths.length];
  while (tooMany - fits > 1) {
    const count = (fits + tooMany) >> 1;
    const fewer = pack(lengths.slice(0, count));
    if (fewer.length <= limit) [fits, rows] = [count, fewer];
    else tooMany = count;
  }
  return rows;
}

async function loadGpuReader(
  ort: Runtime,
  path: string,
  marks: Marks,
  { runs, rowsPerRun, ...plan }: GpuPlan
): Promise<Reader> {
  const session = await openModel(ort, path, {
    executionProviders: ['dml'],
    enableMemPattern: false
  });
  const dims = [rowsPerRun, ROW_TOKENS];
  const runRows = async (rows: number[][], pairs: number[][], scores: number[]) => {
    const ids = new BigInt64Array(rowsPerRun * ROW_TOKENS).fill(BigInt(marks.pad));
    /** The number of the pair that a token belongs to. Padding has 0. */
    const segment = new BigInt64Array(rowsPerRun * ROW_TOKENS);
    rows.forEach((row, r) => {
      let at = r * ROW_TOKENS;
      row.forEach((n, slot) => {
        for (const id of pairs[n]!) {
          ids[at] = BigInt(id);
          segment[at++] = BigInt(slot + 1);
        }
      });
    });
    const { score } = await session.run({
      input_ids: new ort.Tensor('int64', ids, dims),
      segment: new ort.Tensor('int64', segment, dims)
    });
    const values = score!.data as Float32Array;
    rows.forEach((row, r) =>
      row.forEach((n, slot) => {
        const value = values[r * ROW_PAIRS + slot]!;
        if (!Number.isFinite(value)) throw new Error('Invalid reranker score');
        scores[n] = value;
      })
    );
  };
  // The first run compiles the model for the card, so do it before a query waits.
  await runRows([], [], []);
  return {
    ...plan,
    async score(query, passages) {
      const pairs = passages.map((p) => joinPair(query, p, marks));
      const rows = packRows(
        pairs.map((p) => p.length),
        runs * rowsPerRun
      );
      const scores: number[] = [];
      for (let i = 0; i < rows.length; i += rowsPerRun)
        await runRows(rows.slice(i, i + rowsPerRun), pairs, scores);
      return scores;
    }
  };
}

/** Both rerankers on the graphics card, or undefined when their files are not installed. */
async function loadGpuReaders(
  ort: Runtime,
  modelRoot: string,
  marks: Marks,
  onFailure: NonNullable<LoadOptions['onGpuFailure']>
): Promise<Reader[] | undefined> {
  const [small, large] = [RERANKER, LARGE_RERANKER].map((n) => join(modelRoot, n, PACKED_FILE));
  if (process.platform !== 'win32' || !existsSync(small!) || !existsSync(large!)) return undefined;
  const readers = await Promise.all([
    loadGpuReader(ort, small!, marks, GPU_FIRST),
    loadGpuReader(ort, large!, marks, GPU_SECOND)
  ]);
  return readers.map((reader) => ({
    ...reader,
    score: (query, passages) =>
      within(reader.score(query, passages), GPU_LIMIT_MS).catch((error: unknown) => {
        onFailure(error, true);
        throw error;
      })
  }));
}

export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const warn = (what: string, error: unknown): void =>
  void process.stderr.write(`${what}: ${error instanceof Error ? error.message : String(error)}\n`);

export interface LoadOptions {
  /**
   * Allows the graphics card. Only a process that stays open should pass it, because the
   * card takes seconds to start. `inUse` is false when it did not start, and the CPU works.
   */
  onGpuFailure?: (error: unknown, inUse: boolean) => void;
}

/** Loads the models. A missing or broken reranker leaves the embedder in use. */
export async function loadLocalModels(
  modelRoot: string,
  { onGpuFailure }: LoadOptions = {}
): Promise<LocalModels> {
  const ort = await import('onnxruntime-node');
  const root = join(modelRoot, RERANKER);
  const loadReaders = async () => {
    const [encode, config] = await Promise.all([
      openTokenizer(root),
      json(join(root, 'config.json')) as Promise<Record<string, number>>
    ]);
    const marks: Marks = {
      start: config['cls_token_id']!,
      end: config['sep_token_id']!,
      pad: config['pad_token_id']!
    };
    let readers: Reader[] | undefined;
    if (onGpuFailure)
      readers = await within(
        loadGpuReaders(ort, modelRoot, marks, onGpuFailure),
        5 * GPU_LIMIT_MS
      ).catch((error: unknown) => {
        warn('The graphics card is not in use', error);
        onGpuFailure(error, false);
        return undefined;
      });
    return { encode, readers: readers ?? [await loadCpuReader(ort, root, marks)] };
  };
  const [file, embed, reranking] = await Promise.all([
    readFile(join(modelRoot, EMBEDDER, 'onnx/model_quantized.onnx')),
    loadEmbedder(ort, join(modelRoot, EMBEDDER)),
    loadReaders().catch((error: unknown) => void warn('Local reranker unavailable', error))
  ]);
  return {
    key: `minilm:${createHash('sha256').update(file).digest('hex')}`,
    embed,
    tokenize: (text) =>
      Uint16Array.from(reranking?.encode(text, { add_special_tokens: false }) ?? []),
    vocabulary: RERANKER,
    readers: reranking?.readers ?? []
  };
}
