import { describe, expect, it } from "vitest";
import { addDays } from "../src/worker/slots/tz";
import { bookableOwner, call, testEnv, uniq } from "./helpers";
import { MCP_BASE, tool, toolNames, rpc } from "./mcp-helpers";
import { app } from "../src/worker/index";
import { adminCall, billingEnv, hostedAccount, setBilling } from "./stripe-fake";

const env = testEnv;
const door = (slug: string) => `/mcp/book/${slug}`;
let n = 5035557000;
const person = () => ({ first_name: "Ann", last_name: "Lee", phone: String(n++) });
type Booked = { booking_id: string; start: string; start_label: string; manage_token: string; manage_url: string };

describe("the public MCP door", () => {
  it("offers exactly the six booking tools", async () => {
    const b = await bookableOwner();
    expect(await toolNames(env, door(b.owner.slug))).toEqual(["book", "cancel_booking", "find_open_times", "get_booking", "get_business", "reschedule_booking"]);
  });

  it("404s for an unknown business, and when the business switched it off", async () => {
    expect((await rpc(env, door("no-such-business"), "tools/list")).status).toBe(404);
    const b = await bookableOwner();
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { rules: { mcp_public: false } } });
    expect((await rpc(env, door(b.owner.slug), "tools/list")).status).toBe(404);
  });

  it("starts closed on the hosted Free plan and open on a paid one, and the business's own choice wins", async () => {
    const env = billingEnv();
    const status = async (slug: string) => (await rpc(env, door(slug), "tools/list")).status;
    const access = async (token: string) => ((await (await adminCall(env, token, "/calendar")).json()) as { access: { mcp_public_default: boolean } }).access;
    const free = await hostedAccount(env);
    expect(await status(free.slug)).toBe(404);
    expect((await access(free.token)).mcp_public_default).toBe(false);
    await adminCall(env, free.token, "/calendar", { method: "PATCH", json: { rules: { mcp_public: true } } });
    expect(await status(free.slug)).toBe(200);

    const pro = await hostedAccount(env);
    await setBilling(env, pro.userId, { plan: "pro", status: "active" });
    expect(await status(pro.slug)).toBe(200);
    expect((await access(pro.token)).mcp_public_default).toBe(true);
    await adminCall(env, pro.token, "/calendar", { method: "PATCH", json: { rules: { mcp_public: false } } });
    expect(await status(pro.slug)).toBe(404);
  });

  it("a team member's door follows the team's plan and the team's choice", async () => {
    const env = billingEnv();
    const status = async (slug: string) => (await rpc(env, door(slug), "tools/list")).status;
    const member = async (a: { userId: string; calendarId: string }) => {
      const slug = `member-${uniq()}`;
      await env.DB.prepare(
        `INSERT INTO calendars (id, app_id, external_user_id, account_user_id, slug, time_zone, rules, branding, notifications, created_at, team_calendar_id, member_name)
         VALUES (?, 'app_hosted', ?, ?, ?, 'America/Los_Angeles', '{"mcp_public":false}', '{}', '{}', ?, ?, 'Sam')`,
      ).bind(`cal_${uniq()}`, `${a.userId}:${slug}`, a.userId, slug, Date.now(), a.calendarId).run();
      return slug;
    };
    const free = await hostedAccount(env);
    const onFree = await member(free);
    expect(await status(onFree)).toBe(404);
    await adminCall(env, free.token, "/calendar", { method: "PATCH", json: { rules: { mcp_public: true } } });
    expect(await status(onFree)).toBe(200);

    const teams = await hostedAccount(env);
    await setBilling(env, teams.userId, { plan: "teams", status: "active" });
    const onTeams = await member(teams);
    // The member's own stored switch is never read: the team's is.
    expect(await status(onTeams)).toBe(200);
    await adminCall(env, teams.token, "/calendar", { method: "PATCH", json: { rules: { mcp_public: false } } });
    expect(await status(onTeams)).toBe(404);
  });

  it("get_business lists services, without hidden ones", async () => {
    const b = await bookableOwner();
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { branding: { business_name: "Demo Plumbing" } } });
    await call("/api/v1/services", { method: "POST", who: b.owner, json: { name: "Secret", duration_min: 30, hidden: true } });
    const r = await tool(env, door(b.owner.slug), "get_business");
    expect(r.structuredContent).toMatchObject({ name: "Demo Plumbing", time_zone: "America/Los_Angeles" });
    const services = (r.structuredContent!.services as { id: string; name: string }[]);
    expect(services.map((s) => s.name)).toEqual(["Call"]);
    expect(r.content[0].text).toContain("Demo Plumbing");
    // The same data as JSON text, for AI apps that hand the model only a reply's text: without the ids there it can't book.
    expect(JSON.parse(r.content[1].text)).toEqual(r.structuredContent);
    expect(r.content[1].text).toContain(services[0].id);
    const bad = await tool(env, door(b.owner.slug), "find_open_times", { service_id: "svc_nope", from: "2026-01-01" });
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.content[1].text)).toEqual(bad.structuredContent);
  });

  it("find_open_times gives days of times; book books one; the time is then gone", async () => {
    const b = await bookableOwner();
    const times = await tool(env, door(b.owner.slug), "find_open_times", { service_id: b.serviceId, from: b.date, to: addDays(b.date, 1) });
    const days = times.structuredContent!.days as Record<string, { start: string; label: string }[]>;
    expect(days[b.date].map((t) => t.start)).toEqual(b.slots);
    expect(days[b.date][0].label).toMatch(/ at \d{1,2}:\d{2} [AP]M$/);

    const booked = await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() });
    expect(booked.isError).toBeFalsy();
    const s = booked.structuredContent as unknown as Booked;
    expect(s.start).toBe(b.slots[0]);
    expect(s.manage_url).toBe(`https://book.example.test/m/${s.manage_token}`);
    expect(booked.content[0].text).toContain("Booked");

    const row = await env.DB.prepare("SELECT source FROM appointments WHERE id = ?").bind(s.booking_id).first<{ source: string }>();
    expect(row?.source).toBe("mcp_public");
    const after = await tool(env, door(b.owner.slug), "find_open_times", { service_id: b.serviceId, from: b.date });
    expect((after.structuredContent!.days as Record<string, { start: string }[]>)[b.date].map((t) => t.start)).not.toContain(b.slots[0]);
  });

  it("a taken time comes back with the three nearest open times", async () => {
    const b = await bookableOwner();
    await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[4], ...person() });
    const again = await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[4], ...person() });
    expect(again.isError).toBe(true);
    expect(again.structuredContent!.error).toBe("slot_unavailable");
    const alt = (again.structuredContent!.alternatives as { start: string }[]).map((a) => a.start);
    expect(alt).toHaveLength(3);
    expect(alt).not.toContain(b.slots[4]);
    // The nearest ones: its neighbours on the same day.
    // A 30-minute service on a 15-minute step: the slots on either side of a booking overlap it, so the nearest
    // open ones are two steps away.
    expect(alt).toContain(b.slots[2]);
    expect(alt).toContain(b.slots[6]);
  });

  it("says what is missing when the business requires a field", async () => {
    const b = await bookableOwner();
    const r = await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], first_name: "Ann" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: "invalid_input", missing: ["phone"] });
  });

  it("get, move and cancel a booking by its manage token", async () => {
    const b = await bookableOwner();
    const s = (await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() })).structuredContent as unknown as Booked;
    const got = await tool(env, door(b.owner.slug), "get_booking", { manage_token: s.manage_token });
    expect(got.structuredContent).toMatchObject({ booking_id: s.booking_id, status: "booked", service: "Call" });

    const moved = await tool(env, door(b.owner.slug), "reschedule_booking", { manage_token: s.manage_token, start: b.slots[2] });
    expect(moved.structuredContent).toMatchObject({ start: b.slots[2] });

    const cancelled = await tool(env, door(b.owner.slug), "cancel_booking", { manage_token: s.manage_token });
    expect(cancelled.structuredContent).toMatchObject({ status: "cancelled" });
    expect((await tool(env, door(b.owner.slug), "reschedule_booking", { manage_token: s.manage_token, start: b.slots[3] })).structuredContent!.error).toBe("not_active");
  });

  it("times for moving a booking include its own slot", async () => {
    const b = await bookableOwner();
    const s = (await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() })).structuredContent as unknown as Booked;
    const r = await tool(env, door(b.owner.slug), "find_open_times", { manage_token: s.manage_token, from: b.date });
    expect((r.structuredContent!.days as Record<string, { start: string }[]>)[b.date].map((t) => t.start)).toContain(b.slots[0]);
  });

  it("a manage token of another business's booking opens nothing here", async () => {
    const a = await bookableOwner();
    const b = await bookableOwner();
    const s = (await tool(env, door(a.owner.slug), "book", { service_id: a.serviceId, start: a.slots[0], ...person() })).structuredContent as unknown as Booked;
    for (const name of ["get_booking", "cancel_booking"]) {
      const r = await tool(env, door(b.owner.slug), name, { manage_token: s.manage_token });
      expect(r.isError, name).toBe(true);
      expect(r.structuredContent!.error, name).toBe("not_found");
    }
    expect((await tool(env, door(a.owner.slug), "get_booking", { manage_token: s.manage_token })).isError).toBeFalsy();
  });

  it("has no way to look a booking up by phone or id", async () => {
    const b = await bookableOwner();
    const s = (await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() })).structuredContent as unknown as Booked;
    const r = await tool(env, door(b.owner.slug), "get_booking", { booking_id: s.booking_id });
    expect(r.isError).toBe(true);
  });

  it("answers 429 once the door's read limit is used up", async () => {
    const b = await bookableOwner();
    const cal = await env.DB.prepare("SELECT id FROM calendars WHERE slug = ?").bind(b.owner.slug).first<{ id: string }>();
    await env.DB.prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, 2000)").bind(`h:pr:cal:${cal!.id}`, Math.floor(Date.now() / 3_600_000)).run();
    expect((await rpc(env, door(b.owner.slug), "tools/list")).status).toBe(429);
  });

  it("the booking page's bot check stays on for the page, and is skipped only for the door's own calls", async () => {
    const b = await bookableOwner();
    const withCheck = { ...env, TURNSTILE_SECRET: "sek" };
    const page = await app.request(`${MCP_BASE}/api/public/${b.owner.slug}/book`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service_id: b.serviceId, start: b.slots[0], ...person() }),
    }, withCheck);
    expect(page.status).toBe(400);
    expect(await page.json()).toEqual({ error: "turnstile_failed" });
    const booked = await tool(withCheck, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() });
    expect(booked.isError).toBeFalsy();
    expect(booked.structuredContent).toMatchObject({ start: b.slots[0] });
  });

  it("too late to change: the business's cutoff is kept", async () => {
    const b = await bookableOwner();
    const s = (await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() })).structuredContent as unknown as Booked;
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { rules: { change_cutoff_hours: 24 * 60 } } });
    expect((await tool(env, door(b.owner.slug), "cancel_booking", { manage_token: s.manage_token })).structuredContent!.error).toBe("too_late");
  });

  it("get_business carries the booking link", async () => {
    const b = await bookableOwner();
    const r = await tool(env, door(b.owner.slug), "get_business");
    expect(r.structuredContent!.booking_link).toBe(`${MCP_BASE}/book/${b.owner.slug}`);
  });

  it("a booking's sentence names the time zone; its data carries it", async () => {
    const b = await bookableOwner();
    const r = await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...person() });
    expect(r.content[0].text).toMatch(/ at \d{1,2}:\d{2} [AP]M P[SD]T\./);
    expect(r.structuredContent).toMatchObject({ time_zone: "America/Los_Angeles" });
    // The labels of open times are unchanged.
    expect((r.structuredContent!.start_label as string)).toMatch(/ at \d{1,2}:\d{2} [AP]M$/);
    const s = r.structuredContent as unknown as Booked;
    expect((await tool(env, door(b.owner.slug), "get_booking", { manage_token: s.manage_token })).content[0].text).toMatch(/ [AP]M P[SD]T\./);
  });

  it("says whether the customer was told, never why not", async () => {
    const mail = { ...env, EMAIL_FROM: "bookings@cal.example" } as typeof env;
    const b = await bookableOwner();
    const withEmail = { ...person(), email: `ann${uniq()}@example.com` };
    const told = await tool(mail, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[0], ...withEmail });
    expect(told.structuredContent).toMatchObject({ customer_notified: true });
    expect(told.structuredContent).not.toHaveProperty("not_notified_because");
    expect(told.content[0].text).toContain("A confirmation email is on its way.");
    const s = told.structuredContent as unknown as Booked;
    // Moved to the time it already has: nothing changed, nothing sent, nothing said about email.
    const same = await tool(mail, door(b.owner.slug), "reschedule_booking", { manage_token: s.manage_token, start: b.slots[0] });
    expect(same.structuredContent).toMatchObject({ customer_notified: false });
    expect(same.content[0].text).not.toMatch(/email/i);
    expect((await tool(mail, door(b.owner.slug), "cancel_booking", { manage_token: s.manage_token })).structuredContent).toMatchObject({ customer_notified: true });

    // A phone only, and a notice switched off: told no, and the reason stays with the business.
    const phoneOnly = await tool(mail, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[2], ...person() });
    expect(phoneOnly.structuredContent).toMatchObject({ customer_notified: false });
    expect(phoneOnly.structuredContent).not.toHaveProperty("not_notified_because");
    expect(phoneOnly.content[0].text).toContain("No confirmation email was sent.");
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { notifications: { customer_confirmation: false } } });
    const off = await tool(mail, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[4], ...person(), email: `bo${uniq()}@example.com` });
    expect(off.structuredContent).toMatchObject({ customer_notified: false });
    expect(JSON.stringify(off)).not.toMatch(/emails_off|emails are off/);
  });

  it("the booking page's own answers carry no notified field", async () => {
    const b = await bookableOwner();
    const mail = { ...env, EMAIL_FROM: "bookings@cal.example" } as typeof env;
    const post = (path: string, json: unknown) => app.request(`${MCP_BASE}/api/public${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) }, mail);
    const booked = (await (await post(`/${b.owner.slug}/book`, { service_id: b.serviceId, start: b.slots[0], ...person(), email: `p${uniq()}@example.com` })).json()) as Record<string, unknown>;
    expect(booked.manage_token).toBeTruthy();
    expect(booked).not.toHaveProperty("notified");
    const moved = (await (await post(`/manage/${booked.manage_token}/reschedule`, { start: b.slots[2] })).json()) as Record<string, unknown>;
    expect(moved.appointment).toBeTruthy();
    expect(moved).not.toHaveProperty("notified");
    const cancelled = (await (await post(`/manage/${booked.manage_token}/cancel`, {})).json()) as Record<string, unknown>;
    expect(cancelled.appointment).toBeTruthy();
    expect(cancelled).not.toHaveProperty("notified");
  });

  it("stops one address at the per-address hourly number for that business", async () => {
    const b = await bookableOwner();
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { rules: { mcp_public_hourly: 6 } } }); // 2 an hour per address
    const ip = { "CF-Connecting-IP": `203.0.113.${(Date.now() % 200) + 1}` };
    for (const i of [0, 2]) expect((await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[i], ...person() }, ip)).isError).toBeFalsy();
    const third = await tool(env, door(b.owner.slug), "book", { service_id: b.serviceId, start: b.slots[4], ...person() }, ip);
    expect(third.structuredContent!.error).toBe("rate_limited");
    // Nothing was booked for the refused call.
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM appointments a JOIN calendars c ON c.id = a.calendar_id WHERE c.slug = ?").bind(b.owner.slug).first<{ n: number }>();
    expect(count?.n).toBe(2);
  });
});
