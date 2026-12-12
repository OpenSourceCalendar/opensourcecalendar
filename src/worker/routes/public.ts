import { demoOn, pretendContact } from "../demo/demo";
import { Hono } from "hono";
import { z } from "zod";
import {
  cancelAppointment, createAppointment, getAppointmentByToken, getAppointmentFull, isOpenTime, joinUrl,
  moveAppointment, publicAppointmentJson, requireSecret, type AppointmentFull, type AppointmentRow,
} from "../booking/book";
import { newId } from "../lib/ids";
import { verifyTurnstile } from "../lib/turnstile";
import { isDate, isTimeZone, notFound, parseBody } from "../lib/http";
import { locationText } from "../lib/location";
import { addressUnderLimit, tooManyChanges } from "../email/limits";
import { emailsFor } from "../email/outbox";
import { customerNotice, emailEnabled, forMcp, NO_CHANGE } from "../email/send";
import { originOf, queueEmails } from "../email/queue";
import { checkGoogleWindow } from "../google/busy";
import { googlePushJob } from "../google/push";
import { webhookJob } from "../webhooks/job";
import { entitlements } from "../billing/entitlements";
import { markIfOverLimit } from "../billing/limit";
import { parseBranding, parseNotifications, parseRules } from "../settings";
import { buildIcs } from "../booking/ics";
import { findSlots } from "../slots/find-slots";
import { loadSlotInput, loadSlotRange } from "../slots/load";
import { addDays, utcToLocalDate } from "../slots/tz";
import { Email, findOrCreateCustomer, normalizeEmail, Phone } from "./customers";
import { IMAGE_KEY_RE, publicBranding } from "./images";
import { getService, serviceJson } from "./services";
import { hostsFor, type Host } from "../team/team";
import type { AppEnv, CalendarRow } from "../types";

export const CONSENT_WORDING =
  "Text me appointment reminders and confirmations at the number above. Msg & data rates may apply; message frequency varies. Consent is not a condition of any purchase. Reply STOP to opt out, HELP for help.";

const MONTH_RE = /^20\d\d-(0[1-9]|1[0-2])$/;

/** Which emails a customer of this calendar gets, so the page can say "we've emailed you". */
function customerEmails(env: AppEnv["Bindings"], cal: CalendarRow) {
  const on = emailEnabled(env);
  const n = parseNotifications(cal.notifications);
  return { booked: on && n.customer_confirmation, changed: on && n.customer_change, cancelled: on && n.customer_cancel };
}

const Iso = z.iso.datetime({ offset: true }).transform((s) => Date.parse(s));

const BookBody = z.object({
  service_id: z.string(),
  start: Iso,
  first_name: z.string().trim().min(1).max(100),
  last_name: z.string().trim().max(100).optional(),
  email: Email.optional(),
  phone: Phone.optional(),
  note: z.string().max(2000).default(""),
  text_consent: z.object({ wording: z.string().min(10).max(1000) }).optional(),
  turnstile_token: z.string().max(2048).optional(),
  /** The zone the customer is viewing times in. An unknown one is ignored, never an error. */
  time_zone: z.string().max(64).optional(),
  /** A round-robin service that lets customers pick: the person chosen (absent = anyone available). */
  person_id: z.string().max(64).optional(),
});

/** Who a customer may pick for this service: its hosts that have a name. */
const pickable = (hosts: Host[]) => hosts.filter((h) => h.cal.member_name.trim());

/**
 * The hosts a booking may go to: all of them, or only the person the customer picked. Null when a person was named
 * but can't be picked (the service doesn't offer it, or they are paused, gone or not on the team).
 */
function hostsWanted(service: { round_robin: number; pick_person: number }, hosts: Host[], person: string | undefined): Host[] | null {
  if (!person) return hosts;
  if (!service.round_robin || !service.pick_person) return null;
  const one = pickable(hosts).filter((h) => h.cal.id === person);
  return one.length ? one : null;
}

