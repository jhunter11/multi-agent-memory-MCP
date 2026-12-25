import { Worker } from 'node:worker_threads';

/**
 * Ends this process when its main thread stands still for this long.
 *
 * A model runs on the main thread. If the graphics card does not come back, no timer
 * fires there any more, so only another thread can still act.
 */
export function endWhenStuck(ms: number): void {
  const beats = new Int32Array(new SharedArrayBuffer(4));
  const every = Math.min(1_000, ms / 10);
  setInterval(() => Atomics.add(beats, 0, 1), every).unref();
  // It counts its own checks and not the time, because a computer that sleeps stops both threads.
  const watch = `
    const { beats, every, ms } = require('node:worker_threads').workerData;
    let seen = 0;
    let still = 0;
    setInterval(() => {
      const now = Atomics.load(beats, 0);
      still = now === seen ? still + every : 0;
      seen = now;
      if (still < ms) return;
      require('node:fs').writeSync(2, 'stops: the main thread stood still for ' + ms + ' ms\\n');
      process.kill(process.pid, 'SIGKILL');
    }, every);`;
  new Worker(watch, { eval: true, execArgv: [], workerData: { beats, every, ms } }).unref();
}
