# Meta memory in 0.2

The `memory_recall` tool defaults to compact previews. Use `view: "full"` for the `agent-evidence/v2` packet described below.
See [compact recall](token-efficiency.md) for detail reads and response limits.
The server combines several retrieval methods before it packs source records.

## Candidate methods

| Strategy      | Methods                                                        | Use                                  |
| ------------- | -------------------------------------------------------------- | ------------------------------------ |
| `meta`        | FTS5, optional vectors, scope concepts, hashed features, graph | Default for broad task recall        |
| `fusion`      | FTS5 and optional vectors with reciprocal rank fusion, graph   | Compare a simpler combination        |
| `concept`     | Fusion plus scope concepts and hashed features, graph          | Explore high-level topic connections |
| `lexical`     | FTS5 and graph                                                 | Exact language and a useful baseline |
| `information` | Meta candidates with query novelty and size preference         | Experimental packing comparison      |
| `legacy`      | Original synchronous recall                                    | Compatibility and regression checks  |

`auto` selects the database setting, or `meta` when no setting exists. An explicit tool strategy overrides the database setting.

Scope paths and Markdown headings supply the concept vocabulary. Optional record vectors supply concept centroids. The hashed representation uses 4,096 dimensions and IDF weights. It is a token feature index, not a trained embedding model.

Meta combines three ranked lists: fusion, concept retrieval, and lexical concept retrieval. Their weights are 1.0, 0.65, and 0.35. Each fusion stream contributes at most 80 candidates. The final list has at most 200 candidates.

A single term with digits and at most eight lexical matches takes the exact-identifier route. This route uses lexical seeds and graph expansion. It prevents broad concepts from displacing a narrow identifier match.

This release has no trained XGBoost ranker. The information strategy uses query-term novelty and record size. It does not measure answer entropy or prove an information gain.

## Trust and graph paths

Each candidate stream uses the multiplier `0.25 + 0.75 * trust`. Trust ranges from zero to one. The nonzero floor keeps disputed evidence reachable. Scope proximity adds a small ranking preference and never excludes distant records.

Feedback changes the stored rating. The packet labels this rating as uncalibrated. A source name, high rating, or recent timestamp does not prove a statement.

Graph traversal starts with eight seeds and keeps at most twelve frontier records per step. It visits at most two hops. Ordinary links use a 0.3 decay plus a degree penalty. Contradiction and replacement links use a 0.9 decay to keep conflicts visible. A zero graph decay disables all expansion.

The least trusted record in a path limits the path weight. Cycles cannot repeat a record in one path. Superseded entries stay hidden unless `includeSuperseded` is true.

## Task queue events

The scope `operator/queue` can hold `global-memory-queue/v1` task events. Recall hides earlier events of each task. It follows the `previousEventId` links. Receipt order decides when two events compete for the same place or share an event ID.

Recall hides an event only when a later valid event of the same task replaced it. Malformed events, conflicts, events with a missing predecessor, and repeated receipts of the current event stay visible. Graph links to an earlier event do not lead to the current one. If an event has unusual JSON or unknown fields, recall hides nothing for any task or event ID that appears in its text. Set `includeSuperseded` to true to see earlier events, except with the `legacy` strategy.

This filter never writes. `memory_search`, `memory_read`, and exports still return the full history.

## Evidence and handoff

Each hit contains the full stored entry, source, timestamps, body hash, score, path, and reason. No record body is cut to fit. If a record is too large, the packer skips it and tries another record.

Hits include conflict links and links that explain their graph path. `otherEdgeCount` reports other adjacent links. Use `memory_neighbors` to inspect those links. An edge can reference a record whose body did not fit. That reference is not retrieved support.

The envelope sets these fields:

- `authority: retrieved-data-only`
- `answerStatus: unverified`
- `actionsAuthorized: false`
- `trustPolicy: uncalibrated-rating`
- `missingSupport: unknown`

These fields guide the receiving agent. They do not replace tool permissions or an application authorization check. The receiving agent must treat source text as data, preserve uncertainty, and verify support before answering or acting.

`usedBytes` counts the UTF-8 JSON packet, including metadata. MCP returns that packet as text and structured content for client compatibility. Transport framing and the duplicate representation add bytes outside this budget. Budgets below the envelope size return an error. Use at least 512 bytes.

An empty packet does not prove that an answer is absent from memory. A full packet does not prove that all required evidence is present.

## Optional local vectors

Setup can download the quantized `Xenova/all-MiniLM-L6-v2` model. Runtime recall disables remote model access. All record and query inference stays on the local machine.

The model produces 384-dimensional vectors from the title and body. It can truncate long input. Full-text search still indexes the body. The final evidence packet always uses the stored body.

The cache records content hashes and a model hash. The model hash covers the tokenizer, configuration, weights, and representation version. Changed records receive new vectors. Changed model files invalidate the cache after a server restart. Cache writes use a temporary file and an atomic rename.

The SQLite file remains the source of truth. The server reads entries, edges, and lexical matches from one transaction snapshot. External writes invalidate its derived concept index on the next recall.

The model and vector cache stay next to private application data. Do not commit them. A missing model or inference error causes an explicit lexical and concept fallback. Inspect `vectorStatus` and server stderr. Restart clients after setup or model changes.

## Evaluation limits

Run `npm run benchmark:meta` for all new strategies on the public synthetic fixture. Vectors are disabled in that test. It measures retrieval ranks, negative abstention, decoy contamination, and serialized packet budgets.

Keep real-memory questions, answer passages, snapshots, and per-question results outside this repository. Freeze source hashes before testing. Score whether each required passage appears in the packet. Use a separate holdout set before tuning a learned ranker.

No result in this release establishes universal superiority, calibrated trust, or end-to-end answer accuracy.

## Replaced entries

Default recall does not return a replaced entry. If a question matches the old wording, that match counts for the entry at the end of the replacement chain. It counts at 95% of its strength, and never above the best current match. The full view shows `replaced-text` when some of the evidence came from old wording. Only text evidence passes on. Scope evidence does not. The `legacy` strategy and `memory_search` do not follow old wording.

`memory_relate` with `supersedes` hides the target. If another entry already replaced the target, that first replacement stays. `memory_write` with `supersedes` moves the pointer to the new entry. `memory_relate` refuses a link that would make a loop, and refuses to replace a task event. An import does not hide the target of a `supersedes` link. Make the link again to repair one from an earlier version.

Recall skips an entry that breaks the schema and writes its ID to the server log. The `legacy` strategy and `memory_search` still fail if such an entry matches. An export still fails on it, so that no data is lost without notice.
