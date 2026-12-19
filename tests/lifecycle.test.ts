import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatSetupBoardStep,
  formatUpdateResult,
  linkedWorktreeRefusal,
  liveStopDir,
  quietLogFor,
  quietRunner,
  restartLiveBoard,
  sandboxRefusal,
  SETUP_LOG,
  startLiveBoard,
  UPDATE_LOG,
  updateBoard,
  upRefusal,
  USER_HELP,
  type StartDeps,
} from "../src/lifecycle.js";
import { promote, type PromoteDeps, type PromoteResult } from "../src/promote.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
// Never the live board.
const URL = "http://127.0.0.1:1";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";

/** Runs git in a directory and returns trimmed stdout. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Commits one file and returns the new HEAD. */
function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", file]);
  return git(repo, ["rev-parse", "HEAD"]);
}

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "agent-board-lifecycle-")));

/** A main checkout on `main` with one commit. */
function makeRepo(): string {
  const repo = join(tmp(), "agent-board");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  commit(repo, "README.md", "hi\n");
  return repo;
}

/**
 * A user's clone of a bare origin, plus a second clone that pushes new commits to origin.
 * @returns the clone, and a function that adds a commit to origin's main
 */
function makeCloneOfOrigin(): { clone: string; pushUpstream: (file: string) => string } {
  const root = tmp();
  const origin = join(root, "origin.git");
  git(root, ["init", "-q", "--bare", "-b", "main", origin]);
  const seed = join(root, "seed");
  git(root, ["clone", "-q", origin, seed]);
  git(seed, ["checkout", "-q", "-b", "main"]);
  commit(seed, "README.md", "v1\n");
  git(seed, ["push", "-q", "origin", "main"]);
  const clone = join(root, "agent-board");
  git(root, ["clone", "-q", origin, clone]);
  return {
    clone,
    pushUpstream: (file) => {
      const sha = commit(seed, file, `${file}\n`);
      git(seed, ["push", "-q", "origin", "main"]);
      return sha;
    },
  };
}

/** Fake promote that records whether it ran and returns `result`. */
function fakePromote(result: PromoteResult) {
  const calls: number[] = [];
  return { calls, promote: async () => (calls.push(1), result) };
}

// --- 1. The worktree guard -------------------------------------------------

test("lifecycle 1: the guard refuses in an agent worktree of any project", () => {
  const repo = makeRepo();
  const wt = join(repo, "..", "agent-board-claude-code");
  git(repo, ["worktree", "add", "-q", "-b", "feat/x", wt]);
  const boardDir = join(repo, "..", "agent-board-stable");
  const refusal = linkedWorktreeRefusal(wt, boardDir);
  assert.ok(refusal, "a linked worktree must be refused");
  assert.match(refusal, /worktree/);
  // A subfolder of the worktree is still inside it.
  mkdirSync(join(wt, "src"));
  assert.ok(linkedWorktreeRefusal(join(wt, "src"), boardDir));

  // Another project's worktree: the users' agents live there.
  const other = makeRepo();
  const otherWt = join(other, "..", "my-app-feature");
  git(other, ["worktree", "add", "-q", "-b", "feat/y", otherWt]);
  assert.ok(linkedWorktreeRefusal(otherWt, boardDir));
});

test("lifecycle 1: the guard allows the main checkout, the board folder and non-repo folders", () => {
  const repo = makeRepo();
  const boardDir = join(repo, "..", "agent-board-stable");
  git(repo, ["worktree", "add", "-q", "--detach", boardDir, "HEAD"]);
  assert.equal(linkedWorktreeRefusal(repo, boardDir), null);
  assert.equal(linkedWorktreeRefusal(boardDir, boardDir), null);
  assert.equal(linkedWorktreeRefusal(tmp(), boardDir), null);
});

test("lifecycle 1: the guard's message never mentions --dev", () => {
  const repo = makeRepo();
  const wt = join(repo, "..", "wt");
  git(repo, ["worktree", "add", "-q", "-b", "feat/z", wt]);
  const refusal = linkedWorktreeRefusal(wt, join(repo, "..", "agent-board-stable")) ?? "";
  assertUserFacing(refusal);
});

// --- 2 and 10. start --------------------------------------------------------

