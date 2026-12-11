import { describe, expect, it } from "vitest";
import { ipKey } from "../src/worker/accounts/attempts";
import { app } from "../src/worker/index";
import { sha256Hex } from "../src/worker/lib/ids";
import { bump } from "../src/worker/mcp/limits";
import { findGrant, findToken, swapRefresh } from "../src/worker/oauth/store";
import { accessGrant, markUsed } from "../src/worker/oauth/tokens";
import { TOKEN_LIMITS } from "../src/worker/routes/oauth";
import { testEnv, uniq } from "./helpers";
import { challenge, connect, consent, exchange, randomIp, registerClient, startRequest, VERIFIER } from "./oauth-helpers";
import { billingEnv, hostedAccount } from "./stripe-fake";

// billingEnv: PUBLIC_URL = https://book.example.test (the issuer) and hosted sign-up on.
const BOOK = "https://book.example.test";
const RESOURCE = `${BOOK}/mcp`;
type Env = typeof testEnv;
type Json = Record<string, unknown>;
const json = <T = Json>(res: Response) => res.json() as Promise<T>;

/** The self-hosted owner's session, with a calendar (made only the first time: storage is shared in this file). */
async function standalone(env: Env) {
  const res = await app.request(`${BOOK}/api/admin/login`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "test-owner-password" }),
  }, env);
  const { token } = await json<{ token: string }>(res);
  const auth = { Authorization: `Session ${token}`, "Content-Type": "application/json" };
  if ((await app.request(`${BOOK}/api/admin/calendar`, { headers: auth }, env)).status === 404) {
    const made = await app.request(`${BOOK}/api/admin/calendar`, { method: "POST", headers: auth, body: JSON.stringify({ slug: `own-${uniq()}`, time_zone: "UTC" }) }, env);
    expect(made.status).toBe(201);
  }
  return token;
}

/** Up to the code: a fresh client, a request and an Allow. Returns what the exchange needs, plus the request id. */
async function codeFor(env: Env, session: string, fields: Json = {}) {
  const { clientId, redirectUri } = await registerClient({}, { env });
  const started = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource: RESOURCE, ...fields });
  expect(started.status).toBe(200);
  const { request } = await json<{ request: string }>(started);
  const allowed = await consent(env, session, { request, allow: true });
  expect(allowed.status).toBe(200);
  const code = new URL((await json<{ redirect: string }>(allowed)).redirect).searchParams.get("code")!;
  const grantId = (await env.DB.prepare("SELECT id FROM oauth_grants WHERE client_id = ?").bind(clientId).first<{ id: string }>())!.id;
  const good = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: VERIFIER, resource: RESOURCE };
  return { request, code, clientId, redirectUri, grantId, good };
}

const grantOf = async (env: Env, id: string) => (await findGrant(env.DB, id))!;
const expectError = async (res: Response, error: string, status = 400) => {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await json(res)).toEqual({ error });
};

