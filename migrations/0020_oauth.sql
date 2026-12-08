-- MCP sign-in with an "Allow" click (OAuth 2.1). Request ids, codes and tokens are random, given out once, and stored
-- only as SHA-256 hashes. A grant acts as the sign-in that clicked Allow (app_id + user_id), like an MCP key; what it can
-- open is decided on every call, never stored here. No foreign key on user_id: a self-hosted install's owner ('owner')
-- has no users row; grants and their codes and tokens are deleted in the same batch that deletes a sign-in
-- (accounts/client-users.ts). Old rows are cleaned by the cron (cleanUpLinks in accounts/store.ts).

-- An app that registered itself (dcr, id 'oc_…') or whose metadata document we fetched (cimd, id = its https address).
-- For cimd, name and redirect_uris are the last good copy; fetched_at is when it was read, failed_at the last failed try.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dcr', 'cimd')),
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL, -- JSON array
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  fetched_at INTEGER,
  failed_at INTEGER
);

-- A checked authorize request waiting for the person to sign in and click Allow or Cancel. 10 minutes, used once.
-- Not tied to a sign-in until consent.
CREATE TABLE oauth_requests (
  id_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('bookings', 'calendar')),
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- One row per Allow. first_token_at is set at the code exchange; a grant is listed (and counted toward the 20 per
-- sign-in) only after it. One live grant per app, sign-in and resource: a new Allow revokes the old one in the same batch,
-- and the two hosts each keep their own.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  app_id TEXT NOT NULL CHECK (app_id IN ('app_hosted', 'app_standalone')),
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('bookings', 'calendar')),
  resource TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  first_token_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX oauth_grants_owner ON oauth_grants (app_id, user_id);
CREATE INDEX oauth_grants_client ON oauth_grants (client_id);
CREATE UNIQUE INDEX oauth_grants_one_live ON oauth_grants (client_id, app_id, user_id, resource) WHERE revoked_at IS NULL;

-- The one-time code handed back after Allow. 2 minutes, used once (a guarded UPDATE); a second use revokes its grant.
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX oauth_codes_grant ON oauth_codes (grant_id);

-- Access (1 hour) and refresh (60 days from last use) tokens. An access token and the refresh token issued with it
-- share `pair`; `prev_pair` is the pair of the refresh token that was swapped for this one (NULL for the first), so a
-- replayed refresh token can be told from a retry: its successor has, or hasn't, been used (first_used_at).
-- killed_at: an unused refresh token replaced by a retry of the one before it. Never usable again; shown more than
-- 60 seconds after the kill it revokes the grant (whoever retried may have been a thief). Kept until its own expiry.
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  pair TEXT NOT NULL,
  prev_pair TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  first_used_at INTEGER,
  superseded_at INTEGER,
  killed_at INTEGER
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_prev_pair ON oauth_tokens (prev_pair);
CREATE INDEX oauth_tokens_pair ON oauth_tokens (pair);
