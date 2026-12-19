import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Board } from "../src/board.js";
import { hashToken } from "../src/owner-token.js";
import { createApp, type ServerConfig } from "../src/server.js";
import { LEAD, REVIEWER, WORKER, makeBoard } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
// The CLI signs with agents.json's humanToken, so CLI tests run the server on that config.
const REAL_CFG: ServerConfig = loadConfig();
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

const TOKENS = { human: "tok-human", owner: "tok-owner", lead: "tok-lead", reviewer: "tok-reviewer", worker: "tok-worker" };
const CFG: ServerConfig = {
  humanToken: TOKENS.human,
  ownerTokenHash: hashToken(TOKENS.owner),
  coders: [
    { id: LEAD, token: TOKENS.lead },
    { id: REVIEWER, token: TOKENS.reviewer },
  ],
  workers: [{ id: WORKER, token: TOKENS.worker }],
};

/** Runs git in `cwd` and returns trimmed stdout. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

/**
 * Creates a temp repo on `main` with one merged commit and one commit only on `feat/x`.
 * @returns repo path, the merged sha and the unmerged sha (both full)
 */
function makeRepo() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-idea-")));
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "merged"]);
  const merged = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-qb", "feat/x"]);
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "unmerged"]);
  const unmerged = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "main"]);
  return { repo, merged, unmerged };
}

/**
 * A board with project "p" (temp repo) whose general thread "g" holds: an idea, a plain post,
 * a post that only mentions [idea] mid-body, and a second idea. Another project "q" holds one idea.
 */
function seed(board: Board) {
  const r = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: r.repo, createGeneralThread: false });
  board.createThread({ id: "g", topic: "general", projectId: "p" });
  const post = (body: string, threadId = "g") =>
    board.post({ threadId, authorId: "human", stance: "propose", body }).post.id;
  const idea1 = post("[idea] Stall alert should wait for the reviewer.\n\nDetails here.");
  const plain = post("[plan] not an idea");
  const mention = post("Logging this as an [idea] later");
  const idea2 = post("  [IDEA] Extract createApp()");
  const other = makeRepo();
  board.createProject({ id: "q", name: "Q", repoPath: other.repo, createGeneralThread: false });
  board.createThread({ id: "qg", topic: "q general", projectId: "q" });
  const ideaQ = post("[idea] other project", "qg");
  return { ...r, idea1, plain, mention, idea2, ideaQ };
}

/** Starts createApp() on an ephemeral port over a seeded board. */
async function startServer(t: TestContext, cfg: ServerConfig = CFG) {
  const { board, raw } = makeBoard();
  const ids = seed(board);
  const server = createApp(board, cfg, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, board, raw, ids };
}

/** Sends a JSON request to the test server. */
async function api(baseUrl: string, path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      Authorization: `Bearer ${opts.token ?? TOKENS.human}`,
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

/** Calls an MCP tool and returns its parsed JSON payload. */
async function mcpCall(baseUrl: string, token: string, name: string, args: unknown) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim();
  const rpc = JSON.parse(dataLine ?? text);
  return JSON.parse(rpc.result.content[0].text);
}

/** Runs the CLI against `boardUrl` and collects its exit status and output. */
function runCli(args: string[], boardUrl: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
      cwd: REPO_DIR,
      env: { ...process.env, BOARD_URL: boardUrl, BOARD_OWNER_TOKEN: "" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// --- Board ---

test("board: an idea starts open; done stores the sha; reopen clears it; read() shows the status", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  const ideaOf = (id: number) => board.read("g", "human", 50).posts.find((p) => p.id === id)?.idea;

  assert.deepEqual(ideaOf(ids.idea1), { status: "open", sha: null });
  board.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  assert.deepEqual(ideaOf(ids.idea1), { status: "done", sha: ids.merged });
  board.setIdeaStatus(ids.idea1, "open", null, "human");
  assert.deepEqual(ideaOf(ids.idea1), { status: "open", sha: null });
});

test("board: only posts that start with [idea] are ideas; others carry no idea field and are refused", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  const posts = board.read("g", "human", 50).posts;
  assert.equal(posts.find((p) => p.id === ids.plain)?.idea, undefined);
  assert.equal(posts.find((p) => p.id === ids.mention)?.idea, undefined);
  assert.deepEqual(posts.find((p) => p.id === ids.idea2)?.idea, { status: "open", sha: null });

  assert.throws(() => board.setIdeaStatus(ids.plain, "done", ids.merged, LEAD), /not an \[idea\]/);
  assert.throws(() => board.setIdeaStatus(ids.mention, "done", ids.merged, LEAD), /not an \[idea\]/);
  assert.throws(() => board.setIdeaStatus(99999, "done", ids.merged, LEAD), /not found/i);
  assert.deepEqual(board.setIdeaStatus(ids.idea1, "done", null, LEAD), {
    post_id: ids.idea1,
    thread_id: "g",
    status: "done",
    sha: null,
  });
});

