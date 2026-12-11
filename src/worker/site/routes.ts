import { Hono } from "hono";
import { z } from "zod";
import { homePage, type WaitlistState } from "./home";
import { connectPage } from "./connect";
import { privacyPage } from "./privacy";
import { termsPage } from "./terms";
import { publicBase, signupOn, signupOpen } from "../accounts/config";
import { SITE_ORIGIN } from "./layout";
import { billingOn } from "../billing/config";
import { livePosts } from "../blog/posts";
import { articleHtml, blogIndexHtml, postNotFoundHtml } from "../blog/html";
import { rssXml, sitemapXml } from "../blog/feeds";
import { INDEXNOW_KEY } from "../blog/indexnow";
import type { AppEnv } from "../types";

/** Enough for any real launch list; stops a script filling the table. */
export const WAITLIST_MAX = 5000;

const WaitEmail = z.email().max(254);

export const site = new Hono<AppEnv>();

const on = (env: AppEnv["Bindings"]) => env.MARKETING_SITE === "on";
/** The header's Log in link, only while hosted sign-up is on. */
const loginUrl = (env: AppEnv["Bindings"]) => (signupOn(env) ? `${publicBase(env)}/login` : undefined);
/** The sign-up page, only while anyone may sign up (SIGNUP = "open"); otherwise the pages show the waitlist. */
const signupUrl = (env: AppEnv["Bindings"]) => (signupOpen(env) ? `${publicBase(env)}/signup` : undefined);

/**
 * Front page of a self-hosted copy: no branding of ours, kept out of search. With accounts on, links for the people
 * who sign in here (and to sign up, when anyone may).
 */
function plainHome(login: string | undefined, signup: string | undefined) {
  const links = [login && `<a href="${login}">Log in</a>`, signup && `<a href="${signup}">Create an account</a>`].filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Online booking</title>
<style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box}main{max-width:32em;background:#fff;border:1px solid #e2e8f0;border-radius:20px;padding:28px}h1{margin:0 0 8px;font-size:24px}p{margin:0;color:#475569;line-height:1.6}p+p{margin-top:16px}a{color:#0f172a}</style>
</head>
<body><main><h1>Online booking</h1><p>To book an appointment, use the link the business gave you. It looks like <strong>/book/business-name</strong>.</p>${links.length ? `<p>${links.join(" · ")}</p>` : ""}</main></body>
</html>`;
}

function html(body: string) {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    },
  });
}

site.get("/", (c) => {
  if (!on(c.env)) return html(plainHome(loginUrl(c.env), signupUrl(c.env)));
  const w = c.req.query("waitlist");
  const state: WaitlistState = w === "joined" || w === "bad" ? w : null;
  const res = html(homePage(state, loginUrl(c.env), signupUrl(c.env), billingOn(c.env)));
  if (state) res.headers.set("cache-control", "no-store");
  return res;
});
site.get("/privacy", (c) => (on(c.env) ? html(privacyPage(loginUrl(c.env), signupUrl(c.env))) : c.notFound()));
site.get("/terms", (c) => (on(c.env) ? html(termsPage(loginUrl(c.env), signupUrl(c.env))) : c.notFound()));
site.get("/connect-ai", (c) => (on(c.env) ? html(connectPage(loginUrl(c.env), signupUrl(c.env))) : c.notFound()));

site.get("/robots.txt", (c) => {
  const lines = ["User-agent: *", "Allow: /", "Disallow: /api/", "Disallow: /admin", "Disallow: /m/"];
  if (on(c.env)) lines.push("", `Sitemap: ${SITE_ORIGIN}/sitemap.xml`);
  return c.text(lines.join("\n") + "\n", 200, { "cache-control": "public, max-age=3600" });
});
site.get("/sitemap.xml", (c) => {
  if (!on(c.env)) return c.notFound();
  return c.body(sitemapXml(livePosts()), 200, { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" });
});

// The blog (blog/): plain HTML pages, an RSS feed, and IndexNow's key file. Website only.
// /blog/ and /blog/<slug>/ go to the address without the slash, so there's one address per page.
site.get("/blog/", (c) => (on(c.env) ? c.redirect("/blog", 301) : c.notFound()));
site.get("/blog", (c) => (on(c.env) ? html(blogIndexHtml(livePosts(), loginUrl(c.env), signupUrl(c.env))) : c.notFound()));
site.get("/blog/rss.xml", (c) => {
  if (!on(c.env)) return c.notFound();
  return c.body(rssXml(livePosts()), 200, { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, max-age=3600" });
});
site.get("/blog/:slug/", (c) => (on(c.env) ? c.redirect(`/blog/${encodeURIComponent(c.req.param("slug"))}`, 301) : c.notFound()));
site.get("/blog/:slug", (c) => {
  if (!on(c.env)) return c.notFound();
  const post = livePosts().find((p) => p.slug === c.req.param("slug"));
  if (!post) {
    const res = html(postNotFoundHtml(loginUrl(c.env), signupUrl(c.env)));
    return new Response(res.body, { status: 404, headers: res.headers });
  }
  return html(articleHtml(post, loginUrl(c.env), signupUrl(c.env)));
});
site.get(`/${INDEXNOW_KEY}.txt`, (c) => (on(c.env) ? c.text(INDEXNOW_KEY) : c.notFound()));

/** The home page's waitlist form: a plain form post, so it works without JavaScript. Stores the email only. */
site.post("/api/waitlist", async (c) => {
  if (!on(c.env)) return c.notFound();
  const back = (state: WaitlistState) => c.redirect(`/?waitlist=${state}#waitlist`, 303);
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  // Bots fill every field; people never see this one. Look like it worked.
  if (typeof form.website === "string" && form.website !== "") return back("joined");
  const parsed = WaitEmail.safeParse(typeof form.email === "string" ? form.email.trim().toLowerCase() : "");
  if (!parsed.success) return back("bad");
  const db = c.env.DB;
  const count = await db.prepare("SELECT COUNT(*) AS n FROM waitlist").first<{ n: number }>();
  if ((count?.n ?? 0) < WAITLIST_MAX) {
    await db.prepare("INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?, ?)").bind(parsed.data, Date.now()).run();
  } else {
    console.error(JSON.stringify({ event: "waitlist_full" }));
  }
  return back("joined");
});
