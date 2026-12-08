// Every SQL statement for hosted accounts. Tokens are stored only as SHA-256 hashes.
import { newId, randomToken, sha256Hex } from "../lib/ids";

export const INVITE_TTL_MS = 14 * 86400_000;
export const LINK_TTL_MS = 15 * 60_000;
export const LINK_KEEP_MS = 2 * 86400_000;
export const LIMITS = { perEmailHour: 3, perIpHour: 10, perDay: 300 };
const HOUR = 3600_000;

export type UserRow = { id: string; email: string; google_sub: string | null; client_calendar_id: string | null };
/** A user, a Google account that doesn't match the user with that email, a client sign-in reached through Google, or nobody. */
export type Found = { user: UserRow } | { mismatch: true } | { clientOnly: true } | null;
const USER_COLS = "id, email, google_sub, client_calendar_id";

export const normalizeEmail = (e: string) => e.trim().toLowerCase();

export async function createInvite(db: D1Database, note: string, now: number) {
  const token = randomToken();
  await db.prepare("INSERT INTO invites (token_hash, note, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), note, now, now + INVITE_TTL_MS).run();
  return { token, expiresAt: now + INVITE_TTL_MS };
}

export async function inviteOpen(db: D1Database, inviteHash: string, now: number): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 AS ok FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(inviteHash, now).first());
}

/**
 * Who this is, in the same order everywhere: Google id, then email (linking Google if the user has none yet).
 * A White-label client's own sign-in is email + password only: through Google it's { clientOnly }, checked before
 * anything is linked, so a Google id never gets attached to it.
 */
export async function lookUp(db: D1Database, email: string, googleSub?: string): Promise<Found> {
  if (googleSub) {
    const bySub = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE google_sub = ?`).bind(googleSub).first<UserRow>();
    if (bySub) return bySub.client_calendar_id ? { clientOnly: true } : { user: bySub };
  }
  const byEmail = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE email = ?`).bind(email).first<UserRow>();
  if (!byEmail) return null;
  if (!googleSub) return { user: byEmail };
  if (byEmail.client_calendar_id) return { clientOnly: true };
  if (byEmail.google_sub !== null) return { mismatch: true };
  const linked = await db.prepare("UPDATE users SET google_sub = ? WHERE id = ? AND google_sub IS NULL AND client_calendar_id IS NULL").bind(googleSub, byEmail.id).run();
  if (linked.meta.changes === 1) return { user: { ...byEmail, google_sub: googleSub } };
  return lookUp(db, email, googleSub); // linked by someone else meanwhile: now a match or a mismatch
}

/**
 * A team member's sign-in through Google, from the member's own sign-in page. Only the Google account already linked
 * to it, or (first time) one whose verified email is the address the invite went to; never creates anything. The
 * caller has checked the calendar is a member of a business's own team, not of a White-label client's.
 */
