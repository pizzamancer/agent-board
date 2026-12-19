import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { waitForMention } from "../src/wait.js";
import { LEAD, REVIEWER, makeBoard, postsOf } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
const CFG = loadConfig();
const DEAD_BOARD = "http://127.0.0.1:1";

/** Starts createApp() on an ephemeral localhost port and tears it down after the test. */
async function startServer(t: TestContext) {
  const { board, raw } = makeBoard();
  const server = createApp(board, CFG, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, board, raw };
}

/** Runs `cli.ts wait ...` asynchronously against `boardUrl`. */
function runWait(args: string[], boardUrl: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, "wait", ...args], {
      cwd: REPO_DIR,
      env: { ...process.env, BOARD_URL: boardUrl },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("wait exits 0, prints arriving mention, and never posts anything", async (t) => {
  const { baseUrl, board, raw } = await startServer(t);
  board.createThread({ id: "feat", topic: "wait test" });

  const waiting = runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "5"], baseUrl);
  await new Promise((r) => setTimeout(r, 150));
  const { post } = board.post({
    threadId: "feat",
    authorId: REVIEWER,
    stance: "support",
    body: `@${LEAD} looks good`,
  });

  const res = await waiting;
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`#${post.id}`));
  assert.match(res.stdout, new RegExp(REVIEWER));
  assert.match(res.stdout, new RegExp(`@${LEAD} looks good`));
  assert.equal(postsOf(raw, "feat").length, 1);
});

test("wait prints every matching post returned, oldest first", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "multi" });

  const first = board.post({
    threadId: "feat",
    authorId: REVIEWER,
    stance: "challenge",
    body: `@${LEAD} first catch`,
  }).post;
  const second = board.post({
    threadId: "feat",
    authorId: "human",
    stance: "question",
    body: `@${LEAD} second note`,
  }).post;

  const res = await runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "5"], baseUrl);
  assert.equal(res.status, 0, res.stderr);
  const idx1 = res.stdout.indexOf(`#${first.id}`);
  const idx2 = res.stdout.indexOf(`#${second.id}`);
  assert.ok(idx1 >= 0 && idx2 > idx1, `expected both posts oldest-first:\n${res.stdout}`);
  assert.match(res.stdout, /first catch/);
  assert.match(res.stdout, /second note/);
});

test("wait ignores non-mentions, other threads, and self-mentions until a real mention arrives", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "target" });
  board.createThread({ id: "other", topic: "other" });

  const waiting = runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "5"], baseUrl);

  await new Promise((r) => setTimeout(r, 100));
  board.post({ threadId: "feat", authorId: REVIEWER, stance: "question", body: "just chatting" });
  await new Promise((r) => setTimeout(r, 50));
  board.post({ threadId: "other", authorId: REVIEWER, stance: "question", body: `@${LEAD} wrong thread` });
  await new Promise((r) => setTimeout(r, 50));
  board.post({ threadId: "feat", authorId: LEAD, stance: "propose", body: `@${LEAD} self note` });
  await new Promise((r) => setTimeout(r, 60));
  board.post({ threadId: "feat", authorId: REVIEWER, stance: "support", body: `@${LEAD} real ping` });

  const res = await waiting;
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /real ping/);
  assert.doesNotMatch(res.stdout, /just chatting|wrong thread|self note/);
});

test("wait --after skips older mentions and wakes on newer ones", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "after" });

  const old = board.post({
    threadId: "feat",
    authorId: REVIEWER,
    stance: "question",
    body: `@${LEAD} old mention`,
  }).post;
  board.post({ threadId: "feat", authorId: REVIEWER, stance: "question", body: "noise" });

  const waiting = runWait(["feat", "--mentions", LEAD, "--after", String(old.id), "--timeout", "5"], baseUrl);
  await new Promise((r) => setTimeout(r, 120));
  board.post({
    threadId: "feat",
    authorId: REVIEWER,
    stance: "support",
    body: `@${LEAD} fresh mention`,
  });

  const res = await waiting;
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /fresh mention/);
  assert.doesNotMatch(res.stdout, /old mention/);
});

