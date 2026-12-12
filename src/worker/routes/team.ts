// Teams: the members of this calendar. Each member is a calendar of its own, opened with the X-Member header.
import { demoOn } from "../demo/demo";
import { Hono } from "hono";
import { z } from "zod";
import { HOSTED_APP, requireCalendar } from "../auth";
import { clientSignIn, inviteAllowed, prepareInvite, removeSignIn, signInJson } from "../accounts/client-users";
import { publicBase } from "../accounts/config";
import { clientInviteEmail } from "../accounts/email";
import { passwordsOn } from "../accounts/password";
import { normalizeEmail } from "../accounts/store";
import { emailFrom } from "../email/send";
import { entitlements } from "../billing/entitlements";
import { newId } from "../lib/ids";
import { notFound, parseBody } from "../lib/http";
import { mergeNotifications, parseBranding, parseNotifications, parseRules } from "../settings";
import { maxMembers, restartSharing, syncMemberServices, teamMembers } from "../team/team";
import type { AppEnv, CalendarRow } from "../types";
import { slugTaken } from "./calendar";

export const team = new Hono<AppEnv>();
team.use("*", requireCalendar);
// A member's calendar has no team of its own.
team.use("*", async (c, next) => {
  if (c.var.calendar.team_calendar_id) return c.json({ error: "not_a_team" }, 409);
  await next();
});

const Name = z.string().trim().min(1).max(60).transform((s) => s.replace(/\s+/g, " "));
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
    share: parseRules(m.rules).round_robin_share,
    ...(await upcomingIn(db, m.id, now)),
    google: google?.status ?? "not_connected",
    // The member's own sign-in to this calendar, if one was sent.
    signin: signInJson(await clientSignIn(db, m.id)),
    last_assigned_at: m.last_assigned_at ? new Date(m.last_assigned_at).toISOString() : null,
  };
}


/** Sign-ins are accounts, which only the hosted service has; the invite goes by email and sets a password. */
const canInvite = (env: AppEnv["Bindings"], cal: CalendarRow) =>
  cal.app_id === HOSTED_APP && passwordsOn(env) && !!emailFrom(env) && !!env.EMAIL;

async function teamJson(c: { env: AppEnv["Bindings"] }, cal: CalendarRow) {
  const db = c.env.DB;
  const now = Date.now();
  const members = await teamMembers(db, cal.id);
  const ent = await entitlements(c.env, cal);
  return {
    owner_name: cal.member_name,
    owner_in_rotation: parseRules(cal.rules).round_robin_includes_owner,
    owner_share: parseRules(cal.rules).round_robin_share,
    team_word: parseRules(cal.rules).team_word,
    // The owner's own calendar, so the page accounts for every booking the rotation hands out.
    owner: await upcomingIn(db, cal.id, now),
    members: await Promise.all(members.map((m) => memberJson(db, m, now))),
    max_members: maxMembers(ent.plan),
    // Team features are on. Off (Free or Pro, or a paused client): the people and their bookings are kept, the booking
    // page hands new bookings to this calendar only, and no one can be added or invited until the plan has teams again.
    team_on: ent.team,
    can_add: ent.team,
    // On Teams, a bigger team needs White-label.
    more_on_white_label: ent.plan === "teams",
    // Members can be given their own sign-in where accounts exist at all (the hosted service) and email can be sent.
    can_invite: demoOn(c.env) || canInvite(c.env, cal), // the demo shows the button; demoGuard refuses the invite
  };
}

team.get("/", async (c) => c.json(await teamJson(c, c.var.calendar)));

/** The owner's own name in the rotation, and whether the owner's calendar takes round-robin bookings at all. */
/** A person's share of round-robin bookings: half, normal or double. */
const Share = z.union([z.literal(0.5), z.literal(1), z.literal(2)]);

team.patch("/", async (c) => {
  const body = await parseBody(c, z.object({ owner_name: z.string().trim().max(60).optional(), owner_in_rotation: z.boolean().optional(), owner_share: Share.optional(), team_word: z.string().trim().max(30).optional() }));
  if (!body.ok) return body.response;
  const cal = c.var.calendar;
  const before = parseRules(cal.rules);
  const rules = {
    ...before,
    ...(body.data.owner_in_rotation !== undefined && { round_robin_includes_owner: body.data.owner_in_rotation }),
    ...(body.data.owner_share !== undefined && { round_robin_share: body.data.owner_share }),
    ...(body.data.team_word !== undefined && { team_word: body.data.team_word.replace(/\s+/g, " ") }),
  };
  // The owner joining or leaving the rotation, or a new share: turns are counted from now.
  if (rules.round_robin_includes_owner !== before.round_robin_includes_owner || rules.round_robin_share !== before.round_robin_share) rules.round_robin_since = Date.now();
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
  if (!ent.team) return c.json({ error: "plan_required" }, 403);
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
      // Its own share of bookings starts at normal, whatever the owner's is.
      ).bind(id, cal.app_id, `${cal.external_user_id}:${id}`, cal.account_user_id, slug, cal.time_zone,
        JSON.stringify({ ...parseRules(cal.rules), round_robin_share: 1, round_robin_since: 0 }), cal.branding,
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
  // Someone new in the line-up: turns are counted from now, so they aren't handed every booking to "catch up".
  await restartSharing(db, cal.id, now).run();
  const row = await db.prepare("SELECT * FROM calendars WHERE id = ?").bind(id).first<CalendarRow>();
  return c.json(await memberJson(db, row!, now), 201);
});

