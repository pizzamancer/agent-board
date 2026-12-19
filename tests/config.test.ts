import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnv, configPath, ensureTokens, loadConfig } from "../src/config.js";

const REPO_CONFIG = fileURLToPath(new URL("../agents.json", import.meta.url));

/** A tokens path inside a fresh temp dir, with a parent folder that does not exist yet. */
function freshTokensPath(): string {
  return join(mkdtempSync(join(tmpdir(), "board-tokens-")), "nested", "tokens.json");
}

test("config: the committed agents.json carries no tokens", () => {
  const raw = readFileSync(REPO_CONFIG, "utf8");
  assert.doesNotMatch(raw, /"(human)?[tT]oken"\s*:/, "tokens belong in ~/.agent-board/tokens.json");
});

test("config: first run generates a distinct random token per agent, stored 0600", () => {
  const path = freshTokensPath();
  const cfg = loadConfig(REPO_CONFIG, path);
  const all = [cfg.humanToken, cfg.verifier.token, ...cfg.coders.map((c: any) => c.token)];
  for (const tok of all) assert.match(tok, /^[a-z-]+-[0-9a-f]{36}$/);
  assert.equal(new Set(all).size, all.length, "no two agents share a token");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).human, cfg.humanToken);
});

test("config: a second load reuses the stored tokens", () => {
  const path = freshTokensPath();
  const first = loadConfig(REPO_CONFIG, path);
  const second = loadConfig(REPO_CONFIG, path);
  assert.equal(second.humanToken, first.humanToken);
  assert.deepEqual(
    second.coders.map((c: any) => c.token),
    first.coders.map((c: any) => c.token)
  );
});

test("config: ensureTokens keeps existing tokens and only fills the missing ones", () => {
  const path = freshTokensPath();
  ensureTokens(["human"], path);
  writeFileSync(path, JSON.stringify({ human: "kept-human", extra: "kept-extra" }));
  const tokens = ensureTokens(["human", "new-coder"], path);
  assert.equal(tokens.human, "kept-human");
  assert.equal(tokens.extra, "kept-extra", "tokens for agents no longer configured are left alone");
  assert.match(tokens["new-coder"], /^new-coder-[0-9a-f]{36}$/);
});

// --- AGENT_BOARD_CONFIG override ---------------------------------------------

/** Writes a sandbox agents.json in a fresh temp dir and returns its path. */
function sandboxConfig(): string {
  const path = join(mkdtempSync(join(tmpdir(), "board-cfg-")), "sandbox.json");
  const cfg = {
    port: 4999,
    boardUrl: "http://127.0.0.1:4999",
    dbPath: "/tmp/sandbox-board.db",
    coders: [{ id: "sandbox-coder", client: "claude" }],
  };
  writeFileSync(path, JSON.stringify(cfg));
  return path;
}

/** Runs fn with AGENT_BOARD_CONFIG set (or removed when value is undefined), then restores it. */
function withConfigEnv<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env.AGENT_BOARD_CONFIG;
  if (value === undefined) delete process.env.AGENT_BOARD_CONFIG;
  else process.env.AGENT_BOARD_CONFIG = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.AGENT_BOARD_CONFIG;
    else process.env.AGENT_BOARD_CONFIG = saved;
  }
}

test("config: AGENT_BOARD_CONFIG loads the sandbox port, dbPath and coders", () => {
  const path = sandboxConfig();
  const cfg = withConfigEnv(path, () => loadConfig(undefined, freshTokensPath()));
  assert.equal(cfg.port, 4999);
  assert.equal(cfg.dbPath, "/tmp/sandbox-board.db");
  assert.deepEqual(
    cfg.coders.map((c: any) => c.id),
    ["sandbox-coder"]
  );
  assert.match(cfg.coders[0].token, /^sandbox-coder-[0-9a-f]{36}$/);
});

test("config: a relative AGENT_BOARD_CONFIG resolves against the current folder", () => {
  const path = sandboxConfig();
  const rel = relative(process.cwd(), path);
  assert.equal(configPath({ AGENT_BOARD_CONFIG: rel }), path);
});

test("config: an empty or blank AGENT_BOARD_CONFIG means unset", () => {
  assert.equal(configPath({ AGENT_BOARD_CONFIG: "" }), REPO_CONFIG);
  assert.equal(configPath({ AGENT_BOARD_CONFIG: "   " }), REPO_CONFIG);
});

test("config: unset AGENT_BOARD_CONFIG falls back to the repo agents.json", () => {
  assert.equal(configPath({}), REPO_CONFIG);
  const cfg = withConfigEnv(undefined, () => loadConfig(undefined, freshTokensPath()));
  assert.equal(cfg.port, JSON.parse(readFileSync(REPO_CONFIG, "utf8")).port);
});

test("config: a missing AGENT_BOARD_CONFIG file fails and names the path", () => {
  const missing = join(tmpdir(), "no-such-dir-board", "agents.json");
  assert.throws(() => configPath({ AGENT_BOARD_CONFIG: missing }), (err: Error) => {
    assert.match(err.message, /AGENT_BOARD_CONFIG/);
    assert.ok(err.message.includes(missing), err.message);
    return true;
  });
  assert.throws(() => withConfigEnv(missing, () => loadConfig(undefined, freshTokensPath())), /AGENT_BOARD_CONFIG/);
});

test("config: childEnv keeps an absolute AGENT_BOARD_CONFIG only when asked", () => {
  const path = sandboxConfig();
  const rel = relative(process.cwd(), path);
  const base = { AGENT_BOARD_CONFIG: rel, PORT: "1", OTHER: "x" };
  assert.deepEqual(childEnv(base, true), { AGENT_BOARD_CONFIG: path, PORT: "1", OTHER: "x" });
  assert.deepEqual(childEnv(base, false), { PORT: "1", OTHER: "x" });
  assert.deepEqual(childEnv({ OTHER: "x" }, true), { OTHER: "x" }, "unset stays unset");
  assert.deepEqual(childEnv({ AGENT_BOARD_CONFIG: " ", OTHER: "x" }, true), { OTHER: "x" }, "blank is dropped");
});
