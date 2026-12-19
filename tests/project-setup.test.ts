import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GUARD_MARKER, installGuardHook } from "../src/guard.js";
import { applyProjectSetup, highRiskForAdd, hookCliDir, inspectRepo, isAllowedWorktree, listDirectories } from "../src/projects.js";

const CLI_DIR = "/opt/agent-board";

/** Runs git in a dir. @returns trimmed stdout */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Creates a git repo with one commit on `branch`. @returns its real path */
function makeRepo(branch = "main", name = "my-repo"): string {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-setup-"))), name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "README.md"), "x\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

/** Writes a BOARD.md template. @returns its path */
function template(text = "# Board rules\n"): string {
  const p = join(mkdtempSync(join(tmpdir(), "agent-board-tpl-")), "BOARD.md");
  writeFileSync(p, text);
  return p;
}

test("inspectRepo: a missing path and a non-repo folder are reported, not thrown", () => {
  assert.equal(inspectRepo("/no/such/dir").exists, false);
  const plain = mkdtempSync(join(tmpdir(), "agent-board-plain-"));
  const r = inspectRepo(plain);
  assert.equal(r.exists, true);
  assert.equal(r.isGitRepo, false);
});

test("inspectRepo: a fresh repo reports its root, base branch and missing setup", () => {
  const repo = makeRepo("trunk");
  const r = inspectRepo(repo);
  assert.equal(r.isGitRepo, true);
  assert.equal(r.repoPath, repo);
  assert.equal(r.baseBranch, "trunk");
  assert.equal(r.wasWorktree, false);
  assert.equal(r.guard, "missing");
  assert.equal(r.boardMd, "missing");
  assert.equal(r.mcpJson, "missing");
  assert.equal(r.suggestedId, "my-repo");
  assert.equal(r.suggestedName, "my-repo");
});

test("inspectRepo: a worktree resolves to its main repo root", () => {
  const repo = makeRepo();
  const wt = `${repo}-wt`;
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  const r = inspectRepo(wt);
  assert.equal(r.repoPath, repo);
  assert.equal(r.wasWorktree, true);
  assert.equal(r.baseBranch, "main");
});

test("inspectRepo: core.hooksPath inside the working tree reports the guard as blocked", () => {
  const repo = makeRepo();
  git(repo, "config", "core.hooksPath", ".husky");
  assert.equal(inspectRepo(repo).guard, "blocked");
});

test("installGuardHook: refuses to write into a hooks dir inside the working tree", () => {
  const repo = makeRepo();
  git(repo, "config", "core.hooksPath", ".husky");
  const result = installGuardHook(repo, CLI_DIR);
  assert.equal(result.status, "blocked");
  assert.equal(existsSync(join(repo, ".husky", "pre-commit")), false);
  assert.equal(git(repo, "status", "--porcelain"), "");
});

test("applyProjectSetup: fresh repo gets guard and BOARD.md; AGENTS.md/CLAUDE.md untouched", () => {
  const repo = makeRepo();
  writeFileSync(join(repo, "AGENTS.md"), "mine\n");
  writeFileSync(join(repo, "CLAUDE.md"), "also mine\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "docs");

  const res = applyProjectSetup(repo, { installGuard: true, createBoardMd: true, templatePath: template() }, CLI_DIR);
  assert.equal(res.guard, "installed");
  assert.equal(res.boardMd, "created");
  assert.equal(readFileSync(join(repo, "BOARD.md"), "utf8"), "# Board rules\n");
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), "mine\n");
  assert.equal(readFileSync(join(repo, "CLAUDE.md"), "utf8"), "also mine\n");
  assert.match(readFileSync(join(repo, ".git", "hooks", "pre-commit"), "utf8"), new RegExp(GUARD_MARKER));
  assert.equal(git(repo, "status", "--porcelain"), "?? BOARD.md");
});

test("applyProjectSetup: never overwrites BOARD.md, .mcp.json or a foreign hook", () => {
  const repo = makeRepo();
  writeFileSync(join(repo, "BOARD.md"), "custom\n");
  writeFileSync(join(repo, ".mcp.json"), "{}\n");
  writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");

  const res = applyProjectSetup(
    repo,
    { installGuard: true, createBoardMd: true, writeMcp: true, boardUrl: "http://x", claudeToken: "t", templatePath: template() },
    CLI_DIR
  );
  assert.equal(res.guard, "foreign");
  assert.equal(res.boardMd, "skipped");
  assert.equal(res.mcpJson, "skipped");
  assert.equal(readFileSync(join(repo, "BOARD.md"), "utf8"), "custom\n");
  assert.equal(readFileSync(join(repo, ".mcp.json"), "utf8"), "{}\n");
  assert.equal(readFileSync(join(repo, ".git", "hooks", "pre-commit"), "utf8"), "#!/bin/sh\nexit 0\n");
  assert.ok(res.notices.some((n) => /pre-commit/.test(n)));
});

