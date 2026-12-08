// Turns one queued job into a ready-to-send email (or a reason not to send it), and the real sender.

import { FULL_SELECT, getAppointmentFull, joinUrl, manageToken, requireSecret, type AppointmentFull } from "../booking/book";
import { buildIcs } from "../booking/ics";
import { locationText } from "../lib/location";
import { parseBranding, parseNotifications, parseRules } from "../settings";
import type { Bindings, CalendarRow } from "../types";
import { buildAccountEmail } from "../billing/emails";
import { entitlements } from "../billing/entitlements";
import { isClient } from "../billing/store";
import { calendarOverDailyCap } from "./limits";
import type { EmailKind, EmailPayload, OutgoingEmail, Sender } from "./outbox";
import { customerEmail, oneLine, ownerEmail, type CustomerKind, type EmailFacts, type OwnerKind } from "./templates";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The sending address, if email is set up on this install. */
export const emailFrom = (env: Bindings): string | null => {
  const from = env.EMAIL_FROM?.trim();
  return from && EMAIL_RE.test(from) ? from : null;
};
export const emailEnabled = (env: Bindings) => emailFrom(env) !== null;

/** The real sender. Kept tiny so everything around it can be tested without a mail service. */
export const sendWith = (env: Bindings): Sender => async (message) => {
  if (!env.EMAIL) throw Object.assign(new Error("no EMAIL binding"), { code: "E_VALIDATION_ERROR" });
  await env.EMAIL.send(message);
};

const SETTING: Partial<Record<EmailKind, "customer_confirmation" | "customer_change" | "customer_cancel" | "reminder" | "owner_new" | "owner_change" | "owner_cancel">> = {
  "email.customer.booked": "customer_confirmation",
  "email.customer.changed": "customer_change",
  "email.customer.cancelled": "customer_cancel",
  "email.customer.reminder": "reminder",
  "email.owner.new": "owner_new",
  "email.owner.changed": "owner_change",
  "email.owner.cancelled": "owner_cancel",
  "email.owner.reassigned": "owner_change",
};

