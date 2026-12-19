import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { LEAD, REVIEWER, makeBoard, postsOf } from "./helpers.js";

const CODER = "tester";
const BRANCH = "feat/x";
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
// Unreachable on purpose: these tests must never touch the live board.
const DEAD_BOARD = "http://127.0.0.1:1";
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
 * Builds a temp repo on `base` with one commit and a worktree for `coder` on BRANCH.
 * @returns paths of the main repo and the worktree
 */
function makeRepo(coder: string = CODER, base = "main"): { repo: string; wt: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-wt-")));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", base, repo], { env: GIT_ENV });
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  const wt = join(root, `repo-${coder}`);
  git(repo, ["worktree", "add", "-q", "-b", BRANCH, wt, base]);
  return { repo, wt };
}

/** Commits one new file on the worktree's branch. */
function commitOnBranch(wt: string) {
  writeFileSync(join(wt, "b.txt"), "b\n");
  git(wt, ["add", "."]);
  git(wt, ["commit", "-qm", "work"]);
}

/** Runs `wt done` against the temp repo with the board unreachable. */
function wtDone(repo: string) {
  return spawnSync(process.execPath, ["--import", "tsx", CLI, "wt", "done", CODER, "--repo", repo], {
    cwd: REPO_DIR,
    env: { ...GIT_ENV, BOARD_URL: DEAD_BOARD },
    encoding: "utf8",
  });
}

/** Runs `wt done` asynchronously so an in-process test server can serve its requests. */
function wtDoneAsync(repo: string, coder: string, boardUrl: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, "wt", "done", coder, "--repo", repo], {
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

/** True when the branch still exists in the repo. */
function branchExists(repo: string): boolean {
  return git(repo, ["branch", "--list", BRANCH]) !== "";
}

/** Starts an in-process board server and closes it when the test finishes. */
async function startServer(t: TestContext, board: ReturnType<typeof makeBoard>["board"]): Promise<string> {
  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

test("wt done refuses an unmerged branch and removes nothing", () => {
  const { repo, wt } = makeRepo();
  commitOnBranch(wt);

  const res = wtDone(repo);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /\[wt done\] Refusing: .* not fully merged/);
  assert.ok(existsSync(wt));
  assert.ok(branchExists(repo));
});

test("wt done refuses a worktree with untracked files and removes nothing", () => {
  const { repo, wt } = makeRepo();
  commitOnBranch(wt);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  writeFileSync(join(wt, "stray.txt"), "oops\n");

  const res = wtDone(repo);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /\[wt done\] Refusing: .* uncommitted or untracked/);
  assert.ok(existsSync(join(wt, "stray.txt")));
  assert.ok(branchExists(repo));
});

test("wt done removes a merged, clean worktree and its branch", () => {
  const { repo, wt } = makeRepo();
  commitOnBranch(wt);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);

  const res = wtDone(repo);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
});

test("wt done against a live board releases brief/claims and posts [cleaned] as the coder", async (t) => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "feat", topic: "live cleanup" });

  const { repo, wt } = makeRepo(LEAD);
  commitOnBranch(wt);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);

  board.upsertBrief({
    threadId: "feat",
    agentId: LEAD,
    worktree: wt,
    owns: ["b.txt"],
    mustNotTouch: [],
    doneWhen: "merged",
  });
  board.claimPath("extra.txt", LEAD, "feat", "extra claim");
  assert.equal(board.listClaims("feat").length, 2);

  const url = await startServer(t, board);
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));

  assert.deepEqual(board.listBriefs("feat"), []);
  assert.deepEqual(board.listClaims("feat"), []);

  const posts = postsOf(raw, "feat");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].author_id, LEAD);
  assert.match(
    posts[0].body,
    new RegExp(`^\\[cleaned\\] ${LEAD}: removed worktree ${basename(wt)} and merged branch ${BRANCH}`)
  );
});

test("wt done succeeds in a master repo after a brief published without a base", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo(LEAD, "master");
  board.createProject({ id: "mp", name: "M", repoPath: repo, baseBranch: "master" });
  board.createThread({ id: "mfeat", topic: "master cleanup", projectId: "mp" });
  commitOnBranch(wt);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  board.upsertBrief({ threadId: "mfeat", agentId: LEAD, worktree: wt, owns: [], mustNotTouch: [], doneWhen: "d" });

  const url = await startServer(t, board);
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(wt));
});

