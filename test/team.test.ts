import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEmail } from "../src/worker/email/send";
import { app } from "../src/worker/index";
import { maxMembers } from "../src/worker/team/team";
import { addDays } from "../src/worker/slots/tz";
import type { Bindings } from "../src/worker/types";
import { bookableOwner, call, testEnv, uniq, type Who } from "./helpers";
import { rpc, tool } from "./mcp-helpers";
import { hibpClean, linkToken, PW, req, setup } from "./password-helpers";
import { hostedAccount, setBilling } from "./stripe-fake";

const db = () => testEnv.DB;
const env = { ...testEnv, EMAIL_FROM: "bookings@cal.example" } as Bindings;

type Member = { id: string; name: string; email: string; slug: string; paused: boolean; upcoming: number };
type Team = { owner_name: string; owner_in_rotation: boolean; owner: { upcoming: number }; members: Member[]; can_add: boolean };
type Booked = { appointment: { id: string; with_name: string | null }; manage_token: string };

const asMember = (who: Who, id: string) => ({ who, headers: { "X-Member": id } });

async function addMember(owner: Who, name: string, email = "") {
  const res = await call("/api/v1/team/members", { method: "POST", who: owner, json: { name, email } });
  expect(res.status).toBe(201);
  return (await res.json()) as Member;
}

/** A bookable owner whose one service is round robin, with these members. */
async function team(names: string[] = ["Sam"]) {
  const b = await bookableOwner();
  const members: Member[] = [];
  for (const n of names) members.push(await addMember(b.owner, n, `${n.toLowerCase()}@example.com`));
  expect((await call(`/api/v1/services/${b.serviceId}`, { method: "PATCH", who: b.owner, json: { round_robin: true } })).status).toBe(200);
  return { ...b, members };
}

let phone = 5035558000;
async function book(slug: string, serviceId: string, start: string) {
  return call(`/api/public/${slug}/book`, {
    method: "POST",
    json: { service_id: serviceId, start, first_name: "Ann", last_name: "Lee", phone: String(phone++), email: `ann${phone}@example.com` },
  });
}
async function booked(slug: string, serviceId: string, start: string) {
  const res = await book(slug, serviceId, start);
  expect(res.status).toBe(201);
  return (await res.json()) as Booked;
}
const calendarOf = async (appointmentId: string) =>
  (await db().prepare("SELECT calendar_id FROM appointments WHERE id = ?").bind(appointmentId).first<{ calendar_id: string }>())!.calendar_id;
const ownerCalId = async (slug: string) => (await db().prepare("SELECT id FROM calendars WHERE slug = ?").bind(slug).first<{ id: string }>())!.id;
const publicSlots = async (slug: string, serviceId: string, date: string) =>
  ((await (await call(`/api/public/${slug}/slots?service_id=${serviceId}&date=${date}`)).json()) as { slots: string[] }).slots;

describe("team size", () => {
  it("Teams includes 10 people; White-label and self-hosted copies 25", () => {
    expect([maxMembers("teams"), maxMembers("white_label"), maxMembers(null)]).toEqual([10, 25, 25]);
  });
});

describe("members", () => {
  it("a new member is a calendar of its own, copied from the team's", async () => {
    const b = await bookableOwner();
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { branding: { business_name: "Bright Smiles" } } });
    const sam = await addMember(b.owner, "Sam Okoro", "sam@example.com");
    expect(sam).toMatchObject({ name: "Sam Okoro", email: "sam@example.com", slug: `${b.owner.slug}-sam-okoro`, paused: false, upcoming: 0 });

    const cal = (await (await call("/api/v1/calendar", asMember(b.owner, sam.id))).json()) as {
      id: string; branding: { business_name: string }; notifications: { owner_email: string }; team: { member: boolean; team_name: string };
    };
    expect(cal.id).toBe(sam.id);
    expect(cal.branding.business_name).toBe("Bright Smiles");
    expect(cal.notifications.owner_email).toBe("sam@example.com");
    expect(cal.team).toMatchObject({ member: true, team_name: "Bright Smiles" });
    // Same hours as the team's calendar, so the member can be booked straight away.
    const hours = (await (await call("/api/v1/availability", asMember(b.owner, sam.id))).json()) as { weekly: { open: boolean }[] };
    expect(hours.weekly.filter((d) => d.open)).toHaveLength(7);

    const mine = (await (await call("/api/v1/team", { who: b.owner })).json()) as Team;
    expect(mine.members.map((m) => m.name)).toEqual(["Sam Okoro"]);
    const own = (await (await call("/api/v1/calendar", { who: b.owner })).json()) as { team: { member: boolean; members: number } };
    expect(own.team).toMatchObject({ member: false, members: 1 });
  });

  it("two members with the same name get different addresses", async () => {
    const b = await bookableOwner();
    const a = await addMember(b.owner, "Sam");
    const c = await addMember(b.owner, "Sam");
    expect(c.slug).toBe(`${a.slug}-2`);
  });

  it("only the team it belongs to can open a member's calendar", async () => {
    const a = await team();
    const other = await bookableOwner();
    expect((await call("/api/v1/calendar", asMember(other.owner, a.members[0].id))).status).toBe(404);
    expect((await call(`/api/v1/team/members/${a.members[0].id}`, { method: "PATCH", who: other.owner, json: { paused: true } })).status).toBe(404);
    // A member's calendar has no team of its own.
    expect((await call("/api/v1/team", asMember(a.owner, a.members[0].id))).status).toBe(409);
  });

  it("a member's calendar keeps the team's look", async () => {
    const a = await team();
    const m = asMember(a.owner, a.members[0].id);
    expect((await call("/api/v1/calendar", { ...m, method: "PATCH", json: { branding: { business_name: "Mine" } } })).status).toBe(409);
    await call("/api/v1/calendar", { method: "PATCH", who: a.owner, json: { branding: { business_name: "New Name" } } });
    const cal = (await (await call("/api/v1/calendar", m)).json()) as { branding: { business_name: string } };
    expect(cal.branding.business_name).toBe("New Name");
  });

  it("can't be removed while it has bookings to come; afterwards it is gone from the team", async () => {
    const a = await team();
    await call("/api/v1/team", { method: "PATCH", who: a.owner, json: { owner_in_rotation: false } });
    const { appointment } = await booked(a.owner.slug, a.serviceId, a.slots[0]);
    const sam = a.members[0];
    expect((await call(`/api/v1/team/members/${sam.id}`, { method: "DELETE", who: a.owner })).status).toBe(409);
    await call(`/api/v1/appointments/${appointment.id}/cancel`, { ...asMember(a.owner, sam.id), method: "POST", json: {} });
    expect((await call(`/api/v1/team/members/${sam.id}`, { method: "DELETE", who: a.owner })).status).toBe(204);
    expect(((await (await call("/api/v1/team", { who: a.owner })).json()) as Team).members).toEqual([]);
    expect((await call("/api/v1/calendar", asMember(a.owner, sam.id))).status).toBe(404);
    // Their own booking page is gone too, and a host app can't open the calendar by its made-up user id.
    expect((await call(`/api/public/${sam.slug}`)).status).toBe(404);
    const ext = (await db().prepare("SELECT external_user_id FROM calendars WHERE id = ?").bind(sam.id).first<{ external_user_id: string }>())!.external_user_id;
    expect((await call("/api/v1/calendar", { who: { ...a.owner, user: ext } })).status).toBe(404);
    // Nobody left to take it.
    expect((await book(a.owner.slug, a.serviceId, a.slots[2])).status).toBe(409);
  });
});

