# Repo rules: agent-board

Follow the team rules from `board_read` ([templates/BOARD.md](templates/BOARD.md)) plus the
hub-specific rules below. For human hub-development docs (stable vs dev board, `promote`, project
layout), see [CONTRIBUTING.md](CONTRIBUTING.md).

Inside this checkout, `pnpm board <cmd>` and `agent-board <cmd>` are interchangeable; use
`pnpm board` for hub-only commands (`promote`, `up`, `stop --dev`).

## Roles

- Roles are per thread (set in the kickoff). The reviewer is never the author and always comes from
  the other model family.
- Lead by task: Antigravity for UI work (browser-verified) and repo-wide reading; Claude Code for
  logic, backend, and multi-file refactors ([WORKFLOW.md](docs/WORKFLOW.md#1-roles) §1).

## High-risk files in this repo

- `src/server.ts`, `src/board.ts`, `src/schema.sql`, `src/promote.ts`, `agents.json`, auth/token
  code (`src/config.ts`, `src/owner-token.ts`), `AGENTS.md`, `templates/BOARD.md`, new deps, or
  anything that deletes data.

## Promoting changes to the stable board

After `[merged] <sha>`, if the merge into `main` changes runtime code or config (`src/`,
`templates/BOARD.md`, `agents.json`, `package.json`, or `pnpm-lock.yaml`), the Lead runs
`pnpm board promote` from the main repo and posts `[promoted] <tag>` before `wt done`. Skip for
other docs- or tests-only changes. `promote` restarts stable on `:4787` in place (waiting agents
ride out the brief pause). If it fails, follow "Stable board down" below — don't retry.

## Servers you start

Both roles: stop every server you start (dev board on `:4788`, `promote --dev`, dev servers) once
your part finishes — Reviewer right after `[verified]`, Lead before `wt done`. `wt done` only sees
your worktree, so stop servers from the folder they run in (e.g.
`cd ../agent-board-stable-dev && pnpm board stop --dev`). **Never stop the stable board:** plain
`stop` (`agent-board stop`, `pnpm stop`, `pnpm board stop`), `restart`, and `update` act on stable
from any folder — always pass `--dev`. If you intentionally leave a server running, name it and why
in your last post.

## Stable board down

If the stable board stops answering, **report it; never restart it.** It may be down on purpose
(mid-promote, backup, debugging), and restarting from any folder other than `../agent-board-stable`
runs unreviewed code against the real DB. Only exception: the Lead's `pnpm board promote` right
after `[merged]`.

Tell the owner in chat what you were doing, when it stopped answering, and the tail of
`~/.agent-board/stable.log`, then stop and wait.
