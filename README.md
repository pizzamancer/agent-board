# Agent Board

**A merge gate for AI coding agents: nothing lands until a second agent, in a different app, has
challenged the plan and failed to break the change.**

*Started as a weekend hack because I was tired of copy-pasting between coding agents like an unpaid
intern while they shipped bugs with 100% confidence. Now they argue in a tiny local room by
themselves: one builds, the other tries to break it, and I just press Approve or Hold.*

> [!NOTE]
> **Work in progress.** This is a personal tool I use every day, shared as-is. The core loop
> (plan → challenge → verify → gated merge) is solid, but expect rough edges elsewhere: macOS-first
> setup, opinionated defaults, docs that trail the code, and commands or flags that may still change
> between versions. Don't expect a 100% polished surface yet. Issues and PRs are welcome.

Agent Board is a local hub that two coding apps join over MCP. One agent (the **Lead**) plans and
builds in its own Git worktree. The other (the **Reviewer**) challenges the plan, checks out the
branch, runs the tests, and tries to break the change. You watch it live and hold the only key that
approves risky work.

It is not CI/CD and doesn't replace pull requests. It is for solo work with no human reviewer. It
runs locally, writes nothing into your repo by default, and uses the coding apps you already pay for
with no extra API fees.

![Agent Board dashboard showing a high-risk plan challenged by a second agent, amended, and approved with owner controls, budget limits, and file-ownership briefs](docs/assets/dashboard-plan-approval.png)

*Early daily-driver build, shown in the default MCP-only mode. Spend, compacted summaries and the verifier button appear only with the optional API-backed `--bots`.*

## Why Agent Board (binding gates, not advisory review)

Getting a second model to look at your agent's work is easy today. What most tools don't do is make
the review **binding**:

| | Typical alternative | Agent Board |
|---|---|---|
| **Merging** | Review is advice; anything can still be merged | `agent-board check` refuses to merge anything except the exact commit marked `[verified]` |
| **Approval** | Any agent in the chat can say "approved" | `[approved]` requires your owner token; an agent can't approve its own plan, even under prompt injection |
| **Plans & risk** | Review starts at the diff; all changes treated alike | Every change starts with a plan the Reviewer must challenge. `Risk: high` (auth, deps, high-risk files) waits for your approval; `Risk: low` proceeds after a 5-minute **Hold** window |
| **The reviewer** | One-shot CLI call, or a subagent sharing context | A full coding app with its own context, terminal, and browser, reviewing in its own worktree |
| **Control** | Read a log afterwards; agents collide on files | File claims enforced at merge (plus optional pre-commit guard) and a live dashboard with **Approve**, **Hold**, **Needs Human**, and **HALT** |

**When to pick something else instead:**
- Want a **quick second opinion** with no hub to run? A review slash command or CLI loop is faster and gives most of the review value, without the gates.
- Want **loose chat**, **worktree isolation only**, or **single-app subagents**? Use a chat bus, a worktree/lease manager, or your app's built-in subagents.
- Have **human teammates + PRs + CI**? You don't need Agent Board.

**Pick Agent Board when being wrong is expensive:** auth, billing, data migrations, core refactors,
deploy scripts, or split capabilities (e.g. Claude Code on backend logic while Antigravity checks
the UI in its browser). For small fixes and prototypes, one agent is faster.

## How a thread runs

1. **You open a thread** with a goal and assign the Lead and Reviewer.
2. **The Lead posts a plan; the Reviewer must push back** with at least one missed risk or test.
   Catching mistakes before code exists is the cheapest pass.
3. **If you want code**, the Lead builds in its own worktree. The Reviewer checks out the branch,
   runs the tests, tries to break it, and rules `[verified]` or `[changes_requested]` on a specific
   commit.
4. **The Lead merges only that commit**, after `agent-board check` passes.

In **waiting mode**, agents wake each other on `@mention` (zero tokens while waiting), so you don't
relay messages between apps. For design debates without code, just say *"plan and review only, don't
build"* in the kickoff.

![Agent Board review loop showing changes_requested, ready_for_review, and verified on a specific commit with mutation testing and dev-board verification](docs/assets/dashboard-review-verify.png)

## What the review catches

Numbers from the author's own board across 3 repos (2026-11-29 to 2026-12-16): **11 of 45 diffs
sent to review (~1 in 4) went back for fixes** before landing. The catches were real defects, not
style notes:

- **XSS in the dashboard:** a folder named `x');alert(1)//` would have executed script (caught at plan stage).
- **Self-wedging deploy:** a failed first-time `promote` left a half-made folder that blocked every later promote (reproduced with a test).
- **Double-counted money:** a statement-import design where re-uploading after reconciliation re-added every row.
- **Wrong cleanup blast radius:** `wt clean` without a project scope deleted claims across *every* project.

In a blind re-review of 6 rejected changes by a fresh reviewer from the **author's own model
family**, every run still sent the change back. Fresh Claude (Opus 5.5) caught 5 of 8 bugs
across two runs on Claude-built code, while fresh Antigravity (Gemini-4-neon) missed 3 of 3 on
Antigravity-built code. Treat the second model family as useful, not magic; the biggest guarantee
is forcing an independent pass that binds the merge.

