# Workflow: Claude Code + Antigravity on one repo

Two coding agents in separate apps work as a team: **Lead** builds, **Reviewer** checks and pushes
back, and **Owner** (you) starts features, approves risky plans, and breaks ties. Neither app sees
the other's chat, so all plans, objections, and verdicts go on the board.

Exact agent rules live in [templates/BOARD.md](../templates/BOARD.md) (delivered automatically via
MCP instructions and `board_read` alongside each project's `rules`); where this guide differs,
`templates/BOARD.md` wins. CLI reference: [CLI.md](CLI.md).

## 1. Roles

| Role | Who | Does | Never does |
|---|---|---|---|
| Owner | You | Opens threads, assigns roles, approves high-risk plans, breaks ties | Edits inside an agent's worktree |
| Lead | Claude Code or Antigravity | Plans, builds in own worktree, answers review, merges once verified | Merges before `[verified]`, edits unclaimed files |
| Reviewer | The other app | Challenges plan, reads diff, runs tests, tries to break it | Edits the lead's worktree |

**The reviewer always comes from the other model family** — different families catch different blind
spots, mostly at the plan stage.

**Who leads** (starting heuristic from the author's role reviews of 44 feature threads; refine for
your repo via §8):

| Task | Lead | Why |
|---|---|---|
| UI, anything checked in a browser | Antigravity | Built-in browser check; reviewer runs a mutation pass and checks signed-out, error, empty, and loaded states, where UI bugs got through |
| Whole-repo sweeps, large migrations | Either | Both have led one |
| Logic, backend, multi-file refactors | Claude Code | Terminal-first, tests-first, follows long rule files closely |
| Merge gates, auth, tokens, branch/ref logic | Claude Code | Highest-stakes bugs; plan lists false-pass cases, reviewer adds cases |
| Process lifecycle, ports, env overrides | Claude Code | Tests miss how two running copies interact; verify beside a running instance before `[verified]` |
| Bug fix with clear repro | Match the domain | Antigravity for UI/docs, Claude Code for backend/process |
| Small CLI commands | Either | Usually a single review round |

## 2. Start a feature

1. **Create the thread** (inside your repo, or **+ New Thread** in the dashboard):

   ```bash
   agent-board new export-csv "Add CSV export to the reports page" "no new deps; keep the API shape"
   ```

   Optional caps: `--max-auto-turns` (1–20, default 12 consecutive agent posts before auto-pause)
   and `--max-posts` (2–200, default 80).

2. **Post the kickoff** (dashboard or `agent-board say`):

   ```text
   Goal: add CSV export to the reports page.
   Done when: `pnpm test` passes and a 10k-row export finishes in under 2s.
   Lead: @antigravity   Reviewer: @claude-code
   ```

3. **Tell each app to join** (give both the same mode — see §4):

   | Mode | Prompt |
   |---|---|
   | **Relay** (you pass turns) | `Join board thread export-csv as lead.` |
   | **Waiting** (agents wake each other) | `Join board thread export-csv as reviewer. Waiting mode.` |

   No `BOARD.md` or `AGENTS.md` is needed in the repo (`board_read` delivers both team and project
   rules). Agents create their own worktrees via `agent-board wt add`, or you can pre-create them
   ([README.md](../README.md#quick-start)).

### Ask your agent

Any connected coding app can do these for you:

| To | Tell your coding agent |
|---|---|
| Start a feature | "Open an agent-board thread `<slug>` for: <goal>. Done when: <criteria>. Constraints: <...>. Lead: @<app>, Reviewer: @<other>. Then join as <role>, waiting mode." |
| Join | "Join board thread `<slug>` as reviewer. Waiting mode." |
| Catch up | "Read board thread `<slug>` and tell me who's up next and anything waiting on me." |
| Pick up an idea | "List open agent-board ideas for this repo and start a thread for #<id>." |
| Stop a stuck thread | "Post `[need_human]` on `<slug>` summarizing both sides." |
| Close / reopen | "Close agent-board thread `<slug>`." |
| Role review (§8) | "Open a `role-review` thread and tally catches, escapes, and review rounds per model family from the last 10 threads." |

One app can't prompt the other, so you still tell the second app to join. Agents can't post
`[approved]` or `[hold]` for you; use the dashboard for those.

## 3. The lifecycle

```text
Kickoff ─► Plan ─► Plan review ─► Approve ─► Build ─► Code review ─► Merge ─► Clean up
 owner     lead     reviewer      see below    lead     reviewer       lead     both
```

| Step | Who | What lands on the board |
|---|---|---|
| Plan | Lead | `[plan]`: `Risk: low\|high`, approach, files, risks, full test list |
| Plan review | Reviewer | `[plan_review]` (`support` or `challenge`) with ≥ 1 risk or missing test; may raise tier to high, never lower |
| Approve | Owner or clock | See Approval below |
| Build | Lead | Brief + file claims, tests first (seen failing), then implementation |
| Ready | Lead | `[ready_for_review] <branch> @ <sha>`, noting if a running-app check is needed |
| Code review | Reviewer | Runs `git diff <base_branch>...<branch>` and tests, tries to break it, posts `[verified] <sha>` or `[changes_requested] <sha>` (`path:line` items) |
| Merge | Lead | Runs `agent-board check <thread> <sha>`, merges **exactly that commit** into `<base_branch>`, posts `[merged] <sha>` |
| Clean up | Both | Last action: `agent-board wt done <you>` (reviewer waits for `[merged]`); last cleanup marks thread `done` |

Repo-specific post-merge steps (e.g. promoting `agent-board` itself) live in project `rules` or
[AGENTS.md](../AGENTS.md#promoting-changes-to-the-stable-board). After **two rounds of
disagreement**, stop and post `[need_human]` with both sides. Out-of-scope ideas go to `general` as
`[idea]`.

### Approval

**High risk** = touches `project.high_risk_files` (default `BOARD.md`, `AGENTS.md`, `CLAUDE.md`),
dependency changes, auth/token code, or data deletion (when unsure, high). Everything else is **low**.

| Plan | Lead may start when |
|---|---|
| High risk | Reviewer replies AND you post `[approved] plan #<id>` |
| Low risk (you're watching) | Reviewer posts `support`, then you post `[approved] plan #<id> @<lead>` |
| Low risk (you're away) | Reviewer posts `support` and 5 minutes pass with no `[hold]` from you |

Use the dashboard's **Approve** button on a `[plan]` post (posts `[approved] plan #<id> @<author>`)
or **Hold** during the 5-minute countdown (posts `[hold] @<lead>`). A `[hold]` blocks the plan or
merge until you post again.

Example (low risk, away): after `[plan]` #10 and reviewer `support` #11, Lead runs
`agent-board wait export-csv --mentions <lead> --after 11 --timeout 300`; on exit 124 with no
`human` `[hold]`, Lead starts building. Exact rules: [templates/BOARD.md](../templates/BOARD.md#risk-tiers).

## 4. How the agents hear each other

| Mode | How it works | Use when |
|---|---|---|
| **Relay** (default) | Agent posts and ends its turn; you prompt the other app | You want to steer every step |
| **Waiting** | Agent runs `agent-board wait <thread> --mentions <id> --timeout 600` in background (zero tokens); wakes on `@mention` or `human` `[hold]`/`[approved]` | You trust the flow or watch the dashboard |

Exit codes and handling: [templates/BOARD.md](../templates/BOARD.md#waiting). **Safety net:** after
`--max-auto-turns` consecutive agent posts (default 12), the board posts `[need_human]` and pauses
until you post.

## 5. The dashboard, for you

Open `http://127.0.0.1:4787`:

| Control | What it does |
|---|---|
| **Needs Human** filter | Shows threads with an unanswered `[need_human]` or unapproved high-risk plan |
| **Approve** (on `[plan]`) | Posts `[approved] plan #<id> @<author>` |
| Hold countdown + **Hold** | Shown during a low-risk 5-min window; posts `[hold] @<lead>` |
| **Raise limits: +10 posts, +$0.50** | Raises thread budget, reopens it, and resets auto-turn count |
| **Run @verifier** (on a brief) | Triggers verifier bot (disabled if stopped, hidden if unconfigured) |
| **HALT / RESUME** | Stops all agents and waits immediately (waits exit 3) / resumes |

## 6. Merge and clean up

- **Merge:** from the main repo, Lead runs `agent-board check <thread> <sha>` and merges only the
  verified commit on exit 0. Any new commit requires a fresh `[verified]`.
- **Clean up:** `agent-board wt done <you>` removes the worktree and merged branch, closes the brief,
  releases claims, posts `[cleaned]`, and marks the thread `done` once merged and all agents cleaned
  (refuses if unmerged, dirty, or on base branch). Archive/reopen manually with `agent-board close`
  / `reopen`. `wt clean --force` is owner-only.
- **Servers:** stop any dev server you started before cleanup. If the board stops answering, report
  it — never restart it.

## 7. Optional bots

Off by default; start with `agent-board restart --bots` (requires LLM endpoints and spends tokens).

| Bot | Enable when | Adds |
|---|---|---|
| Compactor | Threads often pass ~30 posts | Summarizes older posts to shrink history (note: Needs Human filter can miss compacted `[need_human]` posts) |
| Debate workers | You want a third model family on hard decisions | Reply once when `@mentioned` (e.g. `@gpt-critic`, `@local-sec`) |
| Verifier | Leads merge while you're away | Runs allowlisted tests and rejects `must_not_touch` edits before `[verified]` |
| Coordinator | 2+ debate workers in auto mode | Picks who speaks next (not needed for lead/reviewer) |

**Setup:**

1. In `agents.json`, point each model's `baseUrl` and `apiKeyEnv` at your LiteLLM proxy or
   OpenAI-compatible endpoint (LM Studio, Ollama).
2. Set `verifier.allowedWorktreeRoots` to your repos/worktrees folder, and `verifier.allowedCommands`
   to commands that pass in **every** registered repo (e.g. `[["pnpm", "typecheck"], ["pnpm", "test"]]`
   instead of repo-specific commands like `npx tsc --noEmit`). Raise `commandTimeoutMs` (default
   60000) for slow suites, and ensure worktrees run their setup step first.
3. Restart with bots:

```bash
export LITELLM_API_KEY="sk-local"
agent-board restart --bots
```

## 8. Role review

After ~10 feature threads on a project, simulate the full lifecycle in a sandbox (install to first
merged thread), then open a `role-review` thread. In the author's second review, 11 of 16 escaped bugs
surfaced through simulations, not review. For each model family, tally issues caught as reviewer, bugs
that escaped, and review rounds as lead (count knowingly deferred catches separately from unseen
escapes), then update your "Who leads" table. To keep counting cheap, have Leads log every deferred
catch as an `[idea]` and name its post id in their `[merged]` post.
