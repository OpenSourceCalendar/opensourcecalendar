// OAuth sign-in rows (migration 0020). Request ids, codes and tokens are random, given out once, and stored only as
// SHA-256 hashes: these functions take or return the raw value and hash it themselves. Writes that a flow must make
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
  // "app_hosted". A self-hosted install's grants from before its owner became an account say "app_standalone" until
  // the owner signs in again (auth.ts adminLogin moves them); until then they open what they always opened.
  id: string; client_id: string; app_id: string; user_id: string; scope: Scope; resource: string;
  redirect_uri: string; created_at: number; first_token_at: number | null; last_used_at: number | null; revoked_at: number | null;
};
export type CodeRow = {
  grant_id: string; client_id: string; redirect_uri: string; resource: string; code_challenge: string;
  expires_at: number; used_at: number | null;
};
export type TokenRow = {
  grant_id: string; kind: "access" | "refresh"; pair: string; prev_pair: string | null; created_at: number;
  expires_at: number; first_used_at: number | null; superseded_at: number | null; killed_at: number | null;
};
export type NewGrant = {
  clientId: string; appId: "app_hosted"; userId: string; scope: Scope; resource: string; redirectUri: string;
};

const REQUEST_COLS = "client_id, redirect_uri, state, code_challenge, scope, resource, created_at, expires_at, used_at";
const GRANT_COLS = "id, client_id, app_id, user_id, scope, resource, redirect_uri, created_at, first_token_at, last_used_at, revoked_at";
const CODE_COLS = "grant_id, client_id, redirect_uri, resource, code_challenge, expires_at, used_at";
const TOKEN_COLS = "grant_id, kind, pair, prev_pair, created_at, expires_at, first_used_at, superseded_at, killed_at";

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

/** A code's row while it is unexpired, used or not (a used one is how a replay is recognised), or null. Changes nothing. */
export async function findCode(db: D1Database, code: string, now: number): Promise<CodeRow | null> {
  return db.prepare(`SELECT ${CODE_COLS} FROM oauth_codes WHERE code_hash = ? AND expires_at > ?`).bind(await sha256Hex(code), now).first<CodeRow>();
}

/**
 * Uses a code up. { code } for the one call that wins; { reused: grantId } when it had already been used; null when
 * unknown or expired (a used code too, once past its expiry).
 */
export async function useCode(db: D1Database, code: string, now: number): Promise<{ code: CodeRow } | { reused: string } | null> {
  const hash = await sha256Hex(code);
  const row = await db.prepare(`UPDATE oauth_codes SET used_at = ?1 WHERE code_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING ${CODE_COLS}`)
    .bind(now, hash).first<CodeRow>();
  if (row) return { code: row };
  const used = await db.prepare("SELECT grant_id FROM oauth_codes WHERE code_hash = ? AND used_at IS NOT NULL AND expires_at > ?").bind(hash, now).first<{ grant_id: string }>();
  return used ? { reused: used.grant_id } : null;
}

export const findGrant = (db: D1Database, id: string) =>
  db.prepare(`SELECT ${GRANT_COLS} FROM oauth_grants WHERE id = ?`).bind(id).first<GrantRow>();

/** Revokes a grant; its tokens stop working at once (they are only good with a live grant) and the cron deletes them. */
export const revokeGrant = (db: D1Database, id: string, now: number) =>
  db.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, id);

// Tokens

/**
 * One token row's INSERT: stored only while its grant is live and, when given, `guard` holds. The guard is SQL that
 * may use ?6 (now) and ?8 (`guardParam`).
 */
function insertToken(
  db: D1Database, hash: string, grantId: string, kind: TokenRow["kind"], pair: string, prevPair: string | null, now: number,
  expiresAt: number, guard = "1", guardParam: string | null = null,
) {
  return db.prepare(
    `INSERT INTO oauth_tokens (token_hash, grant_id, kind, pair, prev_pair, created_at, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM oauth_grants WHERE id = ?2 AND revoked_at IS NULL) AND (${guard})`,
  ).bind(hash, grantId, kind, pair, prevPair, now, expiresAt, ...(guardParam === null ? [] : [guardParam]));
}

/** Fresh access and refresh tokens, and the pair id that ties them. */
const freshPair = () => ({ access: `${PREFIX.access}${randomToken()}`, refresh: `${PREFIX.refresh}${randomToken()}`, pair: newId("pr") });

/** The statements that store a new pair for a grant, with `guard` (see insertToken) on both rows. */
async function pairInserts(
  db: D1Database, grantId: string, p: ReturnType<typeof freshPair>, prevPair: string | null, now: number, guard?: string, guardParam?: string,
) {
  return [
    insertToken(db, await sha256Hex(p.access), grantId, "access", p.pair, prevPair, now, now + ACCESS_TTL, guard, guardParam),
    insertToken(db, await sha256Hex(p.refresh), grantId, "refresh", p.pair, prevPair, now, now + REFRESH_TTL, guard, guardParam),
  ];
}

/**
 * A new access + refresh pair for a grant, and the statements that store it, for one batch. `prevPair` is the pair of
 * the refresh token being swapped (null at the code exchange). Stored only while the grant is live; the first pair also
 * sets the grant's first_token_at.
 */
export async function newTokenPair(db: D1Database, grantId: string, prevPair: string | null, now: number) {
  const p = freshPair();
  const statements = [
    db.prepare("UPDATE oauth_grants SET first_token_at = ?1 WHERE id = ?2 AND first_token_at IS NULL AND revoked_at IS NULL").bind(now, grantId),
    ...(await pairInserts(db, grantId, p, prevPair, now)),
  ];
  return { ...p, statements };
}

