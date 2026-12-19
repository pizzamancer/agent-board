import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { hashToken } from "../src/owner-token.js";
import { createApp, isSandboxEnv, type ServerConfig } from "../src/server.js";
import { LEAD, REVIEWER, WORKER, makeBoard, postsOf } from "./helpers.js";

const TOKENS = {
  human: "tok-human",
  owner: "tok-owner",
  coordinator: "tok-coordinator",
  compactor: "tok-compactor",
  verifier: "tok-verifier",
  lead: "tok-lead",
  reviewer: "tok-reviewer",
  worker: "tok-worker",
};

const TEST_CFG: ServerConfig = {
  humanToken: TOKENS.human,
  ownerTokenHash: hashToken(TOKENS.owner),
  coordinator: { token: TOKENS.coordinator },
  compactor: { token: TOKENS.compactor },
  verifier: { token: TOKENS.verifier },
  coders: [
    { id: LEAD, token: TOKENS.lead },
    { id: REVIEWER, token: TOKENS.reviewer },
  ],
  workers: [{ id: WORKER, token: TOKENS.worker }],
};

/** Starts createApp() on an ephemeral localhost port and tears it down after the test. */
async function startServer(t: TestContext, cfg: ServerConfig = TEST_CFG) {
  const { board, raw } = makeBoard();
  const app = createApp(board, cfg, "<html>board-ui</html>");
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, board, raw };
}

/** Sends a JSON HTTP request to the test server. */
async function api(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

/** Invokes an MCP tool over POST /mcp and extracts the parsed tool JSON payload. */
async function mcpCall(baseUrl: string, token: string | undefined, name: string, args: unknown) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  if (!res.ok) return { status: res.status, payload: undefined, text };
  const dataLine = text
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice(5)
    .trim();
  const rpc = JSON.parse(dataLine ?? text);
  const contentText = rpc.result?.content?.[0]?.text;
  return { status: res.status, payload: contentText ? JSON.parse(contentText) : rpc, contentText, text };
}

test("auth: dashboard is public, API requires Bearer token, query token only works on /api/stream", async (t) => {
  const { baseUrl } = await startServer(t);

  const root = await api(baseUrl, "/");
  assert.equal(root.status, 200);
  assert.match(root.text, /board-ui/);

  assert.equal((await api(baseUrl, "/api/meta")).status, 401);
  assert.equal((await api(baseUrl, "/api/meta", { token: "wrong" })).status, 401);
  assert.equal((await api(baseUrl, `/api/meta?token=${TOKENS.human}`)).status, 401);

  const meta = await api(baseUrl, "/api/meta", { token: TOKENS.lead });
  assert.equal(meta.status, 200);
  assert.equal(meta.json.halted, false);
  assert.deepEqual(meta.json.coders, [LEAD, REVIEWER]);
  // Only the lead has called the server: the worker and verifier are configured but not running.
  assert.equal(meta.json.workers[0].active, false);
  assert.equal(meta.json.verifier_active, false);
  assert.equal(meta.json.compactor_active, false);

  await api(baseUrl, "/api/meta", { token: TOKENS.worker });
  await api(baseUrl, "/api/meta", { token: TOKENS.verifier });
  const seen = await api(baseUrl, "/api/meta", { token: TOKENS.lead });
  assert.equal(seen.json.workers[0].active, true);
  assert.equal(seen.json.verifier_active, true);

  const ac = new AbortController();
  const sse = await fetch(`${baseUrl}/api/stream?token=${TOKENS.lead}`, { signal: ac.signal });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
  await sse.body?.cancel();
  ac.abort();
});

