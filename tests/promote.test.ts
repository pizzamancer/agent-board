import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import {
  boardDirFor,
  boardStopTargets,
  boardTreeOnPort,
  boardUrlAt,
  describeBoardAfterFailure,
  fetchServedCommit,
  humanTokenAt,
  stopElsewhereHint,
  isBoardProcess,
  isPortOpen,
  promote,
  resolveBoardTarget,
  parseListeners,
  type PromoteDeps,
  type PromoteOptions,
  waitForStopped,
} from "../src/promote.js";
import { createApp } from "../src/server.js";
import { makeBoard } from "./helpers.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
// Never the live board: every test fakes the process side.
const URL = "http://127.0.0.1:1";

/** Runs git in a directory and returns trimmed stdout. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

/** Commits `file` with `content` on the repo's current branch and returns the new sha. */
function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", file]);
  return git(repo, ["rev-parse", "HEAD"]);
}

/**
 * Builds a temp repo whose main has commits A then B, with a stable worktree at A.
 * @param withStable - create the stable worktree (false to test --init)
 * @returns repo and stable paths plus both shas
 */
function makeRepo(withStable = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-promote-")));
  const repo = join(root, "repo");
  const stable = join(root, "repo-stable");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  const a = commit(repo, "pnpm-lock.yaml", "lock-1\n");
  if (withStable) {
    git(repo, ["worktree", "add", "-q", "--detach", stable, a]);
    mkdirSync(join(stable, "node_modules"));
  }
  const b = commit(repo, "feature.txt", "b\n");
  return { repo, stable, a, b };
}

type Call = string[];

/**
 * Fake process side of promote. The board "serves" whatever commit its directory has
 * checked out, unless `serveCommit` overrides it.
 * @param o.failTests - make `pnpm test` throw
 * @param o.dieOnStart - start numbers (1-based) whose child exits at once
 * @param o.serveCommit - fixed commit the health endpoint reports once a board was started
 * @param o.squatter - commit a foreign board on the port reports the whole time
 */
function fakeDeps(
  o: {
    failTests?: boolean;
    dieOnStart?: number[];
    serveCommit?: string;
    squatter?: string;
    /** Each commit's board URL: the board answers only there, and stop/fetch calls log the URL. */
    urlAt?: (sha: string) => string;
  } = {}
) {
  const calls: Call[] = [];
  let servingDir: string | null = null;
  let starts = 0;
  const deps: PromoteDeps = {
    run(cmd, args, cwd) {
      calls.push(["run", cwd, cmd, ...args]);
      if (o.failTests && args[0] === "test") throw new Error("tests failed");
    },
    async stopBoard(dir, url, scope) {
      calls.push(o.urlAt ? ["stop", dir, url] : ["stop", dir]);
      if (scope) calls.push(["stopScope", dir, scope]);
      servingDir = null;
    },
    startBoard(dir) {
      starts += 1;
      calls.push(["start", dir]);
      const dies = o.dieOnStart?.includes(starts) ?? false;
      servingDir = dies ? null : dir;
      return { alive: () => !dies };
    },
    async fetchCommit(url) {
      if (o.squatter) return o.squatter;
      if (o.serveCommit && starts > 0) return o.serveCommit;
      if (o.urlAt) calls.push(["fetch", url]);
      if (!servingDir) return null;
      const served = git(servingDir, ["rev-parse", "HEAD"]);
      if (!o.urlAt) return served;
      return o.urlAt(served) === url ? served : null;
    },
    log() {},
  };
  return { deps, calls };
}

/** Promote options for a fixture repo, with short health timeouts. */
function opts(repo: string, stable: string, extra: Partial<PromoteOptions> = {}): PromoteOptions {
  return {
    repoRoot: repo,
    stableDir: stable,
    ref: "main",
    url: URL,
    checks: [
      ["pnpm", "typecheck"],
      ["pnpm", "test"],
    ],
    install: ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
    healthTimeoutMs: 400,
    pollMs: 20,
    ...extra,
  };
}

const boardTags = (repo: string) => git(repo, ["tag", "-l", "board-*"]).split("\n").filter(Boolean);
const head = (dir: string) => git(dir, ["rev-parse", "HEAD"]);
const worktreeCount = (repo: string) =>
  git(repo, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).length;

