// The site map (home, legal pages, blog, every live post) and the blog's RSS feed.
import { SITE_NAME, SITE_ORIGIN } from "../site/layout";
import { CONNECT_UPDATED } from "../site/connect";
import { PRIVACY_UPDATED } from "../site/privacy";
import { TERMS_UPDATED } from "../site/terms";
import type { Post } from "./posts";

const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** "November 17, 2026" → "2026-11-17" (workers run in UTC). */
const ymd = (s: string) => new Date(Date.parse(`${s} 00:00 UTC`)).toISOString().slice(0, 10);

export function sitemapXml(posts: Post[]): string {
  const newest = posts.map((p) => p.updated).sort().at(-1);
  const urls: { loc: string; lastmod?: string }[] = [
    { loc: `${SITE_ORIGIN}/` },
    { loc: `${SITE_ORIGIN}/privacy`, lastmod: ymd(PRIVACY_UPDATED) },
    { loc: `${SITE_ORIGIN}/terms`, lastmod: ymd(TERMS_UPDATED) },
    { loc: `${SITE_ORIGIN}/connect-ai`, lastmod: ymd(CONNECT_UPDATED) },
    { loc: `${SITE_ORIGIN}/blog`, lastmod: newest },
    ...posts.map((p) => ({ loc: `${SITE_ORIGIN}/blog/${p.slug}`, lastmod: p.updated })),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
    .map((u) => `  <url><loc>${x(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""}</url>`).join("\n")}\n</urlset>\n`;
}

export function rssXml(posts: Post[]): string {
  const items = posts.map((p) => `<item><title>${x(p.title)}</title><link>${x(`${SITE_ORIGIN}/blog/${p.slug}`)}</link><guid isPermaLink="true">${x(`${SITE_ORIGIN}/blog/${p.slug}`)}</guid><pubDate>${new Date(p.published).toUTCString()}</pubDate><description>${x(p.excerpt)}</description></item>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>${SITE_NAME} blog</title><link>${SITE_ORIGIN}/blog</link><description>Guides to running your own booking calendar.</description>\n${items}\n</channel></rss>\n`;
}