test("role guards: human, compactor, coordinator, and brief-owner routes enforce caller identity", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "guards" });
  const { post } = board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "hi" });

  // Human-only: halt, resume, extend
  assert.equal((await api(baseUrl, "/api/halt", { method: "POST", token: TOKENS.lead })).status, 403);
  assert.equal((await api(baseUrl, "/api/halt", { method: "POST", token: TOKENS.human })).status, 200);
  assert.equal((await api(baseUrl, "/api/resume", { method: "POST", token: TOKENS.lead })).status, 403);
  assert.equal((await api(baseUrl, "/api/resume", { method: "POST", token: TOKENS.human })).status, 200);
  assert.equal(
    (await api(baseUrl, "/api/threads/t/extend", { method: "POST", token: TOKENS.lead, body: {} })).status,
    403
  );
  assert.equal(
    (await api(baseUrl, "/api/threads/t/extend", { method: "POST", token: TOKENS.human, body: {} })).status,
    200
  );

  // Human-only: done, close, reopen (404 for an unknown thread)
  for (const action of ["done", "close", "reopen"]) {
    assert.equal((await api(baseUrl, `/api/threads/t/${action}`, { method: "POST", token: TOKENS.lead })).status, 403);
    assert.equal((await api(baseUrl, `/api/threads/nope/${action}`, { method: "POST", token: TOKENS.human })).status, 404);
  }
  const doneRes = await api(baseUrl, "/api/threads/t/done", { method: "POST", token: TOKENS.human });
  assert.equal(doneRes.status, 200);
  assert.equal(doneRes.json.status, "done");
  // /done on a non-open thread (already done or closed) returns 409.
  assert.equal((await api(baseUrl, "/api/threads/t/done", { method: "POST", token: TOKENS.human })).status, 409);
  const reopenedFromDone = await api(baseUrl, "/api/threads/t/reopen", { method: "POST", token: TOKENS.human });
  assert.equal(reopenedFromDone.status, 200);
  assert.equal(reopenedFromDone.json.status, "open");
  assert.equal((await api(baseUrl, "/api/threads/t/done", { method: "POST", token: TOKENS.human })).status, 200);
  const closed = await api(baseUrl, "/api/threads/t/close", { method: "POST", token: TOKENS.human });
  assert.equal(closed.status, 200);
  assert.equal(closed.json.status, "closed");
  assert.equal((await api(baseUrl, "/api/threads/t/done", { method: "POST", token: TOKENS.human })).status, 409);
  const reopened = await api(baseUrl, "/api/threads/t/reopen", { method: "POST", token: TOKENS.human });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.json.status, "open");

  // Compactor or human: summary
  const summaryBody = { summary: "compacted", through_id: post.id };
  assert.equal(
    (await api(baseUrl, "/api/threads/t/summary", { method: "POST", token: TOKENS.lead, body: summaryBody })).status,
    403
  );
  assert.equal(
    (await api(baseUrl, "/api/threads/t/summary", { method: "POST", token: TOKENS.compactor, body: summaryBody })).status,
    200
  );

  // Coordinator or human: floor
  const floorBody = { agents: [WORKER], focus: "review" };
  assert.equal(
    (await api(baseUrl, "/api/threads/t/floor", { method: "POST", token: TOKENS.lead, body: floorBody })).status,
    403
  );
  assert.equal(
    (await api(baseUrl, "/api/threads/t/floor", { method: "POST", token: TOKENS.coordinator, body: floorBody })).status,
    200
  );

  // Brief owner or human: DELETE /api/briefs/:agentId
  board.upsertBrief({
    threadId: "t",
    agentId: LEAD,
    worktree: "/tmp/wt",
    owns: ["a.ts"],
    mustNotTouch: [],
    doneWhen: "tests pass",
  });
  assert.equal(
    (await api(baseUrl, `/api/briefs/${LEAD}`, { method: "DELETE", token: TOKENS.reviewer })).status,
    403
  );
  assert.equal(
    (await api(baseUrl, `/api/briefs/${LEAD}`, { method: "DELETE", token: TOKENS.lead })).status,
    200
  );
});

test("halt middleware: blocks non-human HTTP and MCP with 503 while /api/meta and human stay reachable", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "halt" });

  assert.equal((await api(baseUrl, "/api/halt", { method: "POST", token: TOKENS.human })).status, 200);

  // /api/meta stays reachable for everyone while halted
  const meta = await api(baseUrl, "/api/meta", { token: TOKENS.lead });
  assert.equal(meta.status, 200);
  assert.equal(meta.json.halted, true);

  // Non-human HTTP & MCP are blocked with 503
  const listRes = await api(baseUrl, "/api/threads", { token: TOKENS.lead });
  assert.equal(listRes.status, 503);
  assert.equal(listRes.json.error, "Board halted");

  const postRes = await api(baseUrl, "/api/posts", {
    method: "POST",
    token: TOKENS.lead,
    body: { thread_id: "t", stance: "propose", body: "blocked" },
  });
  assert.equal(postRes.status, 503);

  const mcpRes = await mcpCall(baseUrl, TOKENS.lead, "board_list_threads", {});
  assert.equal(mcpRes.status, 503);

  // Human traffic is never blocked
  assert.equal((await api(baseUrl, "/api/threads", { token: TOKENS.human })).status, 200);
  const humanPost = await api(baseUrl, "/api/posts", {
    method: "POST",
    token: TOKENS.human,
    body: { thread_id: "t", stance: "question", body: "still works" },
  });
  assert.equal(humanPost.status, 201);

  // Resume restores non-human access
  assert.equal((await api(baseUrl, "/api/resume", { method: "POST", token: TOKENS.human })).status, 200);
  assert.equal((await api(baseUrl, "/api/threads", { token: TOKENS.lead })).status, 200);
});

test("MCP endpoint: enforces auth and stamps authenticated agentId on board_post and board_read", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "mcp" });

  const unauth = await mcpCall(baseUrl, undefined, "board_list_threads", {});
  assert.equal(unauth.status, 401);

  const posted = await mcpCall(baseUrl, TOKENS.lead, "board_post", {
    thread_id: "t",
    stance: "propose",
    body: "[plan] hello over mcp",
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.payload.post.author_id, LEAD);

  const read = await mcpCall(baseUrl, TOKENS.reviewer, "board_read", { thread_id: "t" });
  assert.equal(read.status, 200);
  assert.equal(read.payload.you, REVIEWER);
  assert.deepEqual(
    read.payload.posts.map((p: any) => ({ author: p.author_id, body: p.body })),
    [{ author: LEAD, body: "[plan] hello over mcp" }]
  );
});

