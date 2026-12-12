import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { newId, randomToken, sha256Hex } from "./lib/ids";
import { signSession, verifySession } from "./lib/session";
import { publicBase, signupOn } from "./accounts/config";
import { forgetAttempt, ipKey, startAttempt } from "./accounts/attempts";
import { createInvite } from "./accounts/store";
import { clientBrand, ownTeamMember } from "./accounts/client-users";
import { memberAccessEnds } from "./billing/entitlements";
import type { AppEnv, AppRow, Bindings, CalendarRow } from "./types";

const encoder = new TextEncoder();

async function sameSecret(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return crypto.subtle.timingSafeEqual(encoder.encode(ha), encoder.encode(hb));
}

export const setup = new Hono<AppEnv>();

setup.post("/apps", async (c) => {
  const token = c.env.SETUP_TOKEN;
  if (!token) return c.notFound();
  const given = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  if (!(await sameSecret(given, token))) return c.json({ error: "unauthorized" }, 401);

  const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) return c.json({ error: "invalid_input" }, 400);

  const apiKey = `bc_${randomToken()}`;
  const id = newId("app");
  await c.env.DB.prepare("INSERT INTO apps (id, name, api_key_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, await sha256Hex(apiKey), Date.now())
    .run();
  return c.json({ app_id: id, api_key: apiKey }, 201);
});

/** An invite link for hosted sign-up (one use, 14 days). 404 unless sign-up is on. */
setup.post("/invites", async (c) => {
  const token = c.env.SETUP_TOKEN;
  if (!token || !signupOn(c.env)) return c.notFound();
  const given = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  if (!(await sameSecret(given, token))) return c.json({ error: "unauthorized" }, 401);
  const body = (await c.req.json().catch(() => null)) as { note?: unknown } | null;
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 200) : "";
  const invite = await createInvite(c.env.DB, note, Date.now());
  return c.json({ url: `${publicBase(c.env)}/signup?invite=${invite.token}`, expires_at: new Date(invite.expiresAt).toISOString() }, 201);
});

/** Checks the app API key and reads X-Calendar-User. */
export const requireApp = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("Authorization") ?? "";
  const key = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!key) return c.json({ error: "unauthorized" }, 401);
  const app = await c.env.DB.prepare("SELECT id, name FROM apps WHERE api_key_hash = ?")
    .bind(await sha256Hex(key))
    .first<AppRow>();
  if (!app) return c.json({ error: "unauthorized" }, 401);

  const user = c.req.header("X-Calendar-User") ?? "";
  if (!user || user.length > 200) return c.json({ error: "invalid_input", message: "X-Calendar-User header required" }, 400);

  c.set("app", app);
  c.set("userId", user);
  c.set("clientCalendarId", null);
  c.set("sessionIssuedAt", 0);
  c.set("sessionVersion", 0);
  await next();
});

export type Caller = { appId: string; userId: string; clientCalendarId: string | null };
export type Opened =
  | { ok: true; calendar: CalendarRow; teamCalendar: CalendarRow | null }
  | { ok: false; error: "calendar_not_found" | "team_off"; status: 404 | 403 };

/**
 * The calendar this caller may open. Used by requireCalendar (owner screens and the API) and by the MCP key door, so
 * a key reaches exactly what its sign-in reaches. `pick.client` and `pick.member` mean what the X-Client and
 * X-Member headers mean; an empty one counts as absent.
 */
export async function openCalendar(env: Bindings, who: Caller, pick: { client?: string | null; member?: string | null } = {}): Promise<Opened> {
  let row: CalendarRow | null;
  if (who.clientCalendarId) {
    // A client's own sign-in opens its one calendar, never another (X-Client is not read at all).
    row = await env.DB.prepare("SELECT * FROM calendars WHERE id = ? AND app_id = ? AND account_user_id IS NOT NULL")
      .bind(who.clientCalendarId, HOSTED_APP).first<CalendarRow>();
    // A team member's own sign-in, once the team is switched off: 14 days to see out their appointments, then nothing.
    if (row?.team_calendar_id) {
      const ends = await memberAccessEnds(env, { ...row, team_calendar_id: row.team_calendar_id });
      if (ends !== null && ends <= Date.now()) return { ok: false, error: "team_off", status: 403 };
    }
  } else {
    const client = who.appId === HOSTED_APP ? pick.client : undefined;
    row = client
      // Never a team member's calendar: those are opened through their team's calendar, with X-Member.
      ? await env.DB.prepare("SELECT * FROM calendars WHERE id = ? AND app_id = ? AND account_user_id = ? AND team_calendar_id IS NULL")
          .bind(client, HOSTED_APP, who.userId).first<CalendarRow>()
      : await env.DB.prepare("SELECT * FROM calendars WHERE app_id = ? AND external_user_id = ? AND team_calendar_id IS NULL")
          .bind(who.appId, who.userId).first<CalendarRow>();
  }
  if (!row) return { ok: false, error: "calendar_not_found", status: 404 };
  // X-Member opens one of that calendar's team members (for every kind of sign-in): only a member of the calendar
  // this request may already open, so it can never reach another team's.
  if (pick.member) {
    const m = await env.DB.prepare("SELECT * FROM calendars WHERE id = ? AND team_calendar_id = ? AND member_status != 'removed'")
      .bind(pick.member, row.id).first<CalendarRow>();
    if (!m) return { ok: false, error: "calendar_not_found", status: 404 };
    return { ok: true, calendar: m, teamCalendar: row };
  }
  return { ok: true, calendar: row, teamCalendar: null };
}