test("promote T1: failing checks leave stable untouched, untagged and running", async () => {
  const { repo, stable, a } = makeRepo();
  const { deps, calls } = fakeDeps({ failTests: true });

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "checks_failed");
  assert.deepEqual(boardTags(repo), []);
  assert.equal(head(stable), a);
  assert.ok(!calls.some((c) => c[0] === "stop" || c[0] === "start"));
});

test("promote T2: passing checks tag the commit and move stable to it", async () => {
  const { repo, stable, a, b } = makeRepo();
  const { deps, calls } = fakeDeps();

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "promoted");
  const tags = boardTags(repo);
  assert.equal(tags.length, 1);
  assert.equal(git(repo, ["rev-list", "-n", "1", tags[0]]), b);
  assert.equal(head(stable), b);
  assert.deepEqual(calls.filter((c) => c[0] === "stop" || c[0] === "start"), [
    ["stop", stable],
    ["start", stable],
  ]);
  // Lockfile unchanged between A and B and node_modules present: no reinstall in stable.
  assert.ok(!calls.some((c) => c[0] === "run" && c[1] === stable));
  assert.ok(result.status === "promoted" && result.previous === a);
});

test("promote T3: a new version that won't start is rolled back to the previous commit", async () => {
  const { repo, stable, a } = makeRepo();
  const { deps, calls } = fakeDeps({ dieOnStart: [1] });

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "rolled_back");
  assert.equal(head(stable), a);
  assert.equal(calls.filter((c) => c[0] === "start").length, 2);
});

test("promote T4: hand edits in the stable checkout refuse the promote", async () => {
  const { repo, stable } = makeRepo();
  writeFileSync(join(stable, "hotfix.txt"), "edited by hand\n");
  const { deps, calls } = fakeDeps();

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "refused");
  assert.deepEqual(calls, []);
});

test("promote T5: a commit that isn't on main is refused", async () => {
  const { repo, stable } = makeRepo();
  git(repo, ["checkout", "-qb", "feat/unmerged"]);
  commit(repo, "wip.txt", "wip\n");
  git(repo, ["checkout", "-q", "main"]);
  const { deps, calls } = fakeDeps();

  const result = await promote(opts(repo, stable, { ref: "feat/unmerged" }), deps);

  assert.equal(result.status, "refused");
  assert.deepEqual(calls, []);
  assert.deepEqual(boardTags(repo), []);
});

test("promote T6: the dev target never uses the stable port, URL or database", () => {
  const cfg = { port: 4787, boardUrl: "http://127.0.0.1:4787", dbPath: "~/.agent-board/board.db" };

  const stable = resolveBoardTarget(cfg, false);
  const dev = resolveBoardTarget(cfg, true);

  assert.deepEqual(stable, { port: 4787, url: cfg.boardUrl, dbPath: cfg.dbPath });
  assert.notEqual(dev.port, stable.port);
  assert.notEqual(dev.url, stable.url);
  assert.notEqual(dev.dbPath, stable.dbPath);
  assert.match(dev.url, new RegExp(`:${dev.port}$`));
});

test("promote T7: stopping one checkout never matches the other checkout's processes", () => {
  const repoDir = "/x/agent-board";
  const stableDir = "/x/agent-board-stable";
  const tsx = (dir: string, file: string) =>
    `node ${dir}/node_modules/.pnpm/tsx@4/node_modules/tsx/dist/cli.mjs ${file}`;

  assert.ok(isBoardProcess(tsx(repoDir, "server.ts"), repoDir));
  assert.ok(isBoardProcess(tsx(repoDir, "cli.ts up --solo"), repoDir));
  assert.ok(!isBoardProcess(tsx(stableDir, "server.ts"), repoDir));
  assert.ok(!isBoardProcess(tsx(stableDir, "cli.ts up --solo"), repoDir));
  assert.ok(isBoardProcess(tsx(stableDir, "server.ts"), stableDir));
  assert.ok(!isBoardProcess(tsx(repoDir, "server.ts"), stableDir));
  // Since the sources moved to src/; the root-level forms above are boards from before.
  assert.ok(isBoardProcess(tsx(repoDir, "src/server.ts"), repoDir));
  assert.ok(isBoardProcess(tsx(repoDir, "src/cli.ts up --solo"), repoDir));
  assert.ok(!isBoardProcess(tsx(stableDir, "src/server.ts"), repoDir));
});

