import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Brief, Claim, Post, Thread } from "./board.js";
import { pathCovers } from "./guard.js";

/** Default high-risk files (AGENTS.md "Risk tiers") when no project list is given. Dependency files are handled apart. */
const HIGH_RISK_FILES = [
  "src/server.ts",
  "src/board.ts",
  "src/schema.sql",
  "src/promote.ts",
  "src/config.ts",
  "src/owner-token.ts",
  "agents.json",
  "AGENTS.md",
  "templates/BOARD.md",
];
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
/**
 * Files whose every change is a dependency change, at any depth. pnpm-workspace.yaml holds the
 * catalog versions and the install-script allowlist, so it counts whole.
 */
const DEP_FILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pnpm-workspace.yaml",
]);
// A sha is 7-40 hex chars as its own word, optionally in backticks, so "[verified] added" names none.
const VERDICT_RE = /^\s*\[(verified|changes_requested)\]\s*(?:`?([0-9a-f]{7,40})`?(?![0-9a-z]))?/i;
const PLAN_RE = /^\s*\[plan\]/i;
// Only the post's leading tag approves, so a human describing the flow mid-post approves nothing (server.ts gates the same place).
const APPROVAL_RE = /^\s*\[approved\]\s*plan\s*#(\d+)\b/i;
const RISK_HIGH_RE = /Risk:\s*high\b/i;

export interface CheckInput {
  /** Any checkout of the repo (main or a worktree); git runs here. */
  repo: string;
  /** The commit the lead wants to merge, full or abbreviated. */
  sha: string;
  /** Every visible post of the thread, oldest first. */
  posts: Post[];
  /** The thread's briefs. */
  briefs: Brief[];
  /** Posts at or below this id are hidden behind the thread summary. */
  summaryThroughId: number;
  /** Ids of the coding agents; a reviewer must be one of them. */
  coderIds: string[];
  /** The project's high-risk files and folders; defaults to agent-board's own list. */
  highRiskFiles?: string[];
  /** The project's base branch to diff against; falls back to the brief's base_ref when absent. */
  baseBranch?: string;
  /** File claims on the board; another agent's claim in this project blocks the merge (R4). */
  claims?: Claim[];
  /** The thread's project; scopes claims. Absent: every claim counts. */
  projectId?: string;
  /** The thread's current status; non-open threads (done/closed) cannot be merged. */
  threadStatus?: Thread["status"];
}

/**
 * Runs the four pre-merge rules and lists every failure.
 * @param input - thread state plus the repo and commit to check
 * @returns failure messages, each prefixed with its rule ("R1: ..."); empty means safe to merge
 */
export function runChecks(input: CheckInput): string[] {
  if (input.threadStatus && input.threadStatus !== "open") {
    return [`R1: thread is ${input.threadStatus}, not open.`];
  }
  const failures: string[] = [];
  const summarized =
    input.summaryThroughId > 0
      ? ` Posts up to #${input.summaryThroughId} are hidden behind the thread summary, so it may be there.`
      : "";

  const sha = resolveCommit(input.repo, input.sha);
  if (!sha) return [`R1: ${input.sha} is not a commit in ${input.repo}.`];

  const plan = [...input.posts]
    .reverse()
    .find((p) => p.stance === "propose" && PLAN_RE.test(p.body));
  if (!plan) {
    return [`R1: no [plan] post (stance propose) found, so the lead is unknown.${summarized}`];
  }
  const lead = plan.author_id;
  const brief = input.briefs.find((b) => b.agent_id === lead);

  failures.push(...checkVerified(input, sha, lead, brief, summarized));
  if (!brief) return failures;

  // The lead writes its own brief, so its base_ref can't be trusted to pick the diff range.
  const baseRef = input.baseBranch || brief.base_ref || "main";
  const changed = changedFiles(input.repo, baseRef, sha);
  if (!changed) {
    failures.push(`R2: could not diff ${baseRef}...${sha}.`);
    return failures;
  }
  failures.push(...checkMustNotTouch(changed, brief.must_not_touch));
  failures.push(...checkRisk(input, changed, baseRef, sha, plan, lead, summarized));
  failures.push(...checkClaims(changed, input.claims ?? [], lead, input.projectId));
  return failures;
}

/**
 * R1: the reviewer's newest verdict verifies this sha, the brief records it, and it is the branch tip.
 * @returns R1 failure messages
 */
