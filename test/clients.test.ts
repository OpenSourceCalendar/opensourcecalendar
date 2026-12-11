import { describe, it, expect } from "vitest";
import { app } from "../src/worker/index";
import { call, newOwner, testEnv, uniq } from "./helpers";
import { addClient, adminCall, billingEnv, clientCalendar, clientUser, hostedAccount, setBilling } from "./stripe-fake";

const json = async <T>(res: Response) => (await res.json()) as T;

describe("X-Client", () => {
  it("selects the account's own client; no header is the account's own calendar", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    expect((await json<{ id: string }>(await adminCall(env, a.token, "/calendar"))).id).toBe(a.calendarId);
    expect((await json<{ id: string }>(await adminCall(env, a.token, "/calendar", { client: c.calendarId }))).id).toBe(c.calendarId);
  });

  it("another agency's calendar or an unknown id is 404 calendar_not_found", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const theirs = await clientCalendar(env, b.userId);
    for (const id of [theirs.calendarId, b.calendarId, "cal_nope"]) {
      const res = await adminCall(env, a.token, "/calendar", { client: id });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "calendar_not_found" });
    }
  });

  it("is ignored for API-key apps", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const owner = await newOwner();
    const res = await call("/api/v1/calendar", { who: owner, headers: { "X-Client": c.calendarId } });
    expect((await json<{ slug: string }>(res)).slug).toBe(owner.slug);
  });

  it("is ignored for host-app admin sessions", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const owner = await newOwner();
    const { token } = await json<{ token: string }>(await call("/api/v1/admin-sessions", { method: "POST", who: owner }));
    const res = await adminCall(env, token, "/calendar", { client: c.calendarId });
    expect(res.status).toBe(200);
    expect((await json<{ slug: string }>(res)).slug).toBe(owner.slug);
  });

  it("the home calendar's own id, or an empty header, is the home calendar", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await clientCalendar(env, a.userId);
    expect((await json<{ id: string }>(await adminCall(env, a.token, "/calendar", { client: a.calendarId }))).id).toBe(a.calendarId);
    const empty = await app.request("https://book.example.test/api/admin/calendar", { headers: { Authorization: `Session ${a.token}`, "X-Client": "" } }, env);
    expect((await json<{ id: string }>(empty)).id).toBe(a.calendarId);
  });

  it("every owner route acts on the selected client (services, availability, branding, appointments)", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const as = (path: string, init: { method?: string; json?: unknown } = {}) => adminCall(env, a.token, path, { ...init, client: c.calendarId });

    const svc = await json<{ id: string }>(await as("/services", { method: "POST", json: { name: "Haircut", duration_min: 30 } }));
    const names = async (client?: string) => (await json<{ services: { name: string }[] }>(await adminCall(env, a.token, "/services", { client }))).services.map((s) => s.name);
    expect(await names(c.calendarId)).toEqual(["Haircut"]);
    expect(await names()).not.toContain("Haircut");

    const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: weekday === 3, start_min: 600, end_min: 660, breaks: [] }));
    expect((await as("/availability/weekly", { method: "PUT", json: { days } })).ok).toBe(true);
    const weekly = async (client?: string) => (await json<{ weekly: unknown[] }>(await adminCall(env, a.token, "/availability", { client }))).weekly;
    expect(await weekly()).not.toEqual(await weekly(c.calendarId));

    expect((await as("/calendar", { method: "PATCH", json: { branding: { business_name: "Client Two" } } })).ok).toBe(true);
    const name = async (client?: string) => (await json<{ branding: { business_name: string } }>(await adminCall(env, a.token, "/calendar", { client }))).branding.business_name;
    expect(await name(c.calendarId)).toBe("Client Two");
    expect(await name()).not.toBe("Client Two");

    const start = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10) + "T18:00:00Z";
    const made = await as("/appointments", { method: "POST", json: { service_id: svc.id, start, customer: { first_name: "Ann", phone: "5035550101" }, allow_outside_hours: true } });
    expect(made.status).toBe(201);
    const range = `from=${encodeURIComponent(new Date().toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 7 * 86_400_000).toISOString())}`;
    const count = async (client?: string) => (await json<{ appointments: unknown[] }>(await adminCall(env, a.token, `/appointments?${range}`, { client }))).appointments.length;
    expect(await count(c.calendarId)).toBe(1);
    expect(await count()).toBe(0);
  });
});

const DAY = 86_400_000;
type Listed = { calendars: { id: string; business_name: string; slug: string; time_zone: string; home: boolean; paused: boolean }[]; limit: number; count: number };
const input = (extra: Record<string, unknown> = {}) => ({
  business_name: "Client Co", slug: `client-${uniq()}`, time_zone: "America/Los_Angeles", owner_email: "client@example.test", ...extra,
});
const add = (env: typeof testEnv, token: string, body: unknown) => adminCall(env, token, "/clients", { method: "POST", json: body });