/**
 * Loads the calendar owned by (app, user). Never trusts a calendar id from the request, with one exception: a hosted
 * account's X-Client header picks one of that same account's calendars (anything else is 404, the same answer whether
 * it doesn't exist or isn't theirs). API-key apps and host-app sessions never read the header.
 * An empty X-Client header counts as no header. Client users: their own calendar only, and X-Client is ignored.
 */
export const requireCalendar = createMiddleware<AppEnv>(async (c, next) => {
  const opened = await openCalendar(
    c.env,
    { appId: c.var.app.id, userId: c.var.userId, clientCalendarId: c.var.clientCalendarId },
    { client: c.req.header("X-Client"), member: c.req.header("X-Member") },
  );
  if (!opened.ok) return c.json({ error: opened.error }, opened.status);
  c.set("teamCalendar", opened.teamCalendar);
  c.set("calendar", opened.calendar);
  await next();
});

/** Agency and ordinary accounts only: a client's own sign-in never reaches billing, the client list or calendar creation. */
export const agencyOnly = createMiddleware<AppEnv>(async (c, next) => {
  if (c.var.clientCalendarId) return c.json({ error: "forbidden" }, 403);
  await next();
});

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export const HOSTED_APP = "app_hosted";
export const HOSTED_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * An owner session for a hosted account (30 days, or `ttl`), stamped with its current session_version. Creates the built-in hosted
 * app row on first use. `issuedAt` = when this sign-in happened: `now` for a real sign-in (password, emailed link,
 * Google, invite accept); the old session's issue time when re-issuing for the same sign-in (password change, sign out
 * of all devices), so re-issuing never makes a session "recently signed in".
 */
export async function hostedSession(
  env: AppEnv["Bindings"], userId: string, now: number, issuedAt = now, version?: number, ttl = HOSTED_SESSION_TTL_MS,
) {
  await env.DB.prepare(HOSTED_APP_ROW).bind(HOSTED_APP, `none:${HOSTED_APP}`, now).run();
  // `version` = the one a guarded bump just returned; read it here otherwise.
  const v = version ?? (await env.DB.prepare("SELECT session_version FROM users WHERE id = ?").bind(userId).first<{ session_version: number }>())?.session_version ?? 0;
  const token = await signSession(requireSessionSecret(env.SESSION_SECRET), { a: HOSTED_APP, u: userId, v, t: issuedAt }, now, ttl);
  return { token, expires_at: new Date(now + ttl).toISOString() };
}

// The built-in hosted app row. Its key hash can never match a real key.
const HOSTED_APP_ROW = "INSERT OR IGNORE INTO apps (id, name, api_key_hash, created_at) VALUES (?, 'Hosted', ?, ?)";

/**
 * A self-hosted install's owner (OWNER_PASSWORD) is the account with this fixed id. Its email is a placeholder that
 * can't receive mail (.invalid) or belong to anyone: it is never shown or emailed, and sign-up and log-in treat it as
 * an address with no account. The account has no password of its own: the password is the OWNER_PASSWORD secret.
 */
export const OWNER_USER = "owner";
export const OWNER_EMAIL = "owner@self-hosted.invalid";

/** Before the owner was an account, its rows lived under this app, user "owner". Sign-in moves them (adminLogin). */
const STANDALONE_APP = "app_standalone";

/** GET /api/admin/account: who is signed in (role "client" = a White-label client's own sign-in); 404 for host-app sessions. */
export async function accountInfo(c: Context<AppEnv>) {
  if (c.var.app.id !== HOSTED_APP) return c.json({ error: "not_found" }, 404);
  const row = await c.env.DB.prepare("SELECT email, client_calendar_id, password_hash IS NOT NULL AS has_password FROM users WHERE id = ?")
    .bind(c.var.userId).first<{ email: string; client_calendar_id: string | null; has_password: number }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  // The self-hosted owner: no email to show, and its password is the OWNER_PASSWORD secret.
  if (c.var.userId === OWNER_USER) return c.json({ email: null, role: "account", has_password: false, owner_password: true });
  if (!row.client_calendar_id) return c.json({ email: row.email, role: "account", has_password: !!row.has_password });
  const brand = await clientBrand(c.env.DB, row.client_calendar_id);
  // `own_team`: a member of the account's own team (not a White-label client or a client's team), who may connect AI apps.
  const ownTeam = await ownTeamMember(c.env.DB, row.client_calendar_id);
  return c.json({
    email: row.email, role: "client", has_password: !!row.has_password, business_name: brand?.name ?? "",
    login_path: brand ? `/login/${brand.slug}` : "/login", own_team: ownTeam,
  });
}
function requireSessionSecret(secret: string | undefined): string {
  if (!secret) throw new Error("SESSION_SECRET is not set");
  return secret;
}

