import Database from "better-sqlite3";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type Stance = "propose" | "support" | "challenge" | "synthesize" | "question";
export type BriefStatus = "active" | "ready_for_verify" | "verified" | "changes_requested";

export interface Thread {
  id: string;
  topic: string;
  constraints: string;
  status: "open" | "done" | "closed";
  max_posts: number;
  max_tokens: number;
  max_usd: number;
  auto_turns: number;
  max_auto_turns: number;
  summary: string;
  summary_through_id: number;
  last_stall_nudge_at: number;
  created_at: number;
  project_id: string;
}

export interface Project {
  id: string;
  name: string;
  repo_path: string;
  base_branch: string;
  high_risk_files: string[];
  /** Repo-specific rules for agents, served by board_read; empty when none. */
  rules: string;
  created_at: number;
}

export interface ProjectSummary extends Project {
  open_count: number;
  done_count: number;
  closed_count: number;
}

export interface Post {
  id: number;
  thread_id: string;
  parent_id: number | null;
  author_id: string;
  stance: Stance;
  body: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  created_at: number;
  /** Non-null unix epoch when hidden by the owner in dashboard views (display-only). */
  hidden_at?: number | null;
  /** Set by read() on [idea] posts only. */
  idea?: IdeaInfo;
}

/** What a post hide/unhide change reports and broadcasts. */
export interface PostVisibilityUpdate {
  id: number;
  thread_id: string;
  hidden: boolean;
  hidden_at: number | null;
}

export type IdeaState = "open" | "done";

/** An [idea]'s state; sha is the full merge commit of a done idea, else null. */
export interface IdeaInfo {
  status: IdeaState;
  sha: string | null;
}

/** What an idea status change reports and broadcasts. */
export interface IdeaUpdate extends IdeaInfo {
  post_id: number;
  thread_id: string;
}

/** An open idea as `board next` lists it. */
export interface IdeaPost {
  id: number;
  thread_id: string;
  author_id: string;
  body: string;
  created_at: number;
}

export interface FloorLease {
  thread_id: string;
  agent_id: string;
  base_post_id: number;
  focus_hint: string;
  assigned_by: string;
  expires_at: number;
}

export interface Claim {
  /** Always set on board rows; optional so callers can describe a legacy, unscoped claim. */
  project_id?: string;
  path: string;
  agent_id: string;
  thread_id: string;
  note: string;
  claimed_at: number;
}

export interface Brief {
  thread_id: string;
  agent_id: string;
  worktree: string;
  base_ref: string;
  owns: string[];
  must_not_touch: string[];
  done_when: string;
  status: BriefStatus;
  updated_at: number;
  /** Commit the newest verdict was recorded for (lowercase hex); null when none was given. */
  reviewed_sha?: string | null;
  /** The thread's project; present on rows from listBriefs and upsertBrief. */
  project_id?: string;
}

/** Thread/project filter accepted by listClaims and listBriefs; a bare string is a thread id. */
export type ScopeFilter = string | { threadId?: string; projectId?: string };

/**
 * The hub's own project: every legacy thread and claim lands here, and it can't be removed. Fresh
 * installs name it "agent-board (hub)" so users can tell it apart from their own repos.
 */
export const DEFAULT_PROJECT_ID = "agent-board";

/** High-risk files of the hub's own repo (AGENTS.md "Risk tiers"), seeded on the default project. */
export const HUB_HIGH_RISK_FILES = [
  "src/server.ts",
  "src/board.ts",
  "src/schema.sql",
  "src/promote.ts",
  "src/config.ts",
  "src/owner-token.ts",
  "agents.json",
  "AGENTS.md",
  "templates/BOARD.md",
];

/** A post is an idea when its body starts with the [idea] tag; a mid-body mention doesn't count. */
export const IDEA_TAG_RE = /^\s*\[idea\]/i;
/** An owner [hold] or [approved] wakes a thread's waiters without an @mention; leading tag only, as for [approved] gating. */
const OWNER_CONTROL_TAG_RE = /^\s*\[(?:hold|approved)\]/i;
/** Longest thread topic the API accepts (server.ts ThreadSchema). */
export const TOPIC_MAX_CHARS = 300;

/**
 * Says whether a post body is an [idea].
 * @param body - post body
 * @returns true when the body starts with [idea], in any case
 */
export function isIdeaBody(body: string): boolean {
  return IDEA_TAG_RE.test(body);
}

/**
 * Builds a thread topic from an idea: its first non-empty line without the tag, plus a link back
 * to the post, cut so the whole topic fits TOPIC_MAX_CHARS.
 * @param idea - the idea post
 * @returns the topic
 */
export function ideaTopic(idea: { id: number; thread_id: string; body: string }): string {
  const firstLine =
    idea.body
      .replace(IDEA_TAG_RE, "")
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? `Idea #${idea.id}`;
  const suffix = ` (from ${idea.thread_id} #${idea.id})`;
  const room = TOPIC_MAX_CHARS - suffix.length;
  const head = firstLine.length > room ? `${firstLine.slice(0, room - 1).trimEnd()}…` : firstLine;
  return head + suffix;
}

/**
 * High-risk files of a newly registered project: its BOARD.md rulebook and the AGENTS.md/CLAUDE.md
 * that point agents at it. Keep in step with DEFAULT_HIGH_RISK_CSV in ui.html.
 */
export const DEFAULT_PROJECT_HIGH_RISK_FILES = ["BOARD.md", "AGENTS.md", "CLAUDE.md"];

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Longest project rules text accepted; board_read sends it on every read. */
export const MAX_RULES_LENGTH = 8000;

/**
 * Validates a project's rules text.
 * @param rules - rules as given
 * @returns the rules unchanged
 * @throws when longer than MAX_RULES_LENGTH
 */
function checkRules(rules: string): string {
  if (rules.length > MAX_RULES_LENGTH) {
    throw new Error(`Project rules are ${rules.length} characters; the limit is ${MAX_RULES_LENGTH}`);
  }
  return rules;
}

export const DEFAULT_STALL_SEC = 900;
export const DEFAULT_REVIEW_STALL_SEC = 600;
/** A commit sha or unique prefix (7-40 hex), so nothing git would read as a ref, flag or revision expression gets through. */
export const SHA_RE = /^[0-9a-fA-F]{7,40}$/;

const SYSTEM_AUTHORS = new Set(["coordinator", "compactor", "verifier", "monitor"]);

