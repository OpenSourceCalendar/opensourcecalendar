import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { signSession } from "../src/worker/lib/session";
import { HOSTED_APP } from "../src/worker/auth";
import { app } from "../src/worker/index";
import { adminCall, clientCalendar, clientUser, hostedAccount, setBilling } from "./stripe-fake";
import { BASE, hibpClean, linkToken, PW, req, setup, userWithPassword } from "./password-helpers";
import { uniq } from "./helpers";

const json = async <T>(res: Response) => (await res.json()) as T;
beforeEach(() => void hibpClean());
afterEach(() => vi.restoreAllMocks());

describe("a client's own sign-in", () => {
  it("always gets its own calendar, whatever X-Client says", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const mine = await clientCalendar(env, a.userId);
    const other = await clientCalendar(env, a.userId);
    const u = await clientUser(env, mine.calendarId);
    for (const client of [undefined, a.calendarId, other.calendarId, "cal_nope"]) {
      expect((await json<{ id: string }>(await req(env, "/api/admin/calendar", { token: u.token, client }))).id).toBe(mine.calendarId);
    }
  });

  it("every owner route (all of mountApi) acts on its own calendar, even with another calendar's X-Client", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const mine = await clientCalendar(env, a.userId);
    const other = await clientCalendar(env, a.userId);
    const u = await clientUser(env, mine.calendarId);
    // The agency makes the two calendars different, so "the same answer as the agency viewing mine" proves which one
    // the client's call acted on.
    const asAgency = (client: string, path: string, init: { method?: string; json?: unknown } = {}) => req(env, `/api/admin${path}`, { ...init, token: a.token, client });
    const asClient = (path: string, init: { method?: string; json?: unknown } = {}) => req(env, `/api/admin${path}`, { ...init, token: u.token, client: other.calendarId });
    const week = (open: number[]) => [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: open.includes(weekday), start_min: 540, end_min: 1020, breaks: [] }));
    const date = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const svc = (await json<{ id: string }>(await asAgency(mine.calendarId, "/services", { json: { name: "Mine svc", duration_min: 30 } }))).id;
    const otherSvc = (await json<{ id: string }>(await asAgency(other.calendarId, "/services", { json: { name: "Other svc", duration_min: 30 } }))).id;
    await asAgency(mine.calendarId, "/availability/weekly", { method: "PUT", json: { days: week([0, 1, 2, 3, 4, 5, 6]) } });
    const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
    await asAgency(other.calendarId, "/availability/weekly", { method: "PUT", json: { days: week([dow]) } });
    await asAgency(mine.calendarId, "/customers", { json: { first_name: "Mona", phone: "5035550111" } });
    await asAgency(other.calendarId, "/customers", { json: { first_name: "Olga", phone: "5035550122" } });
    await asAgency(other.calendarId, "/reminders", { json: { at: `${date}T18:00:00.000Z`, title: "Other reminder" } });
    await asAgency(other.calendarId, "/calendar", { method: "PATCH", json: { branding: { business_name: "Other Co" } } });
    // A booking on the other calendar only, so /appointments differs between the two.
    const otherSlots = (await json<{ slots: string[] }>(await asAgency(other.calendarId, `/slots?service_id=${otherSvc}&date=${date}`))).slots;
    const booked = await asAgency(other.calendarId, "/appointments", { json: { service_id: otherSvc, start: otherSlots[0], customer: { first_name: "Olga", phone: "5035550122" } } });
    expect(booked.status).toBe(201);
    // /google can't easily differ (neither calendar is connected); it stays in the list as a status check.

    for (const path of [
      "/calendar", "/services", "/availability", "/customers", "/dashboard", "/google",
      `/reminders?from=${date}T00:00:00.000Z&to=${date}T23:59:59.000Z`,
      `/slots?service_id=${svc}&date=${date}`,
      `/appointments?from=${date}T00:00:00.000Z&to=${date}T23:59:59.000Z`,
    ]) {
      const theirs = await asClient(path);
      expect(theirs.status, path).toBe(200);
      expect(await theirs.json(), path).toEqual(await (await asAgency(mine.calendarId, path)).json());
    }

    // Writes land on its own calendar too: a service, and an image (images is the last mountApi route).
    await asClient("/services", { json: { name: "Drain check", duration_min: 30 } });
    const names = async (client: string) => (await json<{ services: { name: string }[] }>(await asAgency(client, "/services"))).services.map((s) => s.name);
    expect(await names(mine.calendarId)).toContain("Drain check");
    expect(await names(other.calendarId)).not.toContain("Drain check");
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]); // as in images.test.ts
    const up = await app.request(`${BASE}/api/admin/images/logo`, {
      method: "PUT", headers: { Authorization: `Session ${u.token}`, "X-Client": other.calendarId, "Content-Type": "image/png" }, body: PNG,
    }, env);
    expect(up.ok).toBe(true);
    const logo = async (client: string) => (await json<{ branding: { logo_url: string | null } }>(await asAgency(client, "/calendar"))).branding.logo_url;
    expect(await logo(mine.calendarId)).not.toBeNull();
    expect(await logo(other.calendarId)).toBeNull();
  });

  it("is refused (403) on billing, the client list, invites and making a calendar", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const mine = await clientCalendar(env, a.userId);
    const u = await clientUser(env, mine.calendarId);
    const calls: [string, { method?: string; json?: unknown }][] = [
      ["/api/admin/billing", {}],
      ["/api/admin/billing/checkout", { json: { plan: "pro", interval: "month" } }],
      ["/api/admin/billing/portal", { method: "POST" }],
      ["/api/admin/clients", {}],
      ["/api/admin/clients", { json: { business_name: "X", slug: "x-client-abc", time_zone: "America/Los_Angeles", owner_email: "x@example.test" } }],
      [`/api/admin/clients/${mine.calendarId}/invite`, { json: { email: "x@example.test" } }],
      [`/api/admin/clients/${mine.calendarId}/sign-in`, { method: "DELETE" }],
      ["/api/admin/calendar", { json: { slug: "my-own-free-cal", time_zone: "America/Los_Angeles" } }],
    ];
    for (const [path, init] of calls) {
      const res = await req(env, path, { ...init, token: u.token });
      expect(res.status, `${init.method ?? (init.json ? "POST" : "GET")} ${path}`).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });

  it("is signed out at once when its version moves on; a token without a version counts as version 0", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const old = await signSession("test-session-secret", { a: HOSTED_APP, u: a.userId }, Date.now(), 60_000);
    expect((await req(env, "/api/admin/calendar", { token: old })).status).toBe(200);
    await env.DB.prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?").bind(a.userId).run();
    expect((await req(env, "/api/admin/calendar", { token: old })).status).toBe(401);
    expect((await req(env, "/api/admin/calendar", { token: a.token })).status).toBe(401);
  });

  it("is signed out at once when its sign-in is deleted", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const mine = await clientCalendar(env, a.userId);
    const u = await clientUser(env, mine.calendarId);
    expect((await req(env, "/api/admin/calendar", { token: u.token })).status).toBe(200);
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(u.userId).run();
    expect((await req(env, "/api/admin/calendar", { token: u.token })).status).toBe(401);
  });

  it("the agency still reaches its billing and clients", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    expect((await req(env, "/api/admin/billing", { token: a.token })).status).toBe(200);
    expect((await req(env, "/api/admin/clients", { token: a.token })).status).toBe(200);
  });
});

