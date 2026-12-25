# Third-party notices

This project uses open-source packages under the licenses listed below.

| Package                        | Version | License    | Use                                  |
| ------------------------------ | ------- | ---------- | ------------------------------------ |
| `@modelcontextprotocol/server` | 2.0.0   | MIT        | MCP server and stdio transport       |
| `better-sqlite3`               | 12.11.1 | MIT        | SQLite storage                       |
| `smol-toml`                    | 1.8.0   | MIT        | Codex configuration serialization    |
| `zod`                          | 4.5.2   | MIT        | Runtime schemas                      |
| `onnxruntime-node`             | 1.27.0  | MIT        | Optional local model inference       |
| `@huggingface/tokenizers`      | 0.3.0   | Apache-2.0 | Optional text input for local models |

`onnxruntime-node` contains the ONNX Runtime binaries for each platform. This project's package does not bundle dependency binaries.

The optional setup downloads two models at fixed revisions and checks each file hash. The optional graphics card script downloads and converts the last two models. All model pages declare the Apache-2.0 license. The package does not contain model weights.

| Model                                                                                                 | Use                                       |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| [`Xenova/all-MiniLM-L6-v2`](https://huggingface.co/Xenova/all-MiniLM-L6-v2)                           | Compares the meaning of query and passage |
| [`cross-encoder/ettin-reranker-17m-v1`](https://huggingface.co/cross-encoder/ettin-reranker-17m-v1)   | Reads the best passages with the query    |
| [`cross-encoder/ettin-reranker-150m-v1`](https://huggingface.co/cross-encoder/ettin-reranker-150m-v1) | Reads them again on the graphics card     |

Development checks also use the MCP client SDK, Codex CLI, OpenCode CLI, TypeScript, tsx, Prettier, and type packages. See `package-lock.json` for exact versions.

Claude Code is external compatibility tooling under its own terms. This package does not lock, bundle, or distribute Claude Code.
