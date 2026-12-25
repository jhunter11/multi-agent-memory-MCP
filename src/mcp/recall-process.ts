import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describeError, toolError, type ToolResult } from './tools.js';

/** The tools that load the local models. */
const RECALL_TOOLS = ['memory_recall', 'memory_search'] as const;
export type RecallTool = (typeof RECALL_TOOLS)[number];
export const isRecallTool = (name: string): name is RecallTool =>
  (RECALL_TOOLS as readonly string[]).includes(name);

export interface RecallJob {
  tool: RecallTool;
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

export function validResult(value: unknown): value is ToolResult {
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

/** Runs one recall in a process of its own. It loads the models for the CPU, and nothing stays. */
export async function runRecallProcess(
  job: RecallJob,
  options: RecallProcessOptions = {}
): Promise<ToolResult> {
  if (options.signal?.aborted) return toolError(`${job.tool} cancelled.`);
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const workerUrl = options.workerUrl ?? new URL(`./recall-worker.${extension}`, import.meta.url);
  let child: ChildProcess;
  try {
    const sourceLoader = workerUrl.pathname.endsWith('.ts') ? ['--import', 'tsx'] : [];
    child = spawn(process.execPath, [...sourceLoader, fileURLToPath(workerUrl)], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
      // The pinned ONNX runtime has no telemetry. This keeps a later one quiet too.
      env: { ...process.env, ORT_DISABLE_TELEMETRY: '1' }
    });
  } catch (error) {
    return toolError(`${job.tool} worker failed: ${describeError(error)}`);
  }
  children.add(child);
  return await new Promise<ToolResult>((resolve) => {
    let result: ToolResult | undefined;
    let failure: string | undefined;
    const stop = (message: string) => {
      failure ??= message;
      child.kill('SIGKILL');
    };
    const abort = () => stop(`${job.tool} cancelled.`);
    const timer = setTimeout(
      () => stop(`${job.tool} worker timed out.`),
      options.timeoutMs ?? 110_000
    );
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    child.on('message', (message: unknown) => {
      if (result !== undefined || !validResult(message)) {
        stop(`${job.tool} worker returned an invalid response.`);
        return;
      }
      result = message;
      // The worker closes the store before it answers, so nothing is left to wait for.
      child.kill('SIGKILL');
    });
    child.once('error', (error) => stop(`${job.tool} worker failed: ${describeError(error)}`));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      children.delete(child);
      if (failure) resolve(toolError(failure));
      else if (result) resolve(result);
      else if (code !== 0) {
        resolve(toolError(`${job.tool} worker exited (${code ?? signal ?? 'unknown'}).`));
      } else resolve(toolError(`${job.tool} worker exited without a response.`));
    });
    try {
      child.send(job, (error) => {
        if (error) stop(`${job.tool} worker failed: ${describeError(error)}`);
      });
    } catch (error) {
      stop(`${job.tool} worker failed: ${describeError(error)}`);
    }
    if (options.signal?.aborted) abort();
  });
}
