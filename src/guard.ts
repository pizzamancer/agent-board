import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Brief, Claim } from "./board.js";

/** Line every hook we write carries, so a reinstall replaces only our own hook. */
export const GUARD_MARKER = "# agent-board guard";

/** Exit code of `board guard` when it blocks a commit; the hook treats any other failure as a warning. */
export const EXIT_BLOCKED = 10;

/** How long the guard waits for the board before warning and letting the commit through. */
export const BOARD_TIMEOUT_MS = 3000;

export interface GuardViolation {
  file: string;
  reason: string;
}

export interface GuardInput {
  /** The agent committing. */
  me: string;
  /** Repo-relative paths in the commit. */
  staged: string[];
  claims: Claim[];
  briefs: Brief[];
  /** Real paths of every worktree of the repo being committed to. */
  repoWorktrees: string[];
  /** The board project registered for this repo; scopes claims that carry a project_id. */
  projectId?: string;
}

/**
 * "blocked": core.hooksPath moved the hooks dir out of the git dir: into the working tree (a hook
 * there would be committed, as with Husky's .husky/) or to a shared folder other repos use too.
 */
export type InstallStatus = "installed" | "updated" | "foreign" | "blocked";

/**
 * Lists the staged files the committing agent must not commit: files another agent claimed
 * in this repo, and files on the agent's own must_not_touch list.
 * @param input - who commits, what is staged, and the board's claims and briefs
 * @returns one violation per blocked file, in staged order
 */
export function findGuardViolations(input: GuardInput): GuardViolation[] {
  const { me, staged, claims, briefs, repoWorktrees, projectId } = input;
  const inRepo = new Set(repoWorktrees);
  // A verified brief belongs to finished work: its forbid list and location no longer apply.
  const live = briefs.filter((b) => b.status !== "verified");
  // A claim that names its project is placed by it; a legacy unscoped one by its owner's brief.
  const applies = (c: Claim) =>
    projectId && c.project_id ? c.project_id === projectId : claimIsInRepo(c, briefs, inRepo);
  const foreignClaims = claims.filter((c) => c.agent_id !== me && applies(c));
  const myForbidden = live
    .filter((b) => b.agent_id === me && inRepo.has(b.worktree))
    .flatMap((b) => b.must_not_touch.map((path) => ({ path, thread: b.thread_id })));

  const violations: GuardViolation[] = [];
  for (const file of staged) {
    const taken = foreignClaims.find((c) => pathCovers(c.path, file));
    if (taken) {
      violations.push({
        file,
        reason: `claimed by ${taken.agent_id} (thread ${taken.thread_id}, claim "${taken.path}")`,
      });
      continue;
    }
    const forbidden = myForbidden.find((f) => pathCovers(f.path, file));
    if (forbidden) {
      violations.push({
        file,
        reason: `on your must_not_touch list (thread ${forbidden.thread}, "${forbidden.path}")`,
      });
    }
  }
  return violations;
}

/**
 * Whether a claim applies to this repo. Claims carry no repo, so a claim is placed by its owner's
 * brief for the claim's own thread, finished or not (a claim outlives its brief until released).
 * With no such brief the repo is unknown, so the claim is enforced.
 * @param c - the claim
 * @param briefs - every brief on the board, verified ones included
 * @param inRepo - real paths of this repo's worktrees
 * @returns true when the claim should block commits in this repo
 */
function claimIsInRepo(c: Claim, briefs: Brief[], inRepo: Set<string>): boolean {
  const owner = briefs.find((b) => b.agent_id === c.agent_id && b.thread_id === c.thread_id);
  if (!owner) return true;
  return inRepo.has(owner.worktree);
}

/**
 * Whether a claimed path covers a file: the same file, or anything under a claimed directory.
 * Accepts "dir", "dir/", "dir/*" and "dir/**" for a directory, and an optional leading "./".
 * @param claimPath - path as stored on the board
 * @param file - repo-relative staged path
 * @returns true when the file falls under the claim
 */