test("board: listOpenIdeas is oldest first, skips done ideas, non-ideas and other projects", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea1, ids.idea2]);
  board.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea2]);
  board.setIdeaStatus(ids.idea1, "open", null, LEAD);
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea1, ids.idea2]);
  assert.deepEqual(board.listOpenIdeas("q").map((p) => p.id), [ids.ideaQ]);
  assert.equal(board.listOpenIdeas("p")[0].thread_id, "g");
});

test("board: setIdeaStatus emits an SSE idea event", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  const events: Array<[string, any]> = [];
  const unsub = board.subscribe((ev, data) => events.push([ev, data]));
  board.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  unsub();
  assert.deepEqual(events, [["idea", { post_id: ids.idea1, thread_id: "g", status: "done", sha: ids.merged }]]);
});

test("board: startThreadFromIdea makes a thread in the idea's project with a linked topic; idea stays open", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  const thread = board.startThreadFromIdea(ids.idea1, "stall-reviewer");
  assert.equal(thread.id, "stall-reviewer");
  assert.equal(thread.project_id, "p");
  assert.equal(thread.topic, `Stall alert should wait for the reviewer. (from g #${ids.idea1})`);
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea1, ids.idea2]);
});

test("board: startThreadFromIdea refuses a done idea, a non-idea and a taken slug", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  board.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  assert.throws(() => board.startThreadFromIdea(ids.idea1, "x1"), /already done/);
  assert.throws(() => board.startThreadFromIdea(ids.plain, "x2"), /not an \[idea\]/);
  assert.throws(() => board.startThreadFromIdea(ids.idea2, "g"), /already exists/);
  assert.equal(board.read("g", "human").thread.topic, "general");
});

test("board: a long first line is cut so the topic stays within 300 characters", () => {
  const { board } = makeBoard();
  const ids = seed(board);
  const long = board.post({ threadId: "g", authorId: "human", stance: "propose", body: `[idea] ${"x".repeat(400)}` }).post.id;
  const topic = board.startThreadFromIdea(long, "long-one").topic;
  assert.ok(topic.length <= 300, `topic is ${topic.length} chars`);
  assert.ok(topic.endsWith(` (from g #${long})`), topic);
  assert.ok(topic.startsWith("xxx"), topic);
  void ids;
});

test("board: a DB from before ideas (no idea_status table) opens and works", () => {
  const { board } = makeBoard();
  const dbPath = (board as any).dbPath as string;
  const ids = seed(board);
  const raw = new Database(dbPath);
  raw.exec("DROP TABLE idea_status");
  raw.close();
  const reopened = new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  assert.deepEqual(reopened.listOpenIdeas("p").map((p) => p.id), [ids.idea1, ids.idea2]);
  reopened.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  assert.deepEqual(reopened.listOpenIdeas("p").map((p) => p.id), [ids.idea2]);
});