export async function memberByGoogle(db: D1Database, calendarId: string, email: string, googleSub: string, now: number): Promise<Found> {
  const u = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE client_calendar_id = ?`).bind(calendarId).first<UserRow>();
  if (!u) return null;
  if (u.google_sub === googleSub) return { user: u };
  if (u.email !== email) return null;
  if (u.google_sub !== null) return { mismatch: true };
  try {
    // Signed in from this moment (same statement), so the sign-in can't be moved to another address with this id on it.
    const linked = await db.prepare("UPDATE users SET google_sub = ?, last_login_at = ? WHERE id = ? AND google_sub IS NULL AND client_calendar_id = ? AND email = ?")
      .bind(googleSub, now, u.id, calendarId, email).run();
    if (linked.meta.changes === 1) return { user: { ...u, google_sub: googleSub } };
  } catch (err) {
    if (!String(err).includes("UNIQUE")) throw err;
    return { mismatch: true }; // this Google account already belongs to another account
  }
  return memberByGoogle(db, calendarId, email, googleSub, now); // changed meanwhile: now linked, another address, or gone
}

/**
 * Uses up the invite, then creates the user. The invite UPDATE runs alone first: a D1 batch doesn't roll
 * back when an UPDATE changes no rows, so a used invite must stop us before the INSERT.
 */
export async function createUserWithInvite(
  db: D1Database, email: string, googleSub: string | undefined, inviteHash: string, now: number,
): Promise<Found | { inviteUsed: true }> {
  const id = newId("usr");
  const took = await db.prepare("UPDATE invites SET used_at = ?, used_by = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(now, id, inviteHash, now).run();
  if (took.meta.changes !== 1) return (await lookUp(db, email, googleSub)) ?? { inviteUsed: true };
  try {
    return await insertUser(db, id, email, googleSub, now);
  } catch (err) {
    // Someone signed up with this email or Google account at the same moment, or D1 failed: give the invite back.
    await db.prepare("UPDATE invites SET used_at = NULL, used_by = NULL WHERE token_hash = ? AND used_by = ?").bind(inviteHash, id).run();
    const again = await lookUp(db, email, googleSub);
    if (again) return again;
    throw err;
  }
}

/** `passwordHash` only ever goes on the row this INSERT makes: an existing account fails the unique email instead. */
function insertUser(db: D1Database, id: string, email: string, googleSub: string | undefined, now: number, passwordHash: string | null = null): Promise<Found> {
  return db.prepare("INSERT INTO users (id, email, google_sub, created_at, last_login_at, password_hash, password_set_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, email, googleSub ?? null, now, now, passwordHash, passwordHash ? now : null).run()
    .then(() => ({ user: { id, email, google_sub: googleSub ?? null, client_calendar_id: null } }));
}

/**
 * Open sign-up: a new account with no invite, with the sign-up form's password hash if it has one. Losing a race to the
 * same person (same email or Google id) logs in to theirs, and that account's password is left as it is.
 */
export async function createUser(db: D1Database, email: string, googleSub: string | undefined, now: number, passwordHash: string | null = null): Promise<Found> {
  try {
    return await insertUser(db, newId("usr"), email, googleSub, now, passwordHash);
  } catch (err) {
    const again = await lookUp(db, email, googleSub);
    if (again) return again;
    throw err;
  }
}

/** Install-wide cap on new accounts in 24 hours (open sign-up's safety valve). Logs when hit. */
export const NEW_ACCOUNTS_PER_DAY = 100;
export async function newAccountAllowed(db: D1Database, now: number): Promise<boolean> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM users WHERE created_at > ? AND created_at <= ? AND client_calendar_id IS NULL").bind(now - 24 * HOUR, now).first<{ n: number }>();
  if ((r?.n ?? 0) < NEW_ACCOUNTS_PER_DAY) return true;
  console.error(JSON.stringify({ event: "new_accounts_daily_cap" }));
  return false;
}

export async function touchLogin(db: D1Database, userId: string, now: number) {
  await db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(now, userId).run();
}

/** Under every limit? Logs when the install-wide daily cap is hit. Approximate under concurrency. */
export async function linkAllowed(db: D1Database, email: string, ipHash: string, now: number): Promise<boolean> {
  const r = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM login_links WHERE email = ? AND created_at > ?) AS e,
            (SELECT COUNT(*) FROM login_links WHERE ip_hash = ? AND created_at > ?) AS i,
            (SELECT COUNT(*) FROM login_links WHERE created_at > ?) AS d`,
  ).bind(email, now - HOUR, ipHash, now - HOUR, now - 24 * HOUR).first<{ e: number; i: number; d: number }>();
  if (!r) return false;
  if (r.d >= LIMITS.perDay) {
    console.error(JSON.stringify({ event: "login_links_daily_cap" }));
    return false;
  }
  return r.e < LIMITS.perEmailHour && r.i < LIMITS.perIpHour;
}

/**
 * `signup`: a sign-up link's new password, already hashed (never the password itself), and the SHA-256 of the secret
 * the signing-up browser keeps (null if it sent none).
 */
