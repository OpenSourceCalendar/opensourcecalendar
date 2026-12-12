import { Hono } from "hono";
import { accountInfo, adminLogin, createAdminSession, requireApp, requireSession, setup } from "./auth";
import { mountApi } from "./api";
import { publicRoutes } from "./routes/public";
import { accounts } from "./routes/accounts";
import { googleCallback, googleConfirm } from "./routes/google";
import { webhook } from "./routes/webhook";
import { billing, billingWebhook } from "./routes/billing";
import { clients } from "./routes/clients";
import { mcpKeys } from "./routes/mcp-keys";
import { oauth } from "./routes/oauth";
import { oauthApi } from "./routes/oauth-consent";
import { oauthGrants } from "./routes/oauth-grants";
import { keyDoor, publicDoor } from "./mcp/doors";
import { passwordRoutes } from "./routes/password";
import { site } from "./site/routes";
import { runWebhookJobs } from "./webhooks/outbox";
import { runDueJobs } from "./email/outbox";
import { sendWith } from "./email/send";
import { withMailer } from "./email/resend";
import { runGoogleSync } from "./google/busy";
import { runGoogleJobs } from "./google/push";
import { cleanUpLinks, cleanUpOAuth } from "./accounts/store";
import { runBillingCron } from "./billing/cron";
import { pingNewPosts } from "./blog/indexnow";
import { demo, demoGuard, demoOn } from "./demo/demo";
import { runDemo } from "./demo/seed";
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

// The public demo (DEMO = "on"): nothing but customer bookings can be changed. Passes everything through elsewhere.
app.use("*", demoGuard);
app.route("/", demo);

app.get("/health", (c) => c.json({ ok: true }));
// OAuth discovery (/.well-known/*) and the sign-in's public endpoints, before the site so /.well-known is never a page.
app.route("/", oauth);
// Home, privacy and terms pages, and the waitlist form (site/).
app.route("/", site);
app.route("/api/setup", setup);
app.route("/api/account", accounts);
// The Allow page's calls: /request needs no session, the rest a hosted or self-hosted sign-in (routes/oauth-consent.ts).
app.route("/api/oauth", oauthApi);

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
admin.route("/oauth-grants", oauthGrants); // Connected apps: the same sign-ins; never reads X-Client / X-Member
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
    if (demoOn(env)) return ctx.waitUntil(runDemo(env, now).catch(log("demo")));
    ctx.waitUntil(runDueJobs(env, now, sendWith(env), { cleanUp: true }));
    ctx.waitUntil(runGoogleJobs(env, now).catch(log("google_run")));
    ctx.waitUntil(runGoogleSync(env, now).catch(log("google_sync")));
    ctx.waitUntil(runWebhookJobs(env, now).catch(log("webhook_run")));
    ctx.waitUntil(cleanUpLinks(env.DB, now).catch(log("login_links_cleanup")));
    ctx.waitUntil(runBillingCron(env, now).catch(log("billing_cron")));
    if (new Date(now).getUTCMinutes() === 0) {
      ctx.waitUntil(pingNewPosts(env, now).catch(log("indexnow")));
      ctx.waitUntil(cleanUpOAuth(env.DB, now).catch(log("oauth_cleanup")));
    }
  },
};