describe("invites", () => {
  const invite = (env: Parameters<typeof req>[0], token: string, id: string, email: string) =>
    req(env, `/api/admin/clients/${id}/invite`, { token, json: { email } });
  const clientEmail = () => `client-${uniq()}@example.test`;

  it("creates the client's sign-in and emails a link in the client's name", async () => {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const address = clientEmail();
    const res = await invite(env, a.token, c.calendarId, address);
    expect(res.status).toBe(200);
    expect((await json<{ signin: { status: string; email: string } }>(res)).signin).toMatchObject({ status: "invited", email: address });
    const mail = sent.at(-1)!;
    expect(mail.to).toBe(address);
    expect(mail.from.name).toBe("Client Co");
    expect(mail.subject).toBe("Your booking calendar is ready — set your password");
    expect(mail.text).toContain("https://book.example.test/invite#t=");
    expect(mail.text + mail.html).not.toMatch(/open source calendar/i);
  });

  it("escapes the business name in the email", async () => {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    await env.DB.prepare("UPDATE calendars SET branding = ? WHERE id = ?").bind(JSON.stringify({ business_name: "<b>Evil</b> & Co" }), c.calendarId).run();
    expect((await invite(env, a.token, c.calendarId, clientEmail())).status).toBe(200);
    expect(sent.at(-1)!.html).not.toContain("<b>Evil</b>");
    expect(sent.at(-1)!.html).toContain("&#60;b&#62;Evil");
  });

  it("the client list shows each client's sign-in and notification email", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const d = await clientCalendar(env, a.userId);
    const address = clientEmail();
    await invite(env, a.token, c.calendarId, address);
    const list = await json<{ calendars: { id: string; signin: { status: string; email: string | null }; notification_email: string }[] }>(await req(env, "/api/admin/clients", { token: a.token }));
    expect(list.calendars.find((x) => x.id === c.calendarId)!.signin).toMatchObject({ status: "invited", email: address });
    expect(list.calendars.find((x) => x.id === d.calendarId)!.signin).toEqual({ status: "not_invited", email: null, last_login_at: null });
  });

  it("refuses an email that already has an account here, another agency's client, and the agency's own calendar", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const theirs = await clientCalendar(env, b.userId);
    expect(await json(await invite(env, a.token, c.calendarId, `${b.userId}@example.test`))).toEqual({ error: "email_in_use" });
    expect((await invite(env, a.token, theirs.calendarId, clientEmail())).status).toBe(404);
    expect((await invite(env, a.token, a.calendarId, clientEmail())).status).toBe(404);
    expect((await req(env, `/api/admin/clients/${theirs.calendarId}/sign-in`, { token: a.token, method: "DELETE" })).status).toBe(404);
  });

  it("before the first sign-in the address can change; after it, only the same address", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const first = clientEmail();
    await invite(env, a.token, c.calendarId, first);
    const second = clientEmail();
    expect((await invite(env, a.token, c.calendarId, second)).status).toBe(200);
    await env.DB.prepare("UPDATE users SET last_login_at = ? WHERE client_calendar_id = ?").bind(Date.now(), c.calendarId).run();
    expect(await json(await invite(env, a.token, c.calendarId, clientEmail()))).toEqual({ error: "signed_in" });
    expect((await invite(env, a.token, c.calendarId, second)).status).toBe(200);
  });

  it("a resend revokes the older invite and stores the address it went to", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const address = clientEmail();
    await invite(env, a.token, c.calendarId, address);
    await invite(env, a.token, c.calendarId, address);
    const rows = (await env.DB.prepare(
      "SELECT email, revoked_at FROM client_invites WHERE user_id = (SELECT id FROM users WHERE client_calendar_id = ?) ORDER BY created_at, rowid",
    ).bind(c.calendarId).all<{ email: string; revoked_at: number | null }>()).results;
    expect(rows.map((r) => [r.email, r.revoked_at !== null])).toEqual([[address, true], [address, false]]);
  });

  it("20 invites an hour per agency, refused ones included, and Remove sign-in doesn't reset it", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    for (let i = 0; i < 19; i++) expect((await invite(env, a.token, c.calendarId, `${a.userId}@example.test`)).status).toBe(409);
    await req(env, `/api/admin/clients/${c.calendarId}/sign-in`, { token: a.token, method: "DELETE" });
    expect((await invite(env, a.token, c.calendarId, `${a.userId}@example.test`)).status).toBe(409);
    expect(await json(await invite(env, a.token, c.calendarId, clientEmail()))).toEqual({ error: "too_many_invites" });
  });

  it("two invites at once for one client never fail with a 500", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const all = await Promise.all([invite(env, a.token, c.calendarId, clientEmail()), invite(env, a.token, c.calendarId, clientEmail())]);
    for (const r of all) expect([200, 409]).toContain(r.status);
    const open = (await env.DB.prepare(
      `SELECT i.email AS email, u.email AS current FROM client_invites i JOIN users u ON u.id = i.user_id
       WHERE u.client_calendar_id = ? AND i.used_at IS NULL AND i.revoked_at IS NULL`,
    ).bind(c.calendarId).all<{ email: string; current: string }>()).results;
    expect(open).toHaveLength(1);
    expect(open[0].email).toBe(open[0].current);
  });

  it("a client's own sign-in can't send invites or remove sign-ins", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    expect((await invite(env, u.token, c.calendarId, clientEmail())).status).toBe(403);
    expect((await req(env, `/api/admin/clients/${c.calendarId}/sign-in`, { token: u.token, method: "DELETE" })).status).toBe(403);
  });

  it("Remove sign-in signs the client out at once and keeps the calendar; inviting again works", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    expect((await req(env, `/api/admin/clients/${c.calendarId}/sign-in`, { token: a.token, method: "DELETE" })).status).toBe(204);
    expect((await req(env, "/api/admin/calendar", { token: u.token })).status).toBe(401);
    expect((await req(env, "/api/admin/calendar", { token: a.token, client: c.calendarId })).status).toBe(200);
    expect((await invite(env, a.token, c.calendarId, u.email)).status).toBe(200);
  });
});

