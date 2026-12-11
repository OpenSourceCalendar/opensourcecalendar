import { describe, it, expect, vi, afterEach } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { app } from "../src/worker/index";
import { sha256Hex } from "../src/worker/lib/ids";
import { testEnv, uniq } from "./helpers";
import { signState } from "../src/worker/google/state";
import { cleanUpLinks, newAccountAllowed, NEW_ACCOUNTS_PER_DAY } from "../src/worker/accounts/store";

const BASE = "https://book.example.test";
type Sent = { to: string; subject: string; text: string };

function envWith(extra: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const env = {
    ...testEnv, SIGNUP: "invite", PUBLIC_URL: BASE, EMAIL_FROM: "hello@example.test",
    EMAIL: { send: vi.fn(async (m: Sent) => void sent.push(m)) }, ...extra,
  } as unknown as typeof testEnv;
  return { env, sent };
}

/** One request with an ExecutionContext, waiting for its background work (emails). */
async function req(env: typeof testEnv, path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(init.json);
  }
  const ctx = createExecutionContext();
  const url = path.startsWith("http") ? path : `${BASE}${path}`;
  const res = await app.request(url, { ...init, headers, body, redirect: "manual" }, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function makeInvite(env: typeof testEnv): Promise<string> {
  const res = await req(env, "/api/setup/invites", { method: "POST", headers: { Authorization: "Bearer test-setup-token" }, json: { note: "test" } });
  expect(res.status).toBe(201);
  return new URL(((await res.json()) as { url: string }).url).searchParams.get("invite")!;
}

const email = () => `owner-${uniq()}@example.test`;

afterEach(() => vi.restoreAllMocks());

describe("the switch", () => {
  it("is off without SIGNUP or without PUBLIC_URL", async () => {
    for (const extra of [{ SIGNUP: undefined }, { PUBLIC_URL: undefined }]) {
      const { env } = envWith(extra);
      expect((await req(env, "/api/account/config")).status).toBe(404);
      expect((await req(env, "/api/setup/invites", { method: "POST", headers: { Authorization: "Bearer test-setup-token" }, json: {} })).status).toBe(404);
    }
  });

  it("tells the pages what this install offers", async () => {
    const { env } = envWith();
    const cfg = (await (await req(env, "/api/account/config")).json()) as Record<string, unknown>;
    // The test settings carry OWNER_PASSWORD (a self-hosted copy's owner); the hosted service has none.
    expect(cfg).toEqual({ google: true, email: true, passwords: true, turnstile_site_key: null, public_url: BASE, open: false, owner_password: true });
    const hosted = (await (await req(envWith({ OWNER_PASSWORD: undefined }).env, "/api/account/config")).json()) as Record<string, unknown>;
    expect(hosted.owner_password).toBe(false);
    const open = (await (await req(envWith({ SIGNUP: "open" }).env, "/api/account/config")).json()) as Record<string, unknown>;
    expect(open.open).toBe(true);
  });
});

describe("invites", () => {
  it("are made only with the setup token, and are valid until used or expired", async () => {
    const { env } = envWith();
    expect((await req(env, "/api/setup/invites", { method: "POST", headers: { Authorization: "Bearer nope" }, json: {} })).status).toBe(401);
    const token = await makeInvite(env);
    expect(((await (await req(env, `/api/account/invite/${token}`)).json()) as { valid: boolean }).valid).toBe(true);
    await env.DB.prepare("UPDATE invites SET expires_at = 0 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
    expect(((await (await req(env, `/api/account/invite/${token}`)).json()) as { valid: boolean }).valid).toBe(false);
  });
});

const linkToken = (m: Sent) => /#t=([A-Za-z0-9_-]+)/.exec(m.text)![1];
// A fresh "network" per call unless a test passes one: D1 is shared by every test in this file, so a fixed IP
// would hit the 10-per-hour network limit partway through.
const askLink = (env: typeof testEnv, json: Record<string, unknown>, ip = `test-${uniq()}`) =>
  req(env, "/api/account/email-link", { method: "POST", json, headers: { "CF-Connecting-IP": ip } });
const verify = (env: typeof testEnv, token: string) => req(env, "/api/account/email-link/verify", { method: "POST", json: { token } });

async function signUp(env: typeof testEnv, sent: Sent[], address = email()) {
  const invite = await makeInvite(env);
  expect((await askLink(env, { email: address, invite })).status).toBe(202);
  const res = await verify(env, linkToken(sent.at(-1)!));
  expect(res.status).toBe(200);
  return { invite, address, ...((await res.json()) as { token: string; email: string }) };
}
const asOwner = (env: typeof testEnv, token: string, path: string, init: RequestInit & { json?: unknown } = {}) =>
  req(env, `/api/admin${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Session ${token}` } });

