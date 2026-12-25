# Contributing

## Before a change

1. Open an issue for a contract or schema change.
2. Add a focused failing test.
3. Make the smallest change that passes the test.
4. Run `npm run verify`.

## Data rules

Use synthetic fixtures only. Do not commit a SQLite file, JSONL snapshot, credential, hostname, personal path, or private record.

## Commit rules

Use a clear commit subject. Do not add generated attribution trailers.

## Releases

1. Run `npm run verify`.
2. Run `npm run check:audit`. It asks the npm registry for known weaknesses, so it needs a network connection.
3. Do not publish while one of the two fails.

## Pull requests

Describe the behavior change and the commands that you ran. Include benchmark changes when retrieval behavior changes.
