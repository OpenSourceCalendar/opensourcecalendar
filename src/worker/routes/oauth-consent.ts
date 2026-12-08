// /api/oauth: what the Allow page (/oauth/authorize) calls. POST /request checks an app's authorize request and stores
// it (no sign-in needed: the person may not have signed in yet); POST /request/view says what the page shows (the id
// rides in the body, never the path, which logs keep); POST /consent is Allow or Cancel. The last two need the
// person's session and act only as that sign-in: X-Client and X-Member are never read, so the page can't be made to
// connect some other calendar. Nothing here answers with a
// redirect the browser follows by itself: the page moves only on a click (Allow, Cancel, or "Go back" after a fault).
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { ipKey } from "../accounts/attempts";
import { HOSTED_APP, requireSession, STANDALONE_APP } from "../auth";
import { notFound, parseBody, readUpTo } from "../lib/http";
import { newId } from "../lib/ids";
import { bump } from "../mcp/limits";
import { checkRequest, mayConnect, withParams } from "../oauth/flow";
import { issuer, oauthOn } from "../oauth/hosts";
import { loopback, redirectHost } from "../oauth/redirects";
import { createRequest, findRequest, getClient, insertCode, insertGrant, revokeSameGrant, useRequest } from "../oauth/store";
import { parseBranding } from "../settings";
import type { AppEnv } from "../types";

/** Requests an hour. Roomy per address (claude.ai's users share a few addresses), with a breaker for everyone. */
export const REQUEST_LIMITS = { perAddress: 300, everywhere: 3000 };
const MAX_BODY = 8192;
const MAX_ID = 100;

export const oauthApi = new Hono<AppEnv>();

// Every answer is about one person's pending sign-in: never cached anywhere. And all of it is off where OAuth is.
oauthApi.use("*", async (c, next) => {
  if (!oauthOn(c.env)) {
    const res = notFound(c);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  await next();
  c.res.headers.set("Cache-Control", "no-store");
});

/** Hosted sign-ins and the self-hosted owner only, as for MCP keys: a host app's session gets 404. */
const ownSignIn: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.var.app.id !== HOSTED_APP && c.var.app.id !== STANDALONE_APP) return notFound(c);
  await next();
};

const expired = () => Response.json({ error: "expired" }, { status: 404 });

/** Is the body sent as JSON? A page on another site can post text/plain or a form without asking first; JSON needs
 * a preflight, which fails here (no CORS on /api/oauth). */
const sentAsJson = (type: string | undefined) => type?.split(";", 1)[0].trim().toLowerCase() === "application/json";

oauthApi.post("/request", async (c) => {
  // Counted per address before any work, refused tries too.
  const now = Date.now();
  const ip = await ipKey(c.env, c.req.header("CF-Connecting-IP"));
  const limited = () => c.json({ error: "rate_limited" }, 429, { "Retry-After": "3600" });
  if ((await bump(c.env.DB, `rq:ip:${ip}`, now)) > REQUEST_LIMITS.perAddress) return limited();
  if (!sentAsJson(c.req.header("Content-Type"))) return c.json({ error: "invalid_request" }, 400);

  const bytes = Number(c.req.header("Content-Length") ?? 0) > MAX_BODY ? null : await readUpTo(c.req.raw.body, MAX_BODY);
  let q: unknown = null;
  try {
    if (bytes) q = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // answered below
  }
  if (!q || typeof q !== "object" || Array.isArray(q)) return c.json({ error: "invalid_request" }, 400);

  const checked = await checkRequest(c.env, c.req.raw, q as Record<string, unknown>, ip, now);
  if (!checked.ok) {
    if (checked.status === 429) return limited();
    return c.json({ error: checked.error, ...(checked.back && { return_to: checked.return_to, back: checked.back }) }, checked.status);
  }
  // The breaker for everyone counts stored requests only (the rows this route makes): junk is bounded per address
  // above and can't use up the hour for everyone.
  const all = await bump(c.env.DB, "rq:all", now);
  if (all > REQUEST_LIMITS.everywhere) {
    if (all === REQUEST_LIMITS.everywhere + 1) console.warn(JSON.stringify({ event: "oauth_request_breaker" }));
    return limited();
  }
  return c.json({ request: await createRequest(c.env.DB, checked.request, now) });
});

