import { Hono } from "hono";
import { accountInfo, adminLogin, createAdminSession, requireApp, requireSession, setup } from "./auth";
import { appointments } from "./routes/appointments";
import { availability } from "./routes/availability";
import { customers } from "./routes/customers";
import { dashboard } from "./routes/dashboard";
import { images } from "./routes/images";
import { publicRoutes } from "./routes/public";
import { reminders } from "./routes/reminders";
import { calendar } from "./routes/calendar";
import { accounts } from "./routes/accounts";
import { slots } from "./routes/slots";
import { services } from "./routes/services";
import { google, googleCallback, googleConfirm } from "./routes/google";
import { webhook } from "./routes/webhook";
import { billing, billingWebhook } from "./routes/billing";
import { clients } from "./routes/clients";
import { mcpKeys } from "./routes/mcp-keys";
import { keyDoor, publicDoor } from "./mcp/doors";
import { passwordRoutes } from "./routes/password";
import { site } from "./site/routes";
import { runWebhookJobs } from "./webhooks/outbox";
import { runDueJobs } from "./email/outbox";
import { sendWith } from "./email/send";
import { withMailer } from "./email/resend";
import { runGoogleSync } from "./google/busy";
import { runGoogleJobs } from "./google/push";
import { cleanUpLinks } from "./accounts/store";
import { runBillingCron } from "./billing/cron";
import { team } from "./routes/team";
import { pingNewPosts } from "./blog/indexnow";
import type { AppEnv, Bindings } from "./types";

const app = new Hono<AppEnv>();

// www.opensourcecalendar.com → opensourcecalendar.com, and http → https on our own domain, so there's one address for
// search engines. (Only our domain: a self-hosted copy or `wrangler dev` may be on plain http on purpose.)
const OURS = /(^|\.)opensourcecalendar\.com$/;
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  const www = url.hostname.startsWith("www.");
  const http = url.protocol === "http:" && OURS.test(url.hostname);
  if (!www && !http) return next();
  if (www) url.hostname = url.hostname.slice(4);
  url.protocol = "https:";
  return c.redirect(url.toString(), 301);
});

app.get("/health", (c) => c.json({ ok: true }));
// Home, privacy and terms pages, and the waitlist form (site/).
app.route("/", site);
app.route("/api/setup", setup);
app.route("/api/account", accounts);

app.route("/api/public", publicRoutes);
// MCP: a customer's own AI books here, with no sign-in (mcp/doors.ts).
app.all("/mcp/book/:slug", publicDoor);
// MCP: a business's own agent, signed in with a key.
app.all("/mcp", keyDoor);
// Google's sign-in tab lands here; no session (see routes/google.ts).
app.get("/api/google/callback", googleCallback);
app.post("/api/google/confirm", googleConfirm);
// Stripe calls this; no session, the signature is the only way in (see routes/billing.ts).
app.post("/api/billing/webhook", billingWebhook);

function mountApi(r: Hono<AppEnv>) {
  r.route("/calendar", calendar);
  r.route("/services", services);
  r.route("/availability", availability);
  r.route("/slots", slots);
  r.route("/customers", customers);
  r.route("/appointments", appointments);
  r.route("/reminders", reminders);
  r.route("/dashboard", dashboard);
  r.route("/images", images);
  r.route("/google", google);
  r.route("/team", team);
}

const v1 = new Hono<AppEnv>();
v1.use("*", requireApp);
v1.post("/admin-sessions", createAdminSession);
mountApi(v1);
// The host app's own settings: API key only, so not in mountApi (owner screens can't reach it).
v1.route("/webhook", webhook);
app.route("/api/v1", v1);

app.route("/api/admin", adminLogin); // /api/admin/login, no session needed
const admin = new Hono<AppEnv>();
admin.use("*", requireSession);
admin.get("/account", accountInfo);
admin.route("/", passwordRoutes);
// Hosted accounts only; host apps never reach billing, so it is not in mountApi.
admin.route("/billing", billing);
admin.route("/clients", clients); // hosted accounts only, like billing
admin.route("/mcp-keys", mcpKeys); // hosted sign-ins and self-hosted installs; never the host-app API
mountApi(admin);
app.route("/api/admin", admin);

export { app };

export default {
  fetch: (request: Request, env: Bindings, ctx: ExecutionContext) => app.fetch(request, withMailer(env), ctx),
  /** Every minute: send due emails (retries and reminders), clear out old finished jobs, copy bookings to Google and Google's busy times in, deliver webhooks. */
  async scheduled(_event: ScheduledController, rawEnv: Bindings, ctx: ExecutionContext) {
    const env = withMailer(rawEnv);
    const now = Date.now();
    const log = (what: string) => (err: unknown) => console.error(JSON.stringify({ event: `${what}_failed`, error: String(err).slice(0, 200) }));
    ctx.waitUntil(runDueJobs(env, now, sendWith(env), { cleanUp: true }));
    ctx.waitUntil(runGoogleJobs(env, now).catch(log("google_run")));
    ctx.waitUntil(runGoogleSync(env, now).catch(log("google_sync")));
    ctx.waitUntil(runWebhookJobs(env, now).catch(log("webhook_run")));
    ctx.waitUntil(cleanUpLinks(env.DB, now).catch(log("login_links_cleanup")));
    ctx.waitUntil(runBillingCron(env, now).catch(log("billing_cron")));
    if (new Date(now).getUTCMinutes() === 0) ctx.waitUntil(pingNewPosts(env, now).catch(log("indexnow")));
  },
};
