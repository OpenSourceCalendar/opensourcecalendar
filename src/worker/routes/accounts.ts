// Hosted sign-up and log-in (invite-only, or open with SIGNUP = "open"). Everything here 404s unless signupOn(env).
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import { HOSTED_APP, hostedSession, OWNER_EMAIL } from "../auth";
import { forgetAttempt, INVITE_TOKEN_LIMITS, ipKey, startAttempt } from "../accounts/attempts";
import { weakPassword } from "../accounts/breach";
import { acceptInvite, clientBrand, openInvite, ownTeamMember } from "../accounts/client-users";
import { publicBase, signupOn, signupOpen } from "../accounts/config";
import { clientSignInEmail, noAccountEmail, passwordSetEmail, signInEmail, signUpEmail } from "../accounts/email";
import { DUMMY_HASH, hashPassword, needsRehash, passwordProblem, passwordsOn, sameBytes, verifyPassword } from "../accounts/password";
import { OAUTH_REQUEST, readIdToken, signSignInState, verifySignInState } from "../accounts/signin-state";
import { countLinkEmail, createUser, createUserWithInvite, inviteOpen, newAccountAllowed, linkAllowed, lookUp, memberByGoogle, normalizeEmail, openLink, revokeTokenStatements, saveLink, touchLogin, useLink, type Found, type UserRow } from "../accounts/store";
import { emailFrom } from "../email/send";
import { exchangeCode, googleConfig, signInUrl } from "../google/client";
import { parseBody } from "../lib/http";
import { randomToken, sha256Hex } from "../lib/ids";
import { imageUrl } from "../lib/image-url";
import { verifyTurnstile } from "../lib/turnstile";
import { parseBranding } from "../settings";
import type { AppEnv, Bindings } from "../types";
import { SLUG_HOLD_MS } from "./calendar";

export const accounts = new Hono<AppEnv>();
accounts.use("*", async (c, next) => (signupOn(c.env) ? next() : c.notFound()));

const canEmail = (env: Bindings) => !!emailFrom(env) && !!env.EMAIL;

accounts.get("/config", (c) =>
  c.json({ google: !!googleConfig(c.env), email: canEmail(c.env), passwords: passwordsOn(c.env), turnstile_site_key: c.env.TURNSTILE_SITE_KEY || null, public_url: publicBase(c.env), open: signupOpen(c.env),
    // A self-hosted copy's owner signs in with the OWNER_PASSWORD secret on /admin, not here: the pages link there.
    owner_password: !!c.env.OWNER_PASSWORD }));

accounts.get("/invite/:token", async (c) =>
  c.json({ valid: await inviteOpen(c.env.DB, await sha256Hex(c.req.param("token")), Date.now()) }));

/** Turnstile when this install has it (production); true otherwise. */
async function humanCheck(c: Context<AppEnv>, token: string | undefined, action: string): Promise<boolean> {
  if (!c.env.TURNSTILE_SECRET) return true;
  const hosts = [...new Set([new URL(publicBase(c.env)).hostname, new URL(c.req.url).hostname])];
  return verifyTurnstile(c.env.TURNSTILE_SECRET, token ?? "", c.req.header("CF-Connecting-IP") ?? null, { action, hostnames: hosts });
}

/** Password routes take small bodies only, so a huge "password" can't burn CPU. */
export const smallBody = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) });

const LinkInput = z.object({
  email: z.email().max(254),
  invite: z.string().max(200).optional(),
  turnstile_token: z.string().max(2048).optional(),
  /** Asked from a client's own sign-in page (/login/<slug>): an unknown address there gets no email in the product's name. */
  client: z.boolean().optional(),
});

/** Always 202 for a request that passes Turnstile; the work happens after the answer, so timing reveals nothing. */
accounts.post("/email-link", async (c) => {
  const body = await parseBody(c, LinkInput);
  if (!body.ok) return body.response;
  const ip = c.req.header("CF-Connecting-IP") ?? null;
  if (!(await humanCheck(c, body.data.turnstile_token, "login"))) return c.json({ error: "turnstile_failed" }, 400);
  const work = sendLink(c.env, normalizeEmail(body.data.email), body.data.invite ?? null, ip ?? "", Date.now(), body.data.client)
    .catch((err) => console.error(JSON.stringify({ event: "login_link_failed", error: String(err).slice(0, 200) })));
  c.executionCtx.waitUntil(work);
  return c.json({ sent: true }, 202);
});

