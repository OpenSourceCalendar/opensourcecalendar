// Google sign-in started from the Allow page (/oauth/authorize): the pending request's id rides in the signed state
// and the callback goes back to the Allow page, signed in or with the error, never to /admin or /login.
import { afterEach, describe, expect, it, vi } from "vitest";
import { signSignInState, verifySignInState } from "../src/worker/accounts/signin-state";
import { app } from "../src/worker/index";
import { toBase64Url } from "../src/worker/lib/ids";
import { testEnv, uniq } from "./helpers";
import { randomIp, registerClient, startRequest } from "./oauth-helpers";
import { adminCall, billingEnv, clientCalendar, clientUser, hostedAccount, setBilling } from "./stripe-fake";

const BOOK = "https://book.example.test";
const SECRET = "test-session-secret";
type Env = typeof testEnv;
type Json = Record<string, unknown>;
const json = <T = Json>(res: Response) => res.json() as Promise<T>;

afterEach(() => vi.restoreAllMocks());

/** A real pending request's id (orq_…). */
async function pending(env: Env): Promise<string> {
  const { clientId, redirectUri } = await registerClient({}, { env });
  const res = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, resource: `${BOOK}/mcp` });
  expect(res.status).toBe(200);
  return (await json<{ request: string }>(res)).request;
}

const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const idToken = (claims: Json) => `h.${b64(JSON.stringify(claims))}.s`;

function fakeGoogle(claims: Json) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "a", expires_in: 3600, id_token: idToken(claims) }), { headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected", { status: 500 });
  });
}

/** GET /api/account/google/start with `query`; the state and cookie Google would carry back. */
async function start(env: Env, query: string) {
  const res = await app.request(`${BOOK}/api/account/google/start${query}`, {}, env);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("Location")!);
  expect(loc.origin).toBe("https://accounts.google.com");
  const cookie = /osc_signin=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1];
  return { state: loc.searchParams.get("state")!, cookie };
}

async function callback(env: Env, state: string, cookie: string | undefined, code: string | null = "c") {
  const q = `${code === null ? "" : `code=${code}&`}state=${encodeURIComponent(state)}`;
  const res = await app.request(`${BOOK}/api/account/google/callback?${q}`, { headers: cookie ? { Cookie: `osc_signin=${cookie}` } : {} }, env);
  expect(res.status).toBe(302);
  return res.headers.get("Location") ?? "";
}

/** Start from the Allow page, sign in to Google as `claims`, and return where the callback sends the browser. */
async function signIn(env: Env, id: string, claims: Json) {
  const { state, cookie } = await start(env, `?oauth=${id}`);
  fakeGoogle(claims);
  const loc = await callback(env, state, cookie);
  vi.restoreAllMocks();
  return loc;
}

const allowPage = (id: string) => `${BOOK}/oauth/authorize?request=${id}`;
const tokenIn = (loc: string) => loc.split("#login=")[1].split("&")[0];

/** POST /api/oauth/request/view as the Allow page sends it. */
const view = (env: Env, id: string, token: string) =>
  app.request(`${BOOK}/api/oauth/request/view`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": randomIp(), Authorization: `Session ${token}` },
    body: JSON.stringify({ request: id }),
  }, env);

/** A member of an account's own team (Teams plan), with a sign-in of their own (no Google yet). */
async function ownMember(env: Env) {
  const a = await hostedAccount(env);
  await setBilling(env, a.userId, { plan: "teams", status: "active" });
  const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
  await env.DB.prepare("UPDATE calendars SET branding = ? WHERE id = ?").bind(JSON.stringify({ business_name: "Sam's Pipes" }), sam.id).run();
  return { a, member: sam, user: await clientUser(env, sam.id) };
}

/** HMAC-signs any payload the way signin-state does, so a "forged" state is one with a valid signature. */
async function signRaw(payload: Json): Promise<string> {
  const enc = new TextEncoder();
  const p = toBase64Url(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`google-signin:${p}`)));
  return `${p}.${toBase64Url(sig)}`;
}

const ID = `orq_${"A".repeat(43)}`;

