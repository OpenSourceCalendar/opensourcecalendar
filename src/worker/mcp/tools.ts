// The booking tools. They hold no booking rules: each one calls the same public route the booking page calls
// (routes/public.ts), in-process, and turns the answer into a short sentence plus the same facts as data.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExecutionContext } from "hono";
import { getAppointmentByToken, manageToken, requireSecret } from "../booking/book";
import { publicRoutes } from "../routes/public";
import { parseRules } from "../settings";
import { addDays, utcToLocalDate } from "../slots/tz";
import type { Caller } from "../auth";
import type { Bindings, CalendarRow } from "../types";
import type { Notice } from "../email/send";
import { allowKeyLookup, allowPublicWrite } from "./limits";
import { findBookings } from "./lookup";

/** One request's way in: which calendar, and whether it came with a key. */
export type Door = {
  kind: "public" | "key";
  /** The calendar this door books into. */
  cal: CalendarRow;
  /** The team's calendar when `cal` is a member's; otherwise `cal` itself. Limits and switches are the team's. */
  team: CalendarRow;
  env: Bindings;
  ctx: ExecutionContext;
  /** https://host of this request, for links. */
  origin: string;
  /** The caller's network address as it arrived (public door), passed on to the booking routes. */
  ip: string | null;
  /** A keyed hash of that address, for counters. */
  ipKey: string;
  keyId?: string;
  /** Key door only: the sign-in the key acts as, its kind, and the one client it was made for (if any). */
  caller?: Caller;
  scope?: "booking" | "full";
  keyClientId?: string | null;
};

export type Result = { isError?: boolean; content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown> };
// The sentence first (a voice agent can say it), then the same data as JSON text: many AI apps hand the model only the
// text of a reply, never structuredContent, and without the ids and times in it they can't make the next call.
const both = (text: string, data: Record<string, unknown>) => [{ type: "text" as const, text }, { type: "text" as const, text: JSON.stringify(data) }];
export const ok = (text: string, data: Record<string, unknown>): Result => ({ content: both(text, data), structuredContent: data });
/** "1 booking", "2 bookings": a count that reads right out loud. */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const fail = (error: string, text: string, data: Record<string, unknown> = {}): Result =>
  ({ isError: true, content: both(text, { error, ...data }), structuredContent: { error, ...data } });

export const SORRY: Record<string, string> = {
  not_found: "I couldn't find that.",
  not_active: "That booking is cancelled or already finished, so it can't be changed.",
  too_late: "It's too close to the appointment to change it online. Please contact the business.",
  booking_paused: "This business isn't taking online bookings right now.",
  rate_limited: "Too many requests right now. Please try again in a little while.",
  invalid_input: "Something in that request isn't valid: check the dates (at most 7 days at a time), the service and the person.",
  try_again: "That booking just changed. Please look it up again.",
};
const sorry = (error: string, data: Record<string, unknown> = {}) => fail(error, SORRY[error] ?? "That didn't work.", data);

/** The labels the app stores read on every tool, as [readOnly, destructive, idempotent, openWorld]. Open-world: it
 * emails a customer and writes to Google Calendar. Destructive: it changes or takes away what was there. */
export type Hints = readonly [boolean, boolean, boolean, boolean];
export const READ: Hints = [true, false, true, false];
export const BOOKS: Hints = [false, false, false, true];
export const CHANGES_BOOKING: Hints = [false, true, false, true];
const CANCELS: Hints = [false, true, true, true];
export const labels = (title: string, [readOnlyHint, destructiveHint, idempotentHint, openWorldHint]: Hints) =>
  ({ title, annotations: { title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint } });

/** "Tuesday, December 15 at 2:00 PM" in the business's time zone: ready to say out loud. */
export function sayTime(iso: string, timeZone: string): string {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(d);
  return `${day} at ${time}`;
}

/** sayTime plus the zone's short name ("…at 2:00 PM PST"; outside North America "GMT+1"): for the sentence of a
 * reply about one booking, where the caller may be somewhere else. */
export function sayWhen(iso: string, timeZone: string): string {
  const zone = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" }).formatToParts(new Date(iso)).find((p) => p.type === "timeZoneName")?.value;
  return zone ? `${sayTime(iso, timeZone)} ${zone}` : sayTime(iso, timeZone);
}

