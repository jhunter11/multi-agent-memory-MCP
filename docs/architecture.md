# Architecture

## Boundaries

The package has four layers.

1. Contracts define records, edges, feedback, queries, and snapshots.
2. The SQLite store owns persistence, FTS5, trust, and graph traversal.
3. The MCP adapter exposes ten tools over stdio.
4. Client renderers create native Claude Code, Codex, and OpenCode configuration.

The storage API does not import the MCP SDK. A custom application can use the SQLite store directly.

## Retrieval

`memory_recall` and `memory_search` rank with FTS5 words, passage vectors, and a second local model that reads the best passages.
Trust, scope, and age change a score by a small factor. See [how recall works](meta-memory.md).

Recall then follows links for at most two hops. An ordinary link multiplies the score by `0.3`. The engine keeps the best path to each record.
Search follows no links. Each result must contain a query word, or replace a record that contains one.

The server process itself holds no model. On Windows, one shared process holds the models and answers the calls of all clients.
On other systems, each call runs in its own process, which loads the models, answers, and exits. The same happens on Windows when the shared process does not answer.
The optional [notes hook](automatic-notes.md) asks the same shared process. It is a small program that imports no model and no database code.

## Storage

SQLite runs in WAL mode with foreign keys enabled. FTS5 triggers update the text index after record changes.

The passage vectors are in a second file next to the database. The server can build that file again at any time.

The schema uses `PRAGMA user_version`. The store rejects an unknown schema version. It does not stamp an unknown database as current.

## Protocol

The process reserves standard output for MCP frames. Diagnostics use standard error.

The server uses the MCP SDK dual-era stdio entry. It accepts the 2026-07-28 discovery flow and the 2025-11-25 initialize flow.

## Trust model

This release serves a trusted, single-user local environment. Scopes affect ranking and organization only.

Scopes do not provide tenant isolation. The export and statistics tools can read the full store.
