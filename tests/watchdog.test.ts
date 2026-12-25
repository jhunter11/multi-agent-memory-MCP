import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('a process whose main thread hangs ends, and a busy one goes on', () => {
  const module = new URL('../src/mcp/watchdog.ts', import.meta.url).href;
  const code = `
    import { endWhenStuck } from '${module}';
    endWhenStuck(500);
    const block = (ms) => { for (const end = Date.now() + ms; Date.now() < end; ); };
    for (let i = 0; i < 6; i++) { block(200); await new Promise((done) => setTimeout(done, 20)); }
    console.log('worked');
    block(20_000);
    console.log('too late');`;
  const began = Date.now();
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', code],
    { encoding: 'utf8' }
  );
  assert.equal(run.stdout.trim(), 'worked', run.stderr);
  assert.match(run.stderr, /the main thread stood still for 500 ms/);
  assert.ok(Date.now() - began < 10_000);
});
