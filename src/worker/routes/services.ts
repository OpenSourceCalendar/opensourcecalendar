import { Hono } from "hono";
import { z } from "zod";
import { requireCalendar } from "../auth";
import { newId } from "../lib/ids";
import { notFound, parseBody } from "../lib/http";
import { restartSharing, syncTeamService } from "../team/team";
import type { AppEnv } from "../types";

type ServiceRow = {
  id: string; calendar_id: string; name: string; description: string; duration_min: number;
  price_cents: number | null; currency: string; color: string; location_type: string; location_text: string;
  hidden: number; sort_order: number; is_call_default: number; created_at: number; deleted_at: number | null;
  /** Video call services only: make a Google Meet link for each booking. */
  google_meet: number;
  /** On a team's calendar: booked with whichever team member is free. */
  round_robin: number;
  /** On a member's calendar: the team's round-robin service this is the copy of. */
  team_service_id: string | null;
  /** A round-robin service: the customer may choose who they see. */
  pick_person: number;
};

const Fields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000),
  duration_min: z.number().int().min(5).max(24 * 60),
  price_cents: z.number().int().min(0).nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  location_type: z.enum(["phone", "video", "their_place", "business", "other"]),
  location_text: z.string().max(500),
  hidden: z.boolean(),
  is_call_default: z.boolean(),
  google_meet: z.boolean(),
  round_robin: z.boolean(),
  pick_person: z.boolean(),
});
const Create = Fields.partial().required({ name: true, duration_min: true });
const Patch = Fields.partial();

const DEFAULTS = {
  description: "", price_cents: null, currency: "USD", color: "#4f46e5",
  location_type: "phone", location_text: "", hidden: false, is_call_default: false, google_meet: false, round_robin: false, pick_person: false,
} as const;

export function serviceJson(r: ServiceRow) {
  return {
    id: r.id, name: r.name, description: r.description, duration_min: r.duration_min,
    price_cents: r.price_cents, currency: r.currency, color: r.color,
    location_type: r.location_type, location_text: r.location_text,
    hidden: !!r.hidden, sort_order: r.sort_order, is_call_default: !!r.is_call_default,
    google_meet: !!r.google_meet,
    round_robin: !!r.round_robin,
    pick_person: !!r.pick_person,
    // A member's copy of a team service: changed on the team's calendar, never here.
    team_service: !!r.team_service_id,
  };
}

export async function getService(db: D1Database, calendarId: string, id: string) {
  return db.prepare("SELECT * FROM services WHERE id = ? AND calendar_id = ? AND deleted_at IS NULL")
    .bind(id, calendarId)
    .first<ServiceRow>();
}

const clearCallDefault = (db: D1Database, calendarId: string) =>
  db.prepare("UPDATE services SET is_call_default = 0 WHERE calendar_id = ?").bind(calendarId);

export const services = new Hono<AppEnv>();
services.use("*", requireCalendar);

services.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM services WHERE calendar_id = ? AND deleted_at IS NULL ORDER BY sort_order, created_at",
  )
    .bind(c.var.calendar.id)
    .all<ServiceRow>();
  return c.json({ services: results.map(serviceJson) });
});

services.post("/", async (c) => {
  const body = await parseBody(c, Create);
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const calId = c.var.calendar.id;
  const s = { ...DEFAULTS, ...body.data };
  const max = await db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM services WHERE calendar_id = ?")
    .bind(calId)
    .first<{ m: number }>();
  const row: ServiceRow = {
    id: newId("svc"), calendar_id: calId, name: s.name, description: s.description, duration_min: s.duration_min,
    price_cents: s.price_cents, currency: s.currency, color: s.color, location_type: s.location_type,
    location_text: s.location_text, hidden: s.hidden ? 1 : 0, sort_order: (max?.m ?? -1) + 1,
    is_call_default: s.is_call_default ? 1 : 0, created_at: Date.now(), deleted_at: null,
    google_meet: s.google_meet ? 1 : 0,
    // Only a team's own calendar has round-robin services; a member's calendar never does.
    round_robin: s.round_robin && !c.var.calendar.team_calendar_id ? 1 : 0, team_service_id: null, pick_person: 0,
  };
  row.pick_person = s.pick_person && row.round_robin ? 1 : 0;
  const insert = db.prepare(
    "INSERT INTO services (id, calendar_id, name, description, duration_min, price_cents, currency, color, location_type, location_text, hidden, sort_order, is_call_default, created_at, google_meet, round_robin, pick_person) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(row.id, row.calendar_id, row.name, row.description, row.duration_min, row.price_cents, row.currency, row.color,
    row.location_type, row.location_text, row.hidden, row.sort_order, row.is_call_default, row.created_at, row.google_meet, row.round_robin, row.pick_person);
  await db.batch(row.is_call_default ? [clearCallDefault(db, calId), insert] : [insert]);
  if (row.round_robin) await syncTeamService(db, row, row.created_at);
  if (row.round_robin) await restartSharing(db, calId, row.created_at).run();
  return c.json(serviceJson(row), 201);
});

