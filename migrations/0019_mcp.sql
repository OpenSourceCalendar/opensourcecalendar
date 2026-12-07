-- MCP keys: a business's own AI agent signs in with one. Only the SHA-256 hash is stored; the key is shown once.
-- A key acts as the sign-in that made it (app_id + user_id). client_id is set when a White-label agency made the
-- key with one of its clients open: the key then opens that client's calendar, checked on every call exactly like
-- the X-Client header. No foreign key on user_id: a self-hosted install's owner ('owner') has no users row; keys are
-- deleted in the same batch that deletes a sign-in (accounts/client-users.ts).
CREATE TABLE mcp_keys (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('booking', 'full')),
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX mcp_keys_owner ON mcp_keys (app_id, user_id);

-- Rate limits for the MCP doors: one row per thing counted per hour (or per day: `hour` is then the day's first
-- hour). Rows older than two days are deleted by the cron. Network addresses are stored as keyed hashes only.
CREATE TABLE mcp_counters (
  bucket TEXT NOT NULL,
  hour INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (bucket, hour)
) WITHOUT ROWID;
