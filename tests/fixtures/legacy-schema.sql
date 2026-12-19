PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS system_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO system_state (key, value) VALUES ('halted', '0');

CREATE TABLE IF NOT EXISTS threads (
  id                  TEXT PRIMARY KEY,
  topic               TEXT NOT NULL,
  constraints         TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  max_posts           INTEGER NOT NULL DEFAULT 24,
  max_tokens          INTEGER NOT NULL DEFAULT 120000,
  max_usd             REAL NOT NULL DEFAULT 0.60,
  auto_turns          INTEGER NOT NULL DEFAULT 0,
  max_auto_turns      INTEGER NOT NULL DEFAULT 6,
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
  created_at    INTEGER NOT NULL DEFAULT (unixepoch())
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

CREATE TABLE IF NOT EXISTS claims (
  path       TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  thread_id  TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  note       TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER NOT NULL DEFAULT (unixepoch())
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
  PRIMARY KEY (thread_id, agent_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
  body,
  content='posts',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS posts_ai AFTER INSERT ON posts BEGIN
  INSERT INTO posts_fts(rowid, body) VALUES (new.id, new.body);
END;