test("MCP board_read with after_id returns only newer posts, and posts omit unused fields", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "lean" });
  const ids = ["one", "two", "three"].map(
    (body, i) =>
      board.post({ threadId: "t", authorId: i % 2 ? REVIEWER : LEAD, stance: "propose", body }).post.id
  );

  const full = await mcpCall(baseUrl, TOKENS.reviewer, "board_read", { thread_id: "t" });
  assert.deepEqual(
    full.payload.posts.map((p: any) => p.body),
    ["one", "two", "three"]
  );
  assert.deepEqual(Object.keys(full.payload.posts[0]).sort(), [
    "author_id",
    "body",
    "created_at",
    "id",
    "parent_id",
    "stance",
  ]);

  const since = await mcpCall(baseUrl, TOKENS.reviewer, "board_read", { thread_id: "t", after_id: ids[0] });
  assert.deepEqual(
    since.payload.posts.map((p: any) => p.body),
    ["two", "three"]
  );

  const none = await mcpCall(baseUrl, TOKENS.reviewer, "board_read", { thread_id: "t", after_id: ids[2] });
  assert.deepEqual(none.payload.posts, []);
});

test("MCP board_post replies without echoing the body", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "lean" });

  const posted = await mcpCall(baseUrl, TOKENS.lead, "board_post", {
    thread_id: "t",
    stance: "propose",
    body: "[plan] a long body the agent already has",
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.payload.post.body, undefined);
  assert.equal(typeof posted.payload.post.id, "number");
  assert.equal(posted.payload.redacted, false);
  assert.deepEqual(posted.payload.bypassAssigned, []);
});

test("MCP board_wait posts keep thread_id but omit token and cost fields", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "lean" });
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "@antigravity look" });

  const waited = await mcpCall(baseUrl, TOKENS.reviewer, "board_wait", { after_id: 0, timeout_ms: 10 });
  assert.equal(waited.payload.length, 1);
  assert.deepEqual(Object.keys(waited.payload[0]).sort(), [
    "author_id",
    "body",
    "created_at",
    "id",
    "parent_id",
    "stance",
    "thread_id",
  ]);
});

/** Creates a git repo with one commit on main. @returns its real path */
function makeGitRepo(): string {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-srv-"))), "srv-repo");
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "README.md"), "x\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return dir;
}

test("projects API: every /api/projects and /api/fs route is human-only", async (t) => {
  const { baseUrl } = await startServer(t);
  const routes: Array<[string, string]> = [
    ["GET", "/api/projects"],
    ["POST", "/api/projects"],
    ["PATCH", "/api/projects/agent-board"],
    ["DELETE", "/api/projects/x"],
    ["GET", "/api/projects/agent-board/status"],
    ["POST", "/api/projects/agent-board/setup"],
    ["GET", "/api/fs/inspect?path=/tmp"],
    ["POST", "/api/fs/pick-folder"],
    ["GET", "/api/fs/list?dir=/tmp"],
  ];
  for (const [method, path] of routes) {
    const res = await api(baseUrl, path, { method, token: TOKENS.lead, body: method === "GET" ? undefined : {} });
    assert.equal(res.status, 403, `${method} ${path}`);
  }
});

test("projects API: create, read, patch, delete; repo files untouched without setup", async (t) => {
  const { baseUrl } = await startServer(t);
  const repo = makeGitRepo();

  const created = await api(baseUrl, "/api/projects", {
    method: "POST",
    token: TOKENS.owner,
    body: { id: "srv", name: "Srv", repo_path: repo, base_branch: "main", high_risk_files: ["src/auth/"] },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.project.id, "srv");
  assert.equal(created.json.general_thread_id, "srv-general");
  assert.equal(created.json.setup, null);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }), "");

  const dup = await api(baseUrl, "/api/projects", {
    method: "POST",
    token: TOKENS.owner,
    body: { id: "srv2", name: "x", repo_path: repo },
  });
  assert.equal(dup.status, 409);

  const list = await api(baseUrl, "/api/projects", { token: TOKENS.human });
  assert.deepEqual(list.json.map((p: any) => p.id), ["agent-board", "srv"]);

  const patched = await api(baseUrl, "/api/projects/srv", {
    method: "PATCH",
    token: TOKENS.owner,
    body: { base_branch: "develop" },
  });
  assert.equal(patched.json.base_branch, "develop");

  const threads = await api(baseUrl, "/api/threads?project_id=srv", { token: TOKENS.human });
  assert.deepEqual(threads.json.map((x: any) => x.id), ["srv-general"]);

  const status = await api(baseUrl, "/api/projects/srv/status", { token: TOKENS.human });
  assert.equal(status.json.isGitRepo, true);
  assert.equal(status.json.guard, "missing");

  assert.equal((await api(baseUrl, "/api/projects/agent-board", { method: "DELETE", token: TOKENS.owner })).status, 400);
  assert.equal((await api(baseUrl, "/api/projects/srv", { method: "DELETE", token: TOKENS.owner })).status, 200);
  assert.equal((await api(baseUrl, "/api/threads/srv-general", { token: TOKENS.human })).status, 404);
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "x\n");
});

test("projects API: POST /api/threads takes project_id; unknown project is a 400", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createProject({ id: "p", name: "P", repoPath: makeGitRepo() });
  const ok = await api(baseUrl, "/api/threads", {
    method: "POST",
    token: TOKENS.human,
    body: { id: "pt", topic: "x", project_id: "p" },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.project_id, "p");
  const bad = await api(baseUrl, "/api/threads", {
    method: "POST",
    token: TOKENS.human,
    body: { id: "qt", topic: "x", project_id: "nope" },
  });
  assert.equal(bad.status, 400);
});

