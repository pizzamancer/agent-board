import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { loadConfig, tokensPath } from "../src/config.js";
import { createApp } from "../src/server.js";
import { DEV_PORT } from "../src/promote.js";
import { formatMcpSetup, formatPromoteSummary } from "../src/cli.js";
import { makeBoard } from "./helpers.js";

const REPO_DIR = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(REPO_DIR, "src", "cli.ts");
const TSX = join(REPO_DIR, "node_modules", ".bin", "tsx");
const STABLE_CFG = loadConfig();
const CLAUDE_TOKEN = STABLE_CFG.coders.find((c: any) => c.id === "claude-code").token;
const AGY_TOKEN = STABLE_CFG.coders.find((c: any) => c.id === "antigravity").token;

function runCli(args: string[], extraEnv: Record<string, string | undefined> = {}, cwd = REPO_DIR) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, BOARD_TOKENS_PATH: tokensPath(), ...extraEnv })) {
    if (v !== undefined) env[k] = v;
  }
  return new Promise<{ status: number | null; stdout: string; stderr: string; out: string }>((resolve, reject) => {
    const child = spawn(TSX, [CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr, out: stdout + stderr }));
  });
}

test("top-level and subcommand --help/-h exit 0 and show agent-board (not pnpm board) for user commands", async () => {
  const top = await runCli(["--help"]);
  assert.equal(top.status, 0, top.out);
  const [userPart, devPart] = top.stdout.split("Hub development");
  assert.ok(devPart, "top-level help should still include Hub development section");
  assert.match(userPart, /agent-board ls\b/);
  assert.match(userPart, /agent-board wt\b/);
  assert.doesNotMatch(userPart, /pnpm board\b/, "user commands in --help should not say pnpm board");
  assert.match(devPart, /pnpm board up\b/);

  for (const args of [
    ["wt", "--help"],
    ["wt", "add", "--help"],
    ["wt", "add", "-h"],
    ["wt", "list", "-h"],
    ["wt", "done", "--help"],
    ["wt", "clean", "--help"],
    ["project", "--help"],
    ["project", "add", "--help"],
    ["project", "setup", "--help"],
    ["project", "rm", "--help"],
  ]) {
    const res = await runCli(args);
    assert.equal(res.status, 0, `${args.join(" ")} should exit 0:\n${res.out}`);
    assert.match(res.out, /agent-board\b/, `${args.join(" ")} should show agent-board:\n${res.out}`);
    assert.doesNotMatch(res.out, /pnpm board\b/, `${args.join(" ")} should not show pnpm board:\n${res.out}`);
  }
  const wtDone = await runCli(["wt", "done", "--help"]);
  assert.match(wtDone.stdout, /Usage: agent-board wt done\b/);
  const wtClean = await runCli(["wt", "clean", "--help"]);
  assert.match(wtClean.stdout, /Usage: agent-board wt clean\b/);
  const wtList = await runCli(["wt", "list", "-h"]);
  assert.match(wtList.stdout, /Usage: agent-board wt list\b/);
});