test("wt done refuses a brief whose base_ref points at the feature branch until merged into project base", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo(LEAD, "main");
  board.createProject({ id: "p1", name: "P1", repoPath: repo, baseBranch: "main" });
  board.createThread({ id: "t1", topic: "spoofed base_ref", projectId: "p1" });
  commitOnBranch(wt);
  board.upsertBrief({
    threadId: "t1",
    agentId: LEAD,
    worktree: wt,
    baseRef: BRANCH,
    owns: [],
    mustNotTouch: [],
    doneWhen: "d",
  });

  const url = await startServer(t, board);
  const refused = await wtDoneAsync(repo, LEAD, url);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /\[wt done\] Refusing: .* not fully merged into main/);
  assert.ok(existsSync(wt));
  assert.ok(branchExists(repo));

  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  const ok = await wtDoneAsync(repo, LEAD, url);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
});

test("wt done uses project base_branch in a master repo with no brief", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo(LEAD, "master");
  board.createProject({ id: "mp", name: "M", repoPath: repo, baseBranch: "master" });
  commitOnBranch(wt);

  const url = await startServer(t, board);
  const refused = await wtDoneAsync(repo, LEAD, url);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /\[wt done\] Refusing: .* not fully merged into master/);
  assert.ok(existsSync(wt));
  assert.ok(branchExists(repo));

  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  const ok = await wtDoneAsync(repo, LEAD, url);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
});

test("wt done succeeds in a master repo when a stale brief still holds base_ref main", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo(LEAD, "master");
  board.createProject({ id: "mp", name: "M", repoPath: repo, baseBranch: "master" });
  board.createThread({ id: "mfeat", topic: "stale brief", projectId: "mp" });
  commitOnBranch(wt);
  board.upsertBrief({
    threadId: "mfeat",
    agentId: LEAD,
    worktree: wt,
    baseRef: "main",
    owns: [],
    mustNotTouch: [],
    doneWhen: "d",
  });
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);

  const url = await startServer(t, board);
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
});

test("wt done checks project base_branch develop even when main exists and holds the merge", async (t) => {
  const { board } = makeBoard();
  const { repo, wt } = makeRepo(LEAD, "develop");
  git(repo, ["branch", "main"]);
  board.createProject({ id: "dp", name: "D", repoPath: repo, baseBranch: "develop" });
  board.createThread({ id: "dfeat", topic: "develop precedence", projectId: "dp" });
  commitOnBranch(wt);
  // Merge into main only, not develop.
  git(repo, ["checkout", "-q", "main"]);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  git(repo, ["checkout", "-q", "develop"]);
  board.upsertBrief({
    threadId: "dfeat",
    agentId: LEAD,
    worktree: wt,
    baseRef: "main",
    owns: [],
    mustNotTouch: [],
    doneWhen: "d",
  });

  const url = await startServer(t, board);
  const refused = await wtDoneAsync(repo, LEAD, url);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /\[wt done\] Refusing: .* not fully merged into develop/);
  assert.ok(existsSync(wt));
  assert.ok(branchExists(repo));

  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  const ok = await wtDoneAsync(repo, LEAD, url);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
});

test("wt done falls back to main checkout branch when board is unreachable", () => {
  const { repo, wt } = makeRepo(CODER, "develop");
  git(repo, ["branch", "main"]);
  commitOnBranch(wt);
  // Merge into main only; main checkout stays on develop.
  git(repo, ["checkout", "-q", "main"]);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  git(repo, ["checkout", "-q", "develop"]);

  const refused = wtDone(repo);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /\[wt done\] Refusing: .* not fully merged into develop/);
  assert.ok(existsSync(wt));
  assert.ok(branchExists(repo));

  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  const ok = wtDone(repo);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
});

test("wt done removes worktree, deletes branch, and posts [cleaned] when main checkout is off base_branch", async (t) => {
  const { board, raw } = makeBoard();
  const { repo, wt } = makeRepo(LEAD, "develop");
  git(repo, ["branch", "main"]);
  board.createProject({ id: "dp", name: "D", repoPath: repo, baseBranch: "develop" });
  board.createThread({ id: "dfeat", topic: "off base checkout", projectId: "dp" });
  commitOnBranch(wt);
  // Merge into develop only, then switch the main checkout to main.
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  git(repo, ["checkout", "-q", "main"]);

  board.upsertBrief({
    threadId: "dfeat",
    agentId: LEAD,
    worktree: wt,
    owns: ["b.txt"],
    mustNotTouch: [],
    doneWhen: "merged into develop",
  });

  const url = await startServer(t, board);
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(wt));
  assert.ok(!branchExists(repo));
  assert.deepEqual(board.listBriefs("dfeat"), []);
  assert.deepEqual(board.listClaims("dfeat"), []);
  const posts = postsOf(raw, "dfeat");
  assert.equal(posts.length, 1);
  assert.match(posts[0].body, /^\[cleaned\] /);
});