test("applyProjectSetup: updateBoardMd refreshes an existing BOARD.md", () => {
  const repo = makeRepo();
  writeFileSync(join(repo, "BOARD.md"), "old\n");
  const res = applyProjectSetup(repo, { updateBoardMd: true, templatePath: template("new\n") }, CLI_DIR);
  assert.equal(res.boardMd, "updated");
  assert.equal(readFileSync(join(repo, "BOARD.md"), "utf8"), "new\n");
});

test("applyProjectSetup: local-only BOARD.md and .mcp.json leave git status clean, exclude appended once", () => {
  const repo = makeRepo();
  const opts = {
    createBoardMd: true,
    excludeBoardMdLocally: true,
    writeMcp: true,
    boardUrl: "http://127.0.0.1:4787",
    claudeToken: "tok",
    templatePath: template(),
  };
  applyProjectSetup(repo, opts, CLI_DIR);
  applyProjectSetup(repo, opts, CLI_DIR);

  assert.equal(git(repo, "status", "--porcelain"), "");
  const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8").split("\n");
  assert.equal(exclude.filter((l) => l === "/BOARD.md").length, 1);
  assert.equal(exclude.filter((l) => l === "/.mcp.json").length, 1);
  const mcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers["agent-board"].url, "http://127.0.0.1:4787/mcp");
  assert.equal(inspectRepo(repo).boardMdExcluded, true);
});

test("listDirectories: lists subfolders, flags git repos, skips node_modules and .git", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-ls-")));
  mkdirSync(join(root, "plain"));
  mkdirSync(join(root, "node_modules"));
  mkdirSync(join(root, ".git"));
  git(root, "init", "-q", join(root, "repo"));
  writeFileSync(join(root, "file.txt"), "");

  const out = listDirectories(root);
  assert.equal(out.current, root);
  assert.deepEqual(
    out.entries.map((e) => [e.name, e.isGitRepo]),
    [["plain", false], ["repo", true]]
  );
});

test("isAllowedWorktree: a project's own worktree is allowed, a sibling folder is not", () => {
  const repo = makeRepo();
  const wt = `${repo}-claude-code`;
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  const sibling = `${repo}-other`;
  mkdirSync(sibling);

  assert.equal(isAllowedWorktree(wt, [], repo), true);
  assert.equal(isAllowedWorktree(repo, [], repo), true);
  assert.equal(isAllowedWorktree(sibling, [], repo), false);
  assert.equal(isAllowedWorktree(sibling, [], undefined), false);
  assert.equal(isAllowedWorktree(sibling, [join(sibling, "..")], undefined), true);
});

test("installGuardHook and inspectRepo: a hooks dir shared outside the repo is blocked, nothing written", () => {
  const repo = makeRepo();
  const shared = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-globalhooks-"))), "hooks");
  git(repo, "config", "core.hooksPath", shared);
  assert.equal(inspectRepo(repo).guard, "blocked");
  assert.equal(installGuardHook(repo, CLI_DIR).status, "blocked");
  assert.equal(existsSync(join(shared, "pre-commit")), false);
});

test("hookCliDir prefers the stable checkout next to the hub's main repo", () => {
  const hub = makeRepo("main", "agent-board");
  const wt = `${hub}-claude-code`;
  git(hub, "worktree", "add", "-q", "-b", "feat", wt);
  assert.equal(hookCliDir(wt), wt, "no stable checkout: use the given one");

  const stable = join(hub, "..", "agent-board-stable");
  mkdirSync(stable);
  writeFileSync(join(stable, "cli.ts"), "");
  assert.equal(hookCliDir(wt), realpathSync(stable));
  assert.equal(hookCliDir(hub), realpathSync(stable));
});

test("applyProjectSetup: an existing or unwritten .mcp.json leaves .git/info/exclude untouched", () => {
  const exclude = (repo: string) => {
    const p = join(repo, ".git", "info", "exclude");
    return existsSync(p) ? readFileSync(p, "utf8") : "";
  };
  const existing = makeRepo();
  writeFileSync(join(existing, ".mcp.json"), "{}\n");
  const before = exclude(existing);
  applyProjectSetup(existing, { writeMcp: true, boardUrl: "http://x", claudeToken: "t" }, CLI_DIR);
  assert.equal(exclude(existing), before);

  const noToken = makeRepo();
  const before2 = exclude(noToken);
  const res = applyProjectSetup(noToken, { writeMcp: true }, CLI_DIR);
  assert.equal(res.mcpJson, "skipped");
  assert.equal(exclude(noToken), before2);
});

test("project add --high-risk adds to the default high-risk files instead of replacing them", () => {
  assert.deepEqual(highRiskForAdd(["package.json"]), ["BOARD.md", "AGENTS.md", "CLAUDE.md", "package.json"]);
  assert.deepEqual(highRiskForAdd(["AGENTS.md", "src/auth/"]), ["BOARD.md", "AGENTS.md", "CLAUDE.md", "src/auth/"]);
  // No flag: send nothing, so the server applies the defaults itself.
  assert.equal(highRiskForAdd(undefined), undefined);
});
