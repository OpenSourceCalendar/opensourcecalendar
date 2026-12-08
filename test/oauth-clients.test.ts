import { describe, expect, it } from "vitest";
import { ipKey } from "../src/worker/accounts/attempts";
import { app } from "../src/worker/index";
import { loopback, redirectHost, redirectMatches, validRedirect } from "../src/worker/oauth/redirects";
import { getClient } from "../src/worker/oauth/store";
import { REGISTER_LIMITS } from "../src/worker/routes/oauth";
import type { Bindings } from "../src/worker/types";
import { testEnv } from "./helpers";
import { REDIRECT, randomIp, register, registerClient } from "./oauth-helpers";

const HOUR = 3_600_000;
const db = () => testEnv.DB;

describe("validRedirect", () => {
  it("takes https on any host, and http only on a loopback host", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://oauth-redirect.googleusercontent.com/r/abc",
      "https://app.example:8443/cb?x=1&y=2",
      "https://203.0.113.5/cb",
      "http://localhost:6274/oauth/callback",
      "http://localhost/callback",
      "http://127.0.0.1:33418/",
      "http://[::1]:5000/cb",
    ]) expect(validRedirect(uri), uri).toBe(true);
  });

  it("refuses other schemes, http off loopback, fragments, user info, odd spellings and long ones", () => {
    for (const uri of [
      "javascript:alert(1)",
      "data:text/html,hi",
      "vbscript:x",
      "file:///etc/passwd",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
      "com.example.app:/cb",
      "ftp://app.example/cb",
      "ws://localhost/cb",
      "http://app.example/cb",
      "http://localhost.evil.example/cb",
      "http://127.0.0.2/cb",
      "http://0.0.0.0/cb",
      "https://app.example/cb#frag",
      "https://app.example/cb#",
      "https://user:pass@app.example/cb",
      "https://user@app.example/cb",
      "https://@app.example/cb",
      "http://localhost@evil.example/cb",
      // Spellings a browser reads differently from the plain string: only the parser's own form is taken.
      "https://APP.example/cb",
      "HTTPS://app.example/cb",
      "https://app.example",
      "https://app.example:443/cb",
      "http://127.1/cb",
      "http://0x7f.0.0.1/cb",
      "http://[0:0:0:0:0:0:0:1]/cb",
      "http://localhost\\@evil.example/cb",
      "https://app.example/a b",
      " https://app.example/cb",
      "https://app.example/cb\n",
      "https://app.example/\tcb",
      "https://exämple.example/cb",
      "https:/app.example/cb",
      "https:app.example/cb",
      "//app.example/cb",
      "/cb",
      "",
      `https://app.example/${"a".repeat(2000)}`,
    ]) expect(validRedirect(uri), JSON.stringify(uri)).toBe(false);
    for (const value of [undefined, null, 5, {}, ["https://app.example/cb"]]) expect(validRedirect(value)).toBe(false);
  });

  it("allows exactly 2000 characters", () => {
    const base = "https://app.example/";
    expect(validRedirect(base + "a".repeat(2000 - base.length))).toBe(true);
    expect(validRedirect(base + "a".repeat(2001 - base.length))).toBe(false);
  });
});

