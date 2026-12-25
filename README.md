# Multi-Agent Memory MCP

[![CI](https://github.com/jhunter11/multi-agent-memory-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/jhunter11/multi-agent-memory-MCP/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-green.svg)](package.json)

Local-first, model-agnostic memory for coding agents and local LLM systems.

This repository provides persistent memory through MCP. Version 0.5.1 combines word search, passage vectors, local rerankers, and links between records. It has no hosted service, telemetry, or account.

On Windows with a graphics card, [a hook](docs/automatic-notes.md) can also list fitting records next to each message, so that agents do not have to ask.

Existing users: follow [the upgrade guide](docs/upgrade-v0.3.md). The database format stays at version 1. The tools now return plain text instead of JSON. The local models require an explicit setup step.

Use the same memory store with Claude Code, Codex, OpenCode, or a custom MCP client. OpenCode examples connect Llama-family and other local models through Ollama, LM Studio, vLLM, and OpenAI-compatible APIs.

The setup and test matrix supports Windows, macOS, and Linux.

## Measured result

<!-- public results: start -->

| Test                           | Questions | Words only | 0.2.0 | 0.5.0, processor | 0.5.0, graphics card |
| ------------------------------ | --------: | ---------: | ----: | ---------------: | -------------------: |
| LongMemEval-S, ranking quality |       328 |       90.8 |  92.4 |             95.1 |                 97.3 |
| LoCoMo, ranking quality        |     1,036 |       48.6 |  44.8 |             59.1 |                 71.4 |
| LongMemEval-S, all evidence    |       470 |       86.2 |  89.1 |             93.0 |                 95.1 |
| LoCoMo, all evidence           |     1,535 |       48.3 |  46.4 |             58.3 |                 70.4 |

<!-- public results: end -->

- The first two rows show ranking quality (nDCG@10) on questions that the settings did not use.
- The last two rows show the percentage of all questions with every piece of evidence in the first five results.
- Everything runs on the local computer. No text goes to a hosted model.

We ran these tests ourselves. They do not show that an agent finishes more work.
[The benchmark page](docs/benchmark.md) has all five sets, the intervals, the limits, and the steps to repeat the test. [The result files](benchmark/public) are in this repository.

A synthetic fixture checks the links between records. It has 400 questions and 350 decoy records. With two hops, recall finds the target of all 300 questions that have one, and it returns nothing for the other 100.

```text
npm run build
npm run benchmark
node scripts/check-benchmark.mjs
npm run benchmark:meta
```

## Install

Requirements:

- Node.js 22 or newer.
- Git.
- A local MCP client for agent use.

Clone the repository:

```text
git clone https://github.com/jhunter11/multi-agent-memory-MCP.git
cd multi-agent-memory-MCP
```

Windows PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1
```

macOS or Linux:

```sh
chmod +x scripts/setup.sh
./scripts/setup.sh
```

The default setup verifies the package and changes no client configuration.

## Configure a coding agent

The renderer uses three absolute paths:

1. The current Node executable.
2. The built MCP server.
3. The SQLite database.

Print a client configuration on Windows:

```powershell
scripts/setup.ps1 -Client claude-code -SkipInstall
scripts/setup.ps1 -Client codex -SkipInstall
scripts/setup.ps1 -Client opencode -SkipInstall
```

Print a client configuration on macOS or Linux:

```sh
./scripts/setup.sh --client claude-code --skip-install
./scripts/setup.sh --client codex --skip-install
./scripts/setup.sh --client opencode --skip-install
```

Add `-Configure` or `--configure` to write a configuration. The script backs up an existing file. It preserves unrelated settings. It refuses a duplicate server unless you also pass the replacement option.

Checked examples:

- [Claude Code `.mcp.json`](examples/clients/claude-code/.mcp.json)
- [Codex `config.toml`](examples/clients/codex/config.toml)
- [OpenCode `opencode.json`](examples/clients/opencode/opencode.json)

See [docs/clients.md](docs/clients.md) for exact CLI commands and paths.

## Use Ollama, Llama, LM Studio, or vLLM

Your coding agent or MCP host calls the answer model and the memory tools. Memory can use optional local models for ranking. It never sends memories to a hosted model.

Full OpenCode examples:

- [Ollama and Llama](examples/local-models/opencode/ollama.json)
- [LM Studio](examples/local-models/opencode/lm-studio.json)
- [vLLM](examples/local-models/opencode/vllm.json)
- [Generic OpenAI-compatible API](examples/local-models/opencode/openai-compatible.json)

The selected model must support structured tool calls. A compatible HTTP endpoint alone does not give a model tool-use skills.

See [docs/local-models.md](docs/local-models.md).

## How retrieval works

The default MCP strategy is `hybrid`:

```text
query
  -> FTS5 words + MiniLM vectors for each passage of each record
  -> small factors for trust, scope, and age
  -> a second local model reads the best 30 records with the query,
     or two models read them on a Windows graphics card
  -> links for at most two hops, ordinary decay 0.3, conflict decay 0.9
  -> plain text with the matching passage of each record
```

Linked records can add context when they do not repeat the query terms. Cycles terminate, and the engine keeps one best path per record. Scores and trust ratings are not truth probabilities.

The output names conflicts, replaced records, and missing parts. It grants no permission to act. See [how recall works](docs/meta-memory.md).

Scopes are organization and ranking labels. They are not access-control boundaries. Use this release in a trusted, single-user local environment.

## MCP tools

| Tool               | Purpose                                             |
| ------------------ | --------------------------------------------------- |
| `memory_write`     | Store a fact, decision, observation, or procedure.  |
| `memory_search`    | Find records that contain your words, with filters. |
| `memory_recall`    | Return the best passages for a task.                |
| `memory_read`      | Fetch a bounded detail page by record ID.           |
| `memory_relate`    | Add a typed edge between records.                   |
| `memory_neighbors` | Inspect linked records and edge direction.          |
| `memory_feedback`  | Adjust trust without deleting history.              |
| `memory_reflect`   | Store a supplied synthesis and link its sources.    |
| `memory_export`    | Write a confined JSONL snapshot.                    |
| `memory_stats`     | Show record, edge, feedback, and scope counts.      |

The tools return plain text. Only `memory_export` also returns structured content.
Use `view: "full"` for whole records as `agent-evidence/v2` JSON.
See [compact output](docs/token-efficiency.md).
The server supports both MCP protocol eras already tested by this project.

## TypeScript API

The storage and retrieval core does not depend on MCP:

```ts
import { createStore } from 'multi-agent-memory-mcp';

const store = createStore('/absolute/path/to/memory.sqlite');
const entry = store.write({
  kind: 'decision',
  scope: 'team/engineering',
  title: 'Keep snapshots outside Git',
  body: 'Export plaintext JSONL to a private data directory.',
  source: 'architecture review'
});

const result = await store.recallMeta({
  task: 'prepare the next architecture review',
  entryScope: 'team/engineering',
  maxHops: 2,
  graphDecay: 0.3
});

store.close();
```

A program with many stores can share one set of models. Pass `{ models: await loadLocalModels(modelFolder) }` as the second argument of `createStore`.

## Data safety

The live SQLite file stays on one local filesystem. Do not put it in Dropbox, Google Drive, OneDrive, iCloud, or a network share.

Use JSONL export and import to move data. Exports contain plaintext memory. Store them outside source control and protect them like the source material.

The repository ignores SQLite, database, JSONL, snapshot, backup, and generated client files by default.

See [docs/privacy.md](docs/privacy.md) and [docs/troubleshooting.md](docs/troubleshooting.md).

## Development

```text
npm ci
npm run typecheck
npm test
npm run build
npm run probe
npm run benchmark
npm run verify
```

GitHub Actions runs the release gate on Windows, macOS, and Ubuntu. It also runs `npm run check:audit`, which fails when a dependency has a known weakness.

## Credits

Most parts of this project follow known methods. These ideas came from other projects:

- The trust rating with feedback follows the Holographic memory plugin of [Hermes Agent](https://github.com/NousResearch/hermes-agent).
- `memory_reflect` follows the reflect operation of [Hindsight](https://hindsight.vectorize.io).
- The embedding model and the rerankers are published models. See [the notices](THIRD_PARTY_NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).
