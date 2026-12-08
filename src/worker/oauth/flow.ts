// The checks behind the Allow page: is an authorize request good enough to store, and may this sign-in connect an app.
// Rule for every answer: nothing here sends the browser anywhere by itself. A fault in a request whose client and
// redirect address are good gives a "Go back" address for the person to click; a bad client or redirect address gives
// nothing to go back to (we can't know the address is the app's).
import { ownTeamMember } from "../accounts/client-users";
import { openCalendar, STANDALONE_APP, type Caller } from "../auth";
import type { Bindings, CalendarRow } from "../types";
import { findClient } from "./clients";
import { issuer, resources } from "./hosts";
import { redirectHost, redirectMatches } from "./redirects";
import type { RequestRow, Scope } from "./store";

const MAX_STATE = 1024;
// RFC 7636: 43 to 128 characters of the base64url alphabet (an S256 challenge is 43).
const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;

/** `uri` with these parameters added after its own query, which is kept exactly as registered (a null value is left
 * out). `uri` is always a checked redirect address: no fragment. */
export function withParams(uri: string, params: Record<string, string | null>): string {
  const add = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) add.append(k, v);
  const joint = !uri.includes("?") ? "?" : uri.endsWith("?") || uri.endsWith("&") ? "" : "&";
  return `${uri}${joint}${add}`;
}

/** The scope asked for: none or both = calendar; null for anything else. */
export function parseScope(raw: unknown): Scope | null {
  if (raw === undefined || raw === null) return "calendar";
  if (typeof raw !== "string") return null;
  const asked = raw.split(" ").filter(Boolean);
  if (!asked.every((s) => s === "bookings" || s === "calendar")) return null;
  return asked.length === 0 || asked.includes("calendar") ? "calendar" : "bookings";
}

export type RequestFault = { status: 400 | 429; error: string; return_to?: string; back?: string };
export type GoodRequest = Omit<RequestRow, "created_at" | "expires_at" | "used_at">;

/**
 * Checks an authorize request (the fields of /oauth/authorize's query, as the page sends them). Order: the client,
 * then the redirect address (both faults give no way back), then the rest. `ipKey` is for the client lookup's limits.
 */
export async function checkRequest(
  env: Bindings, req: Request, q: Record<string, unknown>, ipKey: string, now: number,
): Promise<{ ok: true; request: GoodRequest } | ({ ok: false } & RequestFault)> {
  if (typeof q.client_id !== "string" || !q.client_id) return { ok: false, status: 400, error: "invalid_client" };
  const found = await findClient(env, req, q.client_id, ipKey, now);
  if ("error" in found) {
    return found.error === "rate_limited" ? { ok: false, status: 429, error: "rate_limited" } : { ok: false, status: 400, error: "invalid_client" };
  }
  const uri = q.redirect_uri;
  if (typeof uri !== "string" || !redirectMatches(found.client.redirect_uris, uri)) return { ok: false, status: 400, error: "invalid_redirect_uri" };

  // From here the address is the app's own: a fault can name it and offer to go back.
  // state is optional (empty = none); one that is too long or not text is refused and not echoed back.
  const stateOk = q.state === undefined || q.state === null || (typeof q.state === "string" && q.state.length <= MAX_STATE);
  const state = stateOk && typeof q.state === "string" && q.state ? q.state : null;
  const fault = (error: string) => ({
    ok: false as const, status: 400 as const, error,
    return_to: redirectHost(uri)!,
    back: withParams(uri, { error, state, iss: issuer(env, req) }),
  });
  if (q.response_type !== "code") return fault("unsupported_response_type");
  if (!stateOk) return fault("invalid_request");
  if (q.code_challenge_method !== "S256" || typeof q.code_challenge !== "string" || !CHALLENGE.test(q.code_challenge)) return fault("invalid_request");
  const scope = parseScope(q.scope);
  if (!scope) return fault("invalid_scope");
  if (typeof q.resource !== "string" || !resources(env, req).includes(q.resource)) return fault("invalid_target");
  return {
    ok: true,
    request: { client_id: found.client.id, redirect_uri: uri, state, code_challenge: q.code_challenge, scope, resource: q.resource },
  };
}

export type Refusal = "not_available" | "no_calendar" | "team_off";

/**
 * May this sign-in connect an app, and which calendar would the connection open. Owners (hosted and self-hosted) and
 * members of an account's own team may; a White-label client's sign-in and a member of a client's team may not (their
 * pages must never show our name, and the Allow page does). The calendar is what openCalendar opens with no X-Client
 * or X-Member: the sign-in's own. `email` is the hosted sign-in's, null self-hosted. Null when the users row is gone.
 */
export async function mayConnect(
  env: Bindings, who: Pick<Caller, "appId" | "userId">,
): Promise<{ email: string | null } & ({ ok: true; calendar: CalendarRow } | { ok: false; reason: Refusal }) | null> {
  let email: string | null = null;
  let clientCalendarId: string | null = null;
  if (who.appId !== STANDALONE_APP) {
    const user = await env.DB.prepare("SELECT email, client_calendar_id FROM users WHERE id = ?")
      .bind(who.userId).first<{ email: string; client_calendar_id: string | null }>();
    if (!user) return null;
    email = user.email;
    clientCalendarId = user.client_calendar_id;
    if (clientCalendarId && !(await ownTeamMember(env.DB, clientCalendarId))) return { email, ok: false, reason: "not_available" };
  }
  const opened = await openCalendar(env, { appId: who.appId, userId: who.userId, clientCalendarId }, {});
  if (!opened.ok) return { email, ok: false, reason: opened.error === "team_off" ? "team_off" : "no_calendar" };
  return { email, ok: true, calendar: opened.calendar };
}
