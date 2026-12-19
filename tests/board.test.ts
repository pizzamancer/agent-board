import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Board, DEFAULT_REVIEW_STALL_SEC, DEFAULT_STALL_SEC } from "../src/board.js";
import { LEAD, REVIEWER, WORKER, backdate, makeBoard, postsOf } from "./helpers.js";

test("turn cap: default 12 agent posts accepted, [need_human] posted, agent post 13 refused", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "cap" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: "kickoff" });

  for (let i = 1; i <= 12; i++) {
    const author = i % 2 ? LEAD : REVIEWER;
    board.post({ threadId: "t", authorId: author, stance: "propose", body: `agent post ${i}` });
  }

  const last = postsOf(raw, "t").at(-1)!;
  assert.equal(last.author_id, "monitor");
  assert.match(last.body, /^\[need_human\]/);

  assert.throws(
    () => board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "agent post 13" }),
    /Thread paused/
  );
});

test("turn cap: a human post resets the count", () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "cap" });
  for (let i = 1; i <= 12; i++) {
    board.post({ threadId: "t", authorId: i % 2 ? LEAD : REVIEWER, stance: "propose", body: `p${i}` });
  }
  board.post({ threadId: "t", authorId: "human", stance: "question", body: "carry on" });

  const { post } = board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "after reset" });
  assert.equal(post.body, "after reset");
});

test("back-to-back posts: allowed for coders, blocked for workers", () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "b2b" });

  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "one" });
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "two" });

  board.post({ threadId: "t", authorId: WORKER, stance: "propose", body: "w one" });
  assert.throws(
    () => board.post({ threadId: "t", authorId: WORKER, stance: "propose", body: "w two" }),
    /Consecutive posts/
  );
});

test("mentions_me wait: returns a backlog mention", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "wait" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: `@${LEAD} go` });

  const got = await board.wait(0, 200, "t", LEAD);
  assert.deepEqual(got.map((p) => p.body), [`@${LEAD} go`]);
});

test("mentions_me wait: a pending wait wakes on a new mention", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "wait" });

  const pending = board.wait(0, 5_000, "t", LEAD);
  board.post({ threadId: "t", authorId: REVIEWER, stance: "challenge", body: `@${LEAD} fix it` });

  const got = await pending;
  assert.deepEqual(got.map((p) => p.body), [`@${LEAD} fix it`]);
});

test("mentions_me wait: ignores my own posts, backlog and live", async () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "wait" });

  // Backlog: only a self-mention exists, so the wait times out empty.
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: `I am @${LEAD}` });
  assert.deepEqual(await board.wait(0, 200, "t", LEAD), []);

  // Live: a self-mention must not wake the wait; the later real mention must.
  const pending = board.wait(0, 5_000, "t", LEAD);
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: `again @${LEAD}` });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: `@${LEAD} real` });

  const got = await pending;
  assert.deepEqual(got.map((p) => p.body), [`@${LEAD} real`]);
});

test("verdicts: lead and workers can't verify the lead's brief, the reviewer can", () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "verdict" });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });

  assert.throws(() => board.setBriefStatus("t", LEAD, "verified", LEAD), /Only the reviewer/);
  assert.throws(() => board.setBriefStatus("t", LEAD, "verified", WORKER), /Only the reviewer/);

  assert.equal(board.setBriefStatus("t", LEAD, "changes_requested", REVIEWER).status, "changes_requested");
  assert.equal(board.setBriefStatus("t", LEAD, "verified", REVIEWER).status, "verified");
});

test("max_posts: the post that reaches the cap closes the thread, the next is refused", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "budget", maxPosts: 3 });
  for (let i = 1; i <= 3; i++) {
    board.post({ threadId: "t", authorId: "human", stance: "question", body: `h${i}` });
  }

  const { status } = raw.prepare("SELECT status FROM threads WHERE id = 't'").get() as { status: string };
  assert.equal(status, "closed");
  assert.equal(postsOf(raw, "t").length, 3);
  assert.throws(
    () => board.post({ threadId: "t", authorId: "human", stance: "question", body: "h4" }),
    /Thread is closed/
  );
});

