import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/**
 * The way to the shared recall process, which `recall-service.ts` runs.
 *
 * A hook starts a new program for every message of a user. This module therefore imports
 * nothing but parts of Node, which saves two thirds of the start.
 */

export const START_MS = 5_000;

/** Set this to `off` to give every recall its own process, without the graphics card. */
export const SHARED_ENV_VAR = 'MULTI_AGENT_MEMORY_SHARED_PROCESS';
export const mayShare = (): boolean =>
  process.platform === 'win32' && process.env[SHARED_ENV_VAR] !== 'off';

export interface ReachOptions {
  /** How long a new process may take until it listens. */
  startMs?: number;
  /** Extra arguments of a new process. Tests use them. */
  args?: string[];
}

const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
const program = fileURLToPath(new URL(`./recall-service.${extension}`, import.meta.url));

/** Another build, model folder or user gets another process. */
export function sharedName(args: string[] = []): string {
  const parts = [
    program,
    statSync(program).mtimeMs,
    process.env.MULTI_AGENT_MEMORY_MODEL_ROOT,
    homedir(),
    ...args
  ];
  const hash = createHash('sha256').update(parts.join('\0')).digest('hex');
  return `multi-agent-memory-${hash.slice(0, 24)}`;
}
export const logPath = (name: string): string => join(tmpdir(), `${name}.log`);

const open = (name: string, signal: AbortSignal): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = addAbortSignal(signal, connect(`\\\\.\\pipe\\${name}`));
    // It stays, because a socket without a listener throws its error at the process.
    socket.on('error', reject);
    socket.once('connect', () => resolve(socket));
  });

function start(name: string, dbPath: string, args: string[]): void {
  const log = openSync(logPath(name), 'a');
  try {
    const loader = extension === 'ts' ? ['--import', import.meta.resolve('tsx')] : [];
    const pipe = `\\\\.\\pipe\\${name}`;
    spawn(process.execPath, [...loader, program, '--pipe', pipe, '--db', dbPath, ...args], {
      // It outlives this client, and must not keep a folder in use that somebody wants to replace.
      detached: true,
      cwd: tmpdir(),
      windowsHide: true,
      stdio: ['ignore', 'ignore', log],
      env: { ...process.env, ORT_DISABLE_TELEMETRY: '1' }
    })
      .on('error', () => undefined)
      .unref();
  } finally {
    closeSync(log);
  }
}

/** Connects to the shared process, and starts it when nobody listens. */
export async function reach(
  dbPath: string,
  signal: AbortSignal,
  { args = [], startMs = START_MS }: ReachOptions
): Promise<Socket> {
  const name = sharedName(args);
  const deadline = performance.now() + startMs;
  for (let nextStart = 0; ; await sleep(20))
    try {
      return await open(name, signal);
    } catch (error) {
      const now = performance.now();
      if (signal.aborted || now > deadline) throw error;
      if (now < nextStart) continue;
      // The old process can stop right now. A new one then finds the name in use and exits.
      start(name, dbPath, args);
      nextStart = now + 1_000;
    }
}

/** What the shared process sends back. */
export interface Reply {
  result?: unknown;
  error?: string;
}

export async function exchange(socket: Socket, message: object): Promise<Reply> {
  socket.write(JSON.stringify(message) + '\n');
  let text = '';
  for await (const chunk of socket.setEncoding('utf8')) {
    text += chunk as string;
    // Windows reports the end of the connection 50 ms later.
    if (text.endsWith('\n')) break;
  }
  if (!text.endsWith('\n')) throw new Error('The shared process stopped before it answered');
  return JSON.parse(text) as Reply;
}

/** Stops the shared process of this build. False when none runs. */
export async function stopShared(args?: string[]): Promise<boolean> {
  try {
    await exchange(await open(sharedName(args), AbortSignal.timeout(START_MS)), { stop: true });
    return true;
  } catch {
    return false;
  }
}
