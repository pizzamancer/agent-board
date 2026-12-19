import { loadConfig, tokensPath } from "../src/config.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Board } from "../src/board.js";
import { hashToken } from "../src/owner-token.js";
import { DEV_PORT, isBoardProcess } from "../src/promote.js";
import { createApp } from "../src/server.js";
import { LEAD, makeBoard } from "./helpers.js";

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

/** Runs git in a directory and returns trimmed stdout. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

/** Creates a repo with one commit on main inside a fresh temp root. @returns repo path */
function makeRepo(name = "repo"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-wtp-")));
  const repo = join(root, name);
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  return repo;
}

/** The token install-cli writes into the Claude Code MCP entry: the configured claude-code coder's. */
const CLAUDE_CODE_TOKEN: string = loadConfig().coders.find((c: { id: string }) => c.id === "claude-code").token;
const ANTIGRAVITY_TOKEN: string = loadConfig().coders.find((c: { id: string }) => c.id === "antigravity").token;

/** Serves a board on an ephemeral port for the CLI to talk to. @returns its URL */
async function serve(t: TestContext, board: Board): Promise<string> {
  const cfg = loadConfig();
  const server = createApp(board, { ...cfg, ownerTokenHash: hashToken(OWNER_TOKEN) }, "<html></html>").listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs the CLI asynchronously so the in-process server can answer it. */
function cli(args: string[], boardUrl: string, cwd = REPO_DIR, extraEnv: Record<string, string> = {}) {
  return new Promise<{ status: number | null; out: string; stdout: string; stderr: string }>((resolve, reject) => {
    // The checkout's own tsx, as the global launcher runs it, so any cwd works.
    const child = spawn(join(REPO_DIR, "node_modules", ".bin", "tsx"), [CLI, ...args], {
      cwd,
      // A missing claude by default, so no test ever reaches the real Claude Code config.
      env: { ...GIT_ENV, BOARD_URL: boardUrl, AGENT_BOARD_CLAUDE_BIN: "/nonexistent/claude", ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out: stdout + stderr, stdout, stderr }));
  });
}

test("wt done with briefs in two projects removes only this repo's worktree and brief", async (t) => {
  const { board } = makeBoard();
  const repoA = makeRepo("alpha");
  const repoB = makeRepo("beta");
  board.createProject({ id: "a", name: "A", repoPath: repoA });
  board.createProject({ id: "b", name: "B", repoPath: repoB });
  board.createThread({ id: "ta", topic: "x", projectId: "a" });
  board.createThread({ id: "tb", topic: "x", projectId: "b" });
  const wtA = `${repoA}-${LEAD}`;
  const wtB = `${repoB}-${LEAD}`;
  git(repoA, ["worktree", "add", "-q", "-b", "feat/a", wtA, "main"]);
  git(repoB, ["worktree", "add", "-q", "-b", "feat/b", wtB, "main"]);
  board.upsertBrief({ threadId: "ta", agentId: LEAD, worktree: wtA, owns: ["a.txt"], mustNotTouch: [], doneWhen: "d" });
  // Newer brief in the other project: an unscoped lookup would pick this one.
  await new Promise((r) => setTimeout(r, 1100));
  board.upsertBrief({ threadId: "tb", agentId: LEAD, worktree: wtB, owns: ["a.txt"], mustNotTouch: [], doneWhen: "d" });
  const url = await serve(t, board);

  const res = await cli(["wt", "done", LEAD, "--repo", repoA], url);
  assert.equal(res.status, 0, res.out);
  assert.equal(existsSync(wtA), false);
  assert.equal(existsSync(wtB), true);
  assert.deepEqual(board.listBriefs().map((b) => b.thread_id), ["tb"]);
  assert.deepEqual(board.listClaims().map((c) => c.project_id), ["b"]);
});

test("wt add from inside a worktree puts the new worktree next to the main repo", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo, baseBranch: "main" });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const other = `${repo}-other`;
  git(repo, ["worktree", "add", "-q", "-b", "feat/other", other, "main"]);
  const url = await serve(t, board);

  const res = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d"], url, other);
  assert.equal(res.status, 0, res.out);
  assert.equal(existsSync(`${repo}-${LEAD}`), true);
  assert.equal(existsSync(`${other}-${LEAD}`), false);
  assert.equal(board.listBriefs("pt")[0].base_ref, "main");
});