test("promote T8: the temp checkout is removed even when checks fail", async () => {
  const { repo, stable } = makeRepo();
  const before = worktreeCount(repo);
  const { deps } = fakeDeps({ failTests: true });

  await promote(opts(repo, stable), deps);

  assert.equal(worktreeCount(repo), before);
});

test("promote T9: promoting what stable runs is a no-op; an existing tag is reused", async () => {
  const { repo, stable, b } = makeRepo();
  git(repo, ["tag", "board-earlier", b]);
  const first = fakeDeps();

  const promoted = await promote(opts(repo, stable), first.deps);
  assert.equal(promoted.status, "promoted");
  assert.ok(promoted.status === "promoted" && promoted.tag === "board-earlier");
  assert.deepEqual(boardTags(repo), ["board-earlier"]);

  const again = fakeDeps();
  const noop = await promote(opts(repo, stable), again.deps);
  assert.equal(noop.status, "noop");
  assert.deepEqual(again.calls, []);
});

test("promote T10: a stale server still answering never counts as healthy", async () => {
  const { repo, stable, a } = makeRepo();
  const { deps } = fakeDeps({ serveCommit: a });

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "rolled_back");
  assert.equal(head(stable), a);
});

test("promote T11: --init creates the stable checkout and stops the old main-repo board", async () => {
  const { repo, stable, b } = makeRepo(false);
  const missing = fakeDeps();
  const refused = await promote(opts(repo, stable), missing.deps);
  assert.equal(refused.status, "refused");

  const { deps, calls } = fakeDeps();
  const result = await promote(opts(repo, stable, { init: true }), deps);

  assert.equal(result.status, "promoted");
  assert.equal(head(stable), b);
  assert.ok(calls.some((c) => c[0] === "stop" && c[1] === repo));
  // Fresh checkout has no node_modules, so it installs before starting.
  assert.ok(calls.some((c) => c[0] === "run" && c[1] === stable && c[3] === "install"));
});

test("promote T12: /api/meta reports the commit the server was started with", async (t) => {
  const { board } = makeBoard();
  const cfg = { humanToken: "tok-human", coders: [], workers: [], commit: "abc1234" };
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const { port } = server.address() as { port: number };

  const res = await fetch(`http://127.0.0.1:${port}/api/meta`, {
    headers: { Authorization: "Bearer tok-human" },
  });

  assert.equal((await res.json()).commit, "abc1234");
});

test("promote T13: a foreign board holding the port blocks the restart", async () => {
  const { repo, stable, a, b } = makeRepo();
  const { deps, calls } = fakeDeps({ squatter: b });

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "failed");
  assert.equal(head(stable), a);
  assert.ok(!calls.some((c) => c[0] === "start"));
});

test("promote T14: a failed --init restarts the board from the main repo", async () => {
  const { repo, stable } = makeRepo(false);
  const { deps, calls } = fakeDeps({ dieOnStart: [1] });

  const result = await promote(opts(repo, stable, { init: true }), deps);

  assert.equal(result.status, "failed");
  assert.deepEqual(calls.filter((c) => c[0] === "start"), [
    ["start", stable],
    ["start", repo],
  ]);
  // No half-made stable checkout left behind, so a retry starts clean instead of a no-op.
  assert.ok(!existsSync(stable));
  const retry = await promote(opts(repo, stable, { init: true }), fakeDeps().deps);
  assert.equal(retry.status, "promoted");
});

test("promote T15: a changed lockfile reinstalls in the stable checkout", async () => {
  const { repo, stable } = makeRepo();
  commit(repo, "pnpm-lock.yaml", "lock-2\n");
  const { deps, calls } = fakeDeps();

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "promoted");
  assert.ok(calls.some((c) => c[0] === "run" && c[1] === stable && c[3] === "install"));
});

/**
 * Listens on an ephemeral 127.0.0.1 port; `onSocket` handles each accepted socket. Cleanup
 * destroys open sockets first, since close() waits for them.
 */