async function sendLink(env: Bindings, email: string, invite: string | null, ip: string, now: number, fromClientPage = false) {
  const from = emailFrom(env);
  // The self-hosted owner's placeholder address has no inbox and signs in only with OWNER_PASSWORD: no link, ever.
  if (!from || !env.EMAIL || email === OWNER_EMAIL) return;
  const db = env.DB;
  const found = await lookUp(db, email);
  let inviteHash: string | null = null;
  let signup = false;
  if (!found) {
    // A valid invite still makes the account from the link. Without one, the link no longer makes a password-less
    // account: with open sign-up the address is told there's no account yet (under the same limits), and nothing else.
    const hash = invite ? await sha256Hex(invite) : null;
    if (hash && (await inviteOpen(db, hash, now))) inviteHash = hash;
    else {
      if (fromClientPage || !signupOpen(env) || !(await linkAllowed(db, email, await sha256Hex(`ip:${ip}`), now))) return;
      await countLinkEmail(db, email, await sha256Hex(`ip:${ip}`), now);
      await env.EMAIL.send(noAccountEmail(from, email, `${publicBase(env)}/signup`));
      return;
    }
    signup = true;
  }
  if (!(await linkAllowed(db, email, await sha256Hex(`ip:${ip}`), now))) return;
  const token = await saveLink(db, email, inviteHash, await sha256Hex(`ip:${ip}`), now);
  // A client's sign-in comes in the client's name and opens the client's own sign-in page. If its calendar is gone,
  // neutral wording and the plain page: a client never sees the product's name.
  const clientId = found && "user" in found ? found.user.client_calendar_id : null;
  if (clientId) {
    const brand = await clientBrand(db, clientId);
    const path = brand ? `/login/${brand.slug}/verify` : "/login/verify";
    await env.EMAIL.send(clientSignInEmail(from, email, `${publicBase(env)}${path}#t=${token}`, brand?.name ?? ""));
  } else {
    await env.EMAIL.send(signInEmail(from, email, `${publicBase(env)}/login/verify#t=${token}`, signup));
  }
}

const VerifyInput = z.object({
  token: z.string().min(1).max(200),
  browser_key: z.string().max(200).optional(),
  password: z.string().max(1024).optional(),
});

/** Is `key` the secret whose SHA-256 is `stored`? Compared in constant time. */
async function sameBrowser(key: string | undefined, stored: string | null): Promise<boolean> {
  if (!key || !stored) return false;
  const enc = new TextEncoder();
  return sameBytes(enc.encode(await sha256Hex(key)), enc.encode(stored));
}

accounts.post("/email-link/verify", smallBody, async (c) => {
  const body = await parseBody(c, VerifyInput);
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const now = Date.now();
  // A sign-up link (it carries a password hash) creates an account only for the one who chose that password: the
  // browser that signed up (its secret), or someone who types the password again. Until then the link is not used up,
  // so opening it on another device first costs nothing. Log-in and invite links skip this and ignore both fields.
  const open = await openLink(db, body.data.token, now);
  if (open?.password_hash && !(await sameBrowser(body.data.browser_key, open.browser_key_hash))) {
    if (!body.data.password) return c.json({ error: "password_needed" }, 400);
    // The password log-in's own limits (counted before hashing), so a link can't be used to guess without end.
    // Counted apart from password log-ins (as invite tries are): wrong log-in tries for this address, which need no
    // link, must not be able to block its owner's confirm.
    const attempt = await startAttempt(db, `#signup:${open.email}`, await ipKey(c.env, c.req.header("CF-Connecting-IP")), now);
    if (!attempt.allowed) return c.json({ error: "too_many_tries" }, 429);
    if (!(await verifyPassword(c.env, body.data.password, open.password_hash))) return c.json({ error: "wrong_password" }, 401);
    await forgetAttempt(db, attempt.id);
  }
  // Marked used only now, and only if still unused: of two clicks at once, one goes on and the other gets link_expired.
  const link = await useLink(db, body.data.token, now);
  if (!link) return c.json({ error: "link_expired" }, 400);
  let found: Found | { inviteUsed: true } = await lookUp(db, link.email);
  if (!found && link.inviteHash) found = await createUserWithInvite(db, link.email, undefined, link.inviteHash, now);
  else if (!found && link.passwordHash && signupOpen(c.env)) {
    // A sign-up link: the account is made now, with its password in the same INSERT. If one appeared since the
    // request, it is found above (or the INSERT loses the race) and is only signed in: its password is never changed.
    if (!(await newAccountAllowed(db, now))) return c.json({ error: "signups_full" }, 400); // only the inbox owner holds the link
    found = await createUser(db, link.email, undefined, now, link.passwordHash);
  }
  if (!found) return c.json({ error: "link_expired" }, 400); // a log-in link for an account deleted since
  if (!("user" in found)) return c.json({ error: "invite_used" }, 400);
  await touchLogin(db, found.user.id, now);
  // A sign-up link for an ordinary account that has no password: the proven password becomes its first one.
  const version = link.passwordHash ? await firstPassword(c.env, c.executionCtx, found.user, link.passwordHash, now) : undefined;
  return c.json({ ...(await hostedSession(c.env, found.user.id, now, now, version)), email: found.user.email });
});

