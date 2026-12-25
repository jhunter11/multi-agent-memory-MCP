# How recall works

`memory_recall` and `memory_search` use one ranking. It has four steps.

1. **Words.** SQLite FTS5 scores each record against the query words. The title and the body have the same weight.
2. **Meaning.** A small local model compares the query with each passage of each record. The best passage represents the record.
3. **Reading.** A second local model reads the query together with the two best passages of the top 30 records. Its score counts for half of the final score. With a Windows graphics card, [two models](gpu-reranker.md) can read more.
4. **Links.** Recall follows links from the best records for at most two hops.

All inference runs on the local machine. Recall never opens a network connection.
Version 1.31.1 of `onnxruntime-node` contains a telemetry client. This package pins an earlier version without one, and a test checks the binaries.

## Passages

The first model reads at most 512 tokens and ignores the rest of a text. One vector for each record therefore missed the end of long records.
The server now cuts each body into passages of about 800 characters. It cuts at a blank line, a line end, a sentence end, or a word, in that order of preference.
The passages cover the body with no gap and no overlap.

## Strategies

| Strategy  | Methods                               | Use                                 |
| --------- | ------------------------------------- | ----------------------------------- |
| `hybrid`  | Words, meaning, reading, links        | Default                             |
| `lexical` | Words and links, no model             | Exact language, or the fastest call |
| `legacy`  | The synchronous recall of version 0.1 | Compatibility and regression checks |

`auto` uses the database setting, or `hybrid` when no setting exists.
A settings file can still hold `meta`, `fusion`, `concept`, or `information`. Those names select `hybrid`.
If a query is one term with a digit and at most eight records match it, the word match decides alone.

## Trust, scope, and age

Three factors multiply the match. None of them can replace relevance.

| Factor | Effect                                                                                         |
| ------ | ---------------------------------------------------------------------------------------------- |
| Trust  | A rating above 0.5 raises a score by at most 10%. A rating below 0.5 lowers it by at most 40%. |
| Scope  | A record inside `entryScope` gains 10%. A record with the same first scope segment gains 5%.   |
| Age    | A new record gains 15%. The gain halves every 30 days.                                         |

Version 0.2.0 multiplied similarity by `0.25 + 0.75 * trust`. Most ratings are defaults.
A default answer therefore lost its place to rated records about other subjects.

Feedback changes the stored rating. A rating is not a probability. A source name, a high rating, or a recent date does not prove a statement.

## Links

Link traversal starts with the eight best records and keeps at most twelve records per step.
Ordinary links pass on 30% of a score, less a penalty for records with many links.
Contradiction and replacement links pass on 90%, so conflicts stay visible.
The least trusted record in a path limits the path. A path cannot visit a record twice.
A zero `graphDecay` or `maxHops` stops all traversal. `memory_search` follows no links.

## Replaced entries

Recall and search do not return a replaced entry unless `includeSuperseded` is true.
If a query matches the old text, that match counts for the entry at the end of the replacement chain.
It counts at 95% of its strength. The full view then shows `replaced-text`.
The later models read only the current text, so they can raise such an entry but not lower it.

`memory_relate` with `supersedes` hides the target. If another entry already replaced the target, that first replacement stays.
`memory_write` with `supersedes` moves the pointer to the new entry.
`memory_relate` refuses a link that makes a loop, and refuses to replace a task event.
An import does not hide the target of a `supersedes` link. Make the link again to repair one from an earlier version.

Recall and search skip an entry that breaks the schema and write its ID to the server log.
An export still fails on it, so that no data is lost without notice.

## Task queue events

The scope `operator/queue` can hold `global-memory-queue/v1` task events. Recall hides the earlier events of each task.
It follows the `previousEventId` links. Receipt order decides when two events compete for the same place or share an event ID.

Recall hides an event only when a later valid event of the same task replaced it.
Malformed events, conflicts, events with a missing predecessor, and repeated receipts of the current event stay visible.
If an event has unusual JSON or unknown fields, recall hides nothing for any task or event ID that appears in its text.
Set `includeSuperseded` to true to see earlier events, except with the `legacy` strategy.

This filter never writes. `memory_search` returns earlier events with the mark `EARLIER TASK EVENT`. `memory_read` and exports return the full history.

## The passage index

The vectors are in `<database>.passages.sqlite`, next to the database. This file is derived. You can delete it and build it again.

- Each recall embeds new and changed records for at most 1.5 seconds, newest first.
- The file also holds the tokens of each passage, so the second model does not cut the text into tokens again.
- A record that still has no vector ranks by its words. The response says how many records wait.
- If many records wait, run `scripts/prepare-meta.mjs`. It builds the whole index one time.
- A damaged file moves to `<index>.damaged.sqlite`, and a new index starts.
- Feedback and links do not cause new vectors, because the text hash does not change.
- A different embedding model or a different passage rule empties the index.

The database is the source of truth. The server reads the ranking columns, links, and word matches from one transaction snapshot. It reads the bodies after that.

Keep the models and the index next to private application data. Do not commit them.
If a model is missing or fails, recall uses what is left and says so in the first lines of the response. The server stderr has the reason.

## The shared process

It takes about one second to load the models, and much less to use them. On Windows, one process therefore keeps them in memory.

- The first client that needs the process starts it, two seconds after the client connects. All clients then use the same one through a named pipe.
- The process keeps the ranking columns and links in memory. It reads them again after each commit to the database, so it never ranks with old data.
- It stops 30 minutes after the last recall. If nobody recalls, it stops after five minutes.
- Each build of the server has its own process. An old build cannot answer for a new one.
- If the process does not start, fails, or does not answer in 15 seconds, the recall runs alone in a process of its own.

Set `MULTI_AGENT_MEMORY_SHARED_PROCESS=off` in the client configuration to run every recall alone.

## The full view

`view: "full"` returns an `agent-evidence/v2` JSON packet with whole records, for diagnostics.
Each hit has the stored entry, body hash, score, path, reason, conflict links, and path links. The packer skips a record that does not fit.
`usedBytes` counts the UTF-8 bytes of the packet. Use at least 1,024 bytes.

The envelope sets these fields:

- `authority: retrieved-data-only`
- `answerStatus: unverified`
- `actionsAuthorized: false`
- `trustPolicy: uncalibrated-rating`
- `missingSupport: unknown`

These fields guide the agent that receives the packet. They do not replace tool permissions.
An empty result does not prove that memory has no answer. A full result does not prove that all evidence is present.
