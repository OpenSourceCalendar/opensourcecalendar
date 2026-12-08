import { describe, expect, it, vi } from "vitest";
import { ipKey } from "../src/worker/accounts/attempts";
import { ownTeamMember } from "../src/worker/accounts/client-users";
import { hostedSession } from "../src/worker/auth";
import { app } from "../src/worker/index";
import { bump } from "../src/worker/mcp/limits";
import { CIMD_LIMITS } from "../src/worker/oauth/clients";
import { withParams } from "../src/worker/oauth/flow";
import { findGrant, MAX_GRANTS, useCode } from "../src/worker/oauth/store";
import { REQUEST_LIMITS } from "../src/worker/routes/oauth-consent";
import { testEnv, uniq } from "./helpers";
import { challenge, consent, randomIp, REDIRECT, registerClient, startRequest } from "./oauth-helpers";
import { adminCall, billingEnv, clientCalendar, clientUser, hostedAccount, setBilling } from "./stripe-fake";

// billingEnv: PUBLIC_URL = https://book.example.test (the issuer) and hosted sign-up on.
const BOOK = "https://book.example.test";
const SITE = "https://opensourcecalendar.com";
type Env = typeof testEnv;
type Json = Record<string, unknown>;
const json = <T = Json>(res: Response) => res.json() as Promise<T>;

/** POST /api/oauth/request/view with `{ request: id }` (or `body` as is), a session and any extra headers. */
const show = (env: Env, id: string, token?: string, headers: Record<string, string> = {}, body?: string) =>
  app.request(`${BOOK}/api/oauth/request/view`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": randomIp(), ...(token && { Authorization: `Session ${token}` }), ...headers },
    body: body ?? JSON.stringify({ request: id }),
  }, env);

/** A hosted owner with a named business. */
async function owner(env: Env, business = "Owner Plumbing") {
  const a = await hostedAccount(env);
  await adminCall(env, a.token, "/calendar", { method: "PATCH", json: { branding: { business_name: business } } });
  return a;
}

/** A member of an account's own team (Teams plan), signed in as themselves. */
async function ownMember(env: Env) {
  const a = await owner(env, "Team Plumbing");
  await setBilling(env, a.userId, { plan: "teams", status: "active" });
  const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
  // A member's calendar carries a copy of the team's look (a team setting); a different name here, straight in the
  // table, shows which calendar a page opened.
  await env.DB.prepare("UPDATE calendars SET branding = ? WHERE id = ?").bind(JSON.stringify({ business_name: "Sam's Pipes" }), sam.id).run();
  return { a, member: sam, user: await clientUser(env, sam.id) };
}

/** The self-hosted owner's session, with a calendar. */
async function standalone(env: Env) {
  const res = await app.request(`${BOOK}/api/admin/login`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "test-owner-password" }),
  }, env);
  const { token } = await json<{ token: string }>(res);
  const auth = { Authorization: `Session ${token}`, "Content-Type": "application/json" };
  // Storage is shared across this file's tests: make the calendar only the first time.
  if ((await app.request(`${BOOK}/api/admin/calendar`, { headers: auth }, env)).status === 404) {
    const made = await app.request(`${BOOK}/api/admin/calendar`, { method: "POST", headers: auth, body: JSON.stringify({ slug: `own-${uniq()}`, time_zone: "UTC" }) }, env);
    expect(made.status).toBe(201);
  }
  return token;
}

/** A new hosted sign-in that hasn't made its calendar yet (as after sign-up). */
async function newSignIn(env: Env) {
  const userId = `usr_${uniq()}`;
  await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(userId, `${userId}@example.test`, Date.now()).run();
  const { token } = await hostedSession(env, userId, Date.now());
  return { userId, token };
}

/** A fresh client and a good request for it; returns the request id. */
async function pending(env: Env, fields: Json = {}, base = BOOK) {
  const { clientId, redirectUri } = await registerClient({}, { env });
  const res = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource: `${base}/mcp`, ...fields });
  expect(res.status).toBe(200);
  const { request } = await json<{ request: string }>(res);
  return { id: request, clientId, redirectUri };
}