describe("round-robin services", () => {
  it("each member holds a hidden copy that follows the team's service and can't be changed there", async () => {
    const a = await team();
    const m = asMember(a.owner, a.members[0].id);
    type Svc = { id: string; name: string; duration_min: number; hidden: boolean; team_service: boolean; round_robin: boolean };
    const list = async () => ((await (await call("/api/v1/services", m)).json()) as { services: Svc[] }).services;
    let copies = await list();
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ name: "Call", duration_min: 30, hidden: true, team_service: true, round_robin: false });

    await call(`/api/v1/services/${a.serviceId}`, { method: "PATCH", who: a.owner, json: { name: "Intro call", duration_min: 45 } });
    copies = await list();
    expect(copies[0]).toMatchObject({ name: "Intro call", duration_min: 45 });
    expect((await call(`/api/v1/services/${copies[0].id}`, { ...m, method: "PATCH", json: { name: "Mine" } })).status).toBe(409);
    expect((await call(`/api/v1/services/${copies[0].id}`, { ...m, method: "DELETE" })).status).toBe(409);

    // A member who joins later gets the copy too; turning round robin off retires every copy.
    const late = await addMember(a.owner, "Lee");
    expect(((await (await call("/api/v1/services", asMember(a.owner, late.id))).json()) as { services: Svc[] }).services).toHaveLength(1);
    // Round robin switched off: the copies stay (bookings already made with a member can still be moved), but
    // the service is booked in the owner's own calendar again.
    await call(`/api/v1/services/${a.serviceId}`, { method: "PATCH", who: a.owner, json: { round_robin: false } });
    expect((await list()).map((s) => s.id)).toEqual([copies[0].id]);
    await call("/api/v1/team", { method: "PATCH", who: a.owner, json: { owner_in_rotation: false } });
    expect(await calendarOf((await booked(a.owner.slug, a.serviceId, a.slots[0])).appointment.id)).toBe(await ownerCalId(a.owner.slug));
    // Deleting the team's service retires every copy.
    expect((await call(`/api/v1/services/${a.serviceId}`, { method: "DELETE", who: a.owner })).status).toBe(204);
    expect(await list()).toEqual([]);
  });

  it("a booking made with a member can still be moved after round robin is switched off", async () => {
    const a = await team();
    await call("/api/v1/team", { method: "PATCH", who: a.owner, json: { owner_in_rotation: false } });
    const { manage_token } = await booked(a.owner.slug, a.serviceId, a.slots[0]);
    await call(`/api/v1/services/${a.serviceId}`, { method: "PATCH", who: a.owner, json: { round_robin: false } });
    expect((await call(`/api/public/manage/${manage_token}/reschedule`, { method: "POST", json: { start: a.slots[6] } })).status).toBe(200);
  });

  it("the same person sending the same booking twice gets one booking, not a second host", async () => {
    const a = await team(["Sam", "Lee"]);
    const json = { service_id: a.serviceId, start: a.slots[0], first_name: "Dee", phone: "5035551234", email: "dee@example.com" };
    expect((await call(`/api/public/${a.owner.slug}/book`, { method: "POST", json })).status).toBe(201);
    expect((await call(`/api/public/${a.owner.slug}/book`, { method: "POST", json })).status).toBe(409);
  });

  it("a member with no email: the team's address is told about the booking", async () => {
    const b = await bookableOwner();
    await call("/api/v1/calendar", { method: "PATCH", who: b.owner, json: { notifications: { owner_email: "boss@example.com" } } });
    const sam = await addMember(b.owner, "Sam");
    await call(`/api/v1/services/${b.serviceId}`, { method: "PATCH", who: b.owner, json: { round_robin: true } });
    await call("/api/v1/team", { method: "PATCH", who: b.owner, json: { owner_in_rotation: false } });
    const { appointment } = await booked(b.owner.slug, b.serviceId, b.slots[0]);
    const mail = await buildEmail(env, sam.id, "email.owner.new", { appointment_id: appointment.id, origin: "https://cal.example" }, Date.now());
    if (!("message" in mail)) throw new Error(JSON.stringify(mail));
    expect(mail.message.to).toBe("boss@example.com");
  });

  it("a time is open when anyone is free", async () => {
    const a = await team();
    const sam = asMember(a.owner, a.members[0].id);
    // The owner works 9 to 5 (bookableOwner); Sam works 5 pm to 7 pm.
    const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: true, start_min: 1020, end_min: 1140, breaks: [] }));
    expect((await call("/api/v1/availability/weekly", { ...sam, method: "PUT", json: { days } })).status).toBe(200);
    const slots = await publicSlots(a.owner.slug, a.serviceId, a.date);
    expect(slots.length).toBe(a.slots.length + 7); // 15-minute steps: 17:00 … 18:30
    const days2 = (await (await call(`/api/public/${a.owner.slug}/days?service_id=${a.serviceId}&month=${a.date.slice(0, 7)}`)).json()) as { days: string[] };
    expect(days2.days).toContain(a.date);

    // A time only Sam has goes to Sam.
    const evening = slots[slots.length - 1];
    const { appointment } = await booked(a.owner.slug, a.serviceId, evening);
    expect(await calendarOf(appointment.id)).toBe(a.members[0].id);
    expect(appointment.with_name).toBe("Sam");
  });

  it("bookings go to whoever has waited longest, and skip anyone who is busy or paused", async () => {
    const a = await team(["Sam", "Lee"]);
    const owner = await ownerCalId(a.owner.slug);
    const [sam, lee] = a.members.map((m) => m.id);
    const who = async (slot: number) => calendarOf((await booked(a.owner.slug, a.serviceId, a.slots[slot])).appointment.id);
    // Nobody has had one yet: the owner first, then the members in the order they joined; then round again.
    expect([await who(0), await who(4), await who(8), await who(12)]).toEqual([owner, sam, lee, owner]);
    // The Team page accounts for all four: two with the owner, one with each member.
    const page = (await (await call("/api/v1/team", { who: a.owner })).json()) as Team;
    expect([page.owner.upcoming, ...page.members.map((m) => m.upcoming)]).toEqual([2, 1, 1]);

    // The same time again: the owner is taken at slot 12, so it falls to the next in line.
    expect(await who(12)).toBe(sam);
    expect(await who(12)).toBe(lee);
    expect((await book(a.owner.slug, a.serviceId, a.slots[12])).status).toBe(409);
    expect(await publicSlots(a.owner.slug, a.serviceId, a.date)).not.toContain(a.slots[12]);

    // Paused: out of the rotation at once. The owner opting out: the same.
    await call(`/api/v1/team/members/${sam}`, { method: "PATCH", who: a.owner, json: { paused: true } });
    await call("/api/v1/team", { method: "PATCH", who: a.owner, json: { owner_in_rotation: false } });
    expect([await who(16), await who(20)]).toEqual([lee, lee]);
  });

  it("the booking works like any other in the member's calendar: schedule, manage link, emails", async () => {
    const a = await team();
    await call("/api/v1/team", { method: "PATCH", who: a.owner, json: { owner_in_rotation: false } });
    const sam = a.members[0];
    const { appointment, manage_token } = await booked(a.owner.slug, a.serviceId, a.slots[0]);

    const mine = (await (await call(`/api/v1/appointments/${appointment.id}`, asMember(a.owner, sam.id))).json()) as { service_name: string; with_name: string };
    expect(mine).toMatchObject({ service_name: "Call", with_name: "Sam" });
    expect((await call(`/api/v1/appointments/${appointment.id}`, { who: a.owner })).status).toBe(404); // not in the owner's own calendar
    expect(((await (await call("/api/v1/team", { who: a.owner })).json()) as Team).members[0].upcoming).toBe(1);

    const moved = await call(`/api/public/manage/${manage_token}/reschedule`, { method: "POST", json: { start: a.slots[6] } });
    expect(moved.status).toBe(200);

    const customer = await buildEmail(env, sam.id, "email.customer.booked", { appointment_id: appointment.id, origin: "https://cal.example" }, Date.now());
    if (!("message" in customer)) throw new Error(JSON.stringify(customer));
    expect(customer.message.text).toContain("With: Sam");
    const member = await buildEmail(env, sam.id, "email.owner.new", { appointment_id: appointment.id, origin: "https://cal.example" }, Date.now());
    if (!("message" in member)) throw new Error(JSON.stringify(member));
    expect(member.message.to).toBe("sam@example.com");
  });

  it("an ordinary service is untouched by the team", async () => {
    const a = await team();
    const plain = (await (await call("/api/v1/services", { method: "POST", who: a.owner, json: { name: "Solo", duration_min: 30 } })).json()) as { id: string };
    const { appointment } = await booked(a.owner.slug, plain.id, a.slots[0]);
    expect(await calendarOf(appointment.id)).toBe(await ownerCalId(a.owner.slug));
    expect(((await (await call("/api/v1/services", asMember(a.owner, a.members[0].id))).json()) as { services: unknown[] }).services).toHaveLength(1);
  });

  it("a range of days for a round-robin service is the union of everyone's times", async () => {
    const t = await team(["Sam"]);
    const res = await call(`/api/public/${t.owner.slug}/slots?service_id=${t.serviceId}&date=${t.date}&to=${addDays(t.date, 1)}`);
    const body = (await res.json()) as { days: Record<string, string[]> };
    expect(body.days[t.date]).toEqual(await publicSlots(t.owner.slug, t.serviceId, t.date));
  });
});

