// Every minute from the cron: White-label grace emails and its end, the daily reconcile with Stripe, cleanup.
import { publicBase } from "../accounts/config";
import { enqueueEmail } from "../email/outbox";
import type { Bindings } from "../types";
import { billingOn } from "./config";
import type { Plan } from "./config";
import { isPaid } from "./entitlements";
import { homeCalendar } from "./store";
import { stripe } from "./stripe";
import { applySubscription, droppedToFree, syncSubscription, type StripeSub } from "./sync";

const DAY = 86_400_000;
const REMIND_BEFORE = 7 * DAY;
/** Once a day, from 10:00 UTC (about 2–3 AM in the US); a late or skipped cron tick still runs it that day. */
export const isReconcileMinute = (now: number) => new Date(now).getUTCHours() >= 10;

async function graceEmail(env: Bindings, userId: string, kind: "email.account.grace_start" | "email.account.grace_end", until: number, now: number) {
  const cal = await homeCalendar(env.DB, userId);
  if (!cal) return;
  await enqueueEmail(env.DB, cal.id, kind, { appointment_id: "", origin: publicBase(env), user_id: userId, until }, now).run();
}

export async function runBillingCron(env: Bindings, now: number): Promise<void> {
  if (!billingOn(env)) return;
  const db = env.DB;
  const { results } = await db.prepare("SELECT user_id, plan, status, grace_until, grace_checkin_sent, grace_reminder_sent FROM billing WHERE grace_until IS NOT NULL")
    .all<{ user_id: string; plan: Plan; status: string; grace_until: number; grace_checkin_sent: number; grace_reminder_sent: number }>();
  for (const g of results) {
    if (g.grace_until <= now) {
      // Grace is over (entitlements already say so); tidy the row, and if the account really ends up Free run the
      // drop-to-Free side effects on its own calendar. After White-label → Pro it stays Pro: nothing is dropped, and the
      // clients pause through entitlements. One batch: the side effects come first and only while grace_until is still
      // this value, so they run once.
      const still = "EXISTS (SELECT 1 FROM billing WHERE user_id = ? AND grace_until = ?)";
      const home = await homeCalendar(db, g.user_id);
      const free = !isPaid({ ...g, grace_until: null }, now);
      await db.batch([
        ...(free && home ? droppedToFree(db, [home], still, g.user_id, g.grace_until) : []),
        // The grace month kept the teams running too: their members' last 14 days start here (the account's own team
        // carries on if it is on Teams now; its clients' teams never do).
        db.prepare(
          `UPDATE billing SET grace_until = NULL, updated_at = ?1, white_label_ended_at = ?1,
             team_ended_at = CASE WHEN plan = 'teams' AND status IN ('trialing', 'active', 'past_due') THEN NULL ELSE ?1 END
           WHERE user_id = ?2 AND grace_until = ?3`,
        ).bind(now, g.user_id, g.grace_until),
      ]);
      continue;
    }
    // Each email is claimed by flipping its flag first, so overlapping cron runs send it once.
    if (!g.grace_checkin_sent) {
      const claim = await db.prepare("UPDATE billing SET grace_checkin_sent = 1 WHERE user_id = ? AND grace_checkin_sent = 0").bind(g.user_id).run();
      if (claim.meta.changes) await graceEmail(env, g.user_id, "email.account.grace_start", g.grace_until, now);
    }
    if (!g.grace_reminder_sent && g.grace_until - now <= REMIND_BEFORE) {
      const claim = await db.prepare("UPDATE billing SET grace_reminder_sent = 1 WHERE user_id = ? AND grace_reminder_sent = 0").bind(g.user_id).run();
      if (claim.meta.changes) await graceEmail(env, g.user_id, "email.account.grace_end", g.grace_until, now);
    }
  }

  const today = new Date(now).toISOString().slice(0, 10);
  // Claim today's reconcile in one statement, so overlapping cron runs do it once. The marker lives in stripe_events
  // (id 'reconcile:<date>'), which the cleanup below clears after 30 days.
  const claimed = isReconcileMinute(now) && (await db.prepare("INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, 'reconcile', ?)").bind(`reconcile:${today}`, now).run()).meta.changes;
  if (claimed) {
    // Skips subscriptions that ended for good (canceled is final in Stripe) once any grace is over.
    const rows = await db.prepare(
      `SELECT user_id, stripe_customer_id, stripe_subscription_id FROM billing
       WHERE (stripe_subscription_id IS NOT NULL OR stripe_customer_id IS NOT NULL)
         AND NOT (status IN ('canceled', 'incomplete_expired') AND COALESCE(grace_until, 0) <= ?)`,
    ).bind(now).all<{ user_id: string; stripe_customer_id: string | null; stripe_subscription_id: string | null }>();
    for (const s of rows.results) {
      try {
        if (s.stripe_subscription_id) {
          await syncSubscription(env, s.user_id, s.stripe_subscription_id, now);
        } else {
          // A customer with no subscription on our side: every webhook for it may have been missed. Take the newest.
          const { data } = await stripe<{ data: StripeSub[] }>(env, "GET", "/v1/subscriptions", { customer: s.stripe_customer_id, status: "all", limit: 5 });
          const newest = data.sort((a, b) => b.created - a.created)[0];
          if (newest) await applySubscription(env, s.user_id, newest, now);
        }
      } catch (err) {
        console.error(JSON.stringify({ event: "billing_reconcile_failed", user: s.user_id, error: String(err).slice(0, 200) }));
      }
    }
  }
  await db.prepare("DELETE FROM stripe_events WHERE received_at < ?").bind(now - 30 * DAY).run();
}