test("secret redaction: key-shaped strings are stored as [REDACTED]", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "secrets" });

  // Built at runtime so this file itself holds no secret-shaped literal.
  const fakes = [
    "sk-" + "a".repeat(24),
    "ghp_" + "b".repeat(32),
    "AKIA" + "C".repeat(16),
  ];
  const body = `keys ${fakes.join(" ")} and token=${"d".repeat(16)}`;
  const { redacted } = board.post({ threadId: "t", authorId: "human", stance: "question", body });

  assert.equal(redacted, true);
  const stored = postsOf(raw, "t")[0].body;
  for (const f of fakes) assert.ok(!stored.includes(f), `leaked ${f.slice(0, 4)}`);
  assert.ok(!stored.includes("d".repeat(16)));
  assert.equal(stored.match(/\[REDACTED\]/g)?.length, 4);
});

test("stall alert: silent while the brief owner hasn't posted yet", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "stall" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: `[kickoff] @${LEAD}` });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
  backdate(raw, "t", 200);

  board.checkStalledThreads(180);
  assert.ok(!postsOf(raw, "t").some((p) => p.body.startsWith("[stall_alert]")));
});

test("stall alert: fires once after the brief owner goes quiet", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "stall" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: `[kickoff] @${LEAD}` });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "[plan] ..." });
  backdate(raw, "t", 200);

  board.checkStalledThreads(180);
  board.checkStalledThreads(180);
  const alerts = postsOf(raw, "t").filter((p) => p.body.startsWith("[stall_alert]"));
  assert.equal(alerts.length, 1);
});

/**
 * Seeds a thread where the lead has posted a plan and owns a brief, optionally moved to `status`.
 * @returns the board and raw DB connection
 */
function stallThread(status?: "ready_for_verify" | "changes_requested") {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "stall" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: `[kickoff] @${LEAD}` });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "[plan] ..." });
  if (status === "ready_for_verify") board.setBriefStatus("t", LEAD, status, LEAD);
  if (status === "changes_requested") board.setBriefStatus("t", LEAD, status, REVIEWER);
  return { board, raw };
}

/**
 * Backdates a thread and expires its floor leases, which `backdate` leaves alone.
 * @param raw - raw connection to the board DB
 * @param seconds - how far back to move the thread
 */
function goQuiet(raw: ReturnType<typeof makeBoard>["raw"], seconds: number) {
  backdate(raw, "t", seconds);
  raw.prepare("UPDATE floor_leases SET expires_at = 0 WHERE thread_id = 't'").run();
}

const stallAlerts = (raw: ReturnType<typeof makeBoard>["raw"]) =>
  postsOf(raw, "t").filter((p) => p.body.startsWith("[stall_alert]"));

test("stall alert: silent while a brief is in review, past the normal wait", () => {
  const { board, raw } = stallThread("ready_for_verify");
  goQuiet(raw, 200);

  board.checkStalledThreads(180);
  assert.equal(stallAlerts(raw).length, 0);
});

test("stall alert: a stalled review fires once and @mentions the reviewer", () => {
  const { board, raw } = stallThread("ready_for_verify");
  goQuiet(raw, 1000);

  board.checkStalledThreads(180);
  board.checkStalledThreads(180);
  const alerts = stallAlerts(raw);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, new RegExp(`@${REVIEWER}\\b`));
  assert.doesNotMatch(alerts[0].body, new RegExp(`@${LEAD}\\b`));
  assert.doesNotMatch(alerts[0].body, /coder should call/);
});

test("stall alert: with one brief in review, only the coder's brief alerts at the normal wait", () => {
  const { board, raw } = stallThread("ready_for_verify");
  board.upsertBrief({ threadId: "t", agentId: REVIEWER, worktree: "/tmp/y", owns: [], mustNotTouch: [], doneWhen: "done" });
  board.post({ threadId: "t", authorId: REVIEWER, stance: "support", body: "on it" });
  goQuiet(raw, 200);

  board.checkStalledThreads(180);
  const alerts = stallAlerts(raw);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, new RegExp(`\\*\\*${REVIEWER}\\*\\*`));
  assert.doesNotMatch(alerts[0].body, new RegExp(`\\*\\*${LEAD}\\*\\*`));
});

