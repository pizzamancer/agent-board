import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { HUB_HIGH_RISK_FILES, type Brief, type Claim, type Post } from "../src/board.js";
import { runChecks } from "../src/check.js";
import { createApp } from "../src/server.js";
import { LEAD, REVIEWER, makeBoard } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
const DEAD_BOARD = "http://127.0.0.1:1";
const THREAD = "feat";
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

/** Runs git in a directory and returns trimmed stdout. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

/**
 * Builds a temp repo on `base` (with a package.json) and a lead worktree on feat/x.
 * @returns paths of the main repo and the worktree
 */
function makeRepo(base = "main"): { repo: string; wt: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-check-")));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", base, repo], { env: GIT_ENV });
  writeFileSync(join(repo, "a.txt"), "a\n");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "server.ts"), "s\n");
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ scripts: { t: "x" }, dependencies: { zod: "^3" } }, null, 2)
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  const wt = join(root, "repo-lead");
  git(repo, ["worktree", "add", "-q", "-b", "feat/x", wt, base]);
  return { repo, wt };
}

/**
 * Writes files in the worktree and commits them.
 * @returns the new commit's full sha
 */
function commit(wt: string, files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, path)), { recursive: true });
    writeFileSync(join(wt, path), content);
  }
  git(wt, ["add", "-A"]);
  git(wt, ["commit", "-qm", "work"]);
  return git(wt, ["rev-parse", "HEAD"]);
}

let nextId = 1;
/** Builds a post with the fields the check reads. */
function post(author_id: string, body: string, stance: Post["stance"] = "synthesize"): Post {
  return {
    id: nextId++,
    thread_id: THREAD,
    parent_id: null,
    author_id,
    stance,
    body,
    model: "",
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    created_at: 0,
  };
}

/** Builds the lead's brief for the worktree. */
function brief(wt: string, overrides: Partial<Brief> = {}): Brief {
  return {
    thread_id: THREAD,
    agent_id: LEAD,
    worktree: wt,
    base_ref: "main",
    owns: [],
    must_not_touch: [],
    done_when: "done",
    status: "verified",
    updated_at: 0,
    ...overrides,
  };
}

/**
 * A happy-path thread: high-risk plan, human approval, reviewer reply to the plan, reviewer verified the sha.
 * @returns the posts, with the plan post first
 */
function happyPosts(sha: string): Post[] {
  const plan = post(LEAD, "[plan] Risk: high. Touch server.ts.", "propose");
  return [
    plan,
    post("human", `[approved] plan #${plan.id}`, "question"),
    post(REVIEWER, `[plan] support #${plan.id}: add a test for x`, "support"),
    post(LEAD, `[ready_for_review] feat/x @ ${sha}`),
    post(REVIEWER, `[verified] ${sha.slice(0, 7)} ran tests`, "support"),
  ];
}

/** Runs the pure check with defaults filled in. */
function check(
  repo: string,
  sha: string,
  posts: Post[],
  briefs: Brief[],
  summaryThroughId = 0,
  highRiskFiles?: string[],
  baseBranch?: string,
  claims?: Claim[],
  projectId?: string
) {
  return runChecks({
    repo,
    sha,
    posts,
    briefs,
    summaryThroughId,
    coderIds: [LEAD, REVIEWER],
    highRiskFiles,
    baseBranch,
    claims,
    projectId,
  });
}

/** Builds a claim with the fields the check reads. */
function claim(path: string, agent_id: string, project_id = "proj"): Claim {
  return { project_id, path, agent_id, thread_id: "other", note: "", claimed_at: 0 };
}

test("all rules pass for a verified, approved, high-risk change", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  assert.deepEqual(check(repo, sha, happyPosts(sha), [brief(wt)]), []);
});

test("R1 accepts a backticked sha and rejects a verdict that names no sha", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const ticked = happyPosts(sha).slice(0, 3);
  ticked.push(post(REVIEWER, `[verified] \`${sha.slice(0, 9)}\` ran tests`, "support"));
  assert.deepEqual(check(repo, sha, ticked, [brief(wt)]), []);

  const bare = happyPosts(sha).slice(0, 3);
  bare.push(post(REVIEWER, "[verified] added tests look good", "support"));
  const failures = check(repo, sha, bare, [brief(wt)]);
  assert.ok(failures.some((f) => /^R1/.test(f) && /no sha/.test(f)), failures.join("\n"));
});