/**
 * Saves `hash` as the account's first password, as the set-password route does (routes/password.ts: other sessions
 * end, open links and invites stop, a "password was set" email). Only while it still has no password and is an
 * ordinary account, in one guarded UPDATE: a password set meanwhile is never replaced. Returns the new session version,
 * or undefined when nothing was written (the person is then just signed in).
 */
async function firstPassword(env: Bindings, ctx: { waitUntil(promise: Promise<unknown>): void }, user: UserRow, hash: string, now: number): Promise<number | undefined> {
  const db = env.DB;
  const row = await db.prepare("SELECT session_version FROM users WHERE id = ? AND password_hash IS NULL AND client_calendar_id IS NULL")
    .bind(user.id).first<{ session_version: number }>();
  if (!row) return undefined;
  const [bumped] = await db.batch<{ session_version: number }>([
    db.prepare(
      `UPDATE users SET password_hash = ?, password_set_at = ?, session_version = session_version + 1
       WHERE id = ? AND password_hash IS NULL AND client_calendar_id IS NULL AND session_version = ? RETURNING session_version`,
    ).bind(hash, now, user.id, row.session_version),
    ...revokeTokenStatements(db, user.id, user.email, now, { version: row.session_version + 1, setAt: now }),
  ]);
  const version = bumped.results[0]?.session_version;
  if (version === undefined) return undefined;
  const from = emailFrom(env);
  if (from && env.EMAIL) {
    ctx.waitUntil(env.EMAIL.send(passwordSetEmail(from, user.email, false, null))
      .catch((err) => console.error(JSON.stringify({ event: "password_email_failed", error: String(err).slice(0, 200) }))));
  }
  return version;
}

/**
 * The calendar behind a sign-in page that may use Google: a member of a business's own team. Never a White-label
 * client or anyone on a client's team (they must not meet the product's name on Google's screen), and not the
 * business's own calendar (its owner signs in on the ordinary page).
 */
async function googleMember(env: Bindings, slug: string): Promise<string | null> {
  if (!googleConfig(env)) return null;
  const m = await env.DB.prepare(
    `SELECT m.id FROM calendars m JOIN calendars t ON t.id = m.team_calendar_id
     WHERE m.slug = ? AND m.app_id = ? AND m.member_status != 'removed'
       AND (t.account_user_id IS NULL OR t.external_user_id = t.account_user_id)`,
  ).bind(slug, HOSTED_APP).first<{ id: string }>();
  return m?.id ?? null;
}

/**
 * Name, logo and colours for /login/<slug>. Every hosted calendar answers, so this doesn't reveal which are clients;
 * `google` is true only for a member of a business's own team (so a team member's page does show which kind it is).
 */
accounts.get("/login-page/:slug", async (c) => {
  const db = c.env.DB;
  const slug = c.req.param("slug").slice(0, 60);
  type Cal = { slug: string; branding: string };
  let cal = await db.prepare("SELECT slug, branding FROM calendars WHERE slug = ? AND app_id = ?").bind(slug, HOSTED_APP).first<Cal>();
  if (!cal) {
    // A renamed calendar keeps its old address for 90 days: send the page to the new one.
    const held = await db.prepare("SELECT calendar_id FROM released_slugs WHERE slug = ? AND released_at > ?")
      .bind(slug, Date.now() - SLUG_HOLD_MS).first<{ calendar_id: string }>();
    if (held) cal = await db.prepare("SELECT slug, branding FROM calendars WHERE id = ? AND app_id = ?").bind(held.calendar_id, HOSTED_APP).first<Cal>();
  }
  if (!cal) return c.json({ error: "not_found" }, 404);
  const b = parseBranding(cal.branding);
  return c.json({ slug: cal.slug, name: b.business_name, logo_url: imageUrl(b.logo_key), color: b.color, style: b.style, google: !!(await googleMember(c.env, cal.slug)) });
});