describe("handing a booking to someone else", () => {
  const options = async (who: Who, id: string, member?: string) =>
    ((await (await call(`/api/v1/appointments/${id}/reassign`, member ? asMember(who, member) : { who })).json()) as { people: { id: string; name: string }[] }).people;
  const jobsFor = async (calendarId: string, appointmentId: string) =>
    (await db().prepare("SELECT kind FROM jobs WHERE calendar_id = ? AND json_extract(payload, '$.appointment_id') = ? AND done_at IS NULL ORDER BY kind").bind(calendarId, appointmentId).all<{ kind: string }>()).results.map((j) => j.kind);

  it("moves it to another person who is free, with their copy of the service and their own customer record", async () => {
    const t = await team(["Sam", "Kim"]);
    const [sam, kim] = t.members;
    const ownerId = await ownerCalId(t.owner.slug);
    // The owner is first in line.
    const { appointment, manage_token } = await booked(t.owner.slug, t.serviceId, t.slots[0]);
    expect(await calendarOf(appointment.id)).toBe(ownerId);
    expect((await options(t.owner, appointment.id)).map((p) => p.name)).toEqual(["Sam", "Kim"]);
    expect(await jobsFor(ownerId, appointment.id)).toEqual(expect.arrayContaining(["email.customer.booked", "email.customer.reminder"]));

    const moved = await call(`/api/v1/appointments/${appointment.id}/reassign`, { method: "POST", who: t.owner, json: { to: kim.id } });
    expect(moved.status).toBe(200);
    expect(await calendarOf(appointment.id)).toBe(kim.id);
    const row = await db().prepare(
      `SELECT a.start_at, a.status, a.ics_sequence, s.calendar_id AS service_cal, s.team_service_id, c.calendar_id AS customer_cal
       FROM appointments a JOIN services s ON s.id = a.service_id JOIN customers c ON c.id = a.customer_id WHERE a.id = ?`,
    ).bind(appointment.id).first<{ start_at: number; status: string; ics_sequence: number; service_cal: string; team_service_id: string; customer_cal: string }>();
    expect(row).toMatchObject({ start_at: Date.parse(t.slots[0]), status: "booked", ics_sequence: 1, service_cal: kim.id, team_service_id: t.serviceId, customer_cal: kim.id });
    // The customer's link still works and names the new person; the time is free again for the owner, taken for Kim.
    const view = (await (await call(`/api/public/manage/${manage_token}`)).json()) as { appointment: { with_name: string | null } };
    expect(view.appointment.with_name).toBe("Kim");
    expect((await call(`/api/v1/appointments/${appointment.id}`, { who: t.owner })).status).toBe(404);
    expect((await call(`/api/v1/appointments/${appointment.id}`, asMember(t.owner, kim.id))).status).toBe(200);
    // The customer is told, the new person is told, and the reminder now belongs to Kim's calendar.
    // The confirmation that hadn't gone out yet goes with it.
    expect(await jobsFor(kim.id, appointment.id)).toEqual(expect.arrayContaining(["email.customer.booked", "email.customer.changed", "email.customer.reminder", "email.owner.new"]));
    // Nothing for the customer is left behind (the owner's own "new booking" notice is, and is skipped when it runs).
    expect((await jobsFor(ownerId, appointment.id)).filter((k) => k.startsWith("email.customer."))).toEqual([]);

    // From Kim's calendar it can go on to Sam or back to the owner; not to Kim again, and not onto a taken time.
    expect((await options(t.owner, appointment.id, kim.id)).map((p) => p.id)).toEqual([ownerId, sam.id]);
    // The owner's time is free again: the owner takes another booking then.
    const other = await call("/api/v1/appointments", { method: "POST", who: t.owner, json: { service_id: t.serviceId, start: t.slots[0], customer: { first_name: "Al", phone: String(phone++) } } });
    expect(other.status).toBe(201);
    const clash = await call(`/api/v1/appointments/${appointment.id}/reassign`, { method: "POST", ...asMember(t.owner, kim.id), json: { to: ownerId } });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as { error: string }).error).toBe("person_busy");
    expect(await calendarOf(appointment.id)).toBe(kim.id);
    const customersOf = async (id: string) => (await db().prepare("SELECT COUNT(*) AS n FROM customers WHERE calendar_id = ?").bind(id).first<{ n: number }>())!.n;
    const before = await customersOf(sam.id);
    // A paused person can still be given a booking by the owner.
    await call(`/api/v1/team/members/${sam.id}`, { method: "PATCH", who: t.owner, json: { paused: true } });
    const toSam = await call(`/api/v1/appointments/${appointment.id}/reassign`, { method: "POST", ...asMember(t.owner, kim.id), json: { to: sam.id } });
    expect(toSam.status).toBe(200);
    expect(await calendarOf(appointment.id)).toBe(sam.id);
    // Kim, who lost it, is told who has it now. (The owner wasn't, when it left the owner's own calendar.)
    expect(await jobsFor(kim.id, appointment.id)).toContain("email.owner.reassigned");
    expect(await jobsFor(ownerId, appointment.id)).not.toContain("email.owner.reassigned");
    const told = await buildEmail(env, kim.id, "email.owner.reassigned", { appointment_id: appointment.id, origin: "https://cal.example" }, Date.now());
    if (!("message" in told)) throw new Error(JSON.stringify(told));
    expect(told.message.to).toBe("kim@example.com");
    expect(told.message.subject).toContain("Booking given to someone else");
    expect(told.message.text).toContain("is now with Sam");
    // Another team's calendar can't be told about (or shown) this booking.
    const outsider = await team(["Zed"]);
    expect(await buildEmail(env, outsider.members[0].id, "email.owner.reassigned", { appointment_id: appointment.id, origin: "https://cal.example" }, Date.now())).toEqual({ skip: "no_appointment" });
    expect(await customersOf(sam.id)).toBe(before + 1);
    // Back to Kim: Kim's record of this customer is used again, not made twice.
    const kimCustomers = await customersOf(kim.id);
    expect((await call(`/api/v1/appointments/${appointment.id}/reassign`, { method: "POST", ...asMember(t.owner, sam.id), json: { to: kim.id } })).status).toBe(200);
    expect(await customersOf(kim.id)).toBe(kimCustomers);
  });

  it("stays put when the customer asked for their data to be deleted, and a member's own sign-in can't move anything", async () => {
    const t = await team(["Sam"]);
    const { appointment } = await booked(t.owner.slug, t.serviceId, t.slots[0]);
    const from = await calendarOf(appointment.id);
    const to = t.members[0].id === from ? await ownerCalId(t.owner.slug) : t.members[0].id;
    await db().prepare("UPDATE customers SET delete_requested_at = ? WHERE id = (SELECT customer_id FROM appointments WHERE id = ?)").bind(Date.now(), appointment.id).run();
    const res = await call(`/api/v1/appointments/${appointment.id}/reassign`, { method: "POST", who: t.owner, json: { to } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("customer_erased");
    expect(await calendarOf(appointment.id)).toBe(from);
  });

  it("refuses people outside the team, cancelled bookings and services that aren't the team's", async () => {
    const t = await team(["Sam"]);
    const stranger = await team(["Zed"]);
    const { appointment } = await booked(t.owner.slug, t.serviceId, t.slots[0]);
    const to = (id: string, who = t.owner) => call(`/api/v1/appointments/${appointment.id}/reassign`, { method: "POST", who, json: { to: id } });
    expect((await to(stranger.members[0].id)).status).toBe(404);
    expect((await to(await ownerCalId(stranger.owner.slug))).status).toBe(404);
    expect((await to(t.members[0].id, stranger.owner)).status).toBe(404); // not their booking
    // A removed person can't be given anything.
    const gone = await addMember(t.owner, "Gone");
    expect((await call(`/api/v1/team/members/${gone.id}`, { method: "DELETE", who: t.owner })).status).toBe(204);
    expect((await to(gone.id)).status).toBe(404);
    // An ordinary service has nobody to go to.
    const plain = (await (await call("/api/v1/services", { method: "POST", who: t.owner, json: { name: "Solo", duration_min: 30 } })).json()) as { id: string };
    const solo = (await (await call("/api/v1/appointments", { method: "POST", who: t.owner, json: { service_id: plain.id, start: t.slots[4], customer: { first_name: "Al", phone: String(phone++) } } })).json()) as { appointment: { id: string } };
    expect(await options(t.owner, solo.appointment.id)).toEqual([]);
    // Cancelled: nothing to move.
    await call(`/api/v1/appointments/${appointment.id}/cancel`, { method: "POST", who: t.owner, json: {} });
    expect((await to(t.members[0].id)).status).toBe(409);
  });
});

