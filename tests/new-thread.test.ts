import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { makeBoard } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
const CFG = loadConfig();
// Nothing listens here: a rejection that still exits with a validation message proves no request was sent.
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
  return { baseUrl: `http://127.0.0.1:${port}`, raw };
}

/** Runs `cli.ts <args>` against `boardUrl` and collects its exit status and output. */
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

/** Runs `cli.ts new ...` against `boardUrl` and collects its exit status and output. */
function runNew(args: string[], boardUrl: string) {
  return runCli(["new", ...args], boardUrl);
}

for (const value of ["1", "12", "20"]) {
  test(`new --max-auto-turns ${value} stores ${value} on the thread`, async (t) => {
    const { baseUrl, raw } = await startServer(t);
    const res = await runNew(["feat", "topic", "--max-auto-turns", value], baseUrl);
    assert.equal(res.status, 0, res.stderr);
    const row = raw.prepare("SELECT max_auto_turns FROM threads WHERE id = 'feat'").get() as {
      max_auto_turns: number;
    };
    assert.equal(row.max_auto_turns, Number(value));
  });
}

test("new without --max-auto-turns keeps the default of 12", async (t) => {
  const { baseUrl, raw } = await startServer(t);
  const res = await runNew(["feat", "topic"], baseUrl);
  assert.equal(res.status, 0, res.stderr);
  const row = raw.prepare("SELECT max_auto_turns FROM threads WHERE id = 'feat'").get() as {
    max_auto_turns: number;
  };
  assert.equal(row.max_auto_turns, 12);
});

for (const value of ["21", "0", "-1", "1.5", "abc"]) {
  test(`new --max-auto-turns ${value} is rejected before any request`, async () => {
    const res = await runNew(["feat", "topic", "--max-auto-turns", value], DEAD_BOARD);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid --max-auto-turns/);
  });
}

test("new with a bare --max-auto-turns flag is rejected before any request", async () => {
  const res = await runNew(["feat", "topic", "--max-auto-turns"], DEAD_BOARD);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Invalid --max-auto-turns/);
});

for (const value of ["2", "80", "200"]) {
  test(`new --max-posts ${value} stores ${value} on the thread`, async (t) => {
    const { baseUrl, raw } = await startServer(t);
    const res = await runNew(["feat", "topic", "--max-posts", value], baseUrl);
    assert.equal(res.status, 0, res.stderr);
    const row = raw.prepare("SELECT max_posts FROM threads WHERE id = 'feat'").get() as {
      max_posts: number;
    };
    assert.equal(row.max_posts, Number(value));
  });
}

test("new without --max-posts keeps the default of 80", async (t) => {
  const { baseUrl, raw } = await startServer(t);
  const res = await runNew(["feat", "topic"], baseUrl);
  assert.equal(res.status, 0, res.stderr);
  const row = raw.prepare("SELECT max_posts FROM threads WHERE id = 'feat'").get() as {
    max_posts: number;
  };
  assert.equal(row.max_posts, 80);
});

for (const value of ["1", "201", "0", "-1", "1.5", "abc", "1e2", ""]) {
  test(`new --max-posts "${value}" is rejected before any request`, async () => {
    const res = await runNew(["feat", "topic", "--max-posts", value], DEAD_BOARD);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid --max-posts/);
  });
}

test("new with a bare --max-posts flag is rejected before any request", async () => {
  const res = await runNew(["feat", "topic", "--max-posts"], DEAD_BOARD);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Invalid --max-posts/);
});

test("new, say, halt, and resume print one-line summaries instead of raw JS objects", async (t) => {
  const { baseUrl, raw } = await startServer(t);

  const created = await runNew(["slug-edges", "Fix slug edges"], baseUrl);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.stdout, "Created thread slug-edges (agent-board): Fix slug edges\n");

  const posted = await runCli(["say", "slug-edges", "Check --flag preservation"], baseUrl);
  assert.equal(posted.status, 0, posted.stderr);
  assert.match(posted.stdout, /^Posted #\d+ to slug-edges\n$/);
  const row = raw.prepare("SELECT body FROM posts WHERE thread_id = 'slug-edges'").get() as { body: string };
  assert.equal(row.body, "Check --flag preservation");

  const halted = await runCli(["halt"], baseUrl);
  assert.equal(halted.status, 0, halted.stderr);
  assert.equal(halted.stdout, "Board halted.\n");

  const resumed = await runCli(["resume"], baseUrl);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout, "Board resumed.\n");
});
