// Teams: the members of a team's calendar, and the hidden copy of each round-robin service that every member's
// calendar holds. A booking always lives in one calendar and uses a service of that calendar, so everything built
// for one calendar (hours, Google, emails, the manage link) works for a member without knowing about teams.
import type { Plan } from "../billing/config";
import { parseRules } from "../settings";
import type { CalendarRow } from "../types";

/**
 * Most members one team may have. The hosted Teams plan includes 10; White-label, and a copy you host yourself, 25
 * (every member is read once for each month the booking page shows, so it isn't unlimited). Pro and Free are one
 * person: whether anyone can be added at all is `team` in the entitlements, not this number.
 */
export const TEAMS_MEMBERS = 10;
export const MAX_MEMBERS = 25;
export const maxMembers = (plan: Plan | null) => (plan === "white_label" || plan === null ? MAX_MEMBERS : TEAMS_MEMBERS);

export type TeamService = {
  id: string; calendar_id: string; name: string; description: string; duration_min: number; price_cents: number | null;
  currency: string; color: string; location_type: string; location_text: string; google_meet: number;
  hidden: number; round_robin: number; team_service_id: string | null; deleted_at: number | null;
};

/** Members that haven't left the team, oldest first. */
export async function teamMembers(db: D1Database, teamCalendarId: string): Promise<CalendarRow[]> {
  return (await db.prepare("SELECT * FROM calendars WHERE team_calendar_id = ? AND member_status != 'removed' ORDER BY created_at, id")
    .bind(teamCalendarId).all<CalendarRow>()).results;
}

/** The statements that make one member's copy of a round-robin service match it (or retire the copy). */
function copyStatements(db: D1Database, service: TeamService, memberCalendarId: string, now: number): D1PreparedStatement[] {
  // Round robin switched off keeps the copy (it is hidden, and nothing offers it): bookings already made with a
  // member can still be moved by their customers. Only deleting the team's service retires it, as for any service.
  if (service.deleted_at) {
    return [db.prepare("UPDATE services SET deleted_at = ? WHERE team_service_id = ? AND calendar_id = ? AND deleted_at IS NULL").bind(now, service.id, memberCalendarId)];
  }
  const values = [service.name, service.description, service.duration_min, service.price_cents, service.currency, service.color,
    service.location_type, service.location_text, service.google_meet];
  // A retired copy comes back rather than a second one being made: its old bookings keep pointing at it.
  const update = db.prepare(
      `UPDATE services SET name = ?, description = ?, duration_min = ?, price_cents = ?, currency = ?, color = ?, location_type = ?,
         location_text = ?, google_meet = ?, deleted_at = NULL WHERE team_service_id = ? AND calendar_id = ?`,
    ).bind(...values, service.id, memberCalendarId);
  // A copy is only made for a round-robin service; one that exists follows its service whether round robin is on or off.
  if (!service.round_robin) return [update];
  return [
    update,
    db.prepare(
      `INSERT INTO services (id, calendar_id, name, description, duration_min, price_cents, currency, color, location_type, location_text,
                             google_meet, hidden, sort_order, is_call_default, created_at, team_service_id)
       SELECT 'svc_' || lower(hex(randomblob(12))), ?11, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, 0, 0, ?12, ?10
       WHERE NOT EXISTS (SELECT 1 FROM services WHERE team_service_id = ?10 AND calendar_id = ?11)`,
    ).bind(...values, service.id, memberCalendarId, now),
  ];
}

/** After a service on a team's calendar was saved or deleted: bring every member's copy in line. */
export async function syncTeamService(db: D1Database, service: TeamService, now: number): Promise<void> {
  const members = await teamMembers(db, service.calendar_id);
  const statements = members.flatMap((m) => copyStatements(db, service, m.id, now));
  if (statements.length) await db.batch(statements);
}