test("R1 fails when the verified sha is not the one being checked", () => {
  const { repo, wt } = makeRepo();
  const old = commit(wt, { "a.txt": "1\n" });
  const sha = commit(wt, { "a.txt": "2\n" });
  const posts = happyPosts(old);
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(failures.some((f) => /^R1/.test(f) && /verified/.test(f)), failures.join("\n"));
});

test("R1 fails when a [changes_requested] follows the [verified]", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const posts = [...happyPosts(sha), post(REVIEWER, `[changes_requested] ${sha} 1. fix x`, "challenge")];
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(failures.some((f) => /^R1/.test(f) && /changes_requested/.test(f)), failures.join("\n"));
});

test("R1 fails when the branch tip moved past the verified sha", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  commit(wt, { "a.txt": "2\n" });
  const failures = check(repo, sha, happyPosts(sha), [brief(wt)]);
  assert.ok(failures.some((f) => /^R1/.test(f) && /tip/.test(f)), failures.join("\n"));
});

test("R1 fails when the [verified] is posted by the lead or by human", () => {
  for (const author of [LEAD, "human"]) {
    const { repo, wt } = makeRepo();
    const sha = commit(wt, { "a.txt": "1\n" });
    const posts = happyPosts(sha).slice(0, 3);
    posts.push(post(author, `[verified] ${sha}`, "support"));
    const failures = check(repo, sha, posts, [brief(wt)]);
    assert.ok(failures.some((f) => /^R1/.test(f)), `${author}: ${failures.join("\n")}`);
  }
});

test("R1 fails when the brief's recorded verdict is not verified", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const failures = check(repo, sha, happyPosts(sha), [brief(wt, { status: "ready_for_verify" })]);
  assert.ok(failures.some((f) => /^R1/.test(f) && /board_review/.test(f)), failures.join("\n"));
});

test("R1 checks the sha board_review recorded on the brief", () => {
  const { repo, wt } = makeRepo();
  const old = commit(wt, { "a.txt": "1\n" });
  const sha = commit(wt, { "a.txt": "2\n" });
  const posts = happyPosts(sha);

  assert.deepEqual(check(repo, sha, posts, [brief(wt, { reviewed_sha: sha.slice(0, 7) })]), []);
  assert.deepEqual(check(repo, sha, posts, [brief(wt, { reviewed_sha: null })]), []);

  for (const recorded of [old, "deadbeef"]) {
    const failures = check(repo, sha, posts, [brief(wt, { reviewed_sha: recorded })]);
    assert.ok(failures.some((f) => /^R1/.test(f) && /board_review/.test(f) && f.includes(recorded.slice(0, 8))), failures.join("\n"));
  }
});

test("R1 fails cleanly when the lead has no brief or the worktree is gone", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const noBrief = check(repo, sha, happyPosts(sha), []);
  assert.ok(noBrief.some((f) => /^R1/.test(f) && /brief/.test(f)), noBrief.join("\n"));

  const gone = check(repo, sha, happyPosts(sha), [brief(join(wt, "nope"))]);
  assert.ok(gone.some((f) => /^R1/.test(f) && /worktree/.test(f)), gone.join("\n"));
});

test("R2 fails when the diff touches a must_not_touch file or folder", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n", "docs/x.md": "x\n" });
  const failures = check(repo, sha, happyPosts(sha), [
    brief(wt, { must_not_touch: ["a.txt", "docs/"] }),
  ]);
  const r2 = failures.filter((f) => /^R2/.test(f));
  assert.equal(r2.length, 2, failures.join("\n"));
  assert.ok(r2.some((f) => f.includes("a.txt")));
  assert.ok(r2.some((f) => f.includes("docs/x.md")));
});

test("R2 sees the old path of a rename", () => {
  const { repo, wt } = makeRepo();
  git(wt, ["mv", "a.txt", "b.txt"]);
  const sha = commit(wt, {});
  const failures = check(repo, sha, happyPosts(sha), [brief(wt, { must_not_touch: ["a.txt"] })]);
  assert.ok(failures.some((f) => /^R2/.test(f) && f.includes("a.txt")), failures.join("\n"));
});

