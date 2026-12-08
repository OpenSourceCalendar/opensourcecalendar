import { Hono } from "hono";
import { z } from "zod";
import { requireCalendar } from "../auth";
import {
  appointmentJson, cancelAppointment, createAppointment, FULL_SELECT, getAppointmentFull, manageToken,
  moveAppointment, nothingElseThen, reactivateAppointment, reassignAppointment, requireSecret, type AppointmentFull, type Contact,
} from "../booking/book";
import { notFound, parseBody } from "../lib/http";
import { CustomerInput, fillMissingContact, findOrCreateCustomer, getCustomer, normalizeEmail } from "./customers";
import { getService } from "./services";
import { closeReminders, emailsFor, enqueueEmail } from "../email/outbox";
import { teamMembers } from "../team/team";
import { googlePushJob } from "../google/push";
import { originOf, queueEmails } from "../email/queue";
import { customerNotice, forMcp, NO_CHANGE } from "../email/send";
import { entitlements } from "../billing/entitlements";
import { markIfOverLimit } from "../billing/limit";
import type { AppEnv, Bindings, CalendarRow } from "../types";

const Iso = z.iso.datetime({ offset: true }).transform((s) => Date.parse(s));
const STATUS = z.enum(["booked", "confirmed", "done", "no_show", "cancelled"]);

const Create = z
  .object({
    service_id: z.string(),
    start: Iso,
    customer_id: z.string().optional(),
    customer: CustomerInput.optional(),
    note: z.string().max(2000).default(""),
    source: z.string().max(100).default(""),
    allow_outside_hours: z.boolean().default(false),
  })
  .refine((b) => !!b.customer_id !== !!b.customer, { message: "give customer_id or customer, not both" });

const Patch = z.object({
  start: Iso.optional(),
  service_id: z.string().optional(),
  status: STATUS.optional(),
  note: z.string().max(2000).optional(),
  allow_outside_hours: z.boolean().default(false),
});

export const appointments = new Hono<AppEnv>();
appointments.use("*", requireCalendar);

appointments.post("/", async (c) => {
  const body = await parseBody(c, Create);
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const cal = c.var.calendar;
  // A team member's calendar of a switched-off team takes nothing new, by hand either. Moves and cancels still work.
  if (cal.team_calendar_id && !(await entitlements(c.env, cal)).team) return c.json({ error: "team_off" }, 403);
  const b = body.data;

  const service = await getService(db, cal.id, b.service_id);
  if (!service) return notFound(c);

  let customerId: string;
  let contact: Contact;
  if (b.customer_id) {
    const existing = await getCustomer(db, cal.id, b.customer_id);
    if (!existing) return notFound(c);
    customerId = existing.id;
    contact = { first_name: existing.first_name, last_name: existing.last_name, phone: existing.phone, email: existing.email };
  } else {
    const found = await findOrCreateCustomer(db, cal.id, b.customer!);
    const filled = found.created ? found.customer : await fillMissingContact(db, found.customer, b.customer!);
    customerId = filled.id;
    const s = b.customer!;
    contact = { first_name: s.first_name, last_name: s.last_name ?? "", phone: s.phone ?? null, email: s.email ? normalizeEmail(s.email) : null };
  }

  const now = Date.now();
  const res = await createAppointment(db, requireSecret(c.env.MANAGE_SECRET), cal, {
    service, customerId, contact, start: b.start, source: b.source, note: b.note, enforceRules: !b.allow_outside_hours, now,
  });
  if (!res.ok) return c.json({ error: res.error }, 409);
  // Free plan: a booking made with a full-access MCP key counts toward the month like a booking-page one, so a key
  // is no way around the 10 emailed bookings. One added by hand on the Schedule doesn't count. Never fails the booking.
  if (b.source === "mcp_owner") {
    await markIfOverLimit(c.env, cal, res.appointment.id, now).catch((err) =>
      console.error(JSON.stringify({ event: "free_limit_failed", error: String(err).slice(0, 200) })));
  }
  await queueEmails(c, res.appointment.id, () => emailsFor(db, cal, "booked", res.appointment, { origin: originOf(c), byCustomer: false, now }));
  // Read after markIfOverLimit, so its mark is in it.
  const full = await getAppointmentFull(db, cal.id, res.appointment.id);
  return c.json({
    appointment: appointmentJson(full!), manage_token: res.token, manage_path: `/m/${res.token}`,
    ...forMcp(c.env, customerNotice(c.env, cal, "email.customer.booked", full!, true, now)),
  }, 201);
});