test("fs API: inspect reports a repo with a suggested free id; list shows folders", async (t) => {
  const { baseUrl, board } = await startServer(t);
  const repo = makeGitRepo();
  board.createProject({ id: "srv-repo", name: "x", repoPath: makeGitRepo() });
  const inspect = await api(baseUrl, `/api/fs/inspect?path=${encodeURIComponent(repo)}`, { token: TOKENS.human });
  assert.equal(inspect.json.isGitRepo, true);
  assert.equal(inspect.json.suggestedId, "srv-repo-2");
  assert.equal(inspect.json.registeredAs, null);

  const list = await api(baseUrl, `/api/fs/list?dir=${encodeURIComponent(join(repo, ".."))}`, { token: TOKENS.human });
  assert.deepEqual(list.json.entries.map((e: any) => [e.name, e.isGitRepo]), [["srv-repo", true]]);
});

test("meta reports platform and stable_port", async (t) => {
  const { baseUrl } = await startServer(t);
  const meta = await api(baseUrl, "/api/meta", { token: TOKENS.human });
  assert.equal(meta.json.platform, process.platform);
  assert.equal(typeof meta.json.stable_port, "number");
});

test("meta reports sandbox only for a board started with a non-blank AGENT_BOARD_CONFIG", async (t) => {
  const plain = await startServer(t);
  assert.equal((await api(plain.baseUrl, "/api/meta", { token: TOKENS.human })).json.sandbox, false);
  const sandbox = await startServer(t, { ...TEST_CFG, sandbox: true });
  assert.equal((await api(sandbox.baseUrl, "/api/meta", { token: TOKENS.human })).json.sandbox, true);

  assert.equal(isSandboxEnv({ AGENT_BOARD_CONFIG: "/tmp/sandbox/agents.json" }), true);
  assert.equal(isSandboxEnv({ AGENT_BOARD_CONFIG: "  " }), false, "blank override is not a sandbox");
  assert.equal(isSandboxEnv({ AGENT_BOARD_CONFIG: "" }), false);
  assert.equal(isSandboxEnv({}), false);
});

test("MCP: board_list_projects lists projects; board_read includes the project", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createProject({ id: "p", name: "P", repoPath: makeGitRepo() });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });

  const projects = (await mcpCall(baseUrl, TOKENS.lead, "board_list_projects", {})).payload;
  assert.deepEqual(projects.map((p: any) => p.id), ["agent-board", "p"]);
  const read = (await mcpCall(baseUrl, TOKENS.lead, "board_read", { thread_id: "pt" })).payload;
  assert.equal(read.project.id, "p");
  assert.equal(read.project.base_branch, "main");

  const threads = (await mcpCall(baseUrl, TOKENS.lead, "board_list_threads", { project_id: "p" })).payload;
  assert.deepEqual(threads.map((x: any) => x.id).sort(), ["p-general", "pt"]);
});

test("claims API: release scoped by project_id leaves another project's claim", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createProject({ id: "a", name: "A", repoPath: makeGitRepo() });
  board.createProject({ id: "b", name: "B", repoPath: makeGitRepo() });
  board.createThread({ id: "ta", topic: "x", projectId: "a" });
  board.createThread({ id: "tb", topic: "x", projectId: "b" });
  board.claimPath("x.ts", LEAD, "ta");
  board.claimPath("x.ts", LEAD, "tb");

  await api(baseUrl, "/api/claims?path=x.ts&project_id=a", { method: "DELETE", token: TOKENS.lead });
  const left = await api(baseUrl, "/api/claims", { token: TOKENS.lead });
  assert.deepEqual(left.json.map((c: any) => c.project_id), ["b"]);
  const scoped = await api(baseUrl, "/api/claims?project_id=b", { token: TOKENS.lead });
  assert.equal(scoped.json.length, 1);
});