export async function calendarBySlug(db: D1Database, slug: string) {
  // A member who has left the team has no booking page (the manage links of their old bookings still work).
  return db.prepare("SELECT * FROM calendars WHERE slug = ? AND member_status != 'removed'").bind(slug).first<CalendarRow>();
}

async function visibleService(db: D1Database, calendarId: string, id: string) {
  const s = await getService(db, calendarId, id);
  return s && !s.hidden ? s : null;
}

export async function calendarById(db: D1Database, id: string) {
  return (await db.prepare("SELECT * FROM calendars WHERE id = ?").bind(id).first<CalendarRow>())!;
}

/**
 * Dates in `month` (calendar time zone) that have at least one open time.
 * Only days inside the bookable window [today, today + max_days_ahead] are checked,
 * so months outside it cost nothing.
 */
async function openDays(db: D1Database, cal: CalendarRow, service: { duration_min: number }, month: string, now: number, excludeId?: string) {
  const days: string[] = [];
  const today = utcToLocalDate(now, cal.time_zone);
  const last = addDays(today, parseRules(cal.rules).max_days_ahead);
  const first = `${month}-01` < today ? today : `${month}-01`;
  for (let d = first; d.startsWith(month) && d <= last; d = addDays(d, 1)) {
    const input = await loadSlotInput(db, cal, service, d, now, excludeId);
    if (findSlots(input).length) days.push(d);
  }
  return days;
}

/**
 * One host's open times from `first` to `last` (days in the team's time zone; the host may keep hours in another
 * zone), by team-local day. One database batch per host, however many days.
 */
async function hostDays(db: D1Database, host: Host, teamZone: string, first: string, last: string, now: number): Promise<Map<string, number[]>> {
  const same = host.cal.time_zone === teamZone;
  const lo = same ? first : addDays(first, -1);
  const hi = same ? last : addDays(last, 1);
  const inputFor = await loadSlotRange(db, host.cal, host.service, lo, hi, now);
  const out = new Map<string, number[]>();
  for (let d = lo; d <= hi; d = addDays(d, 1)) {
    for (const t of findSlots(inputFor(d))) {
      const day = same ? d : utcToLocalDate(t, teamZone);
      if (day < first || day > last) continue;
      const list = out.get(day);
      if (list) list.push(t);
      else out.set(day, [t]);
    }
  }
  return out;
}

/** Round robin: a time is open when at least one host is free then. */
async function teamSlots(db: D1Database, team: CalendarRow, hosts: Host[], date: string, now: number): Promise<number[]> {
  const all = new Set<number>();
  for (const h of hosts) for (const t of (await hostDays(db, h, team.time_zone, date, date, now)).get(date) ?? []) all.add(t);
  return [...all].sort((a, b) => a - b);
}

const iso = (t: number) => new Date(t).toISOString();

/** `to` for a range of days starting at `from`: a real date, not before it, at most 7 days in all. Null = not valid. */
function rangeEnd(from: string, to: string): string | null {
  return isDate(to) && to >= from && to <= addDays(from, 6) ? to : null;
}

/** Every open time from `first` to `last`, by day (days with none are left out). One database batch per host. */
async function openRange(db: D1Database, zone: string, hosts: Host[], first: string, last: string, now: number): Promise<Record<string, string[]>> {
  const all = new Map<string, Set<number>>();
  for (const h of hosts) {
    for (const [day, times] of await hostDays(db, h, zone, first, last, now)) {
      const set = all.get(day) ?? new Set<number>();
      for (const t of times) set.add(t);
      all.set(day, set);
    }
  }
  return Object.fromEntries([...all.keys()].sort().map((d) => [d, [...all.get(d)!].sort((a, b) => a - b).map(iso)]));
}

/** Round robin: the days in `month` on which at least one host has an open time. */
async function teamOpenDays(db: D1Database, team: CalendarRow, hosts: Host[], month: string, now: number) {
  const today = utcToLocalDate(now, team.time_zone);
  const end = addDays(today, parseRules(team.rules).max_days_ahead);
  const first = `${month}-01` < today ? today : `${month}-01`;
  let last = first;
  for (let d = first; d.startsWith(month) && d <= end; d = addDays(d, 1)) last = d;
  if (!first.startsWith(month) || first > end) return [];
  const open = new Set<string>();
  for (const h of hosts) for (const day of (await hostDays(db, h, team.time_zone, first, last, now)).keys()) open.add(day);
  return [...open].sort();
}