/** Fake process side of start; records spawns. */
function startDeps(over: Partial<StartDeps> = {}): StartDeps & { spawned: boolean[] } {
  const spawned: boolean[] = [];
  return {
    spawned,
    boardDirExists: true,
    portOpen: async () => false,
    spawn: (bots) => (spawned.push(bots), { alive: () => true }),
    fetchCommit: async () => SHA,
    sleep: async () => {},
    ...over,
  };
}

test("lifecycle 2: start when the board already answers spawns nothing and succeeds", async () => {
  const deps = startDeps({ portOpen: async () => true });
  const result = await startLiveBoard(URL, false, deps);
  assert.equal(result.status, "already_running");
  assert.deepEqual(deps.spawned, []);
});

test("lifecycle 10: start with no board folder refuses and spawns nothing", async () => {
  const deps = startDeps({ boardDirExists: false });
  const result = await startLiveBoard(URL, false, deps);
  assert.equal(result.status, "not_set_up");
  assert.deepEqual(deps.spawned, []);
});

test("lifecycle 10: start from stopped spawns once, passes --bots through, and waits for an answer", async () => {
  let polls = 0;
  const deps = startDeps({ fetchCommit: async () => (++polls < 3 ? null : SHA) });
  const result = await startLiveBoard(URL, true, deps);
  assert.deepEqual(result, { status: "started", commit: SHA });
  assert.deepEqual(deps.spawned, [true]);
  assert.equal(polls, 3);
});

test("lifecycle 10: start fails, never succeeds, when the board dies during startup", async () => {
  const deps = startDeps({ spawn: () => ({ alive: () => false }), fetchCommit: async () => null });
  const result = await startLiveBoard(URL, false, deps);
  assert.equal(result.status, "failed");
});

test("lifecycle 10: start fails when the board never answers in time", async () => {
  const deps = startDeps({ fetchCommit: async () => null });
  const result = await startLiveBoard(URL, false, deps, 0);
  assert.equal(result.status, "failed");
});

// --- 3. stop targets the board folder --------------------------------------

test("lifecycle 3: stop targets the board folder, never the checkout it was typed in", () => {
  const mainRoot = "/dev/agent-board";
  assert.equal(liveStopDir(mainRoot, true), "/dev/agent-board-stable");
  // Before setup made a board folder, the board ran from the main checkout.
  assert.equal(liveStopDir(mainRoot, false), mainRoot);
});

// --- 5. up outside the board folder ----------------------------------------

test("lifecycle 5: up (not --dev) outside the board folder refuses and points to start", () => {
  const refusal = upRefusal("/dev/agent-board", "/dev/agent-board-stable", false, true);
  assert.ok(refusal);
  assert.match(refusal, /agent-board start/);
});

test("lifecycle 5: up is allowed in the board folder, with --dev, and before setup", () => {
  assert.equal(upRefusal("/dev/agent-board-stable", "/dev/agent-board-stable", false, true), null);
  assert.equal(upRefusal("/dev/agent-board", "/dev/agent-board-stable", true, true), null);
  // A failed first install restores the board from the main checkout, with no board folder.
  assert.equal(upRefusal("/dev/agent-board", "/dev/agent-board-stable", false, false), null);
});

// --- 4, 7, 9. update preflight ---------------------------------------------

const PROMOTED: PromoteResult = { status: "promoted", sha: SHA, tag: "board-20261212-abcdef0", previous: null };

test("lifecycle 4: update refuses a clone with uncommitted edits and never promotes", async () => {
  const { clone, pushUpstream } = makeCloneOfOrigin();
  pushUpstream("new.txt");
  const before = git(clone, ["rev-parse", "HEAD"]);
  writeFileSync(join(clone, "README.md"), "edited\n");
  const p = fakePromote(PROMOTED);
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, false);
  assert.match(out.message, /uncommitted/);
  assert.deepEqual(p.calls, []);
  assert.equal(git(clone, ["rev-parse", "HEAD"]), before, "the clone must not move");
});

test("lifecycle 4: update refuses a main that diverged from origin and never promotes", async () => {
  const { clone, pushUpstream } = makeCloneOfOrigin();
  pushUpstream("upstream.txt");
  const local = commit(clone, "local.txt", "mine\n");
  const p = fakePromote(PROMOTED);
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, false);
  assert.deepEqual(p.calls, []);
  assert.equal(git(clone, ["rev-parse", "HEAD"]), local, "the clone must not move");
});

