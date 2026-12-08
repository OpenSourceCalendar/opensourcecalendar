// The owner tools: for a full-access key. Like the booking tools they hold no rules: each calls the owner API route
// the admin screens call (mcp/owner-api.ts), and says the answer in a sentence plus the same facts as data.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isDate } from "../lib/http";
import { addDays, localToUtc } from "../slots/tz";
import { own, type OwnResult, type Target } from "./owner-api";
import { BOOKS, CHANGES_BOOKING, READ, count, fail, labels, ok, sayName, sayTime, sayWhen, told, type Door, type Hints, type Result } from "./tools";

/** Every id argument: it goes into a path or a header, so nothing but the characters our ids are made of. */
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** On every owner tool: act in a team member's calendar, or in one White-label client's. */
const Where = {
  member_id: Id.optional().describe("The id of a team member, to act in that person's calendar."),
  client_id: Id.optional().describe("The id of a client business, to act in that client's calendar."),
};
const where = (a: Target): Target => ({ member_id: a.member_id, client_id: a.client_id });
const enc = encodeURIComponent;

/** What a booking made by book_for_customer is saved as. Counted toward the Free plan's month like a booking-page one (billing/limit.ts; routes/appointments.ts). */
const OWNER_SOURCE = "mcp_owner";

export const WHY: Record<string, string> = {
  not_found: "I couldn't find that.",
  calendar_not_found: "I couldn't find that calendar, person or client.",
  unauthorized: "This key or connection can't do that.",
  forbidden: "This sign-in can't do that.",
  plan_required: "This isn't included in this account.",
  team_off: "Team features are off for this account, so that person's calendar takes nothing new.",
  not_a_team: "That is a team member's calendar: it has no team of its own.",
  team_service: "That service belongs to the team, so it is changed on the team's calendar.",
  team_setting: "That is set on the team's calendar.",
  slot_unavailable: "That time isn't open.",
  slot_taken: "That time was just taken.",
  not_active: "That booking is cancelled or finished. Setting its status back to booked un-cancels it.",
  person_busy: "That person already has something then.",
  customer_erased: "That customer's details were erased, so the booking can't be handed over.",
  changed_meanwhile: "That booking changed a moment ago, so nothing was done. Reading it again shows how it is now.",
  customer_exists: "Another customer already has that phone number or email.",
  invalid_input: "Something in that request isn't valid.",
};

/** The labels of the owner tools that touch no customer and no outside calendar (the booking ones are in tools.ts). */
const OVERWRITES: Hints = [false, true, true, false];
const ADDS: Hints = [false, false, false, false];

/** The route's answer when it worked; otherwise an error result in words. */
function failed(r: OwnResult | null): Result | null {
  if (r === null) return fail("not_found", "This key or connection is for one client only, and that isn't it.");
  if (r.status >= 200 && r.status < 300) return null;
  const error = String(r.body.error ?? "failed");
  return fail(error, WHY[error] ?? "That didn't work.", r.body.issues ? { issues: r.body.issues } : r.body.message ? { message: r.body.message } : {});
}

const Day = z.string().refine(isDate, { message: "YYYY-MM-DD" }).describe("A date, YYYY-MM-DD, in the calendar's time zone");
const IsoTime = z.string().max(40).describe("A date and time with its offset, e.g. 2026-12-15T14:00:00-08:00");
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/).describe("A time of day, 24-hour HH:MM");
const Status = z.enum(["booked", "confirmed", "done", "no_show", "cancelled"]);
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const toClock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
type Span = { start_min: number; end_min: number };
const spans = (b: { start: string; end: string }[] | undefined): Span[] => (b ?? []).map((x) => ({ start_min: toMin(x.start), end_min: toMin(x.end) }));
const Breaks = z.array(z.object({ start: Clock, end: Clock })).max(10).optional();
type DayRow = { weekday: number; open: boolean; start_min: number; end_min: number; breaks: Span[] };
const sayDay = (d: DayRow) => ({ day: WEEKDAYS[d.weekday], open: d.open, start: toClock(d.start_min), end: toClock(d.end_min), breaks: d.breaks.map((b) => ({ start: toClock(b.start_min), end: toClock(b.end_min) })) });
const TOO_LONG = "At most 31 days at a time, with `to` on or after `from`.";
/** Two dates of the calendar (the second included) as the instants the routes take. */
const between = (from: string, to: string, zone: string) =>
  new URLSearchParams({ from: new Date(localToUtc(from, 0, zone)).toISOString(), to: new Date(localToUtc(addDays(to, 1), 0, zone)).toISOString() });