test("board: a DB with legacy strict idea_status CHECK migrates to allow done without sha", () => {
  const { board } = makeBoard();
  const dbPath = (board as any).dbPath as string;
  const ids = seed(board);
  const raw = new Database(dbPath);
  raw.exec(`
    DROP TABLE idea_status;
    CREATE TABLE idea_status (
      post_id    INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      status     TEXT NOT NULL CHECK (status IN ('open', 'done')),
      sha        TEXT,
      set_by     TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      CHECK ((status = 'done') = (sha IS NOT NULL))
    );
    INSERT INTO idea_status (post_id, status, sha, set_by) VALUES (${ids.idea1}, 'done', '${ids.merged}', 'human');
  `);
  raw.close();
  const reopened = new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  reopened.setIdeaStatus(ids.idea2, "done", null, "human");
  const posts = reopened.read("g", "human", 50).posts;
  assert.deepEqual(posts.find((p) => p.id === ids.idea1)?.idea, { status: "done", sha: ids.merged });
  assert.deepEqual(posts.find((p) => p.id === ids.idea2)?.idea, { status: "done", sha: null });
});

// --- Server ---

test("server: done with a merged sha stores the full sha; a 7-char sha is expanded; sha is optional", async (t) => {
  const { baseUrl, board, ids } = await startServer(t);
  const res = await api(baseUrl, `/api/posts/${ids.idea1}/idea`, {
    method: "POST",
    token: TOKENS.lead,
    body: { status: "done", sha: ids.merged.slice(0, 7) },
  });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { post_id: ids.idea1, thread_id: "g", status: "done", sha: ids.merged });
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea2]);

  const noSha = await api(baseUrl, `/api/posts/${ids.idea2}/idea`, {
    method: "POST",
    body: { status: "done", sha: "" },
  });
  assert.equal(noSha.status, 200, noSha.text);
  assert.deepEqual(noSha.json, { post_id: ids.idea2, thread_id: "g", status: "done", sha: null });
  assert.deepEqual(board.listOpenIdeas("p"), []);

  const reopen = await api(baseUrl, `/api/posts/${ids.idea1}/idea`, { method: "POST", body: { status: "open" } });
  assert.equal(reopen.status, 200, reopen.text);
  assert.equal(reopen.json.sha, null);
});

test("server: an unmerged, unknown, non-hex or flag-like sha is a 400 and nothing changes", async (t) => {
  const { baseUrl, board, ids } = await startServer(t);
  for (const sha of [ids.unmerged, "deadbeefdeadbeef", "--all", "HEAD", "main", "abc", "g".repeat(40)]) {
    const res = await api(baseUrl, `/api/posts/${ids.idea1}/idea`, {
      method: "POST",
      token: TOKENS.lead,
      body: { status: "done", sha },
    });
    assert.equal(res.status, 400, `sha ${JSON.stringify(sha)}: ${res.text}`);
  }
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea1, ids.idea2]);
});

test("server: a non-idea is a 400, an unknown post a 404", async (t) => {
  const { baseUrl, ids } = await startServer(t);
  const plain = await api(baseUrl, `/api/posts/${ids.plain}/idea`, {
    method: "POST",
    body: { status: "done", sha: ids.merged },
  });
  assert.equal(plain.status, 400, plain.text);
  const missing = await api(baseUrl, `/api/posts/99999/idea`, { method: "POST", body: { status: "open" } });
  assert.equal(missing.status, 404, missing.text);
});

test("server: workers can't mark ideas or start threads; coders and human can; halted blocks coders", async (t) => {
  const { baseUrl, board, ids } = await startServer(t);
  const body = { status: "done", sha: ids.merged };
  const worker = await api(baseUrl, `/api/posts/${ids.idea1}/idea`, { method: "POST", token: TOKENS.worker, body });
  assert.equal(worker.status, 403);
  const workerStart = await api(baseUrl, `/api/ideas/${ids.idea1}/start`, {
    method: "POST",
    token: TOKENS.worker,
    body: { slug: "w" },
  });
  assert.equal(workerStart.status, 403);

  board.setHalted(true);
  const halted = await api(baseUrl, `/api/posts/${ids.idea1}/idea`, { method: "POST", token: TOKENS.lead, body });
  assert.equal(halted.status, 503);
  const human = await api(baseUrl, `/api/posts/${ids.idea1}/idea`, { method: "POST", body });
  assert.equal(human.status, 200, human.text);
});

test("server: GET /api/ideas lists a project's open ideas oldest first", async (t) => {
  const { baseUrl, ids } = await startServer(t);
  const res = await api(baseUrl, "/api/ideas?project_id=p", { token: TOKENS.reviewer });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.map((p: any) => p.id), [ids.idea1, ids.idea2]);
});

