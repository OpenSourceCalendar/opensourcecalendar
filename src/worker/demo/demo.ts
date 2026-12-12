// The public demo (DEMO = "on"): a copy of its own, with its own database and made-up businesses (seed.ts). Anyone can
// open the owner's screens, but the only things anyone can change are bookings, made as a customer.
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { hostedSession, OWNER_USER } from "../auth";
import { COPY_SCRIPT } from "../mcp/browser-page";
import type { AppEnv, Bindings } from "../types";

/** Never on where real email or billing is set up, whatever DEMO says. */
export const demoOn = (env: Bindings) => env.DEMO === "on" && !env.EMAIL_FROM && !env.RESEND_API_KEY && !env.STRIPE_SECRET_KEY;

const SESSION_MS = 12 * 60 * 60_000;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
/** The only writes: opening the demo, and what a customer (or their own AI) does with a booking. */
const OPEN = /^\/(api\/demo\/session$|api\/public\/|mcp\/book\/)/;

/** In front of every route, so a route added later is closed here unless it is listed above. */
export const demoGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (READS.has(c.req.method) || !demoOn(c.env) || OPEN.test(c.req.path)) return next();
  return c.json({ error: "demo" }, 403);
});

export const demo = new Hono<AppEnv>();

demo.post("/api/demo/session", async (c) => {
  if (!demoOn(c.env)) return c.notFound();
  return c.json(await hostedSession(c.env, OWNER_USER, Date.now(), Date.now(), undefined, SESSION_MS));
});

/** The demo's front page. */
demo.get("/", async (c, next) => {
  if (!demoOn(c.env)) return next();
  return c.html(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Open Source Calendar demo</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>*{box-sizing:border-box}body{margin:0;background:#1e40af;color:#0f172a;font:17px/1.55 system-ui,sans-serif;min-height:100vh;display:grid;place-items:center;padding:24px}main{background:#fff;border-radius:28px;padding:32px;max-width:640px;width:100%}h1{margin:0 0 8px;font-size:32px;line-height:1.15}p{margin:0;color:#475569}section{border-top:1px solid #e2e8f0;margin-top:22px;padding-top:22px}h2{margin:0 0 4px;font-size:19px}a.btn{display:inline-block;margin-top:12px;padding:12px 18px;border-radius:14px;font-weight:700;text-decoration:none;background:#1e40af;color:#fff}a.plain{background:#fff;color:#0f172a;border:2px solid #e2e8f0}a{color:#1e40af}code{display:block;margin-top:10px;padding:12px;border-radius:12px;background:#0f172a;color:#e2e8f0;font-size:14px;overflow-wrap:anywhere}button{margin-top:10px;padding:10px 16px;border-radius:12px;border:2px solid #e2e8f0;background:#fff;color:#0f172a;font:700 16px system-ui,sans-serif;cursor:pointer}:focus-visible{outline:3px solid #f59e0b;outline-offset:3px}</style></head>
<body><main><h1>Try Open Source Calendar</h1><p>A pretend agency with four client businesses. No account needed, and everything resets each night.</p>
<section><h2>See the owner’s side</h2><p>The White-label version: clients, team, schedule and settings. You can look at everything; changes are switched off.</p><a class="btn" href="/admin">Open the dashboard</a></section>
<section><h2>Book as a customer</h2><p>Make a real booking, then find it on Demo Plumbing’s schedule. Your name and contact details are swapped for made-up ones.</p><a class="btn plain" href="/book/demo-plumbing">Book with Demo Plumbing</a></section>
<section><h2>Book from your AI chat</h2><p>Add this address to any AI chat that takes MCP. It needs no sign-in.</p><code id="address">${new URL("/mcp/book/demo-plumbing", c.env.PUBLIC_URL || c.req.url).href}</code><button type="button" id="copy">Copy</button></section>
<section><p>Ready for your own? <a href="https://opensourcecalendar.com">Start free</a> or <a href="https://github.com/OpenSourceCalendar/opensourcecalendar">get the code</a>.</p></section></main>${COPY_SCRIPT}</body></html>`);
});

const FIRST = ["Alex", "Robin", "Jamie", "Taylor", "Morgan", "Casey", "Jordan", "Riley"];
const LAST = ["Demo", "Sample", "Example", "Visitor"];
const pick = <T>(list: T[]) => list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];

/** Who a demo booking is saved as. 555-01xx numbers are reserved for fiction. */
export const pretendContact = () => ({
  first_name: pick(FIRST), last_name: pick(LAST), email: undefined, note: "", text_consent: undefined,
  phone: `(503) 555-01${String(crypto.getRandomValues(new Uint32Array(1))[0] % 100).padStart(2, "0")}`,
});

