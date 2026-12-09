// The blog's pages, in the website's own look (site/layout.ts): plain HTML, so people and AI tools that don't run
// JavaScript read everything. The only script is the Copy button on posts that have a copy box.
import { page, SITE_NAME, SITE_ORIGIN } from "../site/layout";
import type { Post } from "./posts";

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const day = (t: string) => new Date(`${t}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

const CSS = `<style>
.wrap.blog-head{padding-top:24px;padding-bottom:72px;display:flex;flex-direction:column;gap:14px}
.blog-head h1{font-size:clamp(34px,5vw,50px);max-width:20em}
.blog-head p{margin:0;font-size:18px;max-width:38em}
.crumb a{color:#fff}
.meta{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;font-size:15px}
.tag{font-size:13px;font-weight:700;padding:4px 10px;border-radius:999px;background:rgba(255,255,255,.16)}
.wrap.posts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:16px;margin-bottom:48px}
.posts .card h2{font-size:22px;line-height:1.25}.posts .card h2 a{color:var(--ink);text-decoration:none}.posts .card h2 a:hover{text-decoration:underline}
.posts .card .tag{align-self:flex-start;background:var(--tint);color:var(--brand)}
.empty{max-width:760px;margin:0 auto 48px}
.doc .note{margin:16px 0;border-left:4px solid var(--brand);background:var(--tint);border-radius:12px;padding:12px 18px}
.doc .note p{margin:6px 0}
.doc pre{background:var(--ink);color:#e2e8f0;border-radius:14px;padding:16px 18px;overflow-x:auto;font-size:14px;line-height:1.6}
.doc code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em}
.doc :not(pre)>code{background:var(--tint);padding:1px 6px;border-radius:6px;overflow-wrap:anywhere}
.doc .copy-box{display:flex;align-items:center;gap:12px;margin:18px 0;padding:10px 10px 10px 18px;border:1.5px solid var(--brand);border-radius:14px;background:var(--tint)}
.doc .copy-box code{flex:1;min-width:0;background:none;padding:0;font-size:16px;font-weight:700;color:var(--ink);overflow-wrap:anywhere}
.doc .copy-btn{flex-shrink:0;font:inherit;font-size:14px;font-weight:700;color:#fff;background:var(--brand);border:0;border-radius:10px;padding:9px 16px;cursor:pointer}
.doc .copy-btn:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.doc table{border-collapse:collapse;width:100%;font-size:15px;display:block;overflow-x:auto}
.doc th,.doc td{border:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top}
.doc thead th{background:var(--tint)}
.doc table.grid{border-collapse:separate;border-spacing:0;border:1px solid var(--line);border-radius:14px;font-size:14px}
.doc .grid th,.doc .grid td{border:0;border-bottom:1px solid var(--line);padding:11px 12px;min-width:118px}
.doc .grid thead th{vertical-align:bottom;line-height:1.25}
.doc .grid thead a{color:inherit}
.doc .grid tbody th{min-width:170px;background:#fff;position:sticky;left:0;border-right:1px solid var(--line)}
.doc .grid .lic{display:inline-block;margin-top:8px;font-size:12px;font-weight:800;padding:3px 9px;border-radius:999px;border:1.5px solid var(--brand);color:var(--brand);background:#fff;white-space:nowrap}
.doc .grid td.us{background:#f3f7ff}
.doc .grid thead th.us{background:var(--brand);color:#fff}
.doc .grid .grp th{position:static;background:#f8fafc;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#475569}
.doc .grid [class^=pill-]{display:inline-block;font-weight:800;font-size:13px;padding:2px 11px;border-radius:999px;border:1.5px solid var(--ink);white-space:nowrap}
.doc .grid .pill-yes{background:#dcfce7;border-color:#15803d;color:#15803d}
.doc .grid .pill-part{background:#fef3c7;border-color:#92400e;color:#92400e}
.doc .grid .pill-nl{border:1.5px dashed #94a3b8;color:#64748b}
@media(min-width:1200px){.doc table.grid{width:1120px;max-width:none;margin-left:-221px;background:#fff;box-shadow:0 6px 24px rgba(15,23,42,.06)}}
.doc .grid small{display:block;margin-top:5px;color:#475569;font-size:12.5px;line-height:1.35}
.doc img{max-width:100%;height:auto;border-radius:12px}
.try{max-width:760px;margin:0 auto 48px;background:var(--brand);color:#fff;border-radius:24px;padding:24px 28px;display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between}
.try b{font-size:20px}
</style>`;

const DESCRIPTION = `How to run your own booking calendar: self-hosting on Cloudflare, Google Calendar sync, and open-source alternatives to paid scheduling apps.`;

function tryBox(signup?: string) {
  return `<aside class="try"><div><b>Try ${SITE_NAME}</b><br>Free to self-host, or hosted from $10 a month.</div><a class="btn btn-light" href="${signup ?? "/#pricing"}">${signup ? "Get started free" : "See the plans"}</a></aside>`;
}

export function blogIndexHtml(posts: Post[], login?: string, signup?: string): string {
  const list = posts.length
    ? `<div class="wrap posts">${posts.map((p) => `<article class="card"><span class="tag">${esc(p.category)}</span><h2><a href="/blog/${esc(p.slug)}">${esc(p.title)}</a></h2><p>${esc(p.excerpt)}</p><p>Updated <time datetime="${p.updated}">${day(p.updated)}</time></p></article>`).join("")}</div>`
    : `<div class="wrap"><p class="doc empty">The first post is on its way.</p></div>`;
  return page({
    title: `Blog | ${SITE_NAME}`, description: DESCRIPTION, path: "/blog", login, signup, head: CSS,
    band: `<div class="wrap blog-head"><span class="pill">The blog</span><h1>Run your own booking calendar</h1><p>Guides to self-hosting, and informative articles about what makes our open-source calendar stand out.</p></div>`,
    body: `${list}<div class="wrap">${tryBox(signup)}</div>`,
  });
}

/** For a post's copy boxes (`<button class="copy-btn" data-copy="…" hidden>`): shows each button and copies its text. */
const COPY_SCRIPT = `<script>
(() => {
  if (!navigator.clipboard) return;
  for (const b of document.querySelectorAll("button[data-copy]")) {
    b.hidden = false;
    b.addEventListener("click", () => {
      navigator.clipboard.writeText(b.dataset.copy).then(() => {
        b.textContent = "Copied";
        setTimeout(() => (b.textContent = "Copy"), 2000);
      });
    });
  }
})();
</script>`;

export function articleHtml(post: Post, login?: string, signup?: string): string {
  const path = `/blog/${post.slug}`;
  const modified = Math.max(post.published, Date.parse(`${post.updated}T00:00:00Z`));
  return page({
    title: esc(post.seoTitle), description: esc(post.excerpt), path, login, signup, head: CSS, ogType: "article",
    jsonLd: [{
      "@context": "https://schema.org", "@type": "BlogPosting", headline: post.title, description: post.excerpt,
      datePublished: new Date(post.published).toISOString(), dateModified: new Date(modified).toISOString(),
      author: { "@type": "Organization", name: SITE_NAME, url: SITE_ORIGIN },
      publisher: { "@type": "Organization", name: SITE_NAME, url: SITE_ORIGIN, logo: { "@type": "ImageObject", url: `${SITE_ORIGIN}/logo-512.png` } },
      mainEntityOfPage: SITE_ORIGIN + path, image: `${SITE_ORIGIN}/og.png`,
    }],
    band: `<div class="wrap blog-head"><p class="crumb"><a href="/blog">Blog</a> / ${esc(post.category)}</p><h1>${esc(post.title)}</h1><div class="meta"><span class="tag">${esc(post.category)}</span><span>By the ${SITE_NAME} team</span><b>Last updated <time datetime="${post.updated}">${day(post.updated)}</time></b></div></div>`,
    body: `<div class="wrap"><article class="doc">${post.html}</article>${tryBox(signup)}</div>${post.html.includes("data-copy") ? COPY_SCRIPT : ""}`,
  });
}

export function postNotFoundHtml(login?: string, signup?: string): string {
  return page({
    title: `Post not found | ${SITE_NAME}`, description: "This blog post doesn't exist or isn't published yet.", path: "/blog", login, signup,
    head: `<meta name="robots" content="noindex">${CSS}`,
    band: `<div class="wrap blog-head"><h1>We couldn't find that post</h1><p>It may have moved, or it isn't published yet.</p></div>`,
    body: `<div class="wrap"><p class="doc empty"><a href="/blog">See all posts</a></p></div>`,
  });
}