const PasswordLogin = z.object({
  email: z.email().max(254),
  password: z.string().min(1).max(1024),
  turnstile_token: z.string().max(2048).optional(),
});

accounts.post("/password-login", smallBody, async (c) => {
  if (!passwordsOn(c.env)) return c.notFound();
  const body = await parseBody(c, PasswordLogin);
  if (!body.ok) return body.response;
  if (!(await humanCheck(c, body.data.turnstile_token, "login"))) return c.json({ error: "turnstile_failed" }, 400);
  const db = c.env.DB;
  const now = Date.now();
  const email = normalizeEmail(body.data.email);
  const ipk = await ipKey(c.env, c.req.header("CF-Connecting-IP"));
  // Limits first: a paused email or network costs no hashing. Unknown emails count the same, so nothing is revealed.
  const attempt = await startAttempt(db, email, ipk, now);
  if (!attempt.allowed) return c.json({ error: "too_many_tries" }, 429);
  const user = await db.prepare("SELECT id, password_hash, client_calendar_id FROM users WHERE email = ?")
    .bind(email).first<{ id: string; password_hash: string | null; client_calendar_id: string | null }>();
  // No account, or no password: check against a dummy so the answer takes the same time.
  const ok = await verifyPassword(c.env, body.data.password, user?.password_hash ?? DUMMY_HASH);
  if (!ok || !user?.password_hash) {
    console.log(JSON.stringify({ event: "password_login_failed", user: user?.id ?? null, reason: !user ? "unknown" : user.password_hash ? "wrong" : "no_password", ip: ipk.slice(0, 12) }));
    return c.json({ error: "wrong_password" }, 401);
  }
  await forgetAttempt(db, attempt.id);
  if (needsRehash(user.password_hash)) {
    // Only if the hash is still the one just checked: a password changed meanwhile isn't put back.
    await db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?")
      .bind(await hashPassword(c.env, body.data.password), user.id, user.password_hash).run();
  }
  await touchLogin(db, user.id, now);
  const slug = user.client_calendar_id
    ? ((await db.prepare("SELECT slug FROM calendars WHERE id = ?").bind(user.client_calendar_id).first<{ slug: string }>())?.slug ?? null)
    : null;
  return c.json({ ...(await hostedSession(c.env, user.id, now)), client_slug: slug });
});

const SignupInput = z.object({
  email: z.email().max(254),
  password: z.string().max(1024),
  turnstile_token: z.string().max(2048).optional(),
  // 32 random bytes in base64url, kept by the signing-up browser; only its SHA-256 is stored.
  browser_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  // The Allow page's pending request id, of the one shape Google's sign-in state accepts too.
  oauth: z.string().regex(OAUTH_REQUEST).optional(),
});

/**
 * Sign-up with email and password. Only checks that say nothing about who has an account are answered at once; then
 * always 202, and the work happens after the answer (as /email-link), so neither the answer nor its timing tells
 * whether the address has an account.
 */
accounts.post("/signup", smallBody, async (c) => {
  if (!passwordsOn(c.env)) return c.notFound();
  const body = await parseBody(c, SignupInput);
  if (!body.ok) return body.response;
  if (!(await humanCheck(c, body.data.turnstile_token, "login"))) return c.json({ error: "turnstile_failed" }, 400);
  const email = normalizeEmail(body.data.email);
  // One inbox must not start endless accounts as name+anything@. Only refused here, where a new account would be made.
  if (email.split("@")[0].includes("+")) return c.json({ error: "plus_address" }, 400);
  const problem = passwordProblem(body.data.password);
  if (problem) return c.json({ error: `password_${problem}` }, 400);
  if (await weakPassword(body.data.password, [email])) return c.json({ error: "password_weak" }, 400);
  const ip = c.req.header("CF-Connecting-IP") ?? "";
  const work = sendSignupLink(c.env, email, body.data.password, body.data.browser_key ?? null, body.data.oauth ?? null, ip, Date.now())
    .catch((err) => console.error(JSON.stringify({ event: "signup_link_failed", error: String(err).slice(0, 200) })));
  c.executionCtx.waitUntil(work);
  return c.json({ sent: true }, 202);
});