test("R2 does not match a sibling that only shares a prefix", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "docs2/x.md": "x\n" });
  const failures = check(repo, sha, happyPosts(sha), [brief(wt, { must_not_touch: ["docs"] })]);
  assert.deepEqual(failures, []);
});

test("R3 fails for a high-risk file when the plan says Risk: low", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  posts[0] = { ...posts[0], body: "[plan] Risk: low." };
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(failures.some((f) => /^R3/.test(f) && /Risk: high/.test(f)), failures.join("\n"));
});

test("R3's default list covers every hub high-risk file, token code included", () => {
  assert.ok(HUB_HIGH_RISK_FILES.includes("src/config.ts") && HUB_HIGH_RISK_FILES.includes("src/owner-token.ts"));
  for (const file of HUB_HIGH_RISK_FILES) {
    const { repo, wt } = makeRepo();
    mkdirSync(dirname(join(wt, file)), { recursive: true });
    const sha = commit(wt, { [file]: "changed\n" });
    const posts = happyPosts(sha);
    posts[0] = { ...posts[0], body: "[plan] Risk: low." };
    const failures = check(repo, sha, posts, [brief(wt)]);
    assert.ok(failures.some((f) => /^R3/.test(f) && f.includes(file)), `${file}:\n${failures.join("\n")}`);
  }
});

test("R3 fails for a high-risk rename that hides the old path", () => {
  const { repo, wt } = makeRepo();
  git(wt, ["mv", "src/server.ts", "src/srv.ts"]);
  const sha = commit(wt, {});
  const posts = happyPosts(sha);
  posts[0] = { ...posts[0], body: "[plan] Risk: low." };
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(failures.some((f) => /^R3/.test(f)), failures.join("\n"));
});

test("R3 fails when the approval names an older plan", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  const newer = post(LEAD, "[plan] Risk: high. Revised.", "propose");
  posts.splice(2, 0, newer);
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(
    failures.some((f) => /^R3/.test(f) && f.includes(`#${newer.id}`)),
    failures.join("\n")
  );
});

test("R3 ignores a [plan]-tagged reply that is not a propose post", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  posts.splice(1, 0, post(LEAD, "[plan] amendment: folding in review notes", "synthesize"));
  assert.deepEqual(check(repo, sha, posts, [brief(wt)]), []);
});

test("R3 fails when the approval is not from human", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  posts[1] = { ...posts[1], author_id: REVIEWER };
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(failures.some((f) => /^R3/.test(f) && /approved/.test(f)), failures.join("\n"));
});

test("R3 counts the approval only as the post's leading tag", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  posts[1] = { ...posts[1], body: `ok then [approved] plan #${posts[0].id}` };
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(failures.some((f) => /^R3/.test(f) && /approved/.test(f)), failures.join("\n"));
});

test("R3 fails a high-risk change when the reviewer never replied to the newest plan", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  // Built in id order: the reviewer replied to the first plan, then the owner approved the amended
  // plan, and the reviewer's only later post is [verified] (stance support), which must not count.
  const plan = post(LEAD, "[plan] Risk: high. Touch server.ts.", "propose");
  const head = [
    plan,
    post("human", `[approved] plan #${plan.id}`, "question"),
    post(REVIEWER, `[plan] support #${plan.id}`, "support"),
  ];
  const amended = post(LEAD, "[plan] Risk: high. Amended.", "propose");
  const approval = post("human", `[approved] plan #${amended.id}`, "question");
  const reply = post(REVIEWER, `[plan] challenge #${amended.id}: missing a test`, "challenge");
  const tail = [post(LEAD, `[ready_for_review] feat/x @ ${sha}`), post(REVIEWER, `[verified] ${sha}`, "support")];
  assert.ok(tail[1].id > amended.id, "the verdict must come after the amended plan to test the verdict exclusion");

  const failures = check(repo, sha, [...head, amended, approval, ...tail], [brief(wt)]);
  assert.ok(
    failures.some((f) => /^R3/.test(f) && /reviewer/.test(f) && f.includes(`#${amended.id}`)),
    failures.join("\n")
  );
  assert.deepEqual(check(repo, sha, [...head, amended, approval, reply, ...tail], [brief(wt)]), []);
});