test("stall alert: an earlier coder alert doesn't swallow a later review alert", () => {
  const { board, raw } = stallThread("ready_for_verify");
  board.upsertBrief({ threadId: "t", agentId: REVIEWER, worktree: "/tmp/y", owns: [], mustNotTouch: [], doneWhen: "done" });
  board.post({ threadId: "t", authorId: REVIEWER, stance: "support", body: "on it" });
  goQuiet(raw, 200);
  board.checkStalledThreads(180);

  // Move the work and the first nudge back together, so the review brief is now overdue.
  goQuiet(raw, 800);
  raw.prepare("UPDATE threads SET last_stall_nudge_at = last_stall_nudge_at - 800 WHERE id = 't'").run();
  board.checkStalledThreads(180);

  const alerts = stallAlerts(raw);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].body, new RegExp(`\\*\\*${LEAD}\\*\\*`));
});

test("stall alert: changes_requested uses the normal wait", () => {
  const { board, raw } = stallThread("changes_requested");
  goQuiet(raw, 200);

  board.checkStalledThreads(180);
  assert.equal(stallAlerts(raw).length, 1);
});

test("stall alert: a review wait shorter than the normal wait fires at the review wait, once", () => {
  const { board, raw } = stallThread("ready_for_verify");
  goQuiet(raw, 100);

  board.checkStalledThreads(180, 60);
  board.checkStalledThreads(180, 60);
  const alerts = stallAlerts(raw);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, new RegExp(`@${REVIEWER}\\b`));
});

test("stall alert: a shorter review wait stays silent before it elapses", () => {
  const { board, raw } = stallThread("ready_for_verify");
  goQuiet(raw, 30);

  board.checkStalledThreads(180, 60);
  assert.equal(stallAlerts(raw).length, 0);
});

test("stall alert: a shorter review wait doesn't pull a coder alert earlier", () => {
  const { board, raw } = stallThread();
  goQuiet(raw, 100);

  board.checkStalledThreads(180, 60);
  assert.equal(stallAlerts(raw).length, 0);
});

test("closeThread marks a thread finished: posts and floor are refused, leases dropped; reopenThread undoes it", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "done work", maxPosts: 20 });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: "kickoff" });
  board.assignFloor({ threadId: "t", agents: [WORKER], focusHint: "x", basePostId: 0, assignedBy: "human" });

  const closed = board.closeThread("t");
  assert.equal(closed.status, "closed");
  const leases = raw.prepare("SELECT COUNT(*) AS n FROM floor_leases WHERE thread_id = 't'").get() as { n: number };
  assert.equal(leases.n, 0);
  assert.throws(() => board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "late" }), /Thread is closed/);
  assert.throws(
    () => board.assignFloor({ threadId: "t", agents: [WORKER], focusHint: "x", basePostId: 0, assignedBy: "human" }),
    /Thread is closed/
  );

  // Reopening changes only the status: budget and turn count stay as they were.
  const before = raw.prepare("SELECT max_posts, max_usd, auto_turns FROM threads WHERE id = 't'").get();
  const reopened = board.reopenThread("t");
  assert.equal(reopened.status, "open");
  assert.deepEqual(raw.prepare("SELECT max_posts, max_usd, auto_turns FROM threads WHERE id = 't'").get(), before);
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "back" });
  assert.equal(postsOf(raw, "t").length, 2);

  assert.throws(() => board.closeThread("nope"), /Thread not found/);
  assert.throws(() => board.reopenThread("nope"), /Thread not found/);
});

/** Creates a board with one thread in a project whose base branch is `baseBranch`. */
function boardWithBase(baseBranch: string) {
  const { board } = makeBoard();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-base-")));
  board.createProject({ id: "p", name: "P", repoPath: repo, baseBranch });
  board.createThread({ id: "pt", topic: "base", projectId: "p" });
  return { board, repo };
}

const BRIEF = { threadId: "pt", agentId: LEAD, owns: [], mustNotTouch: [], doneWhen: "d" };

test("upsertBrief without a base uses the project's base branch", () => {
  const { board, repo } = boardWithBase("master");
  assert.equal(board.upsertBrief({ ...BRIEF, worktree: repo }).base_ref, "master");
});

test("upsertBrief treats a blank base as omitted", () => {
  const { board, repo } = boardWithBase("master");
  assert.equal(board.upsertBrief({ ...BRIEF, worktree: repo, baseRef: "   " }).base_ref, "master");
});

