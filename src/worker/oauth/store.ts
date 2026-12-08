// OAuth sign-in rows (migration 0020). Request ids, codes and tokens are random, given out once, and stored only as
// SHA-256 hashes: these functions take or return the plain value and hash it themselves. Writes that a flow must make
// together (consent: revoke the old grant, insert the new one and its code; the code exchange: a token pair) return
// statements for one db.batch, and each is guarded so it does nothing when the one before it didn't happen.
import { newId, randomToken, sha256Hex } from "../lib/ids";

const MINUTE = 60_000;
export const REQUEST_TTL = 10 * MINUTE;
export const CODE_TTL = 2 * MINUTE;
export const ACCESS_TTL = 60 * MINUTE;
export const REFRESH_TTL = 60 * 24 * 60 * MINUTE;
/** Live grants per sign-in, counted only once they have a token. */
export const MAX_GRANTS = 20;
/** Neutral, like cal_ for keys: a White-label client may one day see them. */
export const PREFIX = { access: "oat_", refresh: "ort_", code: "oac_", request: "orq_" } as const;

export type Scope = "bookings" | "calendar";
export type ClientRow = {
  id: string; kind: "dcr" | "cimd"; name: string; redirect_uris: string[];
  created_at: number; last_used_at: number | null; fetched_at: number | null; failed_at: number | null;
};
export type RequestRow = {
  client_id: string; redirect_uri: string; state: string | null; code_challenge: string; scope: Scope; resource: string;
  created_at: number; expires_at: number; used_at: number | null;
};
export type GrantRow = {
  id: string; client_id: string; app_id: "app_hosted" | "app_standalone"; user_id: string; scope: Scope; resource: string;
  redirect_uri: string; created_at: number; first_token_at: number | null; last_used_at: number | null; revoked_at: number | null;
};
export type CodeRow = {
  grant_id: string; client_id: string; redirect_uri: string; resource: string; code_challenge: string;
  expires_at: number; used_at: number | null;
};
export type TokenRow = {
  grant_id: string; kind: "access" | "refresh"; pair: string; prev_pair: string | null; created_at: number;
  expires_at: number; first_used_at: number | null; superseded_at: number | null;
};
export type NewGrant = {
  clientId: string; appId: GrantRow["app_id"]; userId: string; scope: Scope; resource: string; redirectUri: string;
};

const REQUEST_COLS = "client_id, redirect_uri, state, code_challenge, scope, resource, created_at, expires_at, used_at";
const GRANT_COLS = "id, client_id, app_id, user_id, scope, resource, redirect_uri, created_at, first_token_at, last_used_at, revoked_at";
const CODE_COLS = "grant_id, client_id, redirect_uri, resource, code_challenge, expires_at, used_at";
const TOKEN_COLS = "grant_id, kind, pair, prev_pair, created_at, expires_at, first_used_at, superseded_at";

// Clients

export async function insertClient(db: D1Database, c: Omit<ClientRow, "created_at" | "last_used_at">, now: number): Promise<void> {
  await db.prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at, fetched_at, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(c.id, c.kind, c.name, JSON.stringify(c.redirect_uris), now, c.fetched_at, c.failed_at).run();
}

export async function getClient(db: D1Database, id: string): Promise<ClientRow | null> {
  const row = await db.prepare("SELECT id, kind, name, redirect_uris, created_at, last_used_at, fetched_at, failed_at FROM oauth_clients WHERE id = ?")
    .bind(id).first<Omit<ClientRow, "redirect_uris"> & { redirect_uris: string }>();
  return row && { ...row, redirect_uris: JSON.parse(row.redirect_uris) as string[] };
}

/** A metadata document fetched and checked: stores it as the client's good copy, new or replacing the last one.
 * Never touches a registered (dcr) row; their ids can't be addresses anyway. */
