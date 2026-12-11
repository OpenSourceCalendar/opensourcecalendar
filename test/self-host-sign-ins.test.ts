// Other people's sign-ins on a self-hosted copy: OWNER_PASSWORD, plus the settings that turn accounts on (PUBLIC_URL,
// SIGNUP, PASSWORD_PEPPER, email), with billing off. The owner invites a team member and a client; each sets a
// password and opens only their own calendar. With SIGNUP = "open" a stranger's account is an ordinary account of
// its own. Storage is shared across this file and there is one owner, so the owner's calendar is made once and reused.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker/index";
import { testEnv, uniq } from "./helpers";
import { connect, consent, registerClient, startRequest } from "./oauth-helpers";
import { BASE, hibpClean, linkToken, PW, req, type Sent } from "./password-helpers";
import { billingEnv } from "./stripe-fake";

type Env = typeof testEnv;
const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
beforeEach(() => void hibpClean());
afterEach(() => vi.restoreAllMocks());

/** A self-hosted copy with accounts on and billing off (the test settings have no Stripe). */
function selfHosted(extra: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const env = {
    ...testEnv, PUBLIC_URL: BASE, SIGNUP: "invite", EMAIL_FROM: "hello@example.test",
    EMAIL: { send: vi.fn(async (m: Sent) => void sent.push(m)) }, ...extra,
  } as unknown as Env;
  return { env, sent };
}

/** The owner's session (OWNER_PASSWORD) and its own calendar, made on first use. */
async function ownerHome(env: Env) {
  const res = await req(env, "/api/admin/login", { json: { password: "test-owner-password" } });
  expect(res.status).toBe(200);
  const { token } = await json<{ token: string }>(res);
  let cal = await req(env, "/api/admin/calendar", { token });
  if (cal.status === 404) cal = await req(env, "/api/admin/calendar", { token, json: { slug: `owner-${uniq()}`, time_zone: "America/Los_Angeles" } });
  const { id, slug } = await json<{ id: string; slug: string }>(cal);
  return { token, calendarId: id, slug };
}

/** Accepts the emailed invite with a password, then signs in on the log-in page as that person. */
async function acceptAndSignIn(env: Env, mail: Sent, email: string) {
  expect(mail.to).toBe(email);
  expect(mail.text).toContain(`${BASE}/invite#t=`);
  const accepted = await req(env, "/api/account/client-invite/accept", { json: { token: linkToken(mail), password: PW } });
  expect(accepted.status).toBe(200);
  const login = await req(env, "/api/account/password-login", { json: { email, password: PW } });
  expect(login.status).toBe(200);
  return json<{ token: string; client_slug: string | null }>(login);
}

describe("GET /api/account/config", () => {
  it("says the owner password is on for a self-hosted copy", async () => {
    const { env } = selfHosted();
    expect(await json(await req(env, "/api/account/config"))).toMatchObject({ owner_password: true, passwords: true, email: true, open: false });
  });

  it("the hosted service (no OWNER_PASSWORD) says false", async () => {
    const env = billingEnv({ OWNER_PASSWORD: undefined, EMAIL: { send: vi.fn() } });
    expect(await json(await req(env, "/api/account/config"))).toMatchObject({ owner_password: false });
  });
});

