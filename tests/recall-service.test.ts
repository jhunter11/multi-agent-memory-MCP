import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  prepareRecall,
  recall,
  recallShared,
  type SharedOptions
} from '../src/mcp/recall-client.ts';
import type { RecallJob } from '../src/mcp/recall-process.ts';
import { logPath, SHARED_ENV_VAR, sharedName, stopShared } from '../src/mcp/shared-process.ts';
import { callTool, createToolContext } from '../src/mcp/tools.ts';
import { createStore } from '../src/store/index.ts';

const windows = { skip: process.platform !== 'win32' && 'the shared process is for Windows' };
let runs = 0;

/** A database with one record, and a process name that nothing else uses. */
async function setup(
  work: (t: {
    job: RecallJob;
    args: string[];
    shared: SharedOptions;
    dir: string;
    pids: () => number[];
  }) => Promise<void>,
  times: { idle?: number; unused?: number } = {}
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'memory-shared-'));
  const dbPath = join(dir, 'memory.sqlite');
  const store = createStore(dbPath);
  store.write({
    kind: 'fact',
    scope: 'tests',
    title: 'Violet',
    body: 'Violet café 🌲.',
    source: 't'
  });
  store.close();
  // The folder has no models, so recall ranks by words and says so.
  writeFileSync(dbPath + '.meta.json', JSON.stringify({ strategy: 'meta', modelRoot: dir }));
  const { idle = 20_000 + process.pid + runs++, unused = 20_000 } = times;
  const args = ['--idle', String(idle), '--unused', String(unused)];
  // Only a test of a limit should meet one, also on a computer with other work.
  const shared = { args, startMs: 60_000, answerMs: 60_000 };
  const job: RecallJob = {
    tool: 'memory_recall',
    dbPath,
    origin: 'shared-test',
    exportDirectory: dir,
    args: { task: 'violet', entryScope: 'tests' }
  };
  const log = logPath(sharedName(args));
  const pids = () =>
    existsSync(log)
      ? [...readFileSync(log, 'utf8').matchAll(/as process (\d+)/g)].map((m) => Number(m[1]))
      : [];
  try {
    await work({ job, args, shared, dir, pids });
  } finally {
    // On a busy computer a client can start a second process. It takes over from the first one.
    for (const end = Date.now() + 60_000; existsSync(dir); await sleep(50)) {
      await stopShared(args);
      try {
        rmSync(dir, { recursive: true });
      } catch (error) {
        if (Date.now() > end) throw error;
      }
    }
    rmSync(log, { force: true });
  }
}
const alive = (pid: number | undefined): boolean => {
  try {
    return pid !== undefined && process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Fails when the process still runs after a minute. */
async function ended(pid: number | undefined): Promise<void> {
  for (const end = Date.now() + 60_000; alive(pid); await sleep(20)) assert.ok(Date.now() < end);
}
const text = (result: { content: { text: string }[] } | undefined) => result?.content[0]?.text;

test('clients that start together share one process and get the usual answer', windows, () =>
  setup(async ({ job, args, shared, dir, pids }) => {
    const answers = await Promise.all(Array.from({ length: 6 }, () => recallShared(job, shared)));
    const store = createStore(job.dbPath);
    const context = createToolContext(store, { origin: job.origin, exportDirectory: dir });
    const expected = await callTool(job.tool, context, job.args);
    store.close();
    assert.match(text(expected)!, /Violet café 🌲/);
    for (const answer of answers) assert.deepEqual(answer, expected);
    assert.equal(pids().length, 1);
    const invalid = await recallShared({ ...job, args: { task: '' } }, shared);
    assert.equal(invalid?.isError, true, 'the reader hears about a bad request');
    const write = { ...job, tool: 'memory_write' } as unknown as RecallJob;
    assert.match(text(await recallShared(write, shared))!, /only answers recalls/);
  })
);

test('it stops when nobody asks, and the next recall starts it again', windows, () =>
  setup(
    async ({ job, shared, pids }) => {
      assert.ok(await recallShared(job, shared));
      const [first] = pids();
      assert.ok(alive(first));
      await ended(first);
      assert.ok(await recallShared(job, shared));
      assert.equal(pids().length, 2);
    },
    { idle: 1_500 }
  )
);

test('a session that never recalls does not keep it', windows, () =>
  setup(
    async ({ job, shared, pids }) => {
      await prepareRecall(job.dbPath, shared);
      const [first] = pids();
      assert.ok(first, 'it started');
      await ended(first);
    },
    { unused: 500 }
  )
);

test('a process that dies costs no answer', windows, () =>
  setup(async ({ job, shared, pids }) => {
    assert.ok(await recallShared(job, shared));
    const [first] = pids();
    const pending = Array.from({ length: 4 }, () => recall(job, { ...shared, pauseMs: 0 }));
    process.kill(first!, 'SIGKILL');
    for (const answer of await Promise.all(pending)) assert.match(text(answer)!, /Violet café 🌲/);
    assert.ok(await recallShared(job, shared), 'and the next recall shares again');
  })
);

test('a process that does not answer well costs no answer', windows, () =>
  setup(async ({ job, args, shared }) => {
    const behaviors: ((socket: Socket) => void)[] = [
      (socket) => socket.destroy(),
      (socket) => socket.end('nonsense\n'),
      (socket) => socket.end('{"result":{"content":7}}\n'),
      (socket) => socket.end('{"result":'),
      () => undefined
    ];
    let calls = 0;
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => behaviors[calls++]!(socket));
    });
    await new Promise<void>((done) => server.listen(`\\\\.\\pipe\\${sharedName(args)}`, done));
    try {
      for (const _ of behaviors)
        assert.equal(await recallShared(job, { args, answerMs: 2_000, pauseMs: 0 }), undefined);
      assert.equal(calls, behaviors.length);

      calls = 0;
      assert.match(text(await recall(job, { ...shared, pauseMs: 0 }))!, /Violet café 🌲/);
      assert.equal(await recallShared(job, { ...shared, pauseMs: 2_000 }), undefined);
      assert.equal(await recallShared(job, shared), undefined);
      assert.equal(calls, 2, 'after a failure nobody waits for it again for a while');
      await sleep(2_020);

      calls = behaviors.length - 1;
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const cancelled = await recall(job, { ...shared, signal: controller.signal });
      assert.equal(cancelled.isError, true);
      assert.match(text(cancelled)!, /cancelled/);
      assert.equal((await recall(job, { ...shared, signal: controller.signal })).isError, true);
    } finally {
      await new Promise((done) => server.close(done));
    }
  })
);