test("wait without --after catches a reply posted after my last post before CLI starts", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "default-after" });

  board.post({ threadId: "feat", authorId: "human", stance: "question", body: `@${LEAD} kickoff` });
  board.post({ threadId: "feat", authorId: LEAD, stance: "propose", body: "[plan] my plan" });
  board.post({
    threadId: "feat",
    authorId: REVIEWER,
    stance: "support",
    body: `@${LEAD} reply before wait starts`,
  });

  const res = await runWait(["feat", "--mentions", LEAD, "--timeout", "5"], baseUrl);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /reply before wait starts/);
  assert.doesNotMatch(res.stdout, /kickoff/);
});

test("wait without --after falls back to latest_post_id when agent has not posted yet", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "fresh", topic: "fallback" });

  board.post({ threadId: "fresh", authorId: "human", stance: "question", body: `@${LEAD} old` });

  const res = await runWait(["fresh", "--mentions", LEAD, "--timeout", "0.4"], baseUrl);
  assert.equal(res.status, 124, res.stderr);
  assert.equal(res.stdout, "");
});

test("wait exits 124 on timeout with empty stdout and posts nothing", async (t) => {
  const { baseUrl, board, raw } = await startServer(t);
  board.createThread({ id: "feat", topic: "timeout" });

  const res = await runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "0.4"], baseUrl);
  assert.equal(res.status, 124, res.stderr);
  assert.equal(res.stdout, "");
  assert.equal(postsOf(raw, "feat").length, 0);
});

test("wait exits 1 when board is unreachable", async () => {
  const res = await runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "2"], DEAD_BOARD);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /unreachable|fetch failed|ECONNREFUSED/i);
});

test("wait exits 3 when board is halted before start or mid-wait", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "halt" });

  // Halt before start (hits up-front GET /api/threads/:id)
  board.setHalted(true);
  const before = await runWait(["feat", "--mentions", LEAD, "--timeout", "5"], baseUrl);
  assert.equal(before.status, 3, before.stderr);

  // Halt mid-wait (hits GET /api/wait)
  board.setHalted(false);
  const waiting = runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "5"], baseUrl);
  await new Promise((r) => setTimeout(r, 150));
  board.setHalted(true);
  const mid = await waiting;
  assert.equal(mid.status, 3, mid.stderr);
});

test("wait exits 2 on unknown thread, unknown agent, or invalid flags", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "args" });

  assert.equal((await runWait([], baseUrl)).status, 2);
  assert.equal((await runWait(["feat"], baseUrl)).status, 2);
  assert.equal((await runWait(["feat", "--mentions", "ghost"], baseUrl)).status, 2);
  assert.equal((await runWait(["feat", "--mentions", LEAD, "--timeout", "0"], baseUrl)).status, 2);
  assert.equal((await runWait(["feat", "--mentions", LEAD, "--timeout", "abc"], baseUrl)).status, 2);
  assert.equal((await runWait(["feat", "--mentions", LEAD, "--after", "-1"], baseUrl)).status, 2);
  assert.equal((await runWait(["no-such-thread", "--mentions", LEAD, "--timeout", "2"], baseUrl)).status, 2);
});

test("wait rides out a board restart and still wakes on the mention", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "feat", topic: "restart" });
  const first = createApp(board, CFG, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => first.once("listening", resolve));
  const { port } = first.address() as AddressInfo;

  const waiting = runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "15"], `http://127.0.0.1:${port}`);
  await new Promise((r) => setTimeout(r, 600));

  // Simulate promote: stop the board, leave the port dead for a moment, start it again.
  first.closeAllConnections?.();
  await new Promise<void>((resolve) => first.close(() => resolve()));
  await new Promise((r) => setTimeout(r, 1500));
  const second = createApp(board, CFG, "<html></html>").listen(port, "127.0.0.1");
  await new Promise<void>((resolve) => second.once("listening", resolve));
  try {
    await new Promise((r) => setTimeout(r, 300));
    const { post } = board.post({ threadId: "feat", authorId: REVIEWER, stance: "support", body: `@${LEAD} back` });
    const res = await waiting;
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`#${post.id}`));
  } finally {
    second.closeAllConnections?.();
    await new Promise<void>((resolve) => second.close(() => resolve()));
  }
});