test("upsertBrief without a base keeps the stored base; an explicit base wins", () => {
  const { board, repo } = boardWithBase("master");
  board.upsertBrief({ ...BRIEF, worktree: repo, baseRef: "feat/x" });
  assert.equal(board.upsertBrief({ ...BRIEF, worktree: repo }).base_ref, "feat/x");
  assert.equal(board.upsertBrief({ ...BRIEF, worktree: repo, baseRef: "develop" }).base_ref, "develop");
});

test("markDone: transitions open -> done, drops leases, allows human posts without waking agents, refuses agents, supports close/reopen", () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "done flow" });
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "work" });
  board.assignFloor({ threadId: "t", agents: [WORKER], basePostId: 0, focusHint: "check", assignedBy: "human" });
  assert.equal(board.getActiveLeases("t").length, 1);

  const done = board.markDone("t");
  assert.equal(done.status, "done");
  assert.equal(board.getActiveLeases("t").length, 0);

  // Agents are refused on done; floor assignment is refused.
  assert.throws(
    () => board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "late agent" }),
    /Thread is done/
  );
  assert.throws(
    () => board.assignFloor({ threadId: "t", agents: [WORKER], basePostId: 0, focusHint: "x", assignedBy: "human" }),
    /Thread is done/
  );

  // Human post succeeds on done, leaves status done, does not grant floor leases or bump auto_turns.
  const turnsBefore = board.read("t", "human").thread.auto_turns;
  const { post, bypassAssigned } = board.post({
    threadId: "t",
    authorId: "human",
    stance: "question",
    body: `thanks @${WORKER} @verifier`,
  });
  assert.equal(post.author_id, "human");
  assert.deepEqual(bypassAssigned, []);
  assert.equal(board.getActiveLeases("t").length, 0);
  const after = board.read("t", "human").thread;
  assert.equal(after.status, "done");
  assert.equal(after.auto_turns, turnsBefore);

  // markDone on already-done or closed is refused.
  assert.throws(() => board.markDone("t"), /open/);

  // Reopen done -> open works.
  assert.equal(board.reopenThread("t").status, "open");
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "reopened work" });

  // Done -> close works, and closed refuses everyone (including human) and refuses markDone.
  assert.equal(board.markDone("t").status, "done");
  assert.equal(board.closeThread("t").status, "closed");
  assert.throws(
    () => board.post({ threadId: "t", authorId: "human", stance: "question", body: "too late" }),
    /Thread is closed/
  );
  assert.throws(() => board.markDone("t"), /open/);

  // Budget cap still closes directly to closed.
  board.createThread({ id: "cap", topic: "cap", maxPosts: 2 });
  board.post({ threadId: "cap", authorId: "human", stance: "question", body: "1" });
  board.post({ threadId: "cap", authorId: LEAD, stance: "propose", body: "2" });
  assert.equal(board.read("cap", "human").thread.status, "closed");
});

test("stall alert: silent on done threads", () => {
  const { board, raw } = makeBoard();
  board.createThread({ id: "t", topic: "done stall" });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/wt", owns: [], mustNotTouch: [], doneWhen: "d" });
  board.post({ threadId: "t", authorId: LEAD, stance: "propose", body: "working" });
  board.markDone("t");
  backdate(raw, "t", 3600);
  board.checkStalledThreads(60, 60);
  assert.ok(!postsOf(raw, "t").some((p) => p.author_id === "monitor"));
});

test("listProjects reports open_count, done_count, and closed_count", () => {
  const { board } = makeBoard();
  board.createThread({ id: "t-open", topic: "o" });
  board.createThread({ id: "t-done", topic: "d" });
  board.markDone("t-done");
  board.createThread({ id: "t-closed", topic: "c" });
  board.closeThread("t-closed");
  const hub = board.listProjects().find((p) => p.id === "agent-board")!;
  assert.equal(hub.open_count, 1);
  assert.equal(hub.done_count, 1);
  assert.equal(hub.closed_count, 1);
});

test("defaults: createThread, schema.sql, monitor constants, and agents.json use tuned values", () => {
  const { board } = makeBoard();
  const thread = board.createThread({ id: "def", topic: "defaults" });
  assert.equal(thread.max_auto_turns, 12);
  assert.equal(thread.max_posts, 80);
  assert.equal(DEFAULT_STALL_SEC, 900);
  assert.equal(DEFAULT_REVIEW_STALL_SEC, 600);

  const agentsJson = JSON.parse(readFileSync(fileURLToPath(new URL("../agents.json", import.meta.url)), "utf8"));
  assert.equal(agentsJson.monitor.stallSec, 900);
  assert.equal(agentsJson.monitor.reviewStallSec, 600);
});