function checkVerified(
  input: CheckInput,
  sha: string,
  lead: string,
  brief: Brief | undefined,
  summarized: string
): string[] {
  const failures: string[] = [];
  const reviewers = new Set(input.coderIds.filter((id) => id !== lead));
  const verdict = [...input.posts]
    .reverse()
    .find((p) => reviewers.has(p.author_id) && VERDICT_RE.test(p.body));

  if (!verdict) {
    failures.push(`R1: no [verified] or [changes_requested] post from a reviewer (not ${lead}).${summarized}`);
  } else {
    const [, kind, token] = verdict.body.match(VERDICT_RE)!;
    if (kind.toLowerCase() !== "verified") {
      failures.push(`R1: the reviewer's newest verdict is [changes_requested] (#${verdict.id}).`);
    } else if (!token || resolveCommit(input.repo, token) !== sha) {
      failures.push(
        `R1: the reviewer's newest [verified] (#${verdict.id}) names ${token ?? "no sha"}, not ${sha.slice(0, 12)}.`
      );
    }
  }

  if (!brief) {
    failures.push(`R1: ${lead} has no brief in this thread.`);
    return failures;
  }
  if (brief.status !== "verified") {
    failures.push(`R1: ${lead}'s brief status is "${brief.status}", not "verified" (reviewer runs board_review).`);
  }
  // Briefs from before board_review took a sha have none; the [verified] post still binds those.
  if (brief.reviewed_sha && resolveCommit(input.repo, brief.reviewed_sha) !== sha) {
    failures.push(
      `R1: board_review recorded ${brief.reviewed_sha.slice(0, 12)} on ${lead}'s brief, not ${sha.slice(0, 12)}.`
    );
  }
  if (!existsSync(brief.worktree)) {
    failures.push(`R1: ${lead}'s worktree ${brief.worktree} does not exist.`);
    return failures;
  }
  const tip = resolveCommit(brief.worktree, "HEAD");
  if (tip !== sha) {
    failures.push(`R1: branch tip in ${brief.worktree} is ${tip?.slice(0, 12) ?? "unknown"}, not ${sha.slice(0, 12)}.`);
  }
  failures.push(...checkReviewerWorktree(input.briefs, reviewers, sha));
  return failures;
}

/**
 * R1: a reviewer who has a brief reviewed from a worktree holding the verified sha, not one on the
 * base branch that lacks the code. A brief whose worktree is already gone is skipped.
 * @param reviewers - ids that may review (every coder but the lead)
 * @returns R1 failure messages
 */
function checkReviewerWorktree(briefs: Brief[], reviewers: Set<string>, sha: string): string[] {
  return briefs
    .filter((b) => reviewers.has(b.agent_id) && existsSync(b.worktree))
    .filter((b) => gitOut(b.worktree, ["merge-base", "--is-ancestor", sha, "HEAD"]) === null)
    .map(
      (b) =>
        `R1: ${b.agent_id}'s review worktree ${b.worktree} does not contain ${sha.slice(0, 12)}; base it on the lead's branch.`
    );
}

/**
 * R2: no changed path equals a must_not_touch entry or sits under one as a folder.
 * @returns one R2 failure per offending path
 */