describe("what the screens need to know", () => {
  it("/account says who this is", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    expect(await json(await req(env, "/api/admin/account", { token: a.token }))).toEqual({ email: `${a.userId}@example.test`, role: "account", has_password: false });
    expect(await json(await req(env, "/api/admin/account", { token: u.token })))
      .toEqual({ email: u.email, role: "client", has_password: false, business_name: "Client Co", login_path: `/login/${c.slug}`, own_team: false });
  });

  it("/account says whether a team member's sign-in is on the account's own team", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const c = await clientCalendar(env, a.userId);
    const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
    const kim = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Kim", email: "" }, client: c.calendarId }));
    const own = await clientUser(env, sam.id);
    const clients = await clientUser(env, kim.id);
    const client = await clientUser(env, c.calendarId);
    expect(await json(await req(env, "/api/admin/account", { token: own.token }))).toMatchObject({ role: "client", own_team: true });
    expect(await json(await req(env, "/api/admin/account", { token: clients.token }))).toMatchObject({ role: "client", own_team: false });
    expect(await json(await req(env, "/api/admin/account", { token: client.token }))).toMatchObject({ role: "client", own_team: false });
    expect(await json(await req(env, "/api/admin/account", { token: a.token }))).toEqual({ email: `${a.userId}@example.test`, role: "account", has_password: false });
  });

  it("/calendar says whether a client is paused", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    const access = async () => (await json<{ access: { paused: boolean } }>(await req(env, "/api/admin/calendar", { token: u.token }))).access;
    // No billing row: the agency isn't on White-label. `free` describes the agency's own plan, so a client never sees it.
    expect(await access()).toEqual({ paused: true, reminders: true, google_busy: false, footer_hidden: true, free: false, team_off_until: null, mcp_public_default: true });
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    expect(await access()).toEqual({ paused: false, reminders: true, google_busy: true, footer_hidden: true, free: false, team_off_until: null, mcp_public_default: true });
  });
});

