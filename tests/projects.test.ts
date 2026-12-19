import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Board, normalizeRepoPath } from "../src/board.js";
import { LEAD, REVIEWER, WORKER, makeBoard } from "./helpers.js";

const LEGACY_SCHEMA = readFileSync(new URL("./fixtures/legacy-schema.sql", import.meta.url), "utf8");

/**
 * Builds a pre-projects board.db: old schema, two threads, posts, a claim and a brief.
 * @returns the DB file path and its directory
 */
function makeLegacyDb(): { dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "agent-board-legacy-"));
  const dbPath = join(dir, "board.db");
  const db = new Database(dbPath);
  db.exec(LEGACY_SCHEMA);
  db.prepare("INSERT INTO threads (id, topic) VALUES ('old', 'legacy thread'), ('general', 'g')").run();
  db.prepare(
    "INSERT INTO posts (thread_id, author_id, stance, body) VALUES ('old', 'human', 'question', 'findme zebra')"
  ).run();
  db.prepare("INSERT INTO claims (path, agent_id, thread_id) VALUES ('src/a.ts', 'claude-code', 'old')").run();
  db.prepare(
    "INSERT INTO briefs (thread_id, agent_id, worktree, done_when) VALUES ('old', 'claude-code', '/tmp/wt', 'done')"
  ).run();
  db.close();
  return { dbPath, dir };
}

/** Opens a Board on an existing DB file with the monitor off. */
function openBoard(dbPath: string): Board {
  return new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
}

/** Creates a git repo with one commit on main. @returns its real path */
function makeRepo(name = "repo"): string {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-proj-"))), name);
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

// --- Migration ---

test("migration: a legacy DB opens, keeps its data and lands every row in 'agent-board'", () => {
  const { dbPath } = makeLegacyDb();
  const board = openBoard(dbPath);

  const threads = board.listThreads() as Array<{ id: string; project_id: string }>;
  assert.deepEqual(threads.map((t) => t.project_id).sort(), ["agent-board", "agent-board"]);
  assert.equal(board.read("old", "human").posts[0].body, "findme zebra");
  assert.deepEqual(board.search("zebra").map((p) => p.body), ["findme zebra"]);

  const claims = board.listClaims("old");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].project_id, "agent-board");
  assert.equal(board.listBriefs("old")[0].worktree, "/tmp/wt");
  assert.ok(board.getProject("agent-board"));
});

test("migration: writes one backup before migrating and none on later opens", () => {
  const { dbPath, dir } = makeLegacyDb();
  openBoard(dbPath);
  const backups = () => readdirSync(dir).filter((f) => f.includes(".pre-projects-"));
  assert.equal(backups().length, 1);

  const backup = new Database(join(dir, backups()[0]), { readonly: true });
  const cols = backup.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>;
  assert.ok(!cols.some((c) => c.name === "project_id"), "backup holds the pre-migration schema");
  assert.equal((backup.prepare("SELECT COUNT(*) AS n FROM posts").get() as { n: number }).n, 1);
  backup.close();

  openBoard(dbPath);
  assert.equal(backups().length, 1);
});

test("migration: a fresh DB takes no backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-board-fresh-"));
  openBoard(join(dir, "board.db"));
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".bak")), []);
});

test("migration: the claim key is (project_id, path) after migrating", () => {
  const { dbPath } = makeLegacyDb();
  const board = openBoard(dbPath);
  const repo = makeRepo();
  board.createProject({ id: "other", name: "Other", repoPath: repo });
  board.createThread({ id: "o1", topic: "x", projectId: "other" });
  board.claimPath("src/a.ts", REVIEWER, "o1");
  assert.equal(board.listClaims({ projectId: "other" }).length, 1);
  assert.equal(board.listClaims({ projectId: "agent-board" })[0].agent_id, LEAD);
});

test("threads: an unknown project_id is refused, even by a raw insert", () => {
  const { board, raw } = makeBoard();
  assert.throws(() => board.createThread({ id: "t", topic: "x", projectId: "nope" }), /Unknown project/);
  assert.throws(
    () => raw.prepare("INSERT INTO threads (id, topic, project_id) VALUES ('r', 'x', 'nope')").run(),
    /Unknown project/
  );
});

test("threads: createThread without projectId defaults to 'agent-board'", () => {
  const { board } = makeBoard();
  const t = board.createThread({ id: "t", topic: "x" });
  assert.equal(t.project_id, "agent-board");
});

// --- Claim isolation ---