async function rawListener(t: { after(fn: () => unknown): void }, onSocket: (s: Socket) => void) {
  const open = new Set<Socket>();
  const server = createServer((s) => {
    open.add(s);
    s.on("close", () => open.delete(s));
    onSocket(s);
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  t.after(() => {
    open.forEach((s) => s.destroy());
    return new Promise<void>((r) => server.close(() => r()));
  });
  return (server.address() as AddressInfo).port;
}

/** A port that was free a moment ago, so nothing is listening on it. */
async function closedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

test("promote T16: the stop check reads a closed port as stopped", async () => {
  const port = await closedPort();
  assert.equal(await isPortOpen(`http://127.0.0.1:${port}`), false);
  // localhost tries ::1 and 127.0.0.1; two refusals arrive as one AggregateError.
  assert.equal(await isPortOpen(`http://localhost:${port}`), false);
});

test("promote T17: the stop check reads a listener as running without sending HTTP", async (t) => {
  let received = 0;
  let connections = 0;
  const port = await rawListener(t, (s) => {
    connections += 1;
    s.on("data", (d) => (received += d.length));
  });

  assert.equal(await isPortOpen(`http://127.0.0.1:${port}`), true);
  // Give any request the old fetch loop would have sent time to arrive.
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(connections, 1);
  assert.equal(received, 0);
});

test("promote T18: the health check reads the commit a real board reports", async (t) => {
  const { board } = makeBoard();
  const cfg = { humanToken: "tok-human", coders: [], workers: [], commit: "abc1234" };
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const { port } = server.address() as AddressInfo;

  assert.equal(await fetchServedCommit(`http://127.0.0.1:${port}`, "tok-human"), "abc1234");
  assert.equal(await fetchServedCommit(`http://127.0.0.1:${port}`, "wrong-token"), null);
});

test("promote T19: the health check survives a board that resets every connection", async (t) => {
  // The case that crashed fetch (setTypeOfService EINVAL, ~1 in 6000). Too rare to make
  // fetch fail here on demand; this pins down that the replacement returns null instead.
  const port = await rawListener(t, (s) => s.resetAndDestroy());
  for (let i = 0; i < 200; i++) {
    assert.equal(await fetchServedCommit(`http://127.0.0.1:${port}`, "tok", 1000), null);
  }
});

test("promote T20: the health check gives up on a board that never answers", async (t) => {
  const port = await rawListener(t, () => {});

  const started = Date.now();
  assert.equal(await fetchServedCommit(`http://127.0.0.1:${port}`, "tok", 200), null);
  assert.ok(Date.now() - started < 2000);
});

test("promote T21: a dev promote tags dev-board-* and leaves board-* alone", async () => {
  const { repo, stable, b } = makeRepo();
  const { deps } = fakeDeps();

  const result = await promote(opts(repo, stable, { tagPrefix: "dev-board-" }), deps);

  assert.equal(result.status, "promoted");
  assert.deepEqual(boardTags(repo), []);
  assert.match(git(repo, ["tag", "--points-at", b]), /^dev-board-\d{8}-[0-9a-f]{7}$/);
});

test("promote T22: after a failure, the message says what really answers on the port", () => {
  const url = "http://127.0.0.1:4787";
  const log = "~/.agent-board/stable.log";
  // Nothing listening: the board really is down.
  assert.match(describeBoardAfterFailure(url, log, false, null), /NOT running/);
  // A foreign board holds the port (T13), or a failed --init restored the main-repo board.
  const held = describeBoardAfterFailure(url, log, true, "abcdef1234567890");
  assert.doesNotMatch(held, /NOT running/);
  assert.match(held, /still answers/);
  assert.match(held, /abcdef1/);
  // Something listens but reports no commit: still not "down".
  const unknown = describeBoardAfterFailure(url, log, true, null);
  assert.doesNotMatch(unknown, /NOT running/);
  assert.match(unknown, /unknown commit/);
  for (const line of [held, unknown]) assert.ok(line.includes(log));
});

/**
 * Fake process side for waitForStopped: `aliveFor` and `openFor` are how many polls the PID
 * stays alive and the port stays open. Sleep is instant.
 */
function stopWaitFakes(aliveFor: number, openFor: number) {
  let alivePolls = 0;
  let openPolls = 0;
  const state = { exited: false };
  return {
    state,
    deps: {
      isAlive() {
        alivePolls += 1;
        if (alivePolls > aliveFor) state.exited = true;
        return !state.exited;
      },
      async portOpen(_url: string) {
        openPolls += 1;
        return openPolls <= openFor;
      },
      async sleep() {},
    },
  };
}

test("promote T23: waitForStopped waits for the old process even when the port is already free", async () => {
  // A port-change cutover: the new URL was never open, but the old board is still exiting.
  const { deps, state } = stopWaitFakes(3, 0);

  await waitForStopped([4242], URL, deps);

  assert.ok(state.exited, "resolved while the old process was still alive");
});

test("promote T24: waitForStopped waits for the port even after the process is gone", async () => {
  const { deps } = stopWaitFakes(0, 2);
  let polls = 0;
  const portOpen = async (url: string) => {
    polls += 1;
    return deps.portOpen(url);
  };

  await waitForStopped([4242], URL, { ...deps, portOpen });

  assert.equal(polls, 3);
});

test("promote T25: waitForStopped throws naming the process that never exits", async () => {
  const { deps } = stopWaitFakes(Infinity, 0);

  await assert.rejects(waitForStopped([4242], URL, deps, 50, 5), /4242/);
});

test("promote T26: waitForStopped resolves only after a real process has exited", async () => {
  // Exits 400ms after SIGTERM and listens on nothing, so a port-only wait would return at once.
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 400)); console.log('ready'); setInterval(() => {}, 1000);"],
    { stdio: ["ignore", "pipe", "ignore"] }
  );
  await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  child.kill("SIGTERM");
  await waitForStopped([child.pid!], URL);

  assert.ok(exited, "waitForStopped returned before the process exited");
});

