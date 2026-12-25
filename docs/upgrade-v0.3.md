# Upgrade from 0.2

Version 0.3 changed how recall ranks records and how the tools print them. Version 0.4 adds [the shared process](meta-memory.md#the-shared-process) and [rerankers on the graphics card](gpu-reranker.md). Version 0.5 adds [automatic notes](automatic-notes.md). The steps are the same for all three. The SQLite schema stays at version 1. Your records do not change.

## What changes for clients

- Every tool except `memory_export` returns plain text. The `memory-brief/v1` and `memory-detail/v1` JSON formats no longer exist.
- `memory_recall` with `view: "full"` still returns `agent-evidence/v2`, but only in the text block.
- `memory_search` ranks like `memory_recall`. Each result must still contain a query word, or replace a record that contains one.
- The strategies are `auto`, `hybrid`, `lexical`, and `legacy`.

Check each script that parses tool output before you upgrade.

## Install next to the old version

Keep the old build in its own directory with its own `node_modules`. The two versions need different packages.

On Linux x64, set `ONNXRUNTIME_NODE_INSTALL=skip` before `npm ci`. Without it, the ONNX Runtime package downloads CUDA files that recall does not use.

```text
git clone https://github.com/jhunter11/multi-agent-memory-MCP.git memory-new
cd memory-new
npm ci
npm run build
npm run verify
```

## Prepare the database

This command makes a verified backup, downloads two models, and builds the passage index. The old version can serve clients at the same time.

On Windows, replace these paths with your private database and model directory:

```powershell
node scripts/prepare-meta.mjs --db "C:/private-memory/memory.sqlite" --model-root "C:/private-memory/models" --download
```

On macOS or Linux:

```sh
node scripts/prepare-meta.mjs --db "$HOME/.local/share/private-memory/memory.sqlite" --model-root "$HOME/.local/share/private-memory/models" --download
```

`--download` permits the model download. The command never uploads memories. Omit `--download` when the directory already contains both models.

The command checks the hash of every model file in each run. It stops at a missing or changed file.

The index build takes some minutes for thousands of records. Later recalls add only new records.

To use words and links without models, pass `--strategy lexical`.

Preparation writes these private files:

- `memory.sqlite.<timestamp>.backup`: consistent database backup, including committed WAL content.
- `memory.sqlite.<timestamp>.backup.meta.json`: previous retrieval settings.
- `memory.sqlite.meta.json`: strategy and model directory. It stores `hybrid` as `meta`, because version 0.2 reads the same file.
- `memory.sqlite.passages.sqlite`: derived vectors and tokens. Versions 0.3 to 0.5 can use the same file.

Keep these files outside source repositories. The passage index is disposable. The SQLite database is not.

## Switch the clients

Point each client to the new `dist/mcp/bin.js`:

```text
node scripts/render-client-config.mjs --client codex --db <absolute-database-path>
```

Supported clients are `claude-code`, `codex`, and `opencode`. Add `--write --replace --config <absolute-config-path>` to update an existing registration. The renderer backs up the file and preserves unrelated settings.

Restart each client. A running client keeps the old server and the old tool descriptions.

## Verify the upgrade

1. Call `memory_stats` and compare the record count with the earlier count.
2. Call `memory_recall` with a familiar question. The first line must not name a missing part.
3. Call it again with `view: "full"`. `vectorStatus` starts with `local passages`.

## Rollback

1. If the new version ran for more than a few days, run the `scripts/prepare-meta.mjs` of the old version. It adds the vectors of new records to `memory.sqlite.vectors.json`. Without this step, the old recall can time out.
2. Point the clients to the old `dist/mcp/bin.js`.
3. Restart the clients. The shared process of the new version stops by itself.

Keep the old directory and `memory.sqlite.vectors.json` until you accept the new version.

A rollback does not need a database restore. Restore the backup only to reverse database changes. Stop all writers first. A restore discards records written after the backup.