function checkMustNotTouch(changed: string[], mustNotTouch: string[]): string[] {
  const failures: string[] = [];
  for (const file of changed) {
    const hit = mustNotTouch.find((raw) => {
      const pat = raw.replace(/^\.\//, "").replace(/\/+$/, "");
      return pat !== "" && (file === pat || file.startsWith(`${pat}/`));
    });
    if (hit) failures.push(`R2: ${file} is in must_not_touch ("${hit}").`);
  }
  return failures;
}

/**
 * R4: no changed path falls under a file or folder another agent claimed in this project,
 * so the pre-commit guard hook is optional.
 * @param lead - the merging agent; its own claims are fine
 * @param projectId - the thread's project; claims of other projects are ignored
 * @returns one R4 failure per offending path
 */
function checkClaims(changed: string[], claims: Claim[], lead: string, projectId?: string): string[] {
  const foreign = claims.filter(
    (c) => c.agent_id !== lead && (projectId === undefined || c.project_id === undefined || c.project_id === projectId)
  );
  const failures: string[] = [];
  for (const file of changed) {
    const taken = foreign.find((c) => pathCovers(c.path, file));
    if (taken) {
      failures.push(`R4: ${file} is claimed by ${taken.agent_id} (thread ${taken.thread_id}, claim "${taken.path}").`);
    }
  }
  return failures;
}

/**
 * R3: a high-risk change needs a Risk: high plan, a human [approved] naming that plan, and a
 * reviewer reply to it (support or challenge, not a verdict), so an amended plan isn't skipped.
 * @param lead - the plan's author; every other coder may reply as reviewer
 * @returns R3 failure messages
 */
function checkRisk(
  input: CheckInput,
  changed: string[],
  baseRef: string,
  sha: string,
  plan: Post,
  lead: string,
  summarized: string
): string[] {
  const rules = input.highRiskFiles ?? HIGH_RISK_FILES;
  const risky = changed.filter((f) => rules.some((rule) => pathCovers(rule, f)));
  risky.push(...dependencyChanges(input.repo, baseRef, sha, changed));
  if (risky.length === 0) return [];

  const failures: string[] = [];
  const files = risky.join(", ");
  if (!RISK_HIGH_RE.test(plan.body)) {
    failures.push(`R3: diff touches high-risk ${files}, but plan #${plan.id} does not say Risk: high.`);
  }
  const approved = input.posts.some(
    (p) =>
      p.author_id === "human" &&
      p.id > plan.id &&
      Number(p.body.match(APPROVAL_RE)?.[1]) === plan.id
  );
  if (!approved) {
    failures.push(
      `R3: diff touches high-risk ${files}, but human has not posted [approved] plan #${plan.id}.${summarized}`
    );
  }
  const reviewers = new Set(input.coderIds.filter((id) => id !== lead));
  const replied = input.posts.some(
    (p) =>
      reviewers.has(p.author_id) &&
      p.id > plan.id &&
      (p.stance === "support" || p.stance === "challenge") &&
      !VERDICT_RE.test(p.body)
  );
  if (!replied) {
    failures.push(
      `R3: diff touches high-risk ${files}, but no reviewer replied (support or challenge) to plan #${plan.id}.${summarized}`
    );
  }
  return failures;
}

/**
 * Lists files changed between the merge-base and the commit, old and new paths of renames both.
 * @returns repo-relative paths, or null when git fails
 */
function changedFiles(repo: string, baseRef: string, sha: string): string[] | null {
  const out = gitOut(repo, ["diff", "--no-renames", "--name-only", `${baseRef}...${sha}`]);
  return out === null ? null : out.split("\n").filter(Boolean);
}

/**
 * Lists the changed files that change dependencies, at any depth of a monorepo: a package.json
 * whose dependency fields differ from the merge-base, and any changed lockfile or pnpm-workspace.yaml.
 * @param changed - repo-relative paths changed between baseRef and sha
 * @returns labels such as "apps/web/package.json (dependencies)"
 */
function dependencyChanges(repo: string, baseRef: string, sha: string, changed: string[]): string[] {
  const base = gitOut(repo, ["merge-base", baseRef, sha]);
  return changed
    .filter((file) => {
      const name = file.slice(file.lastIndexOf("/") + 1);
      if (DEP_FILES.has(name)) return true;
      return name === "package.json" && depsChanged(repo, base, sha, file);
    })
    .map((file) => `${file} (dependencies)`);
}

/**
 * Says whether any dependency field of a package.json differs between the merge-base and the commit.
 * A package.json missing on one side counts as having no dependencies.
 * @param base - the merge-base commit, or null when git could not find one
 * @param path - repo-relative path of the package.json
 */
function depsChanged(repo: string, base: string | null, sha: string, path: string): boolean {
  const before = readDeps(repo, base, path);
  const after = readDeps(repo, sha, path);
  return JSON.stringify(before) !== JSON.stringify(after);
}

/**
 * Reads a package.json's dependency fields at a revision, with keys sorted for comparison.
 * @param path - repo-relative path of the package.json
 * @returns field name to sorted [name, version] pairs; unparseable files return a marker
 */
function readDeps(repo: string, rev: string | null, path: string): Record<string, unknown> {
  const raw = rev ? gitOut(repo, ["show", `${rev}:${path}`]) : null;
  if (raw === null) return {};
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(raw);
  } catch {
    // TODO: a broken package.json counts as changed deps only if the other side differs; good enough here.
    return { invalid: raw };
  }
  const out: Record<string, unknown> = {};
  for (const field of DEP_FIELDS) {
    const deps = pkg[field];
    if (deps && typeof deps === "object") {
      out[field] = Object.entries(deps as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    }
  }
  return out;
}

/** Resolves a revision to its full commit sha, or null if it isn't one. */
function resolveCommit(cwd: string, rev: string): string | null {
  return gitOut(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
}

/** Runs git and returns trimmed stdout, or null on any failure. */
function gitOut(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}
