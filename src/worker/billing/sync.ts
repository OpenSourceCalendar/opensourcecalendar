// Turns Stripe's current view of a subscription into our billing row. Called by the webhook and the daily
// reconcile; always with a subscription fetched from Stripe, never an event's copy (events can arrive out of order).
import type { Bindings, CalendarRow } from "../types";
import { planForPrice } from "./config";
import { sendOperatorEmail } from "./emails";
import { isPaid, LIVE_STATUSES, teamOn, whiteLabelOn } from "./entitlements";
import { stripe } from "./stripe";
import { accountCalendars, ensureBillingRow, getBilling, isClient } from "./store";
import { googlePushMany } from "../google/push";

export const GRACE_MS = 30 * 86_400_000;

export type StripeSub = {
  id: string; customer: string; status: string; cancel_at_period_end: boolean; cancel_at: number | null; trial_end: number | null; created: number;
  metadata?: Record<string, string>;
  items: { data: { price: { id: string }; current_period_end: number }[] };
};

export async function syncSubscription(env: Bindings, userId: string, subscriptionId: string, now: number): Promise<void> {
  const sub = await stripe<StripeSub>(env, "GET", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
  await applySubscription(env, userId, sub, now);
}

async function hadRealPayment(env: Bindings, subscriptionId: string): Promise<boolean> {
  const { data } = await stripe<{ data: { amount_paid: number }[] }>(env, "GET", "/v1/invoices", { subscription: subscriptionId, status: "paid", limit: 10 });
  return data.some((i) => i.amount_paid > 0);
}

/**
 * Drop-to-Free side effects, as statements for the caller's batch (so they commit with the billing change or not at
 * all). Busy times from Google would go stale while sync is paused, so they're removed, and busy_hash is cleared so
 * the first sync after an upgrade rewrites them (syncBusy skips the write when the hash is unchanged). `onlyIf` is an
 * extra SQL condition (with its bind values) checked when the batch runs.
 */
export function droppedToFree(db: D1Database, cals: Pick<CalendarRow, "id">[], onlyIf = "1", ...binds: unknown[]): D1PreparedStatement[] {
  return cals.flatMap((c) => [
    db.prepare(`DELETE FROM google_busy WHERE calendar_id = ? AND ${onlyIf}`).bind(c.id, ...binds),
    db.prepare(`UPDATE google_connections SET busy_hash = NULL WHERE calendar_id = ? AND ${onlyIf}`).bind(c.id, ...binds),
  ]);
}

/**
 * Free → paid: bookings made while Google was paused are pushed now (push jobs were closed as skipped:plan), and
 * events already in Google are brought up to date (cancellations and deletions made while Free).
 */
const becamePaid = (db: D1Database, cals: Pick<CalendarRow, "id">[], now: number): D1PreparedStatement[] =>
  cals.flatMap((c) => [googlePushMany(db, c.id, now, { inGoogle: true }), googlePushMany(db, c.id, now, { upcoming: true })]);

export async function applySubscription(env: Bindings, userId: string, sub: StripeSub, now: number): Promise<void> {
  const db = env.DB;
  await ensureBillingRow(db, userId, now);
  let prev = (await getBilling(db, userId))!;
  // A subscription from a different Stripe customer is never attached (the customer link is ours; metadata is not proof).
  if (prev.stripe_customer_id && prev.stripe_customer_id !== sub.customer) {
    console.error(JSON.stringify({ event: "billing_customer_mismatch", subscription: sub.id }));
    return;
  }
  const incomingLive = LIVE_STATUSES.has(sub.status);
  let graceGiven = false;
  if (prev.stripe_subscription_id && prev.stripe_subscription_id !== sub.id && (LIVE_STATUSES.has(prev.status) || !incomingLive)) {
    // Our copy may be stale (events arrive in any order): ask Stripe about the stored subscription first.
    const stored = await stripe<StripeSub>(env, "GET", `/v1/subscriptions/${encodeURIComponent(prev.stripe_subscription_id)}`);
    if (LIVE_STATUSES.has(prev.status)) {
      if (LIVE_STATUSES.has(stored.status)) {
        if (incomingLive) {
          // Two genuinely live subscriptions (two checkouts at once). Keep the stored one; a person refunds the other.
          await sendOperatorEmail(env, "Duplicate subscription", `Account ${userId} has a second live subscription ${sub.id} (kept ${prev.stripe_subscription_id}). Cancel and refund it in the Stripe Dashboard.`);
        }
        return; // an event for an older or extra subscription never overwrites the live one
      }
      await applySubscription(env, userId, stored, now); // record that the stored one ended, then carry on with this one
      const after = (await getBilling(db, userId))!;
      graceGiven = after.grace_subscription_id !== prev.grace_subscription_id; // one grace per event at most
      prev = after;
    }
    // A late event for an older subscription that has also ended never overwrites the newer one.
    if (!incomingLive && sub.created < stored.created) return;
  }

  const item = sub.items.data[0];
  const priced = item ? planForPrice(env, item.price.id) : null;
  if (!priced) console.error(JSON.stringify({ event: "billing_unknown_price", subscription: sub.id }));
  // An unknown price (say, one retired since) keeps the plan we had; status and dates are still saved, so a cancelled
  // subscription ends paid access. On Free that means staying Free.
  const plan = priced?.plan ?? prev.plan;
  const interval = priced ? priced.interval : prev.interval;
  const wasPaid = isPaid(prev, now);
  let graceUntil = prev.grace_until;
  let graceSub = prev.grace_subscription_id;
  let checkin = prev.grace_checkin_sent;
  let reminder = prev.grace_reminder_sent;
  // White-label switched to Pro or Teams on the subscription that was live White-label: the same grace month as
  // cancelling, so the clients keep running for 30 days. (Not for a new subscription after White-label ended.)
  const whiteLabelToPro = incomingLive && (plan === "pro" || plan === "teams") && prev.plan === "white_label"
    && prev.stripe_subscription_id === sub.id && LIVE_STATUSES.has(prev.status);
  if (incomingLive && plan === "white_label") {
    // Only a live White-label ends a grace month; a Pro renewal, update or reconcile during one must not.
    graceUntil = null;
    checkin = 0;
    reminder = 0;
  } else if (
    !graceGiven && graceSub !== sub.id
    && ((sub.status === "canceled" && plan === "white_label") || whiteLabelToPro)
    && (await hadRealPayment(env, sub.id))
  ) {
    // One grace per subscription (WL → Pro → WL → Pro gets one), and only after a real payment (not a trial).
    graceUntil = now + GRACE_MS;
    graceSub = sub.id;
    checkin = 0;
    reminder = 0;
  }

  const next = { plan, status: sub.status, grace_until: graceUntil };
  const nowPaid = isPaid(next, now);
  // Team features stopping starts the 14 days team members can still sign in; back on clears it.
  const teamEndedAt = teamOn(next, now) ? null : teamOn(prev, now) ? now : prev.team_ended_at;
  // The same for the clients' teams, which only White-label keeps on.
  const whiteLabelEndedAt = whiteLabelOn(next, now) ? null : whiteLabelOn(prev, now) ? now : prev.white_label_ended_at;
  const cals = wasPaid !== nowPaid ? await accountCalendars(db, userId) : [];
  // Team members' calendars follow their team's: the account's own team loses busy sync with it, and every team is pushed again.
  const members = cals.length
    ? (await db.prepare("SELECT id, team_calendar_id FROM calendars WHERE account_user_id = ? AND team_calendar_id IS NOT NULL AND member_status != 'removed'")
        .bind(userId).all<{ id: string; team_calendar_id: string }>()).results
    : [];
  const own = cals.filter((cal) => !isClient(cal));
  const ownTeam = [...own, ...members.filter((m) => own.some((cal) => cal.id === m.team_calendar_id))];
  // One batch (D1 runs it as a transaction): the plan change and its side effects land together, or a retry redoes both.
  await db.batch([
    db.prepare(
      `UPDATE billing SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = ?, interval = ?, status = ?, current_period_end = ?,
         cancel_at_period_end = ?, trial_used = MAX(trial_used, ?), trial_end = ?, grace_until = ?, grace_subscription_id = ?,
         grace_checkin_sent = ?, grace_reminder_sent = ?, team_ended_at = ?, white_label_ended_at = ?, updated_at = ? WHERE user_id = ?`,
    ).bind(
      sub.customer, sub.id, plan, interval, sub.status, item ? item.current_period_end * 1000 : prev.current_period_end,
      // The portal cancels by setting cancel_at (to the period end) and leaves cancel_at_period_end false.
      sub.cancel_at_period_end || sub.cancel_at ? 1 : 0, sub.trial_end ? 1 : 0, sub.trial_end ? sub.trial_end * 1000 : null,
      graceUntil, graceSub, checkin, reminder, teamEndedAt, whiteLabelEndedAt, now, userId,
    ),
    // The account's own calendar only: paused clients lose busy sync through entitlements, and the sync loop clears them.
    ...(wasPaid && !nowPaid ? droppedToFree(db, ownTeam) : []),
    ...(!wasPaid && nowPaid ? becamePaid(db, [...cals, ...members], now) : []),
  ]);
}