export interface MonitorOptions {
  enabled?: boolean;
  stallSec?: number;
  /** Quiet time before a `ready_for_verify` brief counts as stalled; reviews run longer. */
  reviewStallSec?: number;
  checkIntervalSec?: number;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,})\b/g,
  /\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  /\b(Bearer\s+[A-Za-z0-9._-]{24,})\b/gi,
  /\b((?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)([^\s"']{12,})(["']?)/gi,
];

export function scrubSecrets(text: string): { clean: string; redacted: boolean } {
  let clean = text;
  let redacted = false;
  for (const rx of SECRET_PATTERNS) {
    clean = clean.replace(rx, (...args) => {
      redacted = true;
      return typeof args[3] === "string" && args.length >= 6
        ? `${args[1]}[REDACTED]${args[3]}`
        : "[REDACTED]";
    });
  }
  return { clean, redacted };
}

export function expandPath(p: string): string {
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

/**
 * Canonical form of a directory path: real path with on-disk letter case when it exists,
 * else the resolved path, never with a trailing separator.
 * @param p - path, `~/` allowed
 * @returns canonical absolute path
 */
export function canonicalDir(p: string): string {
  const abs = expandPath(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * Turns a claim/brief/high-risk path into a clean repo-relative path.
 * Relative paths lose "./", doubled slashes and "." segments but keep a trailing "/" and globs.
 * Absolute paths inside one of `roots` (the repo and its worktrees) become relative to that root.
 * @param raw - path as an agent or the owner typed it
 * @param roots - canonical absolute roots of the project's repo and worktrees
 * @returns the repo-relative path
 * @throws when the path is empty, the repo root itself, or escapes the repo
 */
export function normalizeRepoPath(raw: string, roots: string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty path");
  let rel = trimmed;
  if (isAbsolute(trimmed)) {
    const abs = canonicalAbs(trimmed);
    const root = roots.find((r) => abs.startsWith(r + sep));
    if (!root) throw new Error(`Path "${trimmed}" is outside project repo "${roots[0] ?? "?"}"`);
    rel = relative(root, abs) + (trimmed.endsWith("/") ? "/" : "");
  }
  const norm = posix.normalize(rel).replace(/^(\.\/)+/, "");
  if (norm === "." || norm === "./" || norm === "/" || norm === "") {
    throw new Error(`Path "${trimmed}" names the repo root, not a file`);
  }
  if (norm === ".." || norm.startsWith("../")) {
    throw new Error(`Path "${trimmed}" is outside project repo "${roots[0] ?? "?"}"`);
  }
  return norm;
}

/** Resolves an absolute path, following symlinks of its longest existing ancestor. */
function canonicalAbs(p: string): string {
  let head = resolve(p);
  const missing: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    missing.unshift(basename(head));
    head = dirname(head);
  }
  let real = head;
  try {
    real = realpathSync.native(head);
  } catch {
    // keep the resolved path
  }
  return resolve(real, ...missing);
}

/**
 * Finds the main repo root of the checkout holding `dir` (resolving a worktree to its main repo).
 * @returns the canonical root, or null when `dir` isn't in a git repo
 */
export function mainRepoRoot(dir: string): string | null {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return canonicalDir(dirname(common));
  } catch {
    return null;
  }
}

/** Lists a repo's worktree paths (main checkout included), canonical; empty on any git failure. */
export function gitWorktrees(repo: string): string[] {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => canonicalDir(l.slice("worktree ".length)));
  } catch {
    return [];
  }
}

/**
 * Lowercases a name into a project slug ([a-z0-9-]).
 * @returns the slug, or "project" when nothing usable remains
 */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

export class Board {
  private db: Database.Database;
  private dbPath: string;
  private bus = new EventEmitter();
  private workerIds: Set<string>;
  private coderIds: Set<string>;
  private assignableIds: Set<string>;
  private expiryTimer: NodeJS.Timeout;
  private monitorTimer?: NodeJS.Timeout;

  constructor(
    dbPath = "~/.agent-board/board.db",
    workerIds: string[] = [],
    monitorOpts: MonitorOptions = {},
    coderIds: string[] = []
  ) {
    const resolved = expandPath(dbPath);
    mkdirSync(dirname(resolved), { recursive: true });
    this.db = new Database(resolved);
    this.dbPath = resolved;
    const schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url));
    this.db.exec(readFileSync(schemaPath, "utf8"));
    this.migrate();

    this.workerIds = new Set(workerIds);
    this.coderIds = new Set(coderIds);
    this.assignableIds = new Set([...workerIds, "verifier"]);
    this.bus.setMaxListeners(200);

    this.expiryTimer = setInterval(() => {
      if (this.purgeExpiredLeases() > 0) this.bus.emit("floor.updated", { expired: true });
    }, 5_000);
    this.expiryTimer.unref();

    if (monitorOpts.enabled !== false) {
      const stallSec = monitorOpts.stallSec ?? DEFAULT_STALL_SEC;
      const reviewStallSec = monitorOpts.reviewStallSec ?? DEFAULT_REVIEW_STALL_SEC;
      const intervalMs = (monitorOpts.checkIntervalSec ?? 15) * 1000;
      this.monitorTimer = setInterval(
        () => this.checkStalledThreads(stallSec, reviewStallSec),
        intervalMs
      );
      this.monitorTimer.unref();
    }
  }

  /**
   * Brings a DB up to the projects schema, idempotently: seeds the default project, adds
   * threads.project_id, rebuilds claims keyed by (project_id, path), and installs the triggers
   * that stand in for a project foreign key. A DB that holds threads and still needs migrating is
   * first copied to `<db>.pre-projects-<ts>.bak`, since older code can't run on the new claims key.
   */
  private migrate() {
    const hasColumn = (table: string, col: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
        (c) => c.name === col
      );
    const threadsNeedIt = !hasColumn("threads", "project_id");
    const claimsNeedIt = !hasColumn("claims", "project_id");
    const threadsSql =
      (
        this.db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
          .get() as { sql: string } | undefined
      )?.sql ?? "";
    const threadsNeedDone = !threadsSql.includes("'done'");
    const hasData =
      (this.db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n > 0;
    if ((threadsNeedIt || claimsNeedIt) && hasData) this.backup("pre-projects");
    else if (threadsNeedDone && hasData) this.backup("pre-done-status");

    // PRAGMA foreign_keys is a silent no-op inside a transaction; toggle it outside when rebuilding
    // threads so DROP TABLE threads does not cascade-delete posts/briefs/claims/cursors/floor_leases.
    if (threadsNeedDone) this.db.pragma("foreign_keys = OFF");
    try {
      this.db.transaction(() => {
        // Additive with a default, so older code still runs on the DB and no backup is needed.
        if (!hasColumn("projects", "rules")) {
          this.db.exec("ALTER TABLE projects ADD COLUMN rules TEXT NOT NULL DEFAULT ''");
        }
        if (!hasColumn("briefs", "reviewed_sha")) {
          this.db.exec("ALTER TABLE briefs ADD COLUMN reviewed_sha TEXT");
        }
        if (!hasColumn("posts", "hidden_at")) {
          this.db.exec("ALTER TABLE posts ADD COLUMN hidden_at INTEGER");
        }
        const hubRoot =
          mainRepoRoot(dirname(fileURLToPath(import.meta.url))) ??
          canonicalDir(dirname(fileURLToPath(import.meta.url)));
        this.db
          .prepare(
            `INSERT OR IGNORE INTO projects (id, name, repo_path, base_branch, high_risk_files)
             VALUES (?, 'agent-board (hub)', ?, 'main', ?)`
          )
          .run(DEFAULT_PROJECT_ID, hubRoot, JSON.stringify(HUB_HIGH_RISK_FILES));

        if (threadsNeedIt) {
          this.db.exec(
            `ALTER TABLE threads ADD COLUMN project_id TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}'`
          );
        }
        if (threadsNeedDone) {
          const colList = (
            this.db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>
          )
            .map((c) => c.name)
            .join(", ");
          this.db.exec(`
            CREATE TABLE threads_new (
              id                  TEXT PRIMARY KEY,
              topic               TEXT NOT NULL,
              constraints         TEXT NOT NULL DEFAULT '',
              status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'closed')),
              max_posts           INTEGER NOT NULL DEFAULT 80,
              max_tokens          INTEGER NOT NULL DEFAULT 120000,
              max_usd             REAL NOT NULL DEFAULT 0.60,
              auto_turns          INTEGER NOT NULL DEFAULT 0,
              max_auto_turns      INTEGER NOT NULL DEFAULT 12,
              summary             TEXT NOT NULL DEFAULT '',
              summary_through_id  INTEGER NOT NULL DEFAULT 0,
              last_stall_nudge_at INTEGER NOT NULL DEFAULT 0,
              created_at          INTEGER NOT NULL DEFAULT (unixepoch()),
              project_id          TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}'
            );
            INSERT INTO threads_new (${colList}) SELECT ${colList} FROM threads;
            DROP TABLE threads;
            ALTER TABLE threads_new RENAME TO threads;
          `);
        }
        if (claimsNeedIt) {
          // claims is a leaf table (nothing references it), so dropping it cascades nowhere.
          this.db.exec(`
            CREATE TABLE claims_new (
              project_id TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}',
              path       TEXT NOT NULL,
              agent_id   TEXT NOT NULL,
              thread_id  TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
              note       TEXT NOT NULL DEFAULT '',
              claimed_at INTEGER NOT NULL DEFAULT (unixepoch()),
              PRIMARY KEY (project_id, path)
            );
            INSERT INTO claims_new (project_id, path, agent_id, thread_id, note, claimed_at)
              SELECT COALESCE((SELECT t.project_id FROM threads t WHERE t.id = c.thread_id), '${DEFAULT_PROJECT_ID}'),
                     c.path, c.agent_id, c.thread_id, c.note, c.claimed_at
              FROM claims c;
            DROP TABLE claims;
            ALTER TABLE claims_new RENAME TO claims;
          `);
        }
        const ideaTableSql =
          (
            this.db
              .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'idea_status'")
              .get() as { sql: string } | undefined
          )?.sql ?? "";
        if (ideaTableSql.includes("(status = 'done') = (sha IS NOT NULL)")) {
          // idea_status is a leaf table (nothing references it), so rebuilding it cascades nowhere.
          this.db.exec(`
            CREATE TABLE idea_status_new (
              post_id    INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
              status     TEXT NOT NULL CHECK (status IN ('open', 'done')),
              sha        TEXT,
              set_by     TEXT NOT NULL,
              updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
              CHECK (status = 'done' OR sha IS NULL)
            );
            INSERT INTO idea_status_new (post_id, status, sha, set_by, updated_at)
              SELECT post_id, status, sha, set_by, updated_at FROM idea_status;
            DROP TABLE idea_status;
            ALTER TABLE idea_status_new RENAME TO idea_status;
          `);
        }
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
          CREATE TRIGGER IF NOT EXISTS threads_project_fk_insert BEFORE INSERT ON threads
          WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
          BEGIN SELECT RAISE(ABORT, 'Unknown project'); END;
          CREATE TRIGGER IF NOT EXISTS threads_project_fk_update BEFORE UPDATE OF project_id ON threads
          WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
          BEGIN SELECT RAISE(ABORT, 'Unknown project'); END;
        `);
        if (threadsNeedDone) {
          const fkErrors = this.db.pragma("foreign_key_check") as unknown[];
          if (fkErrors.length > 0) {
            throw new Error(`Foreign key check failed during threads migration (${fkErrors.length} error(s))`);
          }
        }
      })();
    } finally {
      if (threadsNeedDone) this.db.pragma("foreign_keys = ON");
    }
  }

  /**
   * Copies the whole DB to `<db>.<label>-<timestamp>.bak` with VACUUM INTO (synchronous, a
   * consistent snapshot even under WAL).
   * @param label - what the backup is for, e.g. "pre-projects"
   * @returns the backup file path
   */
  private backup(label: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = `${this.dbPath}.${label}-${stamp}.bak`;
    this.db.prepare("VACUUM INTO ?").run(target);
    console.log(`[BOARD] Backed up the database to ${target}`);
    return target;
  }

  // --- Projects ---

  /**
   * Parses a projects row's JSON column.
   * @returns the project with high_risk_files as an array
   */
  private parseProject<T extends { high_risk_files: unknown }>(row: T): T & { high_risk_files: string[] } {
    return { ...row, high_risk_files: JSON.parse(String(row.high_risk_files || "[]")) };
  }

  /**
   * Lists every project with its open and closed thread counts, the hub's own project first.
   * @returns project summaries
   */
  listProjects(): ProjectSummary[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM threads t WHERE t.project_id = p.id AND t.status = 'open') AS open_count,
                (SELECT COUNT(*) FROM threads t WHERE t.project_id = p.id AND t.status = 'done') AS done_count,
                (SELECT COUNT(*) FROM threads t WHERE t.project_id = p.id AND t.status = 'closed') AS closed_count
         FROM projects p
         ORDER BY (p.id = ?) DESC, p.name COLLATE NOCASE`
      )
      .all(DEFAULT_PROJECT_ID) as Array<ProjectSummary & { high_risk_files: string }>;
    return rows.map((r) => this.parseProject(r));
  }

  /** Loads one project, or undefined. */
  getProject(id: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | (Project & { high_risk_files: string })
      | undefined;
    return row ? this.parseProject(row) : undefined;
  }

  /** Loads a project or throws "Project not found". */
  private requireProject(id: string): Project {
    const project = this.getProject(id);
    if (!project) throw new Error(`Project not found: ${id}`);
    return project;
  }

  /**
   * Finds the project registered for a repo, by canonical path.
   * @param repoPath - main repo root (any spelling; canonicalized here)
   * @returns the project, or undefined
   */
  findProjectByRepoPath(repoPath: string): Project | undefined {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE repo_path = ?")
      .get(canonicalDir(repoPath)) as (Project & { high_risk_files: string }) | undefined;
    return row ? this.parseProject(row) : undefined;
  }

  /**
   * Proposes a free project id from a folder or display name, suffixing -2, -3... when taken.
   * @returns an unused slug
   */
  suggestProjectId(name: string): string {
    const base = slugify(name);
    let id = base;
    for (let n = 2; this.getProject(id); n++) id = `${base}-${n}`;
    return id;
  }

  /**
   * Registers a repo as a project and, by default, opens its `<id>-general` thread
   * (suffixed when that id is taken). Writes nothing outside the board DB.
   * @returns the project and the general thread's id (null when not created)
   */
  createProject(input: {
    id: string;
    name: string;
    repoPath: string;
    baseBranch?: string;
    highRiskFiles?: string[];
    rules?: string;
    createGeneralThread?: boolean;
  }): { project: Project; generalThreadId: string | null } {
    const id = input.id.trim();
    if (!PROJECT_ID_RE.test(id)) {
      throw new Error(`Invalid project slug "${input.id}": use lowercase letters, digits and dashes`);
    }
    const rules = checkRules(input.rules ?? "");
    const repoPath = canonicalDir(input.repoPath);
    const roots = [repoPath];
    // TODO: schema.sql still declares DEFAULT '["BOARD.md"]'; unused, since every insert passes the list.
    const highRisk = [
      ...new Set((input.highRiskFiles ?? DEFAULT_PROJECT_HIGH_RISK_FILES).map((f) => normalizeRepoPath(f, roots))),
    ];

    const generalThreadId = this.db.transaction(() => {
      if (this.getProject(id)) throw new Error(`Project "${id}" already exists`);
      const holder = this.findProjectByRepoPath(repoPath);
      if (holder) throw new Error(`Repo ${repoPath} is already registered as "${holder.id}"`);
      this.db
        .prepare(
          `INSERT INTO projects (id, name, repo_path, base_branch, high_risk_files, rules) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.name.trim() || id,
          repoPath,
          input.baseBranch?.trim() || "main",
          JSON.stringify(highRisk),
          rules
        );
      if (input.createGeneralThread === false) return null;
      let threadId = `${id}-general`;
      for (let n = 2; this.threadExists(threadId); n++) threadId = `${id}-general-${n}`;
      this.insertThread({ id: threadId, topic: `${input.name.trim() || id}: general`, projectId: id });
      return threadId;
    })();

    const project = this.requireProject(id);
    this.bus.emit("project.updated", project);
    if (generalThreadId) this.bus.emit("thread.updated", this.requireThread(generalThreadId));
    return { project, generalThreadId };
  }

  /**
   * Changes a project's display name, base branch, high-risk files or rules. The repo path is fixed.
   * Omitted rules are kept; an empty string clears them.
   * @returns the updated project
   */
  updateProject(
    id: string,
    patch: { name?: string; baseBranch?: string; highRiskFiles?: string[]; rules?: string }
  ): Project {
    const current = this.requireProject(id);
    const highRisk = patch.highRiskFiles?.map((f) => normalizeRepoPath(f, [current.repo_path]));
    const rules = patch.rules === undefined ? current.rules : checkRules(patch.rules);
    this.db
      .prepare("UPDATE projects SET name = ?, base_branch = ?, high_risk_files = ?, rules = ? WHERE id = ?")
      .run(
        patch.name?.trim() || current.name,
        patch.baseBranch?.trim() || current.base_branch,
        JSON.stringify(highRisk ?? current.high_risk_files),
        rules,
        id
      );
    const project = this.requireProject(id);
    this.bus.emit("project.updated", project);
    return project;
  }

  /**
   * Removes a project and all of its threads (posts, claims, briefs, leases cascade) from the
   * board DB, after copying the DB to `<db>.pre-delete-<id>-<ts>.bak`. Never touches the repo.
   * @param id - project to remove; the hub's own project can't be removed
   */
  deleteProject(id: string) {
    if (id === DEFAULT_PROJECT_ID) throw new Error(`Project "${id}" cannot be removed`);
    this.requireProject(id);
    this.backup(`pre-delete-${id}`);
    this.db.transaction(() => {
      // Explicit: threads.project_id has no REFERENCES, so nothing cascades from projects.
      this.db.prepare("DELETE FROM threads WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    })();
    this.bus.emit("project.deleted", { id });
  }

  /**
   * Every canonical root a path of this project may sit under: the repo, its git worktrees and
   * the worktrees named in its briefs.
   * @param project - the project
   * @param extra - more roots to accept, e.g. the worktree of a brief being written
   */
  private projectRoots(project: Project, extra: string[] = []): string[] {
    const briefRoots = (
      this.db
        .prepare(
          `SELECT DISTINCT b.worktree FROM briefs b JOIN threads t ON t.id = b.thread_id WHERE t.project_id = ?`
        )
        .all(project.id) as Array<{ worktree: string }>
    ).map((r) => r.worktree);
    const roots = [project.repo_path, ...gitWorktrees(project.repo_path), ...briefRoots, ...extra]
      .filter(Boolean)
      .map((r) => canonicalDir(r));
    return [...new Set(roots)];
  }

  /** Loads the project a thread belongs to, or throws. */
  private projectOfThread(threadId: string): Project {
    return this.requireProject(this.requireThread(threadId).project_id);
  }

  private nowSec(): number {
    return Math.floor(Date.now() / 1000);
  }

  purgeExpiredLeases(): number {
    const info = this.db
      .prepare("DELETE FROM floor_leases WHERE expires_at <= ?")
      .run(this.nowSec());
    return info.changes;
  }

  isHalted(): boolean {
    const row = this.db
      .prepare("SELECT value FROM system_state WHERE key = 'halted'")
      .get() as { value: string } | undefined;
    return row?.value === "1";
  }

  setHalted(halted: boolean) {
    this.db
      .prepare("UPDATE system_state SET value = ? WHERE key = 'halted'")
      .run(halted ? "1" : "0");
    if (halted) {
      this.db.prepare("DELETE FROM floor_leases").run();
      this.bus.emit("system.halted");
      this.bus.emit("floor.updated", { halted: true });
    } else {
      this.bus.emit("system.resumed");
    }
  }

  latestPostId(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM posts")
      .get() as { id: number };
    return row.id;
  }

  /**
   * Lists threads with their activity totals, newest activity first.
   * @param projectId - only this project's threads
   */
  listThreads(projectId?: string) {
    this.purgeExpiredLeases();
    return this.db
      .prepare(
        `SELECT t.*,
                COUNT(DISTINCT p.id) AS post_count,
                COALESCE(SUM(p.input_tokens + p.output_tokens), 0) AS total_tokens,
                COALESCE(SUM(p.cost_usd), 0) AS total_usd,
                MAX(p.created_at) AS last_activity,
                (SELECT COUNT(*) FROM floor_leases fl WHERE fl.thread_id = t.id) AS active_leases
         FROM threads t
         LEFT JOIN posts p ON p.thread_id = t.id
         WHERE (@projectId IS NULL OR t.project_id = @projectId)
         GROUP BY t.id
         ORDER BY COALESCE(last_activity, t.created_at) DESC`
      )
      .all({ projectId: projectId ?? null });
  }

  createThread(input: {
    id: string;
    topic: string;
    constraints?: string;
    maxPosts?: number;
    maxTokens?: number;
    maxUsd?: number;
    maxAutoTurns?: number;
    projectId?: string;
  }) {
    const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
    if (!this.getProject(projectId)) throw new Error(`Unknown project: ${projectId}`);
    this.insertThread(input);
    const thread = this.requireThread(input.id);
    this.bus.emit("thread.updated", thread);
    return thread;
  }

  /** Inserts a thread unless its id exists (an existing thread keeps its project). */
  private insertThread(input: {
    id: string;
    topic: string;
    constraints?: string;
    maxPosts?: number;
    maxTokens?: number;
    maxUsd?: number;
    maxAutoTurns?: number;
    projectId?: string;
  }) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO threads
           (id, topic, constraints, max_posts, max_tokens, max_usd, max_auto_turns, project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.topic,
        input.constraints ?? "",
        input.maxPosts ?? 80,
        input.maxTokens ?? 120_000,
        input.maxUsd ?? 0.6,
        input.maxAutoTurns ?? 12,
        input.projectId ?? DEFAULT_PROJECT_ID
      );
  }

  /** Whether a thread id is taken (thread ids are unique across projects). */
  private threadExists(threadId: string): boolean {
    return this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId) !== undefined;
  }

  extendThread(threadId: string, addPosts = 10, addUsd = 0.5, addTokens = 50_000) {
    this.db
      .prepare(
        `UPDATE threads
         SET status = 'open',
             max_posts = max_posts + ?,
             max_usd = max_usd + ?,
             max_tokens = max_tokens + ?,
             auto_turns = 0
         WHERE id = ?`
      )
      .run(addPosts, addUsd, addTokens, threadId);
    const thread = this.db
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId) as Thread | undefined;
    if (!thread) throw new Error("Thread not found");
    this.bus.emit("thread.updated", thread);
    return thread;
  }

  /**
   * Marks an open thread done (merged and cleaned up, waiting for the owner to review and close):
   * agents can no longer post or take the floor, and floor leases are dropped. Refuses non-open threads.
   * @param threadId - thread to mark done
   * @returns the updated thread
   */
  markDone(threadId: string): Thread {
    const thread = this.db.transaction(() => {
      const current = this.requireThread(threadId);
      if (current.status !== "open") {
        throw new Error(`Thread is ${current.status}; only open threads can be marked done`);
      }
      this.db.prepare("UPDATE threads SET status = 'done' WHERE id = ?").run(threadId);
      this.db.prepare("DELETE FROM floor_leases WHERE thread_id = ?").run(threadId);
      return this.requireThread(threadId);
    })();
    this.bus.emit("thread.updated", thread);
    return thread;
  }

  /**
   * Marks a thread finished by hand: it refuses posts and floor grants until reopened, and its
   * floor leases are dropped so no agent holds a turn in it.
   * @param threadId - thread to close
   * @returns the updated thread
   */
  closeThread(threadId: string): Thread {
    const thread = this.db.transaction(() => {
      this.requireThread(threadId);
      this.markClosed(threadId);
      return this.requireThread(threadId);
    })();
    this.bus.emit("thread.updated", thread);
    return thread;
  }

  /**
   * Reopens a closed thread. Only the status changes: budget and auto-turn count stay as they were,
   * so a thread closed on budget closes again on its next post (use extendThread for more budget).
   * @param threadId - thread to reopen
   * @returns the updated thread
   */
  reopenThread(threadId: string): Thread {
    const thread = this.db.transaction(() => {
      this.requireThread(threadId);
      this.db.prepare("UPDATE threads SET status = 'open' WHERE id = ?").run(threadId);
      return this.requireThread(threadId);
    })();
    this.bus.emit("thread.updated", thread);
    return thread;
  }

  /**
   * Loads a thread or throws "Thread not found".
   * @param threadId - thread to load
   * @returns the thread row
   */
  private requireThread(threadId: string): Thread {
    const thread = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as Thread | undefined;
    if (!thread) throw new Error("Thread not found");
    return thread;
  }

  /**
   * Sets a thread's status to closed and drops its floor leases. Shared by the budget cap and closeThread.
   * @param threadId - thread to close
   */
  private markClosed(threadId: string) {
    this.db.prepare("UPDATE threads SET status = 'closed' WHERE id = ?").run(threadId);
    this.db.prepare("DELETE FROM floor_leases WHERE thread_id = ?").run(threadId);
  }

  post(input: {
    threadId: string;
    authorId: string;
    stance: Stance;
    body: string;
    parentId?: number;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  }): { post: Post; redacted: boolean; bypassAssigned: string[] } {
    const { clean, redacted } = scrubSecrets(input.body);

    const commit = this.db.transaction(() => {
      this.purgeExpiredLeases();

      const thread = this.db
        .prepare("SELECT * FROM threads WHERE id = ?")
        .get(input.threadId) as Thread | undefined;

      if (!thread) throw new Error("Thread not found");
      if (thread.status === "closed") throw new Error("Thread is closed");
      if (thread.status === "done" && input.authorId !== "human") throw new Error("Thread is done");

      const stats = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  MAX(id) AS last_id,
                  COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                  COALESCE(SUM(cost_usd), 0) AS total_usd
           FROM posts WHERE thread_id = ?`
        )
        .get(input.threadId) as {
        cnt: number;
        last_id: number | null;
        total_tokens: number;
        total_usd: number;
      };

      const closeThread = () => this.markClosed(input.threadId);

      if (
        thread.status === "open" &&
        (stats.cnt >= thread.max_posts ||
          stats.total_tokens >= thread.max_tokens ||
          stats.total_usd >= thread.max_usd)
      ) {
        closeThread();
        throw new Error("Thread budget exceeded; thread closed");
      }

      // Back-to-back posts are blocked for debate workers only; a coding agent may post
      // progress while the other agent is quiet.
      if (stats.last_id && this.workerIds.has(input.authorId)) {
        const last = this.db
          .prepare("SELECT author_id FROM posts WHERE id = ?")
          .get(stats.last_id) as { author_id: string };
        if (last.author_id === input.authorId) {
          throw new Error("Consecutive posts by the same agent are blocked");
        }
      }

      const isAgent = input.authorId !== "human" && !SYSTEM_AUTHORS.has(input.authorId);
      if (isAgent && thread.auto_turns >= thread.max_auto_turns) {
        throw new Error(
          `Thread paused: ${thread.auto_turns} agent posts in a row. Wait for the owner to post.`
        );
      }

      const inTok = input.inputTokens ?? 0;
      const outTok = input.outputTokens ?? 0;
      const cost = input.costUsd ?? 0;

      const info = this.db
        .prepare(
          `INSERT INTO posts
             (thread_id, parent_id, author_id, stance, body, model, input_tokens, output_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.threadId,
          input.parentId ?? null,
          input.authorId,
          input.stance,
          clean,
          input.model ?? "",
          inTok,
          outTok,
          cost
        );

      const post = this.db
        .prepare("SELECT * FROM posts WHERE id = ?")
        .get(info.lastInsertRowid) as Post;

      this.db
        .prepare("DELETE FROM floor_leases WHERE thread_id = ? AND agent_id = ?")
        .run(input.threadId, input.authorId);

      // Every agent post counts toward the turn cap; only the human resets it (on open threads).
      let capReached = 0;
      if (isAgent) {
        this.db
          .prepare("UPDATE threads SET auto_turns = auto_turns + 1 WHERE id = ?")
          .run(input.threadId);
        if (thread.auto_turns + 1 >= thread.max_auto_turns) capReached = thread.max_auto_turns;
      } else if (input.authorId === "human" && thread.status === "open") {
        this.db
          .prepare("UPDATE threads SET auto_turns = 0 WHERE id = ?")
          .run(input.threadId);
      }

      // Human @mention bypass grants immediate floor leases (workers + @verifier) on open threads only.
      const bypassAssigned: string[] = [];
      if (input.authorId === "human" && thread.status === "open") {
        for (const aid of this.assignableIds) {
          if (clean.includes(`@${aid}`)) {
            this.db
              .prepare(
                `INSERT OR REPLACE INTO floor_leases
                   (thread_id, agent_id, base_post_id, focus_hint, assigned_by, expires_at)
                 VALUES (?, ?, ?, ?, 'human', ?)`
              )
              .run(
                input.threadId,
                aid,
                post.id,
                "Directly @mentioned by human",
                this.nowSec() + (aid === "verifier" ? 120 : 60)
              );
            bypassAssigned.push(aid);
          }
        }
      }

      if (
        thread.status === "open" &&
        (stats.cnt + 1 >= thread.max_posts ||
          stats.total_tokens + inTok + outTok >= thread.max_tokens ||
          stats.total_usd + cost >= thread.max_usd)
      ) {
        closeThread();
      }

      return { post, bypassAssigned, capReached };
    });

    const { post, bypassAssigned, capReached } = commit();
    this.bus.emit("post.created", post);
    this.bus.emit("floor.updated", { threadId: input.threadId, assigned: bypassAssigned });

    if (capReached) {
      try {
        this.post({
          threadId: input.threadId,
          authorId: "monitor",
          stance: "synthesize",
          body: `[need_human] Agents have posted ${capReached} times in a row since the owner's last post. Agent posts are paused until the owner replies.`,
        });
      } catch {
        // Thread may have closed on budget in the same post
      }
    }
    return { post, redacted, bypassAssigned };
  }

  read(threadId: string, agentId: string, limit = 12, upToId?: number, afterId?: number) {
    this.purgeExpiredLeases();
    const thread = this.db
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId) as Thread | undefined;
    if (!thread) throw new Error("Thread not found");

    // afterId lets an agent that already holds the earlier posts fetch only the new ones.
    const floorId = Math.max(thread.summary_through_id, afterId ?? 0);
    const posts = (
      upToId && upToId > 0
        ? this.db
            .prepare(
              `SELECT * FROM posts
               WHERE thread_id = ? AND id > ? AND id <= ?
               ORDER BY id DESC LIMIT ?`
            )
            .all(threadId, floorId, upToId, limit)
        : this.db
            .prepare(
              `SELECT * FROM posts
               WHERE thread_id = ? AND id > ?
               ORDER BY id DESC LIMIT ?`
            )
            .all(threadId, floorId, limit)
    ).reverse() as Post[];

    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS post_count,
                COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                COALESCE(SUM(cost_usd), 0) AS total_usd
         FROM posts WHERE thread_id = ?`
      )
      .get(threadId) as { post_count: number; total_tokens: number; total_usd: number };

    const leases = this.getActiveLeases(threadId);
    const claims = this.listClaims(threadId);
    const briefs = this.listBriefs(threadId);
    const project = this.getProject(thread.project_id);

    const latestId = posts.at(-1)?.id;
    if (latestId) {
      this.db
        .prepare(
          `INSERT INTO cursors (agent_id, thread_id, last_read_post_id) VALUES (?, ?, ?)
           ON CONFLICT(agent_id, thread_id)
           DO UPDATE SET last_read_post_id = MAX(last_read_post_id, excluded.last_read_post_id)`
        )
        .run(agentId, threadId, latestId);
    }

    return { thread, project, posts: this.withIdeas(posts), totals, leases, claims, briefs };
  }

  updateSummary(threadId: string, summary: string, throughId: number) {
    const { clean } = scrubSecrets(summary);
    this.db
      .prepare(
        `UPDATE threads
         SET summary = ?, summary_through_id = ?
         WHERE id = ? AND summary_through_id < ?`
      )
      .run(clean, throughId, threadId, throughId);
    this.bus.emit("thread.updated", { id: threadId });
  }

  // --- Floor Leases ---

  getActiveLeases(threadId?: string): FloorLease[] {
    this.purgeExpiredLeases();
    return (
      threadId
        ? this.db
            .prepare("SELECT * FROM floor_leases WHERE thread_id = ? ORDER BY expires_at ASC")
            .all(threadId)
        : this.db.prepare("SELECT * FROM floor_leases ORDER BY expires_at ASC").all()
    ) as FloorLease[];
  }

  assignFloor(input: {
    threadId: string;
    agents: string[];
    focusHint: string;
    basePostId: number;
    assignedBy: string;
    ttlSec?: number;
  }): FloorLease[] {
    const ttl = Math.min(Math.max(input.ttlSec ?? 60, 15), 180);
    const expiresAt = this.nowSec() + ttl;

    const tx = this.db.transaction(() => {
      this.purgeExpiredLeases();
      const thread = this.db
        .prepare("SELECT * FROM threads WHERE id = ?")
        .get(input.threadId) as Thread | undefined;
      if (!thread) throw new Error("Thread not found");
      if (thread.status !== "open") {
        throw new Error(thread.status === "done" ? "Thread is done" : "Thread is closed");
      }

      const valid = input.agents.filter((a) => this.assignableIds.has(a));
      if (valid.length === 0) throw new Error("No valid assignable agents specified");

      const onlyVerifier = valid.every((a) => a === "verifier");
      if (input.assignedBy !== "human" && !onlyVerifier && thread.auto_turns >= thread.max_auto_turns) {
        throw new Error("Auto-turn limit reached; waiting for human or coder input");
      }

      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO floor_leases
           (thread_id, agent_id, base_post_id, focus_hint, assigned_by, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const agentId of valid) {
        stmt.run(input.threadId, agentId, input.basePostId, input.focusHint, input.assignedBy, expiresAt);
      }
      return this.getActiveLeases(input.threadId);
    });

    const leases = tx();
    this.bus.emit("floor.updated", { threadId: input.threadId, leases });
    return leases;
  }

  releaseFloor(threadId: string, requesterId: string, targetAgentId?: string) {
    if (requesterId === "human" || requesterId === "coordinator") {
      if (targetAgentId) {
        this.db
          .prepare("DELETE FROM floor_leases WHERE thread_id = ? AND agent_id = ?")
          .run(threadId, targetAgentId);
      } else {
        this.db.prepare("DELETE FROM floor_leases WHERE thread_id = ?").run(threadId);
      }
    } else {
      this.db
        .prepare("DELETE FROM floor_leases WHERE thread_id = ? AND agent_id = ?")
        .run(threadId, requesterId);
    }
    this.bus.emit("floor.updated", { threadId });
  }

  async waitForFloor(agentId: string, timeoutMs = 25_000): Promise<FloorLease | null> {
    if (this.isHalted()) throw new Error("HALTED");

    const fetchMine = () => {
      this.purgeExpiredLeases();
      return this.db
        .prepare(
          `SELECT fl.* FROM floor_leases fl
           JOIN threads t ON t.id = fl.thread_id
           WHERE fl.agent_id = ? AND t.status = 'open'
           ORDER BY fl.expires_at ASC LIMIT 1`
        )
        .get(agentId) as FloorLease | undefined;
    };

    const existing = fetchMine();
    if (existing) return existing;

    return new Promise((resolve, reject) => {
      const onFloor = () => {
        const lease = fetchMine();
        if (!lease) return;
        cleanup();
        resolve(lease);
      };
      const onHalt = () => {
        cleanup();
        reject(new Error("HALTED"));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, Math.min(timeoutMs, 30_000));

      const cleanup = () => {
        clearTimeout(timer);
        this.bus.off("floor.updated", onFloor);
        this.bus.off("system.halted", onHalt);
      };

      this.bus.on("floor.updated", onFloor);
      this.bus.on("system.halted", onHalt);
    });
  }

  // --- Structured File Claims ---

  /**
   * Claims an already-normalized path in a project, refusing one another agent holds there.
   * @param project - the thread's project
   * @param norm - repo-relative path
   */
  private upsertClaimRow(project: Project, norm: string, agentId: string, threadId: string, note = "") {
    const existing = this.db
      .prepare("SELECT * FROM claims WHERE project_id = ? AND path = ?")
      .get(project.id, norm) as Claim | undefined;
    if (existing && existing.agent_id !== agentId) {
      throw new Error(
        `Path "${norm}" is already claimed by ${existing.agent_id} (thread: ${existing.thread_id})`
      );
    }
    this.db
      .prepare(
        `INSERT INTO claims (project_id, path, agent_id, thread_id, note) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, path) DO UPDATE SET thread_id = excluded.thread_id, note = excluded.note, claimed_at = unixepoch()`
      )
      .run(project.id, norm, agentId, threadId, note);
  }

  /**
   * Claims a path in the thread's project. Absolute paths inside the repo or one of its
   * worktrees are stored repo-relative; paths outside it are refused.
   * @returns the thread's claims
   */
  claimPath(path: string, agentId: string, threadId: string, note = ""): Claim[] {
    const project = this.projectOfThread(threadId);
    const norm = normalizeRepoPath(path, this.projectRoots(project));
    this.upsertClaimRow(project, norm, agentId, threadId, note);
    const claims = this.listClaims(threadId);
    this.bus.emit("claim.updated", { threadId, claims });
    return claims;
  }

  /**
   * Releases a claim of the agent's (any agent's for the human).
   * @param path - path as claimed; normalized like claimPath
   * @param agentId - who releases
   * @param projectId - project to release in. Without it (legacy callers) the one project where
   *   the caller holds that path is used; holding it in several is refused as ambiguous.
   */
  releasePath(path: string, agentId: string, projectId?: string) {
    const candidates = (projectId ? [this.requireProject(projectId)] : this.listProjects()).flatMap((project) => {
      try {
        return [{ project, norm: normalizeRepoPath(path, this.projectRoots(project)) }];
      } catch (err) {
        if (projectId) throw err;
        return [];
      }
    });
    const held = this.db.prepare(
      "SELECT 1 FROM claims WHERE project_id = ? AND path = ? AND (agent_id = ? OR ? = 'human')"
    );
    const targets = projectId ? candidates : candidates.filter((c) => held.get(c.project.id, c.norm, agentId, agentId));
    if (targets.length > 1) {
      throw new Error(
        `Path "${path.trim()}" is claimed in several projects (${targets.map((t) => t.project.id).join(", ")}); pass project_id`
      );
    }
    for (const { project, norm } of targets) {
      this.db
        .prepare("DELETE FROM claims WHERE project_id = ? AND path = ? AND (agent_id = ? OR ? = 'human')")
        .run(project.id, norm, agentId, agentId);
    }
    this.bus.emit("claim.updated", { path: targets[0]?.norm ?? path.trim(), projectId: targets[0]?.project.id });
  }

  /**
   * Says which project a thread belongs to, without touching read cursors.
   * @returns the project id; throws "Thread not found"
   */
  threadProjectId(threadId: string): string {
    return this.requireThread(threadId).project_id;
  }

  /**
   * Lists claims, by thread and/or project.
   * @param opts - a thread id (legacy form) or { threadId, projectId }
   */
  listClaims(opts?: ScopeFilter): Claim[] {
    const { threadId, projectId } = typeof opts === "string" ? { threadId: opts, projectId: undefined } : (opts ?? {});
    return this.db
      .prepare(
        `SELECT * FROM claims
         WHERE (@threadId IS NULL OR thread_id = @threadId)
           AND (@projectId IS NULL OR project_id = @projectId)
         ORDER BY project_id, path`
      )
      .all({ threadId: threadId ?? null, projectId: projectId ?? null }) as Claim[];
  }

  // --- Structured Public Briefs ---

  private parseBrief(row: any): Brief {
    return {
      ...row,
      owns: JSON.parse(row.owns || "[]"),
      must_not_touch: JSON.parse(row.must_not_touch || "[]"),
    };
  }

  /**
   * Lists briefs newest first, each with its thread's project_id.
   * @param opts - a thread id (legacy form) or { threadId, projectId }
   */
  listBriefs(opts?: ScopeFilter): Brief[] {
    const { threadId, projectId } = typeof opts === "string" ? { threadId: opts, projectId: undefined } : (opts ?? {});
    const rows = this.db
      .prepare(
        `SELECT b.*, t.project_id FROM briefs b JOIN threads t ON t.id = b.thread_id
         WHERE (@threadId IS NULL OR b.thread_id = @threadId)
           AND (@projectId IS NULL OR t.project_id = @projectId)
         ORDER BY b.updated_at DESC`
      )
      .all({ threadId: threadId ?? null, projectId: projectId ?? null });
    return rows.map((r) => this.parseBrief(r));
  }

  upsertBrief(input: {
    threadId: string;
    agentId: string;
    worktree: string;
    baseRef?: string;
    owns: string[];
    mustNotTouch: string[];
    doneWhen: string;
  }): Brief {
    const project = this.projectOfThread(input.threadId);
    const roots = this.projectRoots(project, [input.worktree.trim()]);
    const owns = input.owns.map((p) => normalizeRepoPath(p, roots));
    const mustNotTouch = input.mustNotTouch.map((p) => normalizeRepoPath(p, roots));

    const tx = this.db.transaction(() => {
      for (const p of owns) {
        this.upsertClaimRow(project, p, input.agentId, input.threadId, "From public brief");
      }

      // An omitted or blank base keeps the brief's stored base (`wt add` set it), else the project's.
      const stored = this.db
        .prepare("SELECT base_ref FROM briefs WHERE thread_id = ? AND agent_id = ?")
        .get(input.threadId, input.agentId) as { base_ref: string } | undefined;
      const baseRef = input.baseRef?.trim() || stored?.base_ref || project.base_branch;

      this.db
        .prepare(
          `INSERT INTO briefs
             (thread_id, agent_id, worktree, base_ref, owns, must_not_touch, done_when, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', unixepoch())
           ON CONFLICT(thread_id, agent_id) DO UPDATE SET
             worktree = excluded.worktree,
             base_ref = excluded.base_ref,
             owns = excluded.owns,
             must_not_touch = excluded.must_not_touch,
             done_when = excluded.done_when,
             status = 'active',
             reviewed_sha = NULL,
             updated_at = unixepoch()`
        )
        .run(
          input.threadId,
          input.agentId,
          input.worktree.trim(),
          baseRef,
          JSON.stringify(owns),
          JSON.stringify(mustNotTouch),
          input.doneWhen.trim()
        );

      return this.db
        .prepare(
          `SELECT b.*, t.project_id FROM briefs b JOIN threads t ON t.id = b.thread_id
           WHERE b.thread_id = ? AND b.agent_id = ?`
        )
        .get(input.threadId, input.agentId);
    });

    const brief = this.parseBrief(tx());
    this.bus.emit("claim.updated", { threadId: input.threadId });
    this.bus.emit("brief.updated", brief);
    return brief;
  }

  /**
   * Sets a brief's status. A verdict records the sha it was given; any other status clears it.
   * @param opts.sha - commit the verdict is for (7-40 hex); ignored for non-verdict statuses
   * @param opts.assignVerifier - give @verifier the floor on ready_for_verify (default true);
   *   the server passes false when no verifier bot is running
   * @returns the updated brief
   */
  setBriefStatus(
    threadId: string,
    targetAgentId: string,
    status: BriefStatus,
    requesterId: string,
    opts: { sha?: string; assignVerifier?: boolean } = {}
  ): Brief {
    const existing = this.db
      .prepare("SELECT * FROM briefs WHERE thread_id = ? AND agent_id = ?")
      .get(threadId, targetAgentId);
    if (!existing) throw new Error(`No brief found for ${targetAgentId} in thread ${threadId}`);

    const isVerdict = status === "verified" || status === "changes_requested";
    if (opts.sha !== undefined && !SHA_RE.test(opts.sha)) {
      throw new Error(`Invalid sha "${opts.sha}": expected 7-40 hex characters`);
    }
    if (isVerdict) {
      const isReviewer = this.coderIds.has(requesterId) && requesterId !== targetAgentId;
      if (requesterId !== "verifier" && requesterId !== "human" && !isReviewer) {
        throw new Error("Only the reviewer, verifier or human can record verdicts");
      }
    } else if (requesterId !== targetAgentId && requesterId !== "human") {
      throw new Error("Only brief owner or human can update brief status");
    }

    this.db
      .prepare(
        "UPDATE briefs SET status = ?, reviewed_sha = ?, updated_at = unixepoch() WHERE thread_id = ? AND agent_id = ?"
      )
      .run(status, isVerdict ? (opts.sha?.toLowerCase() ?? null) : null, threadId, targetAgentId);

    const brief = this.parseBrief(
      this.db
        .prepare("SELECT * FROM briefs WHERE thread_id = ? AND agent_id = ?")
        .get(threadId, targetAgentId)
    );
    this.bus.emit("brief.updated", brief);

    if (status === "ready_for_verify" && opts.assignVerifier !== false) {
      this.assignFloor({
        threadId,
        agents: ["verifier"],
        focusHint: `verify:${targetAgentId}`,
        basePostId: this.latestPostId(),
        assignedBy: requesterId,
        ttlSec: 120,
      });
    }

    return brief;
  }

  /**
   * Drops an agent's claims, unverified briefs and floor leases, in one thread, one project or
   * everywhere.
   * @param agentId - whose work to clear
   * @param threadId - only this thread
   * @param projectId - only this project's threads (ignored when threadId is given)
   */
  clearAgentWork(agentId: string, threadId?: string, projectId?: string) {
    const tx = this.db.transaction(() => {
      if (!threadId && projectId) {
        const inProject = "thread_id IN (SELECT id FROM threads WHERE project_id = ?)";
        this.db.prepare("DELETE FROM claims WHERE agent_id = ? AND project_id = ?").run(agentId, projectId);
        this.db
          .prepare(`DELETE FROM briefs WHERE agent_id = ? AND status != 'verified' AND ${inProject}`)
          .run(agentId, projectId);
        this.db.prepare(`DELETE FROM floor_leases WHERE agent_id = ? AND ${inProject}`).run(agentId, projectId);
      } else if (threadId) {
        this.db.prepare("DELETE FROM claims WHERE agent_id = ? AND thread_id = ?").run(agentId, threadId);
        this.db
          .prepare("DELETE FROM briefs WHERE agent_id = ? AND thread_id = ? AND status != 'verified'")
          .run(agentId, threadId);
        this.db
          .prepare("DELETE FROM floor_leases WHERE agent_id = ? AND thread_id = ?")
          .run(agentId, threadId);
      } else {
        this.db.prepare("DELETE FROM claims WHERE agent_id = ?").run(agentId);
        this.db.prepare("DELETE FROM briefs WHERE agent_id = ? AND status != 'verified'").run(agentId);
        this.db.prepare("DELETE FROM floor_leases WHERE agent_id = ?").run(agentId);
      }
    });
    tx();
    this.bus.emit("claim.updated", { agentId, cleared: true });
    this.bus.emit("brief.updated", { agentId, cleared: true });
    this.bus.emit("floor.updated", { agentId, cleared: true });
  }

  // --- Deterministic @monitor Watchdog ($0 tokens) ---

  /**
   * Posts a [stall_alert] on open threads whose unverified briefs have gone quiet.
   * A brief in review waits `reviewStallSec` and pings the reviewer; others wait `stallSec`.
   * @param stallSec - quiet seconds before an active or changes_requested brief alerts
   * @param reviewStallSec - quiet seconds before a ready_for_verify brief alerts
   */
  checkStalledThreads(stallSec: number, reviewStallSec = DEFAULT_REVIEW_STALL_SEC) {
    if (this.isHalted()) return;
    this.purgeExpiredLeases();
    const now = this.nowSec();

    const rows = this.db
      .prepare(
        `SELECT t.id, t.created_at, t.last_stall_nudge_at,
                MAX(CASE WHEN p.author_id != 'monitor' THEN p.created_at ELSE 0 END) AS last_post_at,
                MAX(b.updated_at) AS last_brief_at
         FROM threads t
         JOIN briefs b ON b.thread_id = t.id
         LEFT JOIN posts p ON p.thread_id = t.id
         WHERE t.status = 'open'
           AND b.status IN ('active', 'ready_for_verify', 'changes_requested')
           AND NOT EXISTS (SELECT 1 FROM floor_leases fl WHERE fl.thread_id = t.id)
         GROUP BY t.id`
      )
      .all() as Array<{
      id: string;
      created_at: number;
      last_stall_nudge_at: number;
      last_post_at: number | null;
      last_brief_at: number | null;
    }>;

    // A brief only counts once its owner has posted: `wt add` seeds it before the lead
    // has read the kickoff, and planning time isn't a stall.
    const hasPosted = this.db.prepare(
      "SELECT 1 FROM posts WHERE thread_id = ? AND author_id = ? LIMIT 1"
    );

    for (const r of rows) {
      const lastWork = Math.max(r.created_at, r.last_post_at ?? 0, r.last_brief_at ?? 0);
      if (now - lastWork < Math.min(stallSec, reviewStallSec)) continue;

      const dueAt = (status: BriefStatus) =>
        lastWork + (status === "ready_for_verify" ? reviewStallSec : stallSec);
      const pending = this.listBriefs(r.id).filter(
        (b) =>
          b.status !== "verified" &&
          dueAt(b.status) <= now &&
          hasPosted.get(r.id, b.agent_id) !== undefined
      );
      // Fire only when some brief became due after the last nudge, so an early coder alert
      // doesn't swallow a later review alert, and nothing repeats on its own.
      if (!pending.some((b) => dueAt(b.status) > r.last_stall_nudge_at)) continue;

      const lines = pending.map(
        (b) => `- **${b.agent_id}** (\`${b.status}\`): done when "${b.done_when}"`
      );
      const nextSteps = pending.map((b) => this.stallNextStep(b.agent_id, b.status));

      try {
        this.db
          .prepare("UPDATE threads SET last_stall_nudge_at = ? WHERE id = ?")
          .run(now, r.id);

        this.post({
          threadId: r.id,
          authorId: "monitor",
          stance: "question",
          body: `[stall_alert] No activity for ${Math.max(1, Math.round((now - lastWork) / 60))}m while briefs remain unverified:\n${lines.join("\n")}\n\nNext step:\n${[...new Set(nextSteps)].join("\n")}\nOr human can @mention an agent / close thread.`,
        });
      } catch {
        // Ignore if thread hit budget cap concurrently
      }
    }
  }

  /**
   * Says who should move a stalled brief: the reviewer for a brief in review, else its owner.
   * @param agentId - brief owner
   * @param status - brief status
   * @returns one "- ..." line for the stall alert
   */
  private stallNextStep(agentId: string, status: BriefStatus): string {
    if (status !== "ready_for_verify") {
      return `- ${agentId} should call \`board_ready_for_verify\`.`;
    }
    const reviewers = [...this.coderIds].filter((id) => id !== agentId);
    const who = reviewers.length > 0 ? reviewers.map((id) => `@${id}`).join(" ") : "the reviewer";
    return `- ${who} should review ${agentId}'s brief and record a verdict with \`board_review\`.`;
  }

  // --- Ideas ---

  /**
   * Marks an [idea] done (optionally with its merge commit), or reopens it. When a sha is given,
   * the caller checks it is real and merged (server.ts does, with git); this only records it.
   * @param postId - the [idea] post
   * @param status - "done" or "open"
   * @param sha - optional full merge sha for "done", ignored for "open"
   * @param by - who changed it
   * @returns the new state, also broadcast as an "idea" SSE event
   */
  setIdeaStatus(postId: number, status: IdeaState, sha: string | null, by: string): IdeaUpdate {
    const idea = this.requireIdea(postId);
    const storedSha = status === "done" ? sha || null : null;
    this.db
      .prepare(
        `INSERT INTO idea_status (post_id, status, sha, set_by, updated_at) VALUES (?, ?, ?, ?, unixepoch())
         ON CONFLICT(post_id) DO UPDATE SET
           status = excluded.status, sha = excluded.sha, set_by = excluded.set_by, updated_at = excluded.updated_at`
      )
      .run(postId, status, storedSha, by);
    const update: IdeaUpdate = { post_id: postId, thread_id: idea.thread_id, status, sha: storedSha };
    this.bus.emit("idea.updated", update);
    return update;
  }

  /**
   * Hides or unhides a post in dashboard views (display-only; preserves audit history and check rules).
   * @param postId - the post id
   * @param hidden - true to hide, false to unhide
   * @returns the updated visibility state, also broadcast as a "post" SSE event
   */
  setPostHidden(postId: number, hidden: boolean): PostVisibilityUpdate {
    const row = this.db
      .prepare("SELECT id, thread_id FROM posts WHERE id = ?")
      .get(postId) as { id: number; thread_id: string } | undefined;
    if (!row) throw new Error(`Post #${postId} not found`);
    if (hidden) {
      this.db
        .prepare("UPDATE posts SET hidden_at = COALESCE(hidden_at, unixepoch()) WHERE id = ?")
        .run(postId);
    } else {
      this.db.prepare("UPDATE posts SET hidden_at = NULL WHERE id = ?").run(postId);
    }
    const updated = this.db
      .prepare("SELECT hidden_at FROM posts WHERE id = ?")
      .get(postId) as { hidden_at: number | null };
    const result: PostVisibilityUpdate = {
      id: row.id,
      thread_id: row.thread_id,
      hidden: updated.hidden_at !== null,
      hidden_at: updated.hidden_at,
    };
    this.bus.emit("post.updated", result);
    return result;
  }

  /**
   * Lists a project's open ideas, oldest first.
   * @param projectId - project whose threads to search
   * @returns open [idea] posts
   */
  listOpenIdeas(projectId: string): IdeaPost[] {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.thread_id, p.author_id, p.body, p.created_at
         FROM posts p
         JOIN threads t ON t.id = p.thread_id
         LEFT JOIN idea_status i ON i.post_id = p.id
         WHERE t.project_id = ? AND COALESCE(i.status, 'open') = 'open' AND p.body LIKE '%[idea]%'
         ORDER BY p.id`
      )
      .all(projectId) as IdeaPost[];
    return rows.filter((p) => isIdeaBody(p.body));
  }

  /**
   * Opens a thread from an open idea, in the idea's project, with a topic that links back to it.
   * The idea stays open until it is marked done.
   * @param postId - the [idea] post
   * @param slug - the new thread's id; refused when taken
   * @returns the new thread
   */
  startThreadFromIdea(postId: number, slug: string): Thread {
    const thread = this.db.transaction(() => {
      const idea = this.requireIdea(postId);
      if (this.ideaStates([postId]).get(postId)?.status === "done") {
        throw new Error(`Idea #${postId} is already done`);
      }
      if (this.threadExists(slug)) throw new Error(`Thread "${slug}" already exists`);
      this.insertThread({ id: slug, topic: ideaTopic(idea), projectId: this.threadProjectId(idea.thread_id) });
      return this.requireThread(slug);
    })();
    this.bus.emit("thread.updated", thread);
    return thread;
  }

  /**
   * Finds the project an [idea] belongs to, so its merge sha can be checked against that repo.
   * @param postId - the [idea] post
   * @returns the project; throws when the post is missing or not an idea
   */
  ideaProject(postId: number): Project {
    const idea = this.requireIdea(postId);
    return this.requireProject(this.threadProjectId(idea.thread_id));
  }

  /**
   * Loads a post that must be an [idea].
   * @param postId - post id
   * @returns the post; throws "Post #N not found" or "Post #N is not an [idea]"
   */
  private requireIdea(postId: number): Post {
    const post = this.db.prepare("SELECT * FROM posts WHERE id = ?").get(postId) as Post | undefined;
    if (!post) throw new Error(`Post #${postId} not found`);
    if (!isIdeaBody(post.body)) throw new Error(`Post #${postId} is not an [idea]`);
    return post;
  }

  /**
   * Reads stored idea states. A post with no row is an open idea.
   * @param postIds - post ids to look up
   * @returns states keyed by post id, only for posts that have a row
   */
  private ideaStates(postIds: number[]): Map<number, IdeaInfo> {
    if (postIds.length === 0) return new Map();
    const rows = this.db
      .prepare(`SELECT post_id, status, sha FROM idea_status WHERE post_id IN (${postIds.map(() => "?").join(",")})`)
      .all(...postIds) as Array<{ post_id: number } & IdeaInfo>;
    return new Map(rows.map((r) => [r.post_id, { status: r.status, sha: r.sha }]));
  }

  /**
   * Adds `idea` to [idea] posts and leaves other posts as they are.
   * @param posts - posts to annotate
   * @returns new post objects
   */
  private withIdeas(posts: Post[]): Post[] {
    const states = this.ideaStates(posts.filter((p) => isIdeaBody(p.body)).map((p) => p.id));
    return posts.map((p) =>
      isIdeaBody(p.body) ? { ...p, idea: states.get(p.id) ?? { status: "open", sha: null } } : p
    );
  }

  // --- Search, Long-Poll, SSE ---

  /**
   * Full-text search over posts.
   * @param projectId - only posts in this project's threads
   */
  search(query: string, limit = 10, projectId?: string): Post[] {
    return this.db
      .prepare(
        `SELECT p.* FROM posts_fts f
         JOIN posts p ON p.id = f.rowid
         JOIN threads t ON t.id = p.thread_id
         WHERE posts_fts MATCH @query
           AND (@projectId IS NULL OR t.project_id = @projectId)
         ORDER BY bm25(posts_fts) LIMIT @limit`
      )
      .all({ query, limit, projectId: projectId ?? null }) as Post[];
  }

  /**
   * Long-polls for posts newer than afterId.
   * @param afterId - only posts with a larger id are returned
   * @param timeoutMs - how long to wait before returning an empty list (max 30s)
   * @param threadId - limit to one thread
   * @param mentionOf - only posts that @mention this agent and were written by someone else; with a
   *   thread, an owner control post (human, led by [hold] or [approved]) counts as a mention too
   * @returns up to 50 matching posts, oldest first
   */
  async wait(
    afterId: number,
    timeoutMs = 25_000,
    threadId?: string,
    mentionOf?: string
  ): Promise<Post[]> {
    if (this.isHalted()) throw new Error("HALTED");

    const mention = mentionOf ? `@${mentionOf}` : null;
    // Owner control tags wake a thread's waiters only in that thread, so a hold elsewhere stays quiet.
    const isOwnerControl = (post: Post) =>
      !!threadId && post.author_id === "human" && OWNER_CONTROL_TAG_RE.test(post.body);
    const matches = (post: Post) =>
      (!threadId || post.thread_id === threadId) &&
      (!mentionOf ||
        (post.author_id !== mentionOf && (post.body.includes(mention!) || isOwnerControl(post))));

    // With a thread (capped at a few hundred posts) one JS rule filters; without one SQL narrows by mention.
    const fetchNew = () =>
      (
        this.db
          .prepare(
            `SELECT * FROM posts
             WHERE id > @afterId
               AND (@threadId IS NULL OR thread_id = @threadId)
               AND (@threadId IS NOT NULL OR @mention IS NULL OR instr(body, @mention) > 0)
             ORDER BY id ASC`
          )
          .all({ afterId, threadId: threadId ?? null, mention }) as Post[]
      )
        .filter(matches)
        .slice(0, 50);

    const existing = fetchNew();
    if (existing.length > 0) return existing;

    return new Promise((resolve, reject) => {
      const onPost = (post: Post) => {
        if (post.id <= afterId) return;
        if (!matches(post)) return;
        cleanup();
        resolve(fetchNew());
      };
      const onHalt = () => {
        cleanup();
        reject(new Error("HALTED"));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve([]);
      }, Math.min(timeoutMs, 30_000));

      const cleanup = () => {
        clearTimeout(timer);
        this.bus.off("post.created", onPost);
        this.bus.off("system.halted", onHalt);
      };

      this.bus.on("post.created", onPost);
      this.bus.on("system.halted", onHalt);
    });
  }

  subscribe(onEvent: (event: string, payload: unknown) => void) {
    const handlers: Array<[string, (...args: any[]) => void]> = [
      ["post.created", (p) => onEvent("post", p)],
      ["post.updated", (p) => onEvent("post", p)],
      ["floor.updated", (f) => onEvent("floor", f)],
      ["thread.updated", (t) => onEvent("thread", t)],
      ["claim.updated", (c) => onEvent("claim", c)],
      ["brief.updated", (b) => onEvent("brief", b)],
      ["idea.updated", (i) => onEvent("idea", i)],
      ["project.updated", (p) => onEvent("project", p)],
      ["project.deleted", (p) => onEvent("project", { ...p, deleted: true })],
      ["system.halted", () => onEvent("halt", { halted: true })],
      ["system.resumed", () => onEvent("halt", { halted: false })],
    ];
    for (const [ev, fn] of handlers) this.bus.on(ev, fn);
    return () => {
      for (const [ev, fn] of handlers) this.bus.off(ev, fn);
    };
  }
}