test("promote T27: boardUrlAt reads each commit's own agents.json, with a fallback", () => {
  const { repo, a } = makeRepo(false);
  const old = commit(repo, "agents.json", JSON.stringify({ boardUrl: "http://127.0.0.1:15001" }));
  const next = commit(repo, "agents.json", JSON.stringify({ boardUrl: "http://127.0.0.1:4787" }));
  const fallback = "http://127.0.0.1:9";

  assert.equal(boardUrlAt(repo, old, fallback), "http://127.0.0.1:15001");
  assert.equal(boardUrlAt(repo, next, fallback), "http://127.0.0.1:4787");
  // No agents.json at that commit.
  assert.equal(boardUrlAt(repo, a, fallback), fallback);
});

const URL_A = "http://127.0.0.1:15001";
const URL_B = "http://127.0.0.1:16001";

test("promote T28: a port-changing promote stops at the old URL and health-checks the new one", async () => {
  const { repo, stable, a, b } = makeRepo();
  const urlAt = (sha: string) => (sha === a ? URL_A : URL_B);
  const { deps, calls } = fakeDeps({ urlAt });

  const result = await promote(opts(repo, stable, { urlAt }), deps);

  assert.equal(result.status, "promoted");
  assert.equal(head(stable), b);
  assert.deepEqual(calls.find((c) => c[0] === "stop"), ["stop", stable, URL_A]);
  // The squatter probe and the health check both look at the new port.
  assert.deepEqual(calls.find((c) => c[0] === "fetch"), ["fetch", URL_B]);
  assert.ok(calls.filter((c) => c[0] === "fetch").every((c) => c[1] === URL_B));
});

test("promote T29: auto-rollback across a port change health-checks the previous commit's URL", async () => {
  const { repo, stable, a } = makeRepo();
  const urlAt = (sha: string) => (sha === a ? URL_A : URL_B);
  const { deps, calls } = fakeDeps({ urlAt, dieOnStart: [1] });

  const result = await promote(opts(repo, stable, { urlAt }), deps);

  assert.equal(result.status, "rolled_back");
  assert.equal(head(stable), a);
  const stops = calls.filter((c) => c[0] === "stop");
  assert.deepEqual(stops, [
    ["stop", stable, URL_A],
    ["stop", stable, URL_B],
  ]);
  // The rolled-back board was found on A's port.
  assert.equal(calls.filter((c) => c[0] === "fetch").at(-1)?.[1], URL_A);
});

test("promote T30: a manual rollback to an older port stops the new board and brings the old port back", async () => {
  const { repo, stable, a, b } = makeRepo();
  git(stable, ["checkout", "-q", "--detach", b]);
  const urlAt = (sha: string) => (sha === a ? URL_A : URL_B);
  const { deps, calls } = fakeDeps({ urlAt });

  const result = await promote(opts(repo, stable, { ref: a, urlAt }), deps);

  assert.equal(result.status, "promoted");
  assert.equal(head(stable), a);
  assert.deepEqual(calls.find((c) => c[0] === "stop"), ["stop", stable, URL_B]);
  assert.ok(calls.filter((c) => c[0] === "fetch").every((c) => c[1] === URL_A));
});