describe("POST /api/oauth/request", () => {
  it("stores a good request and answers its id, with no-store", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    const res = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, state: "s1", scope: "bookings" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await json(res);
    expect(Object.keys(body)).toEqual(["request"]);
    expect(body.request).toMatch(/^orq_/);
    // Stored hashed only.
    const row = await env.DB.prepare("SELECT * FROM oauth_requests WHERE client_id = ?").bind(clientId).first<Json>();
    expect(row).toMatchObject({ redirect_uri: redirectUri, state: "s1", scope: "bookings", resource: `${BOOK}/mcp` });
    expect(JSON.stringify(row)).not.toContain(body.request as string);
  });

  it("reads the scope: none or both = calendar, one = that one, state optional", async () => {
    const env = billingEnv();
    const a = await owner(env);
    for (const [scope, want] of [[undefined, "calendar"], ["", "calendar"], ["calendar bookings", "calendar"], ["bookings", "bookings"], ["calendar", "calendar"]] as const) {
      const { id } = await pending(env, { scope, state: undefined });
      expect((await json(await show(env, id, a.token))).scope, String(scope)).toBe(want);
    }
  });

  it("a bad or unknown client, or a redirect address that doesn't match: a plain error, nothing to go back to", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    const good = { client_id: clientId, redirect_uri: redirectUri, state: "s" };
    for (const fields of [
      { ...good, client_id: "oc_nope" },
      { ...good, client_id: undefined },
      { ...good, client_id: 5 },
      { ...good, client_id: "http://app.example/doc" },
      { ...good, client_id: "https://127.0.0.1/doc" },
      // Bad as well as a bad scope: the client comes first and nothing may lead back.
      { ...good, client_id: "oc_nope", scope: "admin" },
    ]) {
      const res = await startRequest(env, fields);
      expect(res.status, JSON.stringify(fields)).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_client" });
    }
    for (const redirect_uri of ["https://evil.example/callback", `${REDIRECT}?x=1`, "javascript:alert(1)", undefined, `${REDIRECT}/${"a".repeat(2001)}`]) {
      const res = await startRequest(env, { ...good, redirect_uri, scope: "nope" });
      expect(res.status, String(redirect_uri)).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_redirect_uri" });
    }
  });

  it("other faults name where to go back to and a Go-back address with error, state and iss, never a redirect to follow", async () => {
    const env = billingEnv();
    const { clientId } = await registerClient({ redirect_uris: ["https://app.example/cb?keep=1"] }, { env });
    const good = { client_id: clientId, redirect_uri: "https://app.example/cb?keep=1", state: "xyz" };
    for (const [fields, error] of [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ response_type: undefined }, "unsupported_response_type"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge: "a".repeat(129) }, "invalid_request"],
      [{ code_challenge: `${"a".repeat(42)}=` }, "invalid_request"],
      [{ scope: "admin" }, "invalid_scope"],
      [{ scope: "bookings admin" }, "invalid_scope"],
      [{ scope: ["calendar"] }, "invalid_scope"],
      [{ resource: undefined }, "invalid_target"],
      [{ resource: `${BOOK}/mcp/` }, "invalid_target"],
      [{ resource: "https://book.other.test/mcp" }, "invalid_target"],
      [{ resource: [`${BOOK}/mcp`] }, "invalid_target"],
    ] as const) {
      const res = await startRequest(env, { ...good, ...fields });
      expect(res.status, JSON.stringify(fields)).toBe(400);
      const body = await json<{ error: string; return_to: string; back: string }>(res);
      expect(Object.keys(body).sort()).toEqual(["back", "error", "return_to"]);
      expect(body.error).toBe(error);
      expect(body.return_to).toBe("app.example");
      const back = new URL(body.back);
      expect(back.origin + back.pathname).toBe("https://app.example/cb");
      expect(Object.fromEntries(back.searchParams)).toEqual({ keep: "1", error, state: "xyz", iss: BOOK });
    }
  });

  it("a bad or over-long state is left off the Go-back address", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    for (const state of ["s".repeat(1025), 7]) {
      const res = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, state });
      expect(res.status).toBe(400);
      const body = await json<{ error: string; back: string }>(res);
      expect(body.error).toBe("invalid_request");
      expect(Object.fromEntries(new URL(body.back).searchParams)).toEqual({ error: "invalid_request", iss: BOOK });
    }
    // 1024 is fine.
    expect((await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, state: "s".repeat(1024) })).status).toBe(200);
  });

  it("a loopback client's Go-back keeps the port it asked for", async () => {
    const env = billingEnv();
    const { clientId } = await registerClient({ redirect_uris: ["http://localhost/callback"] }, { env });
    const res = await startRequest(env, { client_id: clientId, redirect_uri: "http://localhost:33418/callback", scope: "admin" });
    const body = await json<{ return_to: string; back: string }>(res);
    expect(body.return_to).toBe("localhost:33418");
    expect(body.back.startsWith("http://localhost:33418/callback?error=invalid_scope&")).toBe(true);
  });

  it("refuses a body over 8 KB and one that isn't a JSON object", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    const big = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, junk: "x".repeat(8200) });
    expect(big.status).toBe(400);
    expect(await json(big)).toEqual({ error: "invalid_request" });
    for (const raw of ["not json", "[1]", "null"]) {
      const res = await startRequest(env, raw);
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_request" });
    }
  });

  it("refuses a body that isn't sent as application/json (a cross-site form can't post it), with nothing to go back to", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    const body = JSON.stringify({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: await challenge(), code_challenge_method: "S256", resource: `${BOOK}/mcp`,
    });
    const send = (headers: Record<string, string>, b: BodyInit = body) =>
      app.request(`${BOOK}/api/oauth/request`, { method: "POST", headers: { "CF-Connecting-IP": randomIp(), ...headers }, body: b }, env);
    for (const type of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", "application/json-seq"]) {
      const res = await send({ "Content-Type": type });
      expect(res.status, type).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_request" });
    }
    // No Content-Type at all (a Blob with no type sends none).
    const none = await send({}, new Blob([body]));
    expect(none.status).toBe(400);
    expect(await json(none)).toEqual({ error: "invalid_request" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_requests WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
    // JSON, with or without a charset, is fine.
    for (const type of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) {
      expect((await send({ "Content-Type": type })).status, type).toBe(200);
    }
  });

  it("accepts either host's /mcp when the website is on, and refuses an unknown one", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    const { clientId, redirectUri } = await registerClient({}, { env });
    for (const resource of [`${BOOK}/mcp`, `${SITE}/mcp`]) {
      expect((await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource })).status).toBe(200);
      // Asked from the website's host too: the set doesn't depend on the host asking.
      expect((await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource }, { base: SITE })).status).toBe(200);
    }
    const res = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource: "https://book.other.test/mcp" });
    expect((await json(res)).error).toBe("invalid_target");
    // Without the website, its /mcp is not one.
    const off = billingEnv();
    expect((await json(await startRequest(off, { client_id: clientId, redirect_uri: redirectUri, resource: `${SITE}/mcp` }))).error).toBe("invalid_target");
  });

  it("is a 404 when OAuth is off", async () => {
    const env = { ...testEnv, OWNER_PASSWORD: undefined } as Env;
    const res = await startRequest(env, { client_id: "oc_x", redirect_uri: REDIRECT });
    expect(res.status).toBe(404);
  });

  it("is limited per address, counting refused tries; the breaker for everyone counts stored requests only", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    const good = { client_id: clientId, redirect_uri: redirectUri };
    const ip = randomIp();
    const key = await ipKey(env, ip);
    const now = Date.now();
    const hour = Math.floor(now / 3_600_000);
    const everywhere = async () => (await env.DB.prepare("SELECT n FROM mcp_counters WHERE bucket = 'h:rq:all' AND hour = ?").bind(hour).first<{ n: number }>())?.n ?? 0;
    for (let i = 0; i < REQUEST_LIMITS.perAddress - 1; i++) await bump(env.DB, `rq:ip:${key}`, now);
    // The 300th from this address goes through (a refused one counts too), the 301st is refused, good or not.
    const before = await everywhere();
    expect((await startRequest(env, { client_id: "oc_nope" }, { ip })).status).toBe(400);
    for (const fields of [{ client_id: "oc_nope" }, good]) {
      const over = await startRequest(env, fields, { ip });
      expect(over.status).toBe(429);
      expect(await json(over)).toEqual({ error: "rate_limited" });
      expect(over.headers.get("retry-after")).toBe("3600");
    }
    // Refused tries, and tries over an address's limit, never count toward the breaker.
    expect(await everywhere()).toBe(before);
    // Another address is fine; a stored request counts once.
    expect((await startRequest(env, { client_id: "oc_nope" })).status).toBe(400);
    expect(await everywhere()).toBe(before);
    expect((await startRequest(env, good)).status).toBe(200);
    expect(await everywhere()).toBe(before + 1);

    for (let i = before + 1; i < REQUEST_LIMITS.everywhere; i++) await bump(env.DB, "rq:all", now);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The breaker is at its limit: the next request that would be stored trips it, and nothing is stored.
      const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_requests WHERE client_id = ?").bind(clientId).first("n");
      const tripped = await startRequest(env, good);
      expect(tripped.status).toBe(429);
      expect(tripped.headers.get("retry-after")).toBe("3600");
      expect(await json(tripped)).toEqual({ error: "rate_limited" });
      expect((await startRequest(env, good)).status).toBe(429);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_requests WHERE client_id = ?").bind(clientId).first("n")).toBe(stored);
      // A bad request still gets its own answer: the breaker counts and refuses stored requests only.
      expect((await startRequest(env, { client_id: "oc_nope" })).status).toBe(400);
      // One log line when it trips, with no address in it.
      expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "oauth_request_breaker" })]]);
    } finally {
      warn.mockRestore();
      // Clear the breaker for the rest of the file.
      await env.DB.prepare("DELETE FROM mcp_counters WHERE bucket = 'h:rq:all'").run();
    }
  });

  it("a metadata document address over its fetch limit is a 429 with Retry-After", async () => {
    const env = billingEnv();
    const ip = randomIp();
    const slot = Math.floor(Date.now() / 3_600_000);
    await env.DB.prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)")
      .bind(`h:cf:ip:${await ipKey(env, ip)}`, slot, CIMD_LIMITS.perAddress).run();
    const spy = vi.spyOn(globalThis, "fetch");
    try {
      const res = await startRequest(env, { client_id: `https://app-${uniq()}.example.com/client.json`, redirect_uri: REDIRECT }, { ip });
      expect(res.status).toBe(429);
      expect(await json(res)).toEqual({ error: "rate_limited" });
      expect(res.headers.get("retry-after")).toBe("3600");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("POST /api/oauth/request/view", () => {
  it("shows a hosted owner the site, the name, the business, the email and the scope", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { clientId } = await registerClient({ client_name: "Claude‮ evil", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }, { env });
    const res = await startRequest(env, { client_id: clientId, redirect_uri: "https://claude.ai/api/mcp/auth_callback", scope: "bookings" });
    const { request } = await json<{ request: string }>(res);
    const shown = await show(env, request, a.token);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(await json(shown)).toEqual({
      site: "claude.ai", name: "Claude evil", business: "Owner Plumbing", email: `${a.userId}@example.test`, scope: "bookings", can_allow: true, can_setup: false,
    });
  });

  it("says local for an app on this computer, and the name may be empty", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { clientId } = await registerClient({ client_name: "", redirect_uris: ["http://127.0.0.1/cb"] }, { env });
    const { request } = await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: "http://127.0.0.1:5000/cb" }));
    expect(await json(await show(env, request, a.token))).toMatchObject({ site: "local", name: "" });
  });

  it("the self-hosted owner: no email", async () => {
    const env = billingEnv();
    const token = await standalone(env);
    const { id } = await pending(env);
    expect(await json(await show(env, id, token))).toMatchObject({ email: null, scope: "calendar", can_allow: true });
  });

  it("a member of the account's own team sees the member's calendar", async () => {
    const env = billingEnv();
    const { user } = await ownMember(env);
    const { id } = await pending(env);
    expect(await json(await show(env, id, user.token))).toMatchObject({ business: "Sam's Pipes", email: user.email, can_allow: true });
  });

  it("a White-label client and a member of a client's team: not available", async () => {
    const env = billingEnv();
    const a = await owner(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const clientSignIn = await clientUser(env, client.calendarId);
    const kim = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Kim", email: "" }, client: client.calendarId }));
    expect(kim.id).toMatch(/^cal_/);
    const kimSignIn = await clientUser(env, kim.id);
    for (const who of [clientSignIn, kimSignIn]) {
      const { id } = await pending(env);
      expect(await json(await show(env, id, who.token))).toEqual({
        site: "app.example", name: "Test app", business: null, email: who.email, scope: "calendar", can_allow: false, reason: "not_available", can_setup: false,
      });
    }
  });

  it("a hosted account with no calendar yet: no_calendar, and it may set one up", async () => {
    const env = billingEnv();
    const { token } = await newSignIn(env);
    const { id } = await pending(env);
    expect(await json(await show(env, id, token))).toMatchObject({ business: null, can_allow: false, reason: "no_calendar", can_setup: true });
  });

  it("once the set-up form has made the calendar, the view offers Allow and consent gives a code", async () => {
    const env = billingEnv();
    const { token } = await newSignIn(env);
    const { id, redirectUri } = await pending(env);
    const made = await adminCall(env, token, "/calendar", { method: "POST", json: { slug: `new-${uniq()}`, time_zone: "UTC" } });
    expect(made.status).toBe(201);
    expect(await json(await show(env, id, token))).toMatchObject({ can_allow: true, can_setup: false });
    const res = await consent(env, token, { request: id, allow: true });
    expect(res.status).toBe(200);
    const back = new URL((await json<{ redirect: string }>(res)).redirect);
    expect(back.origin + back.pathname).toBe(redirectUri);
    expect(back.searchParams.get("code")).toBeTruthy();
  });

  it("a White-label client's sign-in and a team member's never get can_setup, even when their calendar is missing", async () => {
    const env = billingEnv();
    const a = await owner(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const clientSignIn = await clientUser(env, client.calendarId);
    const { member, user } = await ownMember(env);
    const { id } = await pending(env);
    expect(await json(await show(env, id, clientSignIn.token))).toMatchObject({ can_allow: false, can_setup: false });
    expect(await json(await show(env, id, user.token))).toMatchObject({ can_allow: true, can_setup: false });
    // A member whose calendar can't be opened reads no_calendar too: it still may not make a calendar of its own (the
    // same rule as agencyOnly on POST /api/admin/calendar).
    await env.DB.prepare("UPDATE calendars SET account_user_id = NULL WHERE id = ?").bind(member.id).run();
    expect(await json(await show(env, id, user.token))).toMatchObject({ can_allow: false, reason: "no_calendar", can_setup: false });
    // A switched-off team: team_off, never set-up.
    const other = await ownMember(env);
    await setBilling(env, other.a.userId, { plan: "pro", team_ended_at: Date.now() - 15 * 86400000 });
    expect(await json(await show(env, id, other.user.token))).toMatchObject({ reason: "team_off", can_setup: false });
  });

  it("a member whose team was switched off over 14 days ago: team_off", async () => {
    const env = billingEnv();
    const { a, user } = await ownMember(env);
    await setBilling(env, a.userId, { plan: "pro", team_ended_at: Date.now() - 15 * 86400000 });
    const { id } = await pending(env);
    expect(await json(await show(env, id, user.token))).toMatchObject({ business: null, can_allow: false, reason: "team_off" });
  });

  it("ignores X-Client and X-Member: it shows the sign-in's own calendar", async () => {
    const env = billingEnv();
    const a = await owner(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
    const { id } = await pending(env);
    for (const headers of [{ "X-Client": client.calendarId }, { "X-Member": sam.id }] as Record<string, string>[]) {
      expect(await json(await show(env, id, a.token, headers))).toMatchObject({ business: "Owner Plumbing", can_allow: true });
    }
  });

  it("no session: 401; a host-app session: 404", async () => {
    const env = billingEnv();
    const { id } = await pending(env);
    expect((await show(env, id)).status).toBe(401);
    expect((await show(env, id, "forged")).status).toBe(401);
    // A host app's owner-screen session.
    const made = await app.request("/api/setup/apps", { method: "POST", headers: { Authorization: "Bearer test-setup-token", "Content-Type": "application/json" }, body: JSON.stringify({ name: "Host" }) }, env);
    const { api_key } = await json<{ api_key: string }>(made);
    const s = await app.request("/api/v1/admin-sessions", { method: "POST", headers: { Authorization: `Bearer ${api_key}`, "X-Calendar-User": `u-${uniq()}` } }, env);
    const { token } = await json<{ token: string }>(s);
    const res = await show(env, id, token);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is its own route: without a session it is a 401 and never stores a request, whatever the body", async () => {
    const env = billingEnv();
    const { clientId, redirectUri } = await registerClient({}, { env });
    // A body shaped like an authorize request, sent to /request/view with no session.
    const body = JSON.stringify({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: await challenge(), code_challenge_method: "S256", resource: `${BOOK}/mcp`,
    });
    // With a trailing slash it is no route at all.
    for (const [path, status] of [["/api/oauth/request/view", 401], ["/api/oauth/request/view/", 404]] as const) {
      const res = await app.request(`${BOOK}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": randomIp() }, body }, env);
      expect(res.status, path).toBe(status);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_requests WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
  });

  it("the request id is never in the path: the old GET address answers nothing", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { id } = await pending(env);
    for (const path of [`/api/oauth/request/${id}`, "/api/oauth/request/view"]) {
      const res = await app.request(`${BOOK}${path}`, { headers: { Authorization: `Session ${a.token}` } }, env);
      expect(res.status, path).toBe(404);
      expect(await res.text()).not.toContain("can_allow");
    }
    // Still unused and viewable.
    expect((await show(env, id, a.token)).status).toBe(200);
  });

  it("refuses a body without a request id; an over-long or unknown id is 404", async () => {
    const env = billingEnv();
    const a = await owner(env);
    for (const body of ["{}", JSON.stringify({ request: 5 }), JSON.stringify({ request: "" }), "not json"]) {
      expect((await show(env, "", a.token, {}, body)).status, body).toBe(400);
    }
    for (const id of [`orq_${"a".repeat(200)}`, "orq_unknown"]) {
      const res = await show(env, id, a.token);
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({ error: "expired" });
    }
  });

  it("unknown, expired and used requests are 404", async () => {
    const env = billingEnv();
    const a = await owner(env);
    expect((await show(env, "orq_unknown", a.token)).status).toBe(404);
    const old = await pending(env);
    await env.DB.prepare("UPDATE oauth_requests SET expires_at = ? WHERE client_id = ?").bind(Date.now() - 1, old.clientId).run();
    expect((await show(env, old.id, a.token)).status).toBe(404);
    const used = await pending(env);
    expect((await consent(env, a.token, { request: used.id, allow: false })).status).toBe(200);
    const res = await show(env, used.id, a.token);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "expired" });
  });
});

describe("POST /api/oauth/consent", () => {
  it("Cancel: back to the app with access_denied, state and iss, keeping its query", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { clientId } = await registerClient({ redirect_uris: ["https://app.example/cb?keep=1"] }, { env });
    const { request } = await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: "https://app.example/cb?keep=1", state: "st 1" }));
    const res = await consent(env, a.token, { request, allow: false });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { redirect } = await json<{ redirect: string }>(res);
    const url = new URL(redirect);
    expect(url.origin + url.pathname).toBe("https://app.example/cb");
    expect(Object.fromEntries(url.searchParams)).toEqual({ keep: "1", error: "access_denied", state: "st 1", iss: BOOK });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
  });

  it("Allow: a code the token step can use, for a grant with the right sign-in, scope, resource and address", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { id, clientId, redirectUri } = await pending(env, { state: "abc", scope: "calendar" });
    const res = await consent(env, a.token, { request: id, allow: true });
    expect(res.status).toBe(200);
    const { redirect } = await json<{ redirect: string }>(res);
    const url = new URL(redirect);
    expect(url.origin + url.pathname).toBe(redirectUri);
    expect(url.searchParams.get("state")).toBe("abc");
    expect(url.searchParams.get("iss")).toBe(BOOK);
    const code = url.searchParams.get("code")!;
    expect(code).toMatch(/^oac_/);
    const used = await useCode(env.DB, code, Date.now());
    expect(used && "code" in used).toBe(true);
    const row = (used as { code: { grant_id: string; client_id: string; redirect_uri: string; resource: string; code_challenge: string } }).code;
    expect(row).toMatchObject({ client_id: clientId, redirect_uri: redirectUri, resource: `${BOOK}/mcp`, code_challenge: await challenge() });
    expect(await findGrant(env.DB, row.grant_id)).toMatchObject({
      client_id: clientId, app_id: "app_hosted", user_id: a.userId, scope: "calendar", resource: `${BOOK}/mcp`, redirect_uri: redirectUri, first_token_at: null, revoked_at: null,
    });
    // No state asked: none sent back.
    const plain = await pending(env, { state: undefined });
    const back = new URL((await json<{ redirect: string }>(await consent(env, a.token, { request: plain.id, allow: true }))).redirect);
    expect([...back.searchParams.keys()].sort()).toEqual(["code", "iss"]);
  });

  it("the self-hosted owner and an own-team member get grants as themselves", async () => {
    const env = billingEnv();
    const token = await standalone(env);
    const s = await pending(env);
    const sCode = new URL((await json<{ redirect: string }>(await consent(env, token, { request: s.id, allow: true }))).redirect).searchParams.get("code")!;
    const sGrant = ((await useCode(env.DB, sCode, Date.now())) as { code: { grant_id: string } }).code.grant_id;
    expect(await findGrant(env.DB, sGrant)).toMatchObject({ app_id: "app_standalone", user_id: "owner" });

    const { user } = await ownMember(env);
    const m = await pending(env);
    const res = await consent(env, user.token, { request: m.id, allow: true }, { "X-Member": "cal_other", "X-Client": "cal_other" });
    expect(res.status).toBe(200);
    expect(await env.DB.prepare("SELECT app_id, user_id FROM oauth_grants WHERE client_id = ?").bind(m.clientId).first()).toEqual({ app_id: "app_hosted", user_id: user.userId });
  });

  it("the scope may narrow, never widen", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const wide = await pending(env, { scope: "calendar" });
    expect((await consent(env, a.token, { request: wide.id, allow: true, scope: "bookings" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT scope FROM oauth_grants WHERE client_id = ?").bind(wide.clientId).first("scope")).toBe("bookings");

    const narrow = await pending(env, { scope: "bookings" });
    const res = await consent(env, a.token, { request: narrow.id, allow: true, scope: "calendar" });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "invalid_scope" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(narrow.clientId).first("n")).toBe(0);
    // The asked one is the default.
    const asked = await pending(env, { scope: "bookings" });
    expect((await consent(env, a.token, { request: asked.id, allow: true })).status).toBe(200);
    expect(await env.DB.prepare("SELECT scope FROM oauth_grants WHERE client_id = ?").bind(asked.clientId).first("scope")).toBe("bookings");
  });

  it("refuses a bad body without using the request up", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { id } = await pending(env);
    for (const body of [{ request: id }, { request: id, allow: "yes" }, { request: id, allow: true, scope: "admin" }, { allow: true }]) {
      expect((await consent(env, a.token, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await consent(env, a.token, { request: id, allow: true })).status).toBe(200);
  });

  it("a request is used once; of two consents at once exactly one wins", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const once = await pending(env);
    expect((await consent(env, a.token, { request: once.id, allow: true })).status).toBe(200);
    const again = await consent(env, a.token, { request: once.id, allow: true });
    expect(again.status).toBe(404);
    expect(await json(again)).toEqual({ error: "expired" });
    expect((await consent(env, a.token, { request: once.id, allow: false })).status).toBe(404);

    const race = await pending(env);
    const answers = await Promise.all([consent(env, a.token, { request: race.id, allow: true }), consent(env, a.token, { request: race.id, allow: true })]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(race.clientId).first("n")).toBe(1);
  });

  it("an expired request is refused", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const old = await pending(env);
    await env.DB.prepare("UPDATE oauth_requests SET expires_at = ? WHERE client_id = ?").bind(Date.now() - 1, old.clientId).run();
    expect((await consent(env, a.token, { request: old.id, allow: true })).status).toBe(404);
  });

  it("a second Allow for the same app, sign-in and resource replaces the first; the other host's grant stays", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    const a = await owner(env);
    const { clientId, redirectUri } = await registerClient({}, { env });
    const allow = async (resource: string) => {
      const { request } = await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource }));
      expect((await consent(env, a.token, { request, allow: true })).status).toBe(200);
    };
    await allow(`${BOOK}/mcp`);
    await allow(`${SITE}/mcp`);
    await allow(`${BOOK}/mcp`);
    const rows = (await env.DB.prepare("SELECT resource, revoked_at FROM oauth_grants WHERE client_id = ? ORDER BY created_at, rowid").bind(clientId).all<{ resource: string; revoked_at: number | null }>()).results;
    // In order made: the first BOOK grant was replaced; the website's and the new BOOK one are live.
    expect(rows.map((r) => [r.resource, r.revoked_at === null])).toEqual([[`${BOOK}/mcp`, false], [`${SITE}/mcp`, true], [`${BOOK}/mcp`, true]]);
  });

  it(`at most ${MAX_GRANTS} live connected apps per sign-in: the next Allow is too_many, with no redirect`, async () => {
    const env = billingEnv();
    const a = await owner(env);
    const now = Date.now();
    for (let i = 0; i < MAX_GRANTS; i++) {
      await env.DB.prepare(
        "INSERT INTO oauth_grants (id, client_id, app_id, user_id, scope, resource, redirect_uri, created_at, first_token_at) VALUES (?, ?, 'app_hosted', ?, 'calendar', ?, ?, ?, ?)",
      ).bind(`og_${uniq()}`, `oc_${uniq()}`, a.userId, `${BOOK}/mcp`, REDIRECT, now, now).run();
    }
    const { id, clientId } = await pending(env);
    const res = await consent(env, a.token, { request: id, allow: true });
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: "too_many" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
    // Cancel still works at the cap.
    const cancel = await pending(env);
    expect((await consent(env, a.token, { request: cancel.id, allow: false })).status).toBe(200);
  });

  /** Puts `n` connected grants (with a token) on a sign-in, straight in the table. */
  async function connectedGrants(env: Env, userId: string, n: number) {
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      await env.DB.prepare(
        "INSERT INTO oauth_grants (id, client_id, app_id, user_id, scope, resource, redirect_uri, created_at, first_token_at) VALUES (?, ?, 'app_hosted', ?, 'calendar', ?, ?, ?, ?)",
      ).bind(`og_${uniq()}`, `oc_${uniq()}`, userId, `${BOOK}/mcp`, REDIRECT, now, now).run();
    }
  }

  /** Allows a fresh client, exchanges nothing, and marks its grant connected (a first token): an app already in use. */
  async function connectedApp(env: Env, token: string) {
    const p = await pending(env);
    expect((await consent(env, token, { request: p.id, allow: true })).status).toBe(200);
    const grant = (await env.DB.prepare("SELECT id FROM oauth_grants WHERE client_id = ?").bind(p.clientId).first<{ id: string }>())!.id;
    await env.DB.prepare("UPDATE oauth_grants SET first_token_at = ? WHERE id = ?").bind(Date.now(), grant).run();
    return { ...p, grant };
  }

  const liveCount = (env: Env, userId: string) =>
    env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL AND first_token_at IS NOT NULL").bind(userId).first("n");

  it("over the cap, a new Allow for an app already connected is too_many and its working grant is untouched", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const app1 = await connectedApp(env, a.token);
    await connectedGrants(env, a.userId, MAX_GRANTS + 1);
    expect(await liveCount(env, a.userId)).toBe(MAX_GRANTS + 2);
    const { request } = await json<{ request: string }>(await startRequest(env, { client_id: app1.clientId, redirect_uri: app1.redirectUri, resource: `${BOOK}/mcp` }));
    const res = await consent(env, a.token, { request, allow: true });
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: "too_many" });
    expect(await findGrant(env.DB, app1.grant)).toMatchObject({ revoked_at: null });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(app1.clientId).first("n")).toBe(1);
    expect(await liveCount(env, a.userId)).toBe(MAX_GRANTS + 2);
  });

  it(`at exactly ${MAX_GRANTS}, a new Allow for one of them replaces it (the others and the new one)`, async () => {
    const env = billingEnv();
    const a = await owner(env);
    const app1 = await connectedApp(env, a.token);
    await connectedGrants(env, a.userId, MAX_GRANTS - 1);
    expect(await liveCount(env, a.userId)).toBe(MAX_GRANTS);
    const { request } = await json<{ request: string }>(await startRequest(env, { client_id: app1.clientId, redirect_uri: app1.redirectUri, resource: `${BOOK}/mcp` }));
    expect((await consent(env, a.token, { request, allow: true })).status).toBe(200);
    expect((await findGrant(env.DB, app1.grant))!.revoked_at).not.toBeNull();
    const live = await env.DB.prepare("SELECT id, first_token_at FROM oauth_grants WHERE client_id = ? AND revoked_at IS NULL").bind(app1.clientId).all<{ id: string; first_token_at: number | null }>();
    expect(live.results).toHaveLength(1);
    expect(live.results[0].id).not.toBe(app1.grant);
    // The new grant counts once its code is exchanged: 19 others + it.
    expect(await liveCount(env, a.userId)).toBe(MAX_GRANTS - 1);
    // A different app at the cap is still refused.
    const other = await pending(env);
    await env.DB.prepare("UPDATE oauth_grants SET first_token_at = ? WHERE id = ?").bind(Date.now(), live.results[0].id).run();
    expect((await consent(env, a.token, { request: other.id, allow: true })).status).toBe(409);
  });

  it("two requests for the same app, sign-in and resource allowed at once: no 500, one live grant", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { clientId, redirectUri } = await registerClient({}, { env });
    for (let round = 0; round < 5; round++) {
      const ids = await Promise.all([0, 1].map(async () =>
        (await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource: `${BOOK}/mcp` }))).request));
      const answers = await Promise.all(ids.map((request) => consent(env, a.token, { request, allow: true })));
      for (const res of answers) expect([200, 409]).toContain(res.status);
      expect(answers.some((res) => res.status === 200)).toBe(true);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ? AND revoked_at IS NULL").bind(clientId).first("n")).toBe(1);
    }
  });

  it("a refused sign-in gets 403 with no redirect and no grant", async () => {
    const env = billingEnv();
    const a = await owner(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const clientSignIn = await clientUser(env, client.calendarId);
    const { id, clientId } = await pending(env);
    const res = await consent(env, clientSignIn.token, { request: id, allow: true });
    expect(res.status).toBe(403);
    expect(await json(res)).toEqual({ error: "not_available" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
  });

  it("a sign-in with no calendar yet is still refused: 403 no_calendar, no grant", async () => {
    const env = billingEnv();
    const { token } = await newSignIn(env);
    const { id, clientId } = await pending(env);
    const res = await consent(env, token, { request: id, allow: true });
    expect(res.status).toBe(403);
    expect(await json(res)).toEqual({ error: "no_calendar" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
  });

  it("no session 401, a host-app session 404, OAuth off 404", async () => {
    const env = billingEnv();
    const { id } = await pending(env);
    expect((await consent(env, undefined, { request: id, allow: true })).status).toBe(401);
    const off = { ...testEnv, OWNER_PASSWORD: undefined } as Env;
    const a = await owner(env);
    expect((await consent(off, a.token, { request: id, allow: true })).status).toBe(404);
    // Still unused after all that.
    expect((await consent(env, a.token, { request: id, allow: true })).status).toBe(200);
  });
});

describe("withParams", () => {
  it("adds after the app's own query, leaving it exactly as registered", () => {
    const p = { code: "oac_1", state: "a b", iss: BOOK };
    expect(withParams("https://app.example/cb", p)).toBe("https://app.example/cb?code=oac_1&state=a+b&iss=https%3A%2F%2Fbook.example.test");
    expect(withParams("https://app.example/cb?x=~'", { code: "c", state: null })).toBe("https://app.example/cb?x=~'&code=c");
    expect(withParams("https://app.example/cb?", { code: "c" })).toBe("https://app.example/cb?code=c");
    expect(withParams("https://app.example/cb?x=1&", { code: "c" })).toBe("https://app.example/cb?x=1&code=c");
  });
});

describe("ownTeamMember", () => {
  it("is true only for a member of an account's own team", async () => {
    const env = billingEnv();
    const { a, member } = await ownMember(env);
    expect(await ownTeamMember(env.DB, member.id)).toBe(true);
    expect(await ownTeamMember(env.DB, a.calendarId)).toBe(false);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    expect(await ownTeamMember(env.DB, client.calendarId)).toBe(false);
    const kim = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Kim", email: "" }, client: client.calendarId }));
    expect(await ownTeamMember(env.DB, kim.id)).toBe(false);
    expect(await ownTeamMember(env.DB, "cal_nope")).toBe(false);
  });
});