describe("accepting an invite", () => {
  const NEW = "my own long and quiet passphrase";
  async function invited(env: Parameters<typeof req>[0], sent: { text: string }[]) {
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const address = `client-${uniq()}@example.test`;
    await req(env, `/api/admin/clients/${c.calendarId}/invite`, { token: a.token, json: { email: address } });
    return { a, c, address, token: linkToken(sent.at(-1)! as never) };
  }

  it("check shows the client's look and the email; bad tokens all look the same", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    expect(await json(await req(env, "/api/account/client-invite/check", { json: { token: i.token } })))
      .toMatchObject({ valid: true, email: i.address, name: "Client Co", slug: i.c.slug });
    for (const token of ["nope", "x".repeat(43)]) {
      expect(await json(await req(env, "/api/account/client-invite/check", { json: { token } }))).toEqual({ valid: false });
    }
  });

  it("sets the password, signs in as the client, and works once", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    const res = await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } });
    expect(res.status).toBe(200);
    const s = await json<{ token: string; client_slug: string }>(res);
    expect(s.client_slug).toBe(i.c.slug);
    expect(await json(await req(env, "/api/admin/account", { token: s.token }))).toMatchObject({ role: "client", email: i.address, has_password: true });
    expect((await req(env, "/api/account/password-login", { json: { email: i.address, password: NEW } })).status).toBe(200);
    expect(await json(await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } }))).toEqual({ error: "invite_invalid" });
    expect(sent.at(-1)!.subject).toBe("Your password was set");
  });

  it("two accepts at once: exactly one wins", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    const version = () => env.DB.prepare("SELECT session_version AS v FROM users WHERE client_calendar_id = ?").bind(i.c.calendarId).first<{ v: number }>();
    const before = (await version())!.v;
    const res = await Promise.all([0, 1, 2].map(() => req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } })));
    expect(res.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    for (const r of res.filter((x) => x.status === 400)) expect(await json(r)).toEqual({ error: "invite_invalid" });
    expect((await version())!.v).toBe(before + 1);
  });

  it("accepting uses this invite and revokes the sign-in's other open invites and links", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    const uid = (await env.DB.prepare("SELECT id FROM users WHERE client_calendar_id = ?").bind(i.c.calendarId).first<{ id: string }>())!.id;
    // As if another open invite and an emailed sign-in link existed (e.g. a resend racing this accept).
    await env.DB.prepare("INSERT INTO client_invites (token_hash, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(`other-${uniq()}`, uid, i.address, Date.now(), Date.now() + 86_400_000).run();
    await req(env, "/api/account/email-link", { json: { email: i.address } });
    const openLinks = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM login_links WHERE email = ? AND used_at IS NULL").bind(i.address).first<{ n: number }>())!.n;
    expect(await openLinks()).toBe(1);
    expect((await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } })).status).toBe(200);
    const rows = (await env.DB.prepare("SELECT used_at, revoked_at FROM client_invites WHERE user_id = ? ORDER BY created_at").bind(uid).all<{ used_at: number | null; revoked_at: number | null }>()).results;
    expect(rows.filter((r) => r.used_at !== null && r.revoked_at === null)).toHaveLength(1);
    expect(rows.filter((r) => r.used_at === null && r.revoked_at === null)).toHaveLength(0);
    expect(await openLinks()).toBe(0);
  });

  it("check on a valid token whose calendar is gone says not valid", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    await env.DB.prepare("UPDATE users SET client_calendar_id = ? WHERE client_calendar_id = ?").bind(`cal_gone_${uniq()}`, i.c.calendarId).run();
    expect(await json(await req(env, "/api/account/client-invite/check", { json: { token: i.token } }))).toEqual({ valid: false });
  });

  it("a weak password is refused without using up the invite", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    expect(await json(await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: "client co is the best" } }))).toEqual({ error: "password_weak" });
    expect((await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } })).status).toBe(200);
  });

  it("an expired invite, or one whose sign-in was removed, is invalid", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    await req(env, `/api/admin/clients/${i.c.calendarId}/sign-in`, { token: i.a.token, method: "DELETE" });
    expect(await json(await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } }))).toEqual({ error: "invite_invalid" });
    const j = await invited(env, sent);
    // Only this test's invite: D1 is shared by every test in the file.
    await env.DB.prepare("UPDATE client_invites SET expires_at = 0 WHERE user_id = (SELECT id FROM users WHERE client_calendar_id = ?)")
      .bind(j.c.calendarId).run();
    expect(await json(await req(env, "/api/account/client-invite/check", { json: { token: j.token } }))).toEqual({ valid: false });
  });

  it("a resend makes the older link stop working", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    await req(env, `/api/admin/clients/${i.c.calendarId}/invite`, { token: i.a.token, json: { email: i.address } });
    expect(await json(await req(env, "/api/account/client-invite/check", { json: { token: i.token } }))).toEqual({ valid: false });
    expect(await json(await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } }))).toEqual({ error: "invite_invalid" });
  });

  it("an invite stops working if the sign-in's email changed after it was sent", async () => {
    const { env, sent } = setup();
    const i = await invited(env, sent);
    // As if a resend to another address changed the email but its revoke hadn't landed yet.
    await env.DB.prepare("UPDATE users SET email = ? WHERE client_calendar_id = ?").bind(`moved-${uniq()}@example.test`, i.c.calendarId).run();
    expect(await json(await req(env, "/api/account/client-invite/check", { json: { token: i.token } }))).toEqual({ valid: false });
    expect(await json(await req(env, "/api/account/client-invite/accept", { json: { token: i.token, password: NEW } }))).toEqual({ error: "invite_invalid" });
  });

  it("bad tokens have their own limit (20 per network) and don't count as sign-in tries", async () => {
    const { env } = setup();
    const ip = "203.0.113.9";
    for (let n = 0; n < 20; n++) {
      expect(await json(await req(env, "/api/account/client-invite/check", { json: { token: `bad-${n}` }, ip }))).toEqual({ valid: false });
    }
    expect((await req(env, "/api/account/client-invite/check", { json: { token: "bad-21" }, ip })).status).toBe(429);
    const u = await userWithPassword(env);
    expect((await req(env, "/api/account/password-login", { json: { email: u.email, password: PW }, ip })).status).toBe(200);
  });
});

