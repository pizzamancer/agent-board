import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashToken, initOwnerToken, isOwnerToken, loadOwnerHash } from "../src/owner-token.js";

const tmpPath = () => join(mkdtempSync(join(tmpdir(), "owner-token-")), "sub", "owner-token.sha256");

test("owner-token init: writes only a 64-hex hash with mode 0600, never the token", () => {
  const path = tmpPath();
  const token = initOwnerToken(path);
  const stored = readFileSync(path, "utf8");
  assert.match(stored.trim(), /^[0-9a-f]{64}$/);
  assert.equal(stored.includes(token), false);
  assert.equal(stored.trim(), hashToken(token));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(loadOwnerHash(path), hashToken(token));
});

test("owner-token init: refuses to overwrite without rotate; rotate invalidates the old token", () => {
  const path = tmpPath();
  const first = initOwnerToken(path);
  assert.throws(() => initOwnerToken(path), /--rotate/);
  assert.equal(isOwnerToken(first, loadOwnerHash(path)), true);
  const second = initOwnerToken(path, true);
  assert.notEqual(second, first);
  assert.equal(isOwnerToken(first, loadOwnerHash(path)), false);
  assert.equal(isOwnerToken(second, loadOwnerHash(path)), true);
});

test("isOwnerToken: wrong, short, empty token and missing/malformed hash are all rejected", () => {
  const hash = hashToken("owner-secret");
  assert.equal(isOwnerToken("owner-secret", hash), true);
  assert.equal(isOwnerToken("owner-secreT", hash), false);
  assert.equal(isOwnerToken("o", hash), false);
  assert.equal(isOwnerToken("", hash), false);
  assert.equal(isOwnerToken("owner-secret", null), false);
  assert.equal(isOwnerToken("owner-secret", "abc"), false);
});

test("loadOwnerHash: missing or malformed file gives null", () => {
  const path = tmpPath();
  assert.equal(loadOwnerHash(path), null);
  const bad = join(mkdtempSync(join(tmpdir(), "owner-token-")), "bad");
  writeFileSync(bad, "not-a-hash\n");
  assert.equal(loadOwnerHash(bad), null);
});
