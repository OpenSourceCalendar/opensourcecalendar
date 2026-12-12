// A self-hosted install's owner (OWNER_PASSWORD) signs in as an ordinary account: the users row "owner" under
// app_hosted. Signing in makes it, and moves an older install's app_standalone rows over in one batch.
// Storage is shared across this file's tests and there is only one owner, so the tests run in order: the first ones
// sign in with no calendar, the old-install test then makes the old rows, the later ones use what it moved.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { OWNER_EMAIL, SESSION_TTL_MS } from "../src/worker/auth";
import { app } from "../src/worker/index";
import { signSession } from "../src/worker/lib/session";
import { createKey } from "../src/worker/mcp/keys";
import { findGrant, insertGrant, newTokenPair, type NewGrant } from "../src/worker/oauth/store";
import { bookableOwner, call, testEnv, uniq } from "./helpers";
import { tool } from "./mcp-helpers";
import { connect, randomIp, registerClient, startRequest } from "./oauth-helpers";
import { hibpClean, PW, req, setup } from "./password-helpers";
import { adminCall, billingEnv, hostedAccount } from "./stripe-fake";

type Env = typeof testEnv;
const LOCAL = "http://localhost";
const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;

const login = (env: Env, password = "test-owner-password") =>
  app.request(`${LOCAL}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) }, env);
async function ownerToken(env: Env = testEnv) {
  const res = await login(env);
  expect(res.status).toBe(200);
  return json<{ token: string; expires_at: string }>(res);
}
/** An owner-screens call on this install's own address. */
const owner = (token: string, path: string, init: { method?: string; json?: unknown; member?: string } = {}, env: Env = testEnv) =>
  app.request(`${LOCAL}/api/admin${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Session ${token}`, "CF-Connecting-IP": randomIp(),
      ...(init.member && { "X-Member": init.member }), ...(init.json !== undefined && { "Content-Type": "application/json" }),
    },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  }, env);

/** One JSON-RPC tools/call to this install's /mcp (an OAuth token works only on the host it was issued for). */
async function localTool(env: Env, name: string, bearer: string) {
  const ctx = createExecutionContext();
  const res = await app.request(`${LOCAL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "CF-Connecting-IP": randomIp(), Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  }, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** Everything the move touches for the owner, to compare before and after a second sign-in. */
const ownerRows = async (env: Env) => Promise.all([
  env.DB.prepare("SELECT * FROM users WHERE id = 'owner'").first(),
  ...[
    "SELECT id, app_id, external_user_id, account_user_id, team_calendar_id FROM calendars WHERE account_user_id = 'owner' OR app_id = 'app_standalone' ORDER BY id",
    "SELECT id, app_id, user_id, revoked_at FROM mcp_keys WHERE user_id = 'owner' ORDER BY id",
    "SELECT id, app_id, user_id, revoked_at FROM oauth_grants WHERE user_id = 'owner' ORDER BY id",
  ].map(async (sql) => (await env.DB.prepare(sql).all()).results),
]);

afterEach(() => vi.restoreAllMocks());

describe("the self-hosted owner's sign-in", () => {
  it("is 404 without OWNER_PASSWORD, as on the hosted service", async () => {
    const env = billingEnv({ OWNER_PASSWORD: undefined });
    expect((await login(env)).status).toBe(404);
  });

  it("a wrong password is 401 and makes nothing", async () => {
    expect((await login(testEnv, "wrong")).status).toBe(401);
    expect(await testEnv.DB.prepare("SELECT id FROM users WHERE id = 'owner'").first()).toBeNull();
  });

  it("a fresh install: makes the owner's account and a working 12-hour session", async () => {
    const before = Date.now();
    const s = await ownerToken();
    const ttl = Date.parse(s.expires_at) - before;
    expect(ttl).toBeGreaterThanOrEqual(SESSION_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(SESSION_TTL_MS + 5_000);
    expect(await testEnv.DB.prepare("SELECT email, password_hash, google_sub, client_calendar_id FROM users WHERE id = 'owner'").first())
      .toEqual({ email: OWNER_EMAIL, password_hash: null, google_sub: null, client_calendar_id: null });
    expect(await testEnv.DB.prepare("SELECT id FROM apps WHERE id = 'app_hosted'").first()).not.toBeNull();
    // Signed in, with no calendar yet (the first-run set-up comes next).
    expect((await owner(s.token, "/calendar")).status).toBe(404);
  });

  it("ten wrong tries from one network block it for 15 minutes, right password included; others still get in", async () => {
    const from = (ip: string, password: string) => app.request(`${LOCAL}/api/admin/login`, {
      method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify({ password }),
    }, testEnv);
    const guesser = randomIp();
    // Right ones don't use up tries.
    for (let i = 0; i < 2; i++) expect((await from(guesser, "test-owner-password")).status).toBe(200);
    const wrong = await Promise.all(Array.from({ length: 10 }, (_, i) => from(guesser, `wrong-${i}`)));
    expect(wrong.map((r) => r.status)).toEqual(Array(10).fill(401));
    const blocked = await from(guesser, "test-owner-password");
    expect(blocked.status).toBe(429);
    expect(await json(blocked)).toEqual({ error: "too_many_tries" });
    expect((await from(randomIp(), "test-owner-password")).status).toBe(200);
    await testEnv.DB.prepare("UPDATE password_attempts SET at = at - ?").bind(15 * 60_000).run();
    expect((await from(guesser, "test-owner-password")).status).toBe(200);
  });

  it("GET /account never shows the placeholder email", async () => {
    const { token } = await ownerToken();
    expect(await json(await owner(token, "/account"))).toEqual({ email: null, role: "account", has_password: false, owner_password: true });
  });

  it("the password routes refuse the owner (the password is the OWNER_PASSWORD secret), and no email is sent", async () => {
    const send = vi.fn();
    const env = { ...testEnv, PUBLIC_URL: LOCAL, SIGNUP: "invite", EMAIL_FROM: "hello@example.test", EMAIL: { send } } as unknown as Env;
    const { token } = await ownerToken(env);
    const res = await owner(token, "/password", { method: "POST", json: { password: "a long enough new password here" } }, env);
    expect(res.status).toBe(404);
    expect(send).not.toHaveBeenCalled();
    expect(await testEnv.DB.prepare("SELECT password_hash FROM users WHERE id = 'owner'").first("password_hash")).toBeNull();
  });

  it("sign out of all devices: ends the other sessions, and the new one still lasts 12 hours", async () => {
    const other = await ownerToken();
    const mine = await ownerToken();
    const before = Date.now();
    const res = await owner(mine.token, "/sign-out-everywhere", { method: "POST" });
    expect(res.status).toBe(200);
    const fresh = await json<{ token: string; expires_at: string }>(res);
    expect(Date.parse(fresh.expires_at) - before).toBeLessThanOrEqual(SESSION_TTL_MS + 5_000);
    expect((await owner(other.token, "/account")).status).toBe(401);
    expect((await owner(mine.token, "/account")).status).toBe(401);
    expect((await owner(fresh.token, "/account")).status).toBe(200);
  });

  it("an older install's data is moved over at sign-in, and everything still opens", async () => {
    const env = testEnv;
    const db = env.DB;
    const now = Date.now();
    // An install from before this change: the owner's calendar (with a service, a booking and a team member) under
    // app_standalone, with no account. Made through a host app's API, then given to app_standalone as it was.
    const { owner: host, serviceId, slots } = await bookableOwner();
    const sam = await json<{ id: string }>(await call("/api/v1/team/members", { method: "POST", who: host, json: { name: "Sam" } }));
    const booked = await call("/api/v1/appointments", { method: "POST", who: host, json: { service_id: serviceId, start: slots[0], customer: { first_name: "Mike", phone: "5035550101" } } });
    expect(booked.status).toBe(201);
    const appointmentId = (await json<{ appointment: { id: string } }>(booked)).appointment.id;
    const home = (await db.prepare("SELECT id, slug FROM calendars WHERE external_user_id = ?").bind(host.user).first<{ id: string; slug: string }>())!;
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO apps (id, name, api_key_hash, created_at) VALUES ('app_standalone', 'Standalone', 'none:app_standalone', ?)").bind(now),
      db.prepare("UPDATE calendars SET app_id = 'app_standalone', external_user_id = 'owner', account_user_id = NULL WHERE id = ?").bind(home.id),
      db.prepare("UPDATE calendars SET app_id = 'app_standalone', external_user_id = ?, account_user_id = NULL WHERE id = ?").bind(`owner:${sam.id}`, sam.id),
    ]);
    const oldKey = await createKey(db, { appId: "app_standalone", userId: "owner" }, null, "Old key", "full", now);
    const { clientId, redirectUri } = await registerClient({}, { base: LOCAL });
    const grantId = `og_${uniq()}`;
    // New grants are only ever app_hosted now; an old one is written as it was.
    const grant = { clientId, appId: "app_standalone", userId: "owner", scope: "calendar", resource: `${LOCAL}/mcp`, redirectUri } as unknown as NewGrant;
    const pair = await newTokenPair(db, grantId, null, now);
    await db.batch([insertGrant(db, grantId, grant, now), ...pair.statements]);
    const oldSession = await signSession("test-session-secret", { a: "app_standalone", u: "owner" }, now, SESSION_TTL_MS);
    // Before the owner signs in again, the old key and connection still work.
    expect((await tool(env, "/mcp", "get_business", {}, { Authorization: `Bearer ${oldKey.key}` })).isError).toBeFalsy();
    expect((await localTool(env, "get_business", pair.access)).status).toBe(200);

    // An old 12-hour token is refused: the owner signs in again, which moves everything.
    expect((await owner(oldSession, "/calendar")).status).toBe(401);
    const { token } = await ownerToken();
    expect((await owner(oldSession, "/calendar")).status).toBe(401);

    expect((await db.prepare("SELECT app_id, external_user_id, account_user_id FROM calendars WHERE id = ?").bind(home.id).first()))
      .toEqual({ app_id: "app_hosted", external_user_id: "owner", account_user_id: "owner" });
    expect((await db.prepare("SELECT app_id, external_user_id, account_user_id, team_calendar_id FROM calendars WHERE id = ?").bind(sam.id).first()))
      .toEqual({ app_id: "app_hosted", external_user_id: `owner:${sam.id}`, account_user_id: "owner", team_calendar_id: home.id });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM calendars WHERE app_id = 'app_standalone'").first("n")).toBe(0);
    expect(await db.prepare("SELECT app_id FROM mcp_keys WHERE id = ?").bind(oldKey.id).first("app_id")).toBe("app_hosted");
    expect(await findGrant(db, grantId)).toMatchObject({ app_id: "app_hosted", user_id: "owner", revoked_at: null });

    // Everything opens on the owner screens.
    expect((await json<{ id: string; slug: string }>(await owner(token, "/calendar")))).toMatchObject({ id: home.id, slug: home.slug });
    expect((await json<{ services: { id: string }[] }>(await owner(token, "/services"))).services.map((x) => x.id)).toContain(serviceId);
    expect((await owner(token, `/appointments/${appointmentId}`)).status).toBe(200);
    expect((await json<{ id: string }>(await owner(token, "/calendar", { member: sam.id }))).id).toBe(sam.id);
    expect((await json<{ keys: { id: string }[] }>(await owner(token, "/mcp-keys"))).keys.map((k) => k.id)).toContain(oldKey.id);
    expect((await json<{ grants: { id: string }[] }>(await owner(token, "/oauth-grants"))).grants.map((g) => g.id)).toContain(grantId);
    // The old key and connection keep working, now as the account.
    expect((await tool(env, "/mcp", "get_business", {}, { Authorization: `Bearer ${oldKey.key}` })).isError).toBeFalsy();
    expect((await localTool(env, "get_business", pair.access)).status).toBe(200);

    // A second sign-in changes nothing.
    const rows = await ownerRows(env);
    await ownerToken();
    expect(await ownerRows(env)).toEqual(rows);
  });

  it("the Allow page: the owner's password connects an AI app as the account; its tools work and Disconnect ends it", async () => {
    const env = testEnv;
    const { token } = await ownerToken();
    // The page shows no email for the owner, only the business.
    const { clientId, redirectUri } = await registerClient({}, { base: LOCAL });
    const started = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri }, { base: LOCAL });
    const { request } = await json<{ request: string }>(started);
    const view = await app.request(`${LOCAL}/api/oauth/request/view`, {
      method: "POST", headers: { Authorization: `Session ${token}`, "Content-Type": "application/json", "CF-Connecting-IP": randomIp() },
      body: JSON.stringify({ request }),
    }, env);
    expect(await json(view)).toMatchObject({ email: null, can_allow: true });

    const got = await connect(env, token, { base: LOCAL });
    expect(await findGrant(env.DB, got.grantId)).toMatchObject({ app_id: "app_hosted", user_id: "owner", resource: `${LOCAL}/mcp` });
    expect((await localTool(env, "get_business", got.access)).status).toBe(200);
    expect((await owner(token, `/oauth-grants/${got.grantId}`, { method: "DELETE" })).status).toBe(204);
    expect((await localTool(env, "get_business", got.access)).status).toBe(401);
  });

  it("a new MCP key is the account's", async () => {
    const { token } = await ownerToken();
    const res = await owner(token, "/mcp-keys", { method: "POST", json: { name: "Agent", scope: "booking" } });
    expect(res.status).toBe(201);
    const { id, key } = await json<{ id: string; key: string }>(res);
    expect(await testEnv.DB.prepare("SELECT app_id, user_id FROM mcp_keys WHERE id = ?").bind(id).first()).toEqual({ app_id: "app_hosted", user_id: "owner" });
    expect((await tool(testEnv, "/mcp", "get_business", {}, { Authorization: `Bearer ${key}` })).isError).toBeFalsy();
  });
});