appointments.get("/", async (c) => {
  const q = z
    .object({ from: Iso, to: Iso, status: STATUS.optional(), service_id: z.string().optional() })
    .safeParse({ from: c.req.query("from"), to: c.req.query("to"), status: c.req.query("status"), service_id: c.req.query("service_id") });
  if (!q.success) return c.json({ error: "invalid_input", issues: q.error.issues }, 400);
  const cal = c.var.calendar;
  // team=1 on a team's own calendar: its members' bookings too (a member's calendar has no team under it, so it's ignored there).
  const team = c.req.query("team") === "1" && !cal.team_calendar_id;
  const MEMBERS = "SELECT id FROM calendars WHERE team_calendar_id = ?1 AND member_status != 'removed'";
  const where = [team ? `a.calendar_id IN (SELECT ?1 UNION ALL ${MEMBERS})` : "a.calendar_id = ?1", "a.start_at < ?2", "a.end_at > ?3"];
  const params: unknown[] = [cal.id, q.data.to, q.data.from];
  if (q.data.status) { params.push(q.data.status); where.push(`a.status = ?${params.length}`); }
  if (q.data.service_id) {
    params.push(q.data.service_id);
    // A member's booking of a team service uses the member's copy of it.
    where.push(team ? `(a.service_id = ?${params.length} OR s.team_service_id = ?${params.length})` : `a.service_id = ?${params.length}`);
  }
  // A whole team's month can be several times one calendar's.
  const { results } = await c.env.DB.prepare(`${FULL_SELECT} WHERE ${where.join(" AND ")} ORDER BY a.start_at LIMIT ${team ? 5000 : 1000}`)
    .bind(...params)
    .all<AppointmentFull>();
  if (!team) return c.json({ appointments: results.map(appointmentJson) });
  // A member's booking says whose it is, and carries the team's service id so it is coloured and filtered like the rest.
  const copies = new Map((await c.env.DB.prepare(`SELECT id, team_service_id FROM services WHERE team_service_id IS NOT NULL AND calendar_id IN (${MEMBERS})`)
    .bind(cal.id).all<{ id: string; team_service_id: string }>()).results.map((s) => [s.id, s.team_service_id]));
  return c.json({
    appointments: results.map((r) => ({
      ...appointmentJson(r),
      ...(r.calendar_id !== cal.id && { member_id: r.calendar_id, service_id: copies.get(r.service_id) ?? r.service_id }),
    })),
  });
});

appointments.get("/:id", async (c) => {
  const row = await getAppointmentFull(c.env.DB, c.var.calendar.id, c.req.param("id"));
  if (!row) return notFound(c);
  return c.json({ ...appointmentJson(row), manage_token: await manageToken(requireSecret(c.env.MANAGE_SECRET), row.id) });
});