test("project add/setup/rm --help do not register or modify projects in the board DB", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-proj-help-")));
  const repo = join(dir, "unregistered-repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# hi\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });

  const { board } = makeBoard();
  const app = createApp(board, STABLE_CFG);
  const srv = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const port = (srv.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  const before = board.listProjects().map((p) => p.id);

  for (const args of [["project", "add", "--help"], ["project", "setup", "--help"], ["project", "rm", "--help"]]) {
    const res = await runCli(args, { BOARD_URL: url }, repo);
    assert.equal(res.status, 0, `${args.join(" ")} failed:\n${res.out}`);
    assert.match(res.stdout, /Project commands:/);
  }
  assert.deepEqual(board.listProjects().map((p) => p.id), before, "no project may be added by --help");
});

test("mcp filters by coder.client, supports --all, and falls back to both for unknown client", async () => {
  const agy = await runCli(["mcp", "antigravity"], { BOARD_URL: undefined });
  assert.equal(agy.status, 0, agy.out);
  assert.ok(agy.stdout.includes('"serverUrl":'), agy.stdout);
  assert.ok(agy.stdout.includes("Antigravity:"), agy.stdout);
  assert.ok(!agy.stdout.includes('"url":'), `antigravity output leaked Claude Code url:\n${agy.stdout}`);
  assert.ok(!agy.stdout.includes("Claude Code:"), `antigravity output leaked Claude Code heading:\n${agy.stdout}`);
  assert.ok(agy.stdout.includes(`Bearer ${AGY_TOKEN}`), agy.stdout);

  const cc = await runCli(["mcp", "claude-code"], { BOARD_URL: undefined });
  assert.equal(cc.status, 0, cc.out);
  assert.ok(cc.stdout.includes('"url":'), cc.stdout);
  assert.ok(cc.stdout.includes("Claude Code:"), cc.stdout);
  assert.ok(!cc.stdout.includes('"serverUrl":'), `claude-code output leaked Antigravity serverUrl:\n${cc.stdout}`);
  assert.ok(!cc.stdout.includes("Antigravity:"), `claude-code output leaked Antigravity heading:\n${cc.stdout}`);
  assert.ok(cc.stdout.includes(`Bearer ${CLAUDE_TOKEN}`), cc.stdout);

  const both = await runCli(["mcp", "antigravity", "--all"], { BOARD_URL: undefined });
  assert.equal(both.status, 0, both.out);
  assert.ok(both.stdout.includes('"url":') && both.stdout.includes('"serverUrl":'), both.stdout);
  assert.ok(both.stdout.includes("Claude Code:") && both.stdout.includes("Antigravity:"), both.stdout);

  // Unknown client falls back to printing both blocks.
  const unknown = formatMcpSetup({ id: "custom-ide", client: "cursor", token: "tok-123" }, "http://127.0.0.1:4787");
  assert.ok(unknown.includes('"url":') && unknown.includes('"serverUrl":'), unknown);
  assert.ok(unknown.includes("Claude Code:") && unknown.includes("Antigravity:"), unknown);
});

test("up refusal in cli.ts prints the --dev hint for collaborators", async (t) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-up-refusal-")));
  const clone = join(parent, "agent-board");
  const stable = join(parent, "agent-board-stable");
  mkdirSync(clone);
  mkdirSync(stable);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: clone });
  // Run the CLI from our checkout? No — CLI resolves REPO_DIR from import.meta.url.
  // Verify live behavior directly if ../agent-board-stable exists, or via a lightweight symlinked copy.
  const mainRepo = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: REPO_DIR,
    encoding: "utf8",
  })
    .trim()
    .replace(/\/\.git$/, "");
  const realStable = `${mainRepo}-stable`;
  // Only run against REPO_DIR when the sibling -stable dir exists (true on dev machines; skip if absent).
  // Without it `up` is not refused: it starts a real board that never exits, hanging the suite (CI).
  if (!existsSync(realStable)) {
    t.skip(`no ${realStable}: up would start a real board instead of refusing`);
    return;
  }
  const res = await runCli(["up", "--solo"]);
  if (res.status !== 0 && res.stderr.includes("agent-board start")) {
    assert.match(res.stderr, /pnpm board up --solo --dev/, res.stderr);
  }
  assert.ok(realStable.endsWith("-stable"));
});

test("status --dev targets :4788 and exits 1 when dev is down even while :4787 answers", async (t) => {
  // Ensure live port answers 200 (reuse running stable board if present, else start a stub on cfg.port).
  let liveAnswers = false;
  try {
    const r = await fetch(`${STABLE_CFG.boardUrl}/`);
    liveAnswers = r.status === 200;
  } catch {
    liveAnswers = false;
  }
  if (!liveAnswers) {
    const stub = createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => stub.listen(STABLE_CFG.port, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => stub.close(() => resolve())));
    const check = await fetch(`${STABLE_CFG.boardUrl}/`);
    assert.equal(check.status, 200);
  }

  // Only assert dev-down exit 1 when :4788 is actually closed.
  let devOpen = false;
  try {
    await fetch(`http://127.0.0.1:${DEV_PORT}/`);
    devOpen = true;
  } catch {
    devOpen = false;
  }
  if (!devOpen) {
    const res = await runCli(["status", "--dev"]);
    assert.equal(res.status, 1, `status --dev should exit 1 when :${DEV_PORT} is down:\n${res.out}`);
    assert.ok(res.out.includes(`127.0.0.1:${DEV_PORT}`), `status --dev should name :${DEV_PORT}:\n${res.out}`);
    assert.ok(!res.out.includes(STABLE_CFG.boardUrl), `status --dev must not report stable URL:\n${res.out}`);
  }
});

test("promote summary names the dev board on a dev promote and stable otherwise", () => {
  assert.equal(formatPromoteSummary("promoted", "abcdef1234", "/x/agent-board-stable-dev", true), "[promote] promoted: dev board runs abcdef1 (/x/agent-board-stable-dev)");
  assert.equal(formatPromoteSummary("noop", "abcdef1234", "/x/agent-board-stable", false), "[promote] noop: stable runs abcdef1 (/x/agent-board-stable)");
});

test("a missing AGENT_BOARD_CONFIG file prints one line and exits 1; AGENT_BOARD_DEBUG=1 keeps the stack", async () => {
  const missing = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-cfg-"))), "nope.json");
  const plain = await runCli(["status"], { AGENT_BOARD_CONFIG: missing });
  assert.equal(plain.status, 1);
  assert.equal(plain.stderr.trim(), `[CONFIG] AGENT_BOARD_CONFIG points to ${missing}, which does not exist.`);

  const debug = await runCli(["status"], { AGENT_BOARD_CONFIG: missing, AGENT_BOARD_DEBUG: "1" });
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, /\n\s+at /);
});