describe("POST /clients", () => {
  it("White-label (a trial counts) adds a client with its name and notification email", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "trialing" });
    const res = await add(env, a.token, input());
    expect(res.status).toBe(201);
    const cal = await json<{ id: string; branding: { business_name: string }; notifications: { owner_email: string } }>(res);
    expect(cal.branding.business_name).toBe("Client Co");
    expect(cal.notifications.owner_email).toBe("client@example.test");
    const row = await env.DB.prepare("SELECT app_id, external_user_id, account_user_id FROM calendars WHERE id = ?").bind(cal.id).first();
    expect(row).toEqual({ app_id: "app_hosted", external_user_id: `${a.userId}:${cal.id}`, account_user_id: a.userId });
  });

  it("Free, Pro, Teams and a grace month are refused with 403 white_label_required", async () => {
    const env = billingEnv();
    for (const billing of [null, { plan: "pro", status: "active" }, { plan: "teams", status: "active" }, { plan: "white_label", status: "canceled", grace_until: Date.now() + DAY }]) {
      const a = await hostedAccount(env);
      if (billing) await setBilling(env, a.userId, billing);
      const res = await add(env, a.token, input());
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "white_label_required" });
    }
  });

  it("needs a business name (1–80 characters) and a free booking address", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    expect((await add(env, a.token, input({ business_name: "  " }))).status).toBe(400);
    expect((await add(env, a.token, input({ business_name: "x".repeat(81) }))).status).toBe(400);
    expect((await add(env, a.token, input({ owner_email: "not-an-email" }))).status).toBe(400);
    const taken = await add(env, a.token, input({ slug: a.slug }));
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({ error: "slug_taken" });
  });

  it("stops at 50 calendars by default, the agency's own included", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    for (let i = 0; i < 49; i++) await clientCalendar(env, a.userId);
    const res = await add(env, a.token, input());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "client_limit" });
  });

  it("a per-account limit overrides the default, and two adds at once at the limit let only one in", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active", client_limit: 3 });
    expect((await add(env, a.token, input())).status).toBe(201);
    const both = await Promise.all([add(env, a.token, input()), add(env, a.token, input())]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await json<Listed>(await adminCall(env, a.token, "/clients"))).count).toBe(3);
  });

  it("is 404 for sessions that aren't hosted accounts", async () => {
    const owner = await newOwner();
    const s = await json<{ token: string }>(await call("/api/v1/admin-sessions", { method: "POST", who: owner }));
    expect((await call("/api/admin/clients", { headers: { Authorization: `Session ${s.token}` } })).status).toBe(404);
    expect((await call("/api/v1/clients", { who: owner })).status).toBe(404);
  });
});

describe("GET /clients", () => {
  it("says whether invites can be sent: on the hosted service yes; with accounts or email off no", async () => {
    const hosted = billingEnv({ EMAIL: { send: async () => {} } });
    const a = await hostedAccount(hosted);
    await setBilling(hosted, a.userId, { plan: "white_label", status: "active" });
    expect(await json(await adminCall(hosted, a.token, "/clients"))).toMatchObject({ can_invite: true });
    // No email binding, and a copy with accounts off (no SIGNUP): the page shows a line instead of a dead button.
    expect(await json(await adminCall(billingEnv(), a.token, "/clients"))).toMatchObject({ can_invite: false });
    const b = await hostedAccount(testEnv);
    expect(await json(await adminCall(testEnv, b.token, "/clients"))).toMatchObject({ can_invite: false });
  });

  it("lists the agency's own calendar and its clients, paused ones marked, with the limit", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const c = await addClient(env, a.token, "Barber Bob");
    let list = await json<Listed>(await adminCall(env, a.token, "/clients"));
    expect(list).toMatchObject({ limit: 50, count: 2 });
    expect(list.calendars).toEqual([
      expect.objectContaining({ id: a.calendarId, home: true, paused: false }),
      {
        id: c.calendarId, business_name: "Barber Bob", slug: c.slug, time_zone: "America/Los_Angeles", home: false, paused: false,
        notification_email: "client@example.test", signin: { status: "not_invited", email: null, last_login_at: null },
      },
    ]);
    await setBilling(env, a.userId, { status: "canceled" });
    list = await json<Listed>(await adminCall(env, a.token, "/clients"));
    expect(list.calendars.find((x) => x.id === c.calendarId)!.paused).toBe(true);
  });
  it("a Free account sees just its own calendar", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    expect(await json<Listed>(await adminCall(env, a.token, "/clients"))).toMatchObject({ count: 1, calendars: [{ id: a.calendarId, home: true }] });
  });
});