/** How long after the new pair's first use the refresh token it replaced may still be retried. */
export const RETRY_WINDOW = 60_000;
/** How long after its swap a refresh token may be retried at all, used successor or not. */
export const RETRY_LIMIT = 60 * MINUTE;
/** A killed refresh token shown this soon after its kill is an honest race (refused); later, it revokes the grant. */
export const KILL_GRACE = 60_000;
/** For a guard: the refresh token whose hash is ?8 is unswapped, not killed and unexpired (?6 = now). */
const REFRESH_LIVE =
  "EXISTS (SELECT 1 FROM oauth_tokens WHERE token_hash = ?8 AND kind = 'refresh' AND superseded_at IS NULL AND killed_at IS NULL AND expires_at > ?6)";

/**
 * The normal swap of refresh token `refresh` (its row `r`), for one batch: a new pair that points back at r's pair,
 * and r marked swapped and used (a use of the token r replaced, for that one's retry rule). All of it, or nothing
 * when r was already swapped, has expired or its grant is revoked: the last statement changed a row only then.
 * (The pair is inserted before r is marked, under the same guard; in one transaction that is the same as after.)
 */
export async function swapRefresh(db: D1Database, refresh: string, r: TokenRow, now: number) {
  const hash = await sha256Hex(refresh);
  const p = freshPair();
  const statements = [
    ...(await pairInserts(db, r.grant_id, p, r.pair, now, REFRESH_LIVE, hash)),
    db.prepare(
      `UPDATE oauth_tokens SET superseded_at = ?1, first_used_at = COALESCE(first_used_at, ?1)
       WHERE token_hash = ?2 AND kind = 'refresh' AND superseded_at IS NULL AND killed_at IS NULL AND expires_at > ?1
       AND EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id = oauth_tokens.grant_id AND g.revoked_at IS NULL)`,
    ).bind(now, hash),
  ];
  return { ...p, statements };
}

/** The first use of any token issued in exchange for `pair` (an access token at the door, a refresh token here), or null. */
export const successorFirstUse = (db: D1Database, pair: string) =>
  db.prepare("SELECT MIN(first_used_at) AS u FROM oauth_tokens WHERE prev_pair = ?").bind(pair).first<number | null>("u");

/**
 * A retry with an already-swapped refresh token (its row `r`), for one batch: allowed while r was swapped at most
 * RETRY_LIMIT ago and what replaced it is unused or was first used at most RETRY_WINDOW ago. The unused access tokens
 * issued for r go; the unused refresh tokens are killed, not deleted, so whoever holds one is caught when they show it
 * (it may be the real app, and the retry a thief's). Then a fresh pair pointing back at r's pair. All of it only while
 * that still holds (checked again inside the batch); the pair only while the grant is live.
 */
export async function retryRefresh(db: D1Database, r: TokenRow, now: number) {
  // ?P = r's pair, ?N = now, in each statement's own numbering.
  const allowed = (P: string, N: string) =>
    `EXISTS (SELECT 1 FROM oauth_tokens WHERE pair = ${P} AND kind = 'refresh' AND killed_at IS NULL AND superseded_at IS NOT NULL
       AND ${N} - superseded_at <= ${RETRY_LIMIT} AND expires_at > ${N})
     AND COALESCE(${N} - (SELECT MIN(first_used_at) FROM oauth_tokens WHERE prev_pair = ${P}), 0) <= ${RETRY_WINDOW}`;
  const p = freshPair();
  const statements = [
    db.prepare(`DELETE FROM oauth_tokens WHERE prev_pair = ?1 AND kind = 'access' AND first_used_at IS NULL AND ${allowed("?1", "?2")}`)
      .bind(r.pair, now),
    db.prepare(
      `UPDATE oauth_tokens SET killed_at = ?2 WHERE prev_pair = ?1 AND kind = 'refresh' AND first_used_at IS NULL AND killed_at IS NULL
       AND ${allowed("?1", "?2")}`,
    ).bind(r.pair, now),
    ...(await pairInserts(db, r.grant_id, p, r.pair, now, allowed("?8", "?6"), r.pair)),
  ];
  return { ...p, statements };
}

/**
 * Google's rule, for one batch: refresh token `refresh` (its row `r`) is kept, its expiry pushed out to REFRESH_TTL
 * from now, and a new access token joins its pair. Both, or neither when r was swapped, has expired or its grant is
 * revoked: the last statement changed a row only then.
 */
export async function renewRefresh(db: D1Database, refresh: string, r: TokenRow, now: number) {
  const hash = await sha256Hex(refresh);
  const access = `${PREFIX.access}${randomToken()}`;
  const statements = [
    insertToken(db, await sha256Hex(access), r.grant_id, "access", r.pair, r.prev_pair, now, now + ACCESS_TTL, REFRESH_LIVE, hash),
    db.prepare(
      `UPDATE oauth_tokens SET expires_at = ?2, first_used_at = COALESCE(first_used_at, ?1)
       WHERE token_hash = ?3 AND kind = 'refresh' AND superseded_at IS NULL AND expires_at > ?1
       AND EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id = oauth_tokens.grant_id AND g.revoked_at IS NULL)`,
    ).bind(now, now + REFRESH_TTL, hash),
  ];
  return { access, statements };
}

/** The row behind a token, whatever its state (expired, superseded, used): the refresh rules need all of them. */
export async function findToken(db: D1Database, token: string): Promise<TokenRow | null> {
  return db.prepare(`SELECT ${TOKEN_COLS} FROM oauth_tokens WHERE token_hash = ?`).bind(await sha256Hex(token)).first<TokenRow>();
}
