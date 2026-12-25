/**
 * Gives an agent the saved notes that fit a message of its user.
 *
 * Agents often do not ask their memory. Claude Code and Codex start this program for each
 * message, as a `UserPromptSubmit` hook, and add what it prints to the conversation. It asks
 * the shared recall process, which prints nothing for most messages: a wrong note costs an
 * agent more than a missing one.
 *
 * A message must never wait for a broken memory, so every problem ends without output.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { exchange, mayShare, reach, type ReachOptions } from '../mcp/shared-process.js';
import type { Notes } from '../store/notes.js';

/** What both clients send. Claude Code names the subagent, Codex does not. */
export interface HookInput {
  prompt?: string;
  session_id?: string;
  transcript_path?: string | null;
  agent_id?: string;
}
/** Long enough to start the shared process, which happens after a longer break. */
const LIMIT_MS = 6_000;
/**
 * After a problem, messages go through without a delay for this long. Often only the start
 * was slow, and the next message gets notes. Each further problem in a row makes the pause
 * four times as long, up to the most.
 */
const PAUSE_MS = 60_000;
const MOST_PAUSE_MS = 60 * 60_000;
/** Longer messages come from programs, or are documents. */
const MAX_CHARS = 8_000;
/** The end of a transcript that holds about everything the agent still sees. */
const TAIL_BYTES = 4_000_000;
const MAX_LOG_BYTES = 5_000_000;

/** The switch and the log of one user. It holds no text of a message or of a record. */
export class NotesFolder {
  private readonly off: string;
  private readonly pause: string;
  private readonly log: string;

  constructor(private readonly path = join(homedir(), '.multi-agent-memory')) {
    this.off = join(path, 'notes-off');
    this.pause = join(path, 'notes-paused');
    this.log = join(path, 'notes.jsonl');
  }

  get on(): boolean {
    return !existsSync(this.off);
  }
  set on(on: boolean) {
    if (on) rmSync(this.off, { force: true });
    else this.write(this.off, '');
    rmSync(this.pause, { force: true });
  }

  /** True for a while after a problem. The file has one character for each problem in a row. */
  get paused(): boolean {
    const file = statSync(this.pause, { throwIfNoEntry: false });
    if (!file) return false;
    return Date.now() - file.mtimeMs < Math.min(MOST_PAUSE_MS, PAUSE_MS * 4 ** (file.size - 1));
  }
  /** Hooks that waited at the same time met one problem, so only the first one counts it. */
  failed(session: string | undefined, error: unknown, since: number): void {
    const file = statSync(this.pause, { throwIfNoEntry: false });
    // They can also fail in the same millisecond. Then each of them writes the same count.
    if (!file || file.mtimeMs < since) this.write(this.pause, '!'.repeat((file?.size ?? 0) + 1));
    this.record({ session, error: String(error) });
  }
  answered(session: string | undefined, ms: number, ids: string[]): void {
    rmSync(this.pause, { force: true });
    this.record({ session, ms, ids });
  }

  private record(event: object): void {
    if (existsSync(this.log) && statSync(this.log).size > MAX_LOG_BYTES) rmSync(this.log);
    this.write(this.log, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'a');
  }
  events(): { at: string; ms?: number; ids?: string[]; error?: string }[] {
    if (!existsSync(this.log)) return [];
    const lines = readFileSync(this.log, 'utf8').split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line) as { at: string });
  }

  private write(file: string, text: string, flag = 'w'): void {
    mkdirSync(this.path, { recursive: true });
    writeFileSync(file, text, { flag });
  }
}

/**
 * The first line of a Codex transcript names the program that a person uses. Every script
 * that drives the app server of Codex has the source "vscode" too, so its name must be known.
 */
