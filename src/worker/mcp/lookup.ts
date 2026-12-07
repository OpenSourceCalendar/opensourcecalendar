// find_bookings: a business's own agent looks up a caller's upcoming bookings by the phone number or email they
// give. An exact match (never a search), upcoming and active only, at most five. Whoever knows a customer's number
// can therefore hear, move and cancel that booking through the agent, as they could by calling a receptionist.
import { normalizeEmail, normalizePhone } from "../routes/customers";

export const MAX_FOUND = 5;

export type Found = {
  id: string; start_at: number; end_at: number; service_name: string; member_name: string;
  contact_first_name: string; contact_last_name: string; contact_phone: string | null; contact_email: string | null;
};

/**
 * `calendars` = the door's calendar and its team members. Phones are stored on a booking as typed, so candidates are
 * found by the last four digits and then compared digit for digit. That pattern is loose (any number with those four
 * digits in order), and the exact match comes after the LIMIT, so the LIMIT is high: at 200 a busy business's real
 * match could be cut off and the caller told "no bookings".
 */
export async function findBookings(db: D1Database, calendars: string[], who: { phone?: string; email?: string }, now: number): Promise<Found[]> {
  const phone = who.phone ? normalizePhone(who.phone) : null;
  const email = who.email ? normalizeEmail(who.email) : null;
  if (!phone && !email) return [];
  const marks = calendars.map((_, i) => `?${i + 4}`).join(", ");
  const { results } = await db.prepare(
    `SELECT a.id, a.start_at, a.end_at, s.name AS service_name,
            (SELECT k.member_name FROM calendars k WHERE k.id = a.calendar_id) AS member_name,
            a.contact_first_name, a.contact_last_name, a.contact_phone, a.contact_email
     FROM appointments a JOIN services s ON s.id = a.service_id
     WHERE a.calendar_id IN (${marks}) AND a.status IN ('booked', 'confirmed') AND a.end_at > ?1
       AND ((?2 IS NOT NULL AND a.contact_email = ?2) OR (?3 IS NOT NULL AND a.contact_phone LIKE ?3))
     ORDER BY a.start_at LIMIT 2000`,
  ).bind(now, email, phone ? `%${phone.slice(-4, -3)}%${phone.slice(-3, -2)}%${phone.slice(-2, -1)}%${phone.slice(-1)}%` : null, ...calendars).all<Found>();
  return results
    .filter((r) => (email !== null && r.contact_email === email) || (phone !== null && r.contact_phone !== null && normalizePhone(r.contact_phone) === phone))
    .slice(0, MAX_FOUND);
}