const ownMember = (db: D1Database, teamId: string, id: string) =>
  db.prepare("SELECT * FROM calendars WHERE id = ? AND team_calendar_id = ? AND member_status != 'removed'").bind(id, teamId).first<CalendarRow>();

team.patch("/members/:id", async (c) => {
  const db = c.env.DB;
  const m = await ownMember(db, c.var.calendar.id, c.req.param("id"));
  if (!m) return notFound(c);
  const body = await parseBody(c, z.object({ name: Name.optional(), email: MemberEmail.optional(), paused: z.boolean().optional(), share: Share.optional() }));
  if (!body.ok) return body.response;
  const p = body.data;
  const notifications = p.email === undefined ? null : mergeNotifications(m.notifications, { owner_email: p.email });
  if (notifications && !notifications.success) return c.json({ error: "invalid_input", issues: notifications.error.issues }, 400);
  const next: CalendarRow = {
    ...m,
    member_name: p.name ?? m.member_name,
    member_status: p.paused === undefined ? m.member_status : p.paused ? "paused" : "active",
    notifications: notifications ? JSON.stringify(notifications.data) : m.notifications,
    rules: p.share === undefined ? m.rules : JSON.stringify({ ...parseRules(m.rules), round_robin_share: p.share }),
  };
  const now = Date.now();
  await db.batch([
    // Only the share is written into the rules, so a save of the member's own booking rules at the same moment isn't undone.
    db.prepare("UPDATE calendars SET member_name = ?1, member_status = ?2, notifications = ?3, rules = CASE WHEN ?4 IS NULL THEN rules ELSE json_set(rules, '$.round_robin_share', ?4) END WHERE id = ?5")
      .bind(next.member_name, next.member_status, next.notifications, p.share ?? null, m.id),
    // Paused, resumed or a new share: turns are counted from now.
    ...(next.member_status !== m.member_status || (p.share !== undefined && p.share !== parseRules(m.rules).round_robin_share) ? [restartSharing(db, c.var.calendar.id, now)] : []),
  ]);
  return c.json(await memberJson(db, next, Date.now()));
});

/** Email the member a link to set a password: after that they sign in to their own calendar, and only that one. */
team.post("/members/:id/invite", async (c) => {
  const from = emailFrom(c.env);
  if (!canInvite(c.env, c.var.calendar) || !from) return c.json({ error: "not_available" }, 404);
  // A sign-in sent now would open nothing: the team is switched off.
  if (!(await entitlements(c.env, c.var.calendar)).team) return c.json({ error: "plan_required" }, 403);
  const body = await parseBody(c, z.object({ email: z.email().max(254) }));
  if (!body.ok) return body.response;
  const db = c.env.DB;
  const now = Date.now();
  // Counted first, refusals included, so the "already has an account" answer can't be probed for free.
  if (!(await inviteAllowed(db, c.var.userId, now))) return c.json({ error: "too_many_invites" }, 429);
  const m = await ownMember(db, c.var.calendar.id, c.req.param("id"));
  if (!m) return notFound(c);
  const result = await prepareInvite(db, m.id, normalizeEmail(body.data.email), now);
  if (!result.ok) return c.json({ error: result.error }, 409);
  // One email per person: their booking emails go where they sign in (they can change that on their own Notifications page).
  const sameAddress = mergeNotifications(m.notifications, { owner_email: result.user.email });
  if (sameAddress.success) await db.prepare("UPDATE calendars SET notifications = ? WHERE id = ?").bind(JSON.stringify(sameAddress.data), m.id).run();
  const brand = parseBranding(m.branding).business_name.replace(/\s+/g, " ").trim().slice(0, 80) || "Your booking calendar";
  // Always PUBLIC_URL, never the Host header; the token rides in the fragment, so it never reaches a server log.
  const mail = clientInviteEmail(from, result.user.email, `${publicBase(c.env)}/invite#t=${result.token}`, brand);
  c.executionCtx.waitUntil(c.env.EMAIL.send(mail).catch((err) => console.error(JSON.stringify({ event: "member_invite_email_failed", error: String(err).slice(0, 200) }))));
  return c.json({ signin: signInJson(result.user) });
});

/** Takes the member's sign-in away (they are signed out at once). They stay on the team. */
team.delete("/members/:id/sign-in", async (c) => {
  const m = await ownMember(c.env.DB, c.var.calendar.id, c.req.param("id"));
  if (!m) return notFound(c);
  await removeSignIn(c.env.DB, m.id, Date.now());
  return c.body(null, 204);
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
  // Their sign-in goes with them (it could open nothing now anyway).
  await removeSignIn(db, m.id, now);
  return c.body(null, 204);
});