test("lifecycle 7: update with local commits on main refuses, names CONTRIBUTING, never pulls or promotes", async () => {
  const { clone } = makeCloneOfOrigin();
  const local = commit(clone, "local.txt", "mine\n");
  const p = fakePromote(PROMOTED);
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, false);
  assert.match(out.message, /CONTRIBUTING\.md/);
  assert.deepEqual(p.calls, []);
  assert.equal(git(clone, ["rev-parse", "HEAD"]), local);
});

test("lifecycle 9: update on a branch other than main refuses and never pulls or promotes", async () => {
  const { clone, pushUpstream } = makeCloneOfOrigin();
  pushUpstream("upstream.txt");
  git(clone, ["checkout", "-q", "-b", "feat/mine"]);
  const before = git(clone, ["rev-parse", "HEAD"]);
  const p = fakePromote(PROMOTED);
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, false);
  assert.match(out.message, /feat\/mine/);
  assert.deepEqual(p.calls, []);
  assert.equal(git(clone, ["rev-parse", "HEAD"]), before);
  assert.equal(git(clone, ["rev-parse", "main"]), before, "main must not move either");
});

test("lifecycle 4: update with no board set up refuses and never promotes", async () => {
  const { clone } = makeCloneOfOrigin();
  const p = fakePromote(PROMOTED);
  const out = await updateBoard(false, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, false);
  assert.deepEqual(p.calls, []);
});

test("lifecycle 4: update fast-forwards main to a fresh fetch of origin, then promotes", async () => {
  const { clone, pushUpstream } = makeCloneOfOrigin();
  // origin/main in the clone is stale until update fetches.
  const upstream = pushUpstream("upstream.txt");
  const p = fakePromote(PROMOTED);
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(p.calls, [1]);
  assert.equal(git(clone, ["rev-parse", "main"]), upstream);
});

test("lifecycle 4: update already at origin's main still lets promote decide (a no-op)", async () => {
  const { clone } = makeCloneOfOrigin();
  const sha = git(clone, ["rev-parse", "HEAD"]);
  const p = fakePromote({ status: "noop", sha });
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: p.promote });
  assert.equal(out.ok, true);
  assert.match(out.message, /up to date/);
});

// --- 8 and 11. Users never see collaborator vocabulary ---------------------

/** Fails if `text` uses words only collaborators should meet. The log file's name is kept. */
function assertUserFacing(text: string) {
  const scrubbed = text.replaceAll("stable.log", "LOG");
  assert.doesNotMatch(scrubbed, /stable/i, `user-facing text mentions "stable":\n${text}`);
  assert.doesNotMatch(scrubbed, /promot/i, `user-facing text mentions "promote":\n${text}`);
  assert.doesNotMatch(scrubbed, /--dev\b/, `user-facing text mentions --dev:\n${text}`);
}

test("lifecycle 8: help lines for the user verbs use no collaborator words", () => {
  for (const verb of ["start", "stop", "restart", "status", "update"]) assert.match(USER_HELP, new RegExp(`\\b${verb}\\b`));
  assertUserFacing(USER_HELP);
});

test("lifecycle 11: what update prints uses no collaborator words, for every outcome", async () => {
  const results: PromoteResult[] = [
    PROMOTED,
    { status: "noop", sha: SHA },
    { status: "checks_failed", sha: SHA, error: "tests failed" },
    { status: "rolled_back", sha: SHA, tag: "board-x", previous: SHA, error: "didn't start" },
    { status: "failed", sha: SHA, tag: "board-x", url: URL, error: "couldn't stop" },
  ];
  for (const r of results) assertUserFacing(formatUpdateResult(r).message);
  assert.equal(formatUpdateResult(PROMOTED).ok, true);
  assert.equal(formatUpdateResult({ status: "noop", sha: SHA }).ok, true);
  assert.equal(formatUpdateResult({ status: "checks_failed", sha: SHA, error: "x" }).ok, false);

  // And the refusals update makes itself, before promote.
  const { clone } = makeCloneOfOrigin();
  commit(clone, "local.txt", "mine\n");
  const out = await updateBoard(true, { git: (a) => git(clone, a), promote: fakePromote(PROMOTED).promote });
  // Collaborators alone hit this one; it may name CONTRIBUTING.md, never promote by name.
  assertUserFacing(out.message);
  const notSetUp = await updateBoard(false, { git: (a) => git(clone, a), promote: fakePromote(PROMOTED).promote });
  assertUserFacing(notSetUp.message);
});

