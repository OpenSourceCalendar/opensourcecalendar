// Sign-up with email and password (plan 2b, Task 6): the password is checked at once, hashed in the background onto
// the emailed link, and only ever put on an account that the link itself creates. An address that already has an
// account gets its ordinary log-in link and its password is never touched.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { app } from "../src/worker/index";
import { hashPassword } from "../src/worker/accounts/password";
import { NEW_ACCOUNTS_PER_DAY } from "../src/worker/accounts/store";
import { sha256Hex } from "../src/worker/lib/ids";
import { BASE, hibpClean, linkToken, PW, req, setup, userWithPassword } from "./password-helpers";
import { clientCalendar, hostedAccount, setBilling } from "./stripe-fake";
import { testEnv, uniq } from "./helpers";

type Env = typeof testEnv;
const NEW = "a brand new sentence for the password";
const ID = `orq_${"B".repeat(43)}`;
/** The browser secret the sign-up form keeps in localStorage (32 random bytes, base64url). */
const KEY = `K${"q".repeat(42)}`;
const json = <T = Record<string, unknown>>(res: Response) => res.json() as Promise<T>;
const address = () => `new-${uniq()}@example.test`;

const signup = (env: Env, body: Record<string, unknown>, ip?: string) => req(env, "/api/account/signup", { json: { browser_key: KEY, ...body }, ip });
const verify = (env: Env, token: string, extra: Record<string, unknown> = {}) => req(env, "/api/account/email-link/verify", { json: { token, ...extra } });
const same = { browser_key: KEY };
const login = (env: Env, email: string, password: string) => req(env, "/api/account/password-login", { json: { email, password } });
const hashOf = async (env: Env, email: string) =>
  (await env.DB.prepare("SELECT password_hash FROM users WHERE email = ?").bind(email).first<{ password_hash: string | null }>())?.password_hash;

afterEach(() => vi.restoreAllMocks());

describe("POST /api/account/signup, a new address", () => {
  it("emails a confirm link; the link makes the account with that password and signs in", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const email = address();
    const res = await signup(env, { email, password: PW });
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(email);
    expect(sent[0].subject).toBe("Confirm your email to finish signing up");
    expect(sent[0].html).toContain("Confirm and sign in");
    expect(sent[0].text).toContain("This button works once, for 15 minutes. After that you log in with your email and password.");
    expect(sent[0].text).toContain(`${BASE}/login/verify#t=`);
    expect(sent[0].text).not.toContain("oauth=");
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(email).first()).toBeNull(); // not before the click

    const v = await verify(env, linkToken(sent[0]), same);
    expect(v.status).toBe(200);
    expect(await json(v)).toMatchObject({ email });
    const user = await env.DB.prepare("SELECT password_hash, password_set_at FROM users WHERE email = ?").bind(email).first<{ password_hash: string; password_set_at: number }>();
    expect(user!.password_hash).toMatch(/^argon2id\$/);
    expect(user!.password_set_at).toBeGreaterThan(0);
    expect((await login(env, email, PW)).status).toBe(200);
    expect((await login(env, email, NEW)).status).toBe(401);
  });

  it("from the Allow page: the link carries the request id in its fragment; a malformed id is refused", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    expect((await signup(env, { email: address(), password: PW, oauth: ID })).status).toBe(202);
    expect(sent[0].text).toMatch(new RegExp(`${BASE}/login/verify#t=[A-Za-z0-9_-]+&s=1&oauth=${ID}\\b`));
    for (const bad of ["https://evil.example/", `orq_${"B".repeat(42)}`, `${ID}&x=1`]) {
      const res = await signup(env, { email: address(), password: PW, oauth: bad });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ error: "invalid_input" });
    }
    expect(sent).toHaveLength(1);
  });

  it("the link's hash is gone from the row once used, and the link works once", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    await signup(env, { email: address(), password: PW });
    const t = linkToken(sent[0]);
    const th = await sha256Hex(t);
    const before = await env.DB.prepare("SELECT password_hash FROM login_links WHERE token_hash = ?").bind(th).first<{ password_hash: string | null }>();
    expect(before!.password_hash).toMatch(/^argon2id\$/);
    expect((await verify(env, t, same)).status).toBe(200);
    const after = await env.DB.prepare("SELECT password_hash, used_at FROM login_links WHERE token_hash = ?").bind(th).first<{ password_hash: string | null; used_at: number | null }>();
    expect(after).toMatchObject({ password_hash: null });
    expect(after!.used_at).toBeGreaterThan(0);
    const again = await verify(env, t, same);
    expect(again.status).toBe(400);
    expect(await json(again)).toEqual({ error: "link_expired" });
  });

  it("answers 202 before any of the work (lookup, hashing, email) is done", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const email = address();
    const ctx = createExecutionContext();
    const res = await app.request(`${BASE}/api/account/signup`, {
      method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": `198.51.100.${uniq()}` },
      body: JSON.stringify({ email, password: PW }),
    }, env, ctx);
    expect(res.status).toBe(202);
    expect(sent).toHaveLength(0);
    expect(await env.DB.prepare("SELECT 1 FROM login_links WHERE email = ?").bind(email).first()).toBeNull();
    await waitOnExecutionContext(ctx);
    expect(sent).toHaveLength(1);
  });
});

