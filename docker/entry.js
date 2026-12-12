// The Docker version's front door: the same worker, plus what Cloudflare does for it elsewhere
// (creating the tables, and saying where a visitor comes from).
import worker from "./index.js";
import { migrations } from "./migrations.js";

let ready;
/** Applies new migrations once per start, each with its record in one transaction. */
const prepare = (env) => (ready ??= migrate(env.DB).catch((err) => {
  ready = undefined;
  throw err;
}));

async function migrate(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)").run();
  const done = new Set((await db.prepare("SELECT name FROM d1_migrations").all()).results.map((r) => r.name));
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    await db.batch([...m.statements.map((s) => db.prepare(s)), db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(m.name)]);
    console.log(`database updated: ${m.name}`);
  }
}

/**
 * The request as the app expects it. Anyone can send these headers, so a visitor's own are never believed: the address
 * is the connection's, or with TRUST_PROXY=1 the last one the proxy in front added.
 */
function incoming(request, env) {
  const headers = new Headers(request.headers);
  const url = new URL(request.url);
  let ip = (request.cf?.clientIp ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (env.TRUST_PROXY === "1") {
    ip = (headers.get("X-Forwarded-For") ?? "").split(",").pop().trim() || ip;
    if (headers.get("X-Forwarded-Proto") === "https") url.protocol = "https:";
  }
  headers.delete("CF-Connecting-IP");
  if (ip) headers.set("CF-Connecting-IP", ip);
  return new Request(url, new Request(request, { headers }));
}

export default {
  async fetch(request, env, ctx) {
    await prepare(env);
    return worker.fetch(incoming(request, env), env, ctx);
  },
  async scheduled(event, env, ctx) {
    await prepare(env);
    return worker.scheduled(event, env, ctx);
  },
};