const CODEX = /^\{[^\n]*"type":\s*"session_meta"/;
const CODEX_TERMINAL = /^[^\n]*"source":\s*"cli"/;
const CODEX_APP =
  /^(?=[^\n]*"source":\s*"vscode")[^\n]*"originator":\s*"(Codex Desktop|codex_vscode)"/;
const codexPerson = (start: string): boolean => CODEX_TERMINAL.test(start) || CODEX_APP.test(start);
/** Claude Code tells its hooks if a person sees the session. The entry point does not tell. */
const claudePerson = (): boolean => process.env['CLAUDE_CODE_SESSION_ATTENDED'] === '1';

/** What a desktop app or an editor adds to a message that a person typed. */
const ADDED = /<(system-reminder|ide_\w+)>[\s\S]*?<\/\1>/g;

/** The words of the user. Undefined when a program wrote the message, or when it is a command. */
export function ownWords(prompt: string): string | undefined {
  if (prompt.length > 8 * MAX_CHARS) return undefined;
  const words = prompt
    .replace(ADDED, ' ')
    .replace(/<\/?pasted_content[^>]*>/g, ' ')
    .trim();
  const other = /^(<[a-z][\w-]*[\s>]|\/[\w:-]+(\s|$))/;
  const typed = words && words.length <= MAX_CHARS && !other.test(words);
  return typed ? words : undefined;
}

export interface Transcript {
  /** IDs of the records that the agent has seen since its conversation was last shortened. */
  seen: string[];
  /** True when a person is known to use the session, and not a script or another agent. */
  attended: boolean;
}
/** The part of a transcript that the agent still has after its conversation was shortened. */
function sinceShortened(lines: string): string {
  const claude = lines.lastIndexOf('"subtype":"compact_boundary"');
  const codex = lines.lastIndexOf('"type":"compacted"');
  if (codex <= claude) return lines.slice(Math.max(0, claude));
  // This line also keeps the old conversation, which the agent does not have any more.
  const end = lines.indexOf('\n', codex);
  const rest = end < 0 ? '' : lines.slice(end);
  try {
    const { payload } = JSON.parse(
      lines.slice(lines.lastIndexOf('\n', codex) + 1, end < 0 ? undefined : end)
    ) as { payload: { message?: unknown; replacement_history?: unknown } };
    return JSON.stringify([payload.message, payload.replacement_history]) + rest;
  } catch {
    return rest;
  }
}
export async function readTranscript(path: string): Promise<Transcript> {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const part = async (length: number, position: number): Promise<string> => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
      return buffer.toString('latin1', 0, bytesRead);
    };
    const tail = Math.min(size, TAIL_BYTES);
    const visible = sinceShortened(await part(tail, size - tail));
    const start = await part(Math.min(size, 4_000), 0);
    return {
      seen: [...new Set(visible.match(/\b(?:mem_[0-9a-z]{26}|queue_[0-9a-f]{32})\b/g))],
      attended: CODEX.test(start) ? codexPerson(start) : claudePerson()
    };
  } finally {
    await file.close();
  }
}

/** The text that the agent gets with this message, or undefined. It never throws. */
export async function notesFor(
  input: HookInput,
  dbPath: string,
  { folder = new NotesFolder(), ...options }: ReachOptions & { folder?: NotesFolder } = {}
): Promise<string | undefined> {
  const text = input.agent_id ? undefined : ownWords(input.prompt ?? '');
  // Codex gives no path when a script asks it to keep no transcript.
  const path = input.transcript_path;
  if (!text || !path || !mayShare() || !folder.on || folder.paused) return undefined;
  // Answers to a script can go anywhere, so a script gets no private notes.
  const { seen, attended } = await readTranscript(path).catch(
    // Claude Code writes the transcript after the first message, and Codex before it.
    (error: NodeJS.ErrnoException): Transcript => ({
      seen: [],
      attended: error.code === 'ENOENT' && claudePerson()
    })
  );
  if (!attended) return undefined;
  const session = input.session_id;
  const since = Date.now();
  try {
    const signal = AbortSignal.timeout(options.startMs ?? LIMIT_MS);
    const socket = await reach(dbPath, signal, { startMs: LIMIT_MS, ...options });
    const { result, error } = await exchange(socket, { notes: { dbPath, text, seen } });
    const notes = result as Notes | undefined;
    if (!notes) throw new Error(error ?? 'The shared process sent no notes');
    folder.answered(session, Date.now() - since, notes.ids);
    return notes.text || undefined;
  } catch (error) {
    folder.failed(session, error, since);
    return undefined;
  }
}