export function pathCovers(claimPath: string, file: string): boolean {
  const base = claimPath.trim().replace(/^\.\//, "").replace(/\/(\*\*?)?$/, "");
  if (!base) return false;
  return file === base || file.startsWith(`${base}/`);
}

/**
 * Finds which agent works in a worktree, from the newest brief that names it.
 * @param worktree - real path of the checkout being committed in
 * @param briefs - briefs newest first, worktree paths already resolved
 * @returns the agent id, or undefined for a checkout no agent works in (main, the owner's)
 */
export function identifyAgent(worktree: string, briefs: Brief[]): string | undefined {
  return briefs.find((b) => b.worktree === worktree)?.agent_id;
}

/**
 * Installs the guard as the repo's pre-commit hook. Worktrees share the main repo's hooks,
 * so one install covers every agent's worktree. Never replaces a hook we didn't write.
 * @param repoCwd - any checkout of the repo
 * @param cliDir - the agent-board checkout whose cli.ts the hook runs
 * @param nodePath - node binary to fall back on when `node` is not on the hook's PATH
 * @returns what happened and the hook's path
 */
export function installGuardHook(
  repoCwd: string,
  cliDir: string,
  nodePath: string = process.execPath
): { status: InstallStatus; path: string } {
  const { hooksDir, inGitDir } = resolveHooksDir(repoCwd);
  const hookPath = join(hooksDir, "pre-commit");
  const existed = existsSync(hookPath);
  if (existed && !readFileSync(hookPath, "utf8").includes(GUARD_MARKER)) {
    return { status: "foreign", path: hookPath };
  }
  if (!inGitDir && !existed) return { status: "blocked", path: hookPath };
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(hookPath, buildHookScript(cliDir, nodePath));
  chmodSync(hookPath, 0o755);
  return { status: existed ? "updated" : "installed", path: hookPath };
}

/**
 * Finds the repo's hooks dir (following core.hooksPath) and whether it is inside the repo's own
 * git dir. Only there is a hook private to this repo: anywhere else it is either a tracked file
 * (Husky's `.husky/`) or a folder shared with other repos (a global hooks dir).
 * @param repoCwd - any checkout of the repo
 * @returns the absolute hooks dir and whether it is under the common git dir
 */
export function resolveHooksDir(repoCwd: string): { hooksDir: string; inGitDir: boolean } {
  const cwd = realpathSync(repoCwd);
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const hooksDir = resolve(cwd, run(["rev-parse", "--git-path", "hooks"]));
  const commonDir = resolve(cwd, run(["rev-parse", "--git-common-dir"]));
  return { hooksDir, inGitDir: hooksDir === commonDir || hooksDir.startsWith(commonDir + sep) };
}

/**
 * Builds the pre-commit hook. It lists the staged paths itself (honouring the temporary index
 * of `git commit -a`), then runs `cli.ts guard` from the agent-board checkout with Git's
 * per-repo variables cleared so they can't leak into that checkout. Only EXIT_BLOCKED blocks;
 * a guard that can't run (checkout gone, crash) warns and lets the commit through.
 * @param cliDir - the agent-board checkout to run
 * @param nodePath - node binary to fall back on
 * @returns the shell script
 */
export function buildHookScript(cliDir: string, nodePath: string = process.execPath): string {
  return `#!/bin/sh
${GUARD_MARKER}: blocks a commit that stages a file another agent claimed on the board.
# Written by \`pnpm board guard install\`; a reinstall overwrites it.
cli_dir=${shellQuote(cliDir)}
# src/cli.ts since the sources moved; cli.ts for a checkout from before that.
entry=src/cli.ts
[ -f "$cli_dir/$entry" ] || entry=cli.ts
if [ ! -f "$cli_dir/$entry" ]; then
  echo "[GUARD] $cli_dir/src/cli.ts not found; claims not checked. Rerun: pnpm board guard install" >&2
  exit 0
fi
top=$(git rev-parse --show-toplevel) || exit 0
node_bin=$(command -v node) || node_bin=${shellQuote(nodePath)}
git diff --cached --name-only -z --no-renames | (
  unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX
  cd "$cli_dir" && exec "$node_bin" --import tsx "$entry" guard --repo "$top" --stdin
)
code=$?
[ "$code" -eq 0 ] && exit 0
[ "$code" -eq ${EXIT_BLOCKED} ] && exit 1
echo "[GUARD] Guard failed to run (exit $code); claims not checked." >&2
exit 0
`;
}

/** Wraps a string in single quotes for sh, escaping any single quote inside. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