test("migrate: legacy pre-projects DB upgrades threads CHECK to allow done, keeps FKs/triggers/cascade, and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-board-mig-"));
  const dbPath = join(dir, "board.db");
  const seed = new Database(dbPath);
  seed.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      constraints TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      max_posts INTEGER NOT NULL DEFAULT 24,
      max_tokens INTEGER NOT NULL DEFAULT 120000,
      max_usd REAL NOT NULL DEFAULT 0.60,
      auto_turns INTEGER NOT NULL DEFAULT 0,
      max_auto_turns INTEGER NOT NULL DEFAULT 6,
      summary TEXT NOT NULL DEFAULT '',
      summary_through_id INTEGER NOT NULL DEFAULT 0,
      last_stall_nudge_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES posts(id),
      author_id TEXT NOT NULL,
      stance TEXT NOT NULL CHECK (stance IN ('propose','support','challenge','synthesize','question')),
      body TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE claims (
      path TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      claimed_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE briefs (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      worktree TEXT NOT NULL,
      base_ref TEXT NOT NULL DEFAULT 'main',
      owns TEXT NOT NULL DEFAULT '[]',
      must_not_touch TEXT NOT NULL DEFAULT '[]',
      done_when TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ready_for_verify','verified','changes_requested')),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (thread_id, agent_id)
    );
    CREATE VIRTUAL TABLE posts_fts USING fts5(body, content='posts', content_rowid='id');
    CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN
      INSERT INTO posts_fts(rowid, body) VALUES (new.id, new.body);
    END;
    CREATE TRIGGER posts_ad AFTER DELETE ON posts BEGIN
      INSERT INTO posts_fts(posts_fts, rowid, body) VALUES ('delete', old.id, old.body);
    END;
    INSERT INTO threads (id, topic) VALUES ('legacy-t', 'old thread');
    INSERT INTO posts (thread_id, author_id, stance, body) VALUES ('legacy-t', 'human', 'question', 'hello');
    INSERT INTO claims (path, agent_id, thread_id) VALUES ('src/a.ts', 'claude-code', 'legacy-t');
    INSERT INTO briefs (thread_id, agent_id, worktree, done_when) VALUES ('legacy-t', 'claude-code', '/tmp/wt', 'done');
  `);
  seed.close();

  const board = new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  const raw = new Database(dbPath);
  raw.pragma("foreign_keys = ON");

  assert.equal(postsOf(raw, "legacy-t").length, 1);
  assert.equal(board.markDone("legacy-t").status, "done");

  const fks = raw.prepare("PRAGMA foreign_key_list(posts)").all() as Array<{ table: string }>;
  assert.ok(fks.some((f) => f.table === "threads"), "posts FK must still reference threads");

  const triggers = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'threads'")
    .all() as Array<{ name: string }>;
  const names = new Set(triggers.map((t) => t.name));
  assert.ok(names.has("threads_project_fk_insert"));
  assert.ok(names.has("threads_project_fk_update"));

  const baksBefore = readdirSync(dir).filter((f) => f.endsWith(".bak"));
  new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  const baksAfter = readdirSync(dir).filter((f) => f.endsWith(".bak"));
  assert.equal(baksAfter.length, baksBefore.length, "second migrate must not take another backup");

  raw.prepare("DELETE FROM threads WHERE id = 'legacy-t'").run();
  assert.equal(postsOf(raw, "legacy-t").length, 0);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM briefs").get() as { n: number }).n, 0);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM claims").get() as { n: number }).n, 0);
  raw.close();
});

/** Seeds thread "t" with the lead's brief. */
function briefBoard() {
  const made = makeBoard();
  made.board.createThread({ id: "t", topic: "sha" });
  made.board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
  return made;
}

test("verdicts: a verdict records the reviewed sha, and a bad sha is refused", () => {
  const { board } = briefBoard();
  assert.equal(board.setBriefStatus("t", LEAD, "verified", REVIEWER, { sha: "abc1234" }).reviewed_sha, "abc1234");
  assert.equal(board.setBriefStatus("t", LEAD, "changes_requested", REVIEWER).reviewed_sha, null);
  assert.equal(
    board.setBriefStatus("t", LEAD, "changes_requested", REVIEWER, { sha: "ABCDEF0123" }).reviewed_sha,
    "abcdef0123"
  );
  for (const bad of ["abc12", "xyz1234", "a".repeat(41), "abc1234 rm"]) {
    assert.throws(() => board.setBriefStatus("t", LEAD, "verified", REVIEWER, { sha: bad }), /sha/, bad);
  }
});

test("verdicts: going back to review or re-briefing clears the reviewed sha", () => {
  const { board } = briefBoard();
  board.setBriefStatus("t", LEAD, "verified", REVIEWER, { sha: "abc1234" });
  assert.equal(board.setBriefStatus("t", LEAD, "ready_for_verify", LEAD).reviewed_sha, null);

  board.setBriefStatus("t", LEAD, "verified", REVIEWER, { sha: "abc1234" });
  assert.equal(board.setBriefStatus("t", LEAD, "active", LEAD).reviewed_sha, null);

  board.setBriefStatus("t", LEAD, "verified", REVIEWER, { sha: "abc1234" });
  const rebriefed = board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
  assert.equal(rebriefed.status, "active");
  assert.equal(rebriefed.reviewed_sha, null);
});

test("ready_for_verify: the verifier lease is skipped when no verifier bot runs", () => {
  const { board } = briefBoard();
  board.setBriefStatus("t", LEAD, "ready_for_verify", LEAD, { assignVerifier: false });
  assert.deepEqual(board.getActiveLeases("t"), []);

  board.setBriefStatus("t", LEAD, "ready_for_verify", LEAD, { assignVerifier: true });
  assert.deepEqual(board.getActiveLeases("t").map((l) => l.agent_id), ["verifier"]);
});

test("migrate adds briefs.reviewed_sha to a DB that predates it", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "agent-board-test-")), "board.db");
  new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  const raw = new Database(dbPath);
  raw.exec("ALTER TABLE briefs DROP COLUMN reviewed_sha");
  raw.close();

  const board = new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  board.createThread({ id: "t", topic: "m" });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/tmp/x", owns: [], mustNotTouch: [], doneWhen: "done" });
  assert.equal(board.setBriefStatus("t", LEAD, "verified", REVIEWER, { sha: "abc1234" }).reviewed_sha, "abc1234");
});

test("setPostHidden toggles hidden_at, emits post SSE, and keeps posts readable", () => {
  const { board } = makeBoard();
  board.createThread({ id: "t", topic: "hide test" });
  const { post } = board.post({ threadId: "t", authorId: "human", stance: "question", body: "noise" });

  const events: Array<{ ev: string; payload: any }> = [];
  const unsub = board.subscribe((ev, payload) => events.push({ ev, payload }));
  try {
    const hidden = board.setPostHidden(post.id, true);
    assert.equal(hidden.id, post.id);
    assert.equal(hidden.thread_id, "t");
    assert.equal(hidden.hidden, true);
    assert.equal(typeof hidden.hidden_at, "number");

    // Still readable by board.read (display-only invariant).
    const afterHide = board.read("t", "human");
    assert.equal(afterHide.posts.length, 1);
    assert.equal(afterHide.posts[0].hidden_at, hidden.hidden_at);

    const shown = board.setPostHidden(post.id, false);
    assert.equal(shown.hidden, false);
    assert.equal(shown.hidden_at, null);
    assert.equal(board.read("t", "human").posts[0].hidden_at, null);

    assert.equal(events.filter((e) => e.ev === "post").length, 2);
    assert.throws(() => board.setPostHidden(999999, true), /not found/i);
  } finally {
    unsub();
  }
});

test("migrate adds posts.hidden_at to a DB that predates it", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "agent-board-test-")), "board.db");
  new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  const raw = new Database(dbPath);
  raw.exec("ALTER TABLE posts DROP COLUMN hidden_at");
  raw.close();

  const board = new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  board.createThread({ id: "t", topic: "m" });
  const { post } = board.post({ threadId: "t", authorId: "human", stance: "question", body: "hi" });
  assert.equal(board.setPostHidden(post.id, true).hidden, true);
});
