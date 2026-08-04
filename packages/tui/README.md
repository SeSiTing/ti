# TUI frontend

This workspace is the boundary for ti's future full-screen terminal frontend.
It is intentionally separate from `packages/cli` and must consume agent
behavior through the public API of `packages/core`.

There is no user-facing TUI command yet. Add `ti --tui` only when this package
provides a usable input editor, conversation viewport, tool activity display,
clean interruption behavior, and terminal restoration.

CLI, TUI, and Core versions move in lockstep. Run `npm run version:patch` once
at the repository root for every commit.