test("owner gate: humanToken gets 403 owner_required on project changes; owner token succeeds; GET stays open", async (t) => {
  const { baseUrl } = await startServer(t);
  const repo = makeGitRepo();
  const mutations: Array<[string, string, unknown]> = [
    ["POST", "/api/projects", { id: "srv", name: "Srv", repo_path: repo }],
    ["PATCH", "/api/projects/agent-board", { high_risk_files: [] }],
    ["DELETE", "/api/projects/agent-board", undefined],
    ["POST", "/api/projects/agent-board/setup", {}],
  ];
  for (const [method, path, body] of mutations) {
    const res = await api(baseUrl, path, { method, token: TOKENS.human, body });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.json.owner_required, true, `${method} ${path}`);
  }
  assert.equal((await api(baseUrl, "/api/projects", { token: TOKENS.human })).status, 200);
  assert.equal((await api(baseUrl, "/api/projects/agent-board/status", { token: TOKENS.human })).status, 200);

  const patched = await api(baseUrl, "/api/projects/agent-board", {
    method: "PATCH",
    token: TOKENS.owner,
    body: { high_risk_files: ["server.ts"] },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.deepEqual(patched.json.high_risk_files, ["server.ts"]);
});

test("owner gate: a human post led by [approved] needs the owner token over REST, in any case", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "gate" });
  const bodies = ["[approved] plan #1", "[APPROVED] plan #1", "  [Approved]  plan  #1 @claude-code"];
  for (const body of bodies) {
    const res = await api(baseUrl, "/api/posts", {
      method: "POST",
      token: TOKENS.human,
      body: { thread_id: "t", stance: "support", body },
    });
    assert.equal(res.status, 403, body);
    assert.equal(res.json.owner_required, true, body);
  }
  // Only the leading tag approves (check.ts reads it the same way), so describing the flow needs no owner token.
  for (const body of ["[cleaned] removed worktree", "[progress] halfway", "[hold] wait", "ok then [Approved] plan #1 @claude-code"]) {
    const res = await api(baseUrl, "/api/posts", {
      method: "POST",
      token: TOKENS.human,
      body: { thread_id: "t", stance: "question", body },
    });
    assert.equal(res.status, 201, body);
  }
  const prose = await api(baseUrl, "/api/posts", {
    method: "POST",
    token: TOKENS.lead,
    body: { thread_id: "t", stance: "question", body: "waiting for [approved] plan #1 from human" },
  });
  assert.equal(prose.status, 201, "a coder's own post may mention [approved]");

  const owner = await api(baseUrl, "/api/posts", {
    method: "POST",
    token: TOKENS.owner,
    body: { thread_id: "t", stance: "support", body: "[approved] plan #1" },
  });
  assert.equal(owner.status, 201, owner.text);
  const read = await api(baseUrl, "/api/threads/t", { token: TOKENS.human });
  const approvals = read.json.posts.filter((p: any) => /^\s*\[approved\]/i.test(p.body) && p.author_id === "human");
  assert.equal(approvals.length, 1, "only the owner's approval landed, stamped as human");
});

test("a coder cannot post a leading [approved] over REST or MCP, and is not asked for the owner token", async (t) => {
  const { baseUrl, board, raw } = await startServer(t);
  board.createThread({ id: "t", topic: "gate" });
  const rest = await api(baseUrl, "/api/posts", {
    method: "POST",
    token: TOKENS.lead,
    body: { thread_id: "t", stance: "synthesize", body: "[approved] plan #1" },
  });
  assert.equal(rest.status, 403, rest.text);
  assert.equal(rest.json.owner_required, undefined);
  assert.match(rest.json.error, /only the owner/i);

  const mcp = await mcpCall(baseUrl, TOKENS.lead, "board_post", { thread_id: "t", stance: "support", body: " [APPROVED] plan #1" });
  assert.match(mcp.payload.error, /only the owner/i, mcp.text);
  assert.equal(mcp.payload.owner_required, undefined);

  const prose = await mcpCall(baseUrl, TOKENS.lead, "board_post", { thread_id: "t", stance: "question", body: "waiting for [approved] plan #1" });
  assert.equal(prose.payload.post.author_id, "claude-code", prose.text);
  assert.deepEqual(postsOf(raw, "t").map((p) => p.body), ["waiting for [approved] plan #1"]);
});

test("owner gate: MCP board_post with humanToken cannot approve; owner token can", async (t) => {
  const { baseUrl, board, raw } = await startServer(t);
  board.createThread({ id: "t", topic: "gate" });
  const denied = await mcpCall(baseUrl, TOKENS.human, "board_post", {
    thread_id: "t",
    stance: "support",
    body: "[approved] plan #1",
  });
  assert.equal(denied.payload.owner_required, true, denied.text);
  assert.match(denied.payload.error, /owner token/i);
  const ok = await mcpCall(baseUrl, TOKENS.owner, "board_post", { thread_id: "t", stance: "support", body: "[approved] plan #1" });
  assert.equal(ok.payload.post.author_id, "human");
  const humanPosts = postsOf(raw, "t").filter((p) => p.author_id === "human");
  assert.deepEqual(humanPosts.map((p) => p.body), ["[approved] plan #1"]);
});

test("owner gate: with no owner hash configured, approvals and project changes fail closed", async (t) => {
  const { baseUrl, board } = await startServer(t, { ...TEST_CFG, ownerTokenHash: null });
  board.createThread({ id: "t", topic: "gate" });
  const post = await api(baseUrl, "/api/posts", {
    method: "POST",
    token: TOKENS.human,
    body: { thread_id: "t", stance: "support", body: "[approved] plan #1" },
  });
  assert.equal(post.status, 403);
  assert.match(post.json.error, /owner-token init/);
  const patch = await api(baseUrl, "/api/projects/agent-board", { method: "PATCH", token: TOKENS.human, body: { high_risk_files: [] } });
  assert.equal(patch.status, 403);
  assert.equal((await api(baseUrl, "/api/posts", { method: "POST", token: TOKENS.owner, body: { thread_id: "t", stance: "support", body: "x" } })).status, 401);
});

test("owner gate: wrong or truncated owner token is a 401", async (t) => {
  const { baseUrl } = await startServer(t);
  for (const token of ["tok-owneR", "tok-own", `${TOKENS.owner}x`]) {
    assert.equal((await api(baseUrl, "/api/meta", { token })).status, 401, token);
  }
  assert.equal((await api(baseUrl, "/api/meta", { token: TOKENS.owner })).status, 200);
});