test("claims: two projects claim the same path; releasing in one leaves the other", () => {
  const { board } = makeBoard();
  board.createProject({ id: "a", name: "A", repoPath: makeRepo("a") });
  board.createProject({ id: "b", name: "B", repoPath: makeRepo("b") });
  board.createThread({ id: "ta", topic: "x", projectId: "a" });
  board.createThread({ id: "tb", topic: "x", projectId: "b" });

  board.claimPath("src/index.ts", LEAD, "ta");
  board.claimPath("src/index.ts", REVIEWER, "tb");
  assert.throws(() => board.claimPath("src/index.ts", REVIEWER, "ta"), /already claimed by claude-code/);

  board.releasePath("src/index.ts", LEAD, "a");
  assert.equal(board.listClaims({ projectId: "a" }).length, 0);
  assert.equal(board.listClaims({ projectId: "b" }).length, 1);
});

test("claims: an absolute path inside the repo is stored repo-relative; outside is refused", () => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "t", topic: "x", projectId: "p" });

  board.claimPath(join(repo, "src", "x.ts"), LEAD, "t");
  assert.equal(board.listClaims("t")[0].path, "src/x.ts");
  assert.throws(() => board.claimPath("/etc/passwd", LEAD, "t"), /outside project repo/);
  assert.throws(() => board.claimPath("../other/x.ts", LEAD, "t"), /outside project repo/);
});

test("briefs: owns and must_not_touch are normalized against the thread's project", () => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "t", topic: "x", projectId: "p" });
  const wt = `${repo}-claude-code`;
  const brief = board.upsertBrief({
    threadId: "t",
    agentId: LEAD,
    worktree: wt,
    owns: ["./src//a.ts", `${wt}/lib/`],
    mustNotTouch: ["ui.html"],
    doneWhen: "d",
  });
  assert.deepEqual(brief.owns, ["src/a.ts", "lib/"]);
  assert.equal(brief.project_id, "p");
  assert.deepEqual(board.listBriefs({ projectId: "p" }).map((b) => b.agent_id), [LEAD]);
  assert.deepEqual(board.listBriefs({ projectId: "agent-board" }), []);
});

test("normalizeRepoPath: cleans relative paths and maps absolute ones into the repo", () => {
  const roots = ["/r/repo", "/r/repo-claude-code"];
  assert.equal(normalizeRepoPath("./src//a.ts", roots), "src/a.ts");
  assert.equal(normalizeRepoPath("  src/dir/ ", roots), "src/dir/");
  assert.equal(normalizeRepoPath("src/**", roots), "src/**");
  assert.equal(normalizeRepoPath("/r/repo/src/a.ts", roots), "src/a.ts");
  assert.equal(normalizeRepoPath("/r/repo-claude-code/b.ts", roots), "b.ts");
  for (const bad of ["", "  ", ".", "..", "../x", "src/../../x", "/r/elsewhere/a.ts", "/r/repo"]) {
    assert.throws(() => normalizeRepoPath(bad, roots), /path|outside/i, `should refuse "${bad}"`);
  }
});

// --- Projects ---

test("createProject: makes a general thread, suffixing it when the id is taken", () => {
  const { board } = makeBoard();
  board.createThread({ id: "p-general", topic: "squatter" });
  const { project, generalThreadId } = board.createProject({ id: "p", name: "P", repoPath: makeRepo() });
  assert.equal(project.id, "p");
  assert.equal(generalThreadId, "p-general-2");
  assert.equal(board.read("p-general-2", "human").thread.project_id, "p");
  assert.equal(board.read("p-general", "human").thread.project_id, "agent-board");
});

test("createProject: rejects a bad slug, a duplicate id and a duplicate repo path", () => {
  const { board } = makeBoard();
  const repo = makeRepo();
  assert.throws(() => board.createProject({ id: "Bad Slug", name: "x", repoPath: repo }), /slug/);
  board.createProject({ id: "p", name: "P", repoPath: repo });
  assert.throws(() => board.createProject({ id: "p", name: "P", repoPath: makeRepo() }), /already exists/);
  assert.throws(() => board.createProject({ id: "q", name: "Q", repoPath: `${repo}/` }), /already registered/);
});

test("suggestProjectId: slugifies and suffixes a taken id", () => {
  const { board } = makeBoard();
  assert.equal(board.suggestProjectId("My Repo!"), "my-repo");
  board.createProject({ id: "my-repo", name: "x", repoPath: makeRepo() });
  assert.equal(board.suggestProjectId("my_repo"), "my-repo-2");
});