test("lifecycle 11: setup's board step uses no collaborator words, in every state", () => {
  for (const state of ["started", "running", "running_needs_restart", "start_failed"] as const) {
    const text = formatSetupBoardStep(state, URL).join("\n");
    assertUserFacing(text);
    assert.doesNotMatch(text, /nohup/);
  }
  assert.match(formatSetupBoardStep("running_needs_restart", URL).join("\n"), /agent-board restart/);
});

test("lifecycle 8: README's section on running the board uses no collaborator words", async () => {
  const { readFileSync } = await import("node:fs");
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  const start = readme.indexOf("\n## Start, stop and restart the board");
  assert.ok(start >= 0, "README must keep a section on starting and stopping the board");
  const end = readme.indexOf("\n## ", start + 1);
  assertUserFacing(readme.slice(start, end));
});

// --- 10. restart ------------------------------------------------------------

test("lifecycle 10: restart when the board is stopped starts it cleanly", async () => {
  const deps = startDeps();
  const result = await restartLiveBoard(URL, false, async () => 0, deps);
  assert.deepEqual(result, { status: "started", commit: SHA });
  assert.deepEqual(deps.spawned, [false]);
});

test("lifecycle 10: restart stops the running board before it starts a new one", async () => {
  const order: string[] = [];
  const deps = startDeps({ spawn: (b) => (order.push("spawn"), { alive: () => true }) });
  const result = await restartLiveBoard(URL, true, async () => (order.push("stop"), 3), deps);
  assert.equal(result.status, "started");
  assert.deepEqual(order, ["stop", "spawn"]);
});

test("lifecycle 10: restart never claims success when something it didn't start holds the port", async () => {
  const deps = startDeps({ portOpen: async () => true });
  const result = await restartLiveBoard(URL, false, async () => 0, deps);
  assert.equal(result.status, "failed");
  assert.deepEqual(deps.spawned, []);
});

// --- 11. update's words for promote's real refusals and failures ----------

/** Promote's process side, faked; `squatter` makes another board answer after the stop. */
function promoteDeps(squatter: string | null): PromoteDeps {
  return {
    run: () => {},
    stopBoard: async () => {},
    startBoard: () => ({ alive: () => true }),
    fetchCommit: async () => squatter,
    log: () => {},
  };
}

/** Runs the real promote on a throwaway repo whose board folder sits next to it. */
async function realPromote(setup: (repo: string, boardDir: string) => void, squatter: string | null = null) {
  const repo = makeRepo();
  const boardDir = join(repo, "..", "agent-board-stable");
  setup(repo, boardDir);
  return promote(
    { repoRoot: repo, stableDir: boardDir, ref: "main", url: URL, checks: [], install: ["true"], healthTimeoutMs: 50, pollMs: 5 },
    promoteDeps(squatter)
  );
}

test("lifecycle 11: update words promote's real refusals and failures without collaborator words", async () => {
  const handEdited = await realPromote((repo, boardDir) => {
    git(repo, ["worktree", "add", "-q", "--detach", boardDir, "HEAD"]);
    writeFileSync(join(boardDir, "README.md"), "hand edit\n");
    commit(repo, "next.txt", "next\n");
  });
  assert.equal(handEdited.status, "refused");
  const missing = await realPromote(() => {});
  assert.equal(missing.status, "refused");
  const squatted = await realPromote((repo, boardDir) => {
    git(repo, ["worktree", "add", "-q", "--detach", boardDir, "HEAD"]);
    commit(repo, "next.txt", "next\n");
  }, "0123456789abcdef");
  assert.equal(squatted.status, "failed");

  for (const r of [handEdited, missing, squatted]) {
    const out = formatUpdateResult(r);
    assert.equal(out.ok, false);
    assertUserFacing(out.message);
  }
});

