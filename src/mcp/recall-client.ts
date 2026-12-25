import { readMetaSettings } from '../store/settings.js';
import { runRecallProcess, validResult, type RecallJob } from './recall-process.js';
import {
  exchange,
  logPath,
  mayShare,
  reach,
  sharedName,
  START_MS,
  type ReachOptions
} from './shared-process.js';
import { describeError, toolError, type ToolResult } from './tools.js';

/** Long enough to load the models for the first time after an installation. */
const ANSWER_MS = 15_000;
/** After a failure, recalls run alone for this long, so that no agent waits twice. */
const PAUSE_MS = 60_000;

export interface SharedOptions extends ReachOptions {
  signal?: AbortSignal;
  answerMs?: number;
  pauseMs?: number;
}

/** The shared process only helps when there are models to keep. */
async function worthSharing(dbPath: string): Promise<boolean> {
  if (!mayShare()) return false;
  try {
    const { modelRoot, strategy } = await readMetaSettings(dbPath);
    return (
      Boolean(process.env.MULTI_AGENT_MEMORY_MODEL_ROOT ?? modelRoot) && strategy !== 'lexical'
    );
  } catch {
    // The recall itself reports settings that nobody can read.
    return false;
  }
}

let pausedUntil = 0;

/** Asks the shared process. Undefined means that the caller has to do the recall alone. */
export async function recallShared(
  job: RecallJob,
  options: SharedOptions = {}
): Promise<ToolResult | undefined> {
  const { signal, answerMs = ANSWER_MS, pauseMs = PAUSE_MS, args } = options;
  if (Date.now() < pausedUntil || !(await worthSharing(job.dbPath))) return undefined;
  const late = AbortSignal.timeout(answerMs);
  const stop = signal ? AbortSignal.any([late, signal]) : late;
  let log = '';
  try {
    log = ` See ${logPath(sharedName(args))}`;
    const { result } = await exchange(await reach(job.dbPath, stop, options), { job });
    if (validResult(result)) return result;
    throw new Error('The shared process sent an invalid answer');
  } catch (error) {
    if (signal?.aborted) return toolError(`${job.tool} cancelled.`);
    pausedUntil = Date.now() + pauseMs;
    const reason = late.aborted ? `no answer in ${answerMs} ms` : describeError(error);
    process.stderr.write(`Recall runs alone: ${reason}.${log}\n`);
    return undefined;
  }
}

/** Runs a recall in the shared process, or in one of its own when that does not work. */
export async function recall(job: RecallJob, options: SharedOptions = {}): Promise<ToolResult> {
  if (options.signal?.aborted) return toolError(`${job.tool} cancelled.`);
  return (await recallShared(job, options)) ?? (await runRecallProcess(job, options));
}

/** Starts the shared process early, so that the first recall of a session does not wait. */
export async function prepareRecall(dbPath: string, options: SharedOptions = {}): Promise<void> {
  const late = AbortSignal.timeout(options.startMs ?? START_MS);
  if (await worthSharing(dbPath)) (await reach(dbPath, late, options)).destroy();
}