test("createProject: without a list, protects BOARD.md and the AGENTS.md/CLAUDE.md pointer", () => {
  const { board } = makeBoard();
  const { project } = board.createProject({ id: "p", name: "P", repoPath: makeRepo() });
  assert.deepEqual(project.high_risk_files, ["BOARD.md", "AGENTS.md", "CLAUDE.md"]);
});

test("listProjects: counts open and closed threads and parses high_risk_files", () => {
  const { board } = makeBoard();
  board.createProject({ id: "p", name: "P", repoPath: makeRepo(), highRiskFiles: ["src/auth/"] });
  board.createThread({ id: "t2", topic: "x", projectId: "p" });
  board.closeThread("t2");
  const p = board.listProjects().find((x) => x.id === "p")!;
  assert.deepEqual(p.high_risk_files, ["src/auth/"]);
  assert.equal(p.open_count, 1); // p-general
  assert.equal(p.closed_count, 1);
});

test("updateProject: changes name, base branch and high-risk files", () => {
  const { board } = makeBoard();
  board.createProject({ id: "p", name: "P", repoPath: makeRepo() });
  const p = board.updateProject("p", { name: "Q", baseBranch: "develop", highRiskFiles: ["./db/"] });
  assert.equal(p.name, "Q");
  assert.equal(p.base_branch, "develop");
  assert.deepEqual(p.high_risk_files, ["db/"]);
});

test("deleteProject: refuses agent-board; removes threads, posts, claims, briefs and search hits", () => {
  const { board, raw } = makeBoard();
  assert.throws(() => board.deleteProject("agent-board"), /cannot be removed/);

  const repo = makeRepo();
  writeFileSync(join(repo, "keep.txt"), "mine\n");
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "t", topic: "x", projectId: "p" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: "quokka" });
  board.upsertBrief({ threadId: "t", agentId: LEAD, worktree: "/w", owns: ["a.ts"], mustNotTouch: [], doneWhen: "d" });

  board.deleteProject("p");
  assert.equal(board.getProject("p"), undefined);
  const count = (sql: string) => (raw.prepare(sql).get() as { n: number }).n;
  assert.equal(count("SELECT COUNT(*) AS n FROM threads WHERE id IN ('t', 'p-general')"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM posts WHERE thread_id = 't'"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM claims WHERE project_id = 'p'"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM briefs WHERE thread_id = 't'"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM posts_fts WHERE posts_fts MATCH 'quokka'"), 0);
  assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "mine\n");
});

test("deleteProject: on a migrated legacy DB, cascades with no orphans and writes a backup", () => {
  const { dbPath, dir } = makeLegacyDb();
  const board = openBoard(dbPath);
  board.createProject({ id: "p", name: "P", repoPath: makeRepo() });
  board.createThread({ id: "t", topic: "x", projectId: "p" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: "x" });
  board.deleteProject("p");

  const raw = new Database(dbPath);
  const orphans = raw
    .prepare("SELECT COUNT(*) AS n FROM threads WHERE project_id NOT IN (SELECT id FROM projects)")
    .get() as { n: number };
  assert.equal(orphans.n, 0);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE thread_id = 't'").get() as { n: number }).n, 0);
  assert.equal(readdirSync(dir).filter((f) => f.includes(".pre-delete-p-")).length, 1);
});

test("read: includes the thread's project", () => {
  const { board } = makeBoard();
  board.createProject({ id: "p", name: "P", repoPath: makeRepo(), baseBranch: "trunk" });
  board.createThread({ id: "t", topic: "x", projectId: "p" });
  const { project } = board.read("t", "human");
  assert.equal(project?.id, "p");
  assert.equal(project?.base_branch, "trunk");
});

test("listThreads and search filter by project", () => {
  const { board } = makeBoard();
  board.createProject({ id: "p", name: "P", repoPath: makeRepo() });
  board.createThread({ id: "t", topic: "x", projectId: "p" });
  board.createThread({ id: "u", topic: "x" });
  board.post({ threadId: "t", authorId: "human", stance: "question", body: "wombat in p" });
  board.post({ threadId: "u", authorId: "human", stance: "question", body: "wombat in hub" });

  const ids = (board.listThreads("p") as Array<{ id: string }>).map((t) => t.id).sort();
  assert.deepEqual(ids, ["p-general", "t"]);
  assert.deepEqual(board.search("wombat", 10, "p").map((p) => p.thread_id), ["t"]);
  assert.equal(board.search("wombat").length, 2);
});