test("auth: Object.prototype member names are not tokens on REST, SSE, or MCP", async (t) => {
  const { baseUrl } = await startServer(t);
  for (const token of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    assert.equal((await api(baseUrl, "/api/threads", { token })).status, 401, token);
    assert.equal((await api(baseUrl, "/api/meta", { token })).status, 401, token);
    const created = await api(baseUrl, "/api/threads", { method: "POST", token, body: { id: "proto-thread", topic: "x" } });
    assert.equal(created.status, 401, token);
    assert.equal((await api(baseUrl, `/api/stream?token=${token}`)).status, 401, token);
    assert.equal((await mcpCall(baseUrl, token, "board_list_projects", {})).status, 401, token);
  }
});

/**
 * Sends a raw HTTP request with an exact Host header (or none), which fetch() cannot do.
 * @param host - the Host header to send; undefined sends no Host header at all
 * @returns the response status
 */
function rawStatus(
  baseUrl: string,
  path: string,
  host: string | undefined,
  opts: { method?: string; token?: string; body?: string } = {}
): Promise<number> {
  const { port } = new URL(baseUrl);
  const headers: Record<string, string> = {};
  if (host !== undefined) headers.Host = host;
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers.Accept = "application/json, text/event-stream";
  }
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers, setHost: false },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

test("host check: loopback Host headers pass, foreign and look-alike hosts get 403 on every route", async (t) => {
  const { baseUrl } = await startServer(t);
  const { port } = new URL(baseUrl);
  const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "LOCALHOST", "localhost"]) {
    assert.equal(await rawStatus(baseUrl, "/api/meta", host, { token: TOKENS.human }), 200, host);
  }
  assert.equal(await rawStatus(baseUrl, "/", `localhost:${port}`), 200);

  const foreign = [
    "evil.example",
    `evil.example:${port}`,
    "localhost.evil.example",
    "127.0.0.1.evil.example",
    `localhost:${port}.evil.example`,
    "",
  ];
  for (const host of foreign) {
    const label = String(host);
    assert.equal(await rawStatus(baseUrl, "/", host), 403, `GET / with ${label}`);
    assert.equal(await rawStatus(baseUrl, "/api/meta", host, { token: TOKENS.human }), 403, `meta with ${label}`);
    assert.equal(
      await rawStatus(baseUrl, "/mcp", host, { method: "POST", token: TOKENS.lead, body: mcpBody }),
      403,
      `mcp with ${label}`
    );
  }

  // Node's HTTP server answers 400 to an HTTP/1.1 request with no Host before Express runs; refused either way.
  assert.equal(await rawStatus(baseUrl, "/", undefined), 400);
  assert.equal(await rawStatus(baseUrl, "/api/meta", undefined, { token: TOKENS.human }), 400);
});

test("briefs without base_ref take the project's base branch over MCP and REST, and keep a stored one", async (t) => {
  const { baseUrl, board } = await startServer(t);
  const repo = makeGitRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo, baseBranch: "master" });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });

  const mcp = await mcpCall(baseUrl, TOKENS.lead, "board_set_brief", {
    thread_id: "pt",
    worktree: repo,
    owns: [],
    done_when: "d",
  });
  assert.equal(mcp.payload.base_ref, "master", mcp.text);

  const body = { worktree: repo, done_when: "d" };
  const rest = await api(baseUrl, "/api/threads/pt/briefs", { method: "POST", token: TOKENS.reviewer, body });
  assert.equal(rest.status, 201, rest.text);
  assert.equal(rest.json.base_ref, "master");

  board.upsertBrief({ threadId: "pt", agentId: REVIEWER, worktree: repo, baseRef: "feat/x", owns: [], mustNotTouch: [], doneWhen: "d" });
  const again = await api(baseUrl, "/api/threads/pt/briefs", { method: "POST", token: TOKENS.reviewer, body });
  assert.equal(again.json.base_ref, "feat/x");
  const mcpAgain = await mcpCall(baseUrl, TOKENS.lead, "board_set_brief", {
    thread_id: "pt",
    worktree: repo,
    base_ref: "release",
    owns: [],
    done_when: "d",
  });
  assert.equal(mcpAgain.payload.base_ref, "release");
});

test("MCP board_read returns the project's rules, and the hub's team rules on a full read only", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createProject({ id: "p", name: "P", repoPath: makeGitRepo(), rules: "Run pnpm typecheck before review." });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const first = board.post({ threadId: "pt", authorId: "human", stance: "question", body: "kickoff" }).post;
  const template = readFileSync(new URL("../templates/BOARD.md", import.meta.url), "utf8");

  const full = (await mcpCall(baseUrl, TOKENS.lead, "board_read", { thread_id: "pt" })).payload;
  assert.equal(full.project.rules, "Run pnpm typecheck before review.");
  assert.equal(full.team_rules, template);

  const newer = (await mcpCall(baseUrl, TOKENS.lead, "board_read", { thread_id: "pt", after_id: first.id })).payload;
  assert.equal(newer.project.rules, "Run pnpm typecheck before review.");
  assert.equal("team_rules" in newer, false, "polling reads skip the team rules");
});