test("wt add takes the base branch from the thread's project", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  git(repo, ["branch", "develop"]);
  board.createProject({ id: "p", name: "P", repoPath: repo, baseBranch: "develop" });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);

  const res = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo], url);
  assert.equal(res.status, 0, res.out);
  assert.equal(board.listBriefs("pt")[0].base_ref, "develop");
});

test("wt add --write-mcp keeps an existing .mcp.json", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const wt = `${repo}-${LEAD}`;
  git(repo, ["worktree", "add", "-q", "-b", "feat/mine", wt, "main"]);
  writeFileSync(join(wt, ".mcp.json"), "{\"mine\":true}\n");
  const url = await serve(t, board);

  const res = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo, "--write-mcp"], url);
  assert.equal(res.status, 0, res.out);
  assert.equal(readFileSync(join(wt, ".mcp.json"), "utf8"), "{\"mine\":true}\n");
});

test("wt add copies a local-only BOARD.md into the worktree; wt done still removes it", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  writeFileSync(join(repo, "BOARD.md"), "# rules\n");
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "exclude"), "/BOARD.md\n");
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);

  const add = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo], url);
  assert.equal(add.status, 0, add.out);
  const wt = `${repo}-${LEAD}`;
  assert.equal(readFileSync(join(wt, "BOARD.md"), "utf8"), "# rules\n");
  assert.equal(git(wt, ["status", "--porcelain"]), "");

  const done = await cli(["wt", "done", LEAD, "--repo", repo], url);
  assert.equal(done.status, 0, done.out);
  assert.equal(existsSync(wt), false);
});

test("wt add does not copy a BOARD.md that is committed or merely untracked", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  writeFileSync(join(repo, "BOARD.md"), "# rules\n");
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);

  const add = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo], url);
  assert.equal(add.status, 0, add.out);
  assert.equal(existsSync(join(`${repo}-${LEAD}`, "BOARD.md")), false);
});

test("isBoardProcess matches boards started by the tsx shim and by the global launcher", () => {
  const dir = "/x/agent-board";
  assert.ok(isBoardProcess(`/bin/sh ${dir}/node_modules/.bin/tsx server.ts`, dir));
  assert.ok(isBoardProcess(`/bin/sh ${dir}/node_modules/.bin/tsx cli.ts up --solo`, dir));
  assert.ok(isBoardProcess(`node ${dir}/node_modules/.pnpm/tsx@4/node_modules/tsx/dist/cli.mjs ${dir}/cli.ts up`, dir));
  assert.ok(!isBoardProcess(`node ${dir}/node_modules/.pnpm/tsx@4/node_modules/tsx/dist/cli.mjs ${dir}/cli.ts wait t`, dir));
  assert.ok(!isBoardProcess(`node /x/agent-board-stable/node_modules/tsx/dist/cli.mjs /x/agent-board-stable/cli.ts up`, dir));
});

/** Runs a command asynchronously with BOARD_URL set. */
function run(cmd: string, args: string[], boardUrl: string, cwd: string) {
  return new Promise<{ status: number | null; out: string }>((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...GIT_ENV, BOARD_URL: boardUrl } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}

test("install-cli links agent-board to a board launcher and is idempotent", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-bin-")));
  // A scratch HOME, so the profile edit never touches the real one.
  const home = { HOME: realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-"))) };

  const install = await cli(["install-cli", "--dir", bin], url, REPO_DIR, home);
  assert.equal(install.status, 0, install.out);
  assert.match(install.out, /not on your PATH/);
  assert.equal(readlinkSync(join(bin, "agent-board")).endsWith("/bin/agent-board"), true);
  const again = await cli(["install-cli", "--dir", bin], url, REPO_DIR, home);
  assert.match(again.out, /already points at/);
});

test("the board launcher, symlinked, runs this checkout's CLI from inside another repo", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("launched");
  board.createProject({ id: "launched", name: "L", repoPath: repo });
  const url = await serve(t, board);
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-bin-")));
  symlinkSync(join(REPO_DIR, "bin", "agent-board"), join(bin, "agent-board"));

  const ls = await run(join(bin, "agent-board"), ["ls"], url, repo);
  assert.equal(ls.status, 0, ls.out);
  assert.match(ls.out, /launched-general/);
  assert.doesNotMatch(ls.out, /^general/m, "inside a registered repo, ls shows only its project");
});