async function sendSignupLink(env: Bindings, email: string, password: string, browserKey: string | null, oauth: string | null, ip: string, now: number) {
  const from = emailFrom(env);
  // As in sendLink: the owner's placeholder address is never signed up (its account would otherwise take this password).
  if (!from || !env.EMAIL || email === OWNER_EMAIL) return;
  const db = env.DB;
  // An account with a password, or a White-label client's or team member's sign-in: its ordinary log-in link, and
  // nothing about this password is kept. A sign-up never changes an existing password.
  // An ordinary account with no password yet (made with Google, or before passwords): treated as a sign-up, so the
  // person ends up with the password they typed. Safe for the same reason a new account is: the click must prove the
  // password was chosen by whoever holds the link (the signing-up browser's secret, or the password typed again), and
  // someone typing another person's email with their own password holds neither that inbox nor that browser.
  const user = await db.prepare("SELECT password_hash, client_calendar_id FROM users WHERE email = ?")
    .bind(email).first<{ password_hash: string | null; client_calendar_id: string | null }>();
  if (user && (user.password_hash || user.client_calendar_id)) return sendLink(env, email, null, ip, now);
  if (!user && (!signupOpen(env) || !(await newAccountAllowed(db, now)))) return;
  const ipHash = await sha256Hex(`ip:${ip}`);
  if (!(await linkAllowed(db, email, ipHash, now))) return; // before hashing: a refused request costs no Argon2
  const browserKeyHash = browserKey ? await sha256Hex(browserKey) : null;
  const token = await saveLink(db, email, null, ipHash, now, { passwordHash: await hashPassword(env, password), browserKeyHash });
  // The fragment never reaches a server or a log: `s=1` tells the page it is a sign-up link (its wording only), and
  // the request id is checked for its shape again there.
  await env.EMAIL.send(signUpEmail(from, email, `${publicBase(env)}/login/verify#t=${token}&s=1${oauth ? `&oauth=${oauth}` : ""}`));
}

/**
 * Bad invite tokens: their own keys ("#invite:" email, "invite:" network) and their own limit, so they never count
 * toward any email's 5 or the network's 30 sign-in tries, and a few bad links can't block someone's sign-in.
 */
async function inviteTry(c: Context<AppEnv>, now: number) {
  const ipk = await ipKey(c.env, c.req.header("CF-Connecting-IP"));
  return startAttempt(c.env.DB, `#invite:${ipk}`, `invite:${ipk}`, now, INVITE_TOKEN_LIMITS);
}

const InviteToken = z.object({ token: z.string().min(1).max(200) });

accounts.post("/client-invite/check", smallBody, async (c) => {
  if (!passwordsOn(c.env)) return c.notFound();
  const body = await parseBody(c, InviteToken);
  if (!body.ok) return body.response;
  const now = Date.now();
  const attempt = await inviteTry(c, now);
  if (!attempt.allowed) return c.json({ error: "too_many_tries" }, 429);
  const inv = await openInvite(c.env.DB, body.data.token, now);
  const brand = inv && (await clientBrand(c.env.DB, inv.client_calendar_id));
  // One answer for expired, used, revoked, moved to another email and never existed.
  if (!inv || !brand) return c.json({ valid: false });
  await forgetAttempt(c.env.DB, attempt.id);
  return c.json({ valid: true, email: inv.email, ...brand, google: !!(await googleMember(c.env, brand.slug)) });
});