describe("POST /api/account/signup, refused at once", () => {
  it("a too-short, too-long, guessable or breached password, and a + address: 400, no email", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const email = address();
    expect(await json(await signup(env, { email, password: "fourteen chars" }))).toEqual({ error: "password_too_short" });
    expect(await json(await signup(env, { email, password: "x".repeat(257) }))).toEqual({ error: "password_too_long" });
    expect(await json(await signup(env, { email, password: `${email.split("@")[0]} is my password` }))).toEqual({ error: "password_weak" });
    expect(await json(await signup(env, { email: `a+b-${uniq()}@example.test`, password: PW }))).toEqual({ error: "plus_address" });
    expect(await json(await signup(env, { email: "not an email", password: PW }))).toMatchObject({ error: "invalid_input" });
    vi.restoreAllMocks();
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(NEW)))].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(`${sha.slice(5)}:40`));
    expect(await json(await signup(env, { email, password: NEW }))).toEqual({ error: "password_weak" });
    expect(sent).toHaveLength(0);
    expect(await env.DB.prepare("SELECT 1 FROM login_links WHERE email = ?").bind(email).first()).toBeNull();
  });

  it("checks Turnstile (the login action) when a secret is set", async () => {
    const { env, sent } = setup({ SIGNUP: "open", TURNSTILE_SECRET: "ts-secret" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).includes("turnstile") ? new Response(JSON.stringify({ success: false })) : new Response(""));
    const res = await signup(env, { email: address(), password: PW, turnstile_token: "x" });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "turnstile_failed" });
    expect(sent).toHaveLength(0);
  });

  it("an existing a+b@ account can still log in with its password", async () => {
    const { env } = setup({ SIGNUP: "open" });
    const email = `a+b-${uniq()}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
      .bind(`usr_${uniq()}`, email, await hashPassword(env, PW), Date.now()).run();
    expect((await login(env, email, PW)).status).toBe(200);
  });
});

describe("POST /api/account/signup, an existing account with no password (e.g. made with Google)", () => {
  const googleAccount = async (env: Env) => {
    const id = `usr_${uniq()}`;
    const email = address();
    const sub = `g-${uniq()}`;
    await env.DB.prepare("INSERT INTO users (id, email, google_sub, created_at) VALUES (?, ?, ?, ?)").bind(id, email, sub, Date.now()).run();
    return { id, email, sub };
  };
  const userRow = (env: Env, id: string) =>
    env.DB.prepare("SELECT password_hash, password_set_at, google_sub, session_version FROM users WHERE id = ?").bind(id)
      .first<{ password_hash: string | null; password_set_at: number | null; google_sub: string | null; session_version: number }>();

  it("gets the confirm email; the same browser's click signs in and saves the password", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const u = await googleAccount(env);
    expect((await signup(env, { email: u.email, password: PW, oauth: ID })).status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("Confirm your email to finish signing up");
    expect(sent[0].text).toMatch(new RegExp(`/login/verify#t=[A-Za-z0-9_-]+&s=1&oauth=${ID}\\b`));
    expect((await userRow(env, u.id))!.password_hash).toBeNull(); // nothing before the click
    const v = await verify(env, linkToken(sent[0]), same);
    expect(v.status).toBe(200);
    expect(await json(v)).toMatchObject({ email: u.email });
    const row = (await userRow(env, u.id))!;
    expect(row.password_hash).toMatch(/^argon2id\$/);
    expect(row.password_set_at).toBeGreaterThan(0);
    expect(row.google_sub).toBe(u.sub); // the Google link is untouched
    expect(sent.at(-1)!.subject).toBe("Your password was set");
    expect((await login(env, u.email, PW)).status).toBe(200);
  });

  it("the session the click hands back still works after the password is saved", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const u = await googleAccount(env);
    await signup(env, { email: u.email, password: PW });
    const { token } = await json<{ token: string }>(await verify(env, linkToken(sent[0]), same));
    const acct = await req(env, "/api/admin/account", { token });
    expect(acct.status).toBe(200);
    expect(await json(acct)).toMatchObject({ email: u.email, has_password: true });
  });

  it("without the browser key: password_needed and nothing set; then the right password sets it", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const u = await googleAccount(env);
    await signup(env, { email: u.email, password: PW });
    const t = linkToken(sent[0]);
    expect(await json(await verify(env, t))).toEqual({ error: "password_needed" });
    expect(await json(await verify(env, t, { password: NEW }))).toEqual({ error: "wrong_password" });
    expect((await userRow(env, u.id))!.password_hash).toBeNull();
    expect((await verify(env, t, { password: PW })).status).toBe(200);
    expect((await login(env, u.email, PW)).status).toBe(200);
  });

  it("a password set between the request and the click is left alone; the click just signs in", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const u = await googleAccount(env);
    await signup(env, { email: u.email, password: NEW });
    await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(env, PW), u.id).run();
    const before = (await userRow(env, u.id))!.password_hash;
    expect((await verify(env, linkToken(sent[0]), same)).status).toBe(200);
    expect((await userRow(env, u.id))!.password_hash).toBe(before);
    expect((await login(env, u.email, PW)).status).toBe(200);
    expect((await login(env, u.email, NEW)).status).toBe(401);
  });

  it("Google sign-in still works for the account afterwards", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const u = await googleAccount(env);
    await signup(env, { email: u.email, password: PW });
    expect((await verify(env, linkToken(sent[0]), same)).status).toBe(200);
    vi.restoreAllMocks();
    const b64 = (x: string) => btoa(x).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const start = await app.request(`${BASE}/api/account/google/start`, {}, env);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const cookie = /osc_signin=([^;]+)/.exec(start.headers.get("Set-Cookie") ?? "")![1];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ access_token: "a", expires_in: 3600, id_token: `h.${b64(JSON.stringify({ sub: u.sub, email: u.email, email_verified: true }))}.s` }), { headers: { "Content-Type": "application/json" } }));
    const res = await app.request(`${BASE}/api/account/google/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: `osc_signin=${cookie}` } }, env);
    expect(res.headers.get("Location") ?? "").toMatch(new RegExp(`^${BASE}/admin#login=`));
  });

  it("a White-label client's sign-in with no password: its ordinary client link, nothing stored", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const id = `usr_${uniq()}`;
    const email = `client-${uniq()}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, created_at, client_calendar_id) VALUES (?, ?, ?, ?)").bind(id, email, Date.now(), client.calendarId).run();
    expect((await signup(env, { email, password: PW })).status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].from.name).toBe("Client Co");
    expect(sent[0].text).not.toContain("s=1");
    const t = linkToken(sent[0]);
    const link = await env.DB.prepare("SELECT password_hash, browser_key_hash FROM login_links WHERE token_hash = ?").bind(await sha256Hex(t)).first();
    expect(link).toEqual({ password_hash: null, browser_key_hash: null });
    expect((await verify(env, t, same)).status).toBe(200);
    expect((await userRow(env, id))!.password_hash).toBeNull();
  });
});

describe("POST /api/account/signup, an address that already has an account", () => {
  it("answers the same 202, sends the ordinary log-in link, and never touches the password", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const u = await userWithPassword(env);
    const before = await hashOf(env, u.email);
    const res = await signup(env, { email: u.email.toUpperCase(), password: NEW, oauth: ID });
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("Your Open Source Calendar sign-in link");
    expect(sent[0].text).toContain("log in on Open Source Calendar");
    const t = linkToken(sent[0]);
    const link = await env.DB.prepare("SELECT password_hash FROM login_links WHERE token_hash = ?").bind(await sha256Hex(t)).first<{ password_hash: string | null }>();
    expect(link!.password_hash).toBeNull(); // nothing about the password is kept
    expect(await hashOf(env, u.email)).toBe(before);
    expect((await verify(env, t)).status).toBe(200);
    expect(await hashOf(env, u.email)).toBe(before);
    expect((await login(env, u.email, PW)).status).toBe(200);
    expect((await login(env, u.email, NEW)).status).toBe(401);
  });

  it("an account made between the request and the click keeps its own password; the link just signs in", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const email = address();
    await signup(env, { email, password: NEW });
    const id = `usr_${uniq()}`;
    await env.DB.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)").bind(id, email, await hashPassword(env, PW), Date.now()).run();
    const before = await hashOf(env, email);
    const t = linkToken(sent[0]);
    const v = await verify(env, t, same);
    expect(v.status).toBe(200);
    expect(await json(v)).toMatchObject({ email });
    expect(await hashOf(env, email)).toBe(before);
    expect((await login(env, email, PW)).status).toBe(200);
    expect((await login(env, email, NEW)).status).toBe(401);
    const link = await env.DB.prepare("SELECT password_hash FROM login_links WHERE token_hash = ?").bind(await sha256Hex(t)).first<{ password_hash: string | null }>();
    expect(link!.password_hash).toBeNull();
  });

  it("a White-label client's sign-in gets its client's log-in email, and its password stays", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const email = `client-${uniq()}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, password_hash, created_at, client_calendar_id) VALUES (?, ?, ?, ?, ?)")
      .bind(`usr_${uniq()}`, email, await hashPassword(env, PW), Date.now(), client.calendarId).run();
    const before = await hashOf(env, email);
    expect((await signup(env, { email, password: NEW })).status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].from.name).toBe("Client Co");
    expect(sent[0].text).toContain(`${BASE}/login/${client.slug}/verify#t=`);
    expect(sent[0].text).not.toContain("Open Source Calendar");
    expect((await verify(env, linkToken(sent[0]))).status).toBe(200);
    expect(await hashOf(env, email)).toBe(before);
  });
});