describe("loopback and redirectHost", () => {
  it("loopback is http on localhost, 127.0.0.1 or [::1] only", () => {
    expect(loopback("http://localhost:1234/cb")).toBe(true);
    expect(loopback("http://127.0.0.1/cb")).toBe(true);
    expect(loopback("http://[::1]:9/cb")).toBe(true);
    expect(loopback("https://localhost/cb")).toBe(false);
    expect(loopback("https://app.example/cb")).toBe(false);
    expect(loopback("http://app.example/cb")).toBe(false);
    expect(loopback("not a url")).toBe(false);
  });

  it("redirectHost is the host (with a non-default port), or null for a bad address", () => {
    expect(redirectHost("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai");
    expect(redirectHost("https://oauth-redirect.googleusercontent.com/r/x")).toBe("oauth-redirect.googleusercontent.com");
    expect(redirectHost("https://app.example:8443/cb")).toBe("app.example:8443");
    expect(redirectHost("http://localhost:5555/cb")).toBe("localhost:5555");
    expect(redirectHost("javascript:alert(1)")).toBeNull();
    expect(redirectHost("https://evil.example/cb#x")).toBeNull();
  });
});

describe("redirectMatches", () => {
  it("matches a registered https address exactly and nothing near it", () => {
    const reg = ["https://app.example/cb", "https://other.example/x?y=1"];
    expect(redirectMatches(reg, "https://app.example/cb")).toBe(true);
    expect(redirectMatches(reg, "https://other.example/x?y=1")).toBe(true);
    for (const given of [
      "https://app.example/cb/", "https://app.example/cb?x=1", "https://app.example/c", "https://app.example:8443/cb",
      "https://app.example.evil.example/cb", "http://app.example/cb", "https://other.example/x?y=2", "https://other.example/x",
      "https://app.example/CB", "https://app.example/cb#x", "https://app.example/%63b",
    ]) expect(redirectMatches(reg, given), given).toBe(false);
  });

  it("matches a registered loopback address on any port, with scheme, host, path and query equal", () => {
    const reg = ["http://localhost/callback", "http://127.0.0.1:3000/cb?a=1", "http://[::1]/x"];
    for (const given of [
      "http://localhost/callback", "http://localhost:54321/callback", "http://localhost:1/callback",
      "http://127.0.0.1:3000/cb?a=1", "http://127.0.0.1:9999/cb?a=1", "http://127.0.0.1/cb?a=1",
      "http://[::1]:8080/x",
    ]) expect(redirectMatches(reg, given), given).toBe(true);
    for (const given of [
      "http://localhost:54321/callback/", "http://localhost:54321/other", "http://localhost:54321/callback?x=1",
      "http://127.0.0.1:54321/callback", "http://[::1]:54321/callback", // another loopback host is another address
      "http://127.0.0.1:9999/cb", "http://127.0.0.1:9999/cb?a=2",
      "https://localhost:54321/callback", "http://localhost:54321/callback#x",
      "http://localhost:54321/x", "http://evil.example:54321/callback",
    ]) expect(redirectMatches(reg, given), given).toBe(false);
  });

  it("gives no port freedom to a client that registered no loopback address", () => {
    const reg = ["https://app.example/callback"];
    expect(redirectMatches(reg, "http://localhost:54321/callback")).toBe(false);
    expect(redirectMatches(reg, "http://localhost/callback")).toBe(false);
  });

  it("gives no port freedom on https, even to localhost", () => {
    expect(redirectMatches(["https://localhost:8443/cb"], "https://localhost:8443/cb")).toBe(true);
    expect(redirectMatches(["https://localhost:8443/cb"], "https://localhost:9443/cb")).toBe(false);
  });

  it("refuses an invalid given address even when the same string was somehow registered", () => {
    expect(redirectMatches(["javascript:alert(1)"], "javascript:alert(1)")).toBe(false);
    expect(redirectMatches(["https://app.example/cb#x"], "https://app.example/cb#x")).toBe(false);
    expect(redirectMatches([], "https://app.example/cb")).toBe(false);
  });
});

describe("POST /oauth/register", () => {
  it("registers a public client: 201, the RFC 7591 answer, no secret, no-store, open CORS", async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback"] });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = await res.json<Record<string, unknown>>();
    expect(body.client_id).toMatch(/^oc_[a-z0-9]{20}$/);
    expect(body.client_id_issued_at).toBeGreaterThanOrEqual(before);
    expect(body.client_id_issued_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(body).toEqual({
      client_id: body.client_id,
      client_id_issued_at: body.client_id_issued_at,
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  });

  it("stores the client so getClient reads it back", async () => {
    const { clientId } = await registerClient({ client_name: "Inspector", redirect_uris: ["http://localhost:6274/oauth/callback", REDIRECT] });
    const row = await getClient(db(), clientId);
    expect(row).toMatchObject({
      id: clientId, kind: "dcr", name: "Inspector", redirect_uris: ["http://localhost:6274/oauth/callback", REDIRECT],
      last_used_at: null, fetched_at: null, failed_at: null,
    });
    expect(Math.abs(row!.created_at - Date.now())).toBeLessThan(60_000);
  });

  it("gives every client its own id", async () => {
    const a = await registerClient();
    const b = await registerClient();
    expect(a.clientId).not.toBe(b.clientId);
  });

  it("answers `none` and no secret whatever auth method, grants or response types were asked for", async () => {
    for (const method of ["client_secret_basic", "client_secret_post", "private_key_jwt", "none"]) {
      const res = await register({
        redirect_uris: [REDIRECT], token_endpoint_auth_method: method,
        grant_types: ["client_credentials", "implicit"], response_types: ["token"],
        client_secret: "mine", client_secret_expires_at: 0,
      });
      expect(res.status).toBe(201);
      const body = await res.json<Record<string, unknown>>();
      expect(body.token_endpoint_auth_method).toBe("none");
      expect(body.grant_types).toEqual(["authorization_code", "refresh_token"]);
      expect(body.response_types).toEqual(["code"]);
      expect(body).not.toHaveProperty("client_secret");
      expect(body).not.toHaveProperty("client_secret_expires_at");
    }
  });

  it("does not echo or keep other metadata (no logo is fetched or shown)", async () => {
    const res = await register({ redirect_uris: [REDIRECT], logo_uri: "https://evil.example/logo.png", client_uri: "https://evil.example", scope: "calendar", software_id: "x" });
    const body = await res.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual(["client_id", "client_id_issued_at", "client_name", "grant_types", "redirect_uris", "response_types", "token_endpoint_auth_method"]);
  });

  it("cleans the name: control characters, invisible marks and angle brackets out, trimmed, 80 characters", async () => {
    const cases: [unknown, string][] = [
      ["  My\u0000 App\n\t2  ", "My App 2"],
      ["<script>alert(1)</script>", "scriptalert(1)/script"],
      ["Good‮gnp.exe", "Goodgnp.exe"],
      ["Zero​width﻿", "Zerowidth"],
      ["Line break", "Line break"],
      ["x".repeat(200), "x".repeat(80)],
      ["😀".repeat(100), "😀".repeat(80)],
      ["   ", ""],
      ["<>", ""],
    ];
    for (const [name, want] of cases) {
      const { clientId, body } = await registerClient({ client_name: name as string });
      expect(body.client_name, JSON.stringify(name)).toBe(want);
      expect((await getClient(db(), clientId))!.name).toBe(want);
    }
    const res = await register({ redirect_uris: [REDIRECT] });
    expect(res.status).toBe(201);
    expect((await res.json<Record<string, unknown>>()).client_name).toBe("");
  });

  it("refuses a name that is not a string", async () => {
    for (const client_name of [5, null, ["a"], { a: 1 }]) {
      const res = await register({ redirect_uris: [REDIRECT], client_name });
      expect(res.status).toBe(400);
      expect((await res.json<Record<string, unknown>>()).error).toBe("invalid_client_metadata");
    }
  });

  it("refuses bad redirect addresses with invalid_redirect_uri and stores nothing", async () => {
    const before = (await db().prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>())!.n;
    for (const redirect_uris of [
      undefined, null, "https://app.example/cb", [], Array.from({ length: 11 }, (_, i) => `https://app.example/cb${i}`),
      ["javascript:alert(1)"], ["data:text/html,hi"], ["cursor://x/cb"], ["http://app.example/cb"], ["https://app.example/cb#x"],
      ["https://user@app.example/cb"], [REDIRECT, "https://app.example/cb#x"], [5], [null], [`https://app.example/${"a".repeat(2000)}`],
    ]) {
      const res = await register({ client_name: "x", redirect_uris });
      expect(res.status, JSON.stringify(redirect_uris)).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.json<Record<string, unknown>>();
      expect(body.error).toBe("invalid_redirect_uri");
      expect(typeof body.error_description).toBe("string");
    }
    expect((await db().prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>())!.n).toBe(before);
  });

  it("takes exactly 10 redirect addresses", async () => {
    const res = await register({ redirect_uris: Array.from({ length: 10 }, (_, i) => `https://app.example/cb${i}`) });
    expect(res.status).toBe(201);
  });

  it("refuses a body that is not a JSON object", async () => {
    for (const body of ["", "not json", "[]", "null", "5", '"x"', `[{"redirect_uris":["${REDIRECT}"]}]`]) {
      const res = await register(body);
      expect(res.status, body).toBe(400);
      expect((await res.json<Record<string, unknown>>()).error).toBe("invalid_client_metadata");
    }
  });

  it("refuses a body over 8 KB, by its length header or by what it sends", async () => {
    const big = JSON.stringify({ redirect_uris: [REDIRECT], client_name: "x", pad: "a".repeat(8200) });
    const res = await register(big);
    expect(res.status).toBe(400);
    expect((await res.json<Record<string, unknown>>()).error).toBe("invalid_client_metadata");

    // No Content-Length to go by (a stream): counted while reading.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode(i ? " ".repeat(1000) : '{"redirect_uris":["https://app.example/callback"]'));
        c.enqueue(new TextEncoder().encode("}"));
        c.close();
      },
    });
    const streamed = await app.request("/oauth/register", {
      method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": randomIp() }, body: stream, duplex: "half",
    } as RequestInit, testEnv);
    expect(streamed.status).toBe(400);

    // Just under the cap is fine.
    const ok = JSON.stringify({ redirect_uris: [REDIRECT], pad: "" });
    const fits = ok.replace('"pad":""', `"pad":"${"a".repeat(8192 - ok.length)}"`);
    expect(fits.length).toBe(8192);
    expect((await register(fits)).status).toBe(201);
  });

  it("is a JSON 404 when OAuth is off", async () => {
    const env = { ...testEnv, OWNER_PASSWORD: undefined } as Bindings;
    const res = await register({ redirect_uris: [REDIRECT] }, { env });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("answers a browser's preflight", async () => {
    const res = await app.request("/oauth/register", { method: "OPTIONS", headers: { Origin: "https://inspector.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } }, testEnv);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(res.headers.get("access-control-allow-headers")).toContain("content-type");
  });

  it("limits one address to 60 an hour, counting refused tries too, and leaves other addresses alone", async () => {
    const ip = randomIp();
    // A refused try counts: it costs the same work.
    expect((await register({ redirect_uris: [] }, { ip })).status).toBe(400);
    for (let i = 1; i < REGISTER_LIMITS.perAddress; i++) expect((await register({ redirect_uris: [REDIRECT] }, { ip })).status).toBe(201);
    const before = (await db().prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>())!.n;
    const res = await register({ redirect_uris: [REDIRECT] }, { ip });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect((await db().prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>())!.n).toBe(before);
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
  });

  it("closes for everyone past 2,000 an hour in all", async () => {
    const slot = Math.floor(Date.now() / HOUR);
    await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES ('h:or:all', ?, ?) ON CONFLICT (bucket, hour) DO UPDATE SET n = excluded.n")
      .bind(slot, REGISTER_LIMITS.everywhere).run();
    try {
      const res = await register({ redirect_uris: [REDIRECT] });
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "rate_limited" });
    } finally {
      await db().prepare("DELETE FROM mcp_counters WHERE bucket = 'h:or:all'").run();
    }
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
  });

  it("an address already over its own limit does not use up the global count", async () => {
    const ip = randomIp();
    const slot = Math.floor(Date.now() / HOUR);
    await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:or:ip:${await ipKey(testEnv, ip)}`, slot, REGISTER_LIMITS.perAddress).run();
    const all = async () => (await db().prepare("SELECT n FROM mcp_counters WHERE bucket = 'h:or:all' AND hour = ?").bind(slot).first<{ n: number }>())?.n ?? 0;
    const before = await all();
    expect((await register({ redirect_uris: [REDIRECT] }, { ip })).status).toBe(429);
    expect(await all()).toBe(before);
  });
});