const NOT_TOLD: Record<string, string> = {
  emails_off: "No email was sent: emails are off for this calendar.",
  limit: "No email was sent: this calendar is past its bookings with emails for this month.",
  past: "No email was sent: the appointment is in the past.",
  no_email: "No email was sent: there is no email address on the booking.",
  too_many: "No email was sent: too many emails have gone out for this booking or address.",
};
/**
 * Whether the customer was told, from a route's answer: a clause for the sentence (with its leading space) and the
 * data. Nothing when the route sent no notice. The public door never says why not: a stranger's AI must not learn
 * how the business's email is set up.
 */
export function told(door: Door, body: Record<string, unknown>): { say: string; data: Record<string, unknown> } {
  if (typeof body.notified !== "boolean") return { say: "", data: {} };
  const n = body as unknown as Notice;
  if (n.notified) return { say: " A confirmation email is on its way.", data: { customer_notified: true } };
  const say = n.because === "no_change" ? "" : ` ${door.kind === "public" ? "No confirmation email was sent." : NOT_TOLD[n.because]}`;
  return { say, data: { customer_notified: false, ...(door.kind !== "public" && { not_notified_because: n.because }) } };
}

/** A name a stranger typed, made safe to put in a sentence an AI reads: one line, no control characters, 60 characters. */
export const sayName = (name: string) => name.replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/** Calls a public booking route in-process, as this door. Turnstile is skipped here and nowhere else: the copy of
 * the environment has no TURNSTILE_SECRET, which no outside request can arrange. */
async function pub(door: Door, path: string, init: { method?: string; json?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const env: Bindings = { ...door.env, TURNSTILE_SECRET: undefined, MCP_SOURCE: door.kind === "public" ? "mcp_public" : "mcp" };
  const headers: Record<string, string> = {};
  if (door.ip) headers["CF-Connecting-IP"] = door.ip;
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  const res = await publicRoutes.fetch(
    new Request(`${door.origin}${path}`, { method: init.method ?? (init.json !== undefined ? "POST" : "GET"), headers, body: init.json === undefined ? undefined : JSON.stringify(init.json) }),
    env, door.ctx,
  );
  const body = res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Record<string, unknown>);
  return { status: res.status, body };
}

/** The calendars a booking may be in to be reached through this door: its own, and a team's members (also ones who left). */
export async function reach(db: D1Database, cal: CalendarRow): Promise<string[]> {
  if (cal.team_calendar_id) return [cal.id];
  const { results } = await db.prepare("SELECT id FROM calendars WHERE team_calendar_id = ?").bind(cal.id).all<{ id: string }>();
  return [cal.id, ...results.map((r) => r.id)];
}

/** The manage token for the booking this call is about, or null when this door may not open it. */
async function tokenFor(door: Door, args: { manage_token?: string; booking_id?: string }): Promise<string | null> {
  const db = door.env.DB;
  const calendars = await reach(db, door.cal);
  if (args.manage_token) {
    const appt = await getAppointmentByToken(db, args.manage_token);
    return appt && calendars.includes(appt.calendar_id) ? args.manage_token : null;
  }
  // By id: only with a key. The public door knows a booking by its token alone.
  if (args.booking_id && door.kind === "key") {
    const row = await db.prepare(`SELECT id FROM appointments WHERE id = ?1 AND calendar_id IN (${calendars.map((_, i) => `?${i + 2}`).join(", ")})`)
      .bind(args.booking_id, ...calendars).first<{ id: string }>();
    return row ? manageToken(requireSecret(door.env.MANAGE_SECRET), row.id) : null;
  }
  return null;
}

/** A write through the public door counts against its limits; a key's calls are limited at the door. */
async function writeAllowed(door: Door): Promise<boolean> {
  if (door.kind !== "public") return true;
  return allowPublicWrite(door.env.DB, door.team.id, door.ipKey, parseRules(door.team.rules).mcp_public_hourly, Date.now());
}

type Days = Record<string, string[]>;
const withLabels = (days: Days, zone: string) =>
  Object.fromEntries(Object.entries(days).map(([d, times]) => [d, times.map((start) => ({ start, label: sayTime(start, zone) }))]));

