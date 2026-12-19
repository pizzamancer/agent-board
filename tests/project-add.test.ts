import { loadConfig } from "../src/config.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Board } from "../src/board.js";
import { hashToken } from "../src/owner-token.js";
import { createApp } from "../src/server.js";
import { makeBoard } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("..", import.meta.url));
const OWNER_TOKEN = "tok-owner-test";
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

/** Creates a repo with one commit on main inside a fresh temp root. @returns repo path */
function makeRepo(name: string): string {
  const repo = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-add-"))), name);
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, "a.txt"), "a\n");
  execFileSync("git", ["add", "."], { cwd: repo, env: GIT_ENV });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo, env: GIT_ENV });
  return repo;
}

/** Serves a board that accepts OWNER_TOKEN on an ephemeral port. @returns its URL */
async function serve(t: TestContext, board: Board): Promise<string> {
  const server = createApp(board, { ...loadConfig(), ownerTokenHash: hashToken(OWNER_TOKEN) }, "<html></html>").listen(
    0,
    "127.0.0.1"
  );
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs the CLI as the owner so the in-process server can answer it. */
function cliAsOwner(args: string[], boardUrl: string) {
  return runCli(args, boardUrl, true);
}

/**
 * Runs the CLI against the in-process server, with or without the owner token.
 * @param asOwner - false sends only the shared humanToken, like an agent would
 */
function runCli(args: string[], boardUrl: string, asOwner: boolean) {
  // Drop an owner token inherited from the shell so the non-owner run really lacks one.
  const baseEnv: NodeJS.ProcessEnv = { ...GIT_ENV };
  delete baseEnv.BOARD_OWNER_TOKEN;
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
      cwd: REPO_DIR,
      // A missing claude, so the test never reaches the real Claude Code config.
      env: {
        ...baseEnv,
        BOARD_URL: boardUrl,
        AGENT_BOARD_CLAUDE_BIN: "/nonexistent/claude",
        ...(asOwner ? { BOARD_OWNER_TOKEN: OWNER_TOKEN } : {}),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("project add --high-risk stores the defaults plus the flag's paths and prints the list", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("riskadd");
  const url = await serve(t, board);

  const add = await cliAsOwner(["project", "add", repo, "--high-risk", "package.json"], url);
  assert.equal(add.status, 0, add.stderr);
  const expected = ["BOARD.md", "AGENTS.md", "CLAUDE.md", "package.json"];
  assert.deepEqual(board.getProject("riskadd")?.high_risk_files, expected);
  assert.match(add.stdout, new RegExp(`High-risk files: ${expected.join(", ")}`));
});

/** Writes text to a fresh temp file. @returns its path */
function tempFile(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "agent-board-rules-")), "rules.md");
  writeFileSync(path, text);
  return path;
}

test("project add --rules stores the repo rules", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("rulesadd");
  const url = await serve(t, board);

  const add = await cliAsOwner(["project", "add", repo, "--rules", "After wt add, run: pnpm i"], url);
  assert.equal(add.status, 0, add.stderr);
  assert.equal(board.getProject("rulesadd")?.rules, "After wt add, run: pnpm i");
});

test("project add --rules-file stores the file's contents", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("rulesfileadd");
  const url = await serve(t, board);
  const rules = "Line one\nLine two\n";

  const add = await cliAsOwner(["project", "add", repo, "--rules-file", tempFile(rules)], url);
  assert.equal(add.status, 0, add.stderr);
  assert.equal(board.getProject("rulesfileadd")?.rules, rules);
});

test("project add refuses --rules with --rules-file and registers nothing", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("rulesboth");
  const url = await serve(t, board);

  const add = await cliAsOwner(["project", "add", repo, "--rules", "x", "--rules-file", tempFile("y")], url);
  assert.equal(add.status, 2);
  assert.match(add.stderr, /--rules.*--rules-file|--rules-file.*--rules/);
  assert.equal(board.getProject("rulesboth"), undefined);
});

/** Registers a repo as project `id` straight in the board. @returns the repo path */
function addProject(board: Board, id: string): string {
  const repo = makeRepo(id);
  board.createProject({ id, name: id, repoPath: repo, rules: "old rules" });
  return repo;
}