describe("client sign-in pages", () => {
  it("any hosted calendar's slug gives its look; a renamed one points to the new slug; others 404", async () => {
    const { env } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    expect(await json(await req(env, `/api/account/login-page/${c.slug}`))).toMatchObject({ slug: c.slug, name: "Client Co" });
    expect((await req(env, `/api/account/login-page/${a.slug}`)).status).toBe(200);
    const renamed = `renamed-${uniq()}`;
    await req(env, "/api/admin/calendar", { token: a.token, client: c.calendarId, method: "PATCH", json: { slug: renamed } });
    expect(await json(await req(env, `/api/account/login-page/${c.slug}`))).toMatchObject({ slug: renamed });
    expect((await req(env, "/api/account/login-page/no-such-slug-here")).status).toBe(404);
  });

  it("a client's emailed sign-in link comes in the client's name and opens the client's page", async () => {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    expect((await req(env, "/api/account/email-link", { json: { email: u.email } })).status).toBe(202);
    const mail = sent.at(-1)!;
    expect(mail.from.name).toBe("Client Co");
    expect(mail.text).toContain(`https://book.example.test/login/${c.slug}/verify#t=`);
    expect(mail.text + mail.html + mail.subject).not.toMatch(/open source calendar/i);
  });

  it("a client whose calendar is gone still gets neutral wording, never the product's name", async () => {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    await env.DB.prepare("DELETE FROM calendars WHERE id = ?").bind(c.calendarId).run();
    expect((await req(env, "/api/account/email-link", { json: { email: u.email } })).status).toBe(202);
    const mail = sent.at(-1)!;
    expect(mail.to).toBe(u.email);
    expect(mail.from.name).toBe("Your booking calendar");
    expect(mail.text).toContain("https://book.example.test/login/verify#t=");
    expect(mail.from.name + mail.text + mail.html + mail.subject).not.toMatch(/open source calendar/i);
  });
});