/** The three open times nearest to `start`, from the day before it to five days after, earliest first. */
async function nearest(door: Door, slotsPath: (from: string, to: string) => string, start: string): Promise<{ start: string; label: string }[]> {
  const zone = door.cal.time_zone;
  const today = utcToLocalDate(Date.now(), zone);
  const day = utcToLocalDate(Date.parse(start), zone);
  const from = addDays(day, -1) < today ? today : addDays(day, -1);
  const res = await pub(door, slotsPath(from, addDays(from, 6)));
  if (res.status !== 200) return [];
  const want = Date.parse(start);
  return Object.values(res.body.days as Days).flat()
    .filter((t) => t !== start)
    .sort((a, b) => Math.abs(Date.parse(a) - want) - Math.abs(Date.parse(b) - want))
    .slice(0, 3)
    .sort()
    .map((t) => ({ start: t, label: sayTime(t, zone) }));
}

type PublicAppt = { id: string; service_name: string; start: string; end: string; status: string; with_name: string | null; contact: { first_name: string; last_name: string }; join_url: string | null };
/** The public door always gives the name: its caller holds that booking's own manage token. A key gives it only
 * while "say the customer's name" is on, by id as in find_bookings. */
const bookingData = (door: Door, a: PublicAppt) => ({
  booking_id: a.id, service: a.service_name, start: a.start, end: a.end, start_label: sayTime(a.start, door.cal.time_zone), time_zone: door.cal.time_zone,
  status: a.status, with: a.with_name,
  ...((door.kind !== "key" || parseRules(door.team.rules).mcp_lookup_names) && { name: [a.contact.first_name, a.contact.last_name].filter(Boolean).join(" ") }),
  join_url: a.join_url,
});
const withWhom = (a: PublicAppt) => (a.with_name ? ` with ${a.with_name}` : "");

const Which = {
  manage_token: z.string().max(100).optional().describe("The booking's manage token (the last part of its manage link)."),
  booking_id: z.string().max(64).optional().describe("The id of the booking. Not accepted at the public booking address."),
};
const IsoTime = z.string().max(40).describe("A start time exactly as it was listed among the open times, e.g. 2026-12-15T22:00:00.000Z");
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("A date, YYYY-MM-DD, in the business's time zone");