describe("the signed state's request id", () => {
  it("round-trips with and without it", async () => {
    const now = Date.now();
    expect(await verifySignInState(SECRET, await signSignInState(SECRET, "n", null, now), now))
      .toEqual({ nonce: "n", inviteHash: null, member: null, oauth: null });
    expect(await verifySignInState(SECRET, await signSignInState(SECRET, "n", null, now, null, ID), now))
      .toEqual({ nonce: "n", inviteHash: null, member: null, oauth: ID });
  });

  it("drops an id of the wrong shape when signing", async () => {
    const now = Date.now();
    for (const bad of ["", "orq_short", `orq_${"A".repeat(42)}`, `orq_${"A".repeat(44)}`, `orq_${"A".repeat(42)}.`, `xrq_${"A".repeat(43)}`, `orq_${"A".repeat(42)}/`, `/evil#${ID}`]) {
      const s = await verifySignInState(SECRET, await signSignInState(SECRET, "n", null, now, null, bad), now);
      expect(s?.oauth).toBeNull();
    }
  });

  it("refuses a signed state whose id is malformed, and one too long", async () => {
    const now = Date.now();
    const exp = now + 60_000;
    expect(await verifySignInState(SECRET, await signRaw({ n: "n", i: null, m: null, o: ID, exp }), now)).toMatchObject({ oauth: ID });
    for (const o of ["https://evil.example/", `orq_${"A".repeat(42)}`, 42, { x: 1 }, `${ID}&x=1`]) {
      expect(await verifySignInState(SECRET, await signRaw({ n: "n", i: null, m: null, o, exp }), now)).toBeNull();
    }
    expect(await verifySignInState(SECRET, await signRaw({ n: "n", i: null, m: null, o: null, exp }), now)).toMatchObject({ oauth: null });
    // Over the 1024-character cap, even with a good signature.
    const long = await signRaw({ n: "n".repeat(900), i: null, m: null, o: ID, exp });
    expect(long.length).toBeGreaterThan(1024);
    expect(await verifySignInState(SECRET, long, now)).toBeNull();
  });
});

describe("GET /api/account/google/start?oauth=", () => {
  it("puts a well-formed id in the state, and drops the invite and member page beside it", async () => {
    const env = billingEnv();
    const id = await pending(env);
    const { state } = await start(env, `?oauth=${id}&invite=abc&member=some-member`);
    expect(await verifySignInState(SECRET, state, Date.now())).toMatchObject({ oauth: id, inviteHash: null, member: null });
  });

  it("drops an id of the wrong shape", async () => {
    const env = billingEnv();
    const { state } = await start(env, `?oauth=${encodeURIComponent("https://evil.example/")}`);
    expect(await verifySignInState(SECRET, state, Date.now())).toMatchObject({ oauth: null });
  });
});

