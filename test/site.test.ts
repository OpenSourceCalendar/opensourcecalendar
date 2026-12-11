import { beforeEach, describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { app } from "../src/worker/index";

// The website is on in production (MARKETING_SITE = "on"); off is what a self-hosted copy gets.
const siteOn = { ...env, MARKETING_SITE: "on" };
const post = (body: Record<string, string>) =>
  app.request("/api/waitlist", { method: "POST", body: new URLSearchParams(body) }, siteOn);

async function waitlist() {
  return (await env.DB.prepare("SELECT email FROM waitlist ORDER BY email").all<{ email: string }>()).results.map((r) => r.email);
}

describe("website pages", () => {
  it.each([
    ["/", "The booking app you can own for free."],
    ["/privacy", "Limited Use requirements"],
    ["/terms", "State of Oregon"],
  ])("%s is a plain HTML page", async (path, text) => {
    const res = await app.request(path, {}, siteOn);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain(text);
    expect(body).toContain('href="/privacy"');
    expect(body).toContain('href="/terms"');
  });

  it("shows real screenshots, including the customer and owner gallery", async () => {
    const body = await (await app.request("/", {}, siteOn)).text();
    const gallery = ["customer-service", "customer-details", "customer-confirmed", "customer-manage", "owner-services", "owner-customers", "owner-branding", "owner-share"];
    for (const file of ["booking-phone.png", "schedule.png", "dashboard.png", ...gallery.map((g) => `${g}.png`)]) {
      expect(body).toMatch(new RegExp(`<img src="/screenshots/${file.replace(".", "\\.")}"[^>]* alt="[^"]+"`));
    }
  });

  it("opens gallery screenshots in a viewer that can be closed", async () => {
    const body = await (await app.request("/", {}, siteOn)).text();
    expect(body).toMatch(/<a href="\/screenshots\/customer-service\.png" data-shot>/);
    expect(body).toMatch(/<dialog id="shot"[^>]*>\s*<button type="button" class="lb-close" aria-label="Close">/);
    expect(body).toContain("showModal");
  });

  it("shows Log in only when sign-up is on, pointing at PUBLIC_URL", async () => {
    expect(await (await app.request("/", {}, siteOn)).text()).not.toContain(">Log in<");
    const on = { ...siteOn, SIGNUP: "invite", PUBLIC_URL: "https://book.example.test" };
    expect(await (await app.request("/", {}, on)).text()).toContain('href="https://book.example.test/login"');
  });

  it("with open sign-up, sends people to sign up instead of the waitlist", async () => {
    const open = { ...siteOn, SIGNUP: "open", PUBLIC_URL: "https://book.example.test" };
    const home = await (await app.request("/", {}, open)).text();
    expect(home).toContain('href="https://book.example.test/signup"');
    expect(home).toContain("Get started free");
    expect(home).not.toContain('action="/api/waitlist"');
    expect(home).not.toContain("Start 30-day trial"); // no billing on this install: paid plans stay "Coming soon"
    expect(home).toContain("Coming soon</span>");
    const billing = { ...open, STRIPE_SECRET_KEY: "rk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_PRICE_PRO_MONTH: "p1", STRIPE_PRICE_PRO_YEAR: "p2", STRIPE_PRICE_WL_MONTH: "p3", STRIPE_PRICE_WL_YEAR: "p4" };
    const paid = await (await app.request("/", {}, billing)).text();
    expect(paid.match(/Start 30-day trial/g)).toHaveLength(3);
    expect(paid).not.toContain("Coming soon</span>");
    expect(await (await app.request("/privacy", {}, open)).text()).toContain('href="https://book.example.test/signup"');
    const invite = await (await app.request("/", {}, { ...open, SIGNUP: "invite" })).text();
    expect(invite).toContain('action="/api/waitlist"');
    expect(invite).not.toContain("Get started free");
  });

  it("shows the waitlist result only for known states", async () => {
    expect(await (await app.request("/?waitlist=joined", {}, siteOn)).text()).toContain("You’re on the list");
    expect(await (await app.request("/?waitlist=bad", {}, siteOn)).text()).toContain("doesn’t look right");
    const other = await (await app.request("/?waitlist=<script>evil()</script>", {}, siteOn)).text();
    expect(other).not.toContain("evil()");
    expect(other).not.toContain('role="status"');
  });

  it("shows this year in the footer, not 1970", async () => {
    const html = await (await app.request("/", {}, siteOn)).text();
    expect(html).toContain(`© ${new Date().getUTCFullYear()} Open Source Calendar`);
    expect(html).toContain('href="https://fazier.com"'); // Fazier free launch needs this badge
  });

  it("sends www to the bare domain", async () => {
    const res = await app.request("https://www.opensourcecalendar.com/privacy?x=1", {}, env);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://opensourcecalendar.com/privacy?x=1");
  });

  it("has a Connect your AI page with the MCP address, linked from the footer and the home page", async () => {
    const res = await app.request("/connect-ai", {}, siteOn);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<h1>Connect your AI assistant</h1>");
    expect(body).toContain("<code>https://opensourcecalendar.com/mcp</code>");
    expect(body).toContain('href="https://github.com/OpenSourceCalendar/opensourcecalendar/blob/main/docs/mcp.md"');
    expect(body).toContain('<link rel="canonical" href="https://opensourcecalendar.com/connect-ai">');
    expect(body).not.toContain("<script>");
    // What a person reads: the page without its CSS, JSON-LD and tags.
    const text = body.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");
    expect(text).not.toMatch(/AGPL|plain/i);
    expect(text).not.toMatch(/ChatGPT|Gemini/);
    for (const path of ["/", "/privacy", "/connect-ai"]) {
      expect(await (await app.request(path, {}, siteOn)).text()).toMatch(/<nav aria-label="Footer">.*<a href="\/connect-ai">Connect your AI<\/a>/);
    }
    expect((await (await app.request("/", {}, siteOn)).text()).match(/href="\/connect-ai"/g)).toHaveLength(3);
  });

  it("explains passwords, the breach check and agency access", async () => {
    const html = await (await app.request("/privacy", {}, siteOn)).text();
    expect(html).toContain("HaveIBeenPwned");
    expect(html).toContain("never your password");
    expect(html).toContain("agency");
  });
});

describe("waitlist form", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM waitlist").run();
  });

  it("stores the email once, lowercased", async () => {
    const res = await post({ email: "  Owner@Example.COM " });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?waitlist=joined#waitlist");
    await post({ email: "owner@example.com" });
    expect(await waitlist()).toEqual(["owner@example.com"]);
  });

  it("rejects a bad address without storing it", async () => {
    const res = await post({ email: "not-an-email" });
    expect(res.headers.get("location")).toBe("/?waitlist=bad#waitlist");
    expect(await waitlist()).toEqual([]);
  });

  it("pretends to accept a bot that fills the hidden field", async () => {
    const res = await post({ email: "bot@example.com", website: "http://spam" });
    expect(res.headers.get("location")).toBe("/?waitlist=joined#waitlist");
    expect(await waitlist()).toEqual([]);
  });
});