test("MCP board_read emits team_rules before posts so ## Reviewer stays within 8 KB on long threads", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createProject({ id: "p", name: "P", repoPath: makeGitRepo() });
  board.createThread({ id: "busy", topic: "long thread", projectId: "p" });
  let lastId = 0;
  for (let i = 0; i < 12; i++) {
    lastId = board.post({
      threadId: "busy",
      authorId: i % 2 === 0 ? LEAD : REVIEWER,
      stance: "synthesize",
      body: `post ${i}: ${"x".repeat(3500)}`,
    }).post.id;
  }

  const full = await mcpCall(baseUrl, TOKENS.lead, "board_read", { thread_id: "busy" });
  assert.equal(typeof full.contentText, "string");
  const raw = full.contentText as string;
  const rulesIdx = raw.indexOf('"team_rules"');
  const postsIdx = raw.indexOf('"posts"');
  assert.ok(rulesIdx >= 0 && postsIdx >= 0, "expected both team_rules and posts keys");
  assert.ok(rulesIdx < postsIdx, `expected team_rules (${rulesIdx}) before posts (${postsIdx})`);

  const reviewerIdx = raw.indexOf("## Reviewer");
  assert.ok(reviewerIdx > 0, "expected ## Reviewer in team_rules");
  const bytesBeforeReviewer = Buffer.byteLength(raw.slice(0, reviewerIdx), "utf8");
  assert.ok(
    bytesBeforeReviewer < 8192,
    `expected ## Reviewer within first 8 KB of board_read text, got ${bytesBeforeReviewer} bytes`
  );

  const polling = await mcpCall(baseUrl, TOKENS.lead, "board_read", { thread_id: "busy", after_id: lastId });
  assert.equal("team_rules" in polling.payload, false, "polling reads with after_id must omit team_rules");
});

