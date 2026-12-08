import { describe, expect, it } from "vitest";
import { ipKey } from "../src/worker/accounts/attempts";
import { app } from "../src/worker/index";
import { bump } from "../src/worker/mcp/limits";
import { findGrant } from "../src/worker/oauth/store";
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
    expect(await accessGrant(env.DB, got.access, Date.now())).toMatchObject({ id: got.grantId, app_id: "app_standalone", user_id: "owner" });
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

  it("refuses a malformed or wrong PKCE verifier with invalid_grant; the code is then used up", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const other = "another-verifier-0123456789-0123456789-01234567";
    expect(await challenge(other)).not.toBe(await challenge());
    for (const verifier of ["short", "a".repeat(42), "a".repeat(129), `${VERIFIER.slice(0, 44)}+/=`, `${VERIFIER} `, other]) {
      const { good, grantId } = await codeFor(env, a.token);
      await expectError(await exchange(env, { ...good, code_verifier: verifier }), "invalid_grant");
      // The right verifier now is a second use of the code: refused, and the grant made from it is revoked.
      await expectError(await exchange(env, good), "invalid_grant");
      expect((await grantOf(env, grantId)).revoked_at).not.toBeNull();
    }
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

  it("a wrong client_id, redirect_uri or resource is invalid_grant, and the code stays used", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const otherClient = await registerClient({}, { env });
    for (const wrong of [
      { client_id: otherClient.clientId },
      { client_id: `${otherClient.clientId}x` },
      { redirect_uri: "https://app.example/callback2" },
      { redirect_uri: "https://app.example/callback/" },
      { resource: `${BOOK}/mcp/` },
      { resource: "https://opensourcecalendar.com/mcp" },
      { resource: "https://book.other.test/mcp" },
    ]) {
      const { good } = await codeFor(env, a.token);
      await expectError(await exchange(env, { ...good, ...wrong }), "invalid_grant");
      await expectError(await exchange(env, good), "invalid_grant");
    }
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

  it("refresh_token and any other grant type are unsupported_grant_type for now", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const got = await connect(env, a.token);
    await expectError(await exchange(env, { grant_type: "refresh_token", refresh_token: got.refresh, client_id: got.clientId }), "unsupported_grant_type");
    for (const grant_type of ["client_credentials", "password", "implicit", "AUTHORIZATION_CODE"]) {
      await expectError(await exchange(env, { grant_type }), "unsupported_grant_type");
    }
  });

  it("limits one address to 600 an hour, with Retry-After, and leaves other addresses alone", async () => {
    const env = billingEnv();
    const ip = randomIp();
    const now = Date.now();
    for (let i = 0; i < TOKEN_LIMITS.perAddress; i++) await bump(env.DB, `ot:ip:${await ipKey(env, ip)}`, now);
    const res = await exchange(env, { grant_type: "authorization_code" }, { ip });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await json(res)).toEqual({ error: "rate_limited" });
    // Revoke shares the address's count.
    expect((await exchange(env, { token: "x" }, { ip, path: "/oauth/revoke" })).status).toBe(429);
    await expectError(await exchange(env, { grant_type: "authorization_code" }), "invalid_request");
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
    expect(await accessGrant(env.DB, got.access, now)).toMatchObject({ id: got.grantId, user_id: a.userId });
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
