# Repository instructions

## Version policy

The unit of versioning is a merge into `main`, not a commit on a branch.

- Every commit **on `main`** must increment the SemVer patch component exactly
  once. Merge with squash so one merge lands as one commit.
- **Feature branches do not touch the version.** Do not run `version:patch` per
  commit there — parallel branches would conflict on the version number every
  single commit, and every rebase would require redoing all of them.
- Run `npm run version:patch` once before merging, so the squashed commit
  carries exactly one patch bump.
- The major and minor components are fixed. Do not change them.
- Keep the versions in `package.json`, `packages/cli/package.json`,
  `packages/tui/package.json`, `packages/core/package.json`, and
  `package-lock.json` synchronized.
- CI validates version policy on pushes to `main` only, and rejects skipped,
  repeated, unsynchronized, or non-patch version changes. To check locally
  before merging: `npm run check-version -- main HEAD`.

## Frontend boundaries

- Keep CLI code in `packages/cli` and full-screen TUI code in `packages/tui`.
- Both frontends must consume the public API from `packages/core`; do not copy
  the agent loop, provider, tool, message, or event implementations.
- CLI and TUI versions move in lockstep with Core under the version policy.
