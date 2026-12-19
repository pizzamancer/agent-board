import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Brief, Claim } from "../src/board.js";
import {
  BOARD_TIMEOUT_MS,
  GUARD_MARKER,
  buildHookScript,
  findGuardViolations,
  identifyAgent,
  installGuardHook,
  pathCovers,
} from "../src/guard.js";
import { createApp } from "../src/server.js";
import { LEAD, REVIEWER, makeBoard } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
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

/** Builds a Claim row with defaults. */
function claim(path: string, agent_id: string, thread_id = "feat"): Claim {
  return { path, agent_id, thread_id, note: "", claimed_at: 0 };
}

/** Builds a Brief row with defaults. */
function brief(agent_id: string, worktree: string, extra: Partial<Brief> = {}): Brief {
  return {
    thread_id: "feat",
    agent_id,
    worktree,
    base_ref: "main",
    owns: [],
    must_not_touch: [],
    done_when: "done",
    status: "active",
    ...extra,
  } as Brief;
}

/**
 * Builds a temp repo on main with a lead and a reviewer worktree.
 * @returns paths of the main repo and both worktrees
 */
function makeRepo(): { repo: string; leadWt: string; reviewerWt: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-guard-")));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, "server.ts"), "s\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  const leadWt = join(root, `repo-${LEAD}`);
  const reviewerWt = join(root, `repo-${REVIEWER}`);
  git(repo, ["worktree", "add", "-q", "-b", "feat/x", leadWt, "main"]);
  git(repo, ["worktree", "add", "-q", "-b", "review/x", reviewerWt, "main"]);
  return { repo, leadWt, reviewerWt };
}