test("clearAgentWork: scoped to a project, leaves the agent's work in other projects", () => {
  const { board } = makeBoard();
  board.createProject({ id: "a", name: "A", repoPath: makeRepo("a") });
  board.createProject({ id: "b", name: "B", repoPath: makeRepo("b") });
  board.createThread({ id: "ta", topic: "x", projectId: "a" });
  board.createThread({ id: "tb", topic: "x", projectId: "b" });
  for (const t of ["ta", "tb"]) {
    board.upsertBrief({ threadId: t, agentId: LEAD, worktree: `/w/${t}`, owns: ["x.ts"], mustNotTouch: [], doneWhen: "d" });
  }
  board.clearAgentWork(LEAD, undefined, "a");
  assert.deepEqual(board.listBriefs().map((b) => b.thread_id), ["tb"]);
  assert.deepEqual(board.listClaims().map((c) => c.project_id), ["b"]);
});

test("releasePath without a project: releases the one project's claim, refuses when several hold it", () => {
  const { board } = makeBoard();
  board.createProject({ id: "a", name: "A", repoPath: makeRepo("a") });
  board.createProject({ id: "b", name: "B", repoPath: makeRepo("b") });
  board.createThread({ id: "ta", topic: "x", projectId: "a" });
  board.createThread({ id: "tb", topic: "x", projectId: "b" });
  board.claimPath("only-a.ts", LEAD, "ta");
  board.claimPath("both.ts", LEAD, "ta");
  board.claimPath("both.ts", LEAD, "tb");

  board.releasePath("only-a.ts", LEAD);
  assert.deepEqual(board.listClaims({ projectId: "a" }).map((c) => c.path), ["both.ts"]);
  assert.throws(() => board.releasePath("both.ts", LEAD), /several projects \(a, b\); pass project_id/);
  assert.equal(board.listClaims().length, 2, "nothing released on an ambiguous call");
});

// --- Project rules ---

test("rules: a new project starts with empty rules; create and update store them", () => {
  const { board } = makeBoard();
  const created = board.createProject({ id: "p", name: "P", repoPath: makeRepo(), rules: "Use pnpm." }).project;
  assert.equal(created.rules, "Use pnpm.");
  assert.equal(board.getProject("agent-board")?.rules, "");
  assert.equal(board.updateProject("p", { rules: "Run pnpm typecheck." }).rules, "Run pnpm typecheck.");
});

test("rules: updateProject keeps rules when omitted and clears them on an empty string", () => {
  const { board } = makeBoard();
  board.createProject({ id: "p", name: "P", repoPath: makeRepo(), rules: "keep me" });
  assert.equal(board.updateProject("p", { name: "Q" }).rules, "keep me");
  assert.equal(board.updateProject("p", { rules: "" }).rules, "");
});

test("rules: longer than 8000 characters is refused on create and update", () => {
  const { board } = makeBoard();
  const tooLong = "x".repeat(8001);
  assert.throws(() => board.createProject({ id: "p", name: "P", repoPath: makeRepo(), rules: tooLong }), /8000/);
  board.createProject({ id: "q", name: "Q", repoPath: makeRepo() });
  assert.throws(() => board.updateProject("q", { rules: tooLong }), /8000/);
  assert.equal(board.getProject("q")?.rules, "");
});

test("migration: a projects table without a rules column gains one, keeping its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-board-rules-"));
  const dbPath = join(dir, "board.db");
  openBoard(dbPath).createProject({ id: "p", name: "P", repoPath: makeRepo() });
  const db = new Database(dbPath);
  db.exec("ALTER TABLE projects DROP COLUMN rules");
  db.close();

  const board = openBoard(dbPath);
  assert.equal(board.getProject("p")?.rules, "");
  assert.equal(board.updateProject("p", { rules: "r" }).rules, "r");
});

test("projects: high-risk paths are deduped after normalizing, so ./BOARD.md and BOARD.md count once", () => {
  const { board } = makeBoard();
  const { project } = board.createProject({
    id: "dd",
    name: "DD",
    repoPath: makeRepo(),
    highRiskFiles: ["BOARD.md", "./BOARD.md", "AGENTS.md"],
  });
  assert.deepEqual(project.high_risk_files, ["BOARD.md", "AGENTS.md"]);
});

test("projects: a fresh DB names the hub's own project 'agent-board (hub)'", () => {
  const { board } = makeBoard();
  assert.equal(board.getProject("agent-board")?.name, "agent-board (hub)");
});

test("projects: an existing DB keeps the hub project's name", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "agent-board-keep-")), "board.db");
  openBoard(dbPath);
  const raw = new Database(dbPath);
  raw.prepare("UPDATE projects SET name = 'agent-board' WHERE id = 'agent-board'").run();
  raw.close();
  assert.equal(openBoard(dbPath).getProject("agent-board")?.name, "agent-board");
});
