import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Where the owner token's SHA-256 lives. Only the hash is stored, so an agent that reads this file
 * still cannot sign approvals. Outside the repo and outside agents.json on purpose.
 */
export const DEFAULT_OWNER_HASH_PATH = join(homedir(), ".agent-board", "owner-token.sha256");
const HASH_RE = /^[0-9a-f]{64}$/;

/** Resolves the hash file path: env override (tests, custom setups) or the default. */
export function ownerHashPath(): string {
  return process.env.BOARD_OWNER_HASH_PATH || DEFAULT_OWNER_HASH_PATH;
}

/**
 * Hashes a token for storage and comparison.
 * @param token - the plaintext owner token
 * @returns lowercase hex SHA-256
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Says whether a presented bearer token is the owner token, comparing digests in constant time.
 * @param token - the presented token (any length)
 * @param ownerHash - stored hex SHA-256, or null when no owner token is set up
 * @returns true only when a hash is configured and the token hashes to it
 */
export function isOwnerToken(token: string, ownerHash: string | null | undefined): boolean {
  if (!token || !ownerHash || !HASH_RE.test(ownerHash)) return false;
  return timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(ownerHash, "hex"));
}

/**
 * Reads the stored owner hash.
 * @param path - hash file path
 * @returns the hex hash, or null when the file is missing or malformed
 */
export function loadOwnerHash(path: string = ownerHashPath()): string | null {
  if (!existsSync(path)) return null;
  const hash = readFileSync(path, "utf8").trim().toLowerCase();
  return HASH_RE.test(hash) ? hash : null;
}

/**
 * Generates a new owner token and stores only its hash (mode 0600).
 * @param path - hash file path
 * @param rotate - replace an existing hash; without it an existing file is an error
 * @returns the plaintext token, to show the owner once
 */
export function initOwnerToken(path: string = ownerHashPath(), rotate = false): string {
  if (existsSync(path) && !rotate) {
    throw new Error(`${path} already exists. Rerun with --rotate to replace it (the old token stops working).`);
  }
  const token = `owner-${randomBytes(24).toString("hex")}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${hashToken(token)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}