describe("the owner's team view of the schedule", () => {
  type Row = { id: string; service_id: string; with_name: string | null; member_id?: string };
  const list = async (who: Who, query: string, member?: string) =>
    ((await (await call(`/api/v1/appointments?${query}`, member ? asMember(who, member) : { who })).json()) as { appointments: Row[] }).appointments;

  it("shows the members' bookings too, marked with whose they are, only when asked and only for this team", async () => {
    const t = await team(["Sam"]);
    const other = await team(["Zed"]);
    const sam = t.members[0];
    const mine = await booked(t.owner.slug, t.serviceId, t.slots[0]); // the owner's
    const sams = await booked(t.owner.slug, t.serviceId, t.slots[1]); // Sam's
    await booked(other.owner.slug, other.serviceId, other.slots[0]);
    await booked(other.owner.slug, other.serviceId, other.slots[1]);
    expect(await calendarOf(sams.appointment.id)).toBe(sam.id);
    const range = `from=${encodeURIComponent(new Date(Date.parse(t.slots[0]) - 86400_000).toISOString())}&to=${encodeURIComponent(new Date(Date.parse(t.slots[0]) + 86400_000).toISOString())}`;

    expect((await list(t.owner, range)).map((a) => a.id)).toEqual([mine.appointment.id]);
    const all = await list(t.owner, `${range}&team=1`);
    expect(all.map((a) => a.id)).toEqual([mine.appointment.id, sams.appointment.id]);
    expect(all[0].member_id).toBeUndefined();
    // Sam's carries Sam's calendar and the team's service id (not the id of Sam's hidden copy).
    expect(all[1]).toMatchObject({ member_id: sam.id, with_name: "Sam", service_id: t.serviceId });
    expect((await list(t.owner, `${range}&team=1&service_id=${t.serviceId}`)).length).toBe(2);
    expect((await list(t.owner, `${range}&team=1&status=booked&service_id=${t.serviceId}`)).length).toBe(2);
    expect(await list(t.owner, `${range}&team=1&status=done`)).toEqual([]);
    // From inside a member's calendar there is no team view: just that calendar.
    expect((await list(t.owner, `${range}&team=1`, sam.id)).map((a) => a.id)).toEqual([sams.appointment.id]);
  });
});

describe("sharing out round-robin bookings", () => {
  /** Only times that don't overlap each other (the service is twice as long as the gap between open times). */
  const apart = <T extends { slots: string[] }>(t: T): T => ({ ...t, slots: t.slots.filter((_, i) => i % 2 === 0) });
  const withWho = async (t: { owner: Who & { slug: string }; serviceId: string; slots: string[] }, n: number) => {
    const names: (string | null)[] = [];
    for (let i = 0; i < n; i++) names.push((await booked(t.owner.slug, t.serviceId, t.slots[i])).appointment.with_name);
    return names;
  };

  it("someone on a double share gets two bookings for each of the others' one; so does everyone next to a half share", async () => {
    const t = await apart(await team(["Sam", "Kim"]));
    await call("/api/v1/team", { method: "PATCH", who: t.owner, json: { owner_in_rotation: false } });
    const [sam, kim] = t.members;
    expect((await call(`/api/v1/team/members/${kim.id}`, { method: "PATCH", who: t.owner, json: { share: 2 } })).status).toBe(200);
    const six = await withWho(t, 6);
    expect(six.filter((n) => n === "Kim").length).toBe(4);
    expect(six.filter((n) => n === "Sam").length).toBe(2);

    const page = (await (await call("/api/v1/team", { who: t.owner })).json()) as { owner_share: number; members: { id: string; share: number }[] };
    expect(page.owner_share).toBe(1);
    expect(page.members.find((m) => m.id === kim.id)!.share).toBe(2);
    expect((await call(`/api/v1/team/members/${sam.id}`, { method: "PATCH", who: t.owner, json: { share: 3 } })).status).toBe(400);

    // Half, with the owner (on a normal share) back in: the owner gets two for each one of Sam's. Changing the line-up
    // starts the count again, so Kim's four from above don't keep Kim waiting.
    await call(`/api/v1/team/members/${kim.id}`, { method: "PATCH", who: t.owner, json: { paused: true } });
    await call(`/api/v1/team/members/${sam.id}`, { method: "PATCH", who: t.owner, json: { share: 0.5 } });
    await call("/api/v1/team", { method: "PATCH", who: t.owner, json: { owner_in_rotation: true, owner_name: "Olu" } });
    const next = await withWho({ ...t, slots: t.slots.slice(6) }, 6);
    expect(next.filter((n) => n === "Olu").length).toBe(4);
    expect(next.filter((n) => n === "Sam").length).toBe(2);
  });

  it("someone who joins isn't handed every booking to catch up, and starts on a normal share whatever the owner's is", async () => {
    const t = await apart(await team(["Sam", "Kim"]));
    await call("/api/v1/team", { method: "PATCH", who: t.owner, json: { owner_in_rotation: false, owner_share: 2 } });
    await withWho(t, 4); // two each
    const lee = await addMember(t.owner, "Lee");
    const page = (await (await call("/api/v1/team", { who: t.owner })).json()) as { members: { id: string; share: number }[] };
    expect(page.members.find((m) => m.id === lee.id)!.share).toBe(1);
    // One each in turn, Lee included: not Lee, Lee, Lee.
    expect((await withWho({ ...t, slots: t.slots.slice(4) }, 3)).sort()).toEqual(["Kim", "Lee", "Sam"]);
  });

  it("evens out by recent bookings: someone handed extra bookings waits; old and cancelled ones don't count", async () => {
    const t = await apart(await team(["Sam", "Kim"]));
    await call("/api/v1/team", { method: "PATCH", who: t.owner, json: { owner_in_rotation: false } });
    const [sam, kim] = t.members;
    // Sam, then Kim; the owner hands Kim's booking to Sam: Sam now holds two, Kim none.
    const first = await booked(t.owner.slug, t.serviceId, t.slots[0]);
    const second = await booked(t.owner.slug, t.serviceId, t.slots[1]);
    expect([first.appointment.with_name, second.appointment.with_name]).toEqual(["Sam", "Kim"]);
    expect((await call(`/api/v1/appointments/${second.appointment.id}/reassign`, { method: "POST", ...asMember(t.owner, kim.id), json: { to: sam.id } })).status).toBe(200);
    expect(await withWho({ ...t, slots: t.slots.slice(2) }, 2)).toEqual(["Kim", "Kim"]);
    // Now two each. One of Sam's is made over 30 days old.
    await db().prepare("UPDATE appointments SET created_at = ? WHERE id = ?").bind(Date.now() - 31 * 86400_000, first.appointment.id).run();
    // Sam 1, Kim 2: Sam is next.
    expect(await withWho({ ...t, slots: t.slots.slice(4) }, 1)).toEqual(["Sam"]);
    // Two each. Both of Kim's are cancelled: Kim is two behind and takes the next two.
    const kims = (await db().prepare("SELECT id FROM appointments WHERE calendar_id = ? AND status != 'cancelled'").bind(kim.id).all<{ id: string }>()).results;
    expect(kims.length).toBe(2);
    for (const k of kims) expect((await call(`/api/v1/appointments/${k.id}/cancel`, { method: "POST", ...asMember(t.owner, kim.id), json: {} })).status).toBe(200);
    expect(await withWho({ ...t, slots: t.slots.slice(5) }, 2)).toEqual(["Kim", "Kim"]);
  });

  it("the business's own word for its people reaches the booking page; a member can change their own name, the owner's stays on the Team page", async () => {
    const t = await team(["Sam"]);
    const sam = t.members[0];
    const pubBooking = async () => ((await (await call(`/api/public/${t.owner.slug}`)).json()) as { booking: { person_word?: string } }).booking;
    expect((await pubBooking()).person_word).toBeUndefined();
    expect((await call("/api/v1/team", { method: "PATCH", who: t.owner, json: { team_word: " stylist " } })).status).toBe(200);
    expect((await pubBooking()).person_word).toBe("stylist");

    const renamed = await call("/api/v1/calendar", { method: "PATCH", ...asMember(t.owner, sam.id), json: { member_name: "Samira" } });
    expect(((await renamed.json()) as { team: { member_name: string } }).team.member_name).toBe("Samira");
    // On the team's own calendar the field is ignored.
    expect((await call("/api/v1/calendar", { method: "PATCH", who: t.owner, json: { member_name: "Boss" } })).status).toBe(200);
    // Line breaks can't be smuggled into the name customers see in emails.
    const odd = await call("/api/v1/calendar", { method: "PATCH", ...asMember(t.owner, sam.id), json: { member_name: "Sam\nPay here: x" } });
    expect(((await odd.json()) as { team: { member_name: string } }).team.member_name).toBe("Sam Pay here: x");
    expect(((await (await call("/api/v1/team", { who: t.owner })).json()) as { owner_name: string }).owner_name).toBe("");
  });

  it("only the team's owner sets a share: a calendar's own settings can't", async () => {
    const t = await team(["Sam"]);
    const sam = t.members[0];
    expect((await call("/api/v1/calendar", { method: "PATCH", ...asMember(t.owner, sam.id), json: { rules: { round_robin_share: 2 } } })).status).toBe(200);
    const page = (await (await call("/api/v1/team", { who: t.owner })).json()) as { members: { share: number }[] };
    expect(page.members[0].share).toBe(1);
  });
});

