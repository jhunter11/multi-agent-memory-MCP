# Compact memory recall

## Default workflow

Call `memory_recall` with the task and scope. The response contains at most five previews, with a default ceiling of 4,000 JSON bytes.
Each preview contains an ID, title, body excerpt, update date, replacement ID, and conflict flag.
The default excerpt limit is 240 characters. These are literal excerpts, not generated summaries.

Read truncated records before you rely on their conditions or exceptions. Use `memory_read` with the returned ID.
This tool queries SQLite by ID. It makes no embedding or chat model call.
The response includes the source, dates, body hash, and up to eight conflict or replacement links.
If `moreRelated` is true, use `memory_neighbors` to inspect the remaining links.

Follow `nextOffset` to read another body page. Pass the returned `bodySha256` to detect a changed body.
Offsets count JavaScript UTF-16 units. Use the returned offset without arithmetic.
Each detail response has its own 4,000-byte default ceiling. A small budget can fail when record metadata cannot fit.

Compact recall and detail tools return one JSON text block. They do not repeat that payload in structured content.
Reuse details already in context. The server does not know which records a client still holds.

## Controls and compatibility

- Set `previewChars: 0` for titles, IDs, and status fields.
- Set `limit` to control the number of previews, from 1 through 20.
- Set `budgetBytes` for a response byte ceiling. This is not a model token ceiling.
- Set `strategy: "lexical"` to skip embedding inference. Hybrid retrieval remains the default.
- Set `view: "full"` for the original `agent-evidence/v2` format and 32,000-byte default.

The compact schema is `memory-brief/v1`. The detail schema is `memory-detail/v1`.
Existing clients that parse the full evidence format must request `view: "full"`.
The TypeScript `recallMeta` API keeps its existing full format.
Reload the MCP session after installation so the client discovers `memory_read` and the new recall arguments.

## Local measurements

The fixture contains three synthetic project API records. Both recall formats select the same three IDs.
The detail condition expands one complete record. No private operator records enter this fixture.

| Response text                    | UTF-8 bytes | o200k_base tokens |
| -------------------------------- | ----------: | ----------------: |
| Full recall                      |      11,120 |             2,356 |
| Compact recall                   |       1,536 |               401 |
| Compact plus one complete detail |       5,036 |             1,111 |

Compact recall uses 83.0% fewer response tokens in this fixture.
Compact plus one detail uses 52.8% fewer response tokens than full recall.
These counts exclude tool schemas, request messages, reasoning, and later conversation replay.
They are not Qwen token counts or evidence of better coding performance.
Expanding every record can cost more than full recall because each expansion adds metadata and a tool call.

Reproduce the measurements from the repository root:

```powershell
npm run build
node scripts/measure-compact.mjs PATH_TO_PRIVATE_OUTPUT
uv run --with tiktoken python scripts/count-response-tokens.py PATH_TO_PRIVATE_OUTPUT
```

## Remaining work

This pass reduces response overhead. It does not prove that the ranking selects useful knowledge.
The hybrid path still reads a database snapshot and ranks records in the application.
Lexical mode skips embeddings but still uses that snapshot path.
The server adds no automatic LLM summarization and does not rewrite existing memories.

Next, test cross-session development tasks with relevant records, distractors, and corrected decisions.
Compare full recall, previews alone, and previews with expansion.
Measure task success, missed conditions, expansion count, complete conversation tokens, and latency.
Then test reviewed summaries and relevance thresholds on held-out tasks.
