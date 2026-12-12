// The MCP addresses. Each request: find the calendar, check the limits, build a server with this door's tools.
import type { Context } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ipKey } from "../accounts/attempts";
import { HOSTED_APP, openCalendar } from "../auth";
import { demoOn } from "../demo/demo";
import { entitlements, type Entitlements } from "../billing/entitlements";
import { resourceHere } from "../oauth/hosts";
import { PREFIX } from "../oauth/store";
import { accessGrant, markUsed, touchGrant } from "../oauth/tokens";
import { calendarById, calendarBySlug } from "../routes/public";
import { parseBranding, parseRules, type Rules } from "../settings";
import type { AppEnv, CalendarRow } from "../types";
import { browserPage, fromBrowser } from "./browser-page";
import { findKey, touchKey } from "./keys";
import { allowKeyCall, allowPublicRead } from "./limits";
import { registerOwnerTools } from "./owner-tools";
import { preflight, refuse, serveMcp } from "./serve";
import { registerBookingTools, type Door } from "./tools";

/** Named for the business, never for us: a White-label client's customers see this. */
const newServer = (cal: CalendarRow) => new McpServer({ name: parseBranding(cal.branding).business_name || "Booking", version: "1.0.0" });

async function doorFor(c: Context<AppEnv>, kind: Door["kind"], cal: CalendarRow, team: CalendarRow): Promise<Door> {
  const ip = c.req.header("CF-Connecting-IP") ?? null;
  return { kind, cal, team, env: c.env, ctx: c.executionCtx, origin: new URL(c.req.url).origin, ip, ipKey: await ipKey(c.env, ip) };
}

/**
 * Is the public door open? The business's own choice wins. Not chosen: closed on the hosted Free plan (the door has no
 * "are you human" check, and junk bookings could use up its 10 emailed bookings a month), open everywhere else.
 */
export const publicDoorOn = (rules: Pick<Rules, "mcp_public">, ent: Pick<Entitlements, "limited">) => rules.mcp_public ?? !ent.limited;

/** /mcp/book/<slug>: no sign-in. A customer's own AI. */
export async function publicDoor(c: Context<AppEnv>): Promise<Response> {
  if (c.req.method === "OPTIONS") return preflight();
  const cal = await calendarBySlug(c.env.DB, c.req.param("slug") ?? "");
  if (!cal) return refuse("not_found", 404);
  // A team's switch (and its plan, and its limits) cover its members' doors.
  const team = cal.team_calendar_id ? await calendarById(c.env.DB, cal.team_calendar_id) : cal;
  if (!publicDoorOn(parseRules(team.rules), await entitlements(c.env, team))) return refuse("not_found", 404);
  if (fromBrowser(c)) {
    const look = parseBranding(team.branding);
    return browserPage(c, { business: look.business_name, color: look.color, signIn: false, booking: `/book/${cal.slug}` });
  }
  const door = await doorFor(c, "public", cal, team);
  if (!(await allowPublicRead(c.env.DB, team.id, door.ipKey, Date.now()))) return refuse("rate_limited", 429);
  const server = newServer(cal);
  registerBookingTools(server, door);
  return serveMcp(c.req.raw, server);
}

/** Where an OAuth sign-in can be found, on a host that offers one; a bare 401 elsewhere (key-only). `invalidToken`:
 * an access token that is no good any more, so the app signs in again. */
function unauthorized(c: Context<AppEnv>, invalidToken = false) {
  const res = refuse("unauthorized", 401);
  const metadata = `resource_metadata="${new URL(c.req.url).origin}/.well-known/oauth-protected-resource/mcp"`;
  if (resourceHere(c.env, c.req.raw)) res.headers.set("WWW-Authenticate", `Bearer ${invalidToken ? 'error="invalid_token", ' : ""}${metadata}`);
  return res;
}

