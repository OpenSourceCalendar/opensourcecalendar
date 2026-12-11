// A signed-in person's own password, and "sign out of all devices". Hosted accounts only (agencies, ordinary
// accounts and White-label clients alike); 404 for host-app sessions. The self-hosted owner may sign out everywhere
// but has no password here: theirs is the OWNER_PASSWORD secret.
import { Hono } from "hono";
import { z } from "zod";
import { HOSTED_APP, hostedSession, OWNER_USER, SESSION_TTL_MS } from "../auth";
import { forgetAttempt, ipKey, startAttempt } from "../accounts/attempts";
import { weakPassword } from "../accounts/breach";
import { clientBrand } from "../accounts/client-users";
import { passwordSetEmail } from "../accounts/email";
import { hashPassword, passwordProblem, passwordsOn, verifyPassword } from "../accounts/password";
import { revokeTokenStatements } from "../accounts/store";
import { emailFrom } from "../email/send";
import { parseBody } from "../lib/http";
import { smallBody } from "./accounts";
import type { AppEnv } from "../types";

/** Signed in this recently = has just proved the inbox or the password, so no current password is needed. */
export const FRESH_SIGN_IN_MS = 15 * 60_000;

export const passwordRoutes = new Hono<AppEnv>();

const SetBody = z.object({ password: z.string().max(1024), current_password: z.string().max(1024).optional() });

passwordRoutes.post("/password", smallBody, async (c) => {
  if (c.var.app.id !== HOSTED_APP || c.var.userId === OWNER_USER || !passwordsOn(c.env)) return c.json({ error: "not_found" }, 404);
  const body = await parseBody(c, SetBody);
  if (!body.ok) return body.response;
  const problem = passwordProblem(body.data.password);
  if (problem) return c.json({ error: `password_${problem}` }, 400);
  const db = c.env.DB;
  const now = Date.now();
  const user = await db.prepare("SELECT id, email, password_hash, client_calendar_id FROM users WHERE id = ?")
    .bind(c.var.userId).first<{ id: string; email: string; password_hash: string | null; client_calendar_id: string | null }>();
  if (!user) return c.json({ error: "unauthorized" }, 401);

  // A stolen old session must not be able to add or change a password: either a recent sign-in (emailed link,
  // Google, password or invite), or the current password.
  if (now - c.var.sessionIssuedAt >= FRESH_SIGN_IN_MS) {
    if (!user.password_hash || !body.data.current_password) return c.json({ error: "reauth_required" }, 403);
    // Same limits as password sign-in, so an old session can't be used to guess the password without limit.
    const attempt = await startAttempt(db, user.email, await ipKey(c.env, c.req.header("CF-Connecting-IP")), now);
    if (!attempt.allowed) return c.json({ error: "too_many_tries" }, 429);
    if (!(await verifyPassword(c.env, body.data.current_password, user.password_hash))) return c.json({ error: "wrong_password" }, 403);
    await forgetAttempt(db, attempt.id);
  }

  const brand = user.client_calendar_id ? await clientBrand(db, user.client_calendar_id) : null;
  if (await weakPassword(body.data.password, [user.email, brand?.name])) return c.json({ error: "password_weak" }, 400);

  // One batch, all guarded by the version this token carries: if another request (a password change, "sign out of all
  // devices") bumped it after requireSession let this one in, nothing is written and this token isn't renewed.
  const hash = await hashPassword(c.env, body.data.password);
  const [bumped] = await db.batch<{ session_version: number }>([
    db.prepare("UPDATE users SET password_hash = ?, password_set_at = ?, session_version = session_version + 1 WHERE id = ? AND session_version = ? RETURNING session_version")
      .bind(hash, now, user.id, c.var.sessionVersion),
    ...revokeTokenStatements(db, user.id, user.email, now, { version: c.var.sessionVersion + 1, setAt: now }),
  ]);
  const version = bumped.results[0]?.session_version;
  if (version === undefined) return c.json({ error: "unauthorized" }, 401);
  const from = emailFrom(c.env);
  if (from && c.env.EMAIL) {
    // A client sign-in whose calendar is gone gets neutral wording, never the product's name.
    const mail = passwordSetEmail(from, user.email, !!user.password_hash, user.client_calendar_id ? (brand?.name ?? "") : null);
    c.executionCtx.waitUntil(c.env.EMAIL.send(mail).catch((err) => console.error(JSON.stringify({ event: "password_email_failed", error: String(err).slice(0, 200) }))));
  }
  // This device stays signed in with a token of the new version; every other one is signed out. The new token keeps
  // this sign-in's issue time: changing a password is not a fresh sign-in.
  return c.json(await hostedSession(c.env, user.id, now, c.var.sessionIssuedAt, version));
});

passwordRoutes.post("/sign-out-everywhere", async (c) => {
  if (c.var.app.id !== HOSTED_APP) return c.json({ error: "not_found" }, 404);
  const now = Date.now();
  const db = c.env.DB;
  // Only from the version this token carries: a token already signed out by a racing bump can't renew itself. Every
  // connected AI app is disconnected in the same transaction, under the same guard, so a stale token disconnects
  // nothing. (The revoke runs first, while the version is still the one this token carries; MCP keys stay.)
  const [, bumped] = await db.batch<{ session_version: number }>([
    db.prepare(
      `UPDATE oauth_grants SET revoked_at = ? WHERE app_id = 'app_hosted' AND user_id = ? AND revoked_at IS NULL
       AND EXISTS (SELECT 1 FROM users WHERE id = ? AND session_version = ?)`,
    ).bind(now, c.var.userId, c.var.userId, c.var.sessionVersion),
    db.prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ? AND session_version = ? RETURNING session_version")
      .bind(c.var.userId, c.var.sessionVersion),
  ]);
  const row = bumped.results[0];
  if (!row) return c.json({ error: "unauthorized" }, 401);
  // Same sign-in, same issue time: otherwise a stolen old token could call this to look "recently signed in" and then
  // add a password without knowing the current one.
  // The owner's sessions keep the password sign-in's 12 hours.
  const ttl = c.var.userId === OWNER_USER ? SESSION_TTL_MS : undefined;
  return c.json(await hostedSession(c.env, c.var.userId, now, c.var.sessionIssuedAt, row.session_version, ttl));
});
