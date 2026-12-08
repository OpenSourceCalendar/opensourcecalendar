// The door (/mcp) with an OAuth access token: what opens, what is refused with 401 (sign in again) and what with 403
// (signed in, but nothing to open), the limits per grant, and that keys are unchanged beside it.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "../src/worker/index";
import { sha256Hex } from "../src/worker/lib/ids";
import { LIMITS } from "../src/worker/mcp/limits";
import { findGrant, findToken } from "../src/worker/oauth/store";
import { testEnv, uniq } from "./helpers";
import { connect, exchange, randomIp } from "./oauth-helpers";
import { adminCall, billingEnv, clientUser, hostedAccount, setBilling } from "./stripe-fake";
import type { ToolResult } from "./mcp-helpers";

// billingEnv: PUBLIC_URL = https://book.example.test (the issuer). With MARKETING_SITE on, the website's host is a
// second resource.
const BOOK = "https://book.example.test";
const SITE = "https://opensourcecalendar.com";
const BOOKING = ["book", "cancel_booking", "find_bookings", "find_open_times", "get_booking", "get_business", "reschedule_booking"];
type Env = typeof testEnv;
const json = async <T>(res: Response) => (await res.json()) as T;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** One JSON-RPC call to `<base>/mcp`, with the execution context waited on (the door writes "last used" after answering). */
async function rpc(env: Env, method: string, params: unknown = {}, headers: Record<string, string> = {}, base = BOOK) {
  const ctx = createExecutionContext();
  const res = await app.request(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "CF-Connecting-IP": randomIp(), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
async function tool(env: Env, name: string, args: Record<string, unknown>, headers: Record<string, string>, base = BOOK): Promise<ToolResult> {
  const res = await rpc(env, "tools/call", { name, arguments: args }, headers, base);
  if (res.status !== 200) throw new Error(`tool ${name}: HTTP ${res.status} ${await res.text()}`);
  return (await json<{ result: ToolResult }>(res)).result;
}
async function toolNames(env: Env, headers: Record<string, string>, base = BOOK): Promise<string[]> {
  return (await json<{ result: { tools: { name: string }[] } }>(await rpc(env, "tools/list", {}, headers, base))).result.tools.map((t) => t.name).sort();
}

/** A 401 that tells the app its token is no good, and where to sign in again. */
async function expectInvalidToken(res: Response, base = BOOK) {
  expect(res.status).toBe(401);
  expect(res.headers.get("WWW-Authenticate")).toBe(`Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
  expect(await json(res)).toEqual({ error: "unauthorized" });
}

/** A hosted owner with a bookable calendar: a service, hours, and open slots a month out. */
async function owner(env: Env) {
  const a = await hostedAccount(env);
  await setBilling(env, a.userId, { plan: "white_label", status: "active" });
  const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: true, start_min: 540, end_min: 1020, breaks: [] }));
  await adminCall(env, a.token, "/availability/weekly", { method: "PUT", json: { days } });
  await adminCall(env, a.token, "/calendar", { method: "PATCH", json: { branding: { business_name: "Ann's Plumbing" }, rules: { min_notice_min: 0, max_days_ahead: 730 } } });
  const service = await json<{ id: string }>(await adminCall(env, a.token, "/services", { method: "POST", json: { name: "Call", duration_min: 30 } }));
  const date = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const slots = (await json<{ slots: string[] }>(await adminCall(env, a.token, `/slots?service_id=${service.id}&date=${date}`))).slots;
  return { ...a, serviceId: service.id, slots };
}

/** A Teams account with one member, Sam, who has a service of his own, and Sam's own sign-in. */
async function team(env: Env) {
  const a = await hostedAccount(env);
  await setBilling(env, a.userId, { plan: "teams", status: "active" });
  const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: true, start_min: 540, end_min: 1020, breaks: [] }));
  await adminCall(env, a.token, "/availability/weekly", { method: "PUT", json: { days } });
  await adminCall(env, a.token, "/calendar", { method: "PATCH", json: { branding: { business_name: "Team Plumbing" }, rules: { min_notice_min: 0, max_days_ahead: 730 } } });
  const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
  const service = await json<{ id: string }>(await adminCall(env, a.token, "/services", { method: "POST", json: { name: "Sam's call", duration_min: 30 }, member: sam.id }));
  return { a, samId: sam.id, serviceId: service.id, sam: await clientUser(env, sam.id) };
}

describe("the door with an OAuth access token", () => {
  it("initialize and tools/list work, and the server is named for us, not the business", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const got = await connect(env, a.token);
    const res = await rpc(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, bearer(got.access));
    expect(res.status).toBe(200);
    expect((await json<{ result: { serverInfo: { name: string } } }>(res)).result.serverInfo.name).toBe("Open Source Calendar");
    expect((await rpc(env, "tools/list", {}, bearer(got.access))).status).toBe(200);
  });

  it("a calendar grant gets every tool a full key gets; a bookings grant the seven, and is refused an owner tool", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const { key } = await json<{ key: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "k", scope: "full" } }));
    const full = await connect(env, a.token, { scope: "calendar" });
    const bookings = await connect(env, a.token, { scope: "bookings" });
    const all = await toolNames(env, bearer(full.access));
    expect(all).toEqual(await toolNames(env, bearer(key)));
    expect(all).toEqual(expect.arrayContaining([...BOOKING, "list_services", "set_weekly_hours"]));
    expect(all.length).toBeGreaterThan(BOOKING.length);
    expect(await toolNames(env, bearer(bookings.access))).toEqual(BOOKING);
    expect((await tool(env, "list_services", {}, bearer(bookings.access))).isError).toBe(true);
    expect((await tool(env, "list_services", {}, bearer(full.access))).isError).toBeFalsy();
  });

  it("reads and writes the owner's own calendar, as the owner's agent", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const got = await connect(env, a.token);
    const business = await tool(env, "get_business", {}, bearer(got.access));
    expect(business.structuredContent).toMatchObject({ name: "Ann's Plumbing" });
    const booked = await tool(env, "book", { service_id: a.serviceId, start: a.slots[0], first_name: "Ann", last_name: "Lee", phone: "(503) 555-0142" }, bearer(got.access));
    expect(booked.isError).toBeFalsy();
    const row = await env.DB.prepare("SELECT calendar_id, source FROM appointments WHERE id = ?").bind(booked.structuredContent!.booking_id).first();
    expect(row).toEqual({ calendar_id: a.calendarId, source: "mcp" });
  });

  it("a token works only on the host it was issued for", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    const a = await owner(env);
    const book = await connect(env, a.token);
    const site = await connect(env, a.token, { resource: `${SITE}/mcp` });
    expect((await rpc(env, "tools/list", {}, bearer(book.access), BOOK)).status).toBe(200);
    expect((await rpc(env, "tools/list", {}, bearer(site.access), SITE)).status).toBe(200);
    await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(book.access), SITE), SITE);
    await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(site.access), BOOK), BOOK);
    // A host that is not a resource at all: a bare 401, as for a bad key there.
    const other = await rpc(env, "tools/list", {}, bearer(book.access), "https://book.other.test");
    expect(other.status).toBe(401);
    expect(other.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("an unknown, garbled, expired or revoked token: 401 invalid_token with where to sign in", async () => {
    const env = billingEnv();
    const a = await owner(env);
    for (const bad of ["oat_nope", "oat_", `oat_${"x".repeat(300)}`]) await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(bad)));
    // A refresh token is not an access token.
    const got = await connect(env, a.token);
    // ort_ is neither a key nor an access token: the plain 401.
    expect((await rpc(env, "tools/list", {}, bearer(got.refresh))).status).toBe(401);

    const expired = await connect(env, a.token);
    expect((await rpc(env, "tools/list", {}, bearer(expired.access))).status).toBe(200);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE token_hash = ?").bind(Date.now() - 1, await sha256Hex(expired.access)).run();
    await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(expired.access)));

    const revoked = await connect(env, a.token);
    expect((await exchange(env, { token: revoked.access }, { path: "/oauth/revoke" })).status).toBe(200);
    await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(revoked.access)));
  });

  it("no credential, an empty Bearer, or something that is neither a key nor a token: the plain 401", async () => {
    const env = billingEnv();
    for (const headers of [{}, { Authorization: "Bearer " }, { Authorization: "Bearer xyz" }, { Authorization: "Basic abc" }] as Record<string, string>[]) {
      const res = await rpc(env, "tools/list", {}, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${BOOK}/.well-known/oauth-protected-resource/mcp"`);
    }
  });

  it("a removed sign-in: 401 invalid_token", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    expect((await rpc(env, "tools/list", {}, bearer(got.access))).status).toBe(200);
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(a.userId).run();
    await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(got.access)));
  });

  it("a sign-in that opens no calendar: 403, not 401", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    await env.DB.prepare("UPDATE calendars SET external_user_id = ? WHERE id = ?").bind(`gone-${uniq()}`, a.calendarId).run();
    const res = await rpc(env, "tools/list", {}, bearer(got.access));
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
    expect(await json(res)).toEqual({ error: "calendar_not_found" });
  });

  it("a member's grant opens the member's calendar; 403 team_off 14 days after the team is switched off; a key stays 401", async () => {
    const env = billingEnv();
    const t = await team(env);
    const got = await connect(env, t.sam.token, { scope: "bookings" });
    const auth = bearer(got.access);
    const business = await tool(env, "get_business", {}, auth);
    expect(business.structuredContent).toMatchObject({ name: "Team Plumbing" });
    expect((business.structuredContent!.services as { id: string }[]).map((s) => s.id)).toEqual([t.serviceId]);
    const date = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const open = await tool(env, "find_open_times", { service_id: t.serviceId, from: date }, auth);
    const { start } = (open.structuredContent!.days as Record<string, { start: string }[]>)[date][0];
    const booked = await tool(env, "book", { service_id: t.serviceId, start, first_name: "Ann", phone: "5035550177" }, auth);
    expect(booked.isError).toBeFalsy();
    expect(await env.DB.prepare("SELECT calendar_id FROM appointments WHERE id = ?").bind(booked.structuredContent!.booking_id).first("calendar_id")).toBe(t.samId);

    const { key } = await json<{ key: string }>(await adminCall(env, t.sam.token, "/mcp-keys", { method: "POST", json: { name: "sam's agent" } }));
    const DAY = 86400000;
    await setBilling(env, t.a.userId, { plan: "pro", team_ended_at: Date.now() - DAY });
    expect((await rpc(env, "tools/list", {}, auth)).status).toBe(200);
    await setBilling(env, t.a.userId, { plan: "pro", team_ended_at: Date.now() - 15 * DAY });
    const res = await rpc(env, "tools/list", {}, auth);
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
    expect(await json(res)).toEqual({ error: "team_off" });
    // Keys keep their old answer.
    expect((await rpc(env, "tools/list", {}, bearer(key))).status).toBe(401);
    await setBilling(env, t.a.userId, { plan: "teams", team_ended_at: null });
    expect((await rpc(env, "tools/list", {}, auth)).status).toBe(200);
  });

  it("self-hosted with no PUBLIC_URL: the owner signs in with the password, connects, and runs a tool", async () => {
    const env = testEnv;
    const login = await app.request("http://localhost/api/admin/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "test-owner-password" }),
    }, env);
    const { token } = await json<{ token: string }>(login);
    const auth = { Authorization: `Session ${token}`, "Content-Type": "application/json" };
    if ((await app.request("http://localhost/api/admin/calendar", { headers: auth }, env)).status === 404) {
      const made = await app.request("http://localhost/api/admin/calendar", { method: "POST", headers: auth, body: JSON.stringify({ slug: `own-${uniq()}`, time_zone: "UTC" }) }, env);
      expect(made.status).toBe(201);
    }
    const got = await connect(env, token);
    expect(await findGrant(env.DB, got.grantId)).toMatchObject({ app_id: "app_standalone", user_id: "owner", resource: "http://localhost/mcp" });
    const r = await tool(env, "get_business", {}, bearer(got.access), "http://localhost");
    expect(r.isError).toBeFalsy();
    expect(await toolNames(env, bearer(got.access), "http://localhost")).toEqual(expect.arrayContaining([...BOOKING, "list_services"]));
  });

  it("calls and lookups are limited per grant, with the key limits", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const one = await connect(env, a.token);
    const two = await connect(env, a.token);
    const hour = Math.floor(Date.now() / 3_600_000);
    const fill = (bucket: string, n: number) =>
      env.DB.prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?) ON CONFLICT (bucket, hour) DO UPDATE SET n = excluded.n").bind(bucket, hour, n).run();

    await fill(`h:kl:${one.grantId}`, LIMITS.keyLookups);
    expect((await tool(env, "find_bookings", { phone: "5035550142" }, bearer(one.access))).structuredContent!.error).toBe("rate_limited");
    expect((await tool(env, "find_bookings", { phone: "5035550142" }, bearer(two.access))).isError).toBeFalsy();

    await fill(`h:k:${one.grantId}`, LIMITS.keyCalls);
    const res = await rpc(env, "tools/list", {}, bearer(one.access));
    expect(res.status).toBe(429);
    expect(await json(res)).toEqual({ error: "rate_limited" });
    expect((await rpc(env, "tools/list", {}, bearer(two.access))).status).toBe(200);
  });

  it("marks the access token's first use once, and the grant's last use", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const got = await connect(env, a.token);
    expect((await findToken(env.DB, got.access))!.first_used_at).toBeNull();
    expect((await findGrant(env.DB, got.grantId))!.last_used_at).toBeNull();
    const before = Date.now();
    expect((await rpc(env, "tools/list", {}, bearer(got.access))).status).toBe(200);
    const first = (await findToken(env.DB, got.access))!.first_used_at;
    expect(first).toBeGreaterThanOrEqual(before);
    expect((await findGrant(env.DB, got.grantId))!.last_used_at).toBeGreaterThanOrEqual(before);
    expect((await rpc(env, "tools/list", {}, bearer(got.access))).status).toBe(200);
    expect((await findToken(env.DB, got.access))!.first_used_at).toBe(first);
  });

  it("using the new access token at the door ends the old refresh token's grace: a late replay revokes the grant", async () => {
    const env = billingEnv();
    const a = await owner(env);
    const got = await connect(env, a.token);
    const res = await exchange(env, { grant_type: "refresh_token", refresh_token: got.refresh, client_id: got.clientId });
    expect(res.status).toBe(200);
    const next = await json<{ access_token: string }>(res);
    expect((await findToken(env.DB, next.access_token))!.first_used_at).toBeNull();
    expect((await rpc(env, "tools/list", {}, bearer(next.access_token))).status).toBe(200);
    // The door's use counts as the successor's: back-date it past the 60 seconds, then replay the old refresh token.
    await env.DB.prepare("UPDATE oauth_tokens SET first_used_at = ? WHERE token_hash = ?").bind(Date.now() - 61_000, await sha256Hex(next.access_token)).run();
    const replay = await exchange(env, { grant_type: "refresh_token", refresh_token: got.refresh, client_id: got.clientId });
    expect(replay.status).toBe(400);
    expect(await json(replay)).toEqual({ error: "invalid_grant" });
    expect((await findGrant(env.DB, got.grantId))!.revoked_at).not.toBeNull();
    await expectInvalidToken(await rpc(env, "tools/list", {}, bearer(next.access_token)));
  });

  it("a key still works on the same address beside tokens", async () => {
    const env = billingEnv();
    const a = await owner(env);
    await connect(env, a.token);
    const { key } = await json<{ key: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "k" } }));
    const res = await rpc(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, bearer(key));
    expect(res.status).toBe(200);
    // A key's server keeps the business's name.
    expect((await json<{ result: { serverInfo: { name: string } } }>(res)).result.serverInfo.name).toBe("Ann's Plumbing");
    expect(await toolNames(env, bearer(key))).toEqual(BOOKING);
  });
});