accounts.post("/client-invite/accept", smallBody, async (c) => {
  if (!passwordsOn(c.env)) return c.notFound();
  const body = await parseBody(c, InviteToken.extend({ password: z.string().max(1024) }));
  if (!body.ok) return body.response;
  const problem = passwordProblem(body.data.password);
  if (problem) return c.json({ error: `password_${problem}` }, 400);
  const db = c.env.DB;
  const now = Date.now();
  const attempt = await inviteTry(c, now);
  if (!attempt.allowed) return c.json({ error: "too_many_tries" }, 429);
  const inv = await openInvite(db, body.data.token, now);
  const brand = inv && (await clientBrand(db, inv.client_calendar_id));
  if (!inv || !brand) return c.json({ error: "invite_invalid" }, 400);
  await forgetAttempt(db, attempt.id);
  // Checked before the invite is used, so a refused password doesn't burn the link.
  if (await weakPassword(body.data.password, [inv.email, brand.name])) return c.json({ error: "password_weak" }, 400);
  // Also stops this sign-in's other open invites and emailed sign-in links (same batch).
  const version = await acceptInvite(db, body.data.token, inv, await hashPassword(c.env, body.data.password), now);
  if (version === null) return c.json({ error: "invite_invalid" }, 400);
  const from = emailFrom(c.env);
  if (from && c.env.EMAIL) {
    c.executionCtx.waitUntil(c.env.EMAIL.send(passwordSetEmail(from, inv.email, false, brand.name))
      .catch((err) => console.error(JSON.stringify({ event: "password_email_failed", error: String(err).slice(0, 200) }))));
  }
  // First-time set-up: signed straight in (the spec's deliberate exception to "no sign-in after a reset").
  return c.json({ ...(await hostedSession(c.env, inv.user_id, now, now, version)), client_slug: brand.slug });
});

const COOKIE = "osc_signin";
const COOKIE_ATTRS = "Path=/api/account/google; HttpOnly; Secure; SameSite=Lax";
const callbackUrl = (env: Bindings) => `${publicBase(env)}/api/account/google/callback`;
function secret(env: Bindings): string {
  if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET is not set");
  return env.SESSION_SECRET;
}

accounts.get("/google/start", async (c) => {
  const cfg = googleConfig(c.env);
  if (!cfg) return c.notFound();
  const here = new URL(c.req.url);
  const home = new URL(publicBase(c.env));
  // The cookie must be set on the host Google sends the browser back to.
  if (here.host !== home.host) return c.redirect(`${home.origin}${here.pathname}${here.search}`, 302);
  // From the Allow page (/oauth/authorize): the pending request's id (dropped unless well-formed, see signin-state).
  // The callback then goes back to that page only, so an invite or a member's page beside it is ignored.
  const oauth = c.req.query("oauth") ?? null;
  const invite = oauth ? undefined : c.req.query("invite");
  // From a team member's own sign-in page: the callback then signs in that member only, and goes back there if it can't.
  const member = !oauth && /^[a-z0-9-]{1,60}$/.test(c.req.query("member") ?? "") ? c.req.query("member")! : null;
  // Checked before Google's screen too: a client's team never meets the product's name there.
  if (member && !(await googleMember(c.env, member))) return c.redirect(`${home.origin}/login/${member}?error=client_account`, 302);
  const nonce = randomToken();
  const state = await signSignInState(secret(c.env), nonce, invite ? await sha256Hex(invite) : null, Date.now(), member, oauth);
  c.header("Set-Cookie", `${COOKIE}=${nonce}; Max-Age=900; ${COOKIE_ATTRS}`);
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cache-Control", "no-store");
  return c.redirect(signInUrl(cfg, callbackUrl(c.env), state), 302);
});