test("promote T31: humanTokenAt reads a commit's own humanToken, else the fallback", () => {
  const { repo, a } = makeRepo(false);
  const legacy = commit(repo, "agents.json", JSON.stringify({ humanToken: "dev-human" }));
  const current = commit(repo, "agents.json", JSON.stringify({ boardUrl: "http://127.0.0.1:4787" }));
  const empty = commit(repo, "agents.json", JSON.stringify({ humanToken: "" }));

  assert.equal(humanTokenAt(repo, legacy, "random-tok"), "dev-human");
  assert.equal(humanTokenAt(repo, current, "random-tok"), "random-tok");
  assert.equal(humanTokenAt(repo, empty, "random-tok"), "random-tok");
  // No agents.json at that commit.
  assert.equal(humanTokenAt(repo, a, "random-tok"), "random-tok");
});

test("promote T32: health checks name the commit they wait for, so a rollback can use that commit's token", async () => {
  const { repo, stable, a } = makeRepo();
  const { deps } = fakeDeps({ dieOnStart: [1] });
  const asked: (string | undefined)[] = [];
  const inner = deps.fetchCommit;
  // A board only answers a probe that carries its own commit's token, as a pre-token-change
  // board answers only dev-human.
  deps.fetchCommit = async (url, sha) => {
    asked.push(sha);
    const served = await inner(url, sha);
    return served !== null && served === sha ? served : null;
  };

  const result = await promote(opts(repo, stable), deps);

  assert.equal(result.status, "rolled_back");
  assert.equal(head(stable), a);
  assert.equal(asked.at(-1), a, "the rollback's health check named the previous commit");
});

test("boardDirFor: the stable and dev boards run from siblings of the main checkout", () => {
  assert.equal(boardDirFor("/dev/agent-board", false), "/dev/agent-board-stable");
  assert.equal(boardDirFor("/dev/agent-board", true), "/dev/agent-board-stable-dev");
});

test("stopElsewhereHint: when nothing runs here, names the folder the dev board runs from and the command", () => {
  assert.equal(
    stopElsewhereHint("/dev/agent-board", "/dev/agent-board-stable-dev", true, true),
    "The dev board from `promote --dev` runs from ../agent-board-stable-dev. To stop it:\n  cd ../agent-board-stable-dev && pnpm board stop --dev"
  );
});

test("stopElsewhereHint: no hint when that folder is missing or is this folder", () => {
  assert.equal(stopElsewhereHint("/dev/agent-board", "/dev/agent-board-stable-dev", true, false), null);
  assert.equal(stopElsewhereHint("/dev/agent-board-stable-dev", "/dev/agent-board-stable-dev", true, true), null);
});

test("stopElsewhereHint: a plain stop always reaches the live board, so it never needs a hint", () => {
  assert.equal(stopElsewhereHint("/dev/agent-board", "/dev/agent-board-stable", false, true), null);
});

// Process rows shaped like a real board: `up` → tsx preflight → `tsx server.ts` → node listener.
const BOARD_REPO = "/x/agent-board";
const tsxCmd = (dir: string, file: string) => `node ${dir}/node_modules/.bin/../.pnpm/tsx@4/node_modules/tsx/dist/cli.mjs ${file}`;
const preflight = (dir: string) => `/usr/bin/node --require ${dir}/node_modules/.pnpm/tsx@4/node_modules/tsx/dist/preflight.cjs -`;
/** One board tree started from `dir`; pids start at `base`, the listener is `base + 4`. */
function boardRows(dir: string, base: number, parent = 1) {
  return [
    { pid: base, ppid: parent, command: tsxCmd(dir, "src/cli.ts up --solo") },
    { pid: base + 1, ppid: base, command: preflight(dir) },
    { pid: base + 2, ppid: base + 1, command: `${dir}/node_modules/@esbuild/bin/esbuild --service` },
    { pid: base + 3, ppid: base + 1, command: tsxCmd(dir, "src/server.ts") },
    { pid: base + 4, ppid: base + 3, command: preflight(dir) },
  ];
}

