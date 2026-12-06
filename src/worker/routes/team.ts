// Teams: the members of this calendar. Each member is a calendar of its own, opened with the X-Member header.
import { Hono } from "hono";
import { z } from "zod";
import { requireCalendar } from "../auth";
import { entitlements } from "../billing/entitlements";
import { newId } from "../lib/ids";
import { notFound, parseBody } from "../lib/http";
import { mergeNotifications, parseNotifications, parseRules } from "../settings";
import { maxMembers, syncMemberServices, teamMembers } from "../team/team";
import type { AppEnv, CalendarRow } from "../types";
import { slugTaken } from "./calendar";

export const team = new Hono<AppEnv>();
team.use("*", requireCalendar);
// A member's calendar has no team of its own.
team.use("*", async (c, next) => {
  if (c.var.calendar.team_calendar_id) return c.json({ error: "not_a_team" }, 409);
  await next();
});

const Name = z.string().trim().min(1).max(60);
const MemberEmail = z.union([z.literal(""), z.email().max(254)]);

/** Bookings still to come in one calendar, and when the next one is. */
async function upcomingIn(db: D1Database, calendarId: string, now: number) {
  const next = await db.prepare(
    "SELECT COUNT(*) AS n, MIN(start_at) AS first FROM appointments WHERE calendar_id = ? AND status IN ('booked', 'confirmed') AND end_at > ?",
  ).bind(calendarId, now).first<{ n: number; first: number | null }>();
  return { upcoming: next?.n ?? 0, next_booking: next?.first ? new Date(next.first).toISOString() : null };
}

async function memberJson(db: D1Database, m: CalendarRow, now: number) {
  const google = await db.prepare("SELECT status FROM google_connections WHERE calendar_id = ?").bind(m.id).first<{ status: string }>();
  return {
    id: m.id,
    name: m.member_name,
    email: parseNotifications(m.notifications).owner_email,
    slug: m.slug,
    time_zone: m.time_zone,
    paused: m.member_status === "paused",
    ...(await upcomingIn(db, m.id, now)),
    google: google?.status ?? "not_connected",
    last_assigned_at: m.last_assigned_at ? new Date(m.last_assigned_at).toISOString() : null,
  };
}


async function teamJson(c: { env: AppEnv["Bindings"] }, cal: CalendarRow) {
  const db = c.env.DB;
  const now = Date.now();
  const members = await teamMembers(db, cal.id);
  const ent = await entitlements(c.env, cal);
  return {
    owner_name: cal.member_name,
    owner_in_rotation: parseRules(cal.rules).round_robin_includes_owner,
    // The owner's own calendar, so the page accounts for every booking the rotation hands out.
    owner: await upcomingIn(db, cal.id, now),
    members: await Promise.all(members.map((m) => memberJson(db, m, now))),
    max_members: maxMembers(ent.plan),
    // Free plan, or a paused client: the team that exists keeps working, but no one new can be added.
    can_add: !ent.limited && !ent.paused,
    // On Pro, a bigger team needs White-label.
    more_on_white_label: ent.plan === "pro",
  };
}

team.get("/", async (c) => c.json(await teamJson(c, c.var.calendar)));

/** The owner's own name in the rotation, and whether the owner's calendar takes round-robin bookings at all. */
team.patch("/", async (c) => {
  const body = await parseBody(c, z.object({ owner_name: z.string().trim().max(60).optional(), owner_in_rotation: z.boolean().optional() }));
  if (!body.ok) return body.response;
  const cal = c.var.calendar;
  const rules = { ...parseRules(cal.rules), ...(body.data.owner_in_rotation !== undefined && { round_robin_includes_owner: body.data.owner_in_rotation }) };
  const next = { ...cal, member_name: body.data.owner_name ?? cal.member_name, rules: JSON.stringify(rules) };
  await c.env.DB.prepare("UPDATE calendars SET member_name = ?, rules = ? WHERE id = ?").bind(next.member_name, next.rules, cal.id).run();
  return c.json(await teamJson(c, next));
});

/** A free booking address for a member: "<team>-<name>", then "-2", "-3"… */
async function memberSlug(db: D1Database, teamSlug: string, name: string): Promise<string> {
  const part = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "member";
  const base = `${teamSlug}-${part}`.slice(0, 36).replace(/-+$/, "");
  for (let i = 1; i < 50; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    if (!(await slugTaken(db, slug))) return slug;
  }
  return `${teamSlug.slice(0, 20)}-${newId("m").slice(-12).toLowerCase()}`;
}

