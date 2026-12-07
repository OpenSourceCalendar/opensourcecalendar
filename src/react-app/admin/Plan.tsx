import { useEffect, useState } from "react";
import { adminApi, adminErrorText, type BillingInfo, type ClientList } from "./api";

const PLANS = [
  { id: "pro" as const, name: "Pro", month: 10, year: 100, items: ["One calendar, for one person", "Google Calendar sync", "Reminder emails", "No footer"] },
  { id: "teams" as const, name: "Teams", month: 20, year: 200, items: ["Up to 10 people, one price", "Round robin and pick a person", "A sign-in for each person", "Everything in Pro"] },
  { id: "white_label" as const, name: "White-label", month: 50, year: 500, items: ["Add up to 50 client businesses", "Your agency's brand only", "A team of up to 25 for each client", "Everything in Teams"] },
];
const NAME = { free: "Free", pro: "Pro", teams: "Teams", white_label: "White-label" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

export function Plan({ billing, reload, clients }: { billing: Extract<BillingInfo, { enabled: true }>; reload: () => void; clients: ClientList | null }) {
  const [interval, setInterval_] = useState<"month" | "year">("month");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const justPaid = new URLSearchParams(window.location.search).get("checkout") === "done";
  // Grace counts as paid, so a resubscribe from the grace month also waits for the webhook.
  const waiting = justPaid && (!billing.paid || !!billing.grace_until);
  const others = clients?.calendars.filter((c) => !c.home) ?? [];
  const pausedNames = others.filter((c) => c.paused).map((c) => c.business_name || c.slug);

  // Back from Stripe: the webhook usually lands within seconds; check every 3 s for up to a minute.
  useEffect(() => {
    if (!waiting) return;
    let n = 0;
    const t = window.setInterval(() => (++n > 20 ? window.clearInterval(t) : reload()), 3000);
    return () => window.clearInterval(t);
  }, [waiting, reload]);

  // Stripe pages open in this tab; the button stays busy until the browser leaves.
  async function go(action: () => Promise<{ url: string }>, key: string) {
    setBusy(key);
    setError("");
    try {
      window.location.href = (await action()).url;
    } catch (e) {
      setError(adminErrorText(e));
      setBusy(null);
    }
  }

  // A plan during grace (Pro after a White-label → Pro switch) is changed in the portal, e.g. back to White-label. Same
  // statuses as the server's checkout refusal, so there's always a working button.
  const liveInGrace = billing.has_customer && ["trialing", "active", "past_due", "unpaid", "incomplete", "paused"].includes(billing.status);

  // The Monthly/Yearly switch and the two plan cards, shown on Free and during the White-label grace month.
  const planCards = (
    <>
      <div>
        <div className="segmented" role="group" aria-label="Billing period">
          <button type="button" aria-pressed={interval === "month"} onClick={() => setInterval_("month")}>
            Monthly
          </button>
          <button type="button" aria-pressed={interval === "year"} onClick={() => setInterval_("year")}>
            Yearly (2 months free)
          </button>
        </div>
      </div>
      <div className="plan-cards">
        {PLANS.filter((p) => p.id !== "teams" || billing.teams_for_sale).map((p) => (
          <section className="card" key={p.id} aria-labelledby={`plan-${p.id}`}>
            <h2 className="card-title" id={`plan-${p.id}`}>
              {p.name}
            </h2>
            <p className="plan-price">
              ${interval === "month" ? p.month : p.year}
              <span className="muted small"> / {interval}</span>
            </p>
            <ul className="gc-benefits">
              {p.items.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
            <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => go(() => adminApi.checkout(p.id, interval), p.id)}>
              {busy === p.id ? "Opening…" : billing.trial_available ? `Start ${billing.trial_days}-day free trial` : "Subscribe"}
            </button>
          </section>
        ))}
      </div>
    </>
  );

  return (
    <>
      <header className="admin-band">
        <h1 className="admin-title">Plan</h1>
      </header>
      {waiting && (
        <p className="lede" role="status">
          You're all set. Your plan turns on in a moment…
        </p>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {!billing.grace_until && pausedNames.length > 0 && (
        <section className="card plan-now">
          <h2 className="card-title">Paused clients</h2>
          <p>{pausedNames.join(", ")}: online booking is off. Subscribe to White-label to turn it back on.</p>
        </section>
      )}
      {billing.grace_until ? (
        <>
          <section className="card plan-now">
            <h2 className="card-title">White-label has ended</h2>
            <p>Your clients' calendars keep running until {day(billing.grace_until)}. {liveInGrace ? "Switch back to White-label in Manage billing" : "Subscribe"} to keep everything on.</p>
            {others.length > 0 && <p className="muted small">Pausing then: {others.map((c) => c.business_name || c.slug).join(", ")}.</p>}
            {liveInGrace && (
              <button type="button" className="btn btn-secondary btn-auto" disabled={busy !== null} onClick={() => go(adminApi.billingPortal, "portal")}>
                {busy === "portal" ? "Opening…" : "Manage billing"}
              </button>
            )}
          </section>
          {/* Already on a plan (e.g. Pro): Checkout would refuse a second subscription, so offer only the portal. */}
          {!liveInGrace && planCards}
        </>
      ) : billing.paid ? (
        <section className="card plan-now">
          <h2 className="card-title">
            {NAME[billing.plan]}
            {billing.interval ? ` · ${billing.interval === "year" ? "Yearly" : "Monthly"}` : ""}
          </h2>
          {billing.status === "trialing" && billing.trial_end && (
            <p>
              {billing.cancel_at_period_end
                ? `Trial ends ${day(billing.trial_end)}. You won't be charged.`
                : `Free trial until ${day(billing.trial_end)}.`}
            </p>
          )}
          {(billing.status === "active" || billing.status === "past_due") && billing.current_period_end && (
            <p>
              {billing.cancel_at_period_end ? "Ends" : "Renews"} {day(billing.current_period_end)}.
            </p>
          )}
          {billing.plan === "pro" && billing.teams_for_sale && <p className="muted small">Need a team? Switch to Teams in Manage billing.</p>}
          {billing.plan === "white_label" && clients && (
            <p>
              Clients: {clients.count} of {clients.limit}
            </p>
          )}
          {billing.has_customer && (
            <button type="button" className="btn btn-secondary btn-auto" disabled={busy !== null} onClick={() => go(adminApi.billingPortal, "portal")}>
              {busy === "portal" ? "Opening…" : "Manage billing"}
            </button>
          )}
        </section>
      ) : (
        <>
          <section className="card plan-now">
            <h2 className="card-title">Free plan</h2>
            <p>
              Bookings this month: {billing.bookings_this_month} of {billing.monthly_limit} with emails.
            </p>
            <p className="muted small">Free includes email confirmations and the "Powered by" footer. Reminders and Google Calendar sync come with Pro.</p>
          </section>
          {planCards}
          {billing.has_customer && (
            <p>
              <button type="button" className="link muted" disabled={busy !== null} onClick={() => go(adminApi.billingPortal, "portal")}>
                {busy === "portal" ? "Opening…" : "Billing history"}
              </button>
            </p>
          )}
        </>
      )}
    </>
  );
}