accounts.get("/google/callback", async (c) => {
  const cfg = googleConfig(c.env);
  if (!cfg) return c.notFound();
  c.header("Set-Cookie", `${COOKIE}=; Max-Age=0; ${COOKIE_ATTRS}`);
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cache-Control", "no-store");
  let page = "/login";
  const fail = (error: string) => c.redirect(`${publicBase(c.env)}${page}${page.includes("?") ? "&" : "?"}error=${error}`, 302);
  const now = Date.now();
  const state = await verifySignInState(secret(c.env), c.req.query("state") ?? "", now);
  const cookie = getCookie(c, COOKIE);
  // Started on the Allow page: every answer goes back there. Never a free-form address: the fixed path and the
  // request id, which the signed state only carries when it has the exact shape of one.
  const allowPage = state?.oauth ? `/oauth/authorize?request=${state.oauth}` : null;
  if (allowPage) page = allowPage;
  else if (state?.member) page = `/login/${state.member}`;
  // `memberPage`: a team member's own sign-in page, for the app to remember (as the member-page branch below does).
  const signedIn = (token: string, memberPage?: string) =>
    c.redirect(`${publicBase(c.env)}${allowPage ?? "/admin"}#login=${token}${memberPage ? `&page=${memberPage}` : ""}`, 302);
  if (!state || !cookie || cookie !== state.nonce) return fail("expired");
  const code = c.req.query("code");
  if (!code) return fail("cancelled");
  let who: { sub: string; email: string } | null = null;
  try {
    who = readIdToken((await exchangeCode(cfg, code, callbackUrl(c.env))).id_token);
  } catch {
    return fail("google");
  }
  if (!who) return fail("google");
  const db = c.env.DB;
  if (state.member && !allowPage) {
    const calendarId = await googleMember(c.env, state.member);
    if (!calendarId) return fail("client_account");
    const member = await memberByGoogle(db, calendarId, who.email, who.sub, now);
    if (!member) {
      // Someone else's Google account on this member's page. If it has an account of its own (typically the owner,
      // sent here by a browser that last signed in as the member), that account is signed in, exactly as the ordinary
      // page would. Never a new account from here, and never another member's or a client's sign-in.
      const own = await lookUp(db, who.email, who.sub);
      if (!own || !("user" in own)) return fail("no_member");
      await touchLogin(db, own.user.id, now);
      const { token } = await hostedSession(c.env, own.user.id, now);
      return c.redirect(`${publicBase(c.env)}/admin#login=${token}`, 302);
    }
    if (!("user" in member)) return fail("google_mismatch");
    const token = await memberSignedIn(c.env, member.user.id, now);
    return c.redirect(`${publicBase(c.env)}/admin#login=${token}&page=${state.member}`, 302);
  }
  let found: Found | { inviteUsed: true } = await lookUp(db, who.email, who.sub);
  if (!found && state.inviteHash) found = await createUserWithInvite(db, who.email, who.sub, state.inviteHash, now);
  else if (!found && signupOpen(c.env)) {
    // A new account: never for a name+anything@ address (one inbox, endless accounts). Logging in to one still works.
    if (who.email.split("@")[0].includes("+")) return fail("plus_address");
    if (await newAccountAllowed(db, now)) found = await createUser(db, who.email, who.sub, now);
  }
  if (!found) return fail("no_account");
  if ("clientOnly" in found && allowPage) {
    // On the Allow page a member of a business's own team may sign in with Google (the same rule as the member's own
    // page: never a White-label client or anyone on a client's team). Nothing is created here.
    const calendarId = await clientCalendarOf(db, who.sub, who.email);
    if (!calendarId || !(await ownTeamMember(db, calendarId))) return fail("client_account");
    const member = await memberByGoogle(db, calendarId, who.email, who.sub, now);
    if (!member) return fail("no_member");
    if (!("user" in member)) return fail("google_mismatch");
    const slug = await db.prepare("SELECT slug FROM calendars WHERE id = ?").bind(calendarId).first<string>("slug");
    return signedIn(await memberSignedIn(c.env, member.user.id, now), slug ?? undefined);
  }
  if ("clientOnly" in found) {
    // A team member who signs in with Google, on the ordinary page: say so (they have a page of their own).
    const member = await db.prepare(
      "SELECT 1 FROM users u JOIN calendars c ON c.id = u.client_calendar_id WHERE u.google_sub = ? AND c.team_calendar_id IS NOT NULL",
    ).bind(who.sub).first();
    return fail(member ? "member_account" : "client_account");
  }
  if ("mismatch" in found) return fail("google_mismatch");
  if ("inviteUsed" in found) return fail("invite_used");
  await touchLogin(db, found.user.id, now);
  const { token } = await hostedSession(c.env, found.user.id, now);
  return signedIn(token);
});

/** The calendar of the client or member sign-in a Google account belongs to: by its Google id, else by email. */
async function clientCalendarOf(db: D1Database, sub: string, email: string): Promise<string | null> {
  const q = (col: string, v: string) =>
    db.prepare(`SELECT client_calendar_id FROM users WHERE ${col} = ? AND client_calendar_id IS NOT NULL`).bind(v).first<{ client_calendar_id: string }>();
  return ((await q("google_sub", sub)) ?? (await q("email", email)))?.client_calendar_id ?? null;
}

/**
 * A team member signed in through Google: their session token. The emailed set-password link is spent (a password
 * can be set on the Account page), so it can't be used later to sign this session out.
 */
async function memberSignedIn(env: Bindings, userId: string, now: number): Promise<string> {
  await touchLogin(env.DB, userId, now);
  await env.DB.prepare("UPDATE client_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(now, userId).run();
  return (await hostedSession(env, userId, now)).token;
}
