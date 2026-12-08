// Connected apps (/api/admin/oauth-grants): the sign-in's own live connections, and Disconnect. "Sign out of all
// devices" disconnects them too; a password change does not. MCP keys are untouched by both.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker/index";
import { createApp, testEnv, uniq } from "./helpers";
import { connect, consent, exchange, randomIp, registerClient, startRequest } from "./oauth-helpers";
import { adminCall, billingEnv, clientUser, hostedAccount, setBilling } from "./stripe-fake";

const BOOK = "https://book.example.test";
type Env = typeof testEnv;
type Json = Record<string, unknown>;
type Listed = { id: string; site: string; name: string; scope: string; created_at: string; last_used_at: string | null };
const json = <T = Json>(res: Response) => res.json() as Promise<T>;

afterEach(() => vi.restoreAllMocks());

/** A call to /api/admin<path> with a session (none when `token` is undefined) and any extra headers. */
function call(env: Env, token: string | undefined, path: string, init: { method?: string; headers?: Record<string, string>; json?: unknown } = {}) {
  return app.request(`${BOOK}/api/admin${path}`, {
    method: init.method ?? "GET",
    headers: {
      "CF-Connecting-IP": randomIp(), ...(token && { Authorization: `Session ${token}` }),
      ...(init.json !== undefined && { "Content-Type": "application/json" }), ...init.headers,
    },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  }, env);
}

const list = async (env: Env, token: string, headers: Record<string, string> = {}) => {
  const res = await call(env, token, "/oauth-grants", { headers });
  expect(res.status).toBe(200);
  return (await json<{ grants: Listed[] }>(res)).grants;
};
const disconnect = (env: Env, token: string | undefined, id: string, headers: Record<string, string> = {}) =>
  call(env, token, `/oauth-grants/${id}`, { method: "DELETE", headers });