describe("POST /oauth/token: authorization_code", () => {
  it("the whole flow with no seeding, a hosted owner: the token answer, no-store, open CORS, a live grant", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good, grantId } = await codeFor(env, a.token, { scope: "calendar" });
    const before = Date.now();
    const res = await exchange(env, good);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await json<{ access_token: string; refresh_token: string }>(res);
    expect(Object.keys(body).sort()).toEqual(["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "calendar" });
    expect(body.access_token).toMatch(/^oat_[A-Za-z0-9_-]{43}$/);
    expect(body.refresh_token).toMatch(/^ort_[A-Za-z0-9_-]{43}$/);
    const grant = await accessGrant(env.DB, body.access_token, Date.now());
    expect(grant).toMatchObject({ id: grantId, app_id: "app_hosted", user_id: a.userId, scope: "calendar", resource: RESOURCE, revoked_at: null });
    // first_token_at is set at the exchange.
    expect(grant!.first_token_at).toBeGreaterThanOrEqual(before);
    expect(grant!.first_token_at).toBeLessThanOrEqual(Date.now());
  });

  it("the whole flow for the self-hosted owner, through connect()", async () => {
    const env = billingEnv();
    const token = await standalone(env);
    const got = await connect(env, token);
    expect(got.scope).toBe("calendar");
    expect(await accessGrant(env.DB, got.access, Date.now())).toMatchObject({ id: got.grantId, app_id: "app_hosted", user_id: "owner" });
    expect((await grantOf(env, got.grantId)).first_token_at).not.toBeNull();
  });

  it("states the scope: bookings when the app asked for it or the person narrowed to it", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    expect((await connect(env, a.token, { scope: "bookings" })).scope).toBe("bookings");
    expect((await connect(env, a.token, { scope: "calendar", consentScope: "bookings" })).scope).toBe("bookings");
    expect((await connect(env, a.token)).scope).toBe("calendar");
  });

  it("refuses a missing field with invalid_request, leaving the code unused", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good } = await codeFor(env, a.token);
    for (const field of ["code", "client_id", "redirect_uri", "code_verifier", "resource"] as const) {
      await expectError(await exchange(env, { ...good, [field]: undefined }), "invalid_request");
      await expectError(await exchange(env, { ...good, [field]: "" }), "invalid_request");
    }
    await expectError(await exchange(env, { ...good, grant_type: undefined }), "invalid_request");
    // Nothing above used the code up.
    expect((await exchange(env, good)).status).toBe(200);
  });

  it("refuses a malformed or wrong PKCE verifier with invalid_grant and changes nothing: the right exchange still works", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const other = "another-verifier-0123456789-0123456789-01234567";
    expect(await challenge(other)).not.toBe(await challenge());
    const { good, grantId } = await codeFor(env, a.token);
    for (const verifier of ["short", "a".repeat(42), "a".repeat(129), `${VERIFIER.slice(0, 44)}+/=`, `${VERIFIER} `, other]) {
      await expectError(await exchange(env, { ...good, code_verifier: verifier }), "invalid_grant");
    }
    // Someone holding the code but not the verifier used nothing up and revoked nothing.
    expect(await env.DB.prepare("SELECT used_at FROM oauth_codes WHERE grant_id = ?").bind(grantId).first("used_at")).toBeNull();
    expect((await grantOf(env, grantId)).revoked_at).toBeNull();
    const body = await json<{ access_token: string }>(await exchange(env, good));
    expect(await accessGrant(env.DB, body.access_token, Date.now())).toMatchObject({ id: grantId });
  });

  it("a verifier at 43 and at 128 characters works", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    for (const verifier of ["a".repeat(43), "Az09._~-".repeat(16)]) {
      const { clientId, redirectUri } = await registerClient({}, { env });
      const started = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, code_challenge: await challenge(verifier) });
      const { request } = await json<{ request: string }>(started);
      const code = new URL((await json<{ redirect: string }>(await consent(env, a.token, { request, allow: true }))).redirect).searchParams.get("code")!;
      const res = await exchange(env, { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: RESOURCE });
      expect(res.status, verifier).toBe(200);
    }
  });

  it("a code used twice: the second is invalid_grant and the grant made from it is revoked, its tokens dead", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good, grantId } = await codeFor(env, a.token);
    const first = await json<{ access_token: string; refresh_token: string }>(await exchange(env, good));
    expect(await accessGrant(env.DB, first.access_token, Date.now())).not.toBeNull();
    await expectError(await exchange(env, good), "invalid_grant");
    expect((await grantOf(env, grantId)).revoked_at).not.toBeNull();
    expect(await accessGrant(env.DB, first.access_token, Date.now())).toBeNull();
  });

  const WRONG = (otherClientId: string) => [
    { client_id: otherClientId },
    { client_id: `${otherClientId}x` },
    { redirect_uri: "https://app.example/callback2" },
    { redirect_uri: "https://app.example/callback/" },
    { resource: `${BOOK}/mcp/` },
    { resource: "https://opensourcecalendar.com/mcp" },
    { resource: "https://book.other.test/mcp" },
  ];

  it("a wrong client_id, redirect_uri or resource is invalid_grant and changes nothing: the right exchange still works", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const otherClient = await registerClient({}, { env });
    const { good, grantId } = await codeFor(env, a.token);
    for (const wrong of WRONG(otherClient.clientId)) await expectError(await exchange(env, { ...good, ...wrong }), "invalid_grant");
    expect((await grantOf(env, grantId)).revoked_at).toBeNull();
    expect((await exchange(env, good)).status).toBe(200);
  });

  it("a replay that fails a check, after a good exchange, changes nothing: the tokens still work", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const otherClient = await registerClient({}, { env });
    const { good, grantId } = await codeFor(env, a.token);
    const first = await json<{ access_token: string; refresh_token: string }>(await exchange(env, good));
    for (const wrong of [{ code_verifier: "another-verifier-0123456789-0123456789-01234567" }, ...WRONG(otherClient.clientId)]) {
      await expectError(await exchange(env, { ...good, ...wrong }), "invalid_grant");
    }
    expect((await grantOf(env, grantId)).revoked_at).toBeNull();
    expect(await accessGrant(env.DB, first.access_token, Date.now())).not.toBeNull();
    expect((await refresh(env, { refresh: first.refresh_token, clientId: good.client_id })).status).toBe(200);
  });

  it("a replay after the code's expiry is invalid_grant and changes nothing, even with everything right", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good, grantId } = await codeFor(env, a.token);
    const first = await json<{ access_token: string }>(await exchange(env, good));
    await env.DB.prepare("UPDATE oauth_codes SET expires_at = ? WHERE grant_id = ?").bind(Date.now() - 1, grantId).run();
    await expectError(await exchange(env, good), "invalid_grant");
    expect((await grantOf(env, grantId)).revoked_at).toBeNull();
    expect(await accessGrant(env.DB, first.access_token, Date.now())).not.toBeNull();
  });

  it("an unknown or expired code is invalid_grant", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good, grantId } = await codeFor(env, a.token);
    await expectError(await exchange(env, { ...good, code: "oac_unknown" }), "invalid_grant");
    await expectError(await exchange(env, { ...good, code: `${good.code}x` }), "invalid_grant");
    await env.DB.prepare("UPDATE oauth_codes SET expires_at = ? WHERE grant_id = ?").bind(Date.now() - 1, grantId).run();
    await expectError(await exchange(env, good), "invalid_grant");
  });

  it("a code whose grant was replaced by a later Allow is invalid_grant", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const first = await codeFor(env, a.token);
    // A second Allow for the same app, sign-in and resource revokes the first grant.
    const started = await startRequest(env, { client_id: first.clientId, redirect_uri: first.redirectUri, resource: RESOURCE });
    const { request } = await json<{ request: string }>(started);
    expect((await consent(env, a.token, { request, allow: true })).status).toBe(200);
    expect((await grantOf(env, first.grantId)).revoked_at).not.toBeNull();
    await expectError(await exchange(env, first.good), "invalid_grant");
  });

  it("two exchanges of one code at once: the loser is a reuse, so the grant ends revoked and no token works", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good, grantId } = await codeFor(env, a.token);
    const answers = await Promise.all([exchange(env, good), exchange(env, good)]);
    const statuses = answers.map((r) => r.status).sort();
    // At most one 200: the loser revokes the grant, and if that lands first the winner's tokens are never stored.
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(1);
    expect(statuses).toContain(400);
    for (const res of answers) {
      const body = await json<Json>(res);
      if (res.status === 200) expect(await accessGrant(env.DB, body.access_token as string, Date.now())).toBeNull();
      else expect(body).toEqual({ error: "invalid_grant" });
    }
    // (In workerd both answers are 400 every time: the loser's revoke lands before the winner's token batch.)
    expect((await grantOf(env, grantId)).revoked_at).not.toBeNull();
  });

  it("a sign-in removed after Allow: invalid_grant, and the grant is revoked", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good, grantId } = await codeFor(env, a.token);
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(a.userId).run();
    await expectError(await exchange(env, good), "invalid_grant");
    const grant = await grantOf(env, grantId);
    expect(grant.revoked_at).not.toBeNull();
    expect(grant.first_token_at).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ?").bind(grantId).first("n")).toBe(0);
  });

  it("takes a form body with no Content-Type; refuses JSON, other types, an over-8 KB body and a repeated field", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { good } = await codeFor(env, a.token);
    const raw = (body: BodyInit, headers: Record<string, string>) =>
      app.request("/oauth/token", { method: "POST", headers: { "CF-Connecting-IP": randomIp(), ...headers }, body }, env);
    await expectError(await raw(JSON.stringify(good), { "Content-Type": "application/json" }), "invalid_request");
    await expectError(await raw(new URLSearchParams(good).toString(), { "Content-Type": "application/json" }), "invalid_request");
    await expectError(await raw(new URLSearchParams(good).toString(), { "Content-Type": "text/plain" }), "invalid_request");
    await expectError(await raw(`${new URLSearchParams(good)}&pad=${"a".repeat(8200)}`, { "Content-Type": "application/x-www-form-urlencoded" }), "invalid_request");
    await expectError(await raw(`${new URLSearchParams(good)}&code=oac_other`, { "Content-Type": "application/x-www-form-urlencoded" }), "invalid_request");
    // None of those used the code. A body with no Content-Type is read as a form, and a charset is fine.
    const blob = new Blob([new URLSearchParams(good).toString()]);
    const res = await raw(blob, {});
    expect(res.status).toBe(200);
    const again = await codeFor(env, a.token);
    expect((await raw(new URLSearchParams(again.good).toString(), { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" })).status).toBe(200);
  });

  it("no issued string (request id, code, access or refresh token) is stored in any oauth_* row", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { request, code, good } = await codeFor(env, a.token);
    const body = await json<{ access_token: string; refresh_token: string }>(await exchange(env, good));
    const secrets = [request, code, body.access_token, body.refresh_token];
    // The random part alone, too, so a prefix-stripped copy is caught.
    for (const s of [...secrets]) secrets.push(s.slice(4));
    for (const table of ["oauth_clients", "oauth_requests", "oauth_grants", "oauth_codes", "oauth_tokens"]) {
      const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
      const dump = JSON.stringify(results);
      for (const s of secrets) expect(dump.includes(s), `${table} holds an issued string`).toBe(false);
    }
  });

  it("any grant type but the two is unsupported_grant_type", async () => {
    for (const grant_type of ["client_credentials", "password", "implicit", "AUTHORIZATION_CODE", "REFRESH_TOKEN"]) {
      await expectError(await exchange(billingEnv(), { grant_type }), "unsupported_grant_type");
    }
  });

  it("limits one address to 6,000 token calls and 600 revokes an hour, each its own count, with Retry-After", async () => {
    expect(TOKEN_LIMITS).toMatchObject({ perAddress: 6000, revokePerAddress: 600 });
    const env = billingEnv();
    const ip = randomIp();
    const now = Date.now();
    // The counter set straight to the limit (bump's row: "h:" + bucket, the hour's slot).
    const fill = async (bucket: string, address: string, n: number) =>
      env.DB.prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:${bucket}:${await ipKey(env, address)}`, Math.floor(now / 3_600_000), n).run();
    await fill("ot:ip", ip, TOKEN_LIMITS.perAddress);
    const res = await exchange(env, { grant_type: "authorization_code" }, { ip });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await json(res)).toEqual({ error: "rate_limited" });
    // Revoke has its own count: still open for this address.
    expect((await exchange(env, { token: "x" }, { ip, path: "/oauth/revoke" })).status).toBe(200);
    await expectError(await exchange(env, { grant_type: "authorization_code" }), "invalid_request");

    const ip2 = randomIp();
    await fill("orv:ip", ip2, TOKEN_LIMITS.revokePerAddress);
    const revoked = await exchange(env, { token: "x" }, { ip: ip2, path: "/oauth/revoke" });
    expect(revoked.status).toBe(429);
    expect(revoked.headers.get("retry-after")).toBe("3600");
    await expectError(await exchange(env, { grant_type: "authorization_code" }, { ip: ip2 }), "invalid_request");
  });

  it("is a JSON 404 when OAuth is off, token and revoke", async () => {
    const env = { ...testEnv, OWNER_PASSWORD: undefined } as Env;
    for (const path of ["/oauth/token", "/oauth/revoke"]) {
      const res = await exchange(env, { grant_type: "authorization_code", token: "x" }, { path });
      expect(res.status, path).toBe(404);
      expect(await json(res)).toEqual({ error: "not_found" });
    }
  });

  it("answers a browser's preflight, token and revoke", async () => {
    for (const path of ["/oauth/token", "/oauth/revoke"]) {
      const res = await app.request(path, {
        method: "OPTIONS", headers: { Origin: "https://inspector.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
      }, billingEnv());
      expect(res.status, path).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toContain("POST");
      expect(res.headers.get("access-control-allow-headers")).toContain("content-type");
    }
  });
});

type Tokens = { access_token: string; refresh_token: string; scope: string; token_type: string; expires_in: number };
const DAY = 86_400_000;
const GOOGLE = "https://oauth-redirect.googleusercontent.com/r/test-project";

/** grant_type=refresh_token for a connection, with its own client unless `fields` says otherwise. The raw answer. */
const refresh = (env: Env, got: { refresh: string; clientId: string }, fields: Record<string, string | undefined> = {}) =>
  exchange(env, { grant_type: "refresh_token", refresh_token: got.refresh, client_id: got.clientId, ...fields });
/** A refresh that must work: its answer. */
async function refreshed(env: Env, got: { refresh: string; clientId: string }, fields: Record<string, string | undefined> = {}): Promise<Tokens> {
  const res = await refresh(env, got, fields);
  expect(res.status, await res.clone().text()).toBe(200);
  return json<Tokens>(res);
}
const pairOf = async (env: Env, token: string) => (await findToken(env.DB, token))!.pair;
const works = async (env: Env, access: string) => (await accessGrant(env.DB, access, Date.now())) !== null;
/** Back-dates the first use of every token issued in exchange for `pair` (its successors). */
const usedAgo = (env: Env, pair: string, ms: number) =>
  env.DB.prepare("UPDATE oauth_tokens SET first_used_at = ? WHERE prev_pair = ? AND kind = 'access'").bind(Date.now() - ms, pair).run();
/** A connection whose app returns to `redirect`. */
async function connectTo(env: Env, session: string, redirect: string) {
  const client = await registerClient({ redirect_uris: [redirect] }, { env });
  return connect(env, session, { client });
}

describe("POST /oauth/token: refresh_token", () => {
  it("rotates: a new pair in the token answer, no-store and open CORS; the new pair works; the old access token lives out its hour", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const oldPair = await pairOf(env, got.refresh);
    const before = Date.now();
    const res = await refresh(env, got);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = await json<Tokens>(res);
    expect(Object.keys(body).sort()).toEqual(["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "calendar" });
    expect(body.access_token).toMatch(/^oat_[A-Za-z0-9_-]{43}$/);
    expect(body.refresh_token).toMatch(/^ort_[A-Za-z0-9_-]{43}$/);
    expect(body.access_token).not.toBe(got.access);
    expect(body.refresh_token).not.toBe(got.refresh);
    expect(await accessGrant(env.DB, body.access_token, Date.now())).toMatchObject({ id: got.grantId, revoked_at: null });
    // The old access token is not ended by the swap: it lasts its own hour.
    expect(await works(env, got.access)).toBe(true);
    // The old refresh token is marked swapped and used; the new pair points back at it, and the new refresh token
    // runs 60 days from now.
    const old = (await findToken(env.DB, got.refresh))!;
    expect(old.superseded_at).toBeGreaterThanOrEqual(before);
    expect(old.first_used_at).toBeGreaterThanOrEqual(before);
    const fresh = (await findToken(env.DB, body.refresh_token))!;
    const freshAccess = (await findToken(env.DB, body.access_token))!;
    expect(fresh).toMatchObject({ kind: "refresh", grant_id: got.grantId, prev_pair: oldPair, superseded_at: null, first_used_at: null });
    expect(freshAccess).toMatchObject({ kind: "access", pair: fresh.pair, prev_pair: oldPair });
    expect(fresh.pair).not.toBe(oldPair);
    expect(fresh.expires_at).toBeGreaterThanOrEqual(before + 60 * DAY);
    expect(fresh.expires_at).toBeLessThanOrEqual(Date.now() + 60 * DAY);
    // And the new refresh token rotates in turn.
    expect((await refreshed(env, { refresh: body.refresh_token, clientId: got.clientId })).refresh_token).not.toBe(body.refresh_token);
  });

  it("the refresh token's expiry is renewed on use: the new one runs 60 days from the refresh", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE token_hash = (SELECT token_hash FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh')")
      .bind(Date.now() + DAY, got.grantId).run();
    const before = Date.now();
    const body = await refreshed(env, got);
    expect((await findToken(env.DB, body.refresh_token))!.expires_at).toBeGreaterThanOrEqual(before + 60 * DAY);
  });

  it("the answer states the grant's scope", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    expect((await refreshed(env, await connect(env, a.token, { scope: "bookings" }))).scope).toBe("bookings");
    expect((await refreshed(env, await connect(env, a.token, { scope: "calendar", consentScope: "bookings" }))).scope).toBe("bookings");
    expect((await refreshed(env, await connect(env, a.token))).scope).toBe("calendar");
  });

  it("a scope that doesn't come to the grant's own is invalid_scope and changes nothing: never wider, and no narrowing either", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const narrow = await connect(env, a.token, { scope: "bookings" });
    for (const scope of ["calendar", "calendar bookings", "bookings calendar", "admin", "bookings admin", " "]) {
      await expectError(await refresh(env, narrow, { scope }), "invalid_scope");
    }
    const wide = await connect(env, a.token);
    for (const scope of ["bookings", "bookings bookings", "admin"]) await expectError(await refresh(env, wide, { scope }), "invalid_scope");
    // Nothing was swapped: both refresh tokens are as they were, and work.
    for (const got of [narrow, wide]) expect((await findToken(env.DB, got.refresh))!.superseded_at).toBeNull();
    // Compared as the authorize request reads a scope: a repeat, or both names (which mean calendar), is the same scope.
    let n = { refresh: narrow.refresh, clientId: narrow.clientId };
    for (const scope of ["bookings", "bookings bookings"]) {
      const b = await refreshed(env, n, { scope });
      expect(b.scope).toBe("bookings");
      n = { refresh: b.refresh_token, clientId: narrow.clientId };
    }
    let w = { refresh: wide.refresh, clientId: wide.clientId };
    for (const scope of ["calendar", "calendar bookings", "bookings calendar", "calendar calendar"]) {
      const b = await refreshed(env, w, { scope });
      expect(b.scope).toBe("calendar");
      w = { refresh: b.refresh_token, clientId: wide.clientId };
    }
    // An empty scope is no scope (RFC 6749: a parameter with no value is as if left out).
    expect((await refreshed(env, w, { scope: "" })).scope).toBe("calendar");
    expect(await grantOf(env, narrow.grantId)).toMatchObject({ scope: "bookings", revoked_at: null });
  });

  it("another client's client_id, or one that doesn't exist: invalid_grant, and nothing changes", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const other = await connect(env, a.token);
    for (const client_id of [other.clientId, "oc_nope", `${got.clientId}x`, got.clientId.toUpperCase()]) {
      await expectError(await refresh(env, got, { client_id }), "invalid_grant");
    }
    expect((await findToken(env.DB, got.refresh))!).toMatchObject({ superseded_at: null, first_used_at: null });
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    // Each refresh token is tied to its own client.
    await expectError(await refresh(env, { refresh: other.refresh, clientId: got.clientId }), "invalid_grant");
    expect((await refreshed(env, got)).scope).toBe("calendar");
    expect((await refreshed(env, other)).scope).toBe("calendar");
  });

  it("a resource other than the grant's: invalid_grant, and nothing changes; the grant's own or none is fine", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    for (const resource of [`${RESOURCE}/`, "https://opensourcecalendar.com/mcp", "https://book.other.test/mcp", "x"]) {
      await expectError(await refresh(env, got, { resource }), "invalid_grant");
    }
    expect((await findToken(env.DB, got.refresh))!.superseded_at).toBeNull();
    const next = await refreshed(env, got, { resource: RESOURCE });
    await refreshed(env, { refresh: next.refresh_token, clientId: got.clientId });
  });

  it("missing fields are invalid_request; unknown, malformed and access tokens are invalid_grant", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    for (const fields of [{ refresh_token: undefined }, { refresh_token: "" }, { client_id: undefined }, { client_id: "" }]) {
      await expectError(await refresh(env, got, fields), "invalid_request");
    }
    for (const refresh_token of ["ort_unknown", `${got.refresh}x`, got.refresh.slice(4), got.access, `ort_${got.access.slice(4)}`, got.code, "x".repeat(5000)]) {
      await expectError(await refresh(env, got, { refresh_token }), "invalid_grant");
    }
    expect((await findToken(env.DB, got.refresh))!.superseded_at).toBeNull();
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
  });

  it("an expired refresh token is invalid_grant, swapped or not", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ? AND kind = 'refresh'").bind(Date.now() - 1, got.grantId).run();
    await expectError(await refresh(env, got), "invalid_grant");
    expect((await findToken(env.DB, got.refresh))!.superseded_at).toBeNull();

    // A swapped one past its expiry: no retry and no revoke, just refused.
    const two = await connect(env, a.token);
    await refreshed(env, two);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE token_hash = (SELECT token_hash FROM oauth_tokens WHERE grant_id = ? AND superseded_at IS NOT NULL)")
      .bind(Date.now() - 1, two.grantId).run();
    await expectError(await refresh(env, two), "invalid_grant");
    expect((await grantOf(env, two.grantId)).revoked_at).toBeNull();
  });

  it("a revoked grant: invalid_grant", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    expect((await exchange(env, { token: got.access }, { path: "/oauth/revoke" })).status).toBe(200);
    await expectError(await refresh(env, got), "invalid_grant");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ? AND superseded_at IS NOT NULL").bind(got.grantId).first("n")).toBe(0);
  });

  it("a removed sign-in: invalid_grant, and the grant is revoked", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(a.userId).run();
    await expectError(await refresh(env, got), "invalid_grant");
    expect((await grantOf(env, got.grantId)).revoked_at).not.toBeNull();
    expect(await works(env, got.access)).toBe(false);
  });

  it("the self-hosted owner (an account since it signs in as one) refreshes", async () => {
    const env = billingEnv();
    const token = await standalone(env);
    const got = await connect(env, token);
    expect(await works(env, (await refreshed(env, got)).access_token)).toBe(true);
  });

  it("a retry while the new pair is unused (the answer was lost): a fresh pair; the unused access token is deleted, the unused refresh token killed", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const lost = await refreshed(env, got);
    const before = Date.now();
    const retry = await refreshed(env, got);
    expect(retry.refresh_token).not.toBe(lost.refresh_token);
    expect(await findToken(env.DB, lost.access_token)).toBeNull();
    const killed = (await findToken(env.DB, lost.refresh_token))!;
    expect(killed.killed_at).toBeGreaterThanOrEqual(before);
    expect(killed).toMatchObject({ superseded_at: null, first_used_at: null });
    expect(await works(env, retry.access_token)).toBe(true);
    expect((await findToken(env.DB, retry.refresh_token))!).toMatchObject({ prev_pair: await pairOf(env, got.refresh), killed_at: null });
    // Again: still a retry, the grant is fine, and the last pair goes on rotating.
    const third = await refreshed(env, got);
    expect(await works(env, retry.access_token)).toBe(false);
    expect((await findToken(env.DB, retry.refresh_token))!.killed_at).not.toBeNull();
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    await refreshed(env, { refresh: third.refresh_token, clientId: got.clientId });
  });

  it("a retry within 60 seconds of the new pair's first use: a fresh pair; the used token is kept, the unused refresh token killed", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const next = await refreshed(env, got);
    await usedAgo(env, await pairOf(env, got.refresh), 30_000);
    const retry = await refreshed(env, got);
    expect(await works(env, retry.access_token)).toBe(true);
    // The used access token stays (it was used, so it is not "unused"); the unused refresh token beside it is killed.
    expect(await works(env, next.access_token)).toBe(true);
    expect((await findToken(env.DB, next.refresh_token))!.killed_at).not.toBeNull();
    // Presented within 60 seconds of its kill (an honest race): refused, and nothing else.
    await expectError(await refresh(env, { refresh: next.refresh_token, clientId: got.clientId }), "invalid_grant");
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    expect(await works(env, retry.access_token)).toBe(true);

    // The new refresh token's own use at this endpoint counts as a use too.
    const b = await connect(env, a.token);
    const b1 = await refreshed(env, b);
    await refreshed(env, { refresh: b1.refresh_token, clientId: b.clientId });
    expect(await works(env, (await refreshed(env, b)).access_token)).toBe(true);
    expect((await grantOf(env, b.grantId)).revoked_at).toBeNull();
  });

  it("reuse more than 60 seconds after the new pair was used: the grant is revoked and every token is dead", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const next = await refreshed(env, got);
    await usedAgo(env, await pairOf(env, got.refresh), 61_000);
    await expectError(await refresh(env, got), "invalid_grant");
    expect((await grantOf(env, got.grantId)).revoked_at).not.toBeNull();
    for (const access of [got.access, next.access_token]) expect(await works(env, access)).toBe(false);
    await expectError(await refresh(env, { refresh: next.refresh_token, clientId: got.clientId }), "invalid_grant");
    await expectError(await refresh(env, got), "invalid_grant");

    // The same when the use was the new refresh token's, at this endpoint.
    const b = await connect(env, a.token);
    const b1 = await refreshed(env, b);
    const b2 = await refreshed(env, { refresh: b1.refresh_token, clientId: b.clientId });
    await env.DB.prepare("UPDATE oauth_tokens SET first_used_at = ? WHERE prev_pair = ?").bind(Date.now() - 61_000, await pairOf(env, b.refresh)).run();
    await expectError(await refresh(env, b), "invalid_grant");
    expect((await grantOf(env, b.grantId)).revoked_at).not.toBeNull();
    expect(await works(env, b2.access_token)).toBe(false);
  });

  it("two refreshes at once: both 200, one pair left that works, the grant not revoked", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    for (let round = 0; round < 3; round++) {
      const got = await connect(env, a.token);
      const answers = await Promise.all([refresh(env, got), refresh(env, got)]);
      expect(answers.map((r) => r.status)).toEqual([200, 200]);
      const bodies = await Promise.all(answers.map((r) => json<Tokens>(r)));
      const alive = [];
      for (const b of bodies) if (await works(env, b.access_token)) alive.push(b);
      expect(alive).toHaveLength(1);
      expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
      // The winner of the swap minted a pair the retry then replaced: its access token gone, its refresh token killed.
      const P = await pairOf(env, got.refresh);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE prev_pair = ? AND killed_at IS NULL").bind(P).first("n")).toBe(2);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE prev_pair = ? AND kind = 'refresh' AND killed_at IS NOT NULL").bind(P).first("n")).toBe(1);
      await refreshed(env, { refresh: alive[0].refresh_token, clientId: got.clientId });
    }
  });

  /** The refresh tokens of a grant that a refresh could still swap: unswapped, not killed, unexpired. */
  const usable = (env: Env, grantId: string) =>
    env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh' AND superseded_at IS NULL AND killed_at IS NULL AND expires_at > ?")
      .bind(grantId, Date.now()).first<number>("n");
  const killedAgo = async (env: Env, token: string, ms: number) =>
    env.DB.prepare("UPDATE oauth_tokens SET killed_at = ? WHERE token_hash = ?").bind(Date.now() - ms, await sha256Hex(token)).run();
  const supersededAgo = async (env: Env, token: string, ms: number) =>
    env.DB.prepare("UPDATE oauth_tokens SET superseded_at = ? WHERE token_hash = ?").bind(Date.now() - ms, await sha256Hex(token)).run();
  const countTokens = (env: Env, grantId: string) => env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ?").bind(grantId).first<number>("n");

  it("a stolen refresh token can't take over quietly: the real app's next refresh revokes the connection", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    // The real app swaps R for A1 + R1 and uses A1 at the door.
    const real = await refreshed(env, got);
    await markUsed(env.DB, real.access_token, Date.now());
    // A thief holding a copy of R posts it within 60 seconds of that use: a retry, A2 + R2, and R1 is killed.
    const thief = await refreshed(env, got);
    expect(await works(env, thief.access_token)).toBe(true);
    expect((await findToken(env.DB, real.refresh_token))!.killed_at).not.toBeNull();
    expect(await usable(env, got.grantId)).toBe(1);
    // The real app's next refresh, with R1, more than 60 seconds after the kill: the connection ends, the thief's too.
    await killedAgo(env, real.refresh_token, 61_000);
    await expectError(await refresh(env, { refresh: real.refresh_token, clientId: got.clientId }), "invalid_grant");
    expect((await grantOf(env, got.grantId)).revoked_at).not.toBeNull();
    for (const access of [real.access_token, thief.access_token]) expect(await works(env, access)).toBe(false);
    await expectError(await refresh(env, { refresh: thief.refresh_token, clientId: got.clientId }), "invalid_grant");
  });

  it("a killed refresh token within 60 seconds of its kill: invalid_grant, the connection stays; it is never swapped or retried", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const lost = await refreshed(env, got);
    const retry = await refreshed(env, got);
    const before = await countTokens(env, got.grantId);
    const killedAt = (await findToken(env.DB, lost.refresh_token))!.killed_at;
    await killedAgo(env, lost.refresh_token, 59_000);
    for (let i = 0; i < 3; i++) await expectError(await refresh(env, { refresh: lost.refresh_token, clientId: got.clientId }), "invalid_grant");
    // Not swapped (step 1), not retried (step 3), nothing minted, the connection live.
    expect((await findToken(env.DB, lost.refresh_token))!).toMatchObject({ superseded_at: null, first_used_at: null });
    expect(await countTokens(env, got.grantId)).toBe(before);
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    expect(await works(env, retry.access_token)).toBe(true);
    expect(killedAt).not.toBeNull();
    // The swap's own statements do nothing to a killed token, whatever the route checks first.
    const row = (await findToken(env.DB, lost.refresh_token))!;
    const swap = await swapRefresh(env.DB, lost.refresh_token, row, Date.now());
    expect((await env.DB.batch(swap.statements)).map((r) => r.meta.changes)).toEqual([0, 0, 0]);
    expect(await findToken(env.DB, swap.refresh)).toBeNull();
  });

  it("repeated retries inside the hour each kill the last unused refresh token: one usable refresh token at a time", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const answers = [await refreshed(env, got)];
    expect(await usable(env, got.grantId)).toBe(1);
    for (let i = 0; i < 4; i++) {
      answers.push(await refreshed(env, got));
      expect(await usable(env, got.grantId)).toBe(1);
      for (const earlier of answers.slice(0, -1)) expect((await findToken(env.DB, earlier.refresh_token))!.killed_at).not.toBeNull();
      expect((await findToken(env.DB, answers[answers.length - 1].refresh_token))!.killed_at).toBeNull();
    }
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    await refreshed(env, { refresh: answers[answers.length - 1].refresh_token, clientId: got.clientId });
  });

  it("a retry more than an hour after the swap, successor never used: invalid_grant, nothing minted, the connection stays", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const next = await refreshed(env, got);
    await supersededAgo(env, got.refresh, 3_600_001);
    const before = await countTokens(env, got.grantId);
    await expectError(await refresh(env, got), "invalid_grant");
    expect(await countTokens(env, got.grantId)).toBe(before);
    expect((await findToken(env.DB, next.refresh_token))!.killed_at).toBeNull();
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    expect(await works(env, next.access_token)).toBe(true);
    await refreshed(env, { refresh: next.refresh_token, clientId: got.clientId });
  });

  it("a retry more than an hour after the swap, successor used (however recently): the connection is revoked", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const next = await refreshed(env, got);
    await markUsed(env.DB, next.access_token, Date.now());
    await supersededAgo(env, got.refresh, 3_600_001);
    await expectError(await refresh(env, got), "invalid_grant");
    expect((await grantOf(env, got.grantId)).revoked_at).not.toBeNull();
    expect(await works(env, next.access_token)).toBe(false);
  });

  it("limits refreshes to 30 an hour per connection: 429 with Retry-After, nothing changed, the token still good after", async () => {
    expect(TOKEN_LIMITS.perGrantRefresh).toBe(30);
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const other = await connect(env, a.token);
    const now = Date.now();
    for (let i = 0; i < TOKEN_LIMITS.perGrantRefresh; i++) await bump(env.DB, `ot:grant:${got.grantId}`, now);
    const before = await countTokens(env, got.grantId);
    const res = await refresh(env, got);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await json(res)).toEqual({ error: "rate_limited" });
    expect((await findToken(env.DB, got.refresh))!).toMatchObject({ superseded_at: null, first_used_at: null });
    expect(await countTokens(env, got.grantId)).toBe(before);
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    // Another connection is counted on its own; a refresh token that isn't found counts toward nobody.
    await refreshed(env, other);
    await expectError(await refresh(env, { refresh: "ort_unknown", clientId: got.clientId }), "invalid_grant");
    // The next hour (the counter cleared), the same token works.
    await env.DB.prepare("DELETE FROM mcp_counters WHERE bucket = ?").bind(`h:ot:grant:${got.grantId}`).run();
    await refreshed(env, got);
  });

  it("a chain of rotations: each pair works; reusing one from the middle long after revokes the lot", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const chain = [got.refresh];
    let last = got.access;
    for (let i = 0; i < 4; i++) {
      const b = await refreshed(env, { refresh: chain[chain.length - 1], clientId: got.clientId });
      expect(await works(env, b.access_token)).toBe(true);
      expect(chain).not.toContain(b.refresh_token);
      chain.push(b.refresh_token);
      last = b.access_token;
    }
    const pairs = await Promise.all(chain.map((t) => pairOf(env, t)));
    expect(new Set(pairs).size).toBe(chain.length);
    for (let i = 1; i < chain.length; i++) expect((await findToken(env.DB, chain[i]))!.prev_pair).toBe(pairs[i - 1]);
    await env.DB.prepare("UPDATE oauth_tokens SET first_used_at = ? WHERE grant_id = ? AND first_used_at IS NOT NULL").bind(Date.now() - 61_000, got.grantId).run();
    await expectError(await refresh(env, { refresh: chain[2], clientId: got.clientId }), "invalid_grant");
    expect((await grantOf(env, got.grantId)).revoked_at).not.toBeNull();
    expect(await works(env, last)).toBe(false);
  });

  it("no issued string is stored in any oauth_* row after rotations, a retry and Google's refresh", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const one = await refreshed(env, got);
    const retry = await refreshed(env, got);
    const g = await connectTo(env, a.token, GOOGLE);
    const gb = await refreshed(env, g);
    const secrets = [got.access, got.refresh, one.access_token, one.refresh_token, retry.access_token, retry.refresh_token, g.access, g.refresh, gb.access_token];
    for (const s of [...secrets]) secrets.push(s.slice(4));
    for (const table of ["oauth_clients", "oauth_requests", "oauth_grants", "oauth_codes", "oauth_tokens"]) {
      const dump = JSON.stringify((await env.DB.prepare(`SELECT * FROM ${table}`).all()).results);
      for (const s of secrets) expect(dump.includes(s), `${table} holds an issued string`).toBe(false);
    }
  });

  describe("Google's rule", () => {
    it("the same refresh token comes back, its expiry pushed out, with a new access token; the old one lives out its hour", async () => {
      const env = billingEnv();
      const a = await hostedAccount(env);
      const got = await connectTo(env, a.token, GOOGLE);
      const row = (await findToken(env.DB, got.refresh))!;
      await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ? AND kind = 'refresh'").bind(Date.now() + DAY, got.grantId).run();
      const before = Date.now();
      const res = await refresh(env, got);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await json<Tokens>(res);
      expect(body).toMatchObject({ refresh_token: got.refresh, token_type: "Bearer", expires_in: 3600, scope: "calendar" });
      expect(body.access_token).toMatch(/^oat_/);
      expect(body.access_token).not.toBe(got.access);
      expect(await works(env, body.access_token)).toBe(true);
      expect(await works(env, got.access)).toBe(true);
      const after = (await findToken(env.DB, got.refresh))!;
      expect(after.superseded_at).toBeNull();
      expect(after.expires_at).toBeGreaterThanOrEqual(before + 60 * DAY);
      // The new access token belongs to the refresh token's pair; nothing new for the refresh token.
      expect((await findToken(env.DB, body.access_token))!).toMatchObject({ pair: row.pair, prev_pair: null, kind: "access" });
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh'").bind(got.grantId).first("n")).toBe(1);
      // Again and again: the same string, never a revoke.
      for (let i = 0; i < 3; i++) expect((await refreshed(env, got)).refresh_token).toBe(got.refresh);
      expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    });

    it("covers Google's three hosts exactly", async () => {
      const env = billingEnv();
      const a = await hostedAccount(env);
      for (const host of ["oauth-redirect.googleusercontent.com", "oauth-redirect-sandbox.googleusercontent.com", "oauth-redirect-test.googleusercontent.com"]) {
        const got = await connectTo(env, a.token, `https://${host}/r/p`);
        expect((await refreshed(env, got)).refresh_token, host).toBe(got.refresh);
      }
    });

    it("a host that only ends like Google's, or has a port, gets the normal swap", async () => {
      const env = billingEnv();
      const a = await hostedAccount(env);
      for (const redirect of [
        "https://evil.oauth-redirect.googleusercontent.com/r/p",
        "https://xoauth-redirect.googleusercontent.com/r/p",
        "https://googleusercontent.com/r/p",
        "https://x.googleusercontent.com/r/p",
        "https://oauth-redirect.googleusercontent.com.evil.example/r/p",
        "https://oauth-redirect.googleusercontent.com:8443/r/p",
      ]) {
        const got = await connectTo(env, a.token, redirect);
        expect((await refreshed(env, got)).refresh_token, redirect).not.toBe(got.refresh);
      }
    });

    it("an expired Google refresh token, another client, a revoked grant and a removed sign-in are invalid_grant", async () => {
      const env = billingEnv();
      const a = await hostedAccount(env);
      const got = await connectTo(env, a.token, GOOGLE);
      await expectError(await refresh(env, got, { client_id: "oc_nope" }), "invalid_grant");
      await expectError(await refresh(env, got, { scope: "bookings" }), "invalid_scope");
      await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ? AND kind = 'refresh'").bind(Date.now() - 1, got.grantId).run();
      await expectError(await refresh(env, got), "invalid_grant");
      expect((await findToken(env.DB, got.refresh))!.expires_at).toBeLessThan(Date.now());

      const revoked = await connectTo(env, a.token, GOOGLE);
      await exchange(env, { token: revoked.refresh }, { path: "/oauth/revoke" });
      await expectError(await refresh(env, revoked), "invalid_grant");

      const b = await hostedAccount(env);
      const gone = await connectTo(env, b.token, GOOGLE);
      await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(b.userId).run();
      await expectError(await refresh(env, gone), "invalid_grant");
      expect((await grantOf(env, gone.grantId)).revoked_at).not.toBeNull();
    });
  });
});