export async function saveLink(
  db: D1Database, email: string, inviteHash: string | null, ipHash: string, now: number,
  signup: { passwordHash: string; browserKeyHash: string | null } | null = null,
): Promise<string> {
  const token = randomToken();
  await db.prepare("INSERT INTO login_links (token_hash, email, invite_hash, ip_hash, created_at, expires_at, password_hash, browser_key_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), email, inviteHash, ipHash, now, now + LINK_TTL_MS, signup?.passwordHash ?? null, signup?.browserKeyHash ?? null).run();
  return token;
}

/** An unused, unexpired link, without using it: a sign-up link is checked before it may be used up. */
export async function openLink(db: D1Database, token: string, now: number) {
  return db.prepare("SELECT email, password_hash, browser_key_hash FROM login_links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(await sha256Hex(token), now).first<{ email: string; password_hash: string | null; browser_key_hash: string | null }>();
}

/** An email sent with no link in it (no account yet): a spent row, so the per-address and per-network limits count it. */
export async function countLinkEmail(db: D1Database, email: string, ipHash: string, now: number) {
  await db.prepare("INSERT INTO login_links (token_hash, email, ip_hash, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(randomToken()), email, ipHash, now, now, now).run();
}

/**
 * Marks the link used, once; null when unknown, used or expired (so of two clicks at once, one gets null). Its password
 * hash comes back and is cleared from the row in the same transaction (RETURNING shows the row after its own UPDATE,
 * so the clearing is a second statement).
 */
export async function useLink(db: D1Database, token: string, now: number): Promise<{ email: string; inviteHash: string | null; passwordHash: string | null } | null> {
  const hash = await sha256Hex(token);
  const [used] = await db.batch<{ email: string; invite_hash: string | null; password_hash: string | null }>([
    db.prepare("UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email, invite_hash, password_hash")
      .bind(now, hash, now),
    db.prepare("UPDATE login_links SET password_hash = NULL, browser_key_hash = NULL WHERE token_hash = ?").bind(hash),
  ]);
  const row = used.results[0];
  return row ? { email: row.email, inviteHash: row.invite_hash, passwordHash: row.password_hash } : null;
}

const DAY = 24 * HOUR;
export async function cleanUpLinks(db: D1Database, now: number) {
  await db.batch([
    db.prepare("DELETE FROM login_links WHERE created_at < ?").bind(now - LINK_KEEP_MS),
    // A sign-up's hashes are only needed while its link can still be used; the row itself stays for the limits.
    db.prepare("UPDATE login_links SET password_hash = NULL, browser_key_hash = NULL WHERE password_hash IS NOT NULL AND (used_at IS NOT NULL OR expires_at < ?)").bind(now),
    // Wrong-try records are kept one day (the privacy policy says so); the limits only look back 15 minutes or an hour.
    db.prepare("DELETE FROM password_attempts WHERE at < ?").bind(now - DAY),
    db.prepare("DELETE FROM invite_attempts WHERE at < ?").bind(now - DAY),
    db.prepare("DELETE FROM client_invites WHERE expires_at < ? OR used_at < ? OR revoked_at < ?").bind(now - 7 * DAY, now - 7 * DAY, now - 7 * DAY),
    // MCP rate-limit counters are only read for the current hour and day.
    db.prepare("DELETE FROM mcp_counters WHERE hour < ?").bind(Math.floor(now / HOUR) - 48),
  ]);
}

/**
 * OAuth (oauth/store.ts), once an hour: these statements are heavier than the ones above. Nothing here is needed for
 * correctness on time: every check on a request, code, token or grant reads its own expiry, use and revoke times.
 */
export async function cleanUpOAuth(db: D1Database, now: number) {
  await db.batch([
    // Pending requests and codes are single-use and short-lived.
    db.prepare("DELETE FROM oauth_requests WHERE expires_at < ?").bind(now),
    db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now),
    // A connection whose last refresh token has run out can never be used again: it is revoked, so Connected apps
    // stops listing it. A grant with no token yet is still being made (consent to code exchange), so it is left alone.
    db.prepare(
      `UPDATE oauth_grants SET revoked_at = ?1 WHERE revoked_at IS NULL AND first_token_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id AND t.kind = 'refresh' AND t.expires_at > ?1)`,
    ).bind(now),
    // An Allow whose code was never exchanged (codes last 2 minutes), and connections revoked over 30 days ago.
    db.prepare("DELETE FROM oauth_grants WHERE (first_token_at IS NULL AND created_at < ?) OR revoked_at < ?").bind(now - 10 * 60_000, now - 30 * DAY),
    // Tokens and codes are only good with a live grant. An expired access token that was used is kept while the refresh
    // token it replaced is still alive: it is how a replay of that refresh token is told from a retry after a lost reply.
    db.prepare(
      `DELETE FROM oauth_tokens WHERE grant_id NOT IN (SELECT id FROM oauth_grants WHERE revoked_at IS NULL)
       OR (expires_at < ?1 AND NOT (kind = 'access' AND first_used_at IS NOT NULL AND EXISTS (
         SELECT 1 FROM oauth_tokens r WHERE r.grant_id = oauth_tokens.grant_id AND r.pair = oauth_tokens.prev_pair AND r.kind = 'refresh' AND r.expires_at >= ?1)))`,
    ).bind(now),
    db.prepare("DELETE FROM oauth_codes WHERE grant_id NOT IN (SELECT id FROM oauth_grants WHERE revoked_at IS NULL)"),
    // An app that registered (or whose document we read) and has no grant after a day; once a client's grants are all
    // gone it goes too. A CIMD app is simply read again; a DCR app has to register again.
    db.prepare("DELETE FROM oauth_clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)").bind(now - DAY),
  ]);
}

/**
 * After a password is set: the user's open client invites and sign-in links stop working. With `onlyIf`, they stop only
 * if the users row now has that session_version and password_set_at (so they can run in the same batch as a guarded
 * password write and do nothing when that write didn't happen).
 */
export function revokeTokenStatements(db: D1Database, userId: string, email: string, now: number, onlyIf?: { version: number; setAt: number }) {
  const guard = onlyIf ? " AND EXISTS (SELECT 1 FROM users WHERE id = ? AND session_version = ? AND password_set_at = ?)" : "";
  const extra = onlyIf ? [userId, onlyIf.version, onlyIf.setAt] : [];
  return [
    db.prepare(`UPDATE client_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL${guard}`).bind(now, userId, ...extra),
    db.prepare(`UPDATE login_links SET used_at = ? WHERE email = ? AND used_at IS NULL${guard}`).bind(now, email, ...extra),
  ];
}