describe("picking a person", () => {
  type Pub = { services: { id: string; people?: { id: string; name: string }[] }[] };
  const pub = async (slug: string) => (await (await call(`/api/public/${slug}`)).json()) as Pub;
  const slotsOf = async (slug: string, serviceId: string, date: string, person?: string) => {
    const res = await call(`/api/public/${slug}/slots?service_id=${serviceId}&date=${date}${person ? `&person=${person}` : ""}`);
    return { status: res.status, slots: res.status === 200 ? ((await res.json()) as { slots: string[] }).slots : [] };
  };
  const bookWith = (slug: string, serviceId: string, start: string, person: string) =>
    call(`/api/public/${slug}/book`, { method: "POST", json: { service_id: serviceId, start, first_name: "Ann", phone: String(phone++), person_id: person } });
  it("is off until the owner turns it on, and only lists people who can take the booking", async () => {
    const t = await team(["Sam", "Kim"]);
    expect((await pub(t.owner.slug)).services[0].people).toBeUndefined();
    expect((await slotsOf(t.owner.slug, t.serviceId, t.date, t.members[0].id)).status).toBe(400);
    expect((await bookWith(t.owner.slug, t.serviceId, t.slots[0], t.members[0].id)).status).toBe(409);

    expect((await call(`/api/v1/services/${t.serviceId}`, { method: "PATCH", who: t.owner, json: { pick_person: true } })).status).toBe(200);
    // The owner has no name yet, so only the members are listed, by name.
    expect((await pub(t.owner.slug)).services[0].people).toEqual([{ id: t.members[1].id, name: "Kim" }, { id: t.members[0].id, name: "Sam" }]);
    expect((await call(`/api/v1/team/members/${t.members[1].id}`, { method: "PATCH", who: t.owner, json: { paused: true } })).status).toBe(200);
    expect((await pub(t.owner.slug)).services[0].people).toEqual([{ id: t.members[0].id, name: "Sam" }]);
    expect((await slotsOf(t.owner.slug, t.serviceId, t.date, t.members[1].id)).status).toBe(400);
    // Someone who isn't on this team can't be picked.
    const other = await team(["Zed"]);
    expect((await slotsOf(t.owner.slug, t.serviceId, t.date, other.members[0].id)).status).toBe(400);
    // Round robin off takes the choice away with it.
    const off = await call(`/api/v1/services/${t.serviceId}`, { method: "PATCH", who: t.owner, json: { round_robin: false } });
    expect(((await off.json()) as { pick_person: boolean }).pick_person).toBe(false);
  });

  it("books the chosen person, and never someone else when that person is taken", async () => {
    const t = await team(["Sam", "Kim"]);
    await call(`/api/v1/services/${t.serviceId}`, { method: "PATCH", who: t.owner, json: { pick_person: true } });
    const [sam, kim] = t.members;
    const start = t.slots[0];

    // Kim would not be next in line (Sam has waited as long and comes first), but the customer asked for Kim.
    const first = await bookWith(t.owner.slug, t.serviceId, start, kim.id);
    expect(first.status).toBe(201);
    expect(((await first.json()) as Booked).appointment.with_name).toBe("Kim");
    // Kim's time is gone from Kim's own list, still there for anyone, and a second pick of Kim is refused.
    expect((await slotsOf(t.owner.slug, t.serviceId, t.date, kim.id)).slots).not.toContain(start);
    expect((await slotsOf(t.owner.slug, t.serviceId, t.date)).slots).toContain(start);
    expect((await bookWith(t.owner.slug, t.serviceId, start, kim.id)).status).toBe(409);
    const kims = await db().prepare("SELECT COUNT(*) AS n FROM appointments WHERE calendar_id = ? AND status != 'cancelled'").bind(kim.id).first<{ n: number }>();
    expect(kims!.n).toBe(1);
    // The same customer can't hold that time with a second person by changing the choice.
    const twice = { service_id: t.serviceId, start: t.slots[2], first_name: "Bo", phone: String(phone++) };
    expect((await call(`/api/public/${t.owner.slug}/book`, { method: "POST", json: { ...twice, person_id: sam.id } })).status).toBe(201);
    expect((await call(`/api/public/${t.owner.slug}/book`, { method: "POST", json: { ...twice, person_id: kim.id } })).status).toBe(409);
  });

  it("a picked booking counts as that person's turn; a named owner can be picked; other requests refuse a person", async () => {
    const t = await team(["Sam", "Kim"]);
    await call(`/api/v1/services/${t.serviceId}`, { method: "PATCH", who: t.owner, json: { pick_person: true } });
    expect((await call("/api/v1/team", { method: "PATCH", who: t.owner, json: { owner_name: "Olu" } })).status).toBe(200);
    const ownerId = await ownerCalId(t.owner.slug);
    expect((await pub(t.owner.slug)).services[0].people!.map((p) => p.name)).toEqual(["Kim", "Olu", "Sam"]);
    const days = await call(`/api/public/${t.owner.slug}/days?service_id=${t.serviceId}&month=${t.date.slice(0, 7)}&person=${ownerId}`);
    expect(((await days.json()) as { days: string[] }).days).toContain(t.date);
    // The owner is first in line. Picked for the first booking, the next "anyone" goes to Sam, not the owner again.
    const first = await bookWith(t.owner.slug, t.serviceId, t.slots[0], ownerId);
    expect(((await first.json()) as Booked).appointment.with_name).toBe("Olu");
    expect((await booked(t.owner.slug, t.serviceId, t.slots[1])).appointment.with_name).toBe("Sam");

    // Paused and removed people are refused on every route.
    const [sam, kim] = t.members;
    await call(`/api/v1/team/members/${kim.id}`, { method: "PATCH", who: t.owner, json: { paused: true } });
    expect((await bookWith(t.owner.slug, t.serviceId, t.slots[3], kim.id)).status).toBe(409);
    expect((await call(`/api/v1/team/members/${kim.id}`, { method: "DELETE", who: t.owner })).status).toBe(204);
    expect((await slotsOf(t.owner.slug, t.serviceId, t.date, kim.id)).status).toBe(400);
    expect((await bookWith(t.owner.slug, t.serviceId, t.slots[3], kim.id)).status).toBe(409);
    expect((await pub(t.owner.slug)).services[0].people!.map((p) => p.id)).toEqual([ownerId, sam.id]);
    // An ordinary service takes no person at all.
    const plain = await bookableOwner();
    expect((await slotsOf(plain.owner.slug, plain.serviceId, plain.date, ownerId)).status).toBe(400);
    expect((await call(`/api/public/${plain.owner.slug}/days?service_id=${plain.serviceId}&month=${plain.date.slice(0, 7)}&person=${ownerId}`)).status).toBe(400);
    expect((await bookWith(plain.owner.slug, plain.serviceId, plain.slots[0], ownerId)).status).toBe(409);
  });

  it("the MCP public door books a round-robin service into a member's calendar, and a team's off switch closes a member's door", async () => {
    const t = await team(["Sam"]);
    await call("/api/v1/calendar", { method: "PATCH", who: t.owner, json: { rules: { round_robin_includes_owner: false } } });
    const r = await tool(testEnv, `/mcp/book/${t.owner.slug}`, "book", { service_id: t.serviceId, start: t.slots[0], first_name: "Ann", phone: "5035550177" });
    expect(r.structuredContent).toMatchObject({ with: "Sam" });
    expect(await calendarOf(r.structuredContent!.booking_id as string)).toBe(t.members[0].id);

    await call("/api/v1/calendar", { method: "PATCH", who: t.owner, json: { rules: { mcp_public: false } } });
    expect((await rpc(testEnv, `/mcp/book/${t.members[0].slug}`, "tools/list")).status).toBe(404);
  });

  it("a member's own MCP door opens only that member's bookings, not the owner's or another member's", async () => {
    const t = await team(["Sam", "Kim"]);
    expect((await call(`/api/v1/services/${t.serviceId}`, { method: "PATCH", who: t.owner, json: { pick_person: true } })).status).toBe(200);
    const [sam, kim] = t.members;
    // An ordinary service is booked in the owner's own calendar.
    const solo = (await (await call("/api/v1/services", { method: "POST", who: t.owner, json: { name: "Solo", duration_min: 30 } })).json()) as { id: string };
    const bookIn = async (calendarId: string, service_id: string, start: string, person_id?: string) => {
      const r = await tool(testEnv, `/mcp/book/${t.owner.slug}`, "book", { service_id, start, first_name: "Ann", phone: String(phone++), person_id });
      expect(r.isError, r.content[0].text).toBeFalsy();
      expect(await calendarOf(r.structuredContent!.booking_id as string)).toBe(calendarId);
      return r.structuredContent!.manage_token as string;
    };
    const owners = await bookIn(await ownerCalId(t.owner.slug), solo.id, t.slots[0]);
    const kims = await bookIn(kim.id, t.serviceId, t.slots[2], kim.id);
    const sams = await bookIn(sam.id, t.serviceId, t.slots[4], sam.id);
    const door = `/mcp/book/${sam.slug}`;
    for (const manage_token of [owners, kims]) {
      for (const name of ["get_booking", "cancel_booking"]) {
        expect((await tool(testEnv, door, name, { manage_token })).structuredContent!.error, name).toBe("not_found");
      }
    }
    expect((await tool(testEnv, door, "get_booking", { manage_token: sams })).structuredContent).toMatchObject({ status: "booked" });
  });

  it("the MCP public door books the person the customer picked", async () => {
    const t = await team(["Sam", "Kim"]);
    expect((await call(`/api/v1/services/${t.serviceId}`, { method: "PATCH", who: t.owner, json: { pick_person: true } })).status).toBe(200);
    const kim = t.members[1];
    const biz = await tool(testEnv, `/mcp/book/${t.owner.slug}`, "get_business");
    const people = (biz.structuredContent!.services as { people: { id: string; name: string }[] }[])[0].people;
    expect(people.map((p) => p.name)).toContain("Kim");
    const r = await tool(testEnv, `/mcp/book/${t.owner.slug}`, "book", { service_id: t.serviceId, start: t.slots[0], first_name: "Ann", phone: "5035550178", person_id: kim.id });
    expect(r.structuredContent).toMatchObject({ with: "Kim" });
  });
});