/** The target calendar's time zone (a member's or a client's may differ from the key's own). */
async function zoneOf(door: Door, target: Target): Promise<{ zone: string } | Result> {
  const r = await own(door, target, "/calendar");
  return failed(r) ?? { zone: r!.body.time_zone as string };
}

type Appt = {
  id: string; service_id: string; service_name: string; start: string; end: string; status: string; source: string; note: string;
  cancel_reason: string | null; with_name: string | null; member_id?: string; join_url: string | null;
  customer: { id: string; first_name: string; last_name: string; phone: string | null; email: string | null };
};
const who = (a: Appt) => [a.customer.first_name, a.customer.last_name].filter(Boolean).join(" ");
/** One line of a list: no typed note (a stranger wrote it; it is in get_booking_details). */
const row = (a: Appt, zone: string) => ({
  booking_id: a.id, service: a.service_name, service_id: a.service_id, start: a.start, end: a.end, start_label: sayTime(a.start, zone),
  status: a.status, customer: who(a), customer_id: a.customer.id, phone: a.customer.phone, with: a.with_name, source: a.source,
  ...(a.member_id && { member_id: a.member_id }),
});

export function registerOwnerTools(server: McpServer, door: Door): void {
  server.registerTool("list_services", {
    ...labels("List services", READ),
    description: "Every service of the calendar, hidden ones included, with ids.",
    inputSchema: { ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/services");
    const bad = failed(r);
    if (bad) return bad;
    const services = r!.body.services as { name: string; duration_min: number; hidden: boolean }[];
    return ok(`${count(services.length, "service")}: ${services.map((s) => `${sayName(s.name)} (${s.duration_min} min${s.hidden ? ", hidden" : ""})`).join(", ") || "none"}.`, { services });
  });

  server.registerTool("list_bookings", {
    ...labels("List bookings", READ),
    description: "Bookings between two dates (at most 31 days). With whole_team, every team member's bookings too, each carrying the member_id of the calendar it is in.",
    inputSchema: {
      from: Day, to: Day, status: Status.optional().describe("Only bookings with this status."), service_id: Id.optional().describe("Only bookings of the service with this id."),
      whole_team: z.boolean().optional().describe("Also every team member's bookings."), ...Where,
    },
  }, async (a) => {
    if (a.to < a.from || a.to > addDays(a.from, 30)) return fail("invalid_input", TOO_LONG);
    const z0 = await zoneOf(door, where(a));
    if (!("zone" in z0)) return z0;
    const q = between(a.from, a.to, z0.zone);
    if (a.status) q.set("status", a.status);
    if (a.service_id) q.set("service_id", a.service_id);
    if (a.whole_team) q.set("team", "1");
    const r = await own(door, where(a), `/appointments?${q}`);
    const bad = failed(r);
    if (bad) return bad;
    const bookings = (r!.body.appointments as Appt[]).map((x) => row(x, z0.zone));
    const live = bookings.filter((b) => b.status !== "cancelled");
    return ok(`${count(live.length, "booking")}${bookings.length > live.length ? ` (and ${bookings.length - live.length} cancelled)` : ""} from ${a.from} to ${a.to}.`, { time_zone: z0.zone, bookings });
  });

  server.registerTool("get_booking_details", {
    ...labels("Get booking details", READ),
    description: "One booking in full: the customer, the note they typed, how it was made, and its manage link. A booking in a team member's calendar is found with that member's member_id.",
    inputSchema: { booking_id: Id.describe("The id of the booking."), ...Where },
  }, async (a) => {
    const z0 = await zoneOf(door, where(a));
    if (!("zone" in z0)) return z0;
    const r = await own(door, where(a), `/appointments/${enc(a.booking_id)}`);
    const bad = failed(r);
    if (bad) return bad;
    const x = r!.body as unknown as Appt & { manage_token: string };
    return ok(`${sayName(x.service_name)} for ${sayName(who(x))} on ${sayWhen(x.start, z0.zone)}${x.with_name ? ` with ${sayName(x.with_name)}` : ""}. Status: ${x.status}.`, {
      ...row(x, z0.zone), email: x.customer.email, note: x.note, cancel_reason: x.cancel_reason, join_url: x.join_url,
      manage_url: `${door.env.PUBLIC_URL || door.origin}/m/${x.manage_token}`,
    });
  });

  server.registerTool("book_for_customer", {
    ...labels("Book for a customer", BOOKS),
    description: "Books an appointment as the business, for an existing customer (customer_id) or a new one (first name plus phone or email). Open hours and notice apply unless allow_outside_hours is true. The customer gets the usual confirmation.",
    inputSchema: {
      service_id: Id.describe("The id of the service to book."), start: IsoTime, customer_id: Id.optional().describe("The id of an existing customer."),
      first_name: z.string().max(100).optional(), last_name: z.string().max(100).optional(), phone: z.string().max(40).optional(), email: z.string().max(254).optional(),
      note: z.string().max(2000).optional().describe("A note on the booking."), allow_outside_hours: z.boolean().optional().describe("Book even outside open hours and notice."), ...Where,
    },
  }, async (a) => {
    if (!a.customer_id && !a.first_name) return fail("invalid_input", "Still needed: a customer_id, or a first name with a phone number or email.", { missing: ["first_name"] });
    const z0 = await zoneOf(door, where(a));
    if (!("zone" in z0)) return z0;
    const customer = a.customer_id ? undefined : { first_name: a.first_name, last_name: a.last_name, phone: a.phone, email: a.email };
    const r = await own(door, where(a), "/appointments", {
      json: { service_id: a.service_id, start: a.start, customer_id: a.customer_id, customer, note: a.note ?? "", source: OWNER_SOURCE, allow_outside_hours: a.allow_outside_hours ?? false },
    });
    const bad = failed(r);
    if (bad) return bad;
    const x = r!.body.appointment as Appt;
    const t = told(door, r!.body);
    return ok(`Booked: ${sayName(x.service_name)} for ${sayName(who(x))} on ${sayWhen(x.start, z0.zone)}.${t.say}`, { ...row(x, z0.zone), ...t.data });
  });

  server.registerTool("update_booking", {
    ...labels("Update a booking", CHANGES_BOOKING),
    description: "Changes a booking: moves it (start), changes its service, sets its status (confirmed, done, no_show, cancelled, or booked to un-cancel), or replaces its note. Moving and cancelling email the customer. A booking in a team member's calendar takes that member's member_id.",
    inputSchema: {
      booking_id: Id.describe("The id of the booking."), start: IsoTime.optional(),
      service_id: Id.optional().describe("The id of the new service, from the same calendar as the booking (in a member's calendar, the member's own service id, not the team's)."),
      status: Status.optional().describe("The new status."), note: z.string().max(2000).optional().describe("The new note, replacing the old one."),
      allow_outside_hours: z.boolean().optional().describe("Move it even outside open hours and notice."), ...Where,
    },
  }, async (a) => {
    const z0 = await zoneOf(door, where(a));
    if (!("zone" in z0)) return z0;
    const { booking_id, start, service_id, status, note, allow_outside_hours } = a;
    const r = await own(door, where(a), `/appointments/${enc(booking_id)}`, { method: "PATCH", json: { start, service_id, status, note, allow_outside_hours: allow_outside_hours ?? false } });
    const bad = failed(r);
    if (bad) return bad;
    const x = r!.body as unknown as Appt;
    const t = told(door, r!.body);
    return ok(`${sayName(x.service_name)} for ${sayName(who(x))}: ${x.status}, ${sayWhen(x.start, z0.zone)}.${t.say}`, { ...row(x, z0.zone), ...t.data });
  });

  server.registerTool("list_reassign_options", {
    ...labels("List who can take a booking", READ),
    description: "The people on the team a booking could be handed to: those who offer its service. A booking in a team member's calendar takes that member's member_id.",
    inputSchema: { booking_id: Id.describe("The id of the booking."), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), `/appointments/${enc(a.booking_id)}/reassign`);
    const bad = failed(r);
    if (bad) return bad;
    const people = r!.body.people as { id: string; name: string }[];
    return ok(people.length ? `It can go to: ${people.map((p) => sayName(p.name)).join(", ")}.` : "Nobody else on the team offers that service.", { people });
  });

  server.registerTool("reassign_booking", {
    ...labels("Reassign a booking", CHANGES_BOOKING),
    description: "Hands a team booking to another person on the team who offers its service. That person is told, and the customer when an email can be sent. A booking in a team member's calendar takes that member's member_id.",
    inputSchema: { booking_id: Id.describe("The id of the booking."), to_person_id: Id.describe("The id of the person who takes it."), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), `/appointments/${enc(a.booking_id)}/reassign`, { json: { to: a.to_person_id } });
    const bad = failed(r);
    if (bad) return bad;
    const to = r!.body.to as { id: string; name: string };
    const t = told(door, r!.body);
    return ok(`Handed to ${sayName(to.name)}.${t.say}`, { to, ...t.data });
  });

  server.registerTool("get_hours", {
    ...labels("Get open hours", READ),
    description: "The weekly open hours, days with special hours, and blocked days still to come.",
    inputSchema: { ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/availability");
    const bad = failed(r);
    if (bad) return bad;
    const weekly = (r!.body.weekly as DayRow[]).map(sayDay);
    const say = weekly.map((d) => `${d.day} ${d.open ? `${d.start} to ${d.end}` : "closed"}`).join(", ");
    return ok(`Open hours: ${say}.`, { weekly, special_days: r!.body.overrides, blocked_days: r!.body.blocked_dates });
  });

  server.registerTool("set_weekly_hours", {
    ...labels("Set weekly hours", OVERWRITES),
    description: "Sets the usual hours for ONE day of the week (the other six are left as they are). open false closes that day.",
    inputSchema: {
      weekday: z.enum(WEEKDAYS).describe("The day of the week."), open: z.boolean().describe("Whether that day is open."),
      start: Clock.optional(), end: Clock.optional(), breaks: Breaks, ...Where,
    },
  }, async (a) => {
    if (a.open && (!a.start || !a.end)) return fail("invalid_input", "An open day needs a start and an end time.", { missing: ["start", "end"] });
    const n = WEEKDAYS.indexOf(a.weekday);
    const json = a.open ? { open: true, start_min: toMin(a.start!), end_min: toMin(a.end!), breaks: spans(a.breaks) } : { open: false, start_min: 0, end_min: 0, breaks: [] };
    const r = await own(door, where(a), `/availability/weekly/${n}`, { method: "PUT", json });
    const bad = failed(r);
    if (bad) return bad;
    const weekly = (r!.body.weekly as DayRow[]).map(sayDay);
    return ok(`${a.weekday}: ${weekly[n].open ? `${weekly[n].start} to ${weekly[n].end}` : "closed"}.`, { weekly });
  });

  server.registerTool("set_day_hours", {
    ...labels("Set hours for a date", OVERWRITES),
    description: "Special hours for one date: closed, or different hours from the usual.",
    inputSchema: { date: Day, closed: z.boolean().optional().describe("Closed all that day."), start: Clock.optional(), end: Clock.optional(), breaks: Breaks, ...Where },
  }, async (a) => {
    if (!a.closed && (!a.start || !a.end)) return fail("invalid_input", "Still needed: closed, or a start and an end time.", { missing: ["start", "end"] });
    const json = a.closed ? { closed: true } : { closed: false, start_min: toMin(a.start!), end_min: toMin(a.end!), breaks: spans(a.breaks) };
    const r = await own(door, where(a), `/availability/overrides/${a.date}`, { method: "PUT", json });
    return failed(r) ?? ok(`${a.date}: ${a.closed ? "closed" : `${a.start} to ${a.end}`}.`, { date: a.date, closed: !!a.closed, start: a.closed ? null : a.start, end: a.closed ? null : a.end });
  });

  server.registerTool("clear_day_hours", {
    ...labels("Clear hours for a date", OVERWRITES),
    description: "Takes special hours off a date, so it follows the usual weekly hours again.",
    inputSchema: { date: Day, ...Where },
  }, async (a) => {
    const r = await own(door, where(a), `/availability/overrides/${a.date}`, { method: "DELETE" });
    return failed(r) ?? ok(`${a.date} follows the usual hours again.`, { date: a.date });
  });

  /** Which calendar a block landed on, for the reply: a block covers one calendar, never a whole team. */
  const whose = (a: { member_id?: string; client_id?: string }) => (a.member_id ? "that team member's calendar" : a.client_id ? "that client's calendar" : "this calendar");

  server.registerTool("block_time", {
    ...labels("Block time", ADDS),
    description: "Blocks part of a day (a meeting, an errand) on one calendar: nothing can be booked there then. Existing bookings are not moved. Each team member has a calendar of their own, blocked separately with their member_id.",
    inputSchema: { start: IsoTime, end: IsoTime, note: z.string().max(500).optional().describe("What the time is blocked for."), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/availability/time-blocks", { json: { start_at: a.start, end_at: a.end, note: a.note ?? "" } });
    return failed(r) ?? ok(`Blocked on ${whose(a)}.`, r!.body);
  });

  server.registerTool("block_days", {
    ...labels("Block days", ADDS),
    description: "Blocks whole days (a holiday, time off) on one calendar, from start_date to end_date inclusive. Existing bookings are not moved. Each team member has a calendar of their own, blocked separately with their member_id.",
    inputSchema: { start_date: Day, end_date: Day, label: z.string().max(100).optional().describe("What the days are blocked for."), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/availability/blocked", { json: { start_date: a.start_date, end_date: a.end_date, label: a.label ?? "" } });
    return failed(r) ?? ok(`Blocked ${a.start_date}${a.end_date !== a.start_date ? ` to ${a.end_date}` : ""} on ${whose(a)}.`, r!.body);
  });

  server.registerTool("unblock", {
    ...labels("Remove a block", OVERWRITES),
    description: "Takes a blocked time or blocked days off, so that time can be booked again.",
    inputSchema: { id: Id.describe("The id of the blocked time or blocked days."), ...Where },
  }, async (a) => {
    const kind = a.id.startsWith("tb_") ? "time-blocks" : a.id.startsWith("blk_") ? "blocked" : null;
    if (!kind) return fail("not_found", "That isn't a block's id.");
    const r = await own(door, where(a), `/availability/${kind}/${enc(a.id)}`, { method: "DELETE" });
    return failed(r) ?? ok("Unblocked.", { id: a.id });
  });

  server.registerTool("list_blocked_time", {
    ...labels("List blocked time", READ),
    description: "Blocked times and blocked days between two dates (at most 31 days). Blocked days that have already ended are not listed.",
    inputSchema: { from: Day, to: Day, ...Where },
  }, async (a) => {
    if (a.to < a.from || a.to > addDays(a.from, 30)) return fail("invalid_input", TOO_LONG);
    const z0 = await zoneOf(door, where(a));
    if (!("zone" in z0)) return z0;
    const [blocks, hours] = await Promise.all([own(door, where(a), `/availability/time-blocks?${between(a.from, a.to, z0.zone)}`), own(door, where(a), "/availability")]);
    const bad = failed(blocks) ?? failed(hours);
    if (bad) return bad;
    const time_blocks = blocks!.body.time_blocks as { id: string }[];
    const blocked_days = (hours!.body.blocked_dates as { id: string; start_date: string; end_date: string }[]).filter((b) => b.start_date <= a.to && b.end_date >= a.from);
    return ok(`${count(time_blocks.length, "blocked time")} and ${count(blocked_days.length, "blocked day range")}.`, { time_blocks, blocked_days });
  });

  // Only these go to the route: its body is a strict object, and a service's colour and call default are the business's to set.
  const ServiceFields = {
    name: z.string().max(100).optional(), description: z.string().max(2000).optional(), duration_min: z.number().int().min(5).max(1440).optional(),
    price_cents: z.number().int().min(0).nullable().optional().describe("Price in cents; null for no price shown."),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    location_type: z.enum(["phone", "video", "their_place", "business", "other"]).optional(), location_text: z.string().max(500).optional(),
    hidden: z.boolean().optional().describe("Hidden services are not on the booking page; the business can still book them."),
    google_meet: z.boolean().optional(), round_robin: z.boolean().optional().describe("Booked with whichever team member is free."),
    pick_person: z.boolean().optional().describe("On a round-robin service: customers may choose who they see."),
  };
  const only = (fields: Record<string, unknown>, a: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(fields).filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));

  server.registerTool("create_service", {
    ...labels("Create a service", ADDS),
    description: "Adds a service. Needs a name and a length in minutes.",
    inputSchema: { ...ServiceFields, name: z.string().max(100), duration_min: z.number().int().min(5).max(1440), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/services", { json: only(ServiceFields, a) });
    return failed(r) ?? ok(`Added ${sayName(String(r!.body.name))} (${r!.body.duration_min} min).`, r!.body);
  });

  server.registerTool("update_service", {
    ...labels("Update a service", OVERWRITES),
    description: "Changes a service. Services are never deleted here: hidden true takes one off the booking page.",
    inputSchema: { service_id: Id.describe("The id of the service."), ...ServiceFields, ...Where },
  }, async (a) => {
    const r = await own(door, where(a), `/services/${enc(a.service_id)}`, { method: "PATCH", json: only(ServiceFields, a) });
    return failed(r) ?? ok(`${sayName(String(r!.body.name))}: saved${r!.body.hidden ? " (hidden)" : ""}.`, r!.body);
  });

  server.registerTool("find_customers", {
    ...labels("Find customers", READ),
    description: "Customers matching a name, phone number or email (up to 50). With no q: the most recent 50.",
    inputSchema: { q: z.string().max(100).optional().describe("A name, phone number or email to match."), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), `/customers${a.q ? `?q=${enc(a.q)}` : ""}`);
    const bad = failed(r);
    if (bad) return bad;
    const customers = (r!.body.customers as { id: string; first_name: string; last_name: string; phone: string | null; email: string | null }[])
      .map((c) => ({ id: c.id, first_name: c.first_name, last_name: c.last_name, phone: c.phone, email: c.email }));
    return ok(`${count(customers.length, "customer")}${a.q ? ` matching "${sayName(a.q).slice(0, 40)}"` : ""}.`, { customers });
  });

  server.registerTool("get_customer", {
    ...labels("Get a customer", READ),
    description: "One customer: their details, the business's notes about them, and their bookings (newest first, up to 20).",
    inputSchema: { customer_id: Id.describe("The id of the customer."), ...Where },
  }, async (a) => {
    const z0 = await zoneOf(door, where(a));
    if (!("zone" in z0)) return z0;
    const [c, appts] = await Promise.all([own(door, where(a), `/customers/${enc(a.customer_id)}`), own(door, where(a), `/customers/${enc(a.customer_id)}/appointments`)]);
    const bad = failed(c) ?? failed(appts);
    if (bad) return bad;
    const bookings = (appts!.body.appointments as Appt[]).slice(0, 20).map((x) => row(x, z0.zone));
    // The true total from counts (live plus cancelled); the list itself stops at 20.
    const counts = appts!.body.counts as { booked: number; cancelled: number };
    const total = counts.booked + counts.cancelled;
    return ok(`${sayName(`${c!.body.first_name} ${c!.body.last_name}`)}: ${count(total, "booking")} on record${total > bookings.length ? `, showing the latest ${bookings.length}` : ""}.`, { ...c!.body, counts: appts!.body.counts, first_booked: appts!.body.first_booked, bookings });
  });

  const CustomerFields = {
    first_name: z.string().max(100).optional(), last_name: z.string().max(100).optional(),
    phone: z.string().max(40).nullable().optional(), email: z.string().max(254).nullable().optional(),
    notes: z.string().max(5000).optional().describe("The business's own notes about this customer."),
  };

  // Idempotent: adding the same phone or email again returns the one already there.
  server.registerTool("add_customer", {
    ...labels("Add a customer", [false, false, true, false]),
    description: "Adds a customer (first name plus a phone number or email). If one with that phone or email exists, that one is returned.",
    inputSchema: { ...CustomerFields, first_name: z.string().max(100), ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/customers", { json: only(CustomerFields, a) });
    const bad = failed(r);
    if (bad) return bad;
    const c = r!.body.customer as Record<string, unknown>;
    const name = sayName(String(c.first_name));
    return ok(r!.body.created ? `Added ${name}.` : `${name} was already a customer.`, { ...c, created: r!.body.created });
  });

  server.registerTool("update_customer", {
    ...labels("Update a customer", OVERWRITES),
    description: "Changes a customer's details or the business's notes about them. Customers are never deleted here.",
    inputSchema: { customer_id: Id.describe("The id of the customer."), ...CustomerFields, ...Where },
  }, async (a) => {
    const r = await own(door, where(a), `/customers/${enc(a.customer_id)}`, { method: "PATCH", json: only(CustomerFields, a) });
    return failed(r) ?? ok(`${sayName(String(r!.body.first_name))}: saved.`, r!.body);
  });

  type Member = { id: string; name: string; time_zone: string; paused: boolean; share: number; upcoming: number; next_booking: string | null };
  const person = (m: Member) => ({ id: m.id, name: m.name, paused: m.paused, share: m.share, upcoming: m.upcoming, next_booking: m.next_booking, time_zone: m.time_zone });

  // No member_id on the two team tools: a member's calendar has no team of its own (the routes answer not_a_team).
  server.registerTool("list_team", {
    ...labels("List team members", READ),
    description: "The people on the team: their ids (the member_id and person_id other tools take), whether each is paused, their share of round-robin bookings, and how many bookings they have coming.",
    inputSchema: { client_id: Where.client_id },
  }, async (a) => {
    const r = await own(door, { client_id: a.client_id }, "/team");
    const bad = failed(r);
    if (bad) return bad;
    const people = (r!.body.members as Member[]).map(person);
    // Whether the team is on, never what the plan allows or is called.
    return ok(people.length ? `${count(people.length, "person", "people")}: ${people.map((p) => `${sayName(p.name)}${p.paused ? " (paused)" : ""}`).join(", ")}.` : "Nobody on the team yet.", {
      people, owner_name: r!.body.owner_name, owner_in_rotation: r!.body.owner_in_rotation, owner_upcoming: (r!.body.owner as { upcoming: number }).upcoming, team_on: r!.body.team_on,
    });
  });

  server.registerTool("update_team_member", {
    ...labels("Update a team member", OVERWRITES),
    description: "Pauses or un-pauses a person (a paused person gets no new round-robin bookings; their existing ones stay), or sets their share of round-robin bookings (0.5 half, 1 normal, 2 double).",
    inputSchema: {
      person_id: Id.describe("The id of the team member."), paused: z.boolean().optional().describe("Whether they are paused."),
      share: z.union([z.literal(0.5), z.literal(1), z.literal(2)]).optional().describe("Their share of round-robin bookings."), client_id: Where.client_id,
    },
  }, async (a) => {
    // Only these two: a person's name and email are changed by the business on the Team page.
    const r = await own(door, { client_id: a.client_id }, `/team/members/${enc(a.person_id)}`, { method: "PATCH", json: { paused: a.paused, share: a.share } });
    return failed(r) ?? ok(`${sayName(String(r!.body.name))}: ${r!.body.paused ? "paused" : "taking bookings"}, share ${r!.body.share}.`, person(r!.body as unknown as Member));
  });

  type Cal = {
    slug: string; time_zone: string; rules: Record<string, unknown>; branding: { business_name: string }; email_enabled: boolean;
    access: { paused: boolean; reminders: boolean; google_busy: boolean; mcp_public_default: boolean };
    team: { member: boolean; member_name: string; team_name: string; members: number };
  };
  /** The /calendar route's answer as get_calendar and update_calendar say it. `saved`: update_calendar's, with anything more to say. */
  const calendarReply = (b: Cal, saved?: string) => {
    const link = `${door.env.PUBLIC_URL || door.origin}/book/${b.slug}`;
    const { buffer_min, max_per_day, min_notice_min, max_days_ahead, change_cutoff_hours, slot_step_min, required_fields, cancel_reason_required } = b.rules;
    return ok(`${saved !== undefined ? "Saved. " : ""}${sayName(b.branding.business_name) || b.slug}: ${link}, ${b.time_zone}.${saved ?? ""}`, {
      slug: b.slug, name: b.branding.business_name, time_zone: b.time_zone, booking_link: link,
      rules: { buffer_min, max_per_day, min_notice_min, max_days_ahead, change_cutoff_hours, slot_step_min, required_fields, cancel_reason_required },
      // What works, never which plan: a White-label client must not learn the agency's.
      switched_on: { taking_bookings: !b.access.paused, emails: b.email_enabled, reminders: b.access.reminders, google_calendar: b.access.google_busy },
      // The door reads the team's switch, never a member's (mcp/doors.ts): on a member's calendar there is nothing to show.
      ...(!b.team.member && {
        public_ai: { on: (b.rules.mcp_public as boolean | null) ?? b.access.mcp_public_default, hourly_limit: b.rules.mcp_public_hourly, say_customer_names: b.rules.mcp_lookup_names },
      }),
      team: b.team,
    });
  };

  server.registerTool("get_calendar", {
    ...labels("Get calendar settings", READ),
    description: "This calendar's basics: its booking link, time zone, booking rules, and what is switched on.",
    inputSchema: { ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/calendar");
    return failed(r) ?? calendarReply(r!.body as unknown as Cal);
  });

  // The names, types and ranges of settings.ts RulesSchema; what else holds (phone or email required, a real time zone, the
  // hosted ceiling on the hourly number) is the route's to say. The booking link is never changed here: it breaks every link shared.
  const CalendarRules = {
    buffer_min: z.literal([0, 15, 30]).optional().describe("Minutes kept free after each booking."),
    max_per_day: z.number().int().min(1).max(200).nullable().optional().describe("Most bookings in a day; null for no limit."),
    min_notice_min: z.number().int().min(0).max(60 * 24 * 60).optional().describe("Minutes of notice a booking needs."),
    max_days_ahead: z.number().int().min(1).max(730).optional().describe("How many days ahead customers can book."),
    change_cutoff_hours: z.number().int().min(0).max(24 * 60).optional().describe("Hours before the appointment after which customers can't move or cancel it online."),
    slot_step_min: z.literal([5, 10, 15, 20, 30, 60]).optional().describe("Minutes between the start times offered."),
    required_fields: z.object({ first_name: z.boolean(), last_name: z.boolean(), email: z.boolean(), phone: z.boolean() }).optional()
      .describe("Which details a customer must give; phone or email must be one of them."),
    cancel_reason_required: z.boolean().optional().describe("Customers must give a reason to cancel."),
  };
  // Settings of the public booking address, as the API names them in rules.
  const DOOR = { public_ai_booking: "mcp_public", public_ai_hourly_limit: "mcp_public_hourly", say_customer_names: "mcp_lookup_names" } as const;

  server.registerTool("update_calendar", {
    ...labels("Update calendar settings", OVERWRITES),
    description: "Changes this calendar's basics: the business name, the time zone, the booking rules, and whether customers' own AI assistants may book through the public booking address.",
    inputSchema: {
      business_name: z.string().max(100).optional(), time_zone: z.string().max(64).optional().describe("An IANA time zone name, e.g. America/Los_Angeles."),
      ...CalendarRules,
      public_ai_booking: z.boolean().nullable().optional().describe("Whether customers' own AI assistants may book through the public booking address; null follows the account's default."),
      public_ai_hourly_limit: z.number().int().min(1).max(100_000).optional().describe("Bookings an hour through the public booking address, for the whole business."),
      say_customer_names: z.boolean().optional().describe("Whether the business's own agent reads back the customer's name when it looks a booking up by phone or email."),
      ...Where,
    },
  }, async (a) => {
    const rules: Record<string, unknown> = only(CalendarRules, a);
    const doorSet = Object.entries(DOOR).filter(([k]) => a[k as keyof typeof DOOR] !== undefined);
    if (a.business_name === undefined && a.time_zone === undefined && !Object.keys(rules).length && !doorSet.length) {
      return fail("invalid_input", "Nothing to change was given.");
    }
    // The public door reads the team's rules, never a member's: saved on a member's calendar they would do nothing.
    if (doorSet.length && (a.member_id || door.cal.team_calendar_id)) return fail("team_setting", WHY.team_setting);
    for (const [k, field] of doorSet) rules[field] = a[k as keyof typeof DOOR];
    const r = await own(door, where(a), "/calendar", {
      method: "PATCH",
      json: {
        time_zone: a.time_zone, ...(Object.keys(rules).length > 0 && { rules }),
        ...(a.business_name !== undefined && { branding: { business_name: a.business_name } }),
      },
    });
    const bad = failed(r);
    if (bad) return bad;
    const b = r!.body as unknown as Cal;
    // Hosted accounts have a ceiling on the hourly number, applied quietly by the route.
    const capped = a.public_ai_hourly_limit !== undefined && b.rules.mcp_public_hourly !== a.public_ai_hourly_limit;
    return calendarReply(b, capped ? ` The limit was set to ${b.rules.mcp_public_hourly}, the most allowed.` : "");
  });

  server.registerTool("list_clients", {
    ...labels("List client businesses", READ),
    description: "The client businesses this account manages, with their ids (the client_id other tools take).",
    inputSchema: {},
  }, async () => {
    // A key made for one client is not shown the agency's other clients.
    if (door.keyClientId) return fail("not_found", "This key or connection is for one client only.");
    const r = await own(door, {}, "/clients");
    const bad = failed(r);
    if (bad) return bad;
    const clients = (r!.body.calendars as { id: string; business_name: string; slug: string; time_zone: string; home: boolean; paused: boolean }[])
      .filter((c) => !c.home).map((c) => ({ id: c.id, name: c.business_name, slug: c.slug, time_zone: c.time_zone, paused: c.paused }));
    return ok(clients.length ? `${count(clients.length, "client")}: ${clients.map((c) => sayName(c.name)).join(", ")}.` : "No clients.", { clients });
  });

  // Never a billing, plan or pricing page: the app stores forbid it, and a White-label client must not see the agency's.
  server.registerTool("get_setup_links", {
    ...labels("Get set-up links", READ),
    description: "Links to the set-up steps that are done in a browser: connecting Google Calendar, making a key for a voice agent, and the booking page to share with customers.",
    inputSchema: {},
  }, async () => {
    const base = door.env.PUBLIC_URL || door.origin;
    const book = { step: "booking_page", url: `${base}/book/${door.cal.slug}`, what: "The page customers book on." };
    // A key made for one client: the owner screens open whatever business the browser last had open, not this one.
    if (door.keyClientId) return ok(`The booking page is ${book.url}.`, { links: [book] });
    const google = { step: "connect_google_calendar", url: `${base}/admin/google`, what: "Connect Google Calendar so busy times block bookings and bookings show in Google." };
    const key = { step: "make_a_key", url: `${base}/admin/settings`, what: "Make a key for a voice agent or another tool that can't click Allow." };
    return ok(`Connect Google Calendar at ${google.url}; make a key for a voice agent at ${key.url}; the booking page is ${book.url}.`, { links: [google, key, book] });
  });
}