test("lifecycle 11: update's command runner keeps check output off the screen and in its log", () => {
  const log = join(tmp(), "update.log");
  const said: string[] = [];
  const run = quietRunner(log, (l) => said.push(l));
  const dir = tmp();
  // Real checks print anything (test names included); the runner shows only the command.
  writeFileSync(join(dir, "checks.sh"), "echo 'promote T1: stable checkout failed'; exit 3\n");
  run("sh", ["-c", "echo all good"], dir);
  assert.throws(
    () => run("sh", ["checks.sh"], dir),
    (err: Error) => {
      assertUserFacing(err.message);
      assert.match(err.message, /update\.log/);
      return true;
    }
  );
  const written = readFileSync(log, "utf8");
  assert.match(written, /all good/);
  assert.match(written, /promote T1: stable checkout failed/);
  said.forEach(assertUserFacing);
});

test("lifecycle 12: setup uses setup.log while update keeps update.log", () => {
  assert.equal(SETUP_LOG, "~/.agent-board/setup.log");
  assert.equal(UPDATE_LOG, "~/.agent-board/update.log");
  assert.equal(quietLogFor("setup"), SETUP_LOG);
  assert.equal(quietLogFor("update"), UPDATE_LOG);
  assertUserFacing(SETUP_LOG);
  assertUserFacing(UPDATE_LOG);

  const setupLog = join(tmp(), "setup.log");
  const run = quietRunner(setupLog, () => {});
  assert.throws(
    () => run("sh", ["-c", "exit 2"], tmp()),
    (err: Error) => {
      assertUserFacing(err.message);
      assert.match(err.message, /setup\.log/);
      assert.doesNotMatch(err.message, /update\.log/);
      return true;
    }
  );
});

test("quietRunner preserves exact unlabeled output and appends optional phase label", () => {
  const dir = tmp();
  const unlabeled: string[] = [];
  quietRunner(join(dir, "u.log"), (l) => unlabeled.push(l))("sh", ["-c", "true"], dir);
  assert.deepEqual(unlabeled, ["  running sh -c true..."]);

  const labeled: string[] = [];
  quietRunner(join(dir, "l.log"), (l) => labeled.push(l), (cwd) => (cwd === dir ? "verify copy" : undefined))(
    "sh",
    ["-c", "true"],
    dir
  );
  assert.deepEqual(labeled, ["  running sh -c true (verify copy)..."]);
  labeled.forEach(assertUserFacing);
});

// --- AGENT_BOARD_CONFIG sandbox up -------------------------------------------

const LIVE = { port: 4787, dbPath: "~/.agent-board/board.db" };
const DEVB = { port: 4788, dbPath: "~/.agent-board/dev.db" };

test("sandboxRefusal: a sandbox with its own port and database may run", () => {
  assert.equal(sandboxRefusal({ port: 4999, dbPath: "/tmp/sandbox.db" }, [LIVE, DEVB]), null);
});

test("sandboxRefusal: refuses a sandbox on the live or dev port", () => {
  assert.match(sandboxRefusal({ port: 4787, dbPath: "/tmp/s.db" }, [LIVE, DEVB]) ?? "", /4787/);
  assert.match(sandboxRefusal({ port: 4788, dbPath: "/tmp/s.db" }, [LIVE, DEVB]) ?? "", /4788/);
});

test("sandboxRefusal: refuses a sandbox sharing a database, after ~ expansion", () => {
  const home = process.env.HOME ?? "";
  const same = join(home, ".agent-board", "board.db");
  const refusal = sandboxRefusal({ port: 4999, dbPath: same }, [LIVE, DEVB]);
  assert.ok(refusal);
  assert.match(refusal, /database/);
  assert.ok(sandboxRefusal({ port: 4999, dbPath: "~/.agent-board/dev.db" }, [LIVE, DEVB]));
});

test("quietRunner: passes the given environment to the command", () => {
  const dir = mkdtempSync(join(tmpdir(), "quiet-env-"));
  const log = join(dir, "q.log");
  quietRunner(log, () => {}, undefined, { PATH: process.env.PATH ?? "", MARK: "seen" })(
    "sh",
    ["-c", 'echo "mark=$MARK cfg=${AGENT_BOARD_CONFIG:-none}"'],
    dir
  );
  assert.match(readFileSync(log, "utf8"), /mark=seen cfg=none/);
});