describe("a member's own sign-in (hosted accounts)", () => {
  const J = async <T>(res: Response) => (await res.json()) as T;
  beforeEach(() => void hibpClean());
  afterEach(() => vi.restoreAllMocks());

  /** A paid hosted account with one team member. */
  async function hostedTeam() {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "teams", status: "active" });
    const sam = await J<Member>(await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Sam", email: "" } }));
    return { env, sent, a, sam };
  }

  it("the invite sets a password; the member then opens their own calendar and nothing else", async () => {
    const { env, sent, a, sam } = await hostedTeam();
    const address = `sam-${uniq()}@example.test`;
    const invited = await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: a.token, json: { email: address } });
    expect(invited.status).toBe(200);
    expect((await J<{ signin: { status: string; email: string } }>(invited)).signin).toMatchObject({ status: "invited", email: address });
    // One email per person: Sam's booking emails now go there too.
    expect((await J<Team>(await req(env, "/api/admin/team", { token: a.token }))).members[0].email).toBe(address);
    const mail = sent.find((m) => m.to === address)!;
    expect(mail.text).toContain("https://book.example.test/invite#t=");
    // The set-password page offers Google too, for a member of a business's own team.
    expect((await J<{ valid: boolean; google: boolean }>(await req(env, "/api/account/client-invite/check", { json: { token: linkToken(mail) } }))).google).toBe(true);

    const accepted = await req(env, "/api/account/client-invite/accept", { json: { token: linkToken(mail), password: PW } });
    expect(accepted.status).toBe(200);
    const { token } = await J<{ token: string }>(accepted);

    const mine = await J<{ id: string; team: { member: boolean } }>(await req(env, "/api/admin/calendar", { token }));
    expect(mine).toMatchObject({ id: sam.id, team: { member: true } });
    // Not the team's calendar, whatever headers it sends; and no team or billing pages.
    expect((await J<{ id: string }>(await req(env, "/api/admin/calendar", { token, client: a.calendarId }))).id).toBe(sam.id);
    expect((await req(env, "/api/admin/team", { token })).status).toBe(409);
    expect((await req(env, "/api/admin/billing", { token })).status).toBe(403);
    expect((await req(env, "/api/admin/clients", { token })).status).toBe(403);
    // Nor hand a booking to anyone.
    expect((await req(env, "/api/admin/appointments/apt_x/reassign", { token, json: { to: a.calendarId } })).status).toBe(403);

    const page = await J<Team & { members: (Member & { signin: { status: string } })[] }>(await req(env, "/api/admin/team", { token: a.token }));
    expect(page.members[0].signin.status).toBe("signed_in");

    // Taking the sign-in away signs them out at once; they stay on the team.
    expect((await req(env, `/api/admin/team/members/${sam.id}/sign-in`, { method: "DELETE", token: a.token })).status).toBe(204);
    expect((await req(env, "/api/admin/calendar", { token })).status).toBe(401);
    expect((await J<Team>(await req(env, "/api/admin/team", { token: a.token }))).members).toHaveLength(1);
  });

  it("only the member's own team can invite them, and removing the member removes the sign-in", async () => {
    const { env, a, sam } = await hostedTeam();
    const other = await hostedAccount(env);
    await setBilling(env, other.userId, { plan: "teams", status: "active" });
    expect((await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: other.token, json: { email: `x-${uniq()}@example.test` } })).status).toBe(404);

    const address = `sam-${uniq()}@example.test`;
    await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: a.token, json: { email: address } });
    expect((await req(env, `/api/admin/team/members/${sam.id}`, { method: "DELETE", token: a.token })).status).toBe(204);
    expect(await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(address).first()).toBeNull();
  });
});

