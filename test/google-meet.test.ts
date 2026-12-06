import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEmail } from "../src/worker/email/send";
import { eventIdFor, runGoogleJobs } from "../src/worker/google/push";
import type { Bindings } from "../src/worker/types";
import { bookableOwner, call, testEnv } from "./helpers";
import { calendarIdOf, connectForTest, FakeGoogle, PRIMARY } from "./google-fake";

let fake: FakeGoogle;
beforeEach(() => {
  fake = new FakeGoogle();
  vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
});
afterEach(() => vi.restoreAllMocks());

const db = () => testEnv.DB;
const env = { ...testEnv, EMAIL_FROM: "bookings@cal.example" } as Bindings;
const apptRow = (id: string) => db().prepare("SELECT * FROM appointments WHERE id = ?").bind(id).first<Record<string, unknown>>();
const MEET = /^https:\/\/meet\.google\.com\/fake-\d+$/;

/** Run push jobs until this calendar has none due (other files' jobs may share the queue). */
async function drain(calId: string) {
  for (let i = 0; i < 20; i++) {
    const due = await db().prepare("SELECT COUNT(*) AS n FROM jobs WHERE calendar_id = ? AND kind = 'google.push' AND done_at IS NULL AND run_at <= ?")
      .bind(calId, Date.now()).first<{ n: number }>();
    if (!due!.n) return;
    await runGoogleJobs(testEnv, Date.now());
  }
}

/** A connected calendar whose one service is a video call (with a Meet link per booking unless `meet` is false). */
async function setup(opts: { connect?: boolean; meet?: boolean; where?: string } = {}) {
  const b = await bookableOwner();
  const calId = await calendarIdOf(b.owner.slug);
  if (opts.connect !== false) await connectForTest(calId);
  const res = await call(`/api/v1/services/${b.serviceId}`, { method: "PATCH", who: b.owner, json: { location_type: opts.where ?? "video", google_meet: opts.meet !== false } });
  expect(res.status).toBe(200);
  return { ...b, calId };
}

