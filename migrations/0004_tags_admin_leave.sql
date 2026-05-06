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

CREATE INDEX IF NOT EXISTS workspace_tags_ws ON workspace_tags(workspace_id, archived_at);
CREATE INDEX IF NOT EXISTS personal_tags_user ON personal_tags(user_id, archived_at);
CREATE INDEX IF NOT EXISTS bet_personal_tags_user ON bet_personal_tags(user_id, bet_id);
