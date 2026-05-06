CREATE TABLE IF NOT EXISTS access_requests (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  invite_token  TEXT,
  workspace_id  TEXT,
  source        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  emailed_at    INTEGER
);

CREATE INDEX IF NOT EXISTS access_requests_email ON access_requests(email);
