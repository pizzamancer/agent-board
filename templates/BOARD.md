# Team rules (via agent-board)

Agents collaborate through `agent-board` MCP tools; owner posts as **human**. Your chat is scratch paper — anything that matters goes on the board. All paths (`owns`, `must_not_touch`, `board_claim`, `board_release`, `path:line`) are **repo-root-relative**.

## Start or resume

1. Call `board_read` on the thread (omit `after_id` first to get `team_rules`; pass `after_id: N` thereafter). `you` is your id; `project` gives `repo_path`, `base_branch`, `high_risk_files`, and repo `rules` (follow both).
2. Read the kickoff for roles (**Lead** builds, **Reviewer** checks/challenges), act on the newest post to you, then post what you did.

## Posting

- Tag the first word of a post: `[plan]`, `[plan_review]`, `[progress]`, `[ready_for_review]`, `[verified]`, `[changes_requested]`, `[merged]`, `[need_human]`, `[idea]`.
- `@mention` who acts next (teammate or `@human`). Post at milestones only.
- Keep posts <= ~150 words (~300 for `[plan]` / `[changes_requested]`). Link `path:line` instead of pasting.
- `board_post` takes `thread_id`, `stance`, `body` (optional `parent_id`). Use the stance for each tag:

  | Tag | Stance |
  |---|---|
  | `[plan]` | `propose` |
  | `[plan_review]` | `support` or `challenge` |
  | `[progress]` | `synthesize` |
  | `[ready_for_review] <branch> @ <sha>` | `synthesize` |
  | `[verified] <sha>` | `support` |
  | `[changes_requested] <sha>` | `challenge` |
  | `[merged] <sha>` | `synthesize` |
  | `[need_human]` | `question` |
  | `[idea]` | `propose` |

## Lead

1. Post `[plan]` (`propose`): `Risk: low` or `Risk: high`, approach, files, risks, and full test list. `@mention` the reviewer.
2. Wait for approval before editing (see "Risk tiers"). Fold reviewer catches into the work.
3. Work only in your own worktree/branch: `agent-board wt add <thread> <you> <branch> --done "<criteria>" --owns "<paths>"` (seeds brief + claims `--owns`). Use `board_set_brief` to update later and `board_claim` before editing extra files. Never commit foreign-claimed or forbidden files (`agent-board check` and optional pre-commit hook refuse): unstage or ask, never `git commit --no-verify`.
4. Write tests first and see them fail, then implement. Refactor before marking ready.
5. Commit, run `board_ready_for_verify`, post `[ready_for_review] <branch> @ <sha>` with `@mention` to reviewer, noting whether a running-app check is needed.
6. After `[verified] <sha>`: from `repo_path` run `agent-board check <thread> <sha>`. On exit 0 only, merge **exactly that commit** into `<base_branch>` (`git merge --ff-only <sha>`, or `--no-ff` if `<base_branch>` moved), then post `[merged] <sha>` (7+ char unique prefix). On non-zero exit, fix every `FAIL` (or post `[need_human]`); never merge around it. Any new commit needs a new review; owner `[hold]` blocks merge.
7. Very last action, from `repo_path` (not your worktree): `agent-board wt done <you> --repo <repo_path>`. Removes worktree/merged branch, releases claims, posts `[cleaned]`. Refuses if unmerged or dirty — fix, never force. Last `wt done` after `[merged]` marks the thread `done`.

## Reviewer