export function registerBookingTools(server: McpServer, door: Door): void {
  const slug = door.cal.slug;
  const zone = door.cal.time_zone;

  server.registerTool("get_business", {
    ...labels("Get business details", READ),
    description: "What this business offers: its services (with ids, length, price), the people a customer can ask for, its time zone, its booking rules, and which contact details a booking needs. The service ids the other tools take are listed here.",
    inputSchema: {},
  }, async () => {
    const r = await pub(door, `/${slug}`);
    if (r.status !== 200) return sorry("not_found");
    const b = r.body as { branding: { business_name: string }; time_zone: string; paused: boolean; services: Record<string, unknown>[]; booking: Record<string, unknown> };
    const services = b.services.map((s) => ({
      id: s.id, name: s.name, description: s.description, duration_min: s.duration_min,
      price_cents: s.price_cents ?? null, currency: s.currency, where: s.location_type, people: s.people ?? [],
    }));
    const name = b.branding.business_name || "This business";
    const list = services.map((s) => `${s.name} (${s.duration_min} min)`).join(", ");
    return ok(b.paused ? `${name} isn't taking online bookings right now.` : `${name} offers: ${list || "nothing bookable yet"}.`, {
      name, time_zone: b.time_zone, taking_bookings: !b.paused, booking_link: `${door.env.PUBLIC_URL || door.origin}/book/${slug}`, services,
      required_fields: b.booking.required_fields, change_cutoff_hours: b.booking.change_cutoff_hours,
      cancel_reason_required: b.booking.cancel_reason_required, max_days_ahead: b.booking.max_days_ahead,
      ...(b.booking.person_word !== undefined && { person_word: b.booking.person_word }),
    });
  });

  server.registerTool("find_open_times", {
    ...labels("Find open times", READ),
    description: "Open times for a service, for one day or up to 7 days. For moving an existing booking, it takes that booking's manage_token or booking_id instead of a service_id, and lists the times it can move to.",
    inputSchema: {
      service_id: z.string().max(64).optional().describe("The id of the service. Not needed when a booking is given."),
      from: Day, to: Day.optional().describe("The last day, at most 6 days after `from`. Left out: just the one day."),
      person_id: z.string().max(64).optional().describe("The id of one person, on a service where customers may pick who they see: only that person's times."),
      ...Which,
    },
  }, async (a) => {
    const to = a.to ?? a.from;
    let path: string;
    if (a.manage_token || a.booking_id) {
      const token = await tokenFor(door, a);
      if (!token) return sorry("not_found");
      path = `/manage/${token}/slots?date=${a.from}&to=${to}`;
    } else {
      if (!a.service_id) return fail("invalid_input", "Still needed: the service (service_id).", { missing: ["service_id"] });
      path = `/${slug}/slots?service_id=${encodeURIComponent(a.service_id)}&date=${a.from}&to=${to}${a.person_id ? `&person=${encodeURIComponent(a.person_id)}` : ""}`;
    }
    const r = await pub(door, path);
    if (r.status !== 200) return sorry(String(r.body.error ?? "not_found"));
    const days = r.body.days as Days;
    const all = Object.values(days).flat();
    const first = all.slice(0, 3).map((t) => sayTime(t, zone)).join("; ");
    return ok(all.length ? `${count(all.length, "open time")}. The first: ${first}.` : "No open times in those days.", { time_zone: zone, days: withLabels(days, zone) });
  });

  server.registerTool("book", {
    ...labels("Book an appointment", BOOKS),
    description: "Books an appointment at one of the open times, for a customer with a first name and a phone number or email (the business's details say which are required). Emails go out as for a booking made on the booking page. With no person chosen, a service shared by a team goes to the team member whose turn it is.",
    inputSchema: {
      service_id: z.string().max(64).describe("The id of the service to book."), start: IsoTime,
      first_name: z.string().max(100), last_name: z.string().max(100).optional(),
      phone: z.string().max(40).optional(), email: z.string().max(254).optional(),
      note: z.string().max(2000).optional().describe("Anything the business should know."),
      person_id: z.string().max(64).optional().describe("The id of the person the customer chose, on a service where customers may pick."),
      time_zone: z.string().max(64).optional().describe("The customer's own time zone, for their emails."),
    },
  }, async (a) => {
    if (!(await writeAllowed(door))) return sorry("rate_limited");
    // Never text_consent: consent to texts is given by a person on the booking page, not by an AI.
    const { service_id, start, first_name, last_name, phone, email, note, person_id, time_zone } = a;
    const r = await pub(door, `/${slug}/book`, { json: { service_id, start, first_name, last_name, phone, email, note, person_id, time_zone } });
    if (r.status === 201) {
      const appt = r.body.appointment as PublicAppt;
      const token = r.body.manage_token as string;
      const t = told(door, r.body);
      return ok(`Booked: ${appt.service_name} on ${sayWhen(appt.start, zone)}${withWhom(appt)}.${t.say}`, {
        ...bookingData(door, appt), manage_token: token, manage_url: `${door.env.PUBLIC_URL || door.origin}/m/${token}`, ...t.data,
      });
    }
    const error = String(r.body.error ?? "failed");
    if (error === "slot_unavailable" || error === "slot_taken") {
      const alternatives = await nearest(door, (from, to) =>
        `/${slug}/slots?service_id=${encodeURIComponent(service_id)}&date=${from}&to=${to}${person_id ? `&person=${encodeURIComponent(person_id)}` : ""}`, start);
      const say = alternatives.length ? ` The nearest open times: ${alternatives.map((t) => t.label).join("; ")}.` : "";
      // One name for both: already booked, or taken a moment ago.
      return fail("slot_unavailable", `That time isn't available.${say}`, { alternatives });
    }
    if (error === "invalid_input") {
      const missing = (r.body.missing as string[] | undefined) ?? [];
      return fail("invalid_input", missing.length ? `Still needed: ${missing.join(", ").replace(/_/g, " ")}.` : "Something in that booking isn't valid (check the phone number, email and time).", { missing });
    }
    return sorry(error);
  });

  server.registerTool("get_booking", {
    ...labels("Get a booking", READ),
    description: "One booking: its service, time, status and who it is with.",
    inputSchema: Which,
  }, async (a) => {
    const token = await tokenFor(door, a);
    if (!token) return sorry("not_found");
    const r = await pub(door, `/manage/${token}`);
    if (r.status !== 200) return sorry("not_found");
    const appt = r.body.appointment as PublicAppt;
    return ok(`${appt.service_name} on ${sayWhen(appt.start, zone)}${withWhom(appt)}. Status: ${appt.status}.`, { ...bookingData(door, appt), can_change: r.body.can_change });
  });

  server.registerTool("reschedule_booking", {
    ...labels("Reschedule a booking", CHANGES_BOOKING),
    description: "Moves a booking to another of its open times. Emails go out as for a change made on the booking's manage page.",
    inputSchema: { ...Which, start: IsoTime, time_zone: z.string().max(64).optional().describe("The customer's own time zone, for their emails.") },
  }, async (a) => {
    const token = await tokenFor(door, a);
    if (!token) return sorry("not_found");
    if (!(await writeAllowed(door))) return sorry("rate_limited");
    const r = await pub(door, `/manage/${token}/reschedule`, { json: { start: a.start, time_zone: a.time_zone } });
    if (r.status === 200) {
      const appt = r.body.appointment as PublicAppt;
      const t = told(door, r.body);
      return ok(`Moved to ${sayWhen(appt.start, zone)}${withWhom(appt)}.${t.say}`, { ...bookingData(door, appt), ...t.data });
    }
    const error = String(r.body.error ?? "failed");
    if (error === "slot_unavailable" || error === "slot_taken") {
      const alternatives = await nearest(door, (from, to) => `/manage/${token}/slots?date=${from}&to=${to}`, a.start);
      const say = alternatives.length ? ` The nearest open times: ${alternatives.map((t) => t.label).join("; ")}.` : "";
      return fail("slot_unavailable", `That time isn't available.${say}`, { alternatives });
    }
    return sorry(error);
  });

  server.registerTool("cancel_booking", {
    ...labels("Cancel a booking", CANCELS),
    description: "Cancels a booking and frees its time. Emails go out as for a cancellation on the booking's manage page. Some businesses require a reason, as their booking rules say.",
    inputSchema: { ...Which, reason: z.string().max(500).optional().describe("Why the booking is cancelled.") },
  }, async (a) => {
    const token = await tokenFor(door, a);
    if (!token) return sorry("not_found");
    if (!(await writeAllowed(door))) return sorry("rate_limited");
    const r = await pub(door, `/manage/${token}/cancel`, { json: { reason: a.reason } });
    if (r.status === 200) {
      const appt = r.body.appointment as PublicAppt;
      const t = told(door, r.body);
      return ok(`Cancelled: ${appt.service_name} on ${sayWhen(appt.start, zone)}.${t.say}`, { ...bookingData(door, appt), ...t.data });
    }
    const error = String(r.body.error ?? "failed");
    if (error === "invalid_input") return fail("invalid_input", "This business needs a reason to cancel.", { missing: ["reason"] });
    return sorry(error);
  });

  if (door.kind !== "key") return;

  server.registerTool("find_bookings", {
    ...labels("Find a caller's bookings", READ),
    description: "A caller's upcoming bookings, by the phone number or email they give (an exact match, not a search). For someone who wants to check, move or cancel an appointment; each booking comes with its booking_id.",
    inputSchema: { phone: z.string().max(40).optional().describe("The caller's phone number."), email: z.string().max(254).optional().describe("The caller's email.") },
  }, async (a) => {
    if (!a.phone && !a.email) return fail("invalid_input", "Still needed: the caller's phone number or email.", { missing: ["phone"] });
    if (!(await allowKeyLookup(door.env.DB, door.keyId!, Date.now()))) return sorry("rate_limited");
    const found = await findBookings(door.env.DB, await reach(door.env.DB, door.cal), a, Date.now());
    const names = parseRules(door.team.rules).mcp_lookup_names;
    const bookings = found.map((f) => {
      const start = new Date(f.start_at).toISOString();
      return {
        booking_id: f.id, service: f.service_name, start, end: new Date(f.end_at).toISOString(), start_label: sayTime(start, zone), with: f.member_name || null,
        ...(names && { name: [f.contact_first_name, f.contact_last_name].filter(Boolean).join(" ") }),
      };
    });
    if (!bookings.length) return ok("No upcoming bookings for that phone number or email.", { bookings });
    const say = bookings.map((b) => `${b.service}${"name" in b && b.name ? ` for ${sayName(b.name)}` : ""} on ${b.start_label}${b.with ? ` with ${b.with}` : ""}`).join("; ");
    return ok(`Found ${bookings.length}: ${say}.`, { bookings });
  });
}