/** Runs `git commit` asynchronously so an in-process test server can answer the hook. */
function commitAsync(cwd: string, boardUrl: string, extraArgs: string[] = []) {
  return new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn("git", ["commit", "-qm", "work", ...extraArgs], {
      cwd,
      env: { ...GIT_ENV, BOARD_URL: boardUrl },
    });
    let stderr = "";
    child.stdout.on("data", (d) => (stderr += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

test("pathCovers matches the exact file and everything under a directory claim", () => {
  assert.ok(pathCovers("server.ts", "server.ts"));
  assert.ok(pathCovers("src/auth", "src/auth/login.ts"));
  assert.ok(pathCovers("src/auth/", "src/auth/login.ts"));
  assert.ok(pathCovers("src/auth/**", "src/auth/deep/x.ts"));
  assert.ok(pathCovers("./src/auth", "src/auth/login.ts"));
  assert.ok(!pathCovers("src/auth", "src/authz.ts"), "a sibling with the same prefix is not covered");
  assert.ok(!pathCovers("server.ts", "tests/server.ts"));
  assert.ok(!pathCovers("", "a.txt"), "an empty claim covers nothing");
});

test("identifyAgent picks the agent whose brief names this worktree", () => {
  const briefs = [brief(REVIEWER, "/w/repo-antigravity"), brief(LEAD, "/w/repo-claude-code")];
  assert.equal(identifyAgent("/w/repo-claude-code", briefs), LEAD);
  assert.equal(identifyAgent("/w/repo", briefs), undefined, "the main checkout belongs to no agent");
});

test("findGuardViolations blocks another agent's claim and your own must_not_touch", () => {
  const violations = findGuardViolations({
    me: LEAD,
    staged: ["server.ts", "ui.html", "src/auth/token.ts", "a.txt"],
    claims: [claim("server.ts", REVIEWER), claim("ui.html", LEAD)],
    briefs: [
      brief(LEAD, "/w/lead", { must_not_touch: ["src/auth/"] }),
      brief(REVIEWER, "/w/rev"),
    ],
    repoWorktrees: ["/w/lead", "/w/rev"],
  });
  assert.deepEqual(violations, [
    { file: "server.ts", reason: `claimed by ${REVIEWER} (thread feat, claim "server.ts")` },
    { file: "src/auth/token.ts", reason: `on your must_not_touch list (thread feat, "src/auth/")` },
  ]);
});

test("findGuardViolations ignores claims made by an agent working in another repo", () => {
  const violations = findGuardViolations({
    me: LEAD,
    staged: ["server.ts"],
    claims: [claim("server.ts", REVIEWER, "other")],
    briefs: [brief(LEAD, "/w/lead"), brief(REVIEWER, "/elsewhere/rev", { thread_id: "other" })],
    repoWorktrees: ["/w/lead"],
  });
  assert.deepEqual(violations, []);
});

test("findGuardViolations ignores the must_not_touch list of a finished (verified) brief", () => {
  const violations = findGuardViolations({
    me: LEAD,
    staged: ["src/auth/x.ts"],
    claims: [],
    briefs: [
      brief(LEAD, "/w/lead", { thread_id: "next", owns: ["src/auth/"] }),
      brief(LEAD, "/w/lead", { thread_id: "old", status: "verified", must_not_touch: ["src/auth/"] }),
    ],
    repoWorktrees: ["/w/lead"],
  });
  assert.deepEqual(violations, []);
});

test("findGuardViolations ignores a finished brief when placing a claim's owner in this repo", () => {
  const violations = findGuardViolations({
    me: LEAD,
    staged: ["server.ts"],
    claims: [claim("server.ts", REVIEWER, "other")],
    briefs: [
      brief(LEAD, "/w/lead"),
      brief(REVIEWER, "/w/rev", { thread_id: "old", status: "verified" }),
      brief(REVIEWER, "/elsewhere/rev", { thread_id: "other" }),
    ],
    repoWorktrees: ["/w/lead", "/w/rev"],
  });
  assert.deepEqual(violations, []);
});

test("findGuardViolations ignores a claim made for another repo by an agent also working here", () => {
  const violations = findGuardViolations({
    me: LEAD,
    staged: ["server.ts"],
    claims: [claim("server.ts", REVIEWER, "b")],
    briefs: [
      brief(LEAD, "/A/lead", { thread_id: "a" }),
      brief(REVIEWER, "/A/rev", { thread_id: "a" }),
      brief(REVIEWER, "/B/lead", { thread_id: "b" }),
    ],
    repoWorktrees: ["/A/lead", "/A/rev"],
  });
  assert.deepEqual(violations, []);
});

test("findGuardViolations places a leftover claim by its finished brief's repo", () => {
  const briefs = [
    brief(LEAD, "/A/lead", { thread_id: "a" }),
    brief(REVIEWER, "/B/lead", { thread_id: "b", status: "verified" }),
  ];
  const input = { me: LEAD, staged: ["server.ts"], claims: [claim("server.ts", REVIEWER, "b")], briefs };
  assert.deepEqual(findGuardViolations({ ...input, repoWorktrees: ["/A/lead"] }), [], "another repo's leftover");
  assert.equal(
    findGuardViolations({ ...input, repoWorktrees: ["/A/lead", "/B/lead"] }).length,
    1,
    "a leftover claim in this repo still blocks until it is released"
  );
});

test("findGuardViolations still enforces a claim whose owner has no brief at all", () => {
  const violations = findGuardViolations({
    me: LEAD,
    staged: ["server.ts"],
    claims: [claim("server.ts", REVIEWER)],
    briefs: [brief(LEAD, "/w/lead")],
    repoWorktrees: ["/w/lead"],
  });
  assert.equal(violations.length, 1);
});

test("installGuardHook writes an executable hook and refuses to replace a foreign one", () => {
  const { repo, leadWt } = makeRepo();
  const first = installGuardHook(leadWt, REPO_DIR);
  assert.equal(first.status, "installed");
  const hookPath = join(repo, ".git", "hooks", "pre-commit");
  assert.equal(first.path, hookPath, "worktrees share the main repo's hooks dir");
  assert.ok(readFileSync(hookPath, "utf8").includes(GUARD_MARKER));

  assert.equal(installGuardHook(repo, REPO_DIR).status, "updated", "reinstall replaces our own hook");

  writeFileSync(hookPath, "#!/bin/sh\necho mine\n");
  chmodSync(hookPath, 0o755);
  assert.equal(installGuardHook(repo, REPO_DIR).status, "foreign");
  assert.equal(readFileSync(hookPath, "utf8"), "#!/bin/sh\necho mine\n");
});

test("buildHookScript quotes the CLI dir so a path with a quote stays one argument", () => {
  const script = buildHookScript("/tmp/it's here");
  assert.ok(script.includes(`'/tmp/it'\\''s here'`), script);
});

test("hook blocks a commit touching a file another agent claimed, and allows the rest", async (t) => {
  const { board } = makeBoard();
  board.createThread({ id: "feat", topic: "guard" });
  const { repo, leadWt, reviewerWt } = makeRepo();
  board.upsertBrief({
    threadId: "feat",
    agentId: LEAD,
    worktree: leadWt,
    owns: ["a.txt"],
    mustNotTouch: [],
    doneWhen: "done",
  });
  board.upsertBrief({
    threadId: "feat",
    agentId: REVIEWER,
    worktree: reviewerWt,
    owns: [],
    mustNotTouch: [],
    doneWhen: "review",
  });
  assert.equal(installGuardHook(repo, REPO_DIR).status, "installed");

  const cfg = loadConfig();
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // The reviewer stages the lead's claimed file: blocked, nothing committed.
  writeFileSync(join(reviewerWt, "a.txt"), "changed by reviewer\n");
  git(reviewerWt, ["add", "a.txt"]);
  const blocked = await commitAsync(reviewerWt, url);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /a\.txt .*claimed by claude-code/);
  assert.equal(git(reviewerWt, ["rev-list", "--count", "main..HEAD"]), "0");

  // `git commit -a` uses a temporary index; the hook must still see the claimed file.
  git(reviewerWt, ["restore", "--staged", "a.txt"]);
  const blockedAll = await commitAsync(reviewerWt, url, ["-a"]);
  assert.notEqual(blockedAll.status, 0);
  git(reviewerWt, ["checkout", "--", "a.txt"]);

  // An unclaimed file goes through.
  writeFileSync(join(reviewerWt, "notes.md"), "fine\n");
  git(reviewerWt, ["add", "notes.md"]);
  const ok = await commitAsync(reviewerWt, url);
  assert.equal(ok.status, 0, ok.stderr);

  // The owner of the claim commits it freely.
  writeFileSync(join(leadWt, "a.txt"), "lead change\n");
  git(leadWt, ["add", "a.txt"]);
  const own = await commitAsync(leadWt, url);
  assert.equal(own.status, 0, own.stderr);
});

test("hook lets the commit through with a warning when the board is unreachable", async () => {
  const { repo, reviewerWt } = makeRepo();
  installGuardHook(repo, REPO_DIR);
  writeFileSync(join(reviewerWt, "a.txt"), "x\n");
  git(reviewerWt, ["add", "a.txt"]);
  const res = await commitAsync(reviewerWt, DEAD_BOARD);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /\[GUARD\] .*unreachable/);
  assert.ok(existsSync(join(repo, ".git", "hooks", "pre-commit")));
});

test("hook lets the commit through with a warning when the board accepts but never answers", async (t) => {
  const sockets = new Set<Socket>();
  const hung = createServer((s) => sockets.add(s)).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => hung.once("listening", resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => hung.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;

  const { repo, reviewerWt } = makeRepo();
  installGuardHook(repo, REPO_DIR);
  writeFileSync(join(reviewerWt, "a.txt"), "x\n");
  git(reviewerWt, ["add", "a.txt"]);
  const started = Date.now();
  const res = await commitAsync(reviewerWt, url);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /\[GUARD\] .*unreachable/);
  assert.ok(Date.now() - started < BOARD_TIMEOUT_MS + 5000, "the commit waited no longer than the timeout");
});

test("hook warns and lets the commit through when the guard itself can't run", async () => {
  const { repo, reviewerWt } = makeRepo();
  installGuardHook(repo, join(tmpdir(), "agent-board-gone-for-good"));
  writeFileSync(join(reviewerWt, "a.txt"), "x\n");
  git(reviewerWt, ["add", "a.txt"]);
  const res = await commitAsync(reviewerWt, DEAD_BOARD);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /\[GUARD\] .*claims not checked/);
});

