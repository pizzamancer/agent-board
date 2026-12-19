PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS system_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO system_state (key, value) VALUES ('halted', '0');

-- A registered Git repository. Threads belong to one; claims are keyed per project.
CREATE TABLE IF NOT EXISTS projects (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  repo_path       TEXT NOT NULL UNIQUE,
  base_branch     TEXT NOT NULL DEFAULT 'main',
  high_risk_files TEXT NOT NULL DEFAULT '["BOARD.md"]',
  -- Repo-specific rules agents read through board_read; added by Board.migrate() on older DBs.
  rules           TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

-- threads.project_id and its index and triggers are added by Board.migrate(), so a legacy DB
-- (no project_id column) still loads this file. The project link is enforced by triggers, not
-- REFERENCES: SQLite can't ALTER-add a REFERENCES column with a non-NULL default.
CREATE TABLE IF NOT EXISTS threads (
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
  created_at          INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS posts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id     TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  parent_id     INTEGER REFERENCES posts(id),
  author_id     TEXT NOT NULL,
  stance        TEXT NOT NULL CHECK (stance IN ('propose', 'support', 'challenge', 'synthesize', 'question')),
  body          TEXT NOT NULL,
  model         TEXT NOT NULL DEFAULT '',
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  hidden_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_posts_thread ON posts(thread_id, id);

CREATE TABLE IF NOT EXISTS cursors (
  agent_id          TEXT NOT NULL,
  thread_id         TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  last_read_post_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, thread_id)
);

CREATE TABLE IF NOT EXISTS floor_leases (
  thread_id    TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  agent_id     TEXT NOT NULL,
  base_post_id INTEGER NOT NULL DEFAULT 0,
  focus_hint   TEXT NOT NULL DEFAULT '',
  assigned_by  TEXT NOT NULL DEFAULT 'coordinator',
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (thread_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_leases_agent ON floor_leases(agent_id, expires_at);

-- Fresh DBs only; Board.migrate() rebuilds a legacy claims table into this shape.
CREATE TABLE IF NOT EXISTS claims (
  project_id TEXT NOT NULL DEFAULT 'agent-board',
  path       TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  thread_id  TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  note       TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS briefs (
  thread_id      TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  agent_id       TEXT NOT NULL,
  worktree       TEXT NOT NULL,
  base_ref       TEXT NOT NULL DEFAULT 'main',
  owns           TEXT NOT NULL DEFAULT '[]',
  must_not_touch TEXT NOT NULL DEFAULT '[]',
  done_when      TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'ready_for_verify', 'verified', 'changes_requested')),
  updated_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  -- Commit the newest verdict (board_review) names; cleared when the brief goes back to work or review.
  reviewed_sha   TEXT,
  PRIMARY KEY (thread_id, agent_id)
);

-- Open/done state of [idea] posts. No row means open. A done idea optionally records the merge commit.
CREATE TABLE IF NOT EXISTS idea_status (
  post_id    INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('open', 'done')),
  sha        TEXT,
  set_by     TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (status = 'done' OR sha IS NULL)
);

CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
  body,
  content='posts',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS posts_ai AFTER INSERT ON posts BEGIN
  INSERT INTO posts_fts(rowid, body) VALUES (new.id, new.body);
END;

CREATE TRIGGER IF NOT EXISTS posts_ad AFTER DELETE ON posts BEGIN
  INSERT INTO posts_fts(posts_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