describe("email sign-in", () => {
  it("sends nothing for an unknown email without an invite, but still answers 202", async () => {
    const { env, sent } = envWith();
    expect((await askLink(env, { email: email() })).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("signs up with an invite, and the session opens the owner screens", async () => {
    const { env, sent } = envWith();
    const s = await signUp(env, sent);
    expect(sent[0].to).toBe(s.address);
    expect(sent[0].text).toContain(`${BASE}/login/verify#t=`);
    expect(s.email).toBe(s.address);
    expect((await asOwner(env, s.token, "/calendar")).status).toBe(404); // signed in, no calendar yet
    const made = await asOwner(env, s.token, "/calendar", { method: "POST", json: { slug: `acct-${uniq()}`, time_zone: "America/Los_Angeles" } });
    expect(made.status).toBe(201);
    expect(await (await asOwner(env, s.token, "/account")).json()).toEqual({ email: s.address, role: "account", has_password: false });
    expect(((await (await req(env, `/api/account/invite/${s.invite}`)).json()) as { valid: boolean }).valid).toBe(false);
  });

  it("links work once and for 15 minutes", async () => {
    const { env, sent } = envWith();
    const invite = await makeInvite(env);
    await askLink(env, { email: email(), invite });
    const t = linkToken(sent[0]);
    expect((await verify(env, t)).status).toBe(200);
    expect(((await (await verify(env, t)).json()) as { error: string }).error).toBe("link_expired");

    await askLink(env, { email: email(), invite: await makeInvite(env) });
    const t2 = linkToken(sent[1]);
    await env.DB.prepare("UPDATE login_links SET expires_at = 0 WHERE token_hash = ?").bind(await sha256Hex(t2)).run();
    expect((await verify(env, t2)).status).toBe(400);
  });

  it("sends existing accounts a log-in link without an invite", async () => {
    const { env, sent } = envWith();
    const s = await signUp(env, sent);
    await askLink(env, { email: s.address.toUpperCase() });
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain("log in");
    expect((await verify(env, linkToken(sent[1]))).status).toBe(200);
  });

  it("a used invite sends nothing more", async () => {
    const { env, sent } = envWith();
    const s = await signUp(env, sent);
    await askLink(env, { email: email(), invite: s.invite });
    expect(sent).toHaveLength(1);
  });

  it("two sign-ups racing on one invite create one account", async () => {
    const { env, sent } = envWith();
    const invite = await makeInvite(env);
    const [a, b] = [email(), email()];
    await askLink(env, { email: a, invite });
    await askLink(env, { email: b, invite });
    const results = await Promise.all(sent.map((m) => verify(env, linkToken(m))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const users = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email IN (?, ?)").bind(a, b).first<{ n: number }>();
    expect(users?.n).toBe(1);
  });

  it("a second sign-up link for an address that already signed up logs in and leaves its invite unused", async () => {
    const { env, sent } = envWith();
    const address = email();
    const [i1, i2] = [await makeInvite(env), await makeInvite(env)];
    await askLink(env, { email: address, invite: i1 });
    await askLink(env, { email: address, invite: i2 });
    expect((await verify(env, linkToken(sent[0]))).status).toBe(200);
    expect((await verify(env, linkToken(sent[1]))).status).toBe(200);
    expect(((await (await req(env, `/api/account/invite/${i2}`)).json()) as { valid: boolean }).valid).toBe(true);
  });

  it("limits links per address, per network and per day", async () => {
    const { env, sent } = envWith();
    const s = await signUp(env, sent); // 1 link so far for this address
    for (let i = 0; i < 3; i++) await askLink(env, { email: s.address }, `198.51.100.${i}`);
    expect(sent).toHaveLength(3); // 3 per address per hour

    const ip = "192.0.2.77";
    const now = Date.now();
    for (let i = 0; i < 11; i++) {
      await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(`usr_lim${i}${uniq()}`, `lim${i}-${uniq()}@example.test`, now).run();
    }
    const known = (await env.DB.prepare("SELECT email FROM users WHERE email LIKE 'lim%' ORDER BY created_at DESC LIMIT 11").all<{ email: string }>()).results;
    const before = sent.length;
    for (const k of known) await askLink(env, { email: k.email }, ip);
    expect(sent.length - before).toBe(10); // 10 per network per hour

    const rows = Array.from({ length: 300 }, (_, i) =>
      env.DB.prepare("INSERT INTO login_links (token_hash, email, ip_hash, created_at, expires_at) VALUES (?, 'x@example.test', 'x', ?, ?)").bind(`cap${i}${uniq()}`, now, now));
    await env.DB.batch(rows);
    try {
      const n = sent.length;
      await askLink(env, { email: known[0].email }, "192.0.2.200");
      expect(sent.length).toBe(n); // install-wide daily cap
    } finally {
      await env.DB.prepare("DELETE FROM login_links WHERE email = 'x@example.test'").run(); // later tests share D1
    }
  });

  it("checks Turnstile with the login action when a secret is set", async () => {
    const { env, sent } = envWith({ TURNSTILE_SECRET: "ts-secret" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ success: false })));
    expect((await askLink(env, { email: email(), turnstile_token: "x" })).status).toBe(400);
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, action: "login", hostname: "book.example.test" })));
    expect((await askLink(env, { email: email(), turnstile_token: "x" })).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("signs out a deleted account at once", async () => {
    const { env, sent } = envWith();
    const s = await signUp(env, sent);
    await env.DB.prepare("DELETE FROM users WHERE email = ?").bind(s.address).run();
    expect((await asOwner(env, s.token, "/calendar")).status).toBe(401);
  });

  it("createUserWithInvite: a sign-up that loses the race to the same person logs in to their account", async () => {
    const { env } = envWith();
    const { createUserWithInvite } = await import("../src/worker/accounts/store");
    const invite = await makeInvite(env);
    const hash = await sha256Hex(invite);
    const address = email();
    // The winner already took the invite and created the user.
    await env.DB.prepare("UPDATE invites SET used_at = 1, used_by = 'usr_winner' WHERE token_hash = ?").bind(hash).run();
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(`usr_w${uniq()}`, address, Date.now()).run();
    const r = await createUserWithInvite(env.DB, address, undefined, hash, Date.now());
    expect(r && "user" in r && r.user.email).toBe(address);
  });

  it("createUserWithInvite: a failed insert gives the invite back", async () => {
    const { env } = envWith();
    const { createUserWithInvite } = await import("../src/worker/accounts/store");
    const invite = await makeInvite(env);
    const hash = await sha256Hex(invite);
    const address = email();
    // Same email, different Google account: the INSERT fails on the unique email and the look-up says mismatch.
    await env.DB.prepare("INSERT INTO users (id, email, google_sub, created_at) VALUES (?, ?, ?, ?)").bind(`usr_m${uniq()}`, address, `g-a-${uniq()}`, Date.now()).run();
    const r = await createUserWithInvite(env.DB, address, `g-b-${uniq()}`, hash, Date.now() + 1);
    expect(r).toEqual({ mismatch: true });
    const row = await env.DB.prepare("SELECT used_at FROM invites WHERE token_hash = ?").bind(hash).first<{ used_at: number | null }>();
    expect(row?.used_at).toBeNull();
  });

  it("answers /api/admin/account only for hosted accounts", async () => {
    const { env } = envWith();
    const { createApp } = await import("./helpers");
    const key = await createApp();
    const link = await req(env, "/api/v1/admin-sessions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "X-Calendar-User": "u1" } });
    const { token } = (await link.json()) as { token: string };
    expect((await asOwner(env, token, "/account")).status).toBe(404);
  });
});

const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const idToken = (claims: Record<string, unknown>) => `h.${b64(JSON.stringify(claims))}.s`;

/** Starts Google sign-in; returns the cookie nonce and state Google would carry back. */
async function startGoogle(env: typeof testEnv, invite?: string) {
  const res = await req(env, `/api/account/google/start${invite ? `?invite=${invite}` : ""}`);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("Location")!);
  const cookie = /osc_signin=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1];
  return { loc, cookie, state: loc.searchParams.get("state")! };
}

function fakeGoogle(claims: Record<string, unknown>) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "a", expires_in: 3600, id_token: idToken(claims) }), { headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected", { status: 500 });
  });
}

