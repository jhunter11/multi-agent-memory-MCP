# Troubleshooting

## The client cannot start the server

Make sure the command and server entrypoint are absolute paths. Run `npm run build` before you configure a client.

Run `node dist/mcp/bin.js --help` to check the executable.

## The client reports invalid JSON

The MCP process writes frames to standard output. Send all diagnostics to standard error.

Run `npm run probe`. The probe starts the compiled process and checks both protocol eras.

## Native SQLite does not load

Use Node.js 22 or newer. Run `npm ci` on the current operating system.

Do not copy `node_modules` from another operating system or CPU architecture.

## OpenCode installation fails on Windows

If `npm ci` fails in the `opencode-ai` postinstall step, its development CLI might not start on your host.
The October 8, 2026 Windows check reproduced an `EPERM` root-directory error in that CLI with Node 25.5.0.

Use this path to verify the memory package. Check each command's exit code before the next command.

```powershell
npm ci --ignore-scripts
npm rebuild better-sqlite3
npm run verify
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Client none -SkipInstall
```

This path skips dependency install scripts, then rebuilds SQLite explicitly.
It still runs the client configuration tests and both MCP protocol checks.
Use a separately installed, working MCP host for agent connections.
Host CLI execution and real-model embedding remain unverified by this workaround.

## Recall returns no linked record

Check the edge with `memory_neighbors`. Make sure `maxHops` is at least the required path length.

The public maximum is two hops. Recall does not return a superseded record unless `includeSuperseded` is true.

## Recall says that it uses word matches only

The response names the missing part: the model folder, the models, the passage index, or the second model.

Read the server stderr for the reason. Then run the setup command from [the upgrade guide](upgrade-v0.3.md).

## A recall is slow on Windows

The first recall after a pause starts the shared process and loads the models. This takes about three seconds. Later recalls take a fraction of a second.

If every recall is slow, look for `Recall runs alone` in the server stderr. The message has the reason and the path of the log file.
The log file is in the temporary folder, and its name starts with `multi-agent-memory-`.

## Replace or restore the database on Windows

The shared process keeps the database open for 30 minutes after the last recall. Close the clients and stop this process before you replace the file:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*recall-service*' | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

## Two Windows programs see different records

A packaged desktop app can keep a private copy of a folder under `AppData`. New files that the app writes there are then visible only to that app.

This includes the write log of SQLite. If the app and another program open the database at the same time, records can be lost.

Look for a folder with the same name in `%LOCALAPPDATA%\Packages\<app>\LocalCache\Local`. If it exists, close the clients and move that folder to a backup location.

A database outside `AppData` does not have this problem.

## OpenCode connects but the model does not call tools

Check that the selected model supports structured tool calls. Check the model server flags and parser.

The HTTP API can work while the model lacks tool-use skills.

## Windows path errors

Use the generated JSON or TOML. Do not hand-escape backslashes.

The renderer uses a serializer and supports spaces and Unicode paths.

## A duplicate configuration fails

The renderer refuses to replace an existing `multi-agent-memory` entry by default.

Inspect the existing entry. Then pass the replacement option if the change is intentional.