/** Customer-side changes are allowed while active and before the owner's cutoff. */
/** True when a Google Meet link is being made for this appointment but isn't there yet (the Google push runs just after the booking). */
async function meetLinkComing(env: AppEnv["Bindings"], cal: CalendarRow, appt: AppointmentFull): Promise<boolean> {
  if (!appt.wants_meet || appt.meet_url || (appt.status !== "booked" && appt.status !== "confirmed")) return false;
  if (!(await entitlements(env, cal)).googlePush) return false;
  return !!(await env.DB.prepare("SELECT 1 FROM google_connections WHERE calendar_id = ? AND status = 'active'").bind(cal.id).first());
}
/** What a calendar entry says about the video call: the link, or where to find it once Google has made it. */
const meetLine = (link: string | null, coming: boolean, hasEmail: boolean) =>
  link ? `Join with Google Meet: ${link}`
    : coming ? `Your Google Meet link is ${hasEmail ? "in your confirmation email, and " : ""}on the page below.`
    : "";

function canChange(appt: AppointmentFull, cal: CalendarRow, now: number) {
  const cutoff = parseRules(cal.rules).change_cutoff_hours * 3600000;
  return (appt.status === "booked" || appt.status === "confirmed") && now < appt.start_at - cutoff;
}

export const publicRoutes = new Hono<AppEnv>();

