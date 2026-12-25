# Security policy

## Supported version

Security fixes apply to the latest release on the `main` branch.

## Report a vulnerability

Use GitHub private vulnerability reporting when it is available. Do not open a public issue with an exploit or private data.

Include the affected version, operating system, reproduction steps, and impact. Remove database records, credentials, and private paths from the report.

## Dependencies

The lock file has no dependency with a known weakness on the date of a release. GitHub Actions checks it with `npm audit` on each push.

`onnxruntime-node` 1.27.0 asks for an old `adm-zip`. This repository replaces it with version 0.6.1 through `overrides` in `package.json`. npm applies `overrides` only in the project that you install into. If you install the package file into your own project, add this to its `package.json` first:

```json
{
  "overrides": {
    "adm-zip": "0.6.1"
  }
}
```

Without it, `npm audit` lists `adm-zip`, `onnxruntime-node`, and this package. `onnxruntime-node` uses `adm-zip` only during installation, to unpack CUDA files on Linux x64.

## Security boundary

This server targets a trusted, single-user local environment. Scopes do not provide tenant isolation.

Use separate database files and process identities for separate security boundaries.