test("promote T30: two boards from one checkout, only the one holding the port is selected", () => {
  // Stable-to-be on :4787 (pids 100…) and a sandbox on :4799 (pids 200…), both from the main repo.
  const rows = [...boardRows(BOARD_REPO, 100), ...boardRows(BOARD_REPO, 200)];
  assert.deepEqual(boardTreeOnPort(rows, [104], BOARD_REPO).sort(), [100, 103]);
  assert.deepEqual(boardTreeOnPort(rows, [204], BOARD_REPO).sort(), [200, 203]);
});

test("promote T31: the up supervisor's bot sibling is selected even though only the server listens", () => {
  const rows = [...boardRows(BOARD_REPO, 100), { pid: 110, ppid: 101, command: tsxCmd(BOARD_REPO, "src/coordinator.ts") }];
  assert.deepEqual(boardTreeOnPort(rows, [104], BOARD_REPO).sort(), [100, 103, 110]);
});

test("promote T32: a server started without up, and a non-board wrapper between up and server", () => {
  const alone = [
    { pid: 300, ppid: 1, command: tsxCmd(BOARD_REPO, "src/server.ts") },
    { pid: 301, ppid: 300, command: preflight(BOARD_REPO) },
  ];
  assert.deepEqual(boardTreeOnPort(alone, [301], BOARD_REPO), [300]);

  const wrapped = [
    { pid: 400, ppid: 1, command: tsxCmd(BOARD_REPO, "src/cli.ts up --solo") },
    { pid: 401, ppid: 400, command: "/bin/sh -c something" },
    { pid: 402, ppid: 401, command: tsxCmd(BOARD_REPO, "src/server.ts") },
    { pid: 403, ppid: 402, command: preflight(BOARD_REPO) },
  ];
  assert.deepEqual(boardTreeOnPort(wrapped, [403], BOARD_REPO).sort(), [400, 402]);
});

test("promote T33: nothing listening, a listener from another checkout, or an unknown pid selects nothing", () => {
  const rows = [...boardRows(BOARD_REPO, 100), ...boardRows("/x/agent-board-stable", 200)];
  assert.deepEqual(boardTreeOnPort(rows, [], BOARD_REPO), []);
  assert.deepEqual(boardTreeOnPort(rows, [204], BOARD_REPO), []);
  assert.deepEqual(boardTreeOnPort(rows, [999], BOARD_REPO), []);
});

test("promote T34: a parent cycle or a missing parent ends the walk instead of looping", () => {
  const cycle = [
    { pid: 500, ppid: 502, command: tsxCmd(BOARD_REPO, "src/cli.ts up --solo") },
    { pid: 501, ppid: 500, command: tsxCmd(BOARD_REPO, "src/server.ts") },
    { pid: 502, ppid: 501, command: preflight(BOARD_REPO) },
  ];
  assert.deepEqual(boardTreeOnPort(cycle, [502], BOARD_REPO).sort(), [500, 501]);
  const orphan = [
    { pid: 600, ppid: 9999, command: tsxCmd(BOARD_REPO, "src/server.ts") },
    { pid: 601, ppid: 600, command: preflight(BOARD_REPO) },
  ];
  assert.deepEqual(boardTreeOnPort(orphan, [601], BOARD_REPO), [600]);
});

test("promote T35: a self pid is never selected", () => {
  assert.deepEqual(boardTreeOnPort(boardRows(BOARD_REPO, 100), [104], BOARD_REPO, 100), [103]);
});

test("promote T36: --init stops the main-repo board only on the target port, never by folder alone", async () => {
  const { repo, stable } = makeRepo(false);
  const { deps, calls } = fakeDeps();

  const result = await promote(opts(repo, stable, { init: true }), deps);

  assert.equal(result.status, "promoted");
  assert.deepEqual(calls.filter((c) => c[0] === "stopScope"), [["stopScope", repo, "port"]]);
});

/** Listener map: pid → ports it listens on. */
const listening = (entries: Array<[number, number]>) => {
  const m = new Map<number, number[]>();
  for (const [pid, port] of entries) m.set(pid, [...(m.get(pid) ?? []), port]);
  return m;
};