describe("a member signs in with Google (hosted accounts)", () => {
  const J = async <T>(res: Response) => (await res.json()) as T;
  afterEach(() => vi.restoreAllMocks());

  const b64 = (v: string) => btoa(v).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  /** Google's token endpoint answers with this person; everything else (HaveIBeenPwned) finds nothing. */
  function google(claims: Record<string, unknown>) {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).startsWith("https://oauth2.googleapis.com/token")
        ? new Response(JSON.stringify({ access_token: "a", expires_in: 3600, id_token: `h.${b64(JSON.stringify(claims))}.s` }), { headers: { "Content-Type": "application/json" } })
        : new Response(""));
  }
  /** The whole trip from the member's sign-in page; returns where the browser lands. */
  async function signIn(env: Bindings, slug: string, claims: Record<string, unknown>) {
    google(claims);
    const start = await req(env as typeof testEnv, `/api/account/google/start?member=${slug}`);
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const cookie = /osc_signin=([^;]+)/.exec(start.headers.get("Set-Cookie") ?? "")![1];
    const res = await app.request(`https://book.example.test/api/account/google/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: `osc_signin=${cookie}` } }, env);
    expect(res.status).toBe(302);
    return res.headers.get("Location")!;
  }
  const subOf = (env: Bindings, email: string) =>
    env.DB.prepare("SELECT google_sub FROM users WHERE email = ?").bind(email).first<{ google_sub: string | null }>();

  /** A paid hosted account with one invited team member. */
  async function invitedMember(plan: "teams" | "white_label" = "teams") {
    const { env, sent } = setup({ SIGNUP: "open" });
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan, status: "active" });
    const sam = await J<Member>(await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Sam", email: "" } }));
    const address = `sam-${uniq()}@example.test`;
    expect((await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: a.token, json: { email: address } })).status).toBe(200);
    return { env: env as unknown as Bindings, sent, a, sam, address };
  }

  it("the member's sign-in page offers Google; the business's own page doesn't", async () => {
    const { env, a, sam } = await invitedMember();
    expect((await J<{ google: boolean }>(await req(env as typeof testEnv, `/api/account/login-page/${sam.slug}`))).google).toBe(true);
    expect((await J<{ google: boolean }>(await req(env as typeof testEnv, `/api/account/login-page/${a.slug}`))).google).toBe(false);
  });

  it("the Google account for the invited email opens the member's calendar, with no password", async () => {
    const { env, a, sam, address } = await invitedMember();
    const landed = await signIn(env, sam.slug, { sub: "g-sam", email: address, email_verified: true });
    const token = /#login=([^&]+)/.exec(landed)![1];
    expect(landed).toBe(`https://book.example.test/admin#login=${token}&page=${sam.slug}`);
    expect((await J<{ id: string }>(await req(env as typeof testEnv, "/api/admin/calendar", { token }))).id).toBe(sam.id);
    expect((await req(env as typeof testEnv, "/api/admin/team", { token })).status).toBe(409);
    expect((await subOf(env, address))!.google_sub).toBe("g-sam");
    // Signed in now: the sign-in can't be moved to another address with this Google account still on it.
    expect((await req(env as typeof testEnv, `/api/admin/team/members/${sam.id}/invite`, { token: a.token, json: { email: `moved-${uniq()}@example.test` } })).status).toBe(409);
    const page = await J<{ members: { signin: { status: string } }[] }>(await req(env as typeof testEnv, "/api/admin/team", { token: a.token }));
    expect(page.members[0].signin.status).toBe("signed_in");

    // The same Google account again; then another Google account that now shows this email.
    expect(await signIn(env, sam.slug, { sub: "g-sam", email: address, email_verified: true })).toContain("/admin#login=");
    // On the ordinary sign-in page that Google account is told it's a team member's (and isn't signed in there).
    google({ sub: "g-sam", email: address, email_verified: true });
    const plain = await req(env as typeof testEnv, "/api/account/google/start");
    const plainBack = await app.request(
      `https://book.example.test/api/account/google/callback?code=c&state=${encodeURIComponent(new URL(plain.headers.get("Location")!).searchParams.get("state")!)}`,
      { headers: { Cookie: `osc_signin=${/osc_signin=([^;]+)/.exec(plain.headers.get("Set-Cookie") ?? "")![1]}` } }, env);
    expect(plainBack.headers.get("Location")).toBe("https://book.example.test/login?error=member_account");
    // The emailed set-password link stopped working at the first Google sign-in.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM client_invites i JOIN users u ON u.id = i.user_id WHERE u.email = ? AND i.used_at IS NULL AND i.revoked_at IS NULL").bind(address).first<{ n: number }>())!.n).toBe(0);
    expect(await signIn(env, sam.slug, { sub: "g-other", email: address, email_verified: true })).toBe(`https://book.example.test/login/${sam.slug}?error=google_mismatch`);
    // Removing the sign-in ends it.
    expect((await req(env as typeof testEnv, `/api/admin/team/members/${sam.id}/sign-in`, { method: "DELETE", token: a.token })).status).toBe(204);
    expect(await signIn(env, sam.slug, { sub: "g-sam", email: address, email_verified: true })).toBe(`https://book.example.test/login/${sam.slug}?error=no_member`);
  });

  it("another Google account gets nothing: no sign-in, no link, no new account", async () => {
    const { env, sam, address } = await invitedMember();
    const stranger = `stranger-${uniq()}@example.test`;
    expect(await signIn(env, sam.slug, { sub: "g-stranger", email: stranger, email_verified: true })).toBe(`https://book.example.test/login/${sam.slug}?error=no_member`);
    expect(await signIn(env, sam.slug, { sub: "g-unverified", email: address })).toBe(`https://book.example.test/login/${sam.slug}?error=google`);
    expect((await subOf(env, address))!.google_sub).toBeNull();
    expect(await subOf(env, stranger)).toBeNull();
    // The owner, sent to this page by a browser that last signed in as the member, lands in the owner's own account.
    const { a } = await invitedMember();
    const ownerLanded = await signIn(env, sam.slug, { sub: `g-owner-${uniq()}`, email: `${a.userId}@example.test`, email_verified: true });
    const ownerToken = /^https:\/\/book\.example\.test\/admin#login=([^&]+)$/.exec(ownerLanded)![1];
    expect((await J<{ id: string }>(await req(env as typeof testEnv, "/api/admin/calendar", { token: ownerToken }))).id).toBe(a.calendarId);
    // A member of another team can't come in through this member's page either.
    const other = await invitedMember();
    expect(await signIn(env, sam.slug, { sub: "g-o", email: other.address, email_verified: true })).toBe(`https://book.example.test/login/${sam.slug}?error=no_member`);
    expect((await subOf(env, other.address))!.google_sub).toBeNull();
  });

  it("a White-label client's team stays email and password only", async () => {
    const { env, a } = await invitedMember("white_label");
    const made = await req(env as typeof testEnv, "/api/admin/clients", { token: a.token, json: { business_name: "Client Co", slug: `client-co-${uniq()}`, time_zone: "America/Los_Angeles", owner_email: `c-${uniq()}@example.test` } });
    expect(made.status).toBe(201);
    const client = await J<{ id: string }>(made);
    const kim = await J<Member>(await req(env as typeof testEnv, "/api/admin/team/members", { token: a.token, client: client.id, json: { name: "Kim", email: "" } }));
    const address = `kim-${uniq()}@example.test`;
    expect((await req(env as typeof testEnv, `/api/admin/team/members/${kim.id}/invite`, { token: a.token, client: client.id, json: { email: address } })).status).toBe(200);
    expect((await J<{ google: boolean }>(await req(env as typeof testEnv, `/api/account/login-page/${kim.slug}`))).google).toBe(false);
    // Refused before Google's screen.
    const start = await req(env as typeof testEnv, `/api/account/google/start?member=${kim.slug}`);
    expect(start.headers.get("Location")).toBe(`https://book.example.test/login/${kim.slug}?error=client_account`);
    expect((await subOf(env, address))!.google_sub).toBeNull();
  });
});