// Logos and hero photos. Registered before /:slug; "images" is a reserved slug.
publicRoutes.get("/images/:key{.+}", async (c) => {
  const key = c.req.param("key");
  if (!IMAGE_KEY_RE.test(key)) return notFound(c);
  const object = await c.env.IMAGES.get(key);
  if (!object) return notFound(c);
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// --- Manage link (registered before /:slug so "manage" is never read as a slug) ---

publicRoutes.get("/manage/:token", async (c) => {
  const appt = await getAppointmentByToken(c.env.DB, c.req.param("token"));
  if (!appt) return notFound(c);
  const cal = await calendarById(c.env.DB, appt.calendar_id);
  const rules = parseRules(cal.rules);
  const ent = await entitlements(c.env, cal);
  return c.json({
    appointment: publicAppointmentJson(appt),
    business: publicBranding(parseBranding(cal.branding)),
    time_zone: cal.time_zone,
    can_change: canChange(appt, cal, Date.now()),
    emails: customerEmails(c.env, cal),
    change_cutoff_hours: rules.change_cutoff_hours,
    cancel_reason_required: rules.cancel_reason_required,
    max_days_ahead: rules.max_days_ahead,
    powered_by: (rules.powered_by || ent.footerForced) && !ent.footerHidden,
  });
});

publicRoutes.get("/manage/:token/slots", async (c) => {
  const db = c.env.DB;
  const appt = await getAppointmentByToken(db, c.req.param("token"));
  if (!appt) return notFound(c);
  if (appt.status !== "booked" && appt.status !== "confirmed") return c.json({ error: "not_active" }, 409);
  const date = c.req.query("date") ?? "";
  if (!isDate(date)) return c.json({ error: "invalid_input" }, 400);
  const cal = await calendarById(db, appt.calendar_id);
  if (!canChange(appt, cal, Date.now())) return c.json({ error: "too_late" }, 409);
  const service = await getService(db, cal.id, appt.service_id);
  if (!service) return notFound(c);
  const to = c.req.query("to");
  if (to === undefined) {
    const input = await loadSlotInput(db, cal, service, date, Date.now(), appt.id);
    return c.json({ date, time_zone: cal.time_zone, slots: findSlots(input).map(iso) });
  }
  const last = rangeEnd(date, to);
  if (!last) return c.json({ error: "invalid_input" }, 400);
  // The same person, in their own time zone, with this booking's own slot counted as free.
  const inputFor = await loadSlotRange(db, cal, service, date, last, Date.now(), appt.id);
  const days: Record<string, string[]> = {};
  for (let d = date; d <= last; d = addDays(d, 1)) {
    const times = findSlots(inputFor(d));
    if (times.length) days[d] = times.map(iso);
  }
  return c.json({ from: date, to: last, time_zone: cal.time_zone, days });
});

publicRoutes.get("/manage/:token/days", async (c) => {
  const db = c.env.DB;
  const appt = await getAppointmentByToken(db, c.req.param("token"));
  if (!appt) return notFound(c);
  const month = c.req.query("month") ?? "";
  if (!MONTH_RE.test(month)) return c.json({ error: "invalid_input" }, 400);
  if (appt.status !== "booked" && appt.status !== "confirmed") return c.json({ error: "not_active" }, 409);
  const cal = await calendarById(db, appt.calendar_id);
  if (!canChange(appt, cal, Date.now())) return c.json({ error: "too_late" }, 409);
  const service = await getService(db, cal.id, appt.service_id);
  if (!service) return notFound(c);
  return c.json({ month, time_zone: cal.time_zone, days: await openDays(db, cal, service, month, Date.now(), appt.id) });
});

publicRoutes.get("/manage/:token/ics", async (c) => {
  const db = c.env.DB;
  const token = c.req.param("token");
  const appt = await getAppointmentByToken(db, token);
  if (!appt) return notFound(c);
  const cal = await calendarById(db, appt.calendar_id);
  const service = await getService(db, cal.id, appt.service_id);
  const meet = appt.status === "cancelled" ? null : joinUrl(appt);
  const ics = buildIcs({
    id: appt.id,
    sequence: appt.ics_sequence,
    start: appt.start_at,
    end: appt.end_at,
    title: `${appt.service_name} with ${parseBranding(cal.branding).business_name || "us"}`,
    description: [meetLine(meet, await meetLinkComing(c.env, cal, appt), !!appt.contact_email), `Change or cancel: ${new URL(`/m/${token}`, c.req.url).href}`].filter(Boolean).join("\n"),
    location: meet ?? locationText(service),
    cancelled: appt.status === "cancelled",
    now: Date.now(),
  });
  return c.body(ics, 200, {
    "Content-Type": "text/calendar; charset=utf-8",
    "Content-Disposition": 'attachment; filename="appointment.ics"',
  });
});

publicRoutes.post("/manage/:token/reschedule", async (c) => {
  const db = c.env.DB;
  const appt = await getAppointmentByToken(db, c.req.param("token"));
  if (!appt) return notFound(c);
  const body = await parseBody(c, z.object({ start: Iso, time_zone: z.string().max(64).optional() }));
  if (!body.ok) return body.response;
  const cal = await calendarById(db, appt.calendar_id);
  const now = Date.now();
  if (appt.status !== "booked" && appt.status !== "confirmed") return c.json({ error: "not_active" }, 409);
  if (!canChange(appt, cal, now)) return c.json({ error: "too_late" }, 409);
  const service = await getService(db, cal.id, appt.service_id);
  if (!service) return notFound(c);
  if (await isOpenTime(db, cal, service, body.data.start, now, appt.id)) {
    await checkGoogleWindow(c.env, cal, body.data.start, body.data.start + service.duration_min * 60_000, now);
  }
  const moved = await moveAppointment(db, cal, appt, { service, start: body.data.start, enforceRules: true, now });
  if (!moved.ok) return c.json({ error: moved.error }, 409);
  if (isTimeZone(body.data.time_zone)) {
    await db.prepare("UPDATE appointments SET customer_time_zone = ? WHERE id = ?").bind(body.data.time_zone, appt.id).run();
  }
  const after = await getAppointmentFull(db, cal.id, appt.id);
  // Handed to someone else on the team in this same moment: asking again finds it there.
  if (!after) return c.json({ error: "try_again" }, 409);
  let notice = NO_CHANGE;
  if (after.start_at !== appt.start_at) {
    // Changed many times by the link: stop emailing the customer, but still tell the owner.
    const toCustomer = !tooManyChanges(after.ics_sequence);
    await queueEmails(c, appt.id, () => emailsFor(db, cal, "changed", after, { origin: originOf(c), byCustomer: true, toCustomer, now }));
    notice = customerNotice(c.env, cal, "email.customer.changed", after, toCustomer, now);
  }
  return c.json({ appointment: publicAppointmentJson(after), ...forMcp(c.env, notice) });
});

publicRoutes.post("/manage/:token/cancel", async (c) => {
  const db = c.env.DB;
  const appt = await getAppointmentByToken(db, c.req.param("token"));
  if (!appt) return notFound(c);
  const body = await parseBody(c, z.object({ reason: z.string().trim().max(500).optional() }).default({}));
  if (!body.ok) return body.response;
  const cal = await calendarById(db, appt.calendar_id);
  const now = Date.now();
  if (appt.status !== "booked" && appt.status !== "confirmed") return c.json({ error: "not_active" }, 409);
  if (!canChange(appt, cal, now)) return c.json({ error: "too_late" }, 409);
  if (parseRules(cal.rules).cancel_reason_required && !body.data.reason) {
    return c.json({ error: "invalid_input", missing: ["reason"] }, 400);
  }
  let toCustomer: boolean | null = null; // null: nothing changed, nothing queued
  if (await cancelAppointment(db, cal.id, appt.id, (!demoOn(c.env) && body.data.reason) || null, now)) {
    const to = !tooManyChanges(appt.ics_sequence + 1);
    toCustomer = to;
    await queueEmails(c, appt.id, () => emailsFor(db, cal, "cancelled", appt, { origin: originOf(c), byCustomer: true, toCustomer: to, now }));
  }
  const after = await getAppointmentFull(db, cal.id, appt.id);
  // Handed to someone else on the team in this same moment (so not cancelled): asking again finds it there.
  if (!after) return c.json({ error: "try_again" }, 409);
  const notice = toCustomer === null ? NO_CHANGE : customerNotice(c.env, cal, "email.customer.cancelled", after, toCustomer, now);
  return c.json({ appointment: publicAppointmentJson(after), ...forMcp(c.env, notice) });
});

publicRoutes.post("/manage/:token/delete-my-data", async (c) => {
  const db = c.env.DB;
  const appt = await getAppointmentByToken(db, c.req.param("token"));
  if (!appt) return notFound(c);
  const now = Date.now();
  // Whoever holds this link may not be the customer on record (bookings match on phone OR email),
  // so this only clears this booking and flags the customer for the owner to review.
  const [cancelled] = await db.batch([
    db.prepare(
      "UPDATE appointments SET status = 'cancelled', cancel_reason = 'Customer deleted their data', ics_sequence = ics_sequence + 1, updated_at = ? WHERE id = ? AND status IN ('booked', 'confirmed') AND start_at > ?",
    ).bind(now, appt.id, now),
    db.prepare(
      `UPDATE appointments SET contact_first_name = 'Deleted', contact_last_name = '', contact_phone = NULL, contact_email = NULL, note = '',
         cancel_reason = CASE WHEN cancel_reason IS NULL THEN NULL ELSE 'Customer deleted their data' END, updated_at = ? WHERE id = ?`,
    ).bind(now, appt.id),
    db.prepare("DELETE FROM consents WHERE appointment_id = ?").bind(appt.id),
    db.prepare("UPDATE customers SET delete_requested_at = ?, delete_request_appointment_id = ? WHERE id = ? AND calendar_id = ?")
      .bind(now, appt.id, appt.customer_id, appt.calendar_id),
  ]);
  if (cancelled.meta.changes) {
    // A slot just freed up: tell the owner. The customer gets nothing (their email is already erased).
    const cal = await calendarById(db, appt.calendar_id);
    await queueEmails(c, appt.id, () => emailsFor(db, cal, "cancelled", appt, { origin: originOf(c), byCustomer: true, toCustomer: false, now }));
  } else {
    // Past or already-cancelled booking: nothing to email, but its details must still come off Google,
    // and a host app should drop the copy it holds (booking.changed carries the erased contact).
    await queueEmails(c, appt.id, () => [
      googlePushJob(db, appt.calendar_id, appt.id, now),
      webhookJob(db, appt.calendar_id, "booking.changed", { appointment_id: appt.id }, now),
    ]);
  }
  return c.body(null, 204);
});

// --- Public booking page API ---

publicRoutes.get("/:slug", async (c) => {
  const db = c.env.DB;
  const cal = await calendarBySlug(db, c.req.param("slug"));
  if (!cal) return notFound(c);
  const rules = parseRules(cal.rules);
  const ent = await entitlements(c.env, cal);
  const { results } = await db.prepare(
    "SELECT * FROM services WHERE calendar_id = ? AND deleted_at IS NULL AND hidden = 0 ORDER BY sort_order, created_at",
  )
    .bind(cal.id)
    .all();
  // The people a customer may pick, for the services that offer it, by name.
  const people: Record<string, { id: string; name: string }[]> = {};
  for (const s of results as Parameters<typeof serviceJson>[0][]) {
    if (!s.round_robin || !s.pick_person || ent.paused || !ent.team) continue;
    people[s.id] = pickable(await hostsFor(db, cal, s)).map((h) => ({ id: h.cal.id, name: h.cal.member_name.trim() })).sort((a, b) => a.name.localeCompare(b.name));
  }
  return c.json({
    slug: cal.slug,
    ...(demoOn(c.env) && { demo: true }),
    time_zone: cal.time_zone,
    consent_wording: CONSENT_WORDING,
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || null,
    branding: publicBranding(parseBranding(cal.branding)),
    services: (results as Parameters<typeof serviceJson>[0][]).map((s) => ({ ...serviceJson(s), ...(people[s.id]?.length && { people: people[s.id] }) })),
    emails: customerEmails(c.env, cal),
    // A White-label client whose agency isn't on White-label any more: the page says so and offers no times.
    paused: ent.paused,
    booking: {
      required_fields: rules.required_fields,
      cancel_reason_required: rules.cancel_reason_required,
      change_cutoff_hours: rules.change_cutoff_hours,
      max_days_ahead: rules.max_days_ahead,
      powered_by: (rules.powered_by || ent.footerForced) && !ent.footerHidden,
      // What this business calls the people a customer can pick ("stylist"); absent = "person".
      ...(rules.team_word && { person_word: rules.team_word }),
    },
  });
});

publicRoutes.get("/:slug/days", async (c) => {
  const db = c.env.DB;
  const cal = await calendarBySlug(db, c.req.param("slug"));
  if (!cal) return notFound(c);
  const month = c.req.query("month") ?? "";
  if (!MONTH_RE.test(month)) return c.json({ error: "invalid_input" }, 400);
  const service = await visibleService(db, cal.id, c.req.query("service_id") ?? "");
  if (!service) return notFound(c);
  const ent = await entitlements(c.env, cal);
  if (ent.paused) return c.json({ month, time_zone: cal.time_zone, days: [] });
  const person = c.req.query("person");
  const hosts = service.round_robin || person ? hostsWanted(service, service.round_robin ? await hostsFor(db, cal, service, false, ent.team) : [], person) : [];
  if (!hosts) return c.json({ error: "invalid_input" }, 400);
  const days = service.round_robin
    ? await teamOpenDays(db, cal, hosts, month, Date.now())
    : await openDays(db, cal, service, month, Date.now());
  return c.json({ month, time_zone: cal.time_zone, days });
});

publicRoutes.get("/:slug/slots", async (c) => {
  const db = c.env.DB;
  const cal = await calendarBySlug(db, c.req.param("slug"));
  if (!cal) return notFound(c);
  const date = c.req.query("date") ?? "";
  if (!isDate(date)) return c.json({ error: "invalid_input" }, 400);
  const service = await visibleService(db, cal.id, c.req.query("service_id") ?? "");
  if (!service) return notFound(c);
  const ent = await entitlements(c.env, cal);
  if (ent.paused) return c.json(c.req.query("to") === undefined ? { date, time_zone: cal.time_zone, slots: [] } : { from: date, time_zone: cal.time_zone, days: {} });
  const person = c.req.query("person");
  const hosts = service.round_robin || person ? hostsWanted(service, service.round_robin ? await hostsFor(db, cal, service, false, ent.team) : [], person) : [];
  if (!hosts) return c.json({ error: "invalid_input" }, 400);
  const to = c.req.query("to");
  if (to !== undefined) {
    const last = rangeEnd(date, to);
    if (!last) return c.json({ error: "invalid_input" }, 400);
    const who: Host[] = service.round_robin ? hosts : [{ cal, service }];
    return c.json({ from: date, to: last, time_zone: cal.time_zone, days: await openRange(db, cal.time_zone, who, date, last, Date.now()) });
  }
  const times = service.round_robin
    ? await teamSlots(db, cal, hosts, date, Date.now())
    : findSlots(await loadSlotInput(db, cal, service, date, Date.now()));
  return c.json({ date, time_zone: cal.time_zone, slots: times.map((t) => new Date(t).toISOString()) });
});

publicRoutes.post("/:slug/book", async (c) => {
  const db = c.env.DB;
  const cal = await calendarBySlug(db, c.req.param("slug"));
  if (!cal) return notFound(c);
  // The real gate for a paused client (the page shows no times, but a request can still arrive).
  const ent = await entitlements(c.env, cal);
  if (ent.paused) return c.json({ error: "booking_paused" }, 409);
  const body = await parseBody(c, BookBody);
  if (!body.ok) return body.response;
  // The public demo keeps nothing a visitor typed about themselves.
  const b = demoOn(c.env) ? { ...body.data, ...pretendContact() } : body.data;
  // The widget runs on the booking page itself (also when the page is embedded in an iframe), so its hostname is ours:
  // PUBLIC_URL's, or the address this request came in on (an older address can keep serving the same page).
  // Which sites may make tokens at all is set on the widget in Cloudflare.
  const bookingHosts = [...new Set([new URL(c.env.PUBLIC_URL || c.req.url).hostname, new URL(c.req.url).hostname])];
  if (c.env.TURNSTILE_SECRET && !(await verifyTurnstile(c.env.TURNSTILE_SECRET, b.turnstile_token ?? "", c.req.header("CF-Connecting-IP") ?? null, { action: "book", hostnames: bookingHosts }))) {
    return c.json({ error: "turnstile_failed" }, 400);
  }
  if (b.text_consent && b.text_consent.wording !== CONSENT_WORDING) return c.json({ error: "invalid_input" }, 400);

  const required = parseRules(cal.rules).required_fields;
  const missing = (Object.keys(required) as (keyof typeof required)[]).filter((k) => required[k] && !b[k]);
  if (!b.phone && !b.email && !missing.includes("phone") && !missing.includes("email")) missing.push(required.email ? "email" : "phone");
  if (missing.length) return c.json({ error: "invalid_input", missing }, 400);

  const service = await visibleService(db, cal.id, b.service_id);
  if (!service) return notFound(c);

  if (b.text_consent && !b.phone) return c.json({ error: "invalid_input", missing: ["phone"] }, 400);

  const contact = { first_name: b.first_name, last_name: b.last_name ?? "", phone: b.phone ?? null, email: b.email ? normalizeEmail(b.email) : null };
  const now = Date.now();
  // An ordinary service is booked in this calendar. A round-robin one goes to whichever host is free at that time,
  // the one who has waited longest first; if a host is taken in the same instant, the next one gets it.
  // With a person picked, only that person: if their time has just gone, the customer chooses again (never a quiet
  // switch to someone else). It still counts as that person's turn.
  const everyone: Host[] = service.round_robin ? await hostsFor(db, cal, service, true, ent.team) : [{ cal, service }];
  const hosts = hostsWanted(service, everyone, b.person_id);
  if (!hosts) return c.json({ error: "slot_unavailable" }, 409);
  if (service.round_robin && everyone.length) {
    // The same person sending the same booking twice (a double click, a retry) would otherwise be given a second host.
    const again = await db.prepare(
      `SELECT 1 FROM appointments WHERE start_at = ?1 AND status != 'cancelled'
         AND ((?2 IS NOT NULL AND contact_email = ?2) OR (?3 IS NOT NULL AND contact_phone = ?3))
         AND calendar_id IN (${everyone.map((_, i) => `?${i + 4}`).join(", ")}) LIMIT 1`,
    ).bind(b.start, contact.email, contact.phone, ...everyone.map((h) => h.cal.id)).first(); // whoever was picked
    if (again) return c.json({ error: "slot_taken" }, 409);
  }
  let placed: { host: Host; customerId: string; appointment: AppointmentRow; token: string } | null = null;
  let error: string = "slot_unavailable";
  for (const host of hosts) {
    // A time that isn't open makes nothing: no customer, and no request to Google.
    if (!(await isOpenTime(db, host.cal, host.service, b.start, now))) continue;
    // Linked to an existing customer by phone or email, but never changes them: the submitter isn't verified.
    const { customer } = await findOrCreateCustomer(db, host.cal.id, contact);
    // An event added to Google in the last minute still blocks this time. createAppointment still does the real,
    // atomic check.
    await checkGoogleWindow(c.env, host.cal, b.start, b.start + host.service.duration_min * 60_000, now);
    const res = await createAppointment(db, requireSecret(c.env.MANAGE_SECRET), host.cal, {
      service: host.service, customerId: customer.id, contact, start: b.start, source: c.env.MCP_SOURCE ?? "booking_page", note: b.note, enforceRules: true, now,
      customerTimeZone: isTimeZone(b.time_zone) ? b.time_zone : null,
    });
    if (res.ok) {
      placed = { host, customerId: customer.id, appointment: res.appointment, token: res.token };
      break;
    }
    error = res.error;
  }
  if (!placed) return c.json({ error }, 409);
  // From here on "the calendar" is the one the booking went into (a member's, for a round-robin service).
  const booked = placed.host.cal;
  const res = placed;
  const customer = { id: placed.customerId };
  if (service.round_robin) await db.prepare("UPDATE calendars SET last_assigned_at = ? WHERE id = ?").bind(now, booked.id).run();

  if (b.text_consent) {
    // Consent is for the number typed on this booking, which may not be the stored customer's number.
    await db.prepare("INSERT INTO consents (id, customer_id, appointment_id, kind, wording, phone, given_at) VALUES (?, ?, ?, 'sms', ?, ?, ?)")
      .bind(newId("con"), customer.id, res.appointment.id, b.text_consent.wording, contact.phone, now)
      .run();
  }
  // Free plan: over 10 booking-page bookings this month, this one sends no email. Never fails the booking.
  await markIfOverLimit(c.env, booked, res.appointment.id, now).catch((err) =>
    console.error(JSON.stringify({ event: "free_limit_failed", error: String(err).slice(0, 200) })));
  let toCustomer = true;
  await queueEmails(c, res.appointment.id, async () => {
    // Too many bookings for one address in a day: the booking stands, but that address gets no email for it.
    const limit = await addressUnderLimit(db, booked, contact.email, now);
    toCustomer = limit.ok;
    return emailsFor(db, booked, "booked", res.appointment, { origin: originOf(c), byCustomer: true, toCustomer, addressKey: limit.key, now });
  });
  // Read after markIfOverLimit, so its mark is in it.
  const full = await getAppointmentFull(db, booked.id, res.appointment.id);
  return c.json({
    appointment: publicAppointmentJson(full!), manage_token: res.token, manage_path: `/m/${res.token}`,
    meet_link_coming: await meetLinkComing(c.env, booked, full!),
    ...forMcp(c.env, customerNotice(c.env, booked, "email.customer.booked", full!, toCustomer, now)),
  }, 201);
});