test('a recall is over when its answer is there', windows, () =>
  setup(async ({ job, args }) => {
    const result = { content: [{ type: 'text', text: 'Here it is.' }] };
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.write(JSON.stringify({ result }) + '\n'));
    });
    await new Promise<void>((done) => server.listen(`\\\\.\\pipe\\${sharedName(args)}`, done));
    try {
      assert.deepEqual(await recallShared(job, { args, answerMs: 10_000, pauseMs: 0 }), result);
    } finally {
      await new Promise((done) => server.close(done));
    }
  })
);

test('a missing program costs no answer', windows, () =>
  setup(async ({ job, shared }) => {
    const { statSync } = fs;
    fs.statSync = (() => {
      throw new Error('gone');
    }) as unknown as typeof statSync;
    syncBuiltinESMExports();
    try {
      assert.match(text(await recall(job, { ...shared, pauseMs: 0 }))!, /Violet café 🌲/);
    } finally {
      fs.statSync = statSync;
      syncBuiltinESMExports();
    }
  })
);

test('without models, or when it is off, every recall runs alone', windows, () =>
  setup(async ({ job, args, shared }) => {
    process.env[SHARED_ENV_VAR] = 'off';
    try {
      assert.equal(await recallShared(job, shared), undefined);
    } finally {
      delete process.env[SHARED_ENV_VAR];
    }
    for (const settings of [{ strategy: 'meta' }, { strategy: 'lexical', modelRoot: tmpdir() }]) {
      writeFileSync(job.dbPath + '.meta.json', JSON.stringify(settings));
      assert.equal(await recallShared(job, shared), undefined);
      await prepareRecall(job.dbPath, shared);
    }
    writeFileSync(job.dbPath + '.meta.json', 'not json');
    assert.equal(await recallShared(job, shared), undefined);
    assert.equal(await stopShared(args), false, 'nothing was started');
  })
);