test("server: POST /api/ideas/:id/start creates the thread, 409 on a taken slug, 400 on a done idea", async (t) => {
  const { baseUrl, board, ids } = await startServer(t);
  const ok = await api(baseUrl, `/api/ideas/${ids.idea2}/start`, { method: "POST", token: TOKENS.lead, body: { slug: "extract-app" } });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.topic, `Extract createApp() (from g #${ids.idea2})`);
  const taken = await api(baseUrl, `/api/ideas/${ids.idea1}/start`, { method: "POST", body: { slug: "extract-app" } });
  assert.equal(taken.status, 409, taken.text);
  board.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  const done = await api(baseUrl, `/api/ideas/${ids.idea1}/start`, { method: "POST", body: { slug: "x" } });
  assert.equal(done.status, 400, done.text);
  const badSlug = await api(baseUrl, `/api/ideas/${ids.idea2}/start`, { method: "POST", body: { slug: "Bad Slug" } });
  assert.equal(badSlug.status, 400, badSlug.text);
});

test("server: MCP board_read carries idea on [idea] posts only", async (t) => {
  const { baseUrl, ids } = await startServer(t);
  await api(baseUrl, `/api/posts/${ids.idea1}/idea`, { method: "POST", body: { status: "done", sha: ids.merged } });
  const payload = await mcpCall(baseUrl, TOKENS.lead, "board_read", { thread_id: "g", limit: 20 });
  const byId = new Map(payload.posts.map((p: any) => [p.id, p]));
  assert.deepEqual((byId.get(ids.idea1) as any).idea, { status: "done", sha: ids.merged });
  assert.deepEqual((byId.get(ids.idea2) as any).idea, { status: "open", sha: null });
  assert.equal("idea" in (byId.get(ids.plain) as any), false);
  assert.equal("idea" in (byId.get(ids.mention) as any), false);
});

// --- CLI ---

test("cli: next lists open ideas oldest first and skips done ones", async (t) => {
  const { baseUrl, board, ids } = await startServer(t, REAL_CFG);
  board.setIdeaStatus(ids.idea1, "done", ids.merged, LEAD);
  const res = await runCli(["next", "--project", "p"], baseUrl);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`#${ids.idea2}\\b.*Extract createApp\\(\\)`));
  assert.doesNotMatch(res.stdout, /Stall alert/);
  assert.doesNotMatch(res.stdout, /not an idea|Logging this/);
});

test("cli: idea done / reopen mark and unmark an idea", async (t) => {
  const { baseUrl, board, ids } = await startServer(t, REAL_CFG);
  const done = await runCli(["idea", "done", String(ids.idea1), ids.merged.slice(0, 7)], baseUrl);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea2]);
  const bad = await runCli(["idea", "done", String(ids.idea2), ids.unmerged], baseUrl);
  assert.notEqual(bad.status, 0);
  const reopen = await runCli(["idea", "reopen", String(ids.idea1)], baseUrl);
  assert.equal(reopen.status, 0, reopen.stderr);
  assert.deepEqual(board.listOpenIdeas("p").map((p) => p.id), [ids.idea1, ids.idea2]);
});

test("cli: next --start creates the thread; a taken slug fails without changing it", async (t) => {
  const { baseUrl, board, ids } = await startServer(t, REAL_CFG);
  const res = await runCli(["next", "--start", String(ids.idea1), "stall-reviewer"], baseUrl);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(board.read("stall-reviewer", "human").thread.topic, `Stall alert should wait for the reviewer. (from g #${ids.idea1})`);
  const again = await runCli(["next", "--start", String(ids.idea2), "stall-reviewer"], baseUrl);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already exists/);
  assert.equal(board.read("stall-reviewer", "human").thread.topic, `Stall alert should wait for the reviewer. (from g #${ids.idea1})`);
});

test("cli: next --start without a post id is a usage error and creates nothing", async (t) => {
  const { baseUrl, board } = await startServer(t, REAL_CFG);
  const res = await runCli(["next", "some-slug", "--start"], baseUrl);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Usage: agent-board next --start/);
  assert.throws(() => board.read("some-slug", "human"), /Thread not found/);
});