/** One JSON-RPC tools/list at /mcp with a bearer token. */
async function door(env: Env, bearer: string) {
  const ctx = createExecutionContext();
  const res = await app.request(`${BOOK}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "CF-Connecting-IP": randomIp(), Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  }, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const refresh = (env: Env, c: { refresh: string; clientId: string }) =>
  exchange(env, { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId });

const revokedAt = async (env: Env, id: string) =>
  (await env.DB.prepare("SELECT revoked_at FROM oauth_grants WHERE id = ?").bind(id).first<{ revoked_at: number | null }>())!.revoked_at;

/** A member of an account's own team (Teams plan), signed in as themselves. */
async function ownMember(env: Env) {
  const a = await hostedAccount(env);
  await setBilling(env, a.userId, { plan: "teams", status: "active" });
  const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
  return { a, member: sam, user: await clientUser(env, sam.id) };
}

/** The self-hosted owner's session, with a calendar (storage is shared across this file: made once). */
async function standalone(env: Env) {
  const res = await app.request(`${BOOK}/api/admin/login`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "test-owner-password" }),
  }, env);
  const { token } = await json<{ token: string }>(res);
  if ((await call(env, token, "/calendar")).status === 404) {
    expect((await call(env, token, "/calendar", { method: "POST", json: { slug: `own-${uniq()}`, time_zone: "UTC" } })).status).toBe(201);
  }
  return token;
}

describe("GET /api/admin/oauth-grants", () => {
  it("lists this sign-in's live connections, newest first, with the site, name, scope and times", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const web = await connect(env, a.token, { scope: "bookings" });
    const local = await connect(env, a.token, { client: await registerClient({ redirect_uris: ["http://127.0.0.1:4000/cb"], client_name: "Local app" }, { env }) });
    // Make the order certain: the web one is older.
    await env.DB.prepare("UPDATE oauth_grants SET created_at = created_at - 1000 WHERE id = ?").bind(web.grantId).run();
    const grants = await list(env, a.token);
    expect(grants.map((g) => g.id)).toEqual([local.grantId, web.grantId]);
    expect(grants[0]).toEqual({ id: local.grantId, site: "local", name: "Local app", scope: "calendar", created_at: expect.any(String), last_used_at: null });
    expect(grants[1]).toMatchObject({ id: web.grantId, site: "app.example", name: "Test app", scope: "bookings", last_used_at: null });
    expect(new Date(grants[1].created_at).toISOString()).toBe(grants[1].created_at);
    // Used at the door: last used is set.
    expect((await door(env, web.access)).status).toBe(200);
    const after = (await list(env, a.token)).find((g) => g.id === web.grantId)!;
    expect(new Date(after.last_used_at!).toISOString()).toBe(after.last_used_at);
  });

  it("only this sign-in's, only once a token was issued, never a revoked one", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const mine = await connect(env, a.token);
    await connect(env, b.token);
    // Allowed, but the app never exchanged its code: not listed.
    const { clientId, redirectUri } = await registerClient({}, { env });
    const started = await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: redirectUri }));
    expect((await consent(env, a.token, { request: started.request, allow: true })).status).toBe(200);
    // Revoked by the app itself.
    const gone = await connect(env, a.token);
    expect((await exchange(env, { token: gone.refresh }, { path: "/oauth/revoke" })).status).toBe(200);
    expect((await list(env, a.token)).map((g) => g.id)).toEqual([mine.grantId]);
  });

  it("an app with an empty name: name is an empty string", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await connect(env, a.token, { client: await registerClient({ client_name: "" }, { env }) });
    expect((await list(env, a.token))[0]).toMatchObject({ id: c.grantId, name: "" });
  });

  it("a team member's own sign-in sees its own connections; the owner doesn't see them", async () => {
    const env = billingEnv();
    const { a, member, user } = await ownMember(env);
    const theirs = await connect(env, user.token);
    const owners = await connect(env, a.token);
    expect((await list(env, user.token)).map((g) => g.id)).toEqual([theirs.grantId]);
    expect((await list(env, a.token)).map((g) => g.id)).toEqual([owners.grantId]);
    // X-Member (the owner looking at the member's calendar) changes nothing.
    expect((await list(env, a.token, { "X-Member": member.id })).map((g) => g.id)).toEqual([owners.grantId]);
    expect((await disconnect(env, a.token, theirs.grantId, { "X-Member": member.id })).status).toBe(404);
  });

  it("X-Client changes nothing", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const mine = await connect(env, a.token);
    const other = await connect(env, b.token);
    expect((await list(env, a.token, { "X-Client": b.calendarId })).map((g) => g.id)).toEqual([mine.grantId]);
    expect((await disconnect(env, a.token, other.grantId, { "X-Client": b.calendarId })).status).toBe(404);
    expect(await revokedAt(env, other.grantId)).toBeNull();
  });

  it("works on a self-hosted install", async () => {
    const env = testEnv;
    const token = await standalone(env);
    const c = await connect(env, token, { resource: `${BOOK}/mcp`, base: BOOK });
    expect((await list(env, token)).map((g) => g.id)).toContain(c.grantId);
    expect((await disconnect(env, token, c.grantId)).status).toBe(204);
    expect((await list(env, token)).map((g) => g.id)).not.toContain(c.grantId);
  });

  it("no session: 401; a host app's session: 404", async () => {
    const env = billingEnv();
    expect((await call(env, undefined, "/oauth-grants")).status).toBe(401);
    expect((await disconnect(env, undefined, "og_x")).status).toBe(401);
    const key = await createApp();
    const made = await app.request(`${BOOK}/api/v1/admin-sessions`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "X-Calendar-User": "u1" } }, env);
    const { token } = await json<{ token: string }>(made);
    expect((await call(env, token, "/oauth-grants")).status).toBe(404);
    expect((await disconnect(env, token, "og_x")).status).toBe(404);
  });
});

describe("DELETE /api/admin/oauth-grants/:id", () => {
  it("disconnects: 204, then the access token gets 401 and the refresh token invalid_grant", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await connect(env, a.token);
    expect((await door(env, c.access)).status).toBe(200);
    expect((await disconnect(env, a.token, c.grantId)).status).toBe(204);
    expect((await door(env, c.access)).status).toBe(401);
    const res = await refresh(env, c);
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_grant" });
    expect(await list(env, a.token)).toEqual([]);
    // Already disconnected: 404.
    expect((await disconnect(env, a.token, c.grantId)).status).toBe(404);
  });

  it("another sign-in's connection and an unknown id: 404, nothing changed", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const theirs = await connect(env, b.token);
    expect((await disconnect(env, a.token, theirs.grantId)).status).toBe(404);
    expect(await revokedAt(env, theirs.grantId)).toBeNull();
    expect((await disconnect(env, a.token, `og_${uniq()}`)).status).toBe(404);
  });
});

describe("signing out and passwords", () => {
  it("sign out of all devices disconnects every app of this sign-in, and leaves keys and other sign-ins' apps", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const one = await connect(env, a.token);
    const two = await connect(env, a.token, { scope: "bookings" });
    const others = await connect(env, b.token);
    const key = await json<{ id: string; key: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "Voice", scope: "full" } }));
    const res = await call(env, a.token, "/sign-out-everywhere", { method: "POST" });
    expect(res.status).toBe(200);
    const { token } = await json<{ token: string }>(res);
    expect(await revokedAt(env, one.grantId)).not.toBeNull();
    expect(await revokedAt(env, two.grantId)).not.toBeNull();
    expect((await door(env, one.access)).status).toBe(401);
    expect(await list(env, token)).toEqual([]);
    expect(await revokedAt(env, others.grantId)).toBeNull();
    expect((await door(env, others.access)).status).toBe(200);
    const k = await env.DB.prepare("SELECT revoked_at FROM mcp_keys WHERE id = ?").bind(key.id).first<{ revoked_at: number | null }>();
    expect(k!.revoked_at).toBeNull();
    expect((await door(env, key.key)).status).toBe(200);
  });

  it("sent with a session already signed out: 401 and nothing disconnected", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await connect(env, a.token);
    await env.DB.prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?").bind(a.userId).run();
    expect((await call(env, a.token, "/sign-out-everywhere", { method: "POST" })).status).toBe(401);
    expect(await revokedAt(env, c.grantId)).toBeNull();
  });

  it("a password change leaves the apps connected", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await connect(env, a.token);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("")); // HaveIBeenPwned: nothing found
    const res = await call(env, a.token, "/password", { method: "POST", json: { password: "a brand new long passphrase" } });
    expect(res.status).toBe(200);
    vi.restoreAllMocks();
    expect(await revokedAt(env, c.grantId)).toBeNull();
    expect((await door(env, c.access)).status).toBe(200);
    const { token } = await json<{ token: string }>(res);
    expect((await list(env, token)).map((g) => g.id)).toEqual([c.grantId]);
  });

  it("a member's own sign-out disconnects the member's apps only", async () => {
    const env = billingEnv();
    const { a, user } = await ownMember(env);
    const theirs = await connect(env, user.token);
    const owners = await connect(env, a.token);
    expect((await call(env, user.token, "/sign-out-everywhere", { method: "POST" })).status).toBe(200);
    expect(await revokedAt(env, theirs.grantId)).not.toBeNull();
    expect(await revokedAt(env, owners.grantId)).toBeNull();
  });
});
