import type { MemoryStore } from '../contracts.js';
import { createStore } from '../store/index.js';
import { callTool, createToolContext, describeError, toolError, type ToolResult } from './tools.js';
import type { RecallJob } from './recall-process.js';

let store: MemoryStore | undefined;
process.once('disconnect', () => {
  store?.close();
  process.exit(0);
});
if (!process.connected) process.exit(0);

process.once('message', async (job: RecallJob) => {
  let result: ToolResult;
  try {
    store = createStore(job.dbPath);
    const context = createToolContext(store, {
      origin: job.origin,
      exportDirectory: job.exportDirectory
    });
    result = await callTool('memory_recall', context, job.args);
  } catch (error) {
    result = toolError(`memory_recall failed: ${describeError(error)}`);
  } finally {
    store?.close();
    store = undefined;
  }
  if (process.connected && process.send) {
    process.send(result, (error) => process.exit(error ? 1 : 0));
  } else process.exit(0);
});