/** /mcp: a business's own agent, signed in with a key. */
export async function keyDoor(c: Context<AppEnv>): Promise<Response> {
  if (c.req.method === "OPTIONS") return preflight();
  if (fromBrowser(c) && !demoOn(c.env)) return browserPage(c, { business: "", color: "#1e40af", signIn: true }); // the demo has no owner's door
  const header = c.req.header("Authorization") ?? "";
  if (header.startsWith(`Bearer ${PREFIX.access}`)) return tokenDoor(c, header.slice(7));
  const key = header.startsWith("Bearer ") ? await findKey(c.env.DB, header.slice(7)) : null;
  if (!key) return unauthorized(c);
  const now = Date.now();
  if (!(await allowKeyCall(c.env.DB, key.id, now))) return refuse("rate_limited", 429);

  // The key acts as the sign-in that made it, read as it is NOW: a removed sign-in opens nothing.
  let clientCalendarId: string | null = null;
  if (key.app_id === HOSTED_APP) {
    const user = await c.env.DB.prepare("SELECT client_calendar_id FROM users WHERE id = ?").bind(key.user_id).first<{ client_calendar_id: string | null }>();
    if (!user) return unauthorized(c);
    clientCalendarId = user.client_calendar_id;
  }
  // The same rule as the owner screens: a client's sign-in gets its own calendar, and an agency's key made for a
  // client is checked like X-Client. A team member's own key opens the member's calendar, and openCalendar's 14-day
  // rule for a switched-off team applies to it here too.
  const caller = { appId: key.app_id, userId: key.user_id, clientCalendarId };
  const opened = await openCalendar(c.env, caller, { client: key.client_id });
  if (!opened.ok) return unauthorized(c);
  const cal = opened.calendar;
  const team = cal.team_calendar_id ? await calendarById(c.env.DB, cal.team_calendar_id) : cal;

  c.executionCtx.waitUntil(touchKey(c.env.DB, key.id, now));
  const door = { ...(await doorFor(c, "key", cal, team)), keyId: key.id, caller, scope: key.scope, keyClientId: key.client_id };
  const server = newServer(cal);
  registerBookingTools(server, door);
  if (key.scope === "full") registerOwnerTools(server, door);
  return serveMcp(c.req.raw, server);
}

/** /mcp with an OAuth access token: the grant acts as the sign-in that allowed it, read as it is NOW. */
async function tokenDoor(c: Context<AppEnv>, bearer: string): Promise<Response> {
  const now = Date.now();
  const grant = await accessGrant(c.env.DB, bearer, now);
  // A token works only on the host it was issued for.
  if (!grant || new URL(grant.resource).origin !== new URL(c.req.url).origin) return unauthorized(c, true);
  if (!(await allowKeyCall(c.env.DB, grant.id, now))) return refuse("rate_limited", 429);

  // The key path's own look-up: a removed sign-in is a dead token (401, sign in again).
  let clientCalendarId: string | null = null;
  if (grant.app_id === HOSTED_APP) {
    const user = await c.env.DB.prepare("SELECT client_calendar_id FROM users WHERE id = ?").bind(grant.user_id).first<{ client_calendar_id: string | null }>();
    if (!user) return unauthorized(c, true);
    clientCalendarId = user.client_calendar_id;
  }
  // Signed in, but nothing to open (a switched-off team, no calendar): 403. A 401 would send the app to sign in
  // again, forever. Never a client: a connection opens the sign-in's own calendar and reaches clients through client_id.
  const caller = { appId: grant.app_id, userId: grant.user_id, clientCalendarId };
  const opened = await openCalendar(c.env, caller, {});
  if (!opened.ok) return refuse(opened.error, 403);
  const cal = opened.calendar;
  const team = cal.team_calendar_id ? await calendarById(c.env.DB, cal.team_calendar_id) : cal;

  // The first-use mark is what ends the old refresh token's grace (oauth/store.ts retryRefresh). Written once: a token
  // already marked costs no write.
  c.executionCtx.waitUntil(Promise.all([
    grant.token_first_used_at === null ? markUsed(c.env.DB, bearer, now) : null,
    touchGrant(c.env.DB, grant.id, now),
  ]));
  const scope: "full" | "booking" = grant.scope === "calendar" ? "full" : "booking";
  const door = { ...(await doorFor(c, "key", cal, team)), keyId: grant.id, caller, scope, keyClientId: null };
  // The app the person connected is ours, so the server is named for us (a key's carries the business's name).
  const server = new McpServer({ name: "Open Source Calendar", version: "1.0.0" });
  registerBookingTools(server, door);
  if (scope === "full") registerOwnerTools(server, door);
  return serveMcp(c.req.raw, server);
}