test("waitForMention gives up with exit 1 once the restart grace runs out, well before its timeout", async () => {
  const started = Date.now();
  const res = await waitForMention({
    boardUrl: DEAD_BOARD,
    threadId: "feat",
    agentId: LEAD,
    token: "x",
    afterId: 0,
    timeoutSec: 30,
    restartGraceMs: 400,
  });
  assert.equal(res.code, 1);
  assert.match(res.error ?? "", /unreachable/i);
  const took = Date.now() - started;
  assert.ok(took >= 350, `gave up after ${took}ms without retrying`);
  assert.ok(took < 5000, `took ${took}ms`);
});

test("wait wakes on a human [hold] in the thread without an @mention", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "feat", topic: "hold" });

  const waiting = runWait(["feat", "--mentions", LEAD, "--after", "0", "--timeout", "5"], baseUrl);
  await new Promise((r) => setTimeout(r, 150));
  board.post({ threadId: "feat", authorId: "human", stance: "question", body: "[hold] wait for me" });

  const res = await waiting;
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[hold\] wait for me/);
});

test("board.wait wakes on leading human [hold]/[approved], already there or arriving", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "feat", topic: "tags" });
  const { post: early } = board.post({
    threadId: "feat",
    authorId: "human",
    stance: "support",
    body: " \n[APPROVED] plan #1",
  });
  assert.deepEqual((await board.wait(0, 100, "feat", LEAD)).map((p) => p.id), [early.id]);

  const waiting = board.wait(early.id, 2_000, "feat", LEAD);
  const { post: hold } = board.post({ threadId: "feat", authorId: "human", stance: "question", body: "\t[Hold] stop" });
  assert.deepEqual((await waiting).map((p) => p.id), [hold.id]);

  assert.deepEqual(await board.wait(hold.id, 100, "feat", LEAD), [], "--after <hold id> must not re-wake");
});

test("board.wait ignores control tags that are not a leading human tag in this thread", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "feat", topic: "tags" });
  board.createThread({ id: "other", topic: "other" });

  board.post({ threadId: "feat", authorId: REVIEWER, stance: "question", body: "[hold] coder hold" });
  board.post({ threadId: "feat", authorId: "human", stance: "question", body: "please [hold] mid-body" });
  board.post({ threadId: "feat", authorId: "human", stance: "question", body: "plain human post" });
  board.post({ threadId: "feat", authorId: "human", stance: "question", body: "[holding] not the tag" });
  board.post({ threadId: "other", authorId: "human", stance: "question", body: "[hold] other thread" });
  assert.deepEqual(await board.wait(0, 100, "feat", LEAD), []);

  const waiting = board.wait(0, 300, "feat", LEAD);
  board.post({ threadId: "feat", authorId: REVIEWER, stance: "question", body: "[approved] coder" });
  board.post({ threadId: "other", authorId: "human", stance: "question", body: "[hold] other again" });
  assert.deepEqual(await waiting, []);
});

test("board.wait wakes on control tags only when a thread is given, and never on the waiter's own post", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "feat", topic: "tags" });
  board.post({ threadId: "feat", authorId: "human", stance: "question", body: "[hold] stop" });

  assert.deepEqual(await board.wait(0, 100, undefined, LEAD), [], "no thread: holds everywhere must not wake");

  const waiting = board.wait(0, 2_000, undefined, LEAD);
  board.post({ threadId: "feat", authorId: "human", stance: "question", body: "[hold] arriving" });
  await new Promise((r) => setTimeout(r, 50));
  board.post({ threadId: "feat", authorId: REVIEWER, stance: "question", body: `@${LEAD} real ping` });
  assert.deepEqual((await waiting).map((p) => p.body), [`@${LEAD} real ping`], "no thread: an arriving hold must not end the wait");
  assert.deepEqual(await board.wait(0, 100, "feat", "human"), [], "human must not wake on its own [hold]");
});
