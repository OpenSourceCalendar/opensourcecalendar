// What the door (/mcp) asks of an access token. A token is good only while it is unexpired and its grant is live:
// revoking a grant ends its tokens at once, whatever their own expiry says.
import { sha256Hex } from "../lib/ids";
import { PREFIX, type GrantRow } from "./store";

/**
 * The live grant an unexpired access token belongs to, or null (unknown, expired, a refresh token, a revoked grant).
 * `token_first_used_at`: the token's own first use, so the door writes it only while it is still null.
 */
export async function accessGrant(db: D1Database, bearer: string, now: number): Promise<(GrantRow & { token_first_used_at: number | null }) | null> {
  if (!bearer.startsWith(PREFIX.access)) return null;
  return db.prepare(
    `SELECT g.id, g.client_id, g.app_id, g.user_id, g.scope, g.resource, g.redirect_uri, g.created_at, g.first_token_at, g.last_used_at, g.revoked_at,
       t.first_used_at AS token_first_used_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND g.revoked_at IS NULL`,
  ).bind(await sha256Hex(bearer), now).first<GrantRow & { token_first_used_at: number | null }>();
}

/** A grant's "last used", written at most once an hour (as touchKey) so a busy app doesn't write on every call. */
export const touchGrant = (db: D1Database, id: string, now: number) =>
  db.prepare("UPDATE oauth_grants SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?1 - ?3)").bind(now, id, 3_600_000).run();

/** Marks a token's first use, once (the refresh rules read it: a used successor ends the old refresh token's grace). */
export async function markUsed(db: D1Database, bearer: string, now: number): Promise<void> {
  await db.prepare("UPDATE oauth_tokens SET first_used_at = ? WHERE token_hash = ? AND first_used_at IS NULL").bind(now, await sha256Hex(bearer)).run();
}