test("project edit --high-risk replaces the whole list, so a default can be removed", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editrisk");
  const url = await serve(t, board);

  const edit = await cliAsOwner(["project", "edit", "editrisk", "--high-risk", "AGENTS.md,src/db.ts"], url);
  assert.equal(edit.status, 0, edit.stderr);
  assert.deepEqual(board.getProject("editrisk")?.high_risk_files, ["AGENTS.md", "src/db.ts"]);
  assert.match(edit.stdout, /High-risk files: AGENTS\.md, src\/db\.ts/);
});

test("project edit --high-risk \"\" clears the list", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editriskclear");
  const url = await serve(t, board);

  const edit = await cliAsOwner(["project", "edit", "editriskclear", "--high-risk", ""], url);
  assert.equal(edit.status, 0, edit.stderr);
  assert.deepEqual(board.getProject("editriskclear")?.high_risk_files, []);
  assert.match(edit.stdout, /High-risk files: \(none\)/);
});

test("project edit --name and --base update only those fields", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editmeta");
  const before = board.getProject("editmeta")!;
  const url = await serve(t, board);

  const edit = await cliAsOwner(["project", "edit", "editmeta", "--name", "New Name", "--base", "develop"], url);
  assert.equal(edit.status, 0, edit.stderr);
  const after = board.getProject("editmeta")!;
  assert.equal(after.name, "New Name");
  assert.equal(after.base_branch, "develop");
  assert.deepEqual(after.high_risk_files, before.high_risk_files);
  assert.equal(after.rules, "old rules");
});

test("project edit accepts a path inside the registered repo", async (t) => {
  const { board } = makeBoard();
  const repo = addProject(board, "editbypath");
  const url = await serve(t, board);

  const edit = await cliAsOwner(["project", "edit", repo, "--rules", "by path"], url);
  assert.equal(edit.status, 0, edit.stderr);
  assert.equal(board.getProject("editbypath")?.rules, "by path");
});

test("project edit --rules \"\" clears the rules", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editrulesclear");
  const url = await serve(t, board);

  const edit = await cliAsOwner(["project", "edit", "editrulesclear", "--rules", ""], url);
  assert.equal(edit.status, 0, edit.stderr);
  assert.equal(board.getProject("editrulesclear")?.rules, "");
});

test("project edit --rules-file round-trips multiline rules", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editrulesfile");
  const url = await serve(t, board);
  const rules = "After wt add, run: bash scripts/init.sh\n\n- Run pnpm test before ready\n";

  const edit = await cliAsOwner(["project", "edit", "editrulesfile", "--rules-file", tempFile(rules)], url);
  assert.equal(edit.status, 0, edit.stderr);
  assert.equal(board.getProject("editrulesfile")?.rules, rules);
});

test("project edit refuses bad input with exit 2 and leaves the project unchanged", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editbad");
  const before = board.getProject("editbad");
  const url = await serve(t, board);
  const cases: Array<{ args: string[]; err: RegExp }> = [
    { args: ["project", "edit", "editbad"], err: /Nothing to change/ },
    { args: ["project", "edit"], err: /Usage: agent-board project edit/ },
    { args: ["project", "edit", "editbad", "--rules", "x", "--rules-file", tempFile("y")], err: /--rules/ },
    { args: ["project", "edit", "editbad", "--rules"], err: /--rules needs a value/ },
    { args: ["project", "edit", "editbad", "--base"], err: /--base needs a value/ },
    { args: ["project", "edit", "editbad", "--rules-file", "/nonexistent/rules.md"], err: /Can't read --rules-file/ },
  ];
  for (const c of cases) {
    const res = await cliAsOwner(c.args, url);
    assert.equal(res.status, 2, `${c.args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, c.err, c.args.join(" "));
  }
  assert.deepEqual(board.getProject("editbad"), before);
});

test("project edit of an unknown project fails with a clear message", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);

  const edit = await cliAsOwner(["project", "edit", "nosuchproject", "--rules", "x"], url);
  assert.notEqual(edit.status, 0);
  assert.match(edit.stderr, /No registered project for "nosuchproject"/);
});

test("project edit without the owner token is refused and changes nothing", async (t) => {
  const { board } = makeBoard();
  addProject(board, "editauth");
  const before = board.getProject("editauth");
  const url = await serve(t, board);

  const edit = await runCli(["project", "edit", "editauth", "--rules", "agent rules", "--high-risk", ""], url, false);
  assert.notEqual(edit.status, 0);
  assert.match(edit.stderr, /needs the owner token/);
  assert.deepEqual(board.getProject("editauth"), before);
});
