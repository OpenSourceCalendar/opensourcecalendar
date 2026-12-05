// Tell Bing (and Copilot) about new or edited live posts, once each. Runs from the cron at the top of each hour,
// only where INDEXNOW = "on" (production's config; never staging or a self-hosted copy).
import { SITE_ORIGIN } from "../site/layout";
import type { Bindings } from "../types";
import { livePosts, type Post } from "./posts";

export const INDEXNOW_KEY = "6856c43729d04d0052ffd38b0366a01d"; // also served at /<key>.txt (site/routes.ts)

export async function pingNewPosts(env: Bindings, now = Date.now(), posts?: Post[], fetcher: typeof fetch = fetch): Promise<number> {
  if (env.INDEXNOW !== "on" || env.MARKETING_SITE !== "on") return 0;
  const todo: Post[] = [];
  for (const p of livePosts(now, posts)) {
    const seen = await env.DB.prepare("SELECT 1 FROM blog_pings WHERE slug = ? AND updated = ?").bind(p.slug, p.updated).first();
    if (!seen) todo.push(p);
  }
  if (!todo.length) return 0;
  const res = await fetcher("https://api.indexnow.org/indexnow", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host: new URL(SITE_ORIGIN).host, key: INDEXNOW_KEY, keyLocation: `${SITE_ORIGIN}/${INDEXNOW_KEY}.txt`, urlList: todo.map((p) => `${SITE_ORIGIN}/blog/${p.slug}`) }),
  });
  if (!res.ok) { // try again next hour
    console.log(JSON.stringify({ event: "indexnow_rejected", status: res.status }));
    return 0;
  }
  await env.DB.batch(todo.map((p) => env.DB.prepare("INSERT OR IGNORE INTO blog_pings (slug, updated, pinged_at) VALUES (?, ?, ?)").bind(p.slug, p.updated, now)));
  return todo.length;
}
