// MCP keys. A key acts as the sign-in that made it; what it can open is decided on every call by openCalendar
// (auth.ts), never stored here.
import { newId, randomToken, sha256Hex } from "../lib/ids";

/** Neutral on purpose: a White-label client sees its keys, and must not see our name in them. */
export const KEY_PREFIX = "cal_";
export const MAX_KEYS = 10;
const HOUR = 3_600_000;

export type KeyRow = {
  id: string; app_id: string; user_id: string; client_id: string | null; name: string; scope: "booking" | "full";
  created_at: number; last_used_at: number | null; revoked_at: number | null;
};
type Owner = { appId: string; userId: string };

const COLS = "id, app_id, user_id, client_id, name, scope, created_at, last_used_at, revoked_at";

/** Per calendar, like listKeys: an agency's own keys and each client's are counted (and shown) apart. */
export async function countKeys(db: D1Database, who: Owner, clientId: string | null): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM mcp_keys WHERE app_id = ?1 AND user_id = ?2 AND revoked_at IS NULL AND client_id IS ?3")
    .bind(who.appId, who.userId, clientId).first<{ n: number }>();
  return row?.n ?? 0;
}

/** Makes a key and returns it. This is the only time the key itself exists outside its owner's hands. */
export async function createKey(db: D1Database, who: Owner, clientId: string | null, name: string, scope: KeyRow["scope"], now: number): Promise<{ id: string; key: string }> {
  const key = `${KEY_PREFIX}${randomToken()}`;
  const id = newId("key");
  await db.prepare("INSERT INTO mcp_keys (id, app_id, user_id, client_id, name, scope, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, who.appId, who.userId, clientId, name, scope, await sha256Hex(key), now).run();
  return { id, key };
}

/** This sign-in's live keys for one calendar: its own (clientId null) or one client's. */
export async function listKeys(db: D1Database, who: Owner, clientId: string | null): Promise<KeyRow[]> {
  return (await db.prepare(
    `SELECT ${COLS} FROM mcp_keys WHERE app_id = ?1 AND user_id = ?2 AND revoked_at IS NULL AND client_id IS ?3 ORDER BY created_at`,
  ).bind(who.appId, who.userId, clientId).all<KeyRow>()).results;
}

export async function revokeKey(db: D1Database, who: Owner, id: string, now: number): Promise<boolean> {
  const res = await db.prepare("UPDATE mcp_keys SET revoked_at = ? WHERE id = ? AND app_id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(now, id, who.appId, who.userId).run();
  return !!res.meta.changes;
}

/** The live key this bearer token is, or null. */
export async function findKey(db: D1Database, bearer: string): Promise<KeyRow | null> {
  if (!bearer.startsWith(KEY_PREFIX)) return null;
  return db.prepare(`SELECT ${COLS} FROM mcp_keys WHERE key_hash = ? AND revoked_at IS NULL`).bind(await sha256Hex(bearer)).first<KeyRow>();
}

/** "Last used", written at most once an hour so a busy agent doesn't write on every call. */
export const touchKey = (db: D1Database, id: string, now: number) =>
  db.prepare("UPDATE mcp_keys SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?1 - ?3)").bind(now, id, HOUR).run();

export const keyJson = (k: KeyRow) => ({
  id: k.id, name: k.name, scope: k.scope, created_at: new Date(k.created_at).toISOString(),
  last_used_at: k.last_used_at === null ? null : new Date(k.last_used_at).toISOString(),
});
