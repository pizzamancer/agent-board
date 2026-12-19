import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board.js";

export const LEAD = "claude-code";
export const REVIEWER = "antigravity";
export const WORKER = "w1";

/**
 * Creates a Board on a fresh temp DB with the stall monitor timer off.
 * @returns the board plus a raw connection to the same file, for backdating rows and reading state
 */
export function makeBoard(): { board: Board; raw: Database.Database } {
  const dbPath = join(mkdtempSync(join(tmpdir(), "agent-board-test-")), "board.db");
  const board = new Board(dbPath, [WORKER], { enabled: false }, [LEAD, REVIEWER]);
  const raw = new Database(dbPath);
  return { board, raw };
}

/**
 * Shifts every timestamp of a thread (thread, posts, briefs) into the past.
 * @param raw - raw connection to the board DB
 * @param threadId - thread to shift
 * @param seconds - how far back to move them
 */
export function backdate(raw: Database.Database, threadId: string, seconds: number) {
  raw.prepare("UPDATE threads SET created_at = created_at - ? WHERE id = ?").run(seconds, threadId);
  raw.prepare("UPDATE posts SET created_at = created_at - ? WHERE thread_id = ?").run(seconds, threadId);
  raw.prepare("UPDATE briefs SET updated_at = updated_at - ? WHERE thread_id = ?").run(seconds, threadId);
}

/**
 * Lists post bodies of a thread, oldest first.
 * @returns array of { author_id, body }
 */
export function postsOf(raw: Database.Database, threadId: string) {
  return raw
    .prepare("SELECT author_id, body FROM posts WHERE thread_id = ? ORDER BY id")
    .all(threadId) as Array<{ author_id: string; body: string }>;
}