/** After a member joined: give its calendar a copy of each of the team's round-robin services. */
export async function syncMemberServices(db: D1Database, teamCalendarId: string, memberCalendarId: string, now: number): Promise<void> {
  const { results } = await db.prepare("SELECT * FROM services WHERE calendar_id = ? AND round_robin = 1 AND deleted_at IS NULL")
    .bind(teamCalendarId).all<TeamService>();
  const statements = results.flatMap((s) => copyStatements(db, s, memberCalendarId, now));
  if (statements.length) await db.batch(statements);
}

/** The team's look is its members' look: customers see one business whoever they are booked with. */
export const syncMemberBranding = (db: D1Database, teamCalendarId: string) =>
  db.prepare("UPDATE calendars SET branding = (SELECT branding FROM calendars WHERE id = ?1) WHERE team_calendar_id = ?1").bind(teamCalendarId);

export type Host = { cal: CalendarRow; service: TeamService };

/** How far back "recent bookings" looks when round-robin turns are shared out. */
export const SHARE_WINDOW_MS = 30 * 86400_000;

/** The line-up changed: sharing out starts counting from now (see `round_robin_since`). A statement, for a batch. */
export const restartSharing = (db: D1Database, teamCalendarId: string, now: number) =>
  db.prepare("UPDATE calendars SET rules = json_set(rules, '$.round_robin_since', ?) WHERE id = ? AND team_calendar_id IS NULL").bind(now, teamCalendarId);

/**
 * Who can take a booking of this round-robin service: the active members (each with its own copy of the service) and,
 * unless the owner opted out, the team's own calendar. With `inOrder`, next in line first: whoever has had the fewest
 * round-robin bookings for their share (half, normal, double) in the last 30 days, or since the line-up last changed
 * if that is later; between equals, whoever has waited longest. A booking counts for the person who holds it now
 * (picked, handed over or assigned), not if cancelled. Without `inOrder` (open days and times, lists of people) the
 * order means nothing and nothing is counted. With team features off (`teamOn` false: the account isn't on a plan
 * with teams) every booking goes to the team's own calendar, whether or not the owner is in the rotation.
 */
export async function hostsFor(db: D1Database, team: CalendarRow, service: TeamService, inOrder = false, teamOn = true): Promise<Host[]> {
  if (!teamOn) return [{ cal: team, service }];
  const hosts: Host[] = parseRules(team.rules).round_robin_includes_owner ? [{ cal: team, service }] : [];
  const [members, copies] = await Promise.all([
    teamMembers(db, team.id),
    db.prepare("SELECT * FROM services WHERE team_service_id = ? AND deleted_at IS NULL").bind(service.id).all<TeamService>(),
  ]);
  for (const cal of members) {
    const copy = copies.results.find((s) => s.calendar_id === cal.id);
    if (cal.member_status === "active" && copy) hosts.push({ cal, service: copy });
  }
  if (!inOrder || hosts.length < 2) return hosts;
  // Bookings of services that are round robin now, whoever's calendar they are in (a member's are of its copy).
  const { results } = await db.prepare(
    `SELECT a.calendar_id, COUNT(*) AS n FROM appointments a JOIN services s ON s.id = a.service_id
     WHERE a.calendar_id IN (${hosts.map((_, i) => `?${i + 2}`).join(", ")}) AND a.created_at > ?1 AND a.status != 'cancelled'
       AND (s.round_robin = 1 OR EXISTS (SELECT 1 FROM services t WHERE t.id = s.team_service_id AND t.round_robin = 1))
     GROUP BY a.calendar_id`,
  ).bind(Math.max(Date.now() - SHARE_WINDOW_MS, parseRules(team.rules).round_robin_since), ...hosts.map((h) => h.cal.id)).all<{ calendar_id: string; n: number }>();
  const recent = new Map(results.map((r) => [r.calendar_id, r.n]));
  const load = (h: Host) => (recent.get(h.cal.id) ?? 0) / parseRules(h.cal.rules).round_robin_share;
  // Then never assigned first; ties keep the order above (owner, then members oldest first).
  return hosts.map((h, i) => ({ h, i, load: load(h) }))
    .sort((a, b) => a.load - b.load || (a.h.cal.last_assigned_at ?? 0) - (b.h.cal.last_assigned_at ?? 0) || a.i - b.i).map((x) => x.h);
}