describe("the emailed sign-in link no longer makes accounts", () => {
  it("an unknown address gets a 'no account yet' email pointing to /signup, with no link to use", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const email = address();
    expect((await req(env, "/api/account/email-link", { json: { email } })).status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("There's no account for this address yet");
    expect(sent[0].text).toContain(`${BASE}/signup`);
    expect(sent[0].text).not.toContain("#t=");
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(email).first()).toBeNull();
    // Nothing that could sign in was stored.
    expect(await env.DB.prepare("SELECT 1 FROM login_links WHERE email = ? AND used_at IS NULL").bind(email).first()).toBeNull();
  });

  it("with sign-up by invite only, an unknown address still gets nothing", async () => {
    const { env, sent } = setup();
    expect((await req(env, "/api/account/email-link", { json: { email: address() } })).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("a valid invite still creates the account from the link", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const inv = await app.request(`${BASE}/api/setup/invites`, {
      method: "POST", headers: { Authorization: "Bearer test-setup-token", "Content-Type": "application/json" }, body: JSON.stringify({ note: "t" }),
    }, env);
    const invite = new URL((await json<{ url: string }>(inv)).url).searchParams.get("invite")!;
    const email = address();
    await req(env, "/api/account/email-link", { json: { email, invite } });
    expect(sent.at(-1)!.text).toContain("finish creating your account");
    expect((await verify(env, linkToken(sent.at(-1)!))).status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(email).first()).not.toBeNull();
  });

  it("the 'no account yet' email counts toward the per-address limit", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const email = address();
    for (let i = 0; i < 5; i++) await req(env, "/api/account/email-link", { json: { email } });
    expect(sent).toHaveLength(3);
  });
});

