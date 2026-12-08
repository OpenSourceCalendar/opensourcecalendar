import { afterEach, describe, expect, it, vi } from "vitest";
import { ipKey } from "../src/worker/accounts/attempts";
import { app } from "../src/worker/index";
import { CIMD_LIMITS, cleanName, findClient } from "../src/worker/oauth/clients";
import { loopback, redirectHost, redirectMatches, validRedirect } from "../src/worker/oauth/redirects";
import { getClient } from "../src/worker/oauth/store";
import { REGISTER_LIMITS } from "../src/worker/routes/oauth";
import type { Bindings } from "../src/worker/types";
import { testEnv, uniq } from "./helpers";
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

  it("refuses a query that already names a parameter the answer adds (code, state, error, error_description, iss)", () => {
    for (const uri of [
      "https://app.example/cb?code=1",
      "https://app.example/cb?state=x",
      "https://app.example/cb?error=x",
      "https://app.example/cb?error_description=x",
      "https://app.example/cb?iss=https://evil.example",
      "https://app.example/cb?a=1&code=2",
      "https://app.example/cb?code",
      "https://app.example/cb?code=",
      "https://app.example/cb?c%6Fde=1",
      "http://localhost:5000/cb?state=1",
    ]) expect(validRedirect(uri), uri).toBe(false);
    for (const uri of [
      "https://app.example/cb?codex=1",
      "https://app.example/cb?x=code",
      "https://app.example/cb?CODE=1",
      "https://app.example/cb?keep=1",
      "https://app.example/cb?",
    ]) expect(validRedirect(uri), uri).toBe(true);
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

  it("cleanName also drops lone surrogates, invisible fillers, and combining marks past 2 in a row", () => {
    const cases: [string, string][] = [
      ["A\uD800B", "AB"],
      ["A\uDC00B", "AB"],
      ["\uD83D", ""],
      ["😀\uD83D", "😀"],
      ["ㅤ", ""],
      ["AㅤBᅟCᅠDﾠE⠀F", "ABCDEF"],
      ["ㅤㅤ Real ⠀", "Real"],
      // Up to 2 marks in a row stay; the rest of the run goes.
      ["é", "é"],
      ["é̂", "é̂"],
      ["é̂̃̄", "é̂"],
      [`Z${"̶".repeat(50)}algo`, "Z̶̶algo"],
      ["á́́b́́́", "á́b́́"],
      // Ordinary scripts with marks are untouched.
      ["नमस्ते", "नमस्ते"],
      ["Café", "Café"],
    ];
    for (const [name, want] of cases) expect(cleanName(name), JSON.stringify(name)).toBe(want);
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

  it("refuses redirect addresses over 2,000 characters in all, and one whose query names code, state, error or iss", async () => {
    const base = "https://app.example/";
    const sized = (n: number, i: number) => `${base}${i}${"a".repeat(n - base.length - 1)}`;
    // 2 x 1000 = 2000 in all: fine. One more character: refused.
    expect((await register({ redirect_uris: [sized(1000, 1), sized(1000, 2)] })).status).toBe(201);
    for (const redirect_uris of [
      [sized(1000, 1), sized(1001, 2)],
      Array.from({ length: 10 }, (_, i) => sized(201, i)),
      [REDIRECT, "https://app.example/cb?code=1"],
      ["https://app.example/cb?state=s"],
      ["https://app.example/cb?iss=x"],
    ]) {
      const res = await register({ redirect_uris });
      expect(res.status, JSON.stringify(redirect_uris).slice(0, 80)).toBe(400);
      expect((await res.json<Record<string, unknown>>()).error).toBe("invalid_redirect_uri");
    }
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
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect((await db().prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>())!.n).toBe(before);
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
  });

  it("closes for everyone past 2,000 an hour in all", async () => {
    const slot = Math.floor(Date.now() / HOUR);
    await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES ('h:or:all', ?, ?) ON CONFLICT (bucket, hour) DO UPDATE SET n = excluded.n")
      .bind(slot, REGISTER_LIMITS.everywhere).run();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await register({ redirect_uris: [REDIRECT] });
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "rate_limited" });
      expect(res.headers.get("retry-after")).toBe("3600");
      // One log line when it trips, with no address in it; not one per refusal after.
      expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(429);
      expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "oauth_register_breaker" })]]);
    } finally {
      warn.mockRestore();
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

describe("findClient", () => {
  // The issuer is PUBLIC_URL's host; the request arrives on another of our hosts.
  const ISSUER = "https://book.example.test";
  const env = { ...testEnv, PUBLIC_URL: ISSUER } as Bindings;
  const req = new Request("https://mcp.example.test/api/oauth/request", { method: "POST" });
  const DAY = 24 * HOUR;
  const MINUTE = 60_000;

  /** A fresh metadata document address, so tests never share a cached row. */
  const address = () => `https://app-${uniq()}.example.com/oauth/client.json`;
  const ipk = () => `test-ip-${uniq()}`;
  const doc = (id: string, extra: Record<string, unknown> = {}) =>
    ({ client_id: id, client_name: "Some App", redirect_uris: ["https://app.example.com/callback"], ...extra });
  const json = (body: unknown, init: ResponseInit = {}) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, ...init, headers: { "Content-Type": "application/json", ...init.headers } });
  /** fetch answers `answer` (a Response, or a function of the address) and records every call. */
  const mockFetch = (answer: Response | ((url: string) => Response | Promise<Response>)) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return typeof answer === "function" ? answer(url) : answer;
    });
  const row = (id: string) => db().prepare("SELECT * FROM oauth_clients WHERE id = ?").bind(id).first<Record<string, unknown>>();
  const find = (id: string, opts: { ip?: string; now?: number; env?: Bindings; req?: Request } = {}) =>
    findClient(opts.env ?? env, opts.req ?? req, id, opts.ip ?? ipk(), opts.now ?? Date.now());

  afterEach(() => vi.restoreAllMocks());

  describe("registered clients", () => {
    it("finds a registered client by its oc_ id, without fetching anything", async () => {
      const spy = mockFetch(json({}));
      const { clientId } = await registerClient({ client_name: "Inspector", redirect_uris: ["http://localhost:6274/oauth/callback"] });
      expect(await find(clientId)).toEqual({
        client: { id: clientId, kind: "dcr", name: "Inspector", redirect_uris: ["http://localhost:6274/oauth/callback"] },
      });
      expect(spy).not.toHaveBeenCalled();
    });

    it("an unknown oc_ id, or an id that is neither, is unknown", async () => {
      const spy = mockFetch(json({}));
      for (const id of ["oc_doesnotexist0000000", "", "claude", "urn:x", "ftp://app.example.com/c.json"]) {
        expect(await find(id), id).toEqual({ error: "unknown_client" });
      }
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("a metadata document (CIMD)", () => {
    it("fetches a good document once: GET, no redirects followed, JSON asked for, a time limit; stores it", async () => {
      const id = address();
      const spy = mockFetch(json(doc(id, { redirect_uris: ["https://app.example.com/cb", "http://localhost/cb"] })));
      const now = Date.now();
      expect(await find(id, { now })).toEqual({
        client: { id, kind: "cimd", name: "Some App", redirect_uris: ["https://app.example.com/cb", "http://localhost/cb"] },
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const [url, init] = spy.mock.calls[0];
      expect(url).toBe(id);
      expect(init?.method ?? "GET").toBe("GET");
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("accept")).toBe("application/json");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(await row(id)).toMatchObject({ kind: "cimd", name: "Some App", fetched_at: now, failed_at: null });
      expect(await getClient(db(), id)).toMatchObject({ redirect_uris: ["https://app.example.com/cb", "http://localhost/cb"] });
    });

    it("takes a +json content type with parameters, and a document with no name or with auth method none", async () => {
      for (const [type, extra] of [
        ["application/json; charset=utf-8", { token_endpoint_auth_method: "none" }],
        ["application/oauth-client-metadata+json", { client_name: undefined }],
        ["Application/JSON", {}],
      ] as const) {
        const id = address();
        mockFetch(json(doc(id, extra), { headers: { "Content-Type": type } }));
        const got = await find(id);
        expect(got, type).toMatchObject({ client: { id, kind: "cimd" } });
        vi.restoreAllMocks();
      }
    });

    it("cleans the name the same way registration does", async () => {
      const id = address();
      mockFetch(json(doc(id, { client_name: `  Chat‮GPT\n<b>x</b>\u0000 ${"y".repeat(100)}` })));
      const got = await find(id);
      expect(got).toMatchObject({ client: { name: cleanName(`  Chat‮GPT\n<b>x</b>\u0000 ${"y".repeat(100)}`) } });
      expect("client" in got && got.client.name).toBe(`ChatGPT bx/b ${"y".repeat(67)}`);
    });

    it("only ever fetches the document's own address, never a logo or any other address in it", async () => {
      const id = address();
      const spy = mockFetch(json(doc(id, {
        logo_uri: "https://cdn.example.com/logo.png", client_uri: "https://app.example.com/", jwks_uri: "https://app.example.com/jwks",
        tos_uri: "https://app.example.com/tos", policy_uri: "https://app.example.com/privacy",
      })));
      expect(await find(id)).toMatchObject({ client: { id } });
      expect(spy.mock.calls.map((c) => c[0])).toEqual([id]);
      // Kept: the name and redirect addresses only.
      expect(Object.keys(await getClient(db(), id) ?? {}).sort()).toEqual(
        ["created_at", "failed_at", "fetched_at", "id", "kind", "last_used_at", "name", "redirect_uris"],
      );
    });

    describe("addresses refused before any fetch", () => {
      const refused: [string, string][] = [
        ["http", "http://app.example.com/client.json"],
        ["IPv4", "https://203.0.113.5/client.json"],
        ["IPv4 private", "https://10.0.0.1/client.json"],
        ["IPv6", "https://[2001:db8::1]/client.json"],
        ["IPv6 loopback", "https://[::1]/client.json"],
        ["IPv4-mapped IPv6", "https://[::ffff:7f00:1]/client.json"],
        ["short IPv4", "https://127.1/client.json"],
        ["hex IPv4", "https://0x7f000001/client.json"],
        ["octal IPv4", "https://0177.0.0.1/client.json"],
        ["decimal IPv4", "https://2130706433/client.json"],
        ["numeric last label", "https://app.example.123/client.json"],
        ["localhost", "https://localhost/client.json"],
        ["a localhost name", "https://app.localhost/client.json"],
        ["single label", "https://intranet/client.json"],
        ["trailing dot", "https://app.example.com./client.json"],
        ["a port", "https://app.example.com:8443/client.json"],
        ["the default port spelled out", "https://app.example.com:443/client.json"],
        ["user info", "https://user:pw@app.example.com/client.json"],
        ["empty user info", "https://@app.example.com/client.json"],
        ["a fragment", "https://app.example.com/client.json#x"],
        ["an empty fragment", "https://app.example.com/client.json#"],
        ["no path", "https://app.example.com"],
        ["the root path", "https://app.example.com/"],
        ["upper case", "https://App.example.com/client.json"],
        ["a space", "https://app.example.com/client .json"],
        ["non-ASCII", "https://exämple.com/client.json"],
        ["a backslash", "https://app.example.com\\@evil.example.com/c.json"],
        ["the issuer's host", "https://book.example.test/client.json"],
        ["under the issuer's host", "https://x.book.example.test/client.json"],
        ["the website's host", "https://opensourcecalendar.com/client.json"],
        ["under the website's host", "https://www.opensourcecalendar.com/client.json"],
        ["the request's own host", "https://mcp.example.test/client.json"],
        ["too long", `https://app.example.com/${"a".repeat(480)}`],
      ];
      for (const [what, id] of refused) {
        it(`refuses ${what}`, async () => {
          const spy = mockFetch(json(doc(id)));
          expect(await find(id)).toEqual({ error: "bad_address" });
          expect(spy).not.toHaveBeenCalled();
          expect(await row(id)).toBeNull();
        });
      }

      it("takes an address at exactly 500 characters", async () => {
        const base = `https://app-${uniq()}.example.com/`;
        const id = base + "a".repeat(500 - base.length);
        mockFetch(json(doc(id)));
        expect(await find(id)).toMatchObject({ client: { id } });
      });

      it("refuses the request's own host on an install with no PUBLIC_URL", async () => {
        const spy = mockFetch(json({}));
        const here = new Request("https://self.example.org/api/oauth/request");
        expect(await find("https://self.example.org/c.json", { env: testEnv, req: here })).toEqual({ error: "bad_address" });
        expect(spy).not.toHaveBeenCalled();
      });
    });

    describe("documents refused", () => {
      /** A fetch that answers `res` fails: nothing is stored for an address with no good copy. */
      async function refuses(id: string, res: Response | (() => Promise<Response>)) {
        const spy = typeof res === "function" ? vi.spyOn(globalThis, "fetch").mockImplementation(res) : mockFetch(res);
        expect(await find(id)).toEqual({ error: "fetch_failed" });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await row(id)).toBeNull();
      }

      it("a redirect, which is not followed", async () => {
        const id = address();
        for (const status of [301, 302, 303, 307, 308]) {
          await refuses(id, new Response(null, { status, headers: { Location: "https://evil.example.com/doc.json" } }));
          vi.restoreAllMocks();
        }
      });

      it("any answer but 200", async () => {
        const id = address();
        for (const status of [201, 204, 304, 404, 500]) {
          await refuses(id, new Response(status === 204 || status === 304 ? null : JSON.stringify(doc(id)), { status, headers: { "Content-Type": "application/json" } }));
          vi.restoreAllMocks();
        }
      });

      it("a content type that is not JSON", async () => {
        const id = address();
        for (const type of ["text/html", "text/plain", "application/jsonx", "application/json-seq", "application/x-json-but-not", ""]) {
          await refuses(id, new Response(JSON.stringify(doc(id)), { status: 200, headers: type ? { "Content-Type": type } : {} }));
          vi.restoreAllMocks();
        }
      });

      it("a body that is not a JSON object", async () => {
        const id = address();
        for (const body of ["{", "[]", "null", "\"x\"", "5", "\xff"]) {
          await refuses(id, json(body));
          vi.restoreAllMocks();
        }
      });

      it("over 10 KB, said by Content-Length", async () => {
        const id = address();
        await refuses(id, json(doc(id), { headers: { "Content-Length": "20000" } }));
      });

      it("over 10 KB with no Content-Length (a stream), reading no more than the limit", async () => {
        const id = address();
        const chunk = new TextEncoder().encode(" ".repeat(1024));
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify(doc(id)))); },
          pull(c) { if (pulled++ > 1000) c.close(); else c.enqueue(chunk); },
        });
        await refuses(id, new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } }));
        expect(pulled).toBeLessThan(15);
      });

      it("over 10 KB while Content-Length claims less", async () => {
        const id = address();
        const big = JSON.stringify(doc(id, { padding: "x".repeat(11_000) }));
        await refuses(id, json(big, { headers: { "Content-Length": "100" } }));
      });

      it("takes a document just under 10 KB", async () => {
        const id = address();
        const small = JSON.stringify(doc(id, { padding: "" }));
        const body = JSON.stringify(doc(id, { padding: "x".repeat(10_240 - small.length) }));
        expect(body.length).toBe(10_240);
        mockFetch(json(body));
        expect(await find(id)).toMatchObject({ client: { id } });
      });

      it("a client_id that is not exactly the address", async () => {
        const id = address();
        for (const other of [id.toUpperCase(), `${id}?x`, `${id}/`, "https://other.example.com/client.json", undefined, 5]) {
          await refuses(id, json(doc(id, { client_id: other })));
          vi.restoreAllMocks();
        }
      });

      it("bad redirect_uris", async () => {
        const id = address();
        for (const uris of [
          undefined, "https://app.example.com/cb", [], Array.from({ length: 11 }, (_, i) => `https://app.example.com/${i}`),
          ["http://app.example.com/cb"], ["https://app.example.com/cb", "javascript:alert(1)"], ["https://app.example.com/cb#x"], [5],
        ]) {
          await refuses(id, json(doc(id, { redirect_uris: uris })));
          vi.restoreAllMocks();
        }
      });

      it("takes exactly 10 redirect_uris", async () => {
        const id = address();
        mockFetch(json(doc(id, { redirect_uris: Array.from({ length: 10 }, (_, i) => `https://app.example.com/${i}`) })));
        expect(await find(id)).toMatchObject({ client: { id } });
      });

      it("a name that is not a string", async () => {
        const id = address();
        await refuses(id, json(doc(id, { client_name: { en: "App" } })));
      });

      it("an auth method other than none (we serve public clients only)", async () => {
        const id = address();
        for (const method of ["client_secret_basic", "client_secret_post", "private_key_jwt", "", null]) {
          await refuses(id, json(doc(id, { token_endpoint_auth_method: method })));
          vi.restoreAllMocks();
        }
      });

      it("a fetch that is aborted at the time limit, or fails", async () => {
        const id = address();
        await refuses(id, () => Promise.reject(new DOMException("The operation was aborted.", "AbortError")));
        vi.restoreAllMocks();
        await refuses(id, () => Promise.reject(new TypeError("Network connection lost.")));
      });

      it("a body that fails half way (the time limit reached while reading)", async () => {
        const id = address();
        const stream = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new TextEncoder().encode("{\"client_id\":")); },
          pull(c) { c.error(new DOMException("The operation was aborted.", "AbortError")); },
        });
        await refuses(id, new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } }));
      });
    });

    describe("the cache", () => {
      it("uses a copy fetched less than a day ago without fetching", async () => {
        const id = address();
        const now = Date.now();
        mockFetch(json(doc(id)));
        await find(id, { now });
        vi.restoreAllMocks();
        const spy = mockFetch(json(doc(id, { client_name: "Changed" })));
        expect(await find(id, { now: now + DAY - 1 })).toMatchObject({ client: { name: "Some App" } });
        expect(spy).not.toHaveBeenCalled();
        // A day on, it is fetched again and the new copy kept.
        expect(await find(id, { now: now + DAY })).toMatchObject({ client: { name: "Changed" } });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await row(id)).toMatchObject({ name: "Changed", fetched_at: now + DAY, failed_at: null });
      });

      it("a failed refresh keeps the good copy and remembers the failure", async () => {
        const id = address();
        const then = Date.now() - 3 * DAY;
        mockFetch(json(doc(id)));
        await find(id, { now: then });
        vi.restoreAllMocks();
        mockFetch(new Response("down", { status: 503 }));
        const now = Date.now();
        expect(await find(id, { now })).toEqual({ client: { id, kind: "cimd", name: "Some App", redirect_uris: ["https://app.example.com/callback"] } });
        expect(await row(id)).toMatchObject({ fetched_at: then, failed_at: now });
      });

      it("a refresh with a bad document also keeps the good copy, never the bad one", async () => {
        const id = address();
        const then = Date.now() - 2 * DAY;
        mockFetch(json(doc(id)));
        await find(id, { now: then });
        vi.restoreAllMocks();
        mockFetch(json(doc(id, { redirect_uris: ["https://evil.example.com/cb"], client_id: "https://evil.example.com/c.json" })));
        expect(await find(id)).toMatchObject({ client: { redirect_uris: ["https://app.example.com/callback"] } });
      });

      it("does not retry a failure for 5 minutes, then does", async () => {
        const id = address();
        const then = Date.now() - 2 * DAY;
        mockFetch(json(doc(id)));
        await find(id, { now: then });
        vi.restoreAllMocks();
        const now = Date.now();
        let spy = mockFetch(new Response("down", { status: 500 }));
        await find(id, { now });
        expect(spy).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
        spy = mockFetch(json(doc(id, { client_name: "Back" })));
        expect(await find(id, { now: now + 5 * MINUTE - 1 })).toMatchObject({ client: { name: "Some App" } });
        expect(spy).not.toHaveBeenCalled();
        expect(await find(id, { now: now + 5 * MINUTE })).toMatchObject({ client: { name: "Back" } });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await row(id)).toMatchObject({ failed_at: null, fetched_at: now + 5 * MINUTE });
      });

      it("refuses a copy more than 7 days old once a refresh fails, and inside the 5 minutes too", async () => {
        const id = address();
        const now = Date.now();
        mockFetch(json(doc(id)));
        await find(id, { now: now - 7 * DAY - 1 });
        vi.restoreAllMocks();
        let spy = mockFetch(new Response("down", { status: 500 }));
        expect(await find(id, { now })).toEqual({ error: "fetch_failed" });
        vi.restoreAllMocks();
        spy = mockFetch(json(doc(id)));
        expect(await find(id, { now: now + MINUTE })).toEqual({ error: "fetch_failed" });
        expect(spy).not.toHaveBeenCalled();
      });

      it("takes a copy exactly 7 days old when a refresh fails", async () => {
        const id = address();
        const now = Date.now();
        mockFetch(json(doc(id)));
        await find(id, { now: now - 7 * DAY });
        vi.restoreAllMocks();
        mockFetch(new Response("down", { status: 500 }));
        expect(await find(id, { now })).toMatchObject({ client: { id } });
      });

      it("a failed first fetch stores nothing, so the next try fetches again", async () => {
        const id = address();
        const spy = mockFetch(new Response("down", { status: 500 }));
        expect(await find(id)).toEqual({ error: "fetch_failed" });
        expect(await find(id)).toEqual({ error: "fetch_failed" });
        expect(spy).toHaveBeenCalledTimes(2);
        expect(await row(id)).toBeNull();
      });
    });

    describe("fetch limits", () => {
      const slot = () => Math.floor(Date.now() / HOUR);

      it("fetches 60 an hour for one address, then none, and other addresses still fetch", async () => {
        const ip = ipk();
        const spy = mockFetch((url) => json(doc(url)));
        for (let i = 0; i < CIMD_LIMITS.perAddress; i++) expect(await find(address(), { ip })).toMatchObject({ client: { kind: "cimd" } });
        const id = address();
        expect(await find(id, { ip })).toEqual({ error: "rate_limited" });
        expect(spy).toHaveBeenCalledTimes(CIMD_LIMITS.perAddress);
        expect(await row(id)).toBeNull();
        expect(await find(id)).toMatchObject({ client: { id } });
      });

      it("a cached copy needs no fetch, so it is served past the limit", async () => {
        const ip = ipk();
        const id = address();
        mockFetch(json(doc(id)));
        await find(id);
        await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:cf:ip:${ip}`, slot(), CIMD_LIMITS.perAddress).run();
        expect(await find(id, { ip })).toMatchObject({ client: { id } });
      });

      it("over the limit, a stale copy within 7 days is used; older, refused", async () => {
        const ip = ipk();
        await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:cf:ip:${ip}`, slot(), CIMD_LIMITS.perAddress).run();
        const fresh = address();
        const old = address();
        mockFetch((url) => json(doc(url)));
        await find(fresh, { now: Date.now() - 3 * DAY });
        await find(old, { now: Date.now() - 8 * DAY });
        vi.restoreAllMocks();
        const spy = mockFetch((url) => json(doc(url)));
        expect(await find(fresh, { ip })).toMatchObject({ client: { id: fresh } });
        expect(await find(old, { ip })).toEqual({ error: "rate_limited" });
        expect(spy).not.toHaveBeenCalled();
        // Being over the limit is not the document's fault: no failure is remembered.
        expect(await row(fresh)).toMatchObject({ failed_at: null });
      });

      it("stops fetching for everyone past 1,000 an hour in all", async () => {
        await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES ('h:cf:all', ?, ?) ON CONFLICT (bucket, hour) DO UPDATE SET n = excluded.n")
          .bind(slot(), CIMD_LIMITS.everywhere).run();
        const spy = mockFetch((url) => json(doc(url)));
        try {
          expect(await find(address())).toEqual({ error: "rate_limited" });
          expect(spy).not.toHaveBeenCalled();
        } finally {
          await db().prepare("DELETE FROM mcp_counters WHERE bucket = 'h:cf:all'").run();
        }
        expect(await find(address())).toMatchObject({ client: { kind: "cimd" } });
      });

      it("the global count is for new ids only: a known client's day-old copy still refreshes when it is full", async () => {
        const known = address();
        mockFetch((url) => json(doc(url)));
        await find(known, { now: Date.now() - DAY - 1 });
        vi.restoreAllMocks();
        await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES ('h:cf:all', ?, ?) ON CONFLICT (bucket, hour) DO UPDATE SET n = excluded.n")
          .bind(slot(), CIMD_LIMITS.everywhere).run();
        const all = async () => (await db().prepare("SELECT n FROM mcp_counters WHERE bucket = 'h:cf:all' AND hour = ?").bind(slot()).first<{ n: number }>())?.n ?? 0;
        const spy = mockFetch((url) => json(doc(url, { client_name: "Refreshed" })));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const now = Date.now();
          expect(await find(known, { now })).toMatchObject({ client: { id: known, name: "Refreshed" } });
          expect(spy).toHaveBeenCalledTimes(1);
          expect(await row(known)).toMatchObject({ fetched_at: now });
          expect(await all()).toBe(CIMD_LIMITS.everywhere);
          expect(warn).not.toHaveBeenCalled();
          // A new id is still refused, and the trip is logged once, with no address in it.
          expect(await find(address())).toEqual({ error: "rate_limited" });
          expect(await find(address())).toEqual({ error: "rate_limited" });
          expect(spy).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "oauth_cimd_breaker" })]]);
          // The per-address count still applies to a known client.
          const ip = ipk();
          await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:cf:ip:${ip}`, Math.floor((now + DAY) / HOUR), CIMD_LIMITS.perAddress).run();
          expect(await find(known, { ip, now: now + DAY })).toMatchObject({ client: { id: known, name: "Refreshed" } });
          expect(spy).toHaveBeenCalledTimes(1);
        } finally {
          warn.mockRestore();
          await db().prepare("DELETE FROM mcp_counters WHERE bucket = 'h:cf:all'").run();
        }
      });

      it("an address already over its own limit does not use up the global count; a refused address is not counted", async () => {
        const ip = ipk();
        await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:cf:ip:${ip}`, slot(), CIMD_LIMITS.perAddress).run();
        const all = async () => (await db().prepare("SELECT n FROM mcp_counters WHERE bucket = 'h:cf:all' AND hour = ?").bind(slot()).first<{ n: number }>())?.n ?? 0;
        const before = await all();
        mockFetch((url) => json(doc(url)));
        expect(await find(address(), { ip })).toEqual({ error: "rate_limited" });
        expect(await find("https://10.0.0.1/c.json")).toEqual({ error: "bad_address" });
        expect(await all()).toBe(before);
      });
    });
  });
});