describe("the placeholder owner address", () => {
  it("can't be used to sign up, log in or get a link", async () => {
    hibpClean();
    const { env, sent } = setup({ SIGNUP: "open" });
    await ownerToken(env); // the owner's row exists
    for (const path of ["/api/account/signup", "/api/account/email-link"]) {
      const res = await req(env, path, { json: { email: OWNER_EMAIL, password: PW } });
      expect(res.status).toBe(202);
    }
    expect(sent).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM login_links WHERE email = ?").bind(OWNER_EMAIL).first("n")).toBe(0);
    const res = await req(env, "/api/account/password-login", { json: { email: OWNER_EMAIL, password: PW } });
    expect(res.status).toBe(401);
    expect(await env.DB.prepare("SELECT password_hash FROM users WHERE id = 'owner'").first("password_hash")).toBeNull();
  });
});

describe("the hosted service is unchanged", () => {
  it("an account's /account answer has no owner_password, and its sessions still last 30 days", async () => {
    const env = billingEnv({ OWNER_PASSWORD: undefined });
    const a = await hostedAccount(env);
    expect(await json(await adminCall(env, a.token, "/account"))).toEqual({ email: `${a.userId}@example.test`, role: "account", has_password: false });
    const res = await adminCall(env, a.token, "/sign-out-everywhere", { method: "POST" });
    const { expires_at } = await json<{ expires_at: string }>(res);
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(29 * 24 * 3_600_000);
  });
});
