import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describeError, toolError, type ToolResult } from './tools.js';

export interface RecallJob {
  dbPath: string;
  origin: string;
  exportDirectory: string;
  args: unknown;
}

export interface RecallProcessOptions {
  workerUrl?: URL;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const children = new Set<ChildProcess>();
process.once('exit', () => {
  for (const child of children) child.kill('SIGKILL');
});

function validResult(value: unknown): value is ToolResult {
  if (typeof value !== 'object' || value === null) return false;
  const result = value as Partial<ToolResult>;
  return (
    Array.isArray(result.content) &&
    result.content.every((block) => block?.type === 'text' && typeof block.text === 'string') &&
    (result.isError === undefined || typeof result.isError === 'boolean') &&
    (result.structuredContent === undefined ||
      (typeof result.structuredContent === 'object' && result.structuredContent !== null)) &&
    Buffer.byteLength(JSON.stringify(value)) <= 8_000_000
  );
}

/** Keep the model and recall index outside the persistent MCP process. */
export async function runRecallProcess(
  job: RecallJob,
  options: RecallProcessOptions = {}
): Promise<ToolResult> {
  if (options.signal?.aborted) return toolError('memory_recall cancelled.');
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const workerUrl = options.workerUrl ?? new URL(`./recall-worker.${extension}`, import.meta.url);
  let child: ChildProcess;
  try {
    const sourceLoader = workerUrl.pathname.endsWith('.ts') ? ['--import', 'tsx'] : [];
    child = spawn(process.execPath, [...sourceLoader, fileURLToPath(workerUrl)], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json'
    });
  } catch (error) {
    return toolError(`memory_recall worker failed: ${describeError(error)}`);
  }
  children.add(child);
  return await new Promise<ToolResult>((resolve) => {
    let result: ToolResult | undefined;
    let failure: string | undefined;
    const stop = (message: string) => {
      failure ??= message;
      child.kill('SIGKILL');
    };
    const abort = () => stop('memory_recall cancelled.');
    const timer = setTimeout(
      () => stop('memory_recall worker timed out.'),
      options.timeoutMs ?? 110_000
    );
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    child.on('message', (message: unknown) => {
      if (result !== undefined || !validResult(message)) {
        stop('memory_recall worker returned an invalid response.');
        return;
      }
      result = message;
    });
    child.once('error', (error) => stop(`memory_recall worker failed: ${describeError(error)}`));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      children.delete(child);
      if (failure) resolve(toolError(failure));
      else if (code !== 0) {
        resolve(toolError(`memory_recall worker exited (${code ?? signal ?? 'unknown'}).`));
      } else resolve(result ?? toolError('memory_recall worker exited without a response.'));
    });
    try {
      child.send(job, (error) => {
        if (error) stop(`memory_recall worker failed: ${describeError(error)}`);
      });
    } catch (error) {
      stop(`memory_recall worker failed: ${describeError(error)}`);
    }
    if (options.signal?.aborted) abort();
  });
}