appointments.patch("/:id", async (c) => {
  const db = c.env.DB;
  const cal = c.var.calendar;
  const current = await getAppointmentFull(db, cal.id, c.req.param("id"));
  if (!current) return notFound(c);
  const body = await parseBody(c, Patch);
  if (!body.ok) return body.response;
  const p = body.data;
  const now = Date.now();

  const active = current.status === "booked" || current.status === "confirmed";
  // What the customer was last emailed about, for an MCP caller: null when nothing that emails was asked, "" when it changed nothing.
  let told: "booked" | "changed" | "cancelled" | "" | null = null;
  if (p.start !== undefined || p.service_id !== undefined) {
    // Only active appointments move; the owner reactivates a cancelled one first.
    if (!active) return c.json({ error: "not_active" }, 409);
    const service = await getService(db, cal.id, p.service_id ?? current.service_id);
    if (!service) return notFound(c);
    const moved = await moveAppointment(db, cal, current, {
      service, start: p.start ?? current.start_at, enforceRules: !p.allow_outside_hours, now,
    });
    if (!moved.ok) return c.json({ error: moved.error }, 409);
    // Emailed now, not at the end: a later part of this patch can still fail.
    told = "";
    await queueEmails(c, current.id, async () => {
      const after = await getAppointmentFull(db, cal.id, current.id);
      const changed = after && (after.start_at !== current.start_at || after.service_id !== current.service_id);
      if (changed) told = "changed";
      return changed ? emailsFor(db, cal, "changed", after, { origin: originOf(c), byCustomer: false, now }) : [];
    });
  }
  let plainStatus: string | null = null;
  if (p.status === "cancelled") {
    told = "";
    if (await cancelAppointment(db, cal.id, current.id, null, now)) {
      told = "cancelled";
      await queueEmails(c, current.id, () => emailsFor(db, cal, "cancelled", current, { origin: originOf(c), byCustomer: false, now }));
    }
  } else if (p.status !== undefined && current.status === "cancelled") {
    // Un-cancelling takes the time back, so it must still be free.
    if (p.status !== "booked" && p.status !== "confirmed") return c.json({ error: "not_active" }, 409);
    const back = await reactivateAppointment(db, cal, current, { status: p.status, enforceRules: !p.allow_outside_hours, now });
    if (!back.ok) return c.json({ error: back.error }, 409);
    told = "booked";
    await queueEmails(c, current.id, async () => {
      const after = await getAppointmentFull(db, cal.id, current.id);
      return after ? emailsFor(db, cal, "booked", after, { origin: originOf(c), byCustomer: false, now }) : [];
    });
  } else if (p.status !== undefined) {
    plainStatus = p.status;
  }
  if (plainStatus !== null || p.note !== undefined) {
    // A status change must not revive an appointment cancelled since we read it (that would skip the free-time check).
    const res = await db.prepare(
      "UPDATE appointments SET status = COALESCE(?1, status), note = COALESCE(?2, note), updated_at = ?3 WHERE id = ?4 AND calendar_id = ?5 AND (?1 IS NULL OR status != 'cancelled')",
    )
      .bind(plainStatus, p.note ?? null, now, current.id, cal.id)
      .run();
    if (!res.meta.changes) return c.json({ error: "not_active" }, 409);
    // The note shows in the Google event.
    if (p.note !== undefined) await queueEmails(c, current.id, () => [googlePushJob(db, cal.id, current.id, now)]);
  }
  const after = (await getAppointmentFull(db, cal.id, current.id))!;
  // A move closed in the same patch (done, no-show): the "changed" email is skipped at send time, so no notice is given.
  const live = after.status === "booked" || after.status === "confirmed";
  // (Read back at its full type: "changed" is set inside a callback, which the compiler doesn't follow.)
  const said = told as "booked" | "changed" | "cancelled" | "" | null;
  const notice = said === null || (said === "changed" && !live) ? null
    : said ? customerNotice(c.env, cal, `email.customer.${said}`, after, true, now) : NO_CHANGE;
  return c.json({ ...appointmentJson(after), ...(notice && forMcp(c.env, notice)) });
});

/**
 * Who a booking can be handed to: the other people on the team who have the same team service. Nobody for a member's
 * own sign-in (it opens one calendar and no team), or for a booking of a service that isn't a team service.
 */
async function reassignTargets(env: Bindings, team: CalendarRow | null, source: CalendarRow, appt: AppointmentFull) {
  if (!team) return [];
  const db = env.DB;
  // With team features off a booking can still come back to the owner, but can't go to a team member.
  const teamOn = (await entitlements(env, team)).team;
  const own = await db.prepare("SELECT id, team_service_id FROM services WHERE id = ? AND calendar_id = ?")
    .bind(appt.service_id, source.id).first<{ id: string; team_service_id: string | null }>();
  if (!own) return [];
  const teamServiceId = own.team_service_id ?? own.id;
  const { results: services } = await db.prepare(
    "SELECT id, calendar_id FROM services WHERE deleted_at IS NULL AND ((id = ?1 AND calendar_id = ?2) OR team_service_id = ?1)",
  ).bind(teamServiceId, team.id).all<{ id: string; calendar_id: string }>();
  return [team, ...(teamOn ? await teamMembers(db, team.id) : [])]
    .filter((cal) => cal.id !== source.id)
    .flatMap((cal) => {
      const service = services.find((s) => s.calendar_id === cal.id);
      return service ? [{ cal, serviceId: service.id, name: cal.member_name.trim() || (cal.id === team.id ? "Owner" : "Team member") }] : [];
    });
}
/** The team's calendar when the owner has it (or one of its members) open; null for a member's own sign-in. */
const teamOf = (c: { var: { calendar: CalendarRow; teamCalendar: CalendarRow | null } }) =>
  c.var.teamCalendar ?? (c.var.calendar.team_calendar_id ? null : c.var.calendar);