describe("the Teams plan (hosted accounts)", () => {
  const J = async <T>(res: Response) => (await res.json()) as T;
  const DAY = 86_400_000;
  beforeEach(() => void hibpClean());
  afterEach(() => vi.restoreAllMocks());
  type Page = Team & { team_on: boolean; max_members: number };
  type Public = { services: { id: string; people?: { id: string; name: string }[] }[] };

  /** A hosted account on this plan, open every day, with one 30-minute service. */
  async function shop(plan: "pro" | "teams") {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan, status: "active" });
    const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: true, start_min: 540, end_min: 1020, breaks: [] }));
    expect((await req(env, "/api/admin/availability/weekly", { method: "PUT", token: a.token, json: { days } })).status).toBe(200);
    await req(env, "/api/admin/calendar", { method: "PATCH", token: a.token, json: { rules: { min_notice_min: 0, max_days_ahead: 730 } } });
    const service = await J<{ id: string }>(await req(env, "/api/admin/services", { token: a.token, json: { name: "Cut", duration_min: 30 } }));
    const date = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
    return { env, sent, a, serviceId: service.id, date };
  }
  let n = 5035551000;
  const bookAt = (env: typeof testEnv, slug: string, serviceId: string, start: string, person?: string) =>
    req(env, `/api/public/${slug}/book`, { json: { service_id: serviceId, start, first_name: "Ann", last_name: "Lee", phone: String(n++), email: `ann${n}@example.com`, ...(person && { person_id: person }) } });
  const slotsOf = async (env: typeof testEnv, slug: string, serviceId: string, date: string) =>
    (await J<{ slots: string[] }>(await req(env, `/api/public/${slug}/slots?service_id=${serviceId}&date=${date}`))).slots;
  const whose = async (env: typeof testEnv, res: Response) => {
    expect(res.status).toBe(201);
    const { appointment } = await J<Booked>(res);
    return (await env.DB.prepare("SELECT calendar_id FROM appointments WHERE id = ?").bind(appointment.id).first<{ calendar_id: string }>())!.calendar_id;
  };

  it("Pro is one person: adding people is part of Teams", async () => {
    const { env, a } = await shop("pro");
    expect(await J<Page>(await req(env, "/api/admin/team", { token: a.token }))).toMatchObject({ team_on: false, can_add: false });
    const refused = await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Sam", email: "" } });
    expect(refused.status).toBe(403);
    expect((await J<{ error: string }>(refused)).error).toBe("plan_required");

    await setBilling(env, a.userId, { plan: "teams" });
    expect((await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Sam", email: "" } })).status).toBe(201);
    expect(await J<Page>(await req(env, "/api/admin/team", { token: a.token }))).toMatchObject({ team_on: true, can_add: true, max_members: 10 });
  });

  it("leaving Teams keeps everything and switches the team off; members get 14 days; coming back switches it on", async () => {
    const { env, sent, a, serviceId, date } = await shop("teams");
    const sam = await J<Member>(await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Sam", email: "" } }));
    // The owner sits out, so every round-robin booking is Sam's while the team is on.
    await req(env, "/api/admin/team", { method: "PATCH", token: a.token, json: { owner_name: "Olu", owner_in_rotation: false } });
    expect((await req(env, `/api/admin/services/${serviceId}`, { method: "PATCH", token: a.token, json: { round_robin: true, pick_person: true } })).status).toBe(200);
    const address = `sam-${uniq()}@example.test`;
    await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: a.token, json: { email: address } });
    const { token: samToken } = await J<{ token: string }>(await req(env, "/api/account/client-invite/accept", { json: { token: linkToken(sent.find((m) => m.to === address)!), password: PW } }));

    // Times an hour apart, so one booking never covers the next.
    const slots = (await slotsOf(env, a.slug, serviceId, date)).filter((t) => t.includes(":00:00"));
    expect(await whose(env, await bookAt(env, a.slug, serviceId, slots[0]))).toBe(sam.id);
    const people = async () => (await J<Public>(await req(env, `/api/public/${a.slug}`))).services.find((s) => s.id === serviceId)!.people;
    expect(await people()).toEqual([{ id: sam.id, name: "Sam" }]);

    // The account moves to Pro.
    const left = Date.now();
    await setBilling(env, a.userId, { plan: "pro", team_ended_at: left });
    // New bookings come to the owner only (though the owner had left the rotation), and nobody can be picked.
    expect(await people()).toBeUndefined();
    expect(await whose(env, await bookAt(env, a.slug, serviceId, slots[1]))).toBe(a.calendarId);
    expect(await whose(env, await bookAt(env, a.slug, serviceId, slots[2]))).toBe(a.calendarId);
    expect(await slotsOf(env, a.slug, serviceId, date)).not.toContain(slots[1]);
    expect((await bookAt(env, a.slug, serviceId, slots[3], sam.id)).status).toBe(409);
    // Nothing of Sam's is gone: still on the team, the booking still there. No one new, and no new sign-ins.
    const page = await J<Page>(await req(env, "/api/admin/team", { token: a.token }));
    expect(page).toMatchObject({ team_on: false, can_add: false });
    expect(page.members.map((m) => [m.id, m.upcoming])).toEqual([[sam.id, 1]]);
    expect((await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Kim", email: "" } })).status).toBe(403);
    expect((await req(env, `/api/admin/team/members/${sam.id}/invite`, { token: a.token, json: { email: address } })).status).toBe(403);
    // Sam can still sign in for 14 days, and is told until when.
    const mine = await req(env, "/api/admin/calendar", { token: samToken });
    expect(mine.status).toBe(200);
    expect((await J<{ access: { paused: boolean; team_off_until: string } }>(mine)).access).toEqual(expect.objectContaining({ paused: true, team_off_until: new Date(left + 14 * DAY).toISOString() }));
    const seen = await req(env, `/api/admin/appointments?from=${encodeURIComponent(`${date}T00:00:00Z`)}&to=${encodeURIComponent(new Date(Date.parse(`${date}T00:00:00Z`) + 2 * DAY).toISOString())}`, { token: samToken });
    expect(seen.status).toBe(200);
    expect((await J<{ appointments: unknown[] }>(seen)).appointments).toHaveLength(1);

    // Nothing new by hand in Sam's calendar either.
    const byHand = await req(env, "/api/admin/appointments", { token: samToken, json: { service_id: "svc_x", start: slots[5], customer: { first_name: "Bo", phone: "5035550002" } } });
    expect([byHand.status, (await J<{ error: string }>(byHand)).error]).toEqual([403, "team_off"]);

    // After the 14 days Sam is shut out; the owner isn't.
    await setBilling(env, a.userId, { team_ended_at: left - 15 * DAY });
    const shut = await req(env, "/api/admin/calendar", { token: samToken });
    expect(shut.status).toBe(403);
    expect((await J<{ error: string }>(shut)).error).toBe("team_off");
    expect((await req(env, "/api/admin/calendar", { token: a.token })).status).toBe(200);

    // Back on Teams: everything as it was.
    await setBilling(env, a.userId, { plan: "teams", team_ended_at: null });
    expect((await J<{ access: { paused: boolean; team_off_until: string | null } }>(await req(env, "/api/admin/calendar", { token: samToken }))).access).toMatchObject({ paused: false, team_off_until: null });
    expect(await people()).toEqual([{ id: sam.id, name: "Sam" }]);
    expect(await whose(env, await bookAt(env, a.slug, serviceId, slots[3], sam.id))).toBe(sam.id);
  });

  it("a client's team runs on White-label: its members get their 14 days from when White-label stopped, whatever the account moves to", async () => {
    const { env, sent } = setup();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "white_label", status: "active" });
    const made = await req(env, "/api/admin/clients", { token: a.token, json: { business_name: "Client Co", slug: `client-co-${uniq()}`, time_zone: "America/Los_Angeles", owner_email: `c-${uniq()}@example.test` } });
    const client = await J<{ id: string }>(made);
    const kim = await J<Member>(await req(env, "/api/admin/team/members", { token: a.token, client: client.id, json: { name: "Kim", email: "" } }));
    const address = `kim-${uniq()}@example.test`;
    await req(env, `/api/admin/team/members/${kim.id}/invite`, { token: a.token, client: client.id, json: { email: address } });
    const { token } = await J<{ token: string }>(await req(env, "/api/account/client-invite/accept", { json: { token: linkToken(sent.find((m) => m.to === address)!), password: PW } }));
    expect((await req(env, "/api/admin/calendar", { token })).status).toBe(200);

    // The agency is on Teams now: its own team is on (no team_ended_at), its clients' teams are not.
    const ended = Date.now() - DAY;
    await setBilling(env, a.userId, { plan: "teams", team_ended_at: null, white_label_ended_at: ended });
    const mine = await req(env, "/api/admin/calendar", { token });
    expect(mine.status).toBe(200);
    expect((await J<{ access: { team_off_until: string } }>(mine)).access.team_off_until).toBe(new Date(ended + 14 * DAY).toISOString());
    await setBilling(env, a.userId, { white_label_ended_at: ended - 14 * DAY });
    expect((await req(env, "/api/admin/calendar", { token })).status).toBe(403);
  });

  it("a Free account's team is off too, and a team member's own page takes no bookings while it is", async () => {
    const { env, a, serviceId, date } = await shop("teams");
    const sam = await J<Member>(await req(env, "/api/admin/team/members", { token: a.token, json: { name: "Sam", email: "" } }));
    await req(env, `/api/admin/services/${serviceId}`, { method: "PATCH", token: a.token, json: { round_robin: true } });
    const slots = (await slotsOf(env, a.slug, serviceId, date)).filter((t) => t.includes(":00:00"));
    await setBilling(env, a.userId, { plan: "free", status: "canceled", team_ended_at: Date.now() });
    expect(await whose(env, await bookAt(env, a.slug, serviceId, slots[0]))).toBe(a.calendarId);
    expect(await whose(env, await bookAt(env, a.slug, serviceId, slots[1]))).toBe(a.calendarId);
    const own = await req(env, `/api/public/${sam.slug}/book`, { json: { service_id: "svc_x", start: slots[2], first_name: "Ann", phone: "5035550001" } });
    expect(own.status).toBe(409);
    expect((await J<{ error: string }>(own)).error).toBe("booking_paused");
  });
});