/** Owner screens: `Authorization: Session <token>`. Sets the same vars as requireApp. */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("Authorization") ?? "";
  const token = header.startsWith("Session ") ? header.slice(8) : "";
  const s = token ? await verifySession(requireSessionSecret(c.env.SESSION_SECRET), token, Date.now()) : null;
  // A self-hosted owner's token from before the owner became an account: sign in again (which moves the old rows).
  if (!s || s.a === STANDALONE_APP) return c.json({ error: "unauthorized" }, 401);
  const app = await c.env.DB.prepare("SELECT id, name FROM apps WHERE id = ?").bind(s.a).first<AppRow>();
  if (!app) return c.json({ error: "unauthorized" }, 401);
  let clientCalendarId: string | null = null;
  if (s.a === HOSTED_APP) {
    const user = await c.env.DB.prepare("SELECT session_version, client_calendar_id FROM users WHERE id = ?")
      .bind(s.u).first<{ session_version: number; client_calendar_id: string | null }>();
    // A deleted account, or one whose sessions were ended (password change, "sign out of all devices", a removed
    // client sign-in), is signed out at once, not when its 30-day token runs out.
    if (!user || user.session_version !== s.v) return c.json({ error: "unauthorized" }, 401);
    clientCalendarId = user.client_calendar_id;
  }
  c.set("app", app);
  c.set("userId", s.u);
  c.set("clientCalendarId", clientCalendarId);
  c.set("sessionIssuedAt", s.t);
  c.set("sessionVersion", s.v);
  await next();
});

/** Host app → owner screens link. Mounted inside /api/v1 (API key auth). */
export async function createAdminSession(c: Context<AppEnv>) {
  const now = Date.now();
  const token = await signSession(requireSessionSecret(c.env.SESSION_SECRET), { a: c.var.app.id, u: c.var.userId }, now, SESSION_TTL_MS);
  return c.json({ token, expires_at: new Date(now + SESSION_TTL_MS).toISOString(), url: `/admin#session=${token}` }, 201);
}

/** Wrong owner passwords from one network in 15 minutes. Never a limit for everyone together: a stranger could use it to keep the owner out. */
const OWNER_LOGIN_LIMITS = { perEmail: 10, perIp: 30 };

/**
 * Self-hosted installs: the owner's password sign-in. 404 unless OWNER_PASSWORD is set (never on the hosted service).
 * The owner is an ordinary account (OWNER_USER) with a 12-hour session, as the password sign-in has always had.
 */
export const adminLogin = new Hono<AppEnv>();
adminLogin.post("/login", async (c) => {
  const password = c.env.OWNER_PASSWORD;
  if (!password) return c.notFound();
  const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
  const given = typeof body?.password === "string" ? body.password : "";
  const db = c.env.DB;
  const now = Date.now();
  const net = await ipKey(c.env, c.req.header("CF-Connecting-IP"));
  const attempt = await startAttempt(db, `#owner:${net}`, net, now, OWNER_LOGIN_LIMITS);
  if (!attempt.allowed) return c.json({ error: "too_many_tries" }, 429);
  if (!(await sameSecret(given, password))) {
    await new Promise((r) => setTimeout(r, 500)); // slow down guessing
    return c.json({ error: "unauthorized" }, 401);
  }
  await forgetAttempt(db, attempt.id);
  // One transaction: the account, and an older install's rows moved over to it (calendars, team members' calendars
  // included, as hosted rows are; MCP keys; AI app connections, whose codes and tokens hang off the grant). Every
  // statement is a no-op once done, so signing in again changes nothing. A fresh install has nothing to move.
  await db.batch([
    db.prepare(HOSTED_APP_ROW).bind(HOSTED_APP, `none:${HOSTED_APP}`, now),
    db.prepare("INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(OWNER_USER, OWNER_EMAIL, now),
    db.prepare("UPDATE calendars SET app_id = ?, account_user_id = ? WHERE app_id = ?").bind(HOSTED_APP, OWNER_USER, STANDALONE_APP),
    db.prepare("UPDATE mcp_keys SET app_id = ? WHERE app_id = ?").bind(HOSTED_APP, STANDALONE_APP),
    db.prepare("UPDATE oauth_grants SET app_id = ? WHERE app_id = ?").bind(HOSTED_APP, STANDALONE_APP),
  ]);
  return c.json(await hostedSession(c.env, OWNER_USER, now, now, undefined, SESSION_TTL_MS));
});
