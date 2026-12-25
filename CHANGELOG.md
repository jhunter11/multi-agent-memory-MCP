# Changelog

## 0.5.1 - 2026-12-25

- Updated the packages that `npm audit` listed: `@modelcontextprotocol/server` 2.3.1, `zod` 4.6.7, `semver` 7.8.6, `adm-zip` 0.6.1, and `cross-spawn` 7.1.2 for the tests.
- GitHub Actions checks the dependencies for known weaknesses on each push. `npm run check:audit` runs the same check.
- [The security policy](SECURITY.md) shows the setting that a project needs when it installs the package file.
- The tools, the ranking, and the database format did not change.

## 0.5.0 - 2026-12-25

- Added [automatic notes](docs/automatic-notes.md): a hook for Claude Code and Codex on Windows. It lists up to three records that fit a message, and the agent opens the ones that it needs.
- The hook gives nothing to scripts and subagents. A problem never stops a message.
- `node dist/hooks/bin.js off` switches the notes off for all clients at once.
- Added [a benchmark that others can repeat](docs/benchmark.md). It ranks five public question sets with word search, version 0.2.0, and this version. The result files are in `benchmark/public`.
- The release gate checks that the readme, the benchmark page, and the result files agree.
- Two exports to the same file no longer share a temporary file. The later export waits for the earlier one.
- The package exports `loadLocalModels`, so that a program can share one set of models between stores.
- Updated `smol-toml` to 1.9.0.

## 0.4.0 - 2026-12-24

- On Windows, one shared process keeps the models and answers the recalls of all clients. A recall that gets no answer from it still runs alone.
- Added two rerankers for a Windows graphics card. The small model reads about 100 passages, and a model with 150 million parameters reads the best 35 of them. See [the setup](docs/gpu-reranker.md).
- The passage index also stores tokens, so a recall does not cut the same text again. An index from version 0.3 works and gains the new column.
- A store that stays open reads the ranking columns and links again only after a commit.
- `prepare-meta.mjs` stops the shared process, so that new models take effect. It also reads the whole passage index and replaces a damaged one.

## 0.3.0 - 2026-12-24

Changed for clients:

- Every tool except `memory_export` returns plain text. The `memory-brief/v1` and `memory-detail/v1` formats no longer exist.
- `memory_recall` shows the passage that matches the task, not the start of the record. The three best records show the whole passage.
- `memory_search` uses the same ranking as `memory_recall`. Each result must still contain a query word, or replace a record that contains one.
- Headings show the UTC time of the first write, with a `Z`. A rating or a link does not change it.
- `memory_write` returns the new ID and does not repeat the record.
- `memory_neighbors` lists conflicts first, omits bodies, and returns 50 links for each page.
- `memory_stats` counts top-level scopes. Pass `scope` to open one.
- The strategies are `auto`, `hybrid`, `lexical`, and `legacy`. Saved settings with an older name select `hybrid`.

Retrieval:

- Added a vector for each passage of about 800 characters. Version 0.2 read only the first 512 tokens of a record.
- Added a second local model that reads the two best passages of the top 30 records.
- Reduced the effect of trust. A default rating no longer hides a better match.
- Moved the vectors from a JSON file to `<database>.passages.sqlite`. Only new text costs model time.
- Removed the scope concepts, the hashed features, and the strategies that used them.
- A missing or failed part appears in the first lines of the response.

Packages and setup:

- Replaced `@xenova/transformers` with `onnxruntime-node` 1.27.0 and `@huggingface/tokenizers` 0.3.0.
- `prepare-meta.mjs` downloads both models at fixed revisions, checks each file hash, and builds the index.
- The build removes the old `dist` directory first.

See [the upgrade guide](docs/upgrade-v0.3.md) for installation and rollback steps, and [the benchmark](docs/benchmark.md) for measurements.

## 0.2.0 - 2026-09-11

- Added meta recall with FTS5, optional local MiniLM vectors, scope concepts, and bounded graph traversal.
- Added five selectable strategies: meta, fusion, concept, lexical, and information.
- Applied trust ratings to retrieval streams and the weakest node on each graph path.
- Added `agent-evidence/v2` packets with whole records, source hashes, typed paths, conflicts, and exact UTF-8 byte limits.
- Kept evidence separate from action authorization. Trust ratings remain uncalibrated.
- Fixed existing queue record IDs in search, recall, feedback, and graph operations.
- Added an upgrade command with verified SQLite backups, settings backups, and optional model preparation.
- Added upgrade instructions and 120-second Codex and OpenCode tool timeouts.
- Kept the SQLite schema and synchronous recall API compatible. MCP consumers can request `strategy: legacy`.
- Added meta fixture regression checks, no-network preparation checks, and modern and legacy MCP packet checks.

## 0.1.0 - 2026-08-29

- Added local SQLite memory with FTS5 and WAL mode.
- Added bounded two-hop graph recall with a tested `0.3` decay.
- Added nine MCP tools with modern and legacy stdio support.
- Added Claude Code, Codex, and OpenCode configuration.
- Added Ollama, Llama, LM Studio, vLLM, and generic OpenAI-compatible examples.
- Added Windows, macOS, and Linux setup and CI.
- Added deterministic snapshots, a synthetic benchmark, and disclosure checks.