describe("the owner gives people their own sign-in", () => {
  it("a team member: invited, sets a password, signs in on their page and opens only their calendar", async () => {
    const { env, sent } = selfHosted();
    const o = await ownerHome(env);
    const team = await json<{ can_invite: boolean; team_on: boolean }>(await req(env, "/api/admin/team", { token: o.token }));
    expect(team).toMatchObject({ can_invite: true, team_on: true });
    const sam = await json<{ id: string; slug: string }>(await req(env, "/api/admin/team/members", { token: o.token, json: { name: "Sam", email: "" } }));
    const email = `sam-${uniq()}@example.test`;
    expect((await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: o.token, json: { email } })).status).toBe(200);
    const s = await acceptAndSignIn(env, sent.at(-1)!, email);
    expect(s.client_slug).toBe(sam.slug);
    // Their sign-in page carries the business's look.
    expect((await req(env, `/api/account/login-page/${sam.slug}`)).status).toBe(200);
    // Their own calendar, whatever they ask for; never the owner's or the owner's client list.
    for (const headers of [{}, { client: o.calendarId }]) {
      expect((await json<{ id: string }>(await req(env, "/api/admin/calendar", { token: s.token, ...headers }))).id).toBe(sam.id);
    }
    expect((await req(env, "/api/admin/clients", { token: s.token })).status).toBe(403);
    expect((await req(env, "/api/admin/team", { token: s.token })).status).toBe(409); // a member's calendar has no team
  });

  it("a client: added, invited, sets a password, signs in on its page and opens only its calendar", async () => {
    const { env, sent } = selfHosted();
    const o = await ownerHome(env);
    const added = await req(env, "/api/admin/clients", {
      token: o.token, json: { business_name: "Kim's Salon", slug: `kim-${uniq()}`, time_zone: "America/Los_Angeles", owner_email: "kim@example.test" },
    });
    expect(added.status).toBe(201);
    const kim = await json<{ id: string; slug: string }>(added);
    const list = await json<{ can_invite: boolean; limit: number | null }>(await req(env, "/api/admin/clients", { token: o.token }));
    expect(list).toMatchObject({ can_invite: true, limit: null });
    const email = `kim-${uniq()}@example.test`;
    expect((await req(env, `/api/admin/clients/${kim.id}/invite`, { token: o.token, json: { email } })).status).toBe(200);
    const s = await acceptAndSignIn(env, sent.at(-1)!, email);
    expect(s.client_slug).toBe(kim.slug);
    for (const headers of [{}, { client: o.calendarId }]) {
      expect((await json<{ id: string }>(await req(env, "/api/admin/calendar", { token: s.token, ...headers }))).id).toBe(kim.id);
    }
    expect((await req(env, "/api/admin/clients", { token: s.token })).status).toBe(403);
    expect((await req(env, "/api/admin/billing", { token: s.token })).status).toBe(403);
  });

  it("a team member's sign-in may connect an AI app; a client's may not", async () => {
    const { env, sent } = selfHosted();
    const o = await ownerHome(env);
    const sam = await json<{ id: string }>(await req(env, "/api/admin/team/members", { token: o.token, json: { name: "Sam B", email: "" } }));
    const samEmail = `samb-${uniq()}@example.test`;
    await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: o.token, json: { email: samEmail } });
    const member = await acceptAndSignIn(env, sent.at(-1)!, samEmail);
    const got = await connect(env, member.token);
    const samUser = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(samEmail).first<string>("id");
    expect(await env.DB.prepare("SELECT app_id, user_id FROM oauth_grants WHERE id = ?").bind(got.grantId).first())
      .toEqual({ app_id: "app_hosted", user_id: samUser });

    const kim = await json<{ id: string }>(await req(env, "/api/admin/clients", {
      token: o.token, json: { business_name: "Kim B", slug: `kimb-${uniq()}`, time_zone: "America/Los_Angeles", owner_email: "kimb@example.test" },
    }));
    const kimEmail = `kimb-${uniq()}@example.test`;
    await req(env, `/api/admin/clients/${kim.id}/invite`, { token: o.token, json: { email: kimEmail } });
    const client = await acceptAndSignIn(env, sent.at(-1)!, kimEmail);
    const { clientId, redirectUri } = await registerClient({}, { env });
    const { request } = await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: redirectUri }));
    expect((await consent(env, client.token, { request, allow: true })).status).toBe(403);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?").bind(clientId).first("n")).toBe(0);
  });
});