test("R3 does not ask for a reviewer plan reply on a low-risk change", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "changed\n" });
  const posts = happyPosts(sha).filter((p) => !(p.author_id === REVIEWER && p.body.startsWith("[plan]")));
  assert.deepEqual(check(repo, sha, posts, [brief(wt)]), []);
});

test("R3 accepts [plan_review] replies and never treats [plan_review] with stance propose as a [plan]", () => {
  for (const stance of ["support", "challenge"] as const) {
    const { repo, wt } = makeRepo();
    const sha = commit(wt, { "src/server.ts": "changed\n" });
    const plan = post(LEAD, "[plan] Risk: high. Touch server.ts.", "propose");
    const posts = [
      plan,
      post(REVIEWER, `[plan_review] ${stance} #${plan.id}: add a test`, stance),
      post("human", `[approved] plan #${plan.id}`, "support"),
      post(LEAD, `[ready_for_review] feat/x @ ${sha}`),
      post(REVIEWER, `[verified] ${sha.slice(0, 7)} ran tests`, "support"),
    ];
    assert.deepEqual(check(repo, sha, posts, [brief(wt)]), []);
  }

  // A [plan_review] accidentally posted with stance propose must not hijack the [plan] slot or count as a reply.
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const plan = post(LEAD, "[plan] Risk: high. Touch server.ts.", "propose");
  const posts = [
    plan,
    post(REVIEWER, `[plan_review] looks ok #${plan.id}`, "propose"),
    post("human", `[approved] plan #${plan.id}`, "support"),
    post(LEAD, `[ready_for_review] feat/x @ ${sha}`),
    post(REVIEWER, `[verified] ${sha.slice(0, 7)} ran tests`, "support"),
  ];
  const failures = check(repo, sha, posts, [brief(wt)]);
  assert.ok(
    failures.some((f) => /^R3/.test(f) && /no reviewer replied/.test(f) && f.includes(`#${plan.id}`)),
    failures.join("\n")
  );
  assert.equal(failures.some((f) => /^R1/.test(f)), false, "lead must still be resolved from the real [plan]");
});

test("R1 fails when the reviewer's worktree does not contain the verified sha", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "changed\n" });
  const root = dirname(repo);
  const onMain = join(root, "repo-review-main");
  git(repo, ["worktree", "add", "-q", "--detach", onMain, "main"]);
  const stale = check(repo, sha, happyPosts(sha), [brief(wt), brief(onMain, { agent_id: REVIEWER })]);
  assert.ok(stale.some((f) => /^R1/.test(f) && f.includes(onMain)), stale.join("\n"));

  const onBranch = join(root, "repo-review-branch");
  git(repo, ["worktree", "add", "-q", "--detach", onBranch, sha]);
  assert.deepEqual(check(repo, sha, happyPosts(sha), [brief(wt), brief(onBranch, { agent_id: REVIEWER })]), []);
});

test("R3 treats a package.json scripts-only change as low risk", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, {
    "package.json": JSON.stringify({ scripts: { t: "y" }, dependencies: { zod: "^3" } }, null, 2),
  });
  const posts = happyPosts(sha).filter((p) => !p.body.startsWith("[approved]"));
  posts[0] = { ...posts[0], body: "[plan] Risk: low." };
  assert.deepEqual(check(repo, sha, posts, [brief(wt)]), []);
});

test("R3 fails for a package.json dependency change without approval", () => {
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const { repo, wt } = makeRepo();
    const pkg: Record<string, unknown> = { scripts: { t: "x" }, dependencies: { zod: "^3" } };
    pkg[field] = { ...((pkg[field] as object) ?? {}), leftpad: "1" };
    const sha = commit(wt, { "package.json": JSON.stringify(pkg, null, 2) });
    const posts = happyPosts(sha).filter((p) => !p.body.startsWith("[approved]"));
    posts[0] = { ...posts[0], body: "[plan] Risk: low." };
    const failures = check(repo, sha, posts, [brief(wt)]);
    assert.ok(
      failures.some((f) => /^R3/.test(f) && f.includes("package.json")),
      `${field}: ${failures.join("\n")}`
    );
  }
});