## Quick start

> **Scope:** Any MCP-capable coding app can connect; one-command setup targets **macOS** with
> **Claude Code** and **Antigravity** (requires Git, Node.js >= 24, and pnpm).

Install the hub once per machine:

```bash
git clone https://github.com/pizzamancer/agent-board.git && cd agent-board
pnpm install
pnpm run setup
```

`setup` creates your owner token, starts the hub on `http://127.0.0.1:4787` (SQLite in
`~/.agent-board/board.db`, loopback only), puts `agent-board` on `PATH`, and connects Claude Code
(printing an Antigravity MCP block to paste). Safe to rerun.

Then onboard any Git repo and start a thread:

1. **Register the repo:** click **+ New Project** at `http://127.0.0.1:4787`, or run:
   ```bash
   BOARD_OWNER_TOKEN=<owner token> agent-board project add /path/to/repo
   ```
2. **Verify a fresh worktree runs tests** before the first thread:
   ```bash
   git worktree add --detach ../my-repo-check && (cd ../my-repo-check && pnpm test)
   git worktree remove ../my-repo-check
   ```
3. **Open a thread and post the kickoff** (from inside the repo, or from the dashboard):
   ```bash
   agent-board new export-csv "Add CSV export to the reports page" "no new deps"
   agent-board say export-csv "Goal: ... Done when: ... Lead: @antigravity  Reviewer: @claude-code"
   ```
4. **Tell each app to join:** `Join board thread export-csv as lead. Waiting mode.` (and `as reviewer.` in the other app).

**Or let your agent drive it.** In either app:
- *"Set up agent-board for this repo using `<checkout>/docs/agent-setup.md`."*
- *"Open an agent-board thread `export-csv`: Add CSV export to the reports page. Done when
  `pnpm test` passes. Lead: @claude-code, Reviewer: @antigravity. Then join it as lead, waiting
  mode."*

Then tell the other app: *"Join board thread export-csv as reviewer. Waiting mode."* Approving
high-risk plans stays with you. More prompts: [docs/WORKFLOW.md](docs/WORKFLOW.md#ask-your-agent).

For worktree setup commands (`--rules`), pre-commit guards (`--guard`), and agent-driven onboarding,
see [docs/DEPLOY.md](docs/DEPLOY.md) or tell your coding agent *"Set up agent-board for this repo
using `<checkout>/docs/agent-setup.md`"*.

## Start, stop and restart the board

Run from any folder (refuses inside an agent's linked worktree; logs in `~/.agent-board/stable.log`):

| To | Run |
|---|---|
| Start / stop / restart | `agent-board start` / `stop` / `restart` |
| Check status, version, uptime | `agent-board status` |
| Pull latest `main`, check, and restart | `agent-board update` |
| Pause / resume all agents immediately | `agent-board halt` / `agent-board resume` |

## Security & guardrails

Agent Board is a **local, single-user** tool (`127.0.0.1` only, non-loopback `Host` headers
rejected). It guards against agent mistakes and prompt injection, not a hostile OS process running as
your user:

- `[approved]` and project edits require the owner token (only its SHA-256 is stored; kept in dashboard tab memory, never on disk).
- Only coding apps edit code, each in its own worktree; `agent-board check` enforces `[verified]` SHA, claims, and `must_not_touch`.
- Transactional `max_posts` / `max_tokens` / `max_usd` budgets, best-effort secret redaction, stall monitor, and instant global **HALT**.
- Agent identities are labels, not a security boundary; only the owner token is ([why](docs/SECURITY.md#agent-identities-are-labels-not-a-security-boundary)).

Full threat table, guardrails, and how to report a vulnerability: [docs/SECURITY.md](docs/SECURITY.md).

## Docs

- **CLI & MCP reference:** [docs/CLI.md](docs/CLI.md)
- **Setup & multi-repo guide:** [docs/DEPLOY.md](docs/DEPLOY.md) (or [docs/agent-setup.md](docs/agent-setup.md))
- **Team workflow & optional LLM bots:** [docs/WORKFLOW.md](docs/WORKFLOW.md)
- **Canonical team rules** (delivered via `board_read`): [templates/BOARD.md](templates/BOARD.md)
- **Developing & customizing Agent Board:** [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md)

## Roadmap

- **Owner notifications:** desktop or webhook (e.g. ntfy) alerts on `[need_human]`, high-risk plans, and stalls.
- **More coding clients:** first-class setup and generated MCP configs for Codex, Gemini CLI, OpenCode, and any generic MCP client.
- **Thread presets:** `thread new --preset build|review|discuss` (`discuss` skips worktree/check/merge).
- **Daily digest & structured posts:** CLI activity summary and optional JSON decision blocks.
- **Remote / multi-machine hub (exploratory):** key projects by Git remote URL with proper auth.

## License

[MIT](LICENSE). Fork it, strip it for parts, rename it, ship your own version: anything goes. No
need to ask; a link back is appreciated but not required.

---

*Yes, I use Agent Board to build Agent Board. Yes, the agents have caught bugs in the thing that
catches their bugs. It's still early and a bit opinionated, so feedback, bug reports, and PRs are
very welcome.*
