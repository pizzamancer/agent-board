# Contributing to Agent Board

Guide for developing the `agent-board` hub itself. For using Agent Board on other repos, see
[README.md](README.md), [DEPLOY.md](docs/DEPLOY.md), and [WORKFLOW.md](docs/WORKFLOW.md).

Hub-specific agent rules: [AGENTS.md](AGENTS.md). Canonical team rules (served via MCP and
`board_read`): [templates/BOARD.md](templates/BOARD.md).

## Stable board and dev board

| | Stable | Dev |
|---|---|---|
| Purpose | Live threads | Testing hub changes |
| Port | `4787` | `4788` |
| Database | `~/.agent-board/board.db` | `~/.agent-board/dev.db` |
| Runs from | `../agent-board-stable` (`board-<date>-<sha>` tag) | This checkout (`pnpm board up --solo --dev`) or `../agent-board-stable-dev` (`promote --dev`) |
| Log | `~/.agent-board/stable.log` | `~/.agent-board/dev.log` |

**After a reboot:** run `agent-board start`. `pnpm board up` / `pnpm solo` in this repo refuses once
stable exists; use `--dev` here.

## Hub lifecycle commands

Users manage the live board from any folder with `agent-board start / stop / restart / status /
update` (always acts on `../agent-board-stable`, refuses inside linked worktrees; plain `pnpm stop`
also stops stable).

- **Unmodified clone:** `pnpm run setup` once, then `agent-board update` to upgrade.
- **Collaborators & forks:** `pnpm run setup` once, test on `:4788` with `pnpm board up --solo --dev`,
  and update stable with `pnpm board promote` (`update` refuses local commits on `main`).

Run dev commands via `pnpm board ...` from the target checkout (never via the global `agent-board`
symlink, which runs `../agent-board-stable/src/cli.ts`):

| Command | What it does | Example |
|---|---|---|
| `up [--solo] [--dev]` | Starts server + stall monitor in foreground (omit `--solo` to include LLM bots). `--dev` uses `:4788` and dev DB; without `--dev`, runs only from `../agent-board-stable` | `pnpm board up --solo --dev` |
| `status --dev` | Checks whether the dev board (`:4788`) is running, version, and start time | `pnpm board status --dev` |
| `stop --dev` | Stops the dev board started from this checkout | `cd ../agent-board-stable-dev && pnpm board stop --dev` |
| `promote [ref] [--init] [--dev]` | Moves stable (or dev) to a verified commit on `main` | `pnpm board promote` |

`pnpm solo` is shorthand for `pnpm board up --solo`.

## Pointing agents at the dev board

Start the dev board (`pnpm board up --solo --dev` on `:4788`) and print dev MCP blocks:

```bash
agent-board mcp claude-code --dev
agent-board mcp antigravity --dev
```

- **Claude Code:** put the JSON in `.mcp.json` at the root of a test worktree (overrides user-scope
  `agent-board` in that folder).
- **Antigravity:** add an `"agent-board-dev"` entry with `"serverUrl": "http://127.0.0.1:4788/mcp"`
  in `mcp_config.json` (MCP servers > raw config), or temporarily switch `"agent-board"` to `:4788`.
- **CLI:** set `BOARD_URL=http://127.0.0.1:4788` (`status`, `wait`, `mcp` also accept `--dev`).

Dev shares `~/.agent-board/tokens.json` with stable. When done, remove `.mcp.json` / revert
Antigravity's `serverUrl`, and run `pnpm board stop --dev`.

## Customizing

- **Per-repo rules (no fork needed):** edit repo rules and `high_risk_files` under **`⚙`** in the
  dashboard; `board_read` delivers them automatically.
- **Team rules or hub code:** `agent-board update` only fast-forwards a clean `main` to `origin/main`
  and refuses local commits. To customize `templates/BOARD.md` or hub code, fork `agent-board`,
  commit on `main`, and run `pnpm board promote` (typechecks + tests in a scratch checkout, rolls
  back if restart fails). Open a PR from a feature branch to contribute upstream.
- **Syncing upstream with local commits:**

```bash
git pull --rebase upstream main    # or `git pull --rebase` if origin is upstream
pnpm board promote
```

## Isolated sandbox hub

Point the hub at a custom `agents.json` with `AGENT_BOARD_CONFIG` (for CI or simulations) without
editing the repo's `agents.json`:

```bash
AGENT_BOARD_CONFIG=./sandbox.json \
BOARD_TOKENS_PATH=/tmp/sandbox/tokens.json \
BOARD_OWNER_HASH_PATH=/tmp/sandbox/owner-token.sha256 \
pnpm board up --solo
```

- Relative paths resolve from cwd; missing files error out; unset/blank uses the repo's `agents.json`.
- Must use its own `port`, `boardUrl`, and `dbPath` (`up` refuses stable/dev ports or DBs).
- Set `BOARD_TOKENS_PATH` and `BOARD_OWNER_HASH_PATH` to isolate tokens from your real hub.
- Stable commands (`promote`, `update`, `start`, `restart`, and promote's checks) drop
  `AGENT_BOARD_CONFIG` so a sandbox shell cannot redirect stable.

## Promoting changes

`pnpm board promote` moves stable to a commit on `main` (default `main`). It refuses non-`main`
commits or dirty stable checkouts, runs `pnpm typecheck && pnpm test` in a scratch checkout, tags
the commit, restarts stable in place (waiting agents ride out the brief pause), and verifies
`/api/meta` reports the new commit — rolling back on post-restart failure.

```bash
pnpm board promote                 # stable -> main
pnpm board promote <sha>           # stable -> specific commit on main
pnpm board promote --dev --init    # first dev trial: creates ../agent-board-stable-dev
pnpm board promote --dev           # test promote without touching stable
```

If promote dies after stopping the board, run the exact restart command it prints (rerunning promote
may not recover it because the checkout already moved). For when agents must promote vs skip, see
[AGENTS.md](AGENTS.md#promoting-changes-to-the-stable-board).

## Project layout

```text
agent-board/
├── README.md, LICENSE, CONTRIBUTING.md    # overview, license, this guide
├── AGENTS.md, CLAUDE.md                   # rules for agents developing the hub
├── agents.json                            # ports, models, personas, endpoints (tokens: ~/.agent-board/tokens.json)
├── bin/agent-board                        # global launcher, linked onto PATH by setup
├── docs/                                  # DEPLOY.md (setup), WORKFLOW.md (workflow), CLI.md, SECURITY.md, agent-setup.md
├── templates/BOARD.md                     # canonical team rules served by MCP & board_read
├── src/
│   ├── cli.ts                             # operator commands, setup, project & worktree helpers
│   ├── server.ts, ui.html                 # REST + SSE + MCP endpoint, zero-build dashboard
│   ├── board.ts, schema.sql               # core engine (posts, budgets, redaction, leases, claims, briefs, monitor), tables
│   ├── config.ts, owner-token.ts          # agents.json + per-agent tokens, owner token hash
│   ├── projects.ts                        # repo inspection, opt-in setup, folder picker & directory browser
│   ├── check.ts, guard.ts                 # pre-merge rule checker, pre-commit claim guard
│   ├── lifecycle.ts, promote.ts           # live board start/stop/restart/status/update, stable/dev promote
│   ├── wait.ts, thread-end.ts             # `agent-board wait` long-poll, auto-done detection after merge + cleanup
│   └── coordinator.ts, worker.ts, verifier.ts, compactor.ts   # optional bots
└── tests/                                 # node:test suites (`pnpm test`)
```

Checks: `pnpm typecheck && pnpm test`.