/**
 * Commits `files` on a low-risk, unapproved plan and runs the check.
 * @returns the check's failures
 */
function checkLowRisk(files: Record<string, string>): string[] {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, files);
  const posts = happyPosts(sha).filter((p) => !p.body.startsWith("[approved]"));
  posts[0] = { ...posts[0], body: "[plan] Risk: low." };
  return check(repo, sha, posts, [brief(wt)]);
}

test("R3 fails for a dependency change in a nested workspace package.json", () => {
  const failures = checkLowRisk({
    "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { leftpad: "1" } }, null, 2),
  });
  assert.ok(
    failures.some((f) => /^R3/.test(f) && f.includes("apps/web/package.json (dependencies)")),
    failures.join("\n")
  );
});

test("R3 treats a nested package.json with no dependency change as low risk", () => {
  assert.deepEqual(checkLowRisk({ "apps/web/package.json": JSON.stringify({ name: "web", scripts: { t: "x" } }) }), []);
});

test("R3 fails for a lockfile change at any depth, even with every package.json untouched", () => {
  for (const lock of ["pnpm-lock.yaml", "services/proxy/package-lock.json", "yarn.lock", "bun.lock"]) {
    const failures = checkLowRisk({ [lock]: "changed\n" });
    assert.ok(
      failures.some((f) => /^R3/.test(f) && f.includes(`${lock} (dependencies)`)),
      `${lock}: ${failures.join("\n")}`
    );
  }
});

test("R3 fails for a pnpm-workspace.yaml change, which holds the catalog versions", () => {
  const failures = checkLowRisk({ "pnpm-workspace.yaml": "catalog:\n  zod: ^4\n" });
  assert.ok(
    failures.some((f) => /^R3/.test(f) && f.includes("pnpm-workspace.yaml (dependencies)")),
    failures.join("\n")
  );
});

test("a missing plan on a summarized thread says the posts were summarized", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const posts = happyPosts(sha).slice(1);
  const failures = check(repo, sha, posts, [brief(wt)], 99);
  assert.ok(failures.some((f) => /summar/.test(f)), failures.join("\n"));
});

test("an unknown sha fails instead of throwing", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const failures = check(repo, "deadbeefdeadbeef", happyPosts(sha), [brief(wt)]);
  assert.ok(failures.length > 0);
});

test("CLI check exits 2 on missing arguments", () => {
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, "check", THREAD], {
    cwd: REPO_DIR,
    env: { ...GIT_ENV, BOARD_URL: DEAD_BOARD },
    encoding: "utf8",
  });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /Usage: agent-board check/);
});

/** Runs `check` asynchronously so an in-process server can answer it. */
function checkCli(args: string[], boardUrl: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, "check", ...args], {
      cwd: REPO_DIR,
      env: { ...GIT_ENV, BOARD_URL: boardUrl },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("CLI check reads every page of a live thread and exits 0 or 1", async (t) => {
  const { board } = makeBoard();
  board.createThread({ id: THREAD, topic: "check", maxPosts: 200 });
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });

  const plan = board.post({ threadId: THREAD, authorId: LEAD, stance: "propose", body: "[plan] Risk: high" }).post;
  board.post({ threadId: THREAD, authorId: "human", stance: "question", body: `[approved] plan #${plan.id}` });
  board.post({ threadId: THREAD, authorId: REVIEWER, stance: "support", body: `[plan] support #${plan.id}` });
  // Push the plan and approval out of the newest page so paging is exercised.
  for (let i = 0; i < 60; i++) {
    board.post({ threadId: THREAD, authorId: i % 2 ? LEAD : REVIEWER, stance: "synthesize", body: `note ${i}` });
    if (i % 5 === 4) board.post({ threadId: THREAD, authorId: "human", stance: "question", body: "ok" });
  }
  board.upsertBrief({ threadId: THREAD, agentId: LEAD, worktree: wt, owns: [], mustNotTouch: [], doneWhen: "d" });
  board.post({ threadId: THREAD, authorId: REVIEWER, stance: "support", body: `[verified] ${sha}` });

  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const before = await checkCli([THREAD, sha, "--repo", repo], url);
  assert.equal(before.status, 1, before.stdout + before.stderr);
  assert.match(before.stderr, /R1.*board_review/);

  board.setBriefStatus(THREAD, LEAD, "verified", REVIEWER);
  const after = await checkCli([THREAD, sha, "--repo", repo], url);
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /\[check\] OK/);
});