test("install-cli adds the bin dir to the default shell's profile once", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const bin = join(home, ".local", "bin");
  const env = { HOME: home, SHELL: "/bin/zsh" };

  const first = await cli(["install-cli", "--dir", bin], url, REPO_DIR, env);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /Added .* to .*\.zshrc/);
  assert.match(readFileSync(join(home, ".zshrc"), "utf8"), /export PATH="\$HOME\/\.local\/bin:\$PATH"/);

  const again = await cli(["install-cli", "--dir", bin], url, REPO_DIR, env);
  assert.equal(again.status, 0, again.out);
  const lines = readFileSync(join(home, ".zshrc"), "utf8").split("\n").filter((l) => l.includes(".local/bin"));
  assert.equal(lines.length, 1, "a rerun must not add the line twice");
});

test("install-cli leaves a profile that already puts the dir on PATH", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const bin = join(home, ".local", "bin");
  const profile = 'export PATH="$HOME/.local/bin:$PATH"\n';
  writeFileSync(join(home, ".bash_profile"), profile);

  const res = await cli(["install-cli", "--dir", bin], url, REPO_DIR, { HOME: home, SHELL: "/bin/bash" });
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /already/);
  assert.equal(readFileSync(join(home, ".bash_profile"), "utf8"), profile);
});

test("install-cli prints the PATH line for a shell it can't edit", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const bin = join(home, ".local", "bin");

  const res = await cli(["install-cli", "--dir", bin], url, REPO_DIR, { HOME: home, SHELL: "/bin/tcsh" });
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /Add this line to your shell profile/);
  assert.match(res.out, /export PATH=/);
  assert.deepEqual(readdirSync(home).sort(), [".local"], "nothing written outside the bin dir");
});

const STABLE_MCP_URL = `${loadConfig().boardUrl}/mcp`;

/**
 * A fake `claude` CLI: `mcp get` prints the file at $FAKE_CLAUDE_GET (exit 0) or reports no
 * server (exit 1); every call is appended to $FAKE_CLAUDE_LOG, one argument per line.
 * @returns the env that points install-cli at it, plus the log path
 */