/** Where links in emails point: PUBLIC_URL when set, else the origin the booking came from. */
function linkBase(env: Bindings, origin: string): string | null {
  const ok = (u: string | undefined) => !!u && /^(https:\/\/[^/\s]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/?$/.test(u);
  const base = ok(env.PUBLIC_URL) ? env.PUBLIC_URL! : ok(origin) ? origin : null;
  return base && base.replace(/\/+$/, "");
}

const toBase64 = (text: string) => {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
};

/** Whether the customer hears about a booking event; when not, why. `no_change` is the routes' own: nothing changed, nothing queued. */
export type Notice = { notified: true } | { notified: false; because: "emails_off" | "limit" | "past" | "no_email" | "too_many" | "no_change" };
export const NO_CHANGE: Notice = { notified: false, because: "no_change" };
type CustomerEmailKind = "email.customer.booked" | "email.customer.changed" | "email.customer.cancelled" | "email.customer.reminder";

/**
 * buildEmail's own checks for a customer email, in its order, as one decision: the routes ask it as they queue (so an
 * MCP reply says what the send will do) and buildEmail asks it as it sends, so the two can't disagree.
 * `cal`: the calendar the booking is in. `appt`: read after markIfOverLimit. `toCustomer`: what the route passed to
 * emailsFor (true at send time: the job exists). The daily cap and the Meet link only delay an email, so they aren't here.
 */
export function customerNotice(
  env: Bindings, cal: Pick<CalendarRow, "notifications">, kind: CustomerEmailKind,
  appt: { status: string; start_at: number; end_at: number; contact_email: string | null; emails_off?: number }, toCustomer: boolean, now: number,
): Notice {
  if (!emailEnabled(env) || !parseNotifications(cal.notifications)[SETTING[kind]!]) return { notified: false, because: "emails_off" };
  // Free plan over its monthly limit: marked once per booking (billing/limit.ts), and it sticks for every later email.
  if (appt.emails_off) return { notified: false, because: "limit" };
  // Nothing to tell a customer about an appointment that's over (e.g. the owner tidying up yesterday); a reminder, once it has started.
  if ((kind === "email.customer.reminder" ? appt.start_at : appt.end_at) <= now) return { notified: false, because: "past" };
  if (!appt.contact_email) return { notified: false, because: "no_email" };
  if (!toCustomer) return { notified: false, because: "too_many" };
  return { notified: true };
}
/** buildEmail's words for the same reasons (kept as they were: they are what the jobs table records). */
const SKIP = { emails_off: "turned_off", limit: "free_limit", past: "past", no_email: "no_address", too_many: "too_many", no_change: "no_change" } as const;

/** The notice for a route's answer, only when the call came from the MCP: the booking page and the admin screens read the same answer unchanged. */
export const forMcp = (env: Bindings, notice: Notice) => (env.MCP_SOURCE ? notice : {});

/** A message to send, a reason not to send it, or a reason to try again later (`retryMs`: how much later; an hour if left out). */
export type Built = { message: OutgoingEmail } | { skip: string } | { wait: string; retryMs?: number };

/** How long an email waits for Google to make the Meet link before it goes out without one. */
const MEET_WAIT_MS = 10 * 60_000;

/** The email for one queued job, or why there's nothing to send. Everything is read fresh, at send time. */
export async function buildEmail(env: Bindings, calendarId: string, kind: EmailKind, payload: EmailPayload, now: number): Promise<Built> {
  const from = emailFrom(env);
  if (!from) return { skip: "not_configured" };
  const db = env.DB;
  if (kind.startsWith("email.account.")) {
    // Account emails count toward the calendar's daily cap like every other email.
    if (await calendarOverDailyCap(db, calendarId, now)) return { wait: "daily_cap" };
    const tz = (await db.prepare("SELECT time_zone FROM calendars WHERE id = ?").bind(calendarId).first<{ time_zone: string }>())?.time_zone ?? "UTC";
    return buildAccountEmail(env, from, kind, payload, tz);
  }
  if (!(kind in SETTING)) return { skip: "unknown_kind" };
  const cal = await db.prepare("SELECT * FROM calendars WHERE id = ?").bind(calendarId).first<CalendarRow>();
  if (!cal) return { skip: "no_calendar" };
  const notifications = parseNotifications(cal.notifications);
  const forOwner = kind.startsWith("email.owner.");
  // (A customer's switch is checked in customerNotice, below.)
  if (forOwner && !notifications[SETTING[kind]!]) return { skip: "turned_off" };
  // "Given to someone else" is about a booking that has left this calendar: found wherever on the same team it is now.
  const gone = kind === "email.owner.reassigned";
  const appt = gone
    ? await db.prepare(
        `${FULL_SELECT} WHERE a.id = ?1 AND a.calendar_id != ?2 AND a.calendar_id IN
           (SELECT id FROM calendars WHERE id = ?3 OR team_calendar_id = ?3)`,
      ).bind(payload.appointment_id, cal.id, cal.team_calendar_id ?? cal.id).first<AppointmentFull>()
    : await getAppointmentFull(db, cal.id, payload.appointment_id);
  if (!appt) return { skip: "no_appointment" };
  if (!forOwner) {
    const notice = customerNotice(env, cal, kind as CustomerEmailKind, appt, true, now);
    if (!notice.notified) return { skip: SKIP[notice.because] };
  }
  // Free plan over its monthly limit: this booking never sends email (checked here, at send time, for every kind).
  if (forOwner && (appt as { emails_off?: number }).emails_off) return { skip: "free_limit" };
  const ent = await entitlements(env, cal, now);
  if (kind === "email.customer.reminder" && !ent.reminders) return { skip: "plan" };

  const cancelled = appt.status === "cancelled";
  const active = appt.status === "booked" || appt.status === "confirmed";
  // A cancellation notice needs a cancelled appointment; everything else needs a live one that hasn't happened yet.
  if (kind.endsWith(".cancelled") ? !cancelled : !active) return { skip: "cancelled" };
  if (kind === "email.customer.reminder" && payload.start !== appt.start_at) return { skip: "moved" };
  // The owner hears about a cancellation even after the appointment's time.
  if (forOwner && appt.end_at <= now && !kind.endsWith(".cancelled")) return { skip: "past" };

  let ownerAddress = notifications.owner_email;
  // (Not for "given to someone else": the team's address is the owner, who did the giving.)
  if (forOwner && !gone && !ownerAddress && cal.team_calendar_id) {
    // A team member with no address of their own: the team's address is told, so a booking is never silent.
    const team = await db.prepare("SELECT notifications FROM calendars WHERE id = ?").bind(cal.team_calendar_id).first<{ notifications: string }>();
    ownerAddress = team ? parseNotifications(team.notifications).owner_email : "";
  }
  const to = forOwner ? ownerAddress : appt.contact_email;
  if (!to) return { skip: "no_address" };
  // The Meet link comes from the Google push. While that push is still waiting, hold the email for a minute (ten at most).
  const meetUrl = cancelled ? null : joinUrl(appt);
  if (!gone && !cancelled && appt.wants_meet && !meetUrl && now - (payload.due ?? now) < MEET_WAIT_MS) {
    const pushing = await db.prepare(
      `SELECT 1 FROM jobs WHERE calendar_id = ? AND kind = 'google.push' AND done_at IS NULL
         AND json_extract(payload, '$.appointment_id') = ? AND json_extract(payload, '$.remove_from') IS NULL LIMIT 1`,
    ).bind(cal.id, appt.id).first();
    if (pushing) return { wait: "meet_link", retryMs: 60_000 };
  }
  const base = linkBase(env, payload.origin);
  if (!base) return { skip: "no_origin" };
  if (await calendarOverDailyCap(db, cal.id, now)) {
    console.warn(JSON.stringify({ event: "email_daily_cap", calendar: cal.id }));
    return { wait: "daily_cap" };
  }

  const branding = parseBranding(cal.branding);
  const service = await db.prepare("SELECT location_type, location_text FROM services WHERE id = ?")
    .bind(appt.service_id)
    .first<{ location_type: string; location_text: string }>();
  const manageUrl = cancelled ? null : `${base}/m/${await manageToken(requireSecret(env.MANAGE_SECRET), appt.id)}`;
  const facts: EmailFacts = {
    businessName: branding.business_name,
    businessPhone: branding.phone,
    brandColor: branding.color,
    serviceName: appt.service_name,
    start: appt.start_at,
    end: appt.end_at,
    timeZone: forOwner ? cal.time_zone : (appt.customer_time_zone ?? cal.time_zone),
    manageUrl,
    bookUrl: `${base}/book/${cal.slug}`,
    scheduleUrl: isClient(cal) ? null : `${base}/admin/schedule`,
    locationText: locationText(service, forOwner),
    joinUrl: meetUrl,
    // The owner's own copy doesn't need telling who it's with.
    withName: forOwner && !gone ? "" : appt.member_name,
    confirmationMessage: notifications.confirmation_message,
    poweredBy: (parseRules(cal.rules).powered_by || ent.footerForced) && !ent.footerHidden,
    cancelReason: appt.cancel_reason,
    customer: { name: `${appt.contact_first_name} ${appt.contact_last_name}`.trim(), phone: appt.contact_phone, email: appt.contact_email },
    note: appt.note,
  };
  const body = forOwner
    ? ownerEmail(kind.slice("email.owner.".length) as OwnerKind, facts)
    : customerEmail(kind.slice("email.customer.".length) as CustomerKind, facts);

  const message: OutgoingEmail = {
    to,
    from: { email: from, name: oneLine(branding.business_name, 80) || "Open Source Calendar" },
    ...body,
    headers: { "Auto-Submitted": "auto-generated" },
  };
  // Replies reach the other side: the customer's go to the owner, the owner's go to the customer.
  // (A booking that has left this calendar: no reply goes to its customer.)
  const replyTo = gone ? null : forOwner ? appt.contact_email : notifications.owner_email;
  if (replyTo) message.replyTo = replyTo;
  // The calendar file goes to the customer. Same UID each time and a rising SEQUENCE, so their calendar updates the one event.
  if (!forOwner && kind !== "email.customer.reminder") {
    const ics = buildIcs({
      id: appt.id,
      sequence: appt.ics_sequence,
      start: appt.start_at,
      end: appt.end_at,
      title: `${appt.service_name}${branding.business_name ? ` with ${oneLine(branding.business_name, 80)}` : ""}`,
      description: [meetUrl ? `Join with Google Meet: ${meetUrl}` : "", manageUrl ? `Change or cancel: ${manageUrl}` : ""].filter(Boolean).join("\n"),
      location: meetUrl ?? locationText(service),
      cancelled,
      now,
    });
    message.attachments = [{ filename: "appointment.ics", content: toBase64(ics), type: "text/calendar", disposition: "attachment" }];
  }
  return { message };
}