test("R3 uses a project's highRiskFiles: exact files and folder prefixes", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/auth/login.ts": "x\n", "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  posts[0] = { ...posts[0], body: "[plan] Risk: low." };

  const custom = check(repo, sha, posts, [brief(wt)], 0, ["src/auth/", "db"]);
  assert.ok(custom.some((f) => /^R3/.test(f) && /src\/auth\/login\.ts/.test(f)), custom.join("\n"));
  assert.ok(!custom.some((f) => /server\.ts/.test(f)), "server.ts is not high-risk for this project");

  const prefixOnly = check(repo, commit(wt, { "dbx.ts": "x\n" }), posts, [brief(wt)], 0, ["db"]);
  assert.ok(!prefixOnly.some((f) => /^R3/.test(f)), "db does not cover dbx.ts");
});

test("CLI check reads the project's repo and high-risk files when --repo is omitted", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo();
  board.createProject({ id: "proj", name: "Proj", repoPath: repo, highRiskFiles: ["a.txt"] });
  board.createThread({ id: "pfeat", topic: "check", projectId: "proj" });
  const sha = commit(wt, { "a.txt": "changed\n" });
  board.post({ threadId: "pfeat", authorId: LEAD, stance: "propose", body: "[plan] Risk: low" });
  board.upsertBrief({ threadId: "pfeat", agentId: LEAD, worktree: wt, owns: [], mustNotTouch: [], doneWhen: "d" });
  board.post({ threadId: "pfeat", authorId: REVIEWER, stance: "support", body: `[verified] ${sha}` });
  board.setBriefStatus("pfeat", LEAD, "verified", REVIEWER);

  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const res = await checkCli(["pfeat", sha], url);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /R3: diff touches high-risk a\.txt/);
});

test("CLI check names a --repo folder that does not exist instead of crashing", async (t) => {
  const { board } = makeBoard();
  board.createThread({ id: "gone", topic: "check" });
  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const missing = join(tmpdir(), "agent-board-no-such-repo", "path", "to", "repo");

  const res = await checkCli(["gone", "abc1234", "--repo", missing], url);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(res.stderr.trim(), `No such folder: ${missing}`);
});

test("CLI check fails closed (exit 1) when the board is unreachable", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, "check", THREAD, sha, "--repo", repo], {
    cwd: REPO_DIR,
    env: { ...GIT_ENV, BOARD_URL: DEAD_BOARD },
    encoding: "utf8",
  });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /Could not read thread/);
  assert.doesNotMatch(res.stdout, /\[check\] OK/);
});

test("R3 diffs against the project's base branch, not a brief base_ref pointed at the feature branch", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  const posts = happyPosts(sha);
  posts[0] = { ...posts[0], body: "[plan] Risk: low." };

  const failures = check(repo, sha, posts, [brief(wt, { base_ref: "feat/x" })], 0, undefined, "main");
  assert.ok(failures.some((f) => /^R3/.test(f) && /server\.ts/.test(f)), failures.join("\n"));
});

test("a master repo with no main branch passes once approved, whatever the brief's base_ref says", () => {
  const { repo, wt } = makeRepo("master");
  const sha = commit(wt, { "src/server.ts": "changed\n" });
  assert.deepEqual(check(repo, sha, happyPosts(sha), [brief(wt, { base_ref: "main" })], 0, undefined, "master"), []);
});