// The id is a capability for this request (it lets a signed-in person Allow or Cancel it), so it is sent in the
// body: paths are what logs record.
oauthApi.post("/request/view", requireSession, ownSignIn, async (c) => {
  const body = await parseBody(c, z.object({ request: z.string().min(1) }));
  if (!body.ok) return body.response;
  const id = body.data.request;
  const r = id.length <= MAX_ID ? await findRequest(c.env.DB, id, Date.now()) : null;
  if (!r) return expired();
  const who = await mayConnect(c.env, { appId: c.var.app.id, userId: c.var.userId });
  if (!who) return c.json({ error: "unauthorized" }, 401);
  const client = await getClient(c.env.DB, r.client_id);
  return c.json({
    // The site the app sends the person back to leads: an app's name is whatever it chose to call itself.
    site: loopback(r.redirect_uri) ? "local" : redirectHost(r.redirect_uri),
    name: client?.name ?? "",
    business: who.ok ? parseBranding(who.calendar.branding).business_name || null : null,
    email: who.email,
    scope: r.scope,
    can_allow: who.ok,
    ...(!who.ok && { reason: who.reason }),
    // The page may offer the first-run set-up form: only to a sign-in that may make its own calendar (agencyOnly's
    // rule on POST /api/admin/calendar). A client's or team member's missing calendar reads no_calendar too.
    can_setup: !who.ok && who.reason === "no_calendar" && !c.var.clientCalendarId,
  });
});

oauthApi.post("/consent", requireSession, ownSignIn, async (c) => {
  const body = await parseBody(c, z.object({
    request: z.string().min(1).max(MAX_ID), allow: z.boolean(), scope: z.enum(["bookings", "calendar"]).optional(),
  }));
  if (!body.ok) return body.response;
  const now = Date.now();
  // Used up whatever happens next: Allow and Cancel are each one click, and a refused Allow starts again in the app.
  const r = await useRequest(c.env.DB, body.data.request, now);
  if (!r) return expired();
  const iss = issuer(c.env, c.req.raw);
  if (!body.data.allow) return c.json({ redirect: withParams(r.redirect_uri, { error: "access_denied", state: r.state, iss }) });

  const who = await mayConnect(c.env, { appId: c.var.app.id, userId: c.var.userId });
  if (!who) return c.json({ error: "unauthorized" }, 401);
  if (!who.ok) return c.json({ error: who.reason }, 403);
  // The person may give less than the app asked for, never more.
  const scope = body.data.scope ?? r.scope;
  if (r.scope === "bookings" && scope === "calendar") return c.json({ error: "invalid_scope" }, 400);

  const appId = c.var.app.id as typeof HOSTED_APP | typeof STANDALONE_APP;
  const grant = { clientId: r.client_id, appId, userId: c.var.userId, scope, resource: r.resource, redirectUri: r.redirect_uri };
  const grantId = newId("og");
  const code = await insertCode(c.env.DB, grantId, { clientId: r.client_id, redirectUri: r.redirect_uri, resource: r.resource, codeChallenge: r.code_challenge }, now);
  // One transaction: the old grant for this app, sign-in and resource is replaced by the new one, and the code comes
  // with it, only when the sign-in is under the cap without the old one. Over it, nothing changes: a re-Allow can't
  // end a connection that works.
  const [, inserted] = await c.env.DB.batch([revokeSameGrant(c.env.DB, grant, now), insertGrant(c.env.DB, grantId, grant, now), code.statement]);
  if (inserted.meta.changes !== 1) return c.json({ error: "too_many" }, 409);
  return c.json({ redirect: withParams(r.redirect_uri, { code: code.code, state: r.state, iss }) });
});