function fakeClaude(home: string, getOutput?: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-fake-claude-")));
  const bin = join(dir, "claude");
  const log = join(dir, "calls.log");
  const getFile = join(dir, "get.txt");
  if (getOutput !== undefined) writeFileSync(getFile, getOutput);
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$@" "--" >> "$FAKE_CLAUDE_LOG"
if [ "$1 $2" = "mcp get" ]; then
  if [ -f "$FAKE_CLAUDE_GET" ]; then cat "$FAKE_CLAUDE_GET"; exit 0; fi
  echo 'No MCP server named "agent-board".'; exit 1
fi
exit 0
`,
    { mode: 0o755 }
  );
  return {
    env: { HOME: home, AGENT_BOARD_CLAUDE_BIN: bin, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_GET: getFile },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
  };
}

/** What `claude mcp get agent-board` prints for a user-scope entry. */
function claudeGetOutput(url: string, token: string): string {
  return `agent-board:\n  Scope: User config (available in all your projects)\n  Status: ✔ Connected\n  Type: http\n  URL: ${url}\n  Headers:\n    Authorization: Bearer ${token}\n`;
}

test("install-cli adds user-scope board access for Claude Code when it is missing", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const claude = fakeClaude(home);

  const res = await cli(["install-cli", "--dir", join(home, "bin")], url, REPO_DIR, claude.env);
  assert.equal(res.status, 0, res.out);
  const calls = claude.calls();
  assert.ok(
    calls.includes(
      ["mcp", "add", "--scope", "user", "--transport", "http", "agent-board", STABLE_MCP_URL, "--header", `Authorization: Bearer ${CLAUDE_CODE_TOKEN}`].join("\n")
    ),
    calls
  );
  assert.match(res.out, /Claude Code: added user-scope agent-board/);
});

test("install-cli leaves matching Claude Code access alone, also on a rerun", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const claude = fakeClaude(home, claudeGetOutput(STABLE_MCP_URL, CLAUDE_CODE_TOKEN));
  const bin = join(home, "bin");

  await cli(["install-cli", "--dir", bin], url, REPO_DIR, claude.env);
  const again = await cli(["install-cli", "--dir", bin], url, REPO_DIR, claude.env);
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /already points at/);
  assert.match(again.out, /Claude Code: agent-board already configured/);
  assert.doesNotMatch(claude.calls(), /^add$/m, "nothing added when the entry matches");
});

test("install-cli warns and changes nothing when Claude Code's entry points elsewhere", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const claude = fakeClaude(home, claudeGetOutput("http://127.0.0.1:9999/mcp", CLAUDE_CODE_TOKEN));

  const res = await cli(["install-cli", "--dir", join(home, "bin")], url, REPO_DIR, claude.env);
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /does not match/);
  assert.match(res.out, /claude mcp remove --scope user agent-board/);
  assert.doesNotMatch(claude.calls(), /^(add|remove)$/m, "a mismatched entry is reported, never replaced");
});

test("install-cli prints the claude mcp add command when Claude Code is not installed", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));

  const res = await cli(["install-cli", "--dir", join(home, "bin")], url, REPO_DIR, { HOME: home });
  assert.equal(res.status, 0, res.out);
  assert.ok(res.out.includes(`claude mcp add --scope user --transport http agent-board ${STABLE_MCP_URL}`), res.out);
});

test("install-cli checks Antigravity's mcp_config.json and prints the block only when missing", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const claude = fakeClaude(home, claudeGetOutput(STABLE_MCP_URL, CLAUDE_CODE_TOKEN));
  const bin = join(home, "bin");

  const missing = await cli(["install-cli", "--dir", bin], url, REPO_DIR, claude.env);
  assert.match(missing.out, /Antigravity: no agent-board entry/);
  assert.ok(missing.out.includes(`"serverUrl": "${STABLE_MCP_URL}"`), missing.out);
  assert.equal(existsSync(join(home, ".gemini")), false, "Antigravity's config is never written");

  const configDir = join(home, ".gemini", "antigravity");
  mkdirSync(configDir, { recursive: true });
  const config = JSON.stringify({
    mcpServers: { board: { serverUrl: STABLE_MCP_URL, headers: { Authorization: `Bearer ${ANTIGRAVITY_TOKEN}` } } },
  });
  writeFileSync(join(configDir, "mcp_config.json"), config);
  const present = await cli(["install-cli", "--dir", bin], url, REPO_DIR, claude.env);
  assert.match(present.out, /Antigravity: agent-board already configured/);
  assert.equal(readFileSync(join(configDir, "mcp_config.json"), "utf8"), config);
});

test("install-cli reports an Antigravity entry whose token is stale, and prints the new block", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const claude = fakeClaude(home, claudeGetOutput(STABLE_MCP_URL, CLAUDE_CODE_TOKEN));
  const configDir = join(home, ".gemini", "antigravity");
  mkdirSync(configDir, { recursive: true });
  const config = JSON.stringify({
    mcpServers: { board: { serverUrl: STABLE_MCP_URL, headers: { Authorization: "Bearer dev-antigravity" } } },
  });
  writeFileSync(join(configDir, "mcp_config.json"), config);

  const res = await cli(["install-cli", "--dir", join(home, "bin")], url, REPO_DIR, claude.env);
  assert.doesNotMatch(res.out, /Antigravity: agent-board already configured/);
  assert.match(res.out, /does not carry this board's token/);
  assert.ok(res.out.includes(`"Authorization": "Bearer ${ANTIGRAVITY_TOKEN}"`), res.out);
  assert.equal(readFileSync(join(configDir, "mcp_config.json"), "utf8"), config, "never written");
});

test("install-cli refuses to replace a file that is not a symlink", async (t) => {
  const { board } = makeBoard();
  const url = await serve(t, board);
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-bin-")));
  writeFileSync(join(bin, "agent-board"), "mine\n");
  const res = await cli(["install-cli", "--dir", bin], url);
  assert.equal(res.status, 1);
  assert.equal(readFileSync(join(bin, "agent-board"), "utf8"), "mine\n");
});

test("project add registers a repo, applies only the asked setup; rm needs --yes", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("onboard");
  writeFileSync(join(repo, "AGENTS.md"), "mine\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "agents"]);
  const url = await serve(t, board);

  const owner = { BOARD_OWNER_TOKEN: OWNER_TOKEN };
  const noOwner = await cli(["project", "add", repo, "--no-guard", "--exclude-board-md"], url);
  assert.equal(noOwner.status, 1, noOwner.out);
  assert.equal(noOwner.stdout, "", "owner-token error goes to stderr only");
  assert.equal(noOwner.stderr.trim().split("\n").length, 1, `expected one line:\n${noOwner.stderr}`);
  assert.match(noOwner.stderr, /BOARD_OWNER_TOKEN=<token> agent-board/);
  assert.doesNotMatch(noOwner.stderr, /pnpm board/);
  assert.doesNotMatch(noOwner.stderr, /^\s+at /m, "no Node stack trace without AGENT_BOARD_DEBUG");
  assert.equal(board.getProject("onboard"), undefined, "humanToken alone cannot register a project");

  const debugNoOwner = await cli(["project", "add", repo], url, REPO_DIR, { AGENT_BOARD_DEBUG: "1" });
  assert.equal(debugNoOwner.status, 1);
  assert.match(debugNoOwner.stderr, /^\s+at /m, "AGENT_BOARD_DEBUG=1 includes the stack");

  const add = await cli(["project", "add", repo, "--board-md", "--exclude-board-md"], url, REPO_DIR, owner);
  assert.equal(add.status, 0, add.out);
  assert.equal(board.getProject("onboard")?.repo_path, repo);
  assert.equal(existsSync(join(repo, "BOARD.md")), true);
  assert.equal(git(repo, ["status", "--porcelain"]), "", "nothing tracked or untracked shows up");
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), "mine\n");
  assert.equal(existsSync(join(repo, ".git", "hooks", "pre-commit")), false);

  const dup = await cli(["project", "add", repo], url, REPO_DIR, owner);
  assert.equal(dup.status, 1);
  assert.match(dup.out, /already registered/);

  const refused = await cli(["project", "rm", "onboard"], url);
  assert.equal(refused.status, 1);
  assert.ok(board.getProject("onboard"));
  const rm = await cli(["project", "rm", "onboard", "--yes"], url, REPO_DIR, owner);
  assert.equal(rm.status, 0, rm.out);
  assert.equal(board.getProject("onboard"), undefined);
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), "mine\n", "rm never touches the repo");
});

test("project rm includes done threads in its thread count", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("donecnt");
  board.createProject({ id: "donecnt", name: "DoneCnt", repoPath: repo });
  board.createThread({ id: "dc-open", topic: "o", projectId: "donecnt" });
  board.createThread({ id: "dc-done", topic: "d", projectId: "donecnt" });
  board.markDone("dc-done");
  board.createThread({ id: "dc-closed", topic: "c", projectId: "donecnt" });
  board.closeThread("dc-closed");
  const url = await serve(t, board);

  // createProject seeds a general thread (+1 open, +1 done, +1 closed = 4 total).
  const refused = await cli(["project", "rm", "donecnt"], url);
  assert.equal(refused.status, 1);
  assert.match(refused.out, /4 thread\(s\)/);
});

test("new inside a registered repo puts the thread in that project", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("newproj");
  board.createProject({ id: "newproj", name: "N", repoPath: repo });
  const url = await serve(t, board);
  const res = await cli(["new", "nt", "topic"], url, repo);
  assert.equal(res.status, 0, res.out);
  assert.equal(board.read("nt", "human").thread.project_id, "newproj");
});

test("wt clean with no known thread or project leaves the coder's work in other projects", async (t) => {
  const { board } = makeBoard();
  const other = makeRepo("other");
  board.createProject({ id: "b", name: "B", repoPath: other });
  board.createThread({ id: "tb", topic: "x", projectId: "b" });
  board.upsertBrief({ threadId: "tb", agentId: LEAD, worktree: `${other}-${LEAD}`, owns: ["a.txt"], mustNotTouch: [], doneWhen: "d" });
  const loose = makeRepo("unregistered");
  // Named after the coder, so `wt clean <coder-id>` finds it with no brief to go by.
  const looseWt = join(loose, "..", LEAD);
  git(loose, ["worktree", "add", "-q", "-b", "feat/x", looseWt, "main"]);
  const url = await serve(t, board);

  const res = await cli(["wt", "clean", LEAD, "--repo", loose], url);
  assert.equal(res.status, 0, res.out);
  assert.equal(existsSync(looseWt), false);
  assert.match(res.out, /not clearing/i);
  assert.deepEqual(board.listBriefs().map((b) => b.thread_id), ["tb"]);
  assert.equal(board.listClaims().length, 1);
});

test("wt add --write-mcp anchors the exclude line and skips it for an existing .mcp.json", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);
  const excludeFile = join(repo, ".git", "info", "exclude");
  const before = readFileSync(excludeFile, "utf8");

  const res = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo, "--write-mcp"], url);
  assert.equal(res.status, 0, res.out);
  assert.equal(readFileSync(excludeFile, "utf8"), `${before}${before.endsWith("\n") || !before ? "" : "\n"}/.mcp.json\n`);
});

test("project add with defaults writes nothing into the repo", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo("untouched");
  const url = await serve(t, board);
  const excludeBefore = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  const hooksBefore = readdirSync(join(repo, ".git", "hooks")).sort();

  const add = await cli(["project", "add", repo], url, REPO_DIR, { BOARD_OWNER_TOKEN: OWNER_TOKEN });
  assert.equal(add.status, 0, add.out);
  assert.equal(board.getProject("untouched")?.repo_path, repo);
  assert.equal(git(repo, ["status", "--porcelain", "--ignored"]), "");
  assert.equal(existsSync(join(repo, "BOARD.md")), false);
  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")).sort(), hooksBefore);
  assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), excludeBefore);
});

test("wt add installs no pre-commit hook unless --guard asks for it", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);
  const hook = join(repo, ".git", "hooks", "pre-commit");

  const plain = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo], url);
  assert.equal(plain.status, 0, plain.out);
  assert.equal(existsSync(hook), false);

  const guarded = await cli(["wt", "add", "pt", LEAD, "feat/mine", "--done", "d", "--repo", repo, "--guard"], url);
  assert.equal(guarded.status, 0, guarded.out);
  assert.equal(existsSync(hook), true);
});

test("wt add suppresses MCP token blocks unless --print-mcp, and skips hint when client is already configured", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const claude = fakeClaude(home, claudeGetOutput(STABLE_MCP_URL, CLAUDE_CODE_TOKEN));

  const tokens = { BOARD_TOKENS_PATH: tokensPath() };

  // Claude configured, Antigravity NOT configured: claude-code reports configured; antigravity prints 1-line hint with no Bearer.
  const cc = await cli(["wt", "add", "pt", "claude-code", "feat/cc", "--done", "d", "--repo", repo], url, REPO_DIR, { ...tokens, ...claude.env });
  assert.equal(cc.status, 0, cc.out);
  assert.match(cc.stdout, /Board access: already configured \(Claude Code, user scope\)\./);
  assert.ok(!cc.stdout.includes("Bearer"), "should not dump bearer token when already configured");
  assert.doesNotMatch(claude.calls(), /^add$/m, "wt add must never run claude mcp add");

  const agyMissing = await cli(["wt", "add", "pt", "antigravity", "feat/agy", "--done", "d", "--repo", repo], url, REPO_DIR, { ...tokens, ...claude.env });
  assert.equal(agyMissing.status, 0, agyMissing.out);
  assert.match(agyMissing.stdout, /Board access not detected; run `agent-board mcp antigravity` or pass --print-mcp\./);
  assert.ok(!agyMissing.stdout.includes("Bearer"), "must not dump bearer token without --print-mcp");
  assert.ok(!agyMissing.stdout.includes(ANTIGRAVITY_TOKEN));

  // --print-mcp prints only that coder's client block.
  const agyPrint = await cli(["wt", "add", "pt", "antigravity", "feat/agy", "--done", "d", "--repo", repo, "--print-mcp"], url, REPO_DIR, { ...tokens, ...claude.env });
  assert.equal(agyPrint.status, 0, agyPrint.out);
  assert.ok(agyPrint.stdout.includes('"serverUrl":'), agyPrint.stdout);
  assert.ok(!agyPrint.stdout.includes('"url":'), agyPrint.stdout);
  assert.ok(agyPrint.stdout.includes(`Bearer ${ANTIGRAVITY_TOKEN}`));

  // --write-mcp writes .mcp.json and does not dump raw Bearer token without --print-mcp.
  const writeMcp = await cli(["wt", "add", "pt", "claude-code", "feat/cc", "--done", "d", "--repo", repo, "--write-mcp"], url, REPO_DIR, { ...tokens, ...claude.env });
  assert.equal(writeMcp.status, 0, writeMcp.out);
  assert.ok(!writeMcp.stdout.includes("Bearer"), "--write-mcp should not dump bearer token without --print-mcp");

  // Antigravity configured, Claude NOT configured: antigravity reports configured; claude-code prints hint (no Bearer).
  const agyHome = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-agy-home-")));
  const configDir = join(agyHome, ".gemini", "antigravity");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "mcp_config.json"),
    JSON.stringify({ mcpServers: { board: { serverUrl: STABLE_MCP_URL, headers: { Authorization: `Bearer ${ANTIGRAVITY_TOKEN}` } } } })
  );
  const agyOk = await cli(["wt", "add", "pt", "antigravity", "feat/agy", "--done", "d", "--repo", repo], url, REPO_DIR, { ...tokens, HOME: agyHome });
  assert.equal(agyOk.status, 0, agyOk.out);
  assert.match(agyOk.stdout, /Board access: already configured \(Antigravity\)\./);
  assert.ok(!agyOk.stdout.includes("Bearer"));

  const ccMissing = await cli(["wt", "add", "pt", "claude-code", "feat/cc2", "--done", "d", "--repo", repo, "--path", join(agyHome, "wt-cc2")], url, REPO_DIR, { ...tokens, HOME: agyHome });
  assert.equal(ccMissing.status, 0, ccMissing.out);
  assert.match(ccMissing.stdout, /Board access not detected; run `agent-board mcp claude-code` or pass --print-mcp\./);
  assert.ok(!ccMissing.stdout.includes("Bearer"), "claude-code should not dump bearer token without --print-mcp");

  // Backward compatibility: old wt add invocation with all existing flags and no --print-mcp exits 0.
  const compat = await cli(
    ["wt", "add", "pt", "claude-code", "feat/compat", "--done", "tests pass", "--repo", repo, "--base", "main", "--owns", "README.md", "--forbid", "AGENTS.md", "--path", join(agyHome, "wt-compat")],
    url,
    REPO_DIR,
    { ...tokens, HOME: agyHome }
  );
  assert.equal(compat.status, 0, compat.out);
  assert.ok(!compat.stdout.includes("Bearer"));
});

test("wt add counts a local .mcp.json only when its URL and token match", async (t) => {
  const { board } = makeBoard();
  const repo = makeRepo();
  board.createProject({ id: "p", name: "P", repoPath: repo });
  board.createThread({ id: "pt", topic: "x", projectId: "p" });
  const url = await serve(t, board);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-home-")));
  const tokens = { BOARD_TOKENS_PATH: tokensPath(), HOME: home };
  const wt = `${repo}-claude-code`;

  // First create the worktree with no MCP configured -> prints 1-line hint (no Bearer).
  const first = await cli(["wt", "add", "pt", "claude-code", "feat/local", "--done", "d", "--repo", repo], url, REPO_DIR, tokens);
  assert.equal(first.status, 0, first.out);
  assert.match(first.stdout, /Board access not detected/);
  assert.ok(!first.stdout.includes("Bearer"));

  // Stale .mcp.json with wrong token -> still prints 1-line hint.
  writeFileSync(
    join(wt, ".mcp.json"),
    JSON.stringify({ mcpServers: { "agent-board": { type: "http", url: STABLE_MCP_URL, headers: { Authorization: "Bearer stale-token" } } } })
  );
  const stale = await cli(["wt", "add", "pt", "claude-code", "feat/local", "--done", "d", "--repo", repo], url, REPO_DIR, tokens);
  assert.equal(stale.status, 0, stale.out);
  assert.match(stale.stdout, /Board access not detected/);

  // Matching .mcp.json -> reports configured.
  writeFileSync(
    join(wt, ".mcp.json"),
    JSON.stringify({ mcpServers: { "agent-board": { type: "http", url: STABLE_MCP_URL, headers: { Authorization: `Bearer ${CLAUDE_CODE_TOKEN}` } } } })
  );
  const matched = await cli(["wt", "add", "pt", "claude-code", "feat/local", "--done", "d", "--repo", repo], url, REPO_DIR, tokens);
  assert.equal(matched.status, 0, matched.out);
  assert.match(matched.stdout, /Board access: already configured \(\.mcp\.json\)\./);
  assert.doesNotMatch(matched.stdout, /Board access not detected/);
});

test("mcp defaults to stable URL and prints only the chosen coder's client block", async () => {
  const env: Record<string, string> = { ...GIT_ENV, BOARD_TOKENS_PATH: tokensPath() };
  delete env.BOARD_URL;
  const res = await new Promise<{ status: number | null; out: string; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(join(REPO_DIR, "node_modules", ".bin", "tsx"), [CLI, "mcp", "claude-code"], { cwd: REPO_DIR, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out: stdout + stderr, stdout, stderr }));
  });
  assert.equal(res.status, 0, res.out);
  assert.ok(res.stdout.includes(`"url": "${STABLE_MCP_URL}"`), res.stdout);
  assert.ok(!res.stdout.includes(`"serverUrl":`), res.stdout);
  assert.ok(res.stdout.includes(`Bearer ${CLAUDE_CODE_TOKEN}`), res.stdout);
  assert.ok(!res.stdout.includes(ANTIGRAVITY_TOKEN), res.stdout);
});

test("mcp --dev antigravity switches Antigravity block to the dev port with no stable URL or Claude Code block", async () => {
  const devMcpUrl = `http://127.0.0.1:${DEV_PORT}/mcp`;
  const env: Record<string, string> = { ...GIT_ENV, BOARD_TOKENS_PATH: tokensPath() };
  delete env.BOARD_URL;
  const res = await new Promise<{ status: number | null; out: string; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(join(REPO_DIR, "node_modules", ".bin", "tsx"), [CLI, "mcp", "--dev", "antigravity"], { cwd: REPO_DIR, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out: stdout + stderr, stdout, stderr }));
  });
  assert.equal(res.status, 0, res.out);
  assert.ok(!res.stdout.includes(`"url":`), res.stdout);
  assert.ok(res.stdout.includes(`"serverUrl": "${devMcpUrl}"`), res.stdout);
  assert.ok(!res.stdout.includes(STABLE_MCP_URL), `stable URL leaked into --dev output:\n${res.stdout}`);
  assert.ok(res.stdout.includes(`Bearer ${ANTIGRAVITY_TOKEN}`), res.stdout);
  assert.ok(!res.stdout.includes(CLAUDE_CODE_TOKEN), res.stdout);
});