export async function saveCimdClient(db: D1Database, c: { id: string; name: string; redirect_uris: string[] }, now: number): Promise<void> {
  await db.prepare(
    `INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at, fetched_at, failed_at) VALUES (?1, 'cimd', ?2, ?3, ?4, ?4, NULL)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at, failed_at = NULL
     WHERE oauth_clients.kind = 'cimd'`,
  ).bind(c.id, c.name, JSON.stringify(c.redirect_uris), now).run();
}

/** A fetch of a known metadata document failed: remembered so it isn't retried for a while. The good copy stays. */
export async function markCimdFailed(db: D1Database, id: string, now: number): Promise<void> {
  await db.prepare("UPDATE oauth_clients SET failed_at = ? WHERE id = ? AND kind = 'cimd'").bind(now, id).run();
}

// Pending requests

/** Stores a checked request and returns its id (orq_…), the only time the id exists in the clear. */
export async function createRequest(db: D1Database, r: Omit<RequestRow, "created_at" | "expires_at" | "used_at">, now: number): Promise<string> {
  const id = `${PREFIX.request}${randomToken()}`;
  await db.prepare(`INSERT INTO oauth_requests (id_hash, ${REQUEST_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
    .bind(await sha256Hex(id), r.client_id, r.redirect_uri, r.state, r.code_challenge, r.scope, r.resource, now, now + REQUEST_TTL).run();
  return id;
}

/** The request behind this id while it is unused and unexpired, or null. */
export async function findRequest(db: D1Database, id: string, now: number): Promise<RequestRow | null> {
  return db.prepare(`SELECT ${REQUEST_COLS} FROM oauth_requests WHERE id_hash = ? AND used_at IS NULL AND expires_at > ?`)
    .bind(await sha256Hex(id), now).first<RequestRow>();
}

/** Uses the request up and returns it; of two calls at once exactly one gets it. Null when unknown, expired or used. */
export async function useRequest(db: D1Database, id: string, now: number): Promise<RequestRow | null> {
  return db.prepare(`UPDATE oauth_requests SET used_at = ?1 WHERE id_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING ${REQUEST_COLS}`)
    .bind(now, await sha256Hex(id)).first<RequestRow>();
}

// Grants and codes

/**
 * The cap, for consent's two statements: the sign-in's live grants with a token, not counting the one a new Allow for
 * the same app and resource replaces, are under MAX_GRANTS. Revoking that one doesn't change the count, so the two
 * statements always agree: both happen or neither does. Arguments are the statement's placeholders.
 */
const underCap = (client: string, app: string, user: string, resource: string, max: string) =>
  `(SELECT COUNT(*) FROM oauth_grants WHERE app_id = ${app} AND user_id = ${user} AND revoked_at IS NULL AND first_token_at IS NOT NULL
    AND NOT (client_id = ${client} AND resource = ${resource})) < ${max}`;

/** For consent's batch, first: revokes the live grant for the same app, sign-in and resource (a new Allow replaces
 * it), only when the new one will be inserted. */
export const revokeSameGrant = (db: D1Database, g: NewGrant, now: number) =>
  db.prepare(
    `UPDATE oauth_grants SET revoked_at = ?1 WHERE client_id = ?2 AND app_id = ?3 AND user_id = ?4 AND resource = ?5 AND revoked_at IS NULL
     AND ${underCap("?2", "?3", "?4", "?5", "?6")}`,
  ).bind(now, g.clientId, g.appId, g.userId, g.resource, MAX_GRANTS);

/** For consent's batch, after revokeSameGrant: inserts the grant when the sign-in is under the cap. Never throws on
 * the one-live-grant index: it inserts nothing while a live grant for the same app, sign-in and resource is left. */
export const insertGrant = (db: D1Database, id: string, g: NewGrant, now: number) =>
  db.prepare(
    `INSERT INTO oauth_grants (id, client_id, app_id, user_id, scope, resource, redirect_uri, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
     WHERE ${underCap("?2", "?3", "?4", "?6", "?9")}
     AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE client_id = ?2 AND app_id = ?3 AND user_id = ?4 AND resource = ?6 AND revoked_at IS NULL)`,
  ).bind(id, g.clientId, g.appId, g.userId, g.scope, g.resource, g.redirectUri, now, MAX_GRANTS);

/**
 * A new code for a grant, and the statement that stores it, for the same batch as insertGrant: it is stored only if
 * the grant was (so a grant refused by the cap leaves no code behind).
 */
export async function insertCode(
  db: D1Database, grantId: string, c: { clientId: string; redirectUri: string; resource: string; codeChallenge: string }, now: number,
): Promise<{ code: string; statement: D1PreparedStatement }> {
  const code = `${PREFIX.code}${randomToken()}`;
  const statement = db.prepare(
    `INSERT INTO oauth_codes (code_hash, ${CODE_COLS}) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL
     WHERE EXISTS (SELECT 1 FROM oauth_grants WHERE id = ?2 AND revoked_at IS NULL)`,
  ).bind(await sha256Hex(code), grantId, c.clientId, c.redirectUri, c.resource, c.codeChallenge, now + CODE_TTL);
  return { code, statement };
}

/**
 * Uses a code up. { code } for the one call that wins; { reused: grantId } when it had already been used (the caller
 * revokes that grant); null when unknown or expired.
 */
export async function useCode(db: D1Database, code: string, now: number): Promise<{ code: CodeRow } | { reused: string } | null> {
  const hash = await sha256Hex(code);
  const row = await db.prepare(`UPDATE oauth_codes SET used_at = ?1 WHERE code_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING ${CODE_COLS}`)
    .bind(now, hash).first<CodeRow>();
  if (row) return { code: row };
  const used = await db.prepare("SELECT grant_id FROM oauth_codes WHERE code_hash = ? AND used_at IS NOT NULL").bind(hash).first<{ grant_id: string }>();
  return used ? { reused: used.grant_id } : null;
}

export const findGrant = (db: D1Database, id: string) =>
  db.prepare(`SELECT ${GRANT_COLS} FROM oauth_grants WHERE id = ?`).bind(id).first<GrantRow>();

/** Revokes a grant; its tokens stop working at once (they are only good with a live grant) and the cron deletes them. */
export const revokeGrant = (db: D1Database, id: string, now: number) =>
  db.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, id);

// Tokens

/**
 * A new access + refresh pair for a grant, and the statements that store it, for one batch. `prevPair` is the pair of
 * the refresh token being swapped (null at the code exchange). Stored only while the grant is live; the first pair also
 * sets the grant's first_token_at.
 */
export async function newTokenPair(db: D1Database, grantId: string, prevPair: string | null, now: number) {
  const access = `${PREFIX.access}${randomToken()}`;
  const refresh = `${PREFIX.refresh}${randomToken()}`;
  const pair = newId("pr");
  const insert = (hash: string, kind: TokenRow["kind"], expiresAt: number) =>
    db.prepare(
      `INSERT INTO oauth_tokens (token_hash, grant_id, kind, pair, prev_pair, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM oauth_grants WHERE id = ?2 AND revoked_at IS NULL)`,
    ).bind(hash, grantId, kind, pair, prevPair, now, expiresAt);
  const statements = [
    db.prepare("UPDATE oauth_grants SET first_token_at = ?1 WHERE id = ?2 AND first_token_at IS NULL AND revoked_at IS NULL").bind(now, grantId),
    insert(await sha256Hex(access), "access", now + ACCESS_TTL),
    insert(await sha256Hex(refresh), "refresh", now + REFRESH_TTL),
  ];
  return { access, refresh, pair, statements };
}

/** The row behind a token, whatever its state (expired, superseded, used): the refresh rules need all of them. */
export async function findToken(db: D1Database, token: string): Promise<TokenRow | null> {
  return db.prepare(`SELECT ${TOKEN_COLS} FROM oauth_tokens WHERE token_hash = ?`).bind(await sha256Hex(token)).first<TokenRow>();
}
