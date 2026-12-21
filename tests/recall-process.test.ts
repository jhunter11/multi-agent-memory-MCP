import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { callTool, createToolContext } from '../src/mcp/tools.ts';
import { runRecallProcess } from '../src/mcp/recall-process.ts';
import { createStore } from '../src/store/index.ts';

const gone = (pid: number) => {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'worker must exit before reply');
};

test('isolated recall preserves compact/full/legacy results and validation without model access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-cold-parity-'));
  const dbPath = join(dir, 'memory.sqlite');
  const store = createStore(dbPath);
  try {
    const first = store.write({
      kind: 'fact',
      scope: 'tests',
      title: 'Violet retry',
      body: 'Violet retry preserves café 🌲 evidence.',
      source: 'fixture'
    });
    const second = store.write({
      kind: 'decision',
      scope: 'tests',
      title: 'Violet exception',
      body: 'Never retry after cancellation.',
      source: 'fixture'
    });
    store.relate(first.id, second.id, 'contradicts');
    writeFileSync(dbPath + '.meta.json', JSON.stringify({ strategy: 'lexical' }));
    const context = createToolContext(store, { origin: 'cold-test', exportDirectory: dir });
    for (const args of [
      { task: 'violet retry', entryScope: 'tests', budgetBytes: 4096 },
      { task: 'violet retry', entryScope: 'tests', view: 'full', strategy: 'lexical' },
      { task: 'violet retry', entryScope: 'tests', view: 'full', strategy: 'legacy' },
      { task: '', entryScope: 'tests' }
    ]) {
      const expected = await callTool('memory_recall', context, args);
      const actual = await runRecallProcess({
        dbPath,
        origin: context.origin,
        exportDirectory: dir,
        args
      });
      assert.deepEqual(actual, expected);
      if (!args.view && args.task) {
        const packet = JSON.parse(actual.content[0].text);
        assert.equal(packet.schema, 'memory-brief/v1');
        assert.ok(
          packet.hits.some(
            (hit: { id: string; hasConflicts: boolean }) => hit.id === first.id && hit.hasConflicts
          )
        );
      }
    }
    assert.equal(
      (await callTool('memory_search', context, { query: 'violet' })).isError,
      undefined
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const action of ['success', 'tool-error', 'fail', 'no-result', 'malformed', 'hang']) {
  test(`worker ${action} releases the process before returning`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-cold-lifecycle-'));
    const pidPath = join(dir, 'pid');
    try {
      const result = await runRecallProcess(
        {
          dbPath: join(dir, 'memory.sqlite'),
          origin: 'fixture',
          exportDirectory: dir,
          args: { action, pidPath }
        },
        {
          workerUrl: new URL('./fixtures/recall-child.mjs', import.meta.url),
          timeoutMs: action === 'hang' ? 1200 : 5000
        }
      );
      assert.equal(existsSync(pidPath), true, 'the real child ran');
      gone(Number(readFileSync(pidPath, 'utf8')));
      if (action === 'success')
        assert.deepEqual(result, { content: [{ type: 'text', text: 'fixture result' }] });
      else assert.equal(result.isError, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('cancellation kills a running recall worker before returning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-cold-cancel-'));
  const pidPath = join(dir, 'pid');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600);
  try {
    const result = await runRecallProcess(
      {
        dbPath: join(dir, 'memory.sqlite'),
        origin: 'fixture',
        exportDirectory: dir,
        args: { action: 'hang', pidPath }
      },
      {
        workerUrl: new URL('./fixtures/recall-child.mjs', import.meta.url),
        signal: controller.signal
      }
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /cancelled/);
    gone(Number(readFileSync(pidPath, 'utf8')));
  } finally {
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a recall worker exits when its parent IPC channel disconnects', async () => {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../dist/mcp/recall-worker.js', import.meta.url))],
    {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    }
  );
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    child.disconnect();
    const [code] = await exited;
    assert.equal(code, 0);
    gone(child.pid!);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
