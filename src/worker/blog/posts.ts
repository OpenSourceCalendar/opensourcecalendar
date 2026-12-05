/// <reference types="vite/client" />
// Blog posts: Markdown files in content/blog/, bundled into the worker and turned into HTML once per worker start.
// A post whose `published` time is in the future is hidden everywhere until then, so posts can be scheduled.
// Same format as easyvideosharing.com's blog: frontmatter slug, title (the H1), seo_title (≤60 chars, for <title>),
// excerpt, category, published (ISO date-time), updated (YYYY-MM-DD), then the Markdown body.
import { Marked } from "marked";

export type Post = { slug: string; title: string; seoTitle: string; excerpt: string; category: string; published: number; updated: string; html: string };

const md = new Marked({
  renderer: {
    blockquote({ tokens }) {
      return `<blockquote class="note">${this.parser.parse(tokens)}</blockquote>`;
    },
  },
});

const REQUIRED = ["slug", "title", "seo_title", "excerpt", "category", "published", "updated"] as const;

export function parsePost(raw: string): Post {
  const m = raw.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) throw new Error("blog post: no frontmatter");
  const f: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i < 1) continue;
    f[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  for (const k of REQUIRED) if (!f[k]) throw new Error(`blog post ${f.slug ?? "?"}: missing ${k}`);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(f.slug)) throw new Error(`blog post ${f.slug}: slug must be lower-case words joined by -`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.updated)) throw new Error(`blog post ${f.slug}: updated must be YYYY-MM-DD`);
  const published = Date.parse(f.published);
  if (Number.isNaN(published)) throw new Error(`blog post ${f.slug}: bad published date`);
  return { slug: f.slug, title: f.title, seoTitle: f.seo_title, excerpt: f.excerpt, category: f.category, published, updated: f.updated, html: md.parse(m[2]) as string };
}

export const isLive = (p: Post, now: number) => p.published <= now;

const files = import.meta.glob("/content/blog/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
/** All posts, newest first. */
export const POSTS: Post[] = Object.values(files).map(parsePost).sort((a, b) => b.published - a.published);
const dupe = POSTS.find((p, i) => POSTS.findIndex((q) => q.slug === p.slug) !== i);
if (dupe) throw new Error(`blog: two posts use the slug ${dupe.slug}`);

/** Live posts at `now`, newest first. */
export const livePosts = (now = Date.now(), posts = POSTS) => posts.filter((p) => isLive(p, now));
