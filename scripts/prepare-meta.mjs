// Sets up the local models and the passage index of one database.
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { stopShared } from '../dist/mcp/shared-process.js';
import { createStore } from '../dist/store/index.js';
import { EMBEDDER, RERANKER } from '../dist/store/local-models.js';
import { readMetaSettings } from '../dist/store/settings.js';

/** Each file at a fixed revision, with its SHA-256. A changed file stops the setup. */
const MODELS = [
  {
    name: EMBEDDER,
    revision: '751bff37182d3f1213fa05d7196b954e230abad9',
    files: {
      'config.json': '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7',
      'tokenizer.json': 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
      'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
      'onnx/model_quantized.onnx':
        'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1'
    }
  },
  {
    name: RERANKER,
    revision: '9e4aa35321a6dd1a43ca313f500c4b4f7cfb5cc6',
    files: {
      'config.json': 'f83c222e8684701525bfa5e0aaa2371724974dc7fb728174cca02e280feda1ad',
      'tokenizer.json': '28c5e078e4c52aa37cf0e6de1a212878f3dbd58dd1c70466298efe0b6b86db35',
      'tokenizer_config.json': '2b85302525d8c528a9e1fbaea2733472bd00d4755eae881441c8c52b90e2d600',
      'onnx/model.onnx': '2a375ccea150a4df925a47884b510eeb4bd6227ca6fffdbbc62ca2284bfe6211',
      '2_Dense/config.json': 'acea183be3358e74570d01645bf1688fea67bd54cb3043b46c4a898950f43462',
      '2_Dense/model.safetensors':
        '85e9596d9250a871deb159fb5db6979e910b4cf181d05c806733c49bc43d47c8',
      '3_LayerNorm/config.json': 'd0db57df3d6d4cce730fd010f7dadbd6b3ad36277c9e66cb2077ebcbe68f8b75',
      '3_LayerNorm/model.safetensors':
        'de99fa351fb4badb74b56e85fa70b5bbd3fcf4d0e74de79eb749dba1e9e28b4a',
      '4_Dense/config.json': 'b6e9ce4b52d9801d2d2dcc9da7bbcfbb75aae11aefe616af75d1f58f8cc2482b',
      '4_Dense/model.safetensors':
        '654827171b89c76d19d663162243f38d63d1ba812ac1ec9c1b36512f1a8e9ce8'
    }
  }
];

const usage =
  'Usage: node scripts/prepare-meta.mjs --db ABSOLUTE_PATH [--model-root DIRECTORY] [--download] [--strategy hybrid|lexical]';
const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    'model-root': { type: 'string' },
    download: { type: 'boolean' },
    strategy: { type: 'string' },
    help: { type: 'boolean' }
  }
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!values.db) throw new Error(usage);
const strategy = values.strategy ?? 'hybrid';
if (!['hybrid', 'lexical'].includes(strategy)) throw new Error(`Invalid strategy. ${usage}`);
const dbPath = resolve(values.db);
await access(dbPath);
const settings = await readMetaSettings(dbPath);
const root = values['model-root'] ?? settings.modelRoot;
if (values.download && !root) throw new Error('--download requires --model-root');
const modelRoot = root && resolve(root);

const backup = `${dbPath}.${new Date().toISOString().replaceAll(':', '-')}.backup`;
const db = new Database(dbPath, { readonly: true });
try {
  await db.backup(backup);
} finally {
  db.close();
}
const copy = new Database(backup, { readonly: true });
try {
  if (copy.pragma('integrity_check', { simple: true }) !== 'ok')
    throw new Error('Backup integrity check failed');
} finally {
  copy.close();
}
await writeWhole(`${backup}.meta.json`, JSON.stringify(settings));

if (modelRoot && strategy === 'hybrid') for (const model of MODELS) await install(model);

const result = { embedded: 0, removed: 0 };
if (modelRoot && strategy === 'hybrid') {
  // The settings do not name this folder yet. The environment stays as it is, because it
  // is part of the name of the shared process.
  const store = createStore(dbPath, { modelRoot });
  try {
    const { problems, ...counts } = await store.prepare();
    if (problems.length) throw new Error(problems.join(' '));
    Object.assign(result, counts);
  } finally {
    store.close();
  }
}
// Version 0.2.0 reads this file too and only knows the hybrid ranking as `meta`.
const saved = { strategy: strategy === 'hybrid' ? 'meta' : strategy };
await writeWhole(
  `${dbPath}.meta.json`,
  JSON.stringify({ ...settings, ...saved, ...(modelRoot ? { modelRoot } : {}) })
);
// It holds the models that it found when it started. The next recall starts a new one.
const stoppedSharedProcess = await stopShared();
process.stdout.write(
  JSON.stringify({
    ok: true,
    backup,
    settings: `${dbPath}.meta.json`,
    vectors: Boolean(modelRoot && strategy === 'hybrid'),
    ...result,
    strategy,
    stoppedSharedProcess,
    reloadClients: true
  }) + '\n'
);

/** Makes sure that every model file is the pinned one. Only `--download` uses the network. */
async function install({ name, revision, files }) {
  for (const [file, sha256] of Object.entries(files)) {
    const path = join(modelRoot, name, file);
    const present = await readFile(path).catch(() => null);
    if (present && hash(present) === sha256) continue;
    if (!values.download)
      throw new Error(`${present ? 'Changed' : 'Missing'} model file: ${path}. Add --download.`);
    const response = await fetch(`https://huggingface.co/${name}/resolve/${revision}/${file}`);
    if (!response.ok) throw new Error(`Download failed (${response.status}): ${name}/${file}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== sha256) throw new Error(`Unexpected content: ${name}/${file}`);
    await writeWhole(path, bytes);
  }
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A reader never sees half a file. */
async function writeWhole(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
}