test("promote T37: a folder stop spares a sandbox from the same folder listening on another port", () => {
  // Dev board on :4788 (pids 100…) and a sandbox on :4799 (pids 200…), both from the main repo.
  const rows = [...boardRows(BOARD_REPO, 100), ...boardRows(BOARD_REPO, 200)];
  const targets = boardStopTargets(rows, listening([[104, 4788], [204, 4799]]), 4788, BOARD_REPO);
  assert.deepEqual(targets.sort(), [100, 103]);
});

test("promote T38: a crashed board's supervisor and bot, holding no port, are stopped", () => {
  // Server gone; the up supervisor and a bot are left, and a sandbox still listens on :4799.
  const rows = [
    { pid: 100, ppid: 1, command: tsxCmd(BOARD_REPO, "src/cli.ts up") },
    { pid: 101, ppid: 100, command: preflight(BOARD_REPO) },
    { pid: 110, ppid: 101, command: tsxCmd(BOARD_REPO, "src/coordinator.ts") },
    ...boardRows(BOARD_REPO, 200),
  ];
  const targets = boardStopTargets(rows, listening([[204, 4799]]), 4788, BOARD_REPO);
  assert.deepEqual(targets.sort(), [100, 110]);
});

test("promote T39: nothing on the port and the folder's only board listening elsewhere selects nothing", () => {
  const rows = boardRows(BOARD_REPO, 200);
  assert.deepEqual(boardStopTargets(rows, listening([[204, 4799]]), 4788, BOARD_REPO), []);
});

test("promote T40: the port's tree and a leftover are both selected; another checkout's leftover is not", () => {
  const rows = [
    ...boardRows(BOARD_REPO, 100),
    { pid: 300, ppid: 1, command: tsxCmd(BOARD_REPO, "src/cli.ts up --solo") },
    { pid: 400, ppid: 1, command: tsxCmd("/x/agent-board-stable", "src/cli.ts up --solo") },
  ];
  const targets = boardStopTargets(rows, listening([[104, 4788]]), 4788, BOARD_REPO);
  assert.deepEqual(targets.sort(), [100, 103, 300]);
});

test("promote T41: the running CLI is never selected, even inside a leftover tree", () => {
  const rows = [
    { pid: 300, ppid: 1, command: tsxCmd(BOARD_REPO, "src/cli.ts up --solo") },
    { pid: 301, ppid: 300, command: tsxCmd(BOARD_REPO, "src/server.ts") },
  ];
  assert.deepEqual(boardStopTargets(rows, new Map(), 4788, BOARD_REPO, 301), [300]);
});

test("promote T42: parseListeners reads lsof -F pn, treats exit 1 as none, and fails closed on errors", () => {
  const out = "p639\nf11\nn*:49173\nf12\nn[::1]:4788\np664\nf10\nn127.0.0.1:4799\n";
  assert.deepEqual([...parseListeners({ status: 0, stdout: out })!.entries()], [
    [639, [49173, 4788]],
    [664, [4799]],
  ]);
  assert.deepEqual(parseListeners({ status: 1, stdout: "" }), new Map());
  assert.equal(parseListeners({ status: null, stdout: "", error: new Error("spawn lsof ENOENT") }), null);
  assert.equal(parseListeners({ status: 2, stdout: "" }), null);
});

test("promote T43: a dev promote names the dev board in its log and squatter error; stable keeps its words", async () => {
  const dev = makeRepo();
  const devRun = fakeDeps();
  const devLog: string[] = [];
  devRun.deps.log = (m) => devLog.push(m);
  assert.equal((await promote(opts(dev.repo, dev.stable, { boardName: "dev" }), devRun.deps)).status, "promoted");
  assert.ok(devLog.some((m) => m.startsWith("[promote] dev board now runs ")), devLog.join("\n"));
  assert.ok(!devLog.some((m) => /stable/i.test(m)), devLog.join("\n"));

  const live = makeRepo();
  const liveRun = fakeDeps();
  const liveLog: string[] = [];
  liveRun.deps.log = (m) => liveLog.push(m);
  await promote(opts(live.repo, live.stable), liveRun.deps);
  assert.ok(liveLog.some((m) => m.startsWith("[promote] stable board now runs ")), liveLog.join("\n"));

  const squat = makeRepo();
  const blocked = await promote(opts(squat.repo, squat.stable, { boardName: "dev" }), fakeDeps({ squatter: squat.b }).deps);
  assert.equal(blocked.status, "failed");
  assert.match("error" in blocked ? blocked.error : "", /Dev board was not restarted\.$/);
});