test("MCP initialize sends the hub's team rules as server instructions", async (t) => {
  const { baseUrl } = await startServer(t);
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${TOKENS.lead}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
  const rpc = JSON.parse(dataLine ?? text);
  assert.match(rpc.result.instructions, /^# Team rules \(via agent-board\)/);
});

test("MCP tools/list sends a real JSON Schema for each tool's arguments", async (t) => {
  const { baseUrl } = await startServer(t);
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${TOKENS.lead}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
  const tools: Array<{ name: string; inputSchema: any }> = JSON.parse(dataLine ?? text).result.tools;
  const byName = new Map(tools.map((tool) => [tool.name, tool.inputSchema]));

  for (const [name, schema] of byName) {
    assert.equal(schema.type, "object", `${name} schema must be an object`);
  }

  // A schema library swap that emits empty or loosened schemas would hand agents broken tool definitions.
  const post = byName.get("board_post");
  assert.deepEqual(Object.keys(post.properties).sort(), ["body", "parent_id", "stance", "thread_id"]);
  assert.deepEqual([...post.required].sort(), ["body", "stance", "thread_id"]);
  assert.deepEqual(post.properties.stance.enum, ["propose", "support", "challenge", "synthesize", "question"]);
  assert.equal(post.properties.body.type, "string");
  assert.equal(post.properties.body.maxLength, 4000);
  assert.equal(post.properties.parent_id.type, "integer");

  const read = byName.get("board_read");
  assert.deepEqual([...read.required], ["thread_id"]);
  assert.equal(read.properties.limit.type, "integer");
  assert.equal(read.properties.limit.default, 12);

  const claim = byName.get("board_claim");
  assert.ok(claim.required.includes("thread_id"), "board_claim must require thread_id");
  assert.ok(Object.keys(claim.properties).length >= 2, "board_claim must describe its arguments");
});

test("projects API: rules need the owner token, are returned, and are capped at 8000 characters", async (t) => {
  const { baseUrl } = await startServer(t);
  const repo = makeGitRepo();

  const created = await api(baseUrl, "/api/projects", {
    method: "POST",
    token: TOKENS.owner,
    body: { id: "srv", name: "Srv", repo_path: repo, rules: "Use pnpm." },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.project.rules, "Use pnpm.");

  const byHuman = await api(baseUrl, "/api/projects/srv", { method: "PATCH", token: TOKENS.human, body: { rules: "x" } });
  assert.equal(byHuman.status, 403);
  assert.equal(byHuman.json.owner_required, true);

  const byOwner = await api(baseUrl, "/api/projects/srv", { method: "PATCH", token: TOKENS.owner, body: { rules: "New rules." } });
  assert.equal(byOwner.status, 200, byOwner.text);
  assert.equal(byOwner.json.rules, "New rules.");
  const listed = await api(baseUrl, "/api/projects", { token: TOKENS.human });
  assert.equal(listed.json.find((p: any) => p.id === "srv").rules, "New rules.");

  const tooLong = "x".repeat(8001);
  const patchLong = await api(baseUrl, "/api/projects/srv", { method: "PATCH", token: TOKENS.owner, body: { rules: tooLong } });
  assert.equal(patchLong.status, 400);
  const postLong = await api(baseUrl, "/api/projects", {
    method: "POST",
    token: TOKENS.owner,
    body: { id: "srv2", name: "x", repo_path: makeGitRepo(), rules: tooLong },
  });
  assert.equal(postLong.status, 400);
});

/** Seeds thread "t" with the lead's brief through the board. */
function seedBrief(board: ReturnType<typeof makeBoard>["board"]) {
  board.createThread({ id: "t", topic: "sha" });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
}

test("board_ready_for_verify: verifier lease only when a verifier bot is configured and running", async (t) => {
  const noBot = await startServer(t, { ...TEST_CFG, verifier: undefined });
  seedBrief(noBot.board);
  await mcpCall(noBot.baseUrl, TOKENS.lead, "board_ready_for_verify", { thread_id: "t" });
  assert.deepEqual(noBot.board.getActiveLeases("t"), [], "no verifier configured");

  const quiet = await startServer(t);
  seedBrief(quiet.board);
  await mcpCall(quiet.baseUrl, TOKENS.lead, "board_ready_for_verify", { thread_id: "t" });
  assert.deepEqual(quiet.board.getActiveLeases("t"), [], "verifier configured but never seen");

  const live = await startServer(t);
  seedBrief(live.board);
  await api(live.baseUrl, "/api/meta", { token: TOKENS.verifier });
  await mcpCall(live.baseUrl, TOKENS.lead, "board_ready_for_verify", { thread_id: "t" });
  assert.deepEqual(live.board.getActiveLeases("t").map((l) => l.agent_id), ["verifier"]);
});

test("REST brief status: lease follows the verifier bot, and a bad sha is a 400", async (t) => {
  const quiet = await startServer(t);
  seedBrief(quiet.board);
  const ready = await api(quiet.baseUrl, `/api/threads/t/briefs/${LEAD}/status`, {
    method: "POST",
    token: TOKENS.lead,
    body: { status: "ready_for_verify" },
  });
  assert.equal(ready.status, 200, ready.text);
  assert.deepEqual(quiet.board.getActiveLeases("t"), []);

  const bad = await api(quiet.baseUrl, `/api/threads/t/briefs/${LEAD}/status`, {
    method: "POST",
    token: TOKENS.verifier,
    body: { status: "verified", sha: "not-a-sha" },
  });
  assert.equal(bad.status, 400, bad.text);

  const good = await api(quiet.baseUrl, `/api/threads/t/briefs/${LEAD}/status`, {
    method: "POST",
    token: TOKENS.verifier,
    body: { status: "verified", sha: "abc1234" },
  });
  assert.equal(good.status, 200, good.text);
  assert.equal(good.json.reviewed_sha, "abc1234");
});

test("board_review: verified needs a sha, which the brief records", async (t) => {
  const { baseUrl, board } = await startServer(t);
  seedBrief(board);

  const noSha = await mcpCall(baseUrl, TOKENS.reviewer, "board_review", {
    thread_id: "t",
    lead_id: LEAD,
    verdict: "verified",
  });
  assert.match(noSha.payload.error, /needs the sha/, noSha.text);
  assert.equal(board.listBriefs("t")[0].status, "active");

  const withSha = await mcpCall(baseUrl, TOKENS.reviewer, "board_review", {
    thread_id: "t",
    lead_id: LEAD,
    verdict: "verified",
    sha: "abc1234",
  });
  assert.equal(withSha.payload.status, "verified", withSha.text);
  assert.equal(withSha.payload.reviewed_sha, "abc1234");

  const cr = await mcpCall(baseUrl, TOKENS.reviewer, "board_review", {
    thread_id: "t",
    lead_id: LEAD,
    verdict: "changes_requested",
  });
  assert.equal(cr.payload.status, "changes_requested", cr.text);
  assert.equal(cr.payload.reviewed_sha, null);
});

test("POST /api/posts/:id/hide is owner-only and persists hidden_at", async (t) => {
  const { baseUrl, board } = await startServer(t);
  board.createThread({ id: "t", topic: "hide" });
  const { post } = board.post({ threadId: "t", authorId: "human", stance: "question", body: "old note" });

  // Coder token and shared humanToken are rejected with owner_required: true.
  for (const tok of [TOKENS.lead, TOKENS.human]) {
    const denied = await api(baseUrl, `/api/posts/${post.id}/hide`, {
      method: "POST",
      token: tok,
      body: { hidden: true },
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.owner_required, true);
  }

  // Owner token hides the post and GET /api/threads/:id reflects hidden_at.
  const hideRes = await api(baseUrl, `/api/posts/${post.id}/hide`, {
    method: "POST",
    token: TOKENS.owner,
    body: { hidden: true },
  });
  assert.equal(hideRes.status, 200, hideRes.text);
  assert.equal(hideRes.json.hidden, true);
  assert.equal(typeof hideRes.json.hidden_at, "number");

  const threadHidden = await api(baseUrl, "/api/threads/t", { token: TOKENS.human });
  assert.equal(threadHidden.json.posts[0].hidden_at, hideRes.json.hidden_at);

  // Owner token unhides the post.
  const unhideRes = await api(baseUrl, `/api/posts/${post.id}/hide`, {
    method: "POST",
    token: TOKENS.owner,
    body: { hidden: false },
  });
  assert.equal(unhideRes.status, 200, unhideRes.text);
  assert.equal(unhideRes.json.hidden, false);
  assert.equal(unhideRes.json.hidden_at, null);

  // Invalid id / body / missing post return 400 / 404.
  const badBody = await api(baseUrl, `/api/posts/${post.id}/hide`, {
    method: "POST",
    token: TOKENS.owner,
    body: { hidden: "yes" },
  });
  assert.equal(badBody.status, 400);

  const missing = await api(baseUrl, "/api/posts/999999/hide", {
    method: "POST",
    token: TOKENS.owner,
    body: { hidden: true },
  });
  assert.equal(missing.status, 404);
});
