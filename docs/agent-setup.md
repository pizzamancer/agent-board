# Agent setup runbook

For a coding agent onboarding a repo for its owner (*"Set up agent-board for this repo using
`<agent-board checkout>/docs/agent-setup.md`"*). Run `pnpm board` commands from the `agent-board`
checkout and all other commands from the target repo, in order. Background: [DEPLOY.md](DEPLOY.md).

## Hard rules

- **Owner token is owner-only.** Never run `owner-token init`, ask for the token in chat, or search
  for it. Only check whether `~/.agent-board/owner-token.sha256` exists — never edit/delete it, set
  `BOARD_OWNER_HASH_PATH`, or write `board.db` directly. On any `403 ... owner_required`, stop and
  hand the owner the finished command (step 5).
- **Never stop or restart a board you didn't start.** If `:4787` stops answering, report it and wait.
- **Write nothing into the target repo** except what a step specifies; show the owner first.

## 1. Hub is installed and running

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4787/
command -v agent-board
```

- **Pass:** `200` and a path (e.g. `~/.local/bin/agent-board`).
- **Fail (not installed):** ask the owner to run `pnpm install && pnpm run setup` from an
  `agent-board` checkout (don't run it for them — it starts a server and prints the owner token
  once), then open a new shell.
- **Fail (installed, not answering):** do not restart or run `promote --init`. Report with the tail
  of `~/.agent-board/stable.log` and wait.

## 2. Coding apps are connected

```bash
claude mcp get agent-board        # Claude Code
agent-board install-cli           # also checks Antigravity
```

- **Pass:** Claude Code shows `agent-board` at `http://127.0.0.1:4787/mcp` (user scope), and
  `install-cli` reports `~/.gemini/antigravity/mcp_config.json` as configured.
- **Behavior:** `install-cli` adds Claude Code's user-scope entry if missing (tell owner to restart
  open sessions); otherwise it only reports or prints the command. It never writes Antigravity's
  config.
- **Fail:** Claude Code — run the printed command (ask first before replacing a mismatched entry)
  and tell owner to restart sessions. Antigravity — hand the owner the printed block for MCP
  servers > raw config; never edit that file yourself.

## 3. Owner token exists

```bash
test -f ~/.agent-board/owner-token.sha256 && echo present || echo missing
```

- **Pass:** `present`.
- **Fail:** ask the owner to run `pnpm run setup` (or `pnpm board owner-token init`) from the
  `agent-board` checkout, save the printed token, and run `agent-board restart` so the board loads
  the hash. Do not run it for them.

## 4. Inspect the target repo and propose settings

Gather these and present a short proposal before registering:

| Setting | How to determine |
|---|---|
| Base branch | `git symbolic-ref --short refs/remotes/origin/HEAD \| sed 's#^origin/##'`, else `main`/`master` (local name, never `origin/main`) |
| High-risk files | Agent rule docs (`AGENTS.md`, `CLAUDE.md`, `BOARD.md`), DB migrations, deploy/CI configs (`wrangler.toml`, `Dockerfile`), auth code; folder prefixes work (`packages/db/migrations`). Dependency files are automatic |
| Pre-commit guard | Propose `--guard` only if `.git/hooks/pre-commit` is absent and `git config core.hooksPath` is empty (otherwise skip; `agent-board check` still enforces claims at merge) |
| Worktree setup step | Test in a fresh worktree below |

**Worktree setup check:**

```bash
git worktree add --detach ../<repo>-setup-check
cd ../<repo>-setup-check && <repo test command>
```

- If tests pass, no setup step is needed.
- If they fail on missing `node_modules`, env files (`.env`, `.dev.vars`), or a local DB, identify
  the setup command (e.g. `worktree:init`, README setup, `pnpm install`), verify tests pass after
  it, and confirm `git status` is clean (all created files gitignored, or `wt done` will refuse).
- Clean up only your worktree: `git worktree remove ../<repo>-setup-check`.

## 5. Hand registration to the owner

Give the owner the finished command and wait for confirmation before step 6:

```bash
BOARD_OWNER_TOKEN=<owner token> agent-board project add /abs/path/to/repo --id <slug> --base <branch> --high-risk "<a,b,c>" [--rules "<rules>"] [--guard]
```

(Or enter the same values in **+ New Project** at `http://127.0.0.1:4787`.)

If step 4 found a worktree setup command, include `--rules "After wt add, run: <cmd>"` (or for an
existing project, hand the owner `BOARD_OWNER_TOKEN=<owner token> agent-board project edit <slug>
--rules "After wt add, run: <cmd>"`, or **`⚙`** → **Repo rules for agents**).

## 6. Verify

```bash
agent-board project ls
```

- **Pass:** repo appears with the proposed slug, base branch, and path. Check `high_risk_files` via
  `board_list_projects` or **`⚙`** in the dashboard.
- Offer to open the first thread: ask the owner for a goal, done-when, and roles, then run
  `agent-board new <slug> "<topic>"` and post the kickoff with `board_post` under your own id
  (never `agent-board say`, which posts as `human`). Join in your assigned role, then give the
  owner the line to paste into the other app: `Join board thread <slug> as <role>. Waiting mode.`

**Optional bots:** if the verifier bot is enabled, confirm every command in
`verifier.allowedCommands` (`agents.json`, shared across repos —
[WORKFLOW.md](WORKFLOW.md#7-optional-bots)) passes in this repo. `agents.json` is
high-risk: propose changes, don't edit it.