const callback = (env: typeof testEnv, state: string, cookie: string | undefined) =>
  req(env, `/api/account/google/callback?code=c&state=${encodeURIComponent(state)}`, { headers: cookie ? { Cookie: `osc_signin=${cookie}` } : {} });
const landing = (res: Response) => res.headers.get("Location") ?? "";

describe("Google sign-in", () => {
  it("moves to PUBLIC_URL's host before setting the cookie", async () => {
    const { env } = envWith();
    const res = await req(env, "https://opensourcecalendar.example.test/api/account/google/start?invite=abc");
    expect(res.status).toBe(302);
    expect(landing(res)).toBe(`${BASE}/api/account/google/start?invite=abc`);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("asks Google for sign-in only, with a cookie tied to this browser", async () => {
    const { env } = envWith();
    const { loc, cookie } = await startGoogle(env);
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.searchParams.get("scope")).toBe("openid email");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${BASE}/api/account/google/callback`);
    expect(cookie).toBeTruthy();
  });

  it("creates an account with an invite and logs it in", async () => {
    const { env } = envWith();
    const address = email();
    const { state, cookie } = await startGoogle(env, await makeInvite(env));
    fakeGoogle({ sub: `g-${uniq()}`, email: address, email_verified: true });
    const res = await callback(env, state, cookie);
    expect(landing(res)).toMatch(new RegExp(`^${BASE}/admin#login=`));
    const token = landing(res).split("#login=")[1];
    expect(await (await asOwner(env, token, "/account")).json()).toEqual({ email: address, role: "account", has_password: false });
  });

  it("refuses a missing or wrong cookie, and a Calendar-connect state", async () => {
    const { env } = envWith();
    const { state, cookie } = await startGoogle(env, await makeInvite(env));
    fakeGoogle({ sub: `g-${uniq()}`, email: email(), email_verified: true });
    expect(landing(await callback(env, state, undefined))).toBe(`${BASE}/login?error=expired`);
    expect(landing(await callback(env, state, "wrong"))).toBe(`${BASE}/login?error=expired`);
    const calendarState = await signState("test-session-secret", "cal_x", cookie!, Date.now());
    expect(landing(await callback(env, calendarState, cookie))).toBe(`${BASE}/login?error=expired`);
  });

  it("refuses a tampered or expired sign-in state", async () => {
    const { env } = envWith();
    const { signSignInState } = await import("../src/worker/accounts/signin-state");
    const { state, cookie } = await startGoogle(env, await makeInvite(env));
    fakeGoogle({ sub: `g-${uniq()}`, email: email(), email_verified: true });
    const [payload, sig] = state.split(".");
    expect(landing(await callback(env, `${payload}x.${sig}`, cookie))).toBe(`${BASE}/login?error=expired`);
    const old = await signSignInState("test-session-secret", cookie!, null, Date.now() - 16 * 60_000);
    expect(landing(await callback(env, old, cookie))).toBe(`${BASE}/login?error=expired`);
  });

  it("logs an existing Google account in again by its Google id", async () => {
    const { env } = envWith();
    const sub = `g-${uniq()}`;
    const address = email();
    let g = await startGoogle(env, await makeInvite(env));
    fakeGoogle({ sub, email: address, email_verified: true });
    expect(landing(await callback(env, g.state, g.cookie))).toMatch(/#login=/);
    vi.restoreAllMocks();
    g = await startGoogle(env); // no invite this time
    fakeGoogle({ sub, email: address, email_verified: true });
    expect(landing(await callback(env, g.state, g.cookie))).toMatch(/#login=/);
  });

  it("without an invite, an unknown Google account gets no_account", async () => {
    const { env } = envWith();
    const { state, cookie } = await startGoogle(env);
    fakeGoogle({ sub: `g-${uniq()}`, email: email(), email_verified: true });
    expect(landing(await callback(env, state, cookie))).toBe(`${BASE}/login?error=no_account`);
  });

  it("refuses an unverified Google email", async () => {
    const { env } = envWith();
    const { state, cookie } = await startGoogle(env, await makeInvite(env));
    fakeGoogle({ sub: `g-${uniq()}`, email: email() });
    expect(landing(await callback(env, state, cookie))).toBe(`${BASE}/login?error=google`);
  });

  it("links Google to an email account once, and refuses a different Google account later", async () => {
    const { env, sent } = envWith();
    const s = await signUp(env, sent);
    const sub = `g-${uniq()}`;
    let g = await startGoogle(env);
    fakeGoogle({ sub, email: s.address, email_verified: true });
    expect(landing(await callback(env, g.state, g.cookie))).toMatch(/#login=/);
    vi.restoreAllMocks();
    g = await startGoogle(env);
    fakeGoogle({ sub: `g-other-${uniq()}`, email: s.address, email_verified: true });
    expect(landing(await callback(env, g.state, g.cookie))).toBe(`${BASE}/login?error=google_mismatch`);
  });

  it("refuses a client's own sign-in, before linking anything", async () => {
    const { env } = envWith();
    const address = email();
    const userId = `usr_${uniq()}`;
    await env.DB.prepare("INSERT INTO users (id, email, created_at, client_calendar_id) VALUES (?, ?, ?, ?)")
      .bind(userId, address, Date.now(), `cal_${uniq()}`).run();
    for (const invite of [undefined, await makeInvite(env)]) {
      const { state, cookie } = await startGoogle(env, invite);
      fakeGoogle({ sub: `g-${uniq()}`, email: address, email_verified: true });
      expect(landing(await callback(env, state, cookie))).toBe(`${BASE}/login?error=client_account`);
      vi.restoreAllMocks();
    }
    const row = await env.DB.prepare("SELECT google_sub FROM users WHERE id = ?").bind(userId).first<{ google_sub: string | null }>();
    expect(row!.google_sub).toBeNull();
  });

  it("refuses a client's own sign-in found by its Google id too", async () => {
    const { env } = envWith();
    const sub = `g-${uniq()}`;
    await env.DB.prepare("INSERT INTO users (id, email, google_sub, created_at, client_calendar_id) VALUES (?, ?, ?, ?, ?)")
      .bind(`usr_${uniq()}`, email(), sub, Date.now(), `cal_${uniq()}`).run();
    const { state, cookie } = await startGoogle(env);
    fakeGoogle({ sub, email: email(), email_verified: true });
    expect(landing(await callback(env, state, cookie))).toBe(`${BASE}/login?error=client_account`);
  });
});

describe("open sign-up (SIGNUP = open)", () => {
  it("sends an unknown address nothing when the link was asked for on a client's own sign-in page", async () => {
    const { env, sent } = envWith({ SIGNUP: "open" });
    expect((await askLink(env, { email: email(), client: true })).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  // Since sign-up with a password (signup-password.test.ts), the emailed link no longer makes an account.
  it("emails an unknown address that it has no account yet, with no link, and makes none", async () => {
    const { env, sent } = envWith({ SIGNUP: "open" });
    const address = email();
    expect((await askLink(env, { email: address })).status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("there's no account for it yet");
    expect(sent[0].text).toContain(`${BASE}/signup`);
    expect(sent[0].text).not.toContain("#t=");
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(address).first()).toBeNull();
  });

  it("still logs existing accounts in with a log-in link", async () => {
    const { env, sent } = envWith({ SIGNUP: "open" });
    const address = email();
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(`usr_${uniq()}`, address, Date.now()).run();
    await askLink(env, { email: address });
    expect(sent[0].text).toContain("log in on Open Source Calendar");
    expect((await verify(env, linkToken(sent[0]))).status).toBe(200);
  });

  it("creates an account for an unknown, verified Google login", async () => {
    const { env } = envWith({ SIGNUP: "open" });
    const address = email();
    const { state, cookie } = await startGoogle(env);
    fakeGoogle({ sub: `g-${uniq()}`, email: address, email_verified: true });
    const res = await callback(env, state, cookie);
    expect(landing(res)).toMatch(new RegExp(`^${BASE}/admin#login=`));
    const token = landing(res).split("#login=")[1];
    expect(await (await asOwner(env, token, "/account")).json()).toEqual({ email: address, role: "account", has_password: false });
  });

  it("still refuses an unverified Google email", async () => {
    const { env } = envWith({ SIGNUP: "open" });
    const { state, cookie } = await startGoogle(env);
    fakeGoogle({ sub: `g-${uniq()}`, email: email() });
    expect(landing(await callback(env, state, cookie))).toBe(`${BASE}/login?error=google`);
  });

  it("caps new accounts per day across the install", async () => {
    const { env } = envWith({ SIGNUP: "open" });
    const t = Date.now() + 3650 * 86400_000; // a quiet day of its own, far from other tests' accounts
    expect(await newAccountAllowed(env.DB, t)).toBe(true);
    const rows = Array.from({ length: NEW_ACCOUNTS_PER_DAY }, (_, i) =>
      env.DB.prepare("INSERT INTO users (id, email, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind(`usr-cap-${i}-${uniq()}`, `cap-${i}-${uniq()}@example.test`, t - 1000, t - 1000));
    await env.DB.batch(rows);
    expect(await newAccountAllowed(env.DB, t)).toBe(false);
    expect(await newAccountAllowed(env.DB, t + 2 * 86400_000)).toBe(true);
    // White-label client sign-ins (made by agencies) don't count.
    await env.DB.prepare("UPDATE users SET client_calendar_id = id WHERE id LIKE 'usr-cap-%' AND created_at = ?").bind(t - 1000).run();
    expect(await newAccountAllowed(env.DB, t)).toBe(true);
  });

  it("a sign-up link opened after the day's cap filled says so", async () => {
    const { env, sent } = envWith({ SIGNUP: "open" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("")); // HaveIBeenPwned: nothing found
    const browser_key = `K${"q".repeat(42)}`; // the signing-up browser's secret: the same browser opens the link
    await req(env, "/api/account/signup", { method: "POST", json: { email: email(), password: "correct horse battery staple", browser_key }, headers: { "CF-Connecting-IP": `test-${uniq()}` } });
    const now = Date.now();
    await env.DB.batch(Array.from({ length: NEW_ACCOUNTS_PER_DAY }, (_, i) =>
      env.DB.prepare("INSERT INTO users (id, email, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind(`usr-full-${i}-${uniq()}`, `full-${i}-${uniq()}@example.test`, now, now)));
    const res = await req(env, "/api/account/email-link/verify", { method: "POST", json: { token: linkToken(sent[0]), browser_key } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("signups_full");
    await env.DB.prepare("DELETE FROM users WHERE id LIKE 'usr-full-%'").run();
  });
});

describe("cleanup", () => {
  it("drops old tries, invite counts and finished invites", async () => {
    const { env } = envWith();
    const now = Date.now();
    const old = now - 8 * 86400_000;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO password_attempts (email, ip_key, at) VALUES ('old@x', 'k', ?), ('new@x', 'k', ?)").bind(old, now),
      env.DB.prepare("INSERT INTO invite_attempts (agency_user_id, at) VALUES ('old', ?), ('new', ?)").bind(old, now),
      env.DB.prepare("INSERT INTO client_invites (token_hash, user_id, email, created_at, expires_at) VALUES ('t-old', 'u', 'u@x', ?, ?), ('t-new', 'u', 'u@x', ?, ?)").bind(old, old + 1, now, now + 86400_000),
    ]);
    await cleanUpLinks(env.DB, now);
    const left = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM password_attempts WHERE email IN ('old@x','new@x')) AS p, (SELECT COUNT(*) FROM invite_attempts WHERE agency_user_id IN ('old','new')) AS i, (SELECT COUNT(*) FROM client_invites WHERE token_hash IN ('t-old','t-new')) AS c",
    ).first();
    expect(left).toEqual({ p: 1, i: 1, c: 1 });
  });
});