describe("search engine files", () => {
  it("lists the website pages when the website is on", async () => {
    const robots = await (await app.request("/robots.txt", {}, siteOn)).text();
    expect(robots).toContain("Disallow: /m/");
    expect(robots).toContain("Sitemap: https://opensourcecalendar.com/sitemap.xml");
    const map = await app.request("/sitemap.xml", {}, siteOn);
    expect(map.headers.get("content-type")).toContain("application/xml");
    const xml = await map.text();
    expect(xml).toContain("<loc>https://opensourcecalendar.com/privacy</loc>");
    expect(xml).toMatch(/<loc>https:\/\/opensourcecalendar\.com\/connect-ai<\/loc><lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  });
});

describe("self-hosted copy (website off)", () => {
  it("shows a plain front page with nothing of ours", async () => {
    const body = await (await app.request("/", {}, env)).text();
    expect(body).toContain("use the link the business gave you");
    expect(body).toContain('content="noindex"');
    expect(body).not.toContain("Open Source Calendar");
    // Accounts off: nothing to log in to.
    expect(body).not.toContain("/login");
    expect(body).not.toContain("/signup");
  });

  it("links to Log in when accounts are on, and to Create an account with open sign-up", async () => {
    const invite = await (await app.request("/", {}, { ...env, PUBLIC_URL: "https://book.example.test", SIGNUP: "invite" })).text();
    expect(invite).toContain('href="https://book.example.test/login">Log in</a>');
    expect(invite).not.toContain("/signup");
    expect(invite).toContain('content="noindex"');
    const open = await (await app.request("/", {}, { ...env, PUBLIC_URL: "https://book.example.test", SIGNUP: "open" })).text();
    expect(open).toContain('href="https://book.example.test/login">Log in</a>');
    expect(open).toContain('href="https://book.example.test/signup">Create an account</a>');
    expect(open).not.toContain("Open Source Calendar");
  });

  it("has no privacy, terms, Connect your AI page, sitemap or waitlist of ours", async () => {
    for (const path of ["/privacy", "/terms", "/connect-ai", "/sitemap.xml"]) expect((await app.request(path, {}, env)).status).toBe(404);
    const res = await app.request("/api/waitlist", { method: "POST", body: new URLSearchParams({ email: "a@example.com" }) }, env);
    expect(res.status).toBe(404);
    expect(await (await app.request("/robots.txt", {}, env)).text()).not.toContain("Sitemap");
  });
});
