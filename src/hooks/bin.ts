#!/usr/bin/env node
/**
 * The program of the notes hook.
 *
 *   bin.js [--db <path>]   Reads the message from standard input. A client runs this.
 *   bin.js on | off        Switches the notes for all clients of this user, at once.
 *   bin.js status          Shows the switch and what the last seven days gave.
 */
import { text } from 'node:stream/consumers';
import { resolveDatabasePath } from '../db-path.js';
import { NotesFolder, notesFor, type HookInput } from './notes.js';

const WEEK_MS = 7 * 86_400_000;

function status(folder: NotesFolder): string {
  const recent = folder.events().filter((e) => Date.parse(e.at) > Date.now() - WEEK_MS);
  const asked = recent.filter((e) => e.ids);
  const given = asked.filter((e) => e.ids!.length);
  const times = asked.map((e) => e.ms!).sort((a, b) => a - b);
  return [
    `Automatic notes are ${folder.on ? 'on' : 'off'}${folder.paused ? ', and pause after a problem' : ''}.`,
    `Last 7 days: ${asked.length} messages, ${given.length} with notes, ` +
      `${given.reduce((sum, e) => sum + e.ids!.length, 0)} notes, ${recent.length - asked.length} problems.`,
    ...(times.length ? [`Median time: ${times[times.length >> 1]} ms.`] : [])
  ].join('\n');
}

/** Ends the program at once. A connection to a process that hangs would keep it for longer. */
const finish = (output = ''): void => {
  process.stdout.write(output, () => process.exit(0));
};

const [command] = process.argv.slice(2);
if (command === 'on' || command === 'off' || command === 'status') {
  const folder = new NotesFolder();
  if (command !== 'status') folder.on = command === 'on';
  process.stdout.write(status(folder) + '\n');
} else {
  try {
    const input = JSON.parse(await text(process.stdin)) as HookInput;
    const additionalContext = await notesFor(input, resolveDatabasePath());
    const hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext };
    finish(additionalContext && JSON.stringify({ hookSpecificOutput }));
  } catch (error) {
    // The client shows this only in its log, and the message goes through.
    process.stderr.write(`No notes: ${String(error)}\n`, () => finish());
  }
}