describe("Google sign-up with a + address", () => {
  it("makes no account (an existing one still signs in)", async () => {
    const { env } = setup({ SIGNUP: "open" });
    const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const google = async (email: string) => {
      const start = await app.request(`${BASE}/api/account/google/start`, {}, env);
      const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
      const cookie = /osc_signin=([^;]+)/.exec(start.headers.get("Set-Cookie") ?? "")![1];
      vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        new Response(JSON.stringify({ access_token: "a", expires_in: 3600, id_token: `h.${b64(JSON.stringify({ sub: `g-${uniq()}`, email, email_verified: true }))}.s` }), { headers: { "Content-Type": "application/json" } }));
      const res = await app.request(`${BASE}/api/account/google/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: `osc_signin=${cookie}` } }, env);
      vi.restoreAllMocks();
      return res.headers.get("Location") ?? "";
    };
    const plus = `x+y-${uniq()}@example.test`;
    expect(await google(plus)).toBe(`${BASE}/login?error=plus_address`);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(plus).first()).toBeNull();
    const existing = `p+q-${uniq()}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(`usr_${uniq()}`, existing, Date.now()).run();
    expect(await google(existing)).toMatch(new RegExp(`^${BASE}/admin#login=`));
  });
});

describe("the confirm click proves the clicker chose the password", () => {
  const linkRow = async (env: Env, t: string) =>
    env.DB.prepare("SELECT used_at, password_hash FROM login_links WHERE token_hash = ?").bind(await sha256Hex(t)).first<{ used_at: number | null; password_hash: string | null }>();
  const userRow = (env: Env, email: string) => env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(email).first();

  async function pendingSignup(env: Env, sent: { text: string }[]) {
    hibpClean();
    const email = address();
    expect((await signup(env, { email, password: PW })).status).toBe(202);
    return { email, t: linkToken(sent.at(-1) as never) };
  }

  it("only a hash of the browser secret is stored on the link", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const { t } = await pendingSignup(env, sent);
    const row = await env.DB.prepare("SELECT browser_key_hash FROM login_links WHERE token_hash = ?").bind(await sha256Hex(t)).first<{ browser_key_hash: string }>();
    expect(row!.browser_key_hash).toBe(await sha256Hex(KEY));
  });

  it("no secret: password_needed, nothing made, the link still unused; then the right password makes the account", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const { email, t } = await pendingSignup(env, sent);
    const res = await verify(env, t);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "password_needed" });
    expect(await userRow(env, email)).toBeNull();
    expect(await linkRow(env, t)).toMatchObject({ used_at: null });
    expect((await linkRow(env, t))!.password_hash).toMatch(/^argon2id\$/);
    const ok = await verify(env, t, { password: PW });
    expect(ok.status).toBe(200);
    expect(await json(ok)).toMatchObject({ email });
    expect((await login(env, email, PW)).status).toBe(200);
  });

  it("a wrong secret with no password: password_needed", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const { email, t } = await pendingSignup(env, sent);
    expect(await json(await verify(env, t, { browser_key: `W${"q".repeat(42)}` }))).toEqual({ error: "password_needed" });
    expect(await userRow(env, email)).toBeNull();
  });

  it("a wrong password: wrong_password, nothing made, and the right one still works after", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const { email, t } = await pendingSignup(env, sent);
    const bad = await verify(env, t, { password: NEW });
    expect(bad.status).toBe(401);
    expect(await json(bad)).toEqual({ error: "wrong_password" });
    expect(await userRow(env, email)).toBeNull();
    expect(await linkRow(env, t)).toMatchObject({ used_at: null });
    expect((await verify(env, t, { password: PW })).status).toBe(200);
    expect(await userRow(env, email)).not.toBeNull();
  });

  it("wrong tries are limited like password log-in (5 per address in 15 minutes)", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const { email, t } = await pendingSignup(env, sent);
    for (let i = 0; i < 5; i++) expect((await verify(env, t, { password: `${NEW} ${i}` })).status).toBe(401);
    const blocked = await verify(env, t, { password: PW });
    expect(blocked.status).toBe(429);
    expect(await json(blocked)).toEqual({ error: "too_many_tries" });
    expect(await userRow(env, email)).toBeNull();
  });

  it("two clicks at once with the secret: one account, one success", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const { email, t } = await pendingSignup(env, sent);
    const results = await Promise.all([verify(env, t, same), verify(env, t, same)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?").bind(email).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("log-in links and invite links ignore browser_key and password", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    const extra = { browser_key: `W${"q".repeat(42)}`, password: "not the password at all, really" };
    const u = await userWithPassword(env);
    await req(env, "/api/account/email-link", { json: { email: u.email } });
    expect((await verify(env, linkToken(sent.at(-1)!), extra)).status).toBe(200);
    const inv = await app.request(`${BASE}/api/setup/invites`, {
      method: "POST", headers: { Authorization: "Bearer test-setup-token", "Content-Type": "application/json" }, body: JSON.stringify({ note: "t" }),
    }, env);
    const invite = new URL((await json<{ url: string }>(inv)).url).searchParams.get("invite")!;
    const email = address();
    await req(env, "/api/account/email-link", { json: { email, invite } });
    expect((await verify(env, linkToken(sent.at(-1)!), extra)).status).toBe(200);
    expect(await userRow(env, email)).not.toBeNull();
  });
});