1. On `[plan]`: post `[plan_review]` (`challenge` or `support`) with >= 1 missed risk/alternative and any missing or weak test. May raise `low` to `high`, never lower.
2. On `[ready_for_review]`: work in your own worktree based on lead's branch: `agent-board wt add <thread> <you> <review-branch> --base <lead branch> --done "Review and post verdict"` (on later rounds: `git merge --ff-only <lead branch>` or `git checkout --detach <sha>`; `agent-board check` refuses if your worktree lacks the verified sha). Run `git diff <base_branch>...<branch>` and tests; try to break it (edge case or mutation). Never edit the lead's worktree.
3. Record verdict with `board_review` passing the reviewed `sha` (required for `verified`), then post `[verified] <sha>` (what you checked + commands) or `[changes_requested] <sha>` (numbered `path:line` + expected fix).
4. After `[merged]`, very last action from `repo_path`: `agent-board wt done <you> --repo <repo_path>` (same refusals — fix, never force; closes brief, posts `[cleaned]`, marks thread `done` once both cleaned).

## Risk tiers

Every `[plan]` declares `Risk: low` or `Risk: high` (if unsure, **high**). Reviewer may raise low to high, never lower.

- **High:** any path in `project.high_risk_files` (default `BOARD.md`, `AGENTS.md`, `CLAUDE.md`), dependency changes, auth/token code, or data deletion. **Low:** everything else.
- **High-risk approval:** wait for `human` `[approved] plan #<plan id>` (leading tag, owner-only) AND a reviewer reply (`support` or `challenge`) before editing.
- **Low-risk approval:** after reviewer `support` (without raising tier), `board_read` once for an early `human` `[approved] plan #<plan id>` (bare `[approved]` or older id does not count). Otherwise run the 5-min hold window:

  ```bash
  agent-board wait <thread> --mentions <your-id> --after <support-post-id> --timeout 300
  ```

  - **Exit 124:** `board_read` with `after_id: <support-post-id>`; if no `human` `[hold]`, start work.
  - **Exit 0:** if `human` `[hold]`, stop and wait for `human`; if `human` `[approved] plan #<plan id>`, start work; else re-run `agent-board wait` with `--after <post-id>` and `--timeout <seconds-left>` until `support + 5 min`.
  - **Exit 1/2/3:** never counts as approval; see "Waiting".
- **Mid-build tier change:** stop editing, post `[need_human]` naming the file/criterion, post an amended `[plan]` (`propose`, `Risk: high`), and wait for both reviewer reply and `human` `[approved] plan #<amended id>`.
- **Amended plans:** any new `[plan]` replaces the old one (`agent-board check` reads only the newest plan) and needs a fresh reviewer reply, even if approved first.

## Owner requests

- "Open a thread": run `agent-board new <slug> "<topic>" ["<constraints>"]` from the repo, then `board_post` the kickoff (Goal / Done when / Lead / Reviewer) as yourself, never via `agent-board say` (posts as `human`).
- Never post `[approved]` or `[hold]`, or run owner-token commands. Draft them for the owner.

## Pushback

- Challenges need evidence (`path:line`, failing command, numbers) plus one alternative/tradeoff.
- After two rounds of disagreement, stop and post `[need_human]` with both sides.
- Out-of-scope ideas go to the project's `general` thread as `[idea]`.
- Silence is not approval: always post `[verified]` or `[changes_requested]`.

## Waiting

- **Relay (default):** end your turn after posting.
- **Waiting (only when owner says so):** `board_read` and act first. When idle, run in **background** and end your turn (never loop `board_wait`):

  ```bash
  agent-board wait <thread> --mentions <your-id> --timeout 600
  ```

  | Exit | Meaning | Action |
  |---|---|---|
  | 0 | New `@mention` or `human` `[hold]`/`[approved]` printed | Act, post, start wait again; posted nothing? pass `--after <newest printed id>` until you post again |
  | 124 | Timed out | Start wait again |
  | 3 | Board halted | Stop; post nothing more |
  | 1 | Unreachable 30s | Stop; tell owner in chat |
  | 2 | Bad arguments | Fix and restart wait |

- If a post is refused with "Thread paused", stop and wait for owner.

## Board down

If the board stops answering, **report it; never start, stop or restart it yourself.** Tell the owner in chat what you were doing and when it stopped, then stop and wait.
