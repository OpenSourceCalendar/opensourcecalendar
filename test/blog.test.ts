import { beforeEach, describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { app } from "../src/worker/index";
import { parsePost, livePosts, type Post } from "../src/worker/blog/posts";
import { articleHtml } from "../src/worker/blog/html";
import { rssXml, sitemapXml } from "../src/worker/blog/feeds";
import { INDEXNOW_KEY, pingNewPosts } from "../src/worker/blog/indexnow";

const siteOn = { ...env, MARKETING_SITE: "on" };
const DAY = 86_400_000;

const raw = (o: { slug?: string; published?: string; updated?: string; body?: string } = {}) => `---
slug: ${o.slug ?? "self-host-booking-calendar"}
title: How to self-host a booking calendar
seo_title: Self-host a booking calendar
excerpt: A plain guide to running your own booking page.
category: Guides
published: ${o.published ?? "2026-12-01T16:00:00Z"}
updated: ${o.updated ?? "2026-12-02"}
---
${o.body ?? "Intro text.\n\n## Step one\n\n> **Note:** keep your keys private.\n\n`npm run deploy`"}
`;

describe("blog posts", () => {
  it("reads the frontmatter and turns the Markdown into HTML", () => {
    const p = parsePost(raw());
    expect(p.slug).toBe("self-host-booking-calendar");
    expect(p.seoTitle).toBe("Self-host a booking calendar");
    expect(p.updated).toBe("2026-12-02");
    expect(p.html).toContain("<h2>Step one</h2>");
    expect(p.html).toContain('<blockquote class="note">');
    expect(p.html).toContain("<code>npm run deploy</code>");
  });

  it("refuses a post with a missing field or a bad slug", () => {
    expect(() => parsePost(raw().replace(/^excerpt:.*\n/m, ""))).toThrow(/missing excerpt/);
    expect(() => parsePost(raw({ slug: "Bad Slug" }))).toThrow(/slug/);
    expect(() => parsePost(raw({ updated: "Dec 2" }))).toThrow(/updated/);
  });

  it("hides a post until its published time", () => {
    const soon = parsePost(raw({ slug: "later", published: "2026-12-10T16:00:00Z" }));
    const now = parsePost(raw());
    const at = Date.parse("2026-12-05T00:00:00Z");
    expect(livePosts(at, [soon, now]).map((p) => p.slug)).toEqual(["self-host-booking-calendar"]);
    expect(livePosts(at + 6 * DAY, [soon, now]).map((p) => p.slug)).toEqual(["later", "self-host-booking-calendar"]);
  });
});

describe("blog pages", () => {
  const post = parsePost(raw());

  it("article page: one H1, last-updated date, canonical, share tags and BlogPosting data", () => {
    const html = articleHtml(post);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain("<title>Self-host a booking calendar</title>");
    expect(html).toContain('Last updated <time datetime="2026-12-02">December 2, 2026</time>');
    expect(html).toContain('<link rel="canonical" href="https://opensourcecalendar.com/blog/self-host-booking-calendar">');
    expect(html).toContain('<meta property="og:type" content="article">');
    expect(html).toContain('"@type":"BlogPosting"');
    expect(html).not.toContain("<script>"); // no client script, only JSON-LD
  });

  it("a post with a copy box gets the Copy button script; its button is hidden until the script shows it", () => {
    const box = '<div class="copy-box"><code>https://x.test/mcp</code><button type="button" class="copy-btn" data-copy="https://x.test/mcp" hidden>Copy</button></div>';
    const html = articleHtml({ ...post, html: `<p>Address:</p>${box}` });
    expect(html).toContain(box);
    expect(html).toContain("navigator.clipboard.writeText");
    expect(articleHtml(post)).not.toContain("navigator.clipboard");
  });

  it("/blog lists live posts (an empty blog says so) and links the RSS feed", async () => {
    const res = await app.request("/blog", {}, siteOn);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Run your own booking calendar");
    expect(html).toContain('type="application/rss+xml"');
    for (const p of livePosts()) expect(html).toContain(`href="/blog/${p.slug}"`);
  });

  it("an unknown post is a real 404 page that isn't indexed", async () => {
    const res = await app.request("/blog/no-such-post", {}, siteOn);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('<meta name="robots" content="noindex">');
  });

  it("a trailing slash goes to the address without it", async () => {
    const res = await app.request("/blog/", {}, siteOn);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/blog");
  });

  it("RSS and the sitemap list live posts with their dates", () => {
    const rss = rssXml([post]);
    expect(rss).toContain("<link>https://opensourcecalendar.com/blog/self-host-booking-calendar</link>");
    const map = sitemapXml([post]);
    expect(map).toContain("<loc>https://opensourcecalendar.com/blog/self-host-booking-calendar</loc><lastmod>2026-12-02</lastmod>");
    expect(map).toContain("<loc>https://opensourcecalendar.com/blog</loc><lastmod>2026-12-02</lastmod>");
    expect(map).toContain("<loc>https://opensourcecalendar.com/privacy</loc><lastmod>2026-12-07</lastmod>");
    expect(map).toContain("<loc>https://opensourcecalendar.com/terms</loc><lastmod>2026-12-07</lastmod>");
  });

  it("serves the IndexNow key file", async () => {
    const res = await app.request(`/${INDEXNOW_KEY}.txt`, {}, siteOn);
    expect(await res.text()).toBe(INDEXNOW_KEY);
  });

  it("a self-hosted copy (website off) has no blog", async () => {
    for (const path of ["/blog", "/blog/rss.xml", "/blog/anything", `/${INDEXNOW_KEY}.txt`]) expect((await app.request(path, {}, env)).status).toBe(404);
  });
});

describe("IndexNow", () => {
  const posts: Post[] = [parsePost(raw()), parsePost(raw({ slug: "later", published: "2099-01-01T00:00:00Z" }))];
  const now = Date.parse("2026-12-05T00:00:00Z");
  let sent: { urlList: string[] }[];
  const fake = (status = 200) => (async (_url: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status });
  }) as unknown as typeof fetch;

  beforeEach(async () => {
    sent = [];
    await env.DB.prepare("DELETE FROM blog_pings").run();
  });

  it("pings each live post once, and again only when it is updated", async () => {
    const on = { ...siteOn, INDEXNOW: "on" };
    expect(await pingNewPosts(on, now, posts, fake())).toBe(1);
    expect(sent[0].urlList).toEqual(["https://opensourcecalendar.com/blog/self-host-booking-calendar"]);
    expect(await pingNewPosts(on, now, posts, fake())).toBe(0);
    expect(await pingNewPosts(on, now, [parsePost(raw({ updated: "2026-12-04" }))], fake())).toBe(1);
  });

  it("retries next time when IndexNow refuses", async () => {
    const on = { ...siteOn, INDEXNOW: "on" };
    expect(await pingNewPosts(on, now, posts, fake(500))).toBe(0);
    expect(await pingNewPosts(on, now, posts, fake())).toBe(1);
  });

  it("never pings without INDEXNOW = on (staging, self-hosted copies)", async () => {
    expect(await pingNewPosts(siteOn, now, posts, fake())).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe("website head tags and addresses", () => {
  it("home page has share tags and says what the app is, with its GitHub repo", async () => {
    const html = await (await app.request("/", {}, siteOn)).text();
    expect(html).toContain('<meta property="og:image" content="https://opensourcecalendar.com/og.png">');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain('"@type":"SoftwareApplication"');
    expect(html).toContain('"@type":"WebSite"');
    expect(html).toContain('"sameAs":["https://github.com/OpenSourceCalendar/opensourcecalendar"]');
    expect(html).toContain('<a href="/blog">Blog</a>');
  });

  it("sends http to https on our domain only", async () => {
    const res = await app.request("http://opensourcecalendar.com/terms?x=1", {}, siteOn);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://opensourcecalendar.com/terms?x=1");
    expect((await app.request("http://booking.example.com/health", {}, env)).status).toBe(200);
  });
});
