# Repository instructions

## Version policy

- Every commit must increment the SemVer patch component exactly once.
- The major and minor components are fixed. Do not change them.
- Keep the versions in `package.json`, `packages/cli/package.json`,
  `packages/tui/package.json`, `packages/core/package.json`, and
  `package-lock.json` synchronized.
- Run `npm run version:patch` before creating each commit.
- After committing, run `npm run check-version -- HEAD^ HEAD`. CI validates
  every commit again and rejects skipped, repeated, unsynchronized, or
  non-patch version changes.

## Frontend boundaries

- Keep CLI code in `packages/cli` and full-screen TUI code in `packages/tui`.
- Both frontends must consume the public API from `packages/core`; do not copy
  the agent loop, provider, tool, message, or event implementations.
- CLI and TUI versions move in lockstep with Core under the version policy.