test("CLI check diffs against the thread project's base branch", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo("master");
  board.createProject({ id: "mproj", name: "M", repoPath: repo, baseBranch: "master", highRiskFiles: ["a.txt"] });
  board.createThread({ id: "mfeat", topic: "check", projectId: "mproj" });
  const sha = commit(wt, { "a.txt": "changed\n" });
  board.post({ threadId: "mfeat", authorId: LEAD, stance: "propose", body: "[plan] Risk: low" });
  board.upsertBrief({
    threadId: "mfeat",
    agentId: LEAD,
    worktree: wt,
    baseRef: "feat/x",
    owns: [],
    mustNotTouch: [],
    doneWhen: "d",
  });
  board.post({ threadId: "mfeat", authorId: REVIEWER, stance: "support", body: `[verified] ${sha}` });
  board.setBriefStatus("mfeat", LEAD, "verified", REVIEWER);

  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const res = await checkCli(["mfeat", sha], url);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /R3: diff touches high-risk a\.txt/);
});

test("R4 fails when the diff touches a file or folder another agent claimed in this project", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n", "src/db/x.ts": "x\n" });
  const claims = [claim("a.txt", REVIEWER), claim("src/db/", "w1")];
  const failures = check(repo, sha, happyPosts(sha), [brief(wt)], 0, undefined, undefined, claims, "proj");
  assert.ok(failures.some((f) => /^R4: a\.txt is claimed by antigravity/.test(f)), failures.join("\n"));
  assert.ok(failures.some((f) => /^R4: src\/db\/x\.ts is claimed by w1/.test(f)), failures.join("\n"));
});

test("R4 ignores the lead's own claims, other projects' claims and unclaimed files", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n", "srcx/y.ts": "y\n" });
  const claims = [claim("a.txt", LEAD), claim("a.txt", REVIEWER, "elsewhere"), claim("src", REVIEWER)];
  assert.deepEqual(check(repo, sha, happyPosts(sha), [brief(wt)], 0, undefined, undefined, claims, "proj"), []);
});

test("R4 with no project counts every other agent's claim", () => {
  const { repo, wt } = makeRepo();
  const sha = commit(wt, { "a.txt": "1\n" });
  const failures = check(repo, sha, happyPosts(sha), [brief(wt)], 0, undefined, undefined, [claim("a.txt", REVIEWER, "any")]);
  assert.ok(failures.some((f) => /^R4/.test(f)), failures.join("\n"));
});

/**
 * Builds a verified, low-risk thread "cfeat" in project "proj" whose commit changes a.txt.
 * @returns the board and the sha to check
 */
function claimThread() {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo();
  board.createProject({ id: "proj", name: "Proj", repoPath: repo, highRiskFiles: [] });
  board.createThread({ id: "cfeat", topic: "check", projectId: "proj" });
  board.createThread({ id: "cother", topic: "other", projectId: "proj" });
  const sha = commit(wt, { "a.txt": "changed\n" });
  board.post({ threadId: "cfeat", authorId: LEAD, stance: "propose", body: "[plan] Risk: low" });
  board.upsertBrief({ threadId: "cfeat", agentId: LEAD, worktree: wt, owns: [], mustNotTouch: [], doneWhen: "d" });
  board.post({ threadId: "cfeat", authorId: REVIEWER, stance: "support", body: `[verified] ${sha}` });
  board.setBriefStatus("cfeat", LEAD, "verified", REVIEWER);
  return { board, sha };
}

test("CLI check fails on a file another agent claimed in another thread of the project", async (t) => {
  const { board, sha } = claimThread();
  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal((await checkCli(["cfeat", sha], url)).status, 0, "passes before the claim");
  board.claimPath("a.txt", REVIEWER, "cother");
  const res = await checkCli(["cfeat", sha], url);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /R4: a\.txt is claimed by antigravity/);
});

test("CLI check fails closed (exit 1) when the claims cannot be read", async (t) => {
  const { board, sha } = claimThread();
  const cfg = loadConfig();
  const app = createApp(board, cfg, "<html></html>");
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/api/claims")) {
      res.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"boom"}');
      return;
    }
    app(req, res);
  }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const res = await checkCli(["cfeat", sha], url);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /Could not read claims/);
  assert.doesNotMatch(res.stdout, /\[check\] OK/);
});

test("CLI check refuses a done thread even if human posted [approved] on it", async (t) => {
  const { board, sha } = claimThread();
  board.markDone("cfeat");
  board.post({ threadId: "cfeat", authorId: "human", stance: "support", body: "[approved] plan #1" });
  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const res = await checkCli(["cfeat", sha], url);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /R1: thread is done, not open/);
});