describe("POST /oauth/revoke", () => {
  const revoke = (env: Env, fields: Record<string, string | undefined> | string) => exchange(env, fields, { path: "/oauth/revoke" });
  const expectEmpty200 = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.text()).toBe("");
  };

  it("an access token or a refresh token revokes its grant; both tokens stop working", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    for (const which of ["access", "refresh"] as const) {
      const got = await connect(env, a.token);
      await expectEmpty200(await revoke(env, { token: got[which], token_type_hint: which === "access" ? "refresh_token" : "access_token" }));
      expect((await grantOf(env, got.grantId)).revoked_at).not.toBeNull();
      expect(await accessGrant(env.DB, got.access, Date.now())).toBeNull();
    }
  });

  it("an unknown, already revoked, malformed or missing token: 200 with nothing said", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    await expectEmpty200(await revoke(env, { token: "oat_unknown" }));
    await expectEmpty200(await revoke(env, { token: "" }));
    await expectEmpty200(await revoke(env, {}));
    await expectEmpty200(await revoke(env, { token: "x".repeat(5000) }));
    await expectEmpty200(await revoke(env, JSON.stringify({ token: got.access })));
    // The JSON above was not read as a form: the grant is still live.
    expect((await grantOf(env, got.grantId)).revoked_at).toBeNull();
    await expectEmpty200(await revoke(env, { token: got.access }));
    const revokedAt = (await grantOf(env, got.grantId)).revoked_at;
    await expectEmpty200(await revoke(env, { token: got.refresh }));
    // Revoking again changes nothing.
    expect((await grantOf(env, got.grantId)).revoked_at).toBe(revokedAt);
  });

  it("needs no client sign-in and doesn't touch other grants", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const one = await connect(env, a.token);
    const two = await connect(env, a.token);
    await expectEmpty200(await revoke(env, { token: one.access }));
    expect((await grantOf(env, two.grantId)).revoked_at).toBeNull();
    expect(await accessGrant(env.DB, two.access, Date.now())).not.toBeNull();
  });
});