test("mcp --dev omits coder to default to first coder, BOARD_URL overrides --dev, and unknown coder exits 2", async () => {
  const devMcpUrl = `http://127.0.0.1:${DEV_PORT}/mcp`;
  const firstCoder = loadConfig().coders[0];
  const runMcp = (args: string[], extraEnv: Record<string, string> = {}) => {
    const env: Record<string, string> = { ...GIT_ENV, BOARD_TOKENS_PATH: tokensPath(), ...extraEnv };
    if (!("BOARD_URL" in extraEnv)) delete env.BOARD_URL;
    return new Promise<{ status: number | null; out: string; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(join(REPO_DIR, "node_modules", ".bin", "tsx"), [CLI, "mcp", ...args], { cwd: REPO_DIR, env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, out: stdout + stderr, stdout, stderr }));
    });
  };

  const omitted = await runMcp(["--dev"]);
  assert.equal(omitted.status, 0, omitted.out);
  assert.ok(omitted.stdout.includes(`"url": "${devMcpUrl}"`), omitted.stdout);
  assert.ok(!omitted.stdout.includes(`"serverUrl":`), omitted.stdout);
  assert.ok(omitted.stdout.includes(`Bearer ${firstCoder.token}`), omitted.stdout);

  const override = await runMcp(["--dev", "antigravity"], { BOARD_URL: "http://127.0.0.1:4999" });
  assert.equal(override.status, 0, override.out);
  assert.ok(!override.stdout.includes(`"url":`), override.stdout);
  assert.ok(override.stdout.includes(`"serverUrl": "http://127.0.0.1:4999/mcp"`), override.stdout);
  assert.ok(!override.stdout.includes(devMcpUrl), override.stdout);

  const unknown = await runMcp(["no-such-coder"]);
  assert.equal(unknown.status, 2, unknown.out);
  assert.match(unknown.stderr, /unknown coder/i);
});

test("wt-projects.test.ts reads the board port from config instead of hardcoding the default", () => {
  const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const hardcoded = `127.0.0.1:${"4787"}`;
  assert.equal(src.includes(hardcoded), false, `found hardcoded ${hardcoded} in tests/wt-projects.test.ts`);
});