test("guard install exits 1 and keeps a hook agent-board didn't write", () => {
  const { repo } = makeRepo();
  const hookPath = join(repo, ".git", "hooks", "pre-commit");
  writeFileSync(hookPath, "#!/bin/sh\necho mine\n");
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, "guard", "install", "--repo", repo], {
    cwd: REPO_DIR,
    env: { ...GIT_ENV, BOARD_URL: DEAD_BOARD },
    encoding: "utf8",
  });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /\[GUARD\] Not installed/);
  assert.equal(readFileSync(hookPath, "utf8"), "#!/bin/sh\necho mine\n");
});

test("guard install names a --repo folder that is missing or not a git repo, without a stack trace", () => {
  const runInstall = (repo: string) =>
    spawnSync(process.execPath, ["--import", "tsx", CLI, "guard", "install", "--repo", repo], {
      cwd: REPO_DIR,
      env: { ...GIT_ENV, BOARD_URL: DEAD_BOARD },
      encoding: "utf8",
    });
  const missing = join(tmpdir(), "agent-board-no-such-repo", "path", "to", "repo");
  const gone = runInstall(missing);
  assert.equal(gone.status, 1, gone.stderr);
  assert.equal(gone.stderr.trim(), `No such folder: ${missing}`);

  const plain = mkdtempSync(join(tmpdir(), "agent-board-not-git-"));
  const notGit = runInstall(plain);
  assert.equal(notGit.status, 1, notGit.stderr);
  assert.match(notGit.stderr, /^Not a git repository: /);
  assert.doesNotMatch(notGit.stderr, /\n\s+at /, "no stack trace");
});

test("findGuardViolations with a projectId: blocks only that project's claims, wherever the owner works", () => {
  const scoped = (project_id: string) => ({ ...claim("server.ts", REVIEWER), project_id });
  const input = {
    me: LEAD,
    staged: ["server.ts"],
    briefs: [brief(LEAD, "/w/lead"), brief(REVIEWER, "/elsewhere/rev")],
    repoWorktrees: ["/w/lead"],
    projectId: "a",
  };
  assert.deepEqual(findGuardViolations({ ...input, claims: [scoped("b")] }), []);
  assert.equal(findGuardViolations({ ...input, claims: [scoped("a")] }).length, 1);
});

test("findGuardViolations with a projectId: a legacy claim without project_id falls back to worktree matching", () => {
  const input = {
    me: LEAD,
    staged: ["server.ts"],
    briefs: [brief(LEAD, "/w/lead"), brief(REVIEWER, "/elsewhere/rev")],
    repoWorktrees: ["/w/lead"],
    projectId: "a",
  };
  assert.deepEqual(findGuardViolations({ ...input, claims: [claim("server.ts", REVIEWER)] }), []);
  const here = { ...input, briefs: [brief(LEAD, "/w/lead"), brief(REVIEWER, "/w/lead")] };
  assert.equal(findGuardViolations({ ...here, claims: [claim("server.ts", REVIEWER)] }).length, 1);
});
