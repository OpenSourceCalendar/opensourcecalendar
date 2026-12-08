import { describe, expect, it } from "vitest";
import { app } from "../src/worker/index";
import { testEnv, uniq } from "./helpers";
import { billingEnv } from "./stripe-fake";

// billingEnv: PUBLIC_URL = https://book.example.test and hosted sign-up on. The website host is SITE_ORIGIN.
const BOOK = "https://book.example.test";
const SITE = "https://opensourcecalendar.com";
const OTHER = "https://book.other.test";
const PR = "/.well-known/oauth-protected-resource";
const AS = "/.well-known/oauth-authorization-server";

type Env = typeof testEnv;
const get = (env: Env, url: string) => app.request(url, {}, env);
const door = (env: Env, url: string, headers: Record<string, string> = {}) =>
  app.request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "CF-Connecting-IP": `198.51.100.${uniq()}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  }, env);

async function json404(res: Response) {
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(await res.json()).toEqual({ error: "not_found" });
}

describe("OAuth discovery", () => {
  it("the protected-resource document names this host's own /mcp and the sign-in server, on both paths", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    for (const [host, path] of [[BOOK, PR], [BOOK, `${PR}/mcp`], [SITE, PR], [SITE, `${PR}/mcp`]]) {
      const res = await get(env, host + path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toEqual({
        resource: `${host}/mcp`,
        authorization_servers: [BOOK],
        scopes_supported: ["bookings", "calendar"],
        bearer_methods_supported: ["header"],
      });
    }
  });

  it("the authorization-server document is the same on both hosts, every address absolute and on the issuer", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    const book = await (await get(env, BOOK + AS)).json<Record<string, unknown>>();
    const site = await get(env, SITE + AS);
    expect(site.status).toBe(200);
    expect(site.headers.get("access-control-allow-origin")).toBe("*");
    expect(await site.json()).toEqual(book);
    expect(book).toEqual({
      issuer: BOOK,
      authorization_endpoint: `${BOOK}/oauth/authorize`,
      token_endpoint: `${BOOK}/oauth/token`,
      registration_endpoint: `${BOOK}/oauth/register`,
      revocation_endpoint: `${BOOK}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["bookings", "calendar"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("the website host is not a resource host while the website is off", async () => {
    const env = billingEnv();
    for (const path of [PR, `${PR}/mcp`, AS]) await json404(await get(env, SITE + path));
    expect((await get(env, BOOK + AS)).status).toBe(200);
  });

  it("an unknown host gets a JSON 404 for discovery", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    for (const path of [PR, `${PR}/mcp`, AS]) await json404(await get(env, OTHER + path));
  });

  it("OAuth off (no sign-up, no owner password): discovery is a JSON 404 everywhere", async () => {
    const env = { ...testEnv, OWNER_PASSWORD: undefined } as Env;
    for (const host of [BOOK, OTHER]) for (const path of [PR, `${PR}/mcp`, AS]) await json404(await get(env, host + path));
  });

  it("self-hosted with no PUBLIC_URL: the request's own host is the resource and the issuer", async () => {
    for (const host of [BOOK, OTHER]) {
      const pr = await (await get(testEnv, host + `${PR}/mcp`)).json<Record<string, unknown>>();
      expect(pr).toMatchObject({ resource: `${host}/mcp`, authorization_servers: [host] });
      const as = await (await get(testEnv, host + AS)).json<Record<string, unknown>>();
      expect(as).toMatchObject({ issuer: host, token_endpoint: `${host}/oauth/token` });
    }
  });

  it("any other /.well-known/ address is a JSON 404, never the app's page", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server/mcp", "/.well-known/x/y", "/.well-known/"]) {
      await json404(await get(env, BOOK + path));
    }
    await json404(await app.request(`${BOOK}${AS}`, { method: "POST" }, env));
  });

  it("the stores' domain files answer their setting as plain text, and 404 when unset", async () => {
    const files = ["/.well-known/openai-apps-challenge", "/.well-known/google-connected-apps"];
    for (const path of files) await json404(await get(billingEnv(), BOOK + path));
    const env = billingEnv({ OPENAI_APPS_CHALLENGE: "openai-token-123", GOOGLE_CONNECTED_APPS: "google-token-456" });
    for (const [path, value] of [[files[0], "openai-token-123"], [files[1], "google-token-456"]]) {
      const res = await get(env, BOOK + path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/plain");
      expect(await res.text()).toBe(value);
    }
  });

  it("answers a browser's preflight on discovery, register, token and revoke", async () => {
    const env = billingEnv();
    for (const path of [AS, `${PR}/mcp`, "/oauth/register", "/oauth/token", "/oauth/revoke"]) {
      const res = await app.request(BOOK + path, { method: "OPTIONS", headers: { Origin: "https://inspector.example", "Access-Control-Request-Method": "POST" } }, env);
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toContain("POST");
      expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
    }
  });
});

describe("the key door's 401", () => {
  const meta = (host: string) => `Bearer resource_metadata="${host}/.well-known/oauth-protected-resource/mcp"`;

  it("points at the discovery document on a resource host, readable by a browser", async () => {
    const env = billingEnv({ MARKETING_SITE: "on" });
    for (const host of [BOOK, SITE]) {
      for (const headers of [{}, { Authorization: "Bearer cal_bad" }, { Authorization: "Bearer " }] as Record<string, string>[]) {
        const res = await door(env, `${host}/mcp`, headers);
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe(meta(host));
        expect(res.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("www-authenticate");
      }
    }
  });

  it("is bare on an unknown host, and with OAuth off", async () => {
    const res = await door(billingEnv({ MARKETING_SITE: "on" }), `${OTHER}/mcp`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
    const off = await door({ ...testEnv, OWNER_PASSWORD: undefined } as Env, `${BOOK}/mcp`, { Authorization: "Bearer cal_bad" });
    expect(off.status).toBe(401);
    expect(off.headers.get("www-authenticate")).toBeNull();
  });

  it("self-hosted with no PUBLIC_URL: carries the header on the request's own host", async () => {
    const res = await door(testEnv, `${OTHER}/mcp`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(meta(OTHER));
  });
});