describe("open sign-up on a self-hosted copy", () => {
  /** Signs a stranger up with a password and opens the confirm link in the same browser; their session token. */
  async function stranger(env: Env, sent: Sent[], oauth?: string) {
    const email = `stranger-${uniq()}@example.test`;
    const browserKey = "k".repeat(43);
    const res = await req(env, "/api/account/signup", { json: { email, password: PW, browser_key: browserKey, ...(oauth && { oauth }) } });
    expect(res.status).toBe(202);
    const mail = sent.at(-1)!;
    expect(mail.to).toBe(email);
    if (oauth) expect(mail.text).toContain(`&oauth=${oauth}`);
    const verified = await req(env, "/api/account/email-link/verify", { json: { token: linkToken(mail), browser_key: browserKey } });
    expect(verified.status).toBe(200);
    return (await json<{ token: string }>(verified)).token;
  }

  it("a stranger's account gets its own calendar with every feature, and can't see the owner's", async () => {
    const { env, sent } = selfHosted({ SIGNUP: "open" });
    const o = await ownerHome(env);
    const ownerClient = await json<{ id: string }>(await req(env, "/api/admin/clients", {
      token: o.token, json: { business_name: "Owner's client", slug: `oc-${uniq()}`, time_zone: "America/Los_Angeles", owner_email: "oc@example.test" },
    }));
    const ownerMember = await json<{ id: string }>(await req(env, "/api/admin/team/members", { token: o.token, json: { name: "Ola", email: "" } }));

    const token = await stranger(env, sent);
    expect(await json(await req(env, "/api/admin/account", { token }))).toMatchObject({ role: "account" });
    // The set-up form: a calendar of its own.
    const made = await req(env, "/api/admin/calendar", { token, json: { slug: `new-${uniq()}`, time_zone: "America/New_York" } });
    expect(made.status).toBe(201);
    const mine = await json<{ id: string }>(made);
    // Every feature: no plan, nothing switched off, a team and clients of its own.
    expect(await json(await req(env, "/api/admin/billing", { token }))).toEqual({ enabled: false });
    const cal = await json<{ access: Record<string, unknown> }>(await req(env, "/api/admin/calendar", { token }));
    // footer_hidden false: the "Powered by" footer stays the calendar's own setting, never forced either way.
    expect(cal.access).toMatchObject({ paused: false, reminders: true, google_busy: true, footer_hidden: false, free: false, mcp_public_default: true });
    expect((await req(env, "/api/admin/team/members", { token, json: { name: "Pat", email: "" } })).status).toBe(201);
    expect((await req(env, "/api/admin/clients", { token, json: { business_name: "Their client", slug: `tc-${uniq()}`, time_zone: "America/New_York", owner_email: "tc@example.test" } })).status).toBe(201);

    // None of the owner's calendars, clients or team.
    const theirs = await json<{ calendars: { id: string }[] }>(await req(env, "/api/admin/clients", { token }));
    const ids = theirs.calendars.map((c) => c.id);
    expect(ids).toContain(mine.id);
    for (const id of [o.calendarId, ownerClient.id, ownerMember.id]) expect(ids).not.toContain(id);
    for (const client of [o.calendarId, ownerClient.id]) expect((await req(env, "/api/admin/calendar", { token, client })).status).not.toBe(200);
    expect((await app.request(`${BASE}/api/admin/calendar`, { headers: { Authorization: `Session ${token}`, "X-Member": ownerMember.id } }, env)).status).not.toBe(200);
    // And the owner's list is unchanged by the stranger.
    const ownerIds = (await json<{ calendars: { id: string }[] }>(await req(env, "/api/admin/clients", { token: o.token }))).calendars.map((c) => c.id);
    expect(ownerIds).not.toContain(mine.id);
  });

  it("the Allow page's \"Create a free account\": sign up, confirm, set up the calendar, then allow", async () => {
    const { env, sent } = selfHosted({ SIGNUP: "open" });
    const { clientId, redirectUri } = await registerClient({}, { env });
    const { request } = await json<{ request: string }>(await startRequest(env, { client_id: clientId, redirect_uri: redirectUri }));
    const token = await stranger(env, sent, request);
    const view = (t: string) => app.request(`${BASE}/api/oauth/request/view`, {
      method: "POST", headers: { Authorization: `Session ${t}`, "Content-Type": "application/json" }, body: JSON.stringify({ request }),
    }, env);
    expect(await json(await view(token))).toMatchObject({ can_allow: false, reason: "no_calendar", can_setup: true });
    expect((await req(env, "/api/admin/calendar", { token, json: { slug: `ai-${uniq()}`, time_zone: "America/New_York" } })).status).toBe(201);
    expect(await json(await view(token))).toMatchObject({ can_allow: true });
    expect((await consent(env, token, { request, allow: true })).status).toBe(200);
    const userId = await env.DB.prepare("SELECT user_id FROM oauth_grants WHERE client_id = ?").bind(clientId).first<string>("user_id");
    expect(userId).not.toBe("owner");
    expect(userId).toMatch(/^usr_/);
  });
});