appointments.get("/:id/reassign", async (c) => {
  const current = await getAppointmentFull(c.env.DB, c.var.calendar.id, c.req.param("id"));
  if (!current) return notFound(c);
  const people = await reassignTargets(c.env, teamOf(c), c.var.calendar, current);
  return c.json({ people: people.map((p) => ({ id: p.cal.id, name: p.name })) });
});

appointments.post("/:id/reassign", async (c) => {
  const body = await parseBody(c, z.object({ to: z.string().max(64) }));
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const from = c.var.calendar;
  const team = teamOf(c);
  if (!team) return c.json({ error: "forbidden" }, 403);
  const current = await getAppointmentFull(db, from.id, c.req.param("id"));
  if (!current) return notFound(c);
  if (current.status !== "booked" && current.status !== "confirmed") return c.json({ error: "not_active" }, 409);
  const target = (await reassignTargets(c.env, team, from, current)).find((p) => p.cal.id === body.data.to);
  if (!target) return notFound(c);
  const now = Date.now();
  // The customer's details were erased, or they asked for that: the booking stays where the request can be dealt with.
  const asked = await db.prepare("SELECT delete_requested_at FROM customers WHERE id = ? AND calendar_id = ?")
    .bind(current.customer_id, from.id).first<{ delete_requested_at: number | null }>();
  if (asked?.delete_requested_at || (!current.contact_phone && !current.contact_email)) return c.json({ error: "customer_erased" }, 409);
  // Checked before anything is made in the other calendar; the move below checks again, atomically.
  if (!(await nothingElseThen(db, target.cal, current.start_at, current.end_at, current.id))) return c.json({ error: "person_busy" }, 409);
  // The customer as they booked, in the new person's own customer list (never changing a record already there).
  const { customer } = await findOrCreateCustomer(db, target.cal.id, {
    first_name: current.contact_first_name || "Customer", last_name: current.contact_last_name,
    ...(current.contact_phone && { phone: current.contact_phone }), ...(current.contact_email && { email: current.contact_email }),
  });
  if (!(await reassignAppointment(db, from, target.cal, current, { serviceId: target.serviceId, customerId: customer.id, now }))) {
    return c.json({ error: "changed_meanwhile" }, 409);
  }
  await queueEmails(c, current.id, () => [
    // The old calendar lets go: its waiting reminder, and its Google event (the job finds no booking there and deletes it).
    closeReminders(db, from.id, current.id, now),
    googlePushJob(db, from.id, current.id, now),
    // A confirmation or a "booking created" event still waiting to go out goes with the booking, not into the void.
    db.prepare(
      `UPDATE jobs SET calendar_id = ?1 WHERE calendar_id = ?2 AND done_at IS NULL AND kind IN ('email.customer.booked', 'webhook.deliver')
         AND json_extract(payload, '$.appointment_id') = ?3`,
    ).bind(target.cal.id, from.id, current.id),
    // The customer hears who they are with now; the new person hears they have a booking.
    ...emailsFor(db, target.cal, "changed", current, { origin: originOf(c), byCustomer: false, now }),
    // The person it was taken from hears too (not the owner about their own calendar).
    ...(from.id === team.id ? [] : [enqueueEmail(db, from.id, "email.owner.reassigned", { appointment_id: current.id, origin: originOf(c) }, now)]),
    // (Not when the owner takes it themselves.)
    ...(target.cal.id === team.id ? [] : [enqueueEmail(db, target.cal.id, "email.owner.new", { appointment_id: current.id, origin: originOf(c) }, now)]),
  ]);
  // The customer's "changed" email is the new calendar's, about the booking as it is there now.
  const moved = (await getAppointmentFull(db, target.cal.id, current.id)) ?? current;
  return c.json({ to: { id: target.cal.id, name: target.name }, ...forMcp(c.env, customerNotice(c.env, target.cal, "email.customer.changed", moved, true, now)) });
});

appointments.post("/:id/cancel", async (c) => {
  const body = await parseBody(c, z.object({ reason: z.string().max(500).optional() }).default({}));
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const cal = c.var.calendar;
  const current = await getAppointmentFull(db, cal.id, c.req.param("id"));
  if (!current) return notFound(c);
  const now = Date.now();
  // Only when it actually changed: cancelling twice mustn't email twice.
  if (await cancelAppointment(db, cal.id, current.id, body.data.reason ?? null, now)) {
    await queueEmails(c, current.id, () => emailsFor(db, cal, "cancelled", current, { origin: originOf(c), byCustomer: false, now }));
  }
  return c.json(appointmentJson((await getAppointmentFull(db, cal.id, current.id))!));
});