team.post("/members", async (c) => {
  const body = await parseBody(c, z.object({ name: Name, email: MemberEmail.default("") }));
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const cal = c.var.calendar;
  const ent = await entitlements(c.env, cal);
  if (ent.limited || ent.paused) return c.json({ error: "plan_required" }, 403);
  // The member starts as a copy of the team's calendar: same hours, rules, look and emails. Booking emails go to the member.
  const notifications = mergeNotifications(cal.notifications, { owner_email: body.data.email });
  if (!notifications.success) return c.json({ error: "invalid_input", issues: notifications.error.issues }, 400);
  const id = newId("cal");
  const now = Date.now();
  const slug = await memberSlug(db, cal.slug, body.data.name);
  let added: D1Result[];
  try {
    added = await db.batch([
      // The count and the insert are one statement, so two adds at once can't both slip under the limit.
      db.prepare(
        `INSERT INTO calendars (id, app_id, external_user_id, account_user_id, slug, time_zone, rules, branding, notifications, created_at,
                                team_calendar_id, member_name)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
         WHERE (SELECT COUNT(*) FROM calendars WHERE team_calendar_id = ?11 AND member_status != 'removed') < ?13`,
      ).bind(id, cal.app_id, `${cal.external_user_id}:${id}`, cal.account_user_id, slug, cal.time_zone, cal.rules, cal.branding,
        JSON.stringify(notifications.data), now, cal.id, body.data.name, maxMembers(ent.plan)),
      db.prepare("INSERT INTO weekly_hours (calendar_id, weekday, start_min, end_min) SELECT ?1, weekday, start_min, end_min FROM weekly_hours WHERE calendar_id = ?2 AND EXISTS (SELECT 1 FROM calendars WHERE id = ?1)").bind(id, cal.id),
      db.prepare("INSERT INTO weekly_breaks (calendar_id, weekday, start_min, end_min) SELECT ?1, weekday, start_min, end_min FROM weekly_breaks WHERE calendar_id = ?2 AND EXISTS (SELECT 1 FROM calendars WHERE id = ?1)").bind(id, cal.id),
    ]);
  } catch (err) {
    if (String(err).includes("UNIQUE")) return c.json({ error: "slug_taken" }, 409); // lost a race for the address: try again
    throw err;
  }
  if (!added[0].meta.changes) return c.json({ error: "member_limit" }, 409);
  await syncMemberServices(db, cal.id, id, now);
  const row = await db.prepare("SELECT * FROM calendars WHERE id = ?").bind(id).first<CalendarRow>();
  return c.json(await memberJson(db, row!, now), 201);
});

const ownMember = (db: D1Database, teamId: string, id: string) =>
  db.prepare("SELECT * FROM calendars WHERE id = ? AND team_calendar_id = ? AND member_status != 'removed'").bind(id, teamId).first<CalendarRow>();

team.patch("/members/:id", async (c) => {
  const db = c.env.DB;
  const m = await ownMember(db, c.var.calendar.id, c.req.param("id"));
  if (!m) return notFound(c);
  const body = await parseBody(c, z.object({ name: Name.optional(), email: MemberEmail.optional(), paused: z.boolean().optional() }));
  if (!body.ok) return body.response;
  const p = body.data;
  const notifications = p.email === undefined ? null : mergeNotifications(m.notifications, { owner_email: p.email });
  if (notifications && !notifications.success) return c.json({ error: "invalid_input", issues: notifications.error.issues }, 400);
  const next: CalendarRow = {
    ...m,
    member_name: p.name ?? m.member_name,
    member_status: p.paused === undefined ? m.member_status : p.paused ? "paused" : "active",
    notifications: notifications ? JSON.stringify(notifications.data) : m.notifications,
  };
  await db.prepare("UPDATE calendars SET member_name = ?, member_status = ?, notifications = ? WHERE id = ?")
    .bind(next.member_name, next.member_status, next.notifications, m.id).run();
  return c.json(await memberJson(db, next, Date.now()));
});

/** Leaves the team: no new bookings and no way in. The calendar and its bookings stay, so customers' links keep working. */
team.delete("/members/:id", async (c) => {
  const db = c.env.DB;
  const m = await ownMember(db, c.var.calendar.id, c.req.param("id"));
  if (!m) return notFound(c);
  const now = Date.now();
  const gone = "EXISTS (SELECT 1 FROM calendars WHERE id = ?1 AND member_status = 'removed')";
  // One batch: the check and the removal can't be split by a booking landing in between.
  const [removed] = await db.batch([
    // Their customers would be left with bookings nobody can see. Move or cancel those first.
    db.prepare(
      `UPDATE calendars SET member_status = 'removed' WHERE id = ?1
         AND NOT EXISTS (SELECT 1 FROM appointments WHERE calendar_id = ?1 AND status IN ('booked', 'confirmed') AND end_at > ?2)`,
    ).bind(m.id, now),
    // Nothing of theirs can be booked any more, and their Google Calendar is let go.
    db.prepare(`UPDATE services SET deleted_at = ?2 WHERE calendar_id = ?1 AND deleted_at IS NULL AND ${gone}`).bind(m.id, now),
    db.prepare(`DELETE FROM google_connections WHERE calendar_id = ?1 AND ${gone}`).bind(m.id),
    db.prepare(`DELETE FROM google_busy WHERE calendar_id = ?1 AND ${gone}`).bind(m.id),
    db.prepare(`UPDATE jobs SET done_at = ?2, result = 'skipped:disconnected' WHERE calendar_id = ?1 AND kind = 'google.push' AND done_at IS NULL AND ${gone}`).bind(m.id, now),
  ]);
  if (!removed.meta.changes) return c.json({ error: "has_upcoming" }, 409);
  return c.body(null, 204);
});
