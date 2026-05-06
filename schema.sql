-- ============================================================================
-- Bets — D1 schema
-- ============================================================================
-- Apply locally:   npx wrangler d1 execute rai-bets --file=schema.sql --local
-- Apply to prod:   npx wrangler d1 execute rai-bets --file=schema.sql --remote
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
  id                 TEXT PRIMARY KEY,
  google_sub         TEXT UNIQUE,
  email              TEXT UNIQUE,
  name               TEXT NOT NULL,
  initial            TEXT NOT NULL,         -- single character for chip, e.g. 'N', 'S'
  avatar_url         TEXT,
  email_verified_at  INTEGER,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER
);

CREATE TABLE IF NOT EXISTS workspaces (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  invite_policy  TEXT NOT NULL DEFAULT 'anyone', -- 'anyone' | 'moderators' | 'owners'
  created_at     INTEGER NOT NULL,
  created_by     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id  TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member',  -- 'owner' | 'member'
  joined_at     INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  token         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  workspace_id  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used     INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_used    INTEGER,
  revoked_at   INTEGER
);

CREATE TABLE IF NOT EXISTS invites (
  token         TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  used_at       INTEGER,
  expires_at    INTEGER NOT NULL       -- 7 days from creation
);

CREATE TABLE IF NOT EXISTS access_requests (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  invite_token  TEXT,
  workspace_id  TEXT,
  source        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  emailed_at    INTEGER
);

CREATE TABLE IF NOT EXISTS workspace_tags (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  key           TEXT NOT NULL,
  name          TEXT NOT NULL,
  color         TEXT NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  archived_at   INTEGER,
  UNIQUE(workspace_id, key)
);

CREATE TABLE IF NOT EXISTS personal_tags (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  key          TEXT NOT NULL,
  name         TEXT NOT NULL,
  color        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  archived_at  INTEGER,
  UNIQUE(user_id, key)
);

CREATE TABLE IF NOT EXISTS bet_personal_tags (
  bet_id           TEXT NOT NULL,
  user_id          TEXT NOT NULL,
  personal_tag_id  TEXT NOT NULL,
  PRIMARY KEY (bet_id, user_id, personal_tag_id)
);

CREATE TABLE IF NOT EXISTS bets (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  title         TEXT NOT NULL,
  why           TEXT,
  dri           TEXT NOT NULL,        -- user_id, or 'joint'
  conviction    TEXT NOT NULL,        -- 'high' | 'medium' | 'speculative'
  tag           TEXT NOT NULL,
  stage         TEXT NOT NULL,        -- triage|exploring|committed|in_flight|shipped|archive
  deadline      TEXT,                 -- ISO YYYY-MM-DD or NULL
  learning      TEXT,
  edit_policy   TEXT NOT NULL DEFAULT 'workspace', -- 'workspace'|'creator'|'assigned'|'locked'
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER,              -- soft delete so partner sees the change on next poll
  created_by    TEXT NOT NULL,
  updated_by    TEXT NOT NULL
);

-- For listing a workspace board
CREATE INDEX IF NOT EXISTS bets_ws_stage ON bets(workspace_id, stage);
-- For incremental sync (?since=)
CREATE INDEX IF NOT EXISTS bets_ws_updated ON bets(workspace_id, updated_at);
-- For auth lookups
CREATE INDEX IF NOT EXISTS tokens_user ON auth_tokens(user_id);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_token ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS users_google_sub ON users(google_sub);
CREATE INDEX IF NOT EXISTS users_email ON users(email);
CREATE INDEX IF NOT EXISTS access_requests_email ON access_requests(email);
CREATE INDEX IF NOT EXISTS workspace_tags_ws ON workspace_tags(workspace_id, archived_at);
CREATE INDEX IF NOT EXISTS personal_tags_user ON personal_tags(user_id, archived_at);
CREATE INDEX IF NOT EXISTS bet_personal_tags_user ON bet_personal_tags(user_id, bet_id);