describe("accessGrant and markUsed", () => {
  it("accessGrant: the live grant of an unexpired access token; null when expired, revoked, a refresh token or unknown", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const now = Date.now();
    expect(await accessGrant(env.DB, got.access, now)).toMatchObject({ id: got.grantId, user_id: a.userId, token_first_used_at: null });
    await markUsed(env.DB, got.access, 1000);
    expect(await accessGrant(env.DB, got.access, now)).toMatchObject({ id: got.grantId, token_first_used_at: 1000 });
    expect(await accessGrant(env.DB, got.refresh, now)).toBeNull();
    expect(await accessGrant(env.DB, "oat_unknown", now)).toBeNull();
    expect(await accessGrant(env.DB, "", now)).toBeNull();
    // Expired: by the clock passed in, and by a back-dated row.
    expect(await accessGrant(env.DB, got.access, now + 3_600_000 + 1)).toBeNull();
    const hash = (await env.DB.prepare("SELECT token_hash FROM oauth_tokens WHERE grant_id = ? AND kind = 'access'").bind(got.grantId).first<{ token_hash: string }>())!.token_hash;
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE token_hash = ?").bind(now - 1, hash).run();
    expect(await accessGrant(env.DB, got.access, now)).toBeNull();

    const live = await connect(env, a.token);
    await env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ?").bind(now, live.grantId).run();
    expect(await accessGrant(env.DB, live.access, Date.now())).toBeNull();
  });

  it("markUsed sets first_used_at once", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    const firstUsed = () => env.DB.prepare("SELECT first_used_at FROM oauth_tokens WHERE grant_id = ? AND kind = 'access'").bind(got.grantId).first("first_used_at");
    expect(await firstUsed()).toBeNull();
    await markUsed(env.DB, got.access, 1000);
    expect(await firstUsed()).toBe(1000);
    await markUsed(env.DB, got.access, 2000);
    expect(await firstUsed()).toBe(1000);
  });
});