describe("the callback with a request id", () => {
  it("signs an existing owner in and goes back to the Allow page", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const id = await pending(env);
    const loc = await signIn(env, id, { sub: `g-${uniq()}`, email: `${a.userId}@example.test`, email_verified: true });
    expect(loc).toMatch(new RegExp(`^${allowPage(id).replace(/[?]/g, "\\?")}#login=[^&#]+$`));
    const shown = await view(env, id, tokenIn(loc));
    expect(shown.status).toBe(200);
    expect(await json(shown)).toMatchObject({ email: `${a.userId}@example.test`, can_allow: true });
  });

  it("every failure goes back to the Allow page with the error, never /login", async () => {
    const env = billingEnv();
    const id = await pending(env);
    const fail = (code: string) => `${allowPage(id)}&error=${code}`;
    const { state, cookie } = await start(env, `?oauth=${id}`);
    fakeGoogle({ sub: `g-${uniq()}`, email: `x-${uniq()}@example.test`, email_verified: true });
    expect(await callback(env, state, undefined)).toBe(fail("expired"));
    expect(await callback(env, state, "wrong")).toBe(fail("expired"));
    expect(await callback(env, state, cookie, null)).toBe(fail("cancelled"));
    vi.restoreAllMocks();
    // An unverified email.
    expect(await signIn(env, id, { sub: `g-${uniq()}`, email: `x-${uniq()}@example.test` })).toBe(fail("google"));
    // Sign-up by invite only: an unknown Google account.
    expect(await signIn(env, id, { sub: `g-${uniq()}`, email: `x-${uniq()}@example.test`, email_verified: true })).toBe(fail("no_account"));
    // An owner whose sign-in is linked to another Google account.
    const a = await hostedAccount(env);
    await env.DB.prepare("UPDATE users SET google_sub = ? WHERE id = ?").bind(`g-other-${uniq()}`, a.userId).run();
    expect(await signIn(env, id, { sub: `g-${uniq()}`, email: `${a.userId}@example.test`, email_verified: true })).toBe(fail("google_mismatch"));
  });

  it("a member of an own team with Google lands on the Allow page with the member's calendar", async () => {
    const env = billingEnv();
    const { member, user } = await ownMember(env);
    const sub = `g-${uniq()}`;
    const id = await pending(env);
    const loc = await signIn(env, id, { sub, email: user.email, email_verified: true });
    expect(loc.startsWith(`${allowPage(id)}#login=`)).toBe(true);
    // The member's own sign-in page comes along, for a later "sign in again".
    const slug = await env.DB.prepare("SELECT slug FROM calendars WHERE id = ?").bind(member.id).first<string>("slug");
    expect(loc.endsWith(`&page=${slug}`)).toBe(true);
    expect(await json(await view(env, id, tokenIn(loc)))).toMatchObject({ business: "Sam's Pipes", email: user.email, can_allow: true });
    const row = await env.DB.prepare("SELECT google_sub FROM users WHERE id = ?").bind(user.userId).first<{ google_sub: string }>();
    expect(row!.google_sub).toBe(sub);
    // Next time, found by the Google id.
    const again = await signIn(env, id, { sub, email: user.email, email_verified: true });
    expect(again.startsWith(`${allowPage(id)}#login=`)).toBe(true);
  });

  it("a member whose sign-in has another Google account: google_mismatch", async () => {
    const env = billingEnv();
    const { user } = await ownMember(env);
    await env.DB.prepare("UPDATE users SET google_sub = ? WHERE id = ?").bind(`g-other-${uniq()}`, user.userId).run();
    const id = await pending(env);
    expect(await signIn(env, id, { sub: `g-${uniq()}`, email: user.email, email_verified: true })).toBe(`${allowPage(id)}&error=google_mismatch`);
  });

  it("a White-label client and a client's team member: client_account, no session, nothing linked", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const client = await clientCalendar(env, a.userId);
    const clientSignIn = await clientUser(env, client.calendarId);
    const kim = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Kim", email: "" }, client: client.calendarId }));
    const kimSignIn = await clientUser(env, kim.id);
    for (const who of [clientSignIn, kimSignIn]) {
      const id = await pending(env);
      const loc = await signIn(env, id, { sub: `g-${uniq()}`, email: who.email, email_verified: true });
      expect(loc).toBe(`${allowPage(id)}&error=client_account`);
      const row = await env.DB.prepare("SELECT google_sub FROM users WHERE id = ?").bind(who.userId).first<{ google_sub: string | null }>();
      expect(row!.google_sub).toBeNull();
    }
    // Found by an already-linked Google id: refused the same way.
    const sub = `g-${uniq()}`;
    await env.DB.prepare("UPDATE users SET google_sub = ? WHERE id = ?").bind(sub, kimSignIn.userId).run();
    const id = await pending(env);
    expect(await signIn(env, id, { sub, email: `other-${uniq()}@example.test`, email_verified: true })).toBe(`${allowPage(id)}&error=client_account`);
  });

  it("a new Google account with sign-up open: made, signed in, back on the Allow page (no calendar yet)", async () => {
    const env = billingEnv({ SIGNUP: "open" });
    const id = await pending(env);
    const address = `new-${uniq()}@example.test`;
    const loc = await signIn(env, id, { sub: `g-${uniq()}`, email: address, email_verified: true });
    expect(loc.startsWith(`${allowPage(id)}#login=`)).toBe(true);
    expect(await json(await view(env, id, tokenIn(loc)))).toMatchObject({ email: address, can_allow: false, reason: "no_calendar" });
  });

  it("a new Google account with sign-up closed: no_account, nothing made", async () => {
    const env = billingEnv();
    const id = await pending(env);
    const address = `new-${uniq()}@example.test`;
    expect(await signIn(env, id, { sub: `g-${uniq()}`, email: address, email_verified: true })).toBe(`${allowPage(id)}&error=no_account`);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(address).first()).toBeNull();
  });
});

describe("the callback without a request id", () => {
  it("is unchanged: /admin on success, /login on failure, a member refused", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { state, cookie } = await start(env, "");
    fakeGoogle({ sub: `g-${uniq()}`, email: `${a.userId}@example.test`, email_verified: true });
    expect(await callback(env, state, cookie)).toMatch(new RegExp(`^${BOOK}/admin#login=`));
    vi.restoreAllMocks();
    const { user } = await ownMember(env);
    const g = await start(env, "");
    fakeGoogle({ sub: `g-${uniq()}`, email: user.email, email_verified: true });
    expect(await callback(env, g.state, g.cookie)).toBe(`${BOOK}/login?error=client_account`);
  });
});
