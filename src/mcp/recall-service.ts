/**
 * One process that answers the recalls of every agent on this computer.
 *
 * Loading the models takes longer than using them, so this process keeps them, and
 * only one copy uses the graphics card. The first client that needs it starts it.
 * It stops by itself when nobody asks for a while.
 *
 * It may stop at any moment. A client that gets no answer does the recall alone, so
 * every problem here has the same remedy: exit, and let the next recall start again.
 */
import { createServer, type Socket } from 'node:net';
import { parseArgs } from 'node:util';
import { createStore } from '../store/index.js';
import { loadLocalModels, within, type LocalModels } from '../store/local-models.js';
import { findNotes, type NotesRequest } from '../store/notes.js';
import type { SqliteMemoryStore } from '../store/sqlite-store.js';
import { isRecallTool, type RecallJob } from './recall-process.js';
import type { Reply } from './shared-process.js';
import { callTool, createToolContext, describeError, toolError, type ToolResult } from './tools.js';
import { endWhenStuck } from './watchdog.js';

const MAX_JOB_BYTES = 1_000_000;
/** Every client has given up by then, so something is stuck. */
const JOB_LIMIT_MS = 60_000;
/** Longer than the slowest start of a model, which blocks the main thread too. */
const STUCK_MS = 30_000;

const { values } = parseArgs({
  options: {
    pipe: { type: 'string' },
    db: { type: 'string' },
    /** How long to wait for the next recall, and for the first one, in milliseconds. */
    idle: { type: 'string', default: String(30 * 60_000) },
    unused: { type: 'string', default: String(5 * 60_000) },
    /** When to ask a graphics card again that did not start. */
    retry: { type: 'string', default: String(10 * 60_000) }
  }
});

const log = (message: string): void =>
  void process.stderr.write(`${new Date().toISOString()} ${message}\n`);
const fail = (error: unknown): never => {
  log(`stops after a failure: ${describeError(error)}`);
  process.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
endWhenStuck(STUCK_MS);

function onGpuFailure(error: unknown, inUse: boolean): void {
  if (inUse) fail(error);
  // A game can fill the card for a while. The next process asks it again.
  setTimeout(stop, Number(values.retry), 'the graphics card can be free again');
}

/** Stores of different databases share the models. */
const models = new Map<string, Promise<LocalModels>>();
const loadModels = (root: string): Promise<LocalModels> => {
  let loading = models.get(root);
  if (!loading) {
    loading = loadLocalModels(root, { onGpuFailure });
    models.set(root, loading);
    loading.catch(() => models.delete(root));
  }
  return loading;
};
const stores = new Map<string, SqliteMemoryStore>();
function openStore(dbPath: string): SqliteMemoryStore {
  let store = stores.get(dbPath);
  if (!store) stores.set(dbPath, (store = createStore(dbPath, { loadModels })));
  return store;
}

async function answer(job: RecallJob): Promise<ToolResult> {
  if (!isRecallTool(job.tool)) return toolError('This process only answers recalls.');
  try {
    const context = createToolContext(openStore(job.dbPath), {
      origin: job.origin,
      exportDirectory: job.exportDirectory
    });
    return await callTool(job.tool, context, job.args);
  } catch (error) {
    return toolError(`${job.tool} failed: ${describeError(error)}`);
  }
}

/** What a client sends: a recall, a message that wants notes, or the end of this process. */
interface Message {
  job?: RecallJob;
  notes?: NotesRequest & { dbPath: string };
  stop?: true;
}
async function work({ job, notes }: Message): Promise<Reply> {
  if (job) return { result: await answer(job) };
  if (!notes) return {};
  try {
    return { result: await findNotes(openStore(notes.dbPath), notes) };
  } catch (error) {
    return { error: describeError(error) };
  }
}

let jobs = 0;
let served = false;
let timer: NodeJS.Timeout | undefined;
function stop(reason: string): void {
  log(`stops: ${reason}`);
  // The name is free at once, and clients that are connected still get their answer.
  server.close(() => {
    for (const store of stores.values()) store.close();
    process.exit(0);
  });
}
function wait(): void {
  clearTimeout(timer);
  if (!jobs) timer = setTimeout(stop, Number(served ? values.idle : values.unused), 'not in use');
}

/** A connection carries one line with a message, and one line with the answer. */
async function serve(socket: Socket): Promise<void> {
  let text = '';
  for await (const chunk of socket.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
    text += chunk as string;
    if (text.endsWith('\n') || text.length > MAX_JOB_BYTES) break;
  }
  if (!text.endsWith('\n')) return;
  const message = JSON.parse(text) as Message;
  if (message.stop) stop('a client asked for it');
  else served = true;
  const reply = await within(work(message), JOB_LIMIT_MS).catch(fail);
  if (!socket.destroyed) socket.end(JSON.stringify(reply) + '\n');
}

const server = createServer({ allowHalfOpen: true }, (socket) => {
  jobs++;
  clearTimeout(timer);
  socket.on('error', () => socket.destroy());
  // A client that sends nothing must not keep this process.
  socket.setTimeout(JOB_LIMIT_MS, () => socket.destroy());
  serve(socket)
    .catch((error: unknown) => log(`dropped a connection: ${describeError(error)}`))
    .finally(() => {
      if (!socket.writableEnded) socket.destroy();
      jobs--;
      wait();
    });
});
// Two clients can start this process at the same time. The second one is not necessary.
server.on('error', () => process.exit(0));
server.listen(values.pipe, () => {
  log(`answers on ${values.pipe} as process ${process.pid}`);
  wait();
  if (values.db)
    openStore(values.db)
      .warm()
      .catch((error: unknown) => log(`could not prepare: ${describeError(error)}`));
});