let phone = 5035557000;
async function book(s: { owner: { slug: string }; serviceId: string; slots: string[] }, slot = 0) {
  const res = await call(`/api/public/${s.owner.slug}/book`, {
    method: "POST",
    json: { service_id: s.serviceId, start: s.slots[slot], first_name: "Ann", last_name: "Lee", phone: String(phone++), email: "ann@example.com" },
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { appointment: { id: string; join_url: string | null }; manage_token: string; meet_link_coming: boolean };
}
const eventOf = async (id: string) => fake.events.get(PRIMARY)!.get(await eventIdFor(id));
const meetRequests = () => fake.calls.filter((c) => c.url.includes("conferenceDataVersion=1"));
const email = (calId: string, id: string, kind: Parameters<typeof buildEmail>[2], now = Date.now(), due = now) =>
  buildEmail(env, calId, kind, { appointment_id: id, origin: "https://cal.example", due }, now);

describe("the service setting", () => {
  it("is off by default and can be turned on and off", async () => {
    const b = await bookableOwner();
    const get = async () => ((await (await call("/api/v1/services", { who: b.owner })).json()) as { services: { google_meet: boolean }[] }).services[0].google_meet;
    expect(await get()).toBe(false);
    await call(`/api/v1/services/${b.serviceId}`, { method: "PATCH", who: b.owner, json: { google_meet: true } });
    expect(await get()).toBe(true);
    await call(`/api/v1/services/${b.serviceId}`, { method: "PATCH", who: b.owner, json: { google_meet: false } });
    expect(await get()).toBe(false);
  });
});

describe("the Google push", () => {
  it("asks Google for a Meet link, saves it, and shows it to the owner and the customer", async () => {
    const s = await setup();
    const { appointment, manage_token, meet_link_coming } = await book(s);
    expect(appointment.join_url).toBeNull(); // Google hasn't been asked yet
    expect(meet_link_coming).toBe(true);
    const early = (await (await call(`/api/public/manage/${manage_token}/ics`)).text()).replace(/\r\n /g, "");
    expect(early).toContain("DESCRIPTION:Your Google Meet link is in your confirmation email\\, and on the page below.\\nChange or cancel: ");
    await drain(s.calId);
    const link = (await apptRow(appointment.id))!.meet_url as string;
    expect(link).toMatch(MEET);
    expect((await eventOf(appointment.id))!.hangoutLink).toBe(link);

    const admin = (await (await call(`/api/v1/appointments/${appointment.id}`, { who: s.owner })).json()) as { join_url: string };
    expect(admin.join_url).toBe(link);
    const mine = (await (await call(`/api/public/manage/${manage_token}`)).json()) as { appointment: { join_url: string } };
    expect(mine.appointment.join_url).toBe(link);
    const ics = await (await call(`/api/public/manage/${manage_token}/ics`)).text();
    expect(ics.replace(/\r\n /g, "")).toContain(`LOCATION:${link}`);
  });

  it("keeps the same link when the booking moves, and drops it when the booking is cancelled", async () => {
    const s = await setup();
    const { appointment } = await book(s);
    await drain(s.calId);
    const link = (await apptRow(appointment.id))!.meet_url;
    await call(`/api/v1/appointments/${appointment.id}`, { method: "PATCH", who: s.owner, json: { start: s.slots[4] } });
    await drain(s.calId);
    expect((await apptRow(appointment.id))!.meet_url).toBe(link);
    expect((await eventOf(appointment.id))!.hangoutLink).toBe(link);
    expect(meetRequests()).toHaveLength(1);

    await call(`/api/v1/appointments/${appointment.id}/cancel`, { method: "POST", who: s.owner, json: {} });
    await drain(s.calId);
    expect((await apptRow(appointment.id))!.meet_url).toBeNull();
    const admin = (await (await call(`/api/v1/appointments/${appointment.id}`, { who: s.owner })).json()) as { join_url: string | null };
    expect(admin.join_url).toBeNull();
  });

  it("asks for nothing when the setting is off or the service isn't a video call", async () => {
    // Different times: both calendars write to the same fake Google calendar, and a booking there makes that time busy.
    for (const [i, s] of [await setup({ meet: false }), await setup({ where: "phone" })].entries()) {
      const { appointment } = await book(s, i * 4);
      await drain(s.calId);
      expect((await eventOf(appointment.id))!.id).toBeTruthy();
      expect((await apptRow(appointment.id))!.meet_url).toBeNull();
    }
    expect(meetRequests()).toHaveLength(0);
  });

  it("still adds the booking when this Google account can't make Meet calls", async () => {
    const s = await setup();
    fake.canMeet = false;
    const { appointment } = await book(s);
    await drain(s.calId);
    expect((await eventOf(appointment.id))!.summary).toBe("Call – Ann Lee");
    const row = (await apptRow(appointment.id))!;
    expect(row.google_event_id).toBe(await eventIdFor(appointment.id));
    expect(row.meet_url).toBeNull();
  });

  it("makes a new link when the event has lost its call", async () => {
    const s = await setup();
    const { appointment } = await book(s);
    await drain(s.calId);
    const first = (await apptRow(appointment.id))!.meet_url;
    delete (await eventOf(appointment.id))!.hangoutLink;
    await call(`/api/v1/appointments/${appointment.id}`, { method: "PATCH", who: s.owner, json: { start: s.slots[4] } });
    await drain(s.calId);
    const second = (await apptRow(appointment.id))!.meet_url as string;
    expect(second).toMatch(MEET);
    expect(second).not.toBe(first);
  });

  it("hides the link once the service stops being a Meet call", async () => {
    const s = await setup();
    const { appointment } = await book(s);
    await drain(s.calId);
    await call(`/api/v1/services/${s.serviceId}`, { method: "PATCH", who: s.owner, json: { location_type: "business" } });
    const admin = (await (await call(`/api/v1/appointments/${appointment.id}`, { who: s.owner })).json()) as { join_url: string | null };
    expect(admin.join_url).toBeNull();
  });
});

describe("emails", () => {
  it("wait while the push is on its way, then carry the link", async () => {
    const s = await setup();
    const { appointment } = await book(s);
    expect(await email(s.calId, appointment.id, "email.customer.booked")).toEqual({ wait: "meet_link", retryMs: 60_000 });
    await drain(s.calId);
    const link = (await apptRow(appointment.id))!.meet_url as string;

    const built = await email(s.calId, appointment.id, "email.customer.booked");
    if (!("message" in built)) throw new Error(JSON.stringify(built));
    expect(built.message.text).toContain(`Join with Google Meet:\n${link}`);
    expect(built.message.html).toContain(`<a href="${link}"`);
    const ics = atob(built.message.attachments![0].content).replace(/\r\n /g, "");
    expect(ics).toContain(`LOCATION:${link}`);
    expect(ics).toContain(`DESCRIPTION:Join with Google Meet: ${link}\\nChange or cancel: `);

    await db().prepare("UPDATE calendars SET notifications = json_set(notifications, '$.owner_email', 'owner@example.com') WHERE id = ?").bind(s.calId).run();
    const owner = await email(s.calId, appointment.id, "email.owner.new");
    if (!("message" in owner)) throw new Error(JSON.stringify(owner));
    expect(owner.message.text).toContain(link);
  });

  it("go out without a link after ten minutes, and never wait when Google isn't connected", async () => {
    const s = await setup();
    const { appointment } = await book(s);
    const now = Date.now();
    const late = await email(s.calId, appointment.id, "email.customer.booked", now, now - 11 * 60_000);
    if (!("message" in late)) throw new Error(JSON.stringify(late));
    expect(late.message.text).not.toContain("Google Meet");
    expect(late.message.text).toContain("Where: Video call");

    const off = await setup({ connect: false });
    const b = await book(off);
    expect(b.meet_link_coming).toBe(false);
    expect("message" in (await email(off.calId, b.appointment.id, "email.customer.booked"))).toBe(true);
  });

  it("a cancellation has no link", async () => {
    const s = await setup();
    const { appointment } = await book(s);
    await drain(s.calId);
    await call(`/api/v1/appointments/${appointment.id}/cancel`, { method: "POST", who: s.owner, json: {} });
    const built = await email(s.calId, appointment.id, "email.customer.cancelled");
    if (!("message" in built)) throw new Error(JSON.stringify(built));
    expect(built.message.text).not.toContain("meet.google.com");
  });
});