describe("limits", () => {
  it("the per-address link limit holds for sign-ups", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const email = address();
    for (let i = 0; i < 5; i++) expect((await signup(env, { email, password: PW })).status).toBe(202);
    expect(sent).toHaveLength(3);
  });

  // Last in the file: it fills the install-wide day's quota of new accounts.
  it("the daily new-account cap: no sign-up email once full, and a link from before says signups_full", async () => {
    const { env, sent } = setup({ SIGNUP: "open" });
    hibpClean();
    const early = address();
    await signup(env, { email: early, password: PW });
    expect(sent).toHaveLength(1);
    const now = Date.now();
    await env.DB.batch(Array.from({ length: NEW_ACCOUNTS_PER_DAY }, (_, i) =>
      env.DB.prepare("INSERT INTO users (id, email, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind(`usr-spfull-${i}-${uniq()}`, `spfull-${i}-${uniq()}@example.test`, now, now)));
    try {
      expect((await signup(env, { email: address(), password: PW })).status).toBe(202);
      expect(sent).toHaveLength(1);
      const v = await verify(env, linkToken(sent[0]), same);
      expect(v.status).toBe(400);
      expect(await json(v)).toEqual({ error: "signups_full" });
      expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(early).first()).toBeNull();
    } finally {
      await env.DB.prepare("DELETE FROM users WHERE id LIKE 'usr-spfull-%'").run();
    }
  });
});
