import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { threadFinished } from "../src/thread-end.js";
import { LEAD, REVIEWER, makeBoard } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Builds a post row with only the fields threadFinished reads. */
function post(id: number, author_id: string, body: string) {
  return { id, author_id, body };
}

test("threadFinished: true once every brief owner posted [cleaned] after an agent [merged]", () => {
  const posts = [post(1, LEAD, "[merged] abc1234"), post(2, REVIEWER, "[cleaned] r"), post(3, LEAD, "[cleaned] l")];
  assert.equal(threadFinished(posts, [{ agent_id: LEAD }]), true);
});

test("threadFinished: false while a brief owner has not cleaned up", () => {
  const posts = [post(1, LEAD, "[merged] abc1234"), post(2, LEAD, "[cleaned] l")];
  assert.equal(threadFinished(posts, [{ agent_id: LEAD }, { agent_id: REVIEWER }]), false);
});

test("threadFinished: false without [merged], or with [merged] only mid-sentence or from human", () => {
  const cleaned = post(9, LEAD, "[cleaned] l");
  assert.equal(threadFinished([cleaned], []), false);
  assert.equal(threadFinished([post(1, LEAD, "[progress] ready once [merged] lands"), cleaned], []), false);
  assert.equal(threadFinished([post(1, "human", "[merged] abc1234"), cleaned], []), false);
});

test("threadFinished: a [cleaned] from before the latest [merged] does not count", () => {
  const posts = [post(1, LEAD, "[merged] aaa1111"), post(2, LEAD, "[cleaned] l"), post(3, LEAD, "[merged] bbb2222")];
  assert.equal(threadFinished(posts, [{ agent_id: LEAD }]), false);
});

/** Starts an in-process board server and closes it when the test finishes. */
async function startServer(t: TestContext, board: ReturnType<typeof makeBoard>["board"]): Promise<string> {
  const server = createApp(board, loadConfig(), "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs the CLI against a test board and collects its output. */
function runCli(args: string[], boardUrl: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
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

test("close and reopen set a thread's status from the CLI; an unknown thread exits 1", async (t) => {
  const { board } = makeBoard();
  board.createThread({ id: "done-t", topic: "x" });
  const url = await startServer(t, board);

  const closed = await runCli(["close", "done-t"], url);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(board.read("done-t", "human").thread.status, "closed");

  const reopened = await runCli(["reopen", "done-t"], url);
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(board.read("done-t", "human").thread.status, "open");

  const missing = await runCli(["close", "nope"], url);
  assert.equal(missing.status, 1);
});
