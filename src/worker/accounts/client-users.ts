// White-label clients' own sign-ins: users rows with client_calendar_id set. Invites, removal and the client's look
// on sign-in pages and emails.
import { newId, randomToken, sha256Hex } from "../lib/ids";
import { imageUrl } from "../lib/image-url"; // not routes/images: that imports auth.ts (cycle)
import { parseBranding } from "../settings";
import { revokeTokenStatements } from "./store";

export type ClientBrand = { slug: string; name: string; logo_url: string | null; color: string; style: string };

/** How a client's sign-in pages and emails look: its business name, logo and colours. Null if the calendar is gone. */
export async function clientBrand(db: D1Database, calendarId: string): Promise<ClientBrand | null> {
  const cal = await db.prepare("SELECT slug, branding FROM calendars WHERE id = ?").bind(calendarId).first<{ slug: string; branding: string }>();
  if (!cal) return null;
  const b = parseBranding(cal.branding);
  return { slug: cal.slug, name: b.business_name.replace(/\s+/g, " ").trim().slice(0, 80) || "Your booking calendar", logo_url: imageUrl(b.logo_key), color: b.color, style: b.style };
}

/**
 * Is this calendar a member of a business's own team (not a White-label client's team, and not removed)? The same rule
 * as the member sign-in page's Google check (routes/accounts.ts googleMember), by calendar id. A White-label client's
 * own calendar is not a member, so it is false too.
 */
export async function ownTeamMember(db: D1Database, calendarId: string): Promise<boolean> {
  const m = await db.prepare(
    `SELECT 1 FROM calendars m JOIN calendars t ON t.id = m.team_calendar_id
     WHERE m.id = ? AND m.app_id = 'app_hosted' AND m.member_status != 'removed'
       AND (t.account_user_id IS NULL OR t.external_user_id = t.account_user_id)`,
  ).bind(calendarId).first();
  return !!m;
}

export const CLIENT_INVITE_TTL_MS = 7 * 86400_000;
export const INVITES_PER_HOUR = 20;
const HOUR = 3600_000;

export type ClientSignIn = { id: string; email: string; last_login_at: number | null; has_password?: number; has_google?: number };

export const clientSignIn = (db: D1Database, calendarId: string) =>
  db.prepare("SELECT id, email, last_login_at, password_hash IS NOT NULL AS has_password, google_sub IS NOT NULL AS has_google FROM users WHERE client_calendar_id = ?")
    .bind(calendarId).first<ClientSignIn>();

/** What the Clients page shows about one client's sign-in. */
export function signInJson(u: ClientSignIn | null | undefined) {
  if (!u) return { status: "not_invited" as const, email: null, last_login_at: null };
  return {
    // How they can sign in, where it was read (the Team page shows it).
    ...(u.has_password !== undefined && { password: !!u.has_password, google: !!u.has_google }),
    status: u.last_login_at === null ? ("invited" as const) : ("signed_in" as const),
    email: u.email,
    last_login_at: u.last_login_at === null ? null : new Date(u.last_login_at).toISOString(),
  };
}

/** Every client sign-in of one agency, by calendar id. */
export async function signInsFor(db: D1Database, agencyUserId: string): Promise<Map<string, ClientSignIn>> {
  const rows = (await db.prepare(
    "SELECT id, email, last_login_at, client_calendar_id FROM users WHERE client_calendar_id IN (SELECT id FROM calendars WHERE account_user_id = ?)",
  ).bind(agencyUserId).all<ClientSignIn & { client_calendar_id: string }>()).results;
  return new Map(rows.map((r) => [r.client_calendar_id, { id: r.id, email: r.email, last_login_at: r.last_login_at }]));
}

/** Counts this Send/Resend (refused ones too) and says whether it's under the hourly limit. */
export async function inviteAllowed(db: D1Database, agencyUserId: string, now: number): Promise<boolean> {
  await db.prepare("INSERT INTO invite_attempts (agency_user_id, at) VALUES (?, ?)").bind(agencyUserId, now).run();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM invite_attempts WHERE agency_user_id = ? AND at > ?").bind(agencyUserId, now - HOUR).first<{ n: number }>();
  return !!n && n.n <= INVITES_PER_HOUR;
}

export type InviteResult = { ok: true; user: ClientSignIn; token: string } | { ok: false; error: "email_in_use" | "signed_in" };

/**
 * Makes or updates the client's sign-in for `email` and a new one-use invite (older open ones are revoked).
 * Refuses an email another account has, and a different email once the client has signed in.
 */