services.put("/order", async (c) => {
  const body = await parseBody(c, z.object({ ids: z.array(z.string()).max(500) }));
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const calId = c.var.calendar.id;
  const stmts = body.data.ids.map((id, i) =>
    db.prepare("UPDATE services SET sort_order = ? WHERE id = ? AND calendar_id = ?").bind(i, id, calId),
  );
  if (stmts.length) await db.batch(stmts);
  return c.body(null, 204);
});

services.patch("/:id", async (c) => {
  const db = c.env.DB;
  const calId = c.var.calendar.id;
  const current = await getService(db, calId, c.req.param("id"));
  if (!current) return notFound(c);
  if (current.team_service_id) return c.json({ error: "team_service" }, 409);
  const body = await parseBody(c, Patch);
  if (!body.ok) return body.response;
  const p = body.data;
  const next: ServiceRow = {
    ...current,
    ...(p.name !== undefined && { name: p.name }),
    ...(p.description !== undefined && { description: p.description }),
    ...(p.duration_min !== undefined && { duration_min: p.duration_min }),
    ...(p.price_cents !== undefined && { price_cents: p.price_cents }),
    ...(p.currency !== undefined && { currency: p.currency }),
    ...(p.color !== undefined && { color: p.color }),
    ...(p.location_type !== undefined && { location_type: p.location_type }),
    ...(p.location_text !== undefined && { location_text: p.location_text }),
    ...(p.hidden !== undefined && { hidden: p.hidden ? 1 : 0 }),
    ...(p.is_call_default !== undefined && { is_call_default: p.is_call_default ? 1 : 0 }),
    ...(p.google_meet !== undefined && { google_meet: p.google_meet ? 1 : 0 }),
    ...(p.round_robin !== undefined && { round_robin: p.round_robin && !c.var.calendar.team_calendar_id ? 1 : 0 }),
    ...(p.pick_person !== undefined && { pick_person: p.pick_person ? 1 : 0 }),
  };
  // Picking a person only means something on a round-robin service.
  if (!next.round_robin) next.pick_person = 0;
  const update = db.prepare(
    "UPDATE services SET name = ?, description = ?, duration_min = ?, price_cents = ?, currency = ?, color = ?, location_type = ?, location_text = ?, hidden = ?, is_call_default = ?, google_meet = ?, round_robin = ?, pick_person = ? WHERE id = ? AND calendar_id = ?",
  ).bind(next.name, next.description, next.duration_min, next.price_cents, next.currency, next.color,
    next.location_type, next.location_text, next.hidden, next.is_call_default, next.google_meet, next.round_robin, next.pick_person, next.id, calId);
  await db.batch(p.is_call_default ? [clearCallDefault(db, calId), update] : [update]);
  // A member's calendar has no copies to bring in line; a team's may, even with round robin off.
  if (!c.var.calendar.team_calendar_id) await syncTeamService(db, next, Date.now());
  // Round robin switched on or off for a service changes which bookings count: turns are counted from now.
  if (next.round_robin !== current.round_robin) await restartSharing(db, calId, Date.now()).run();
  return c.json(serviceJson(next));
});

services.delete("/:id", async (c) => {
  const db = c.env.DB;
  const current = await getService(db, c.var.calendar.id, c.req.param("id"));
  if (!current) return notFound(c);
  if (current.team_service_id) return c.json({ error: "team_service" }, 409);
  const now = Date.now();
  const res = await db.prepare(
    "UPDATE services SET deleted_at = ?, is_call_default = 0 WHERE id = ? AND calendar_id = ? AND deleted_at IS NULL",
  )
    .bind(now, current.id, c.var.calendar.id)
    .run();
  if (!res.meta.changes) return notFound(c);
  if (!c.var.calendar.team_calendar_id) await syncTeamService(db, { ...current, deleted_at: now }, now);
  return c.body(null, 204);
});