test("wt done refuses to delete the project base_branch itself", async (t) => {
  const { board } = makeBoard();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-wt-")));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  const wt = join(root, `repo-${LEAD}`);
  git(repo, ["worktree", "add", "-q", "-b", "develop", wt, "main"]);

  board.createProject({ id: "dp", name: "D", repoPath: repo, baseBranch: "develop" });
  board.createThread({ id: "dfeat", topic: "base branch guard", projectId: "dp" });
  board.upsertBrief({ threadId: "dfeat", agentId: LEAD, worktree: wt, owns: [], mustNotTouch: [], doneWhen: "d" });

  const url = await startServer(t, board);
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /\[wt done\] Refusing: develop is the base branch/);
  assert.ok(existsSync(wt));
  assert.notEqual(git(repo, ["branch", "--list", "develop"]), "");
});

/**
 * Sets up a merged lead worktree on a thread whose lead brief is verified (so `wt done` keeps it)
 * and whose reviewer brief is still open, as after `[verified]` and `[merged]`.
 */
async function finishedThread(t: TestContext, mergedBody: string) {
  const { board, raw } = makeBoard();
  board.createThread({ id: "endt", topic: "thread end" });
  const { repo, wt } = makeRepo(LEAD);
  commitOnBranch(wt);
  git(repo, ["merge", "-q", "--ff-only", BRANCH]);
  board.upsertBrief({ threadId: "endt", agentId: LEAD, worktree: wt, owns: [], mustNotTouch: [], doneWhen: "d" });
  board.upsertBrief({ threadId: "endt", agentId: REVIEWER, worktree: `${wt}-rev`, owns: [], mustNotTouch: [], doneWhen: "d" });
  raw.prepare("UPDATE briefs SET status = 'verified' WHERE agent_id = ?").run(LEAD);
  board.post({ threadId: "endt", authorId: LEAD, stance: "synthesize", body: mergedBody });
  const url = await startServer(t, board);
  return { board, raw, repo, url };
}

test("wt done marks the thread done once every brief owner has [cleaned] after [merged]", async (t) => {
  const { board, raw, repo, url } = await finishedThread(t, "[merged] abc1234");
  board.post({ threadId: "endt", authorId: REVIEWER, stance: "synthesize", body: "[cleaned] antigravity: done" });
  board.clearAgentWork(REVIEWER, "endt");

  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(board.read("endt", "human").thread.status, "done");
  assert.match(postsOf(raw, "endt").at(-1)!.body, /^\[cleaned\] claude-code:/);
  assert.match(res.stdout, /Marked thread endt done/);
});

test("wt done leaves a non-open thread alone", async (t) => {
  const { board, repo, url } = await finishedThread(t, "[merged] abc1234");
  board.post({ threadId: "endt", authorId: REVIEWER, stance: "synthesize", body: "[cleaned] antigravity: done" });
  board.clearAgentWork(REVIEWER, "endt");
  board.closeThread("endt");

  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(board.read("endt", "human").thread.status, "closed");
});

test("wt done leaves the thread open while another brief owner has not cleaned up", async (t) => {
  const { board, repo, url } = await finishedThread(t, "[merged] abc1234");
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(board.read("endt", "human").thread.status, "open");
});

test("wt done leaves the thread open when [merged] appears only mid-sentence", async (t) => {
  const { board, repo, url } = await finishedThread(t, "[progress] will post once [merged] lands");
  board.clearAgentWork(REVIEWER, "endt");
  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(board.read("endt", "human").thread.status, "open");
});

test("wt done keeps Lead's verified brief row while still marking thread done after [cleaned]", async (t) => {
  const { board, repo, url } = await finishedThread(t, "[merged] abc1234");
  board.post({ threadId: "endt", authorId: REVIEWER, stance: "synthesize", body: "[cleaned] antigravity: done" });
  board.clearAgentWork(REVIEWER, "endt");

  const res = await wtDoneAsync(repo, LEAD, url);
  assert.equal(res.status, 0, res.stderr);
  const read = board.read("endt", "human");
  assert.equal(read.thread.status, "done");
  assert.ok(
    read.briefs.some((b) => b.agent_id === LEAD && b.status === "verified"),
    "verified brief is deliberately preserved for auditability"
  );
});