export async function prepareInvite(db: D1Database, calendarId: string, email: string, now: number, retried = false): Promise<InviteResult> {
  let user = await clientSignIn(db, calendarId);
  const holder = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>();
  if (holder && holder.id !== user?.id) return { ok: false, error: "email_in_use" };
  try {
    if (!user) {
      const id = newId("usr");
      await db.prepare("INSERT INTO users (id, email, created_at, client_calendar_id) VALUES (?, ?, ?, ?)").bind(id, email, now, calendarId).run();
      user = { id, email, last_login_at: null };
    } else if (user.email !== email) {
      if (user.last_login_at !== null) return { ok: false, error: "signed_in" };
      const changed = await db.prepare("UPDATE users SET email = ? WHERE id = ? AND last_login_at IS NULL AND google_sub IS NULL").bind(email, user.id).run();
      if (changed.meta.changes !== 1) return { ok: false, error: "signed_in" };
      // Sign-in links asked for under the old address stop working.
      await db.prepare("UPDATE login_links SET used_at = ? WHERE email = ? AND used_at IS NULL").bind(now, user.email).run();
      user = { ...user, email };
    }
  } catch (err) {
    if (!String(err).includes("UNIQUE")) throw err;
    // Two invites at once (for this client, or this email from two agencies): the other one won. Look again, once;
    // if it still collides, someone else holds the address.
    if (!retried) return prepareInvite(db, calendarId, email, now, true);
    return { ok: false, error: "email_in_use" };
  }
  const token = randomToken();
  // Both only if the sign-in still has this email: a concurrent invite to another address may have changed it, and
  // then this one must neither revoke that invite nor leave one for an address the sign-in no longer has.
  const still = "EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)";
  const [, inserted] = await db.batch([
    db.prepare(`UPDATE client_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND ${still}`)
      .bind(now, user.id, user.id, user.email),
    // The invite remembers its address: it is only valid while the sign-in still has this email (Task 11's accept).
    db.prepare(`INSERT INTO client_invites (token_hash, user_id, email, created_at, expires_at) SELECT ?, ?, ?, ?, ? WHERE ${still}`)
      .bind(await sha256Hex(token), user.id, user.email, now, now + CLIENT_INVITE_TTL_MS, user.id, user.email),
  ]);
  if (inserted.meta.changes !== 1) {
    // The other invite won the race. Look again, once (this address then replaces it); never email an invite not stored.
    if (!retried) return prepareInvite(db, calendarId, email, now, true);
    return { ok: false, error: "email_in_use" };
  }
  return { ok: true, user, token };
}

/**
 * Deletes the client's sign-in (its sessions end at once: requireSession finds no user) and stops its invites and
 * sign-in links. The links are marked used, not deleted, so they still count toward the per-email link limit.
 */
export async function removeSignIn(db: D1Database, calendarId: string, now: number): Promise<void> {
  const user = await clientSignIn(db, calendarId);
  if (!user) return;
  await db.batch([
    ...revokeTokenStatements(db, user.id, user.email, now),
    // Its MCP keys act as this sign-in, so they go with it.
    db.prepare("DELETE FROM mcp_keys WHERE app_id = 'app_hosted' AND user_id = ?").bind(user.id),
    // So do its connected AI apps (OAuth grants), with their codes and tokens: deleted before the grants they hang off.
    db.prepare("DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE app_id = 'app_hosted' AND user_id = ?)").bind(user.id),
    db.prepare("DELETE FROM oauth_codes WHERE grant_id IN (SELECT id FROM oauth_grants WHERE app_id = 'app_hosted' AND user_id = ?)").bind(user.id),
    db.prepare("DELETE FROM oauth_grants WHERE app_id = 'app_hosted' AND user_id = ?").bind(user.id),
    db.prepare("DELETE FROM users WHERE id = ? AND client_calendar_id = ?").bind(user.id, calendarId),
  ]);
}

export type OpenInvite = { user_id: string; email: string; client_calendar_id: string; session_version: number };

/**
 * The invite behind a token, if it's unused, not revoked, not expired, and its client sign-in still has the address it
 * was sent to (so a link can never set the password of an account that moved to another email).
 */
export async function openInvite(db: D1Database, token: string, now: number): Promise<OpenInvite | null> {
  return db.prepare(
    `SELECT i.user_id, u.email, u.client_calendar_id, u.session_version FROM client_invites i JOIN users u ON u.id = i.user_id
     WHERE i.token_hash = ? AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?
       AND u.client_calendar_id IS NOT NULL AND u.email = i.email`,
  ).bind(await sha256Hex(token), now).first<OpenInvite>();
}

/**
 * Sets the password (and bumps the session version), uses the invite up and revokes the sign-in's other open invites
 * and emailed links, in one batch. The password is written only while the invite is still open and the sign-in is still
 * this client's, with the invite's address and the version seen (Remove sign-in or a resend may have run meanwhile).
 * The later statements only run if that write happened (they check the new version and password_set_at). D1 runs a
 * batch as one transaction, so of two accepts at once exactly one wins. Returns the new session version, or null.
 */
export async function acceptInvite(db: D1Database, token: string, inv: OpenInvite, passwordHash: string, now: number): Promise<number | null> {
  const hash = await sha256Hex(token);
  const open = "token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?";
  const version = inv.session_version + 1;
  const [set, used] = await db.batch<{ session_version: number }>([
    db.prepare(
      `UPDATE users SET password_hash = ?, password_set_at = ?, session_version = session_version + 1, last_login_at = ?
       WHERE id = ? AND client_calendar_id = ? AND email = ? AND session_version = ?
         AND EXISTS (SELECT 1 FROM client_invites WHERE ${open} AND user_id = users.id AND email = users.email)
       RETURNING session_version`,
    ).bind(passwordHash, now, now, inv.user_id, inv.client_calendar_id, inv.email, inv.session_version, hash, now),
    db.prepare(`UPDATE client_invites SET used_at = ? WHERE ${open} AND user_id = ? AND email = ?
       AND EXISTS (SELECT 1 FROM users WHERE id = ? AND session_version = ? AND password_set_at = ?)`)
      .bind(now, hash, now, inv.user_id, inv.email, inv.user_id, version, now),
    // After the invite above is marked used, so it stays "used", not "revoked"; only the others are revoked.
    ...revokeTokenStatements(db, inv.user_id, inv.email, now, { version, setAt: now }),
  ]);
  const v = set.results[0]?.session_version;
  return v !== undefined && used.meta.changes === 1 ? v : null;
}