describe("PATCH /calendar on a client", () => {
  it("refuses an empty business name (emails go out under it); the agency's own calendar may clear its name", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const c = await addClient(env, a.token);
    const res = await adminCall(env, a.token, "/calendar", { method: "PATCH", json: { branding: { business_name: "  " } }, client: c.calendarId });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_input", missing: ["business_name"] });
    expect((await adminCall(env, a.token, "/calendar", { method: "PATCH", json: { branding: { business_name: "" } } })).status).toBe(200);
  });
});

// A self-hosted copy has billing off: an account (the owner who signs in with OWNER_PASSWORD included) adds clients
// with no plan and no 50-calendar limit. The owner is one users row ("owner") shared by this file, so it is made once.
describe("billing off (a self-hosted copy)", () => {
  const PUB = "https://book.example.test/api/public";
  let ownerSession: { token: string; calendarId: string } | null = null;
  async function owner() {
    if (ownerSession) return ownerSession;
    const login = await app.request("https://book.example.test/api/admin/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "test-owner-password" }),
    }, testEnv);
    expect(login.status).toBe(200);
    const { token } = await json<{ token: string }>(login);
    const made = await adminCall(testEnv, token, "/calendar", { method: "POST", json: { slug: `owner-${uniq()}`, time_zone: "America/Los_Angeles" } });
    expect(made.status).toBe(201);
    ownerSession = { token, calendarId: (await json<{ id: string }>(made)).id };
    return ownerSession;
  }

  it("the owner adds a client, opens it with X-Client, and a customer books on its page", async () => {
    const o = await owner();
    const res = await add(testEnv, o.token, input());
    expect(res.status).toBe(201);
    const { id, slug } = await json<{ id: string; slug: string }>(res);
    expect(await testEnv.DB.prepare("SELECT app_id, account_user_id FROM calendars WHERE id = ?").bind(id).first()).toEqual({ app_id: "app_hosted", account_user_id: "owner" });
    expect((await json<{ id: string }>(await adminCall(testEnv, o.token, "/calendar", { client: id }))).id).toBe(id);

    const as = (path: string, method: string, body: unknown) => adminCall(testEnv, o.token, path, { method, json: body, client: id });
    await as("/availability/weekly", "PUT", { days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: true, start_min: 540, end_min: 1020, breaks: [] })) });
    await as("/calendar", "PATCH", { rules: { min_notice_min: 0, max_days_ahead: 730 } });
    const service = await json<{ id: string }>(await as("/services", "POST", { name: "Call", duration_min: 30 }));
    const date = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
    const { slots } = await json<{ slots: string[] }>(await app.request(`${PUB}/${slug}/slots?service_id=${service.id}&date=${date}`, {}, testEnv));
    expect(slots.length).toBeGreaterThan(0);
    const booked = await app.request(`${PUB}/${slug}/book`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service_id: service.id, start: slots[0], first_name: "Ann", phone: "5035550123" }),
    }, testEnv);
    expect(booked.status).toBe(201);
    // Not paused, and no limit to show: billing doesn't apply.
    const list = await json<Listed & { limit: number | null }>(await adminCall(testEnv, o.token, "/clients"));
    expect(list.limit).toBeNull();
    expect(list.calendars.find((x) => x.id === id)).toMatchObject({ home: false, paused: false });
  });

  it("has no 50-calendar limit, and ignores a client_limit left in a billing row", async () => {
    const a = await hostedAccount(testEnv);
    await setBilling(testEnv, a.userId, { plan: "free", status: "active", client_limit: 2 });
    for (let i = 0; i < 50; i++) await clientCalendar(testEnv, a.userId);
    const res = await add(testEnv, a.token, input());
    expect(res.status).toBe(201);
    expect((await json<Listed>(await adminCall(testEnv, a.token, "/clients"))).count).toBe(52);
  });

  it("a client's own sign-in still can't list or add clients", async () => {
    const o = await owner();
    const c = await clientCalendar(testEnv, "owner");
    const u = await clientUser(testEnv, c.calendarId);
    expect((await adminCall(testEnv, u.token, "/clients")).status).toBe(403);
    expect((await add(testEnv, u.token, input())).status).toBe(403);
    expect((await adminCall(testEnv, o.token, "/clients")).status).toBe(200);
  });

  it("a host-app session still gets 404", async () => {
    const owner = await newOwner();
    const s = await json<{ token: string }>(await call("/api/v1/admin-sessions", { method: "POST", who: owner }));
    expect((await call("/api/admin/clients", { method: "POST", headers: { Authorization: `Session ${s.token}` }, json: input() })).status).toBe(404);
  });
});
