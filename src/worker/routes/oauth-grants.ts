// Connected apps: the AI apps this sign-in has allowed (OAuth grants), and Disconnect. Hosted sign-ins and self-hosted
// installs only, as for MCP keys (a host app's session gets 404). A connection belongs to the sign-in, not to the
// calendar open in the browser: no requireCalendar, and X-Client / X-Member are never read.
import { Hono } from "hono";
import { HOSTED_APP, STANDALONE_APP } from "../auth";
import { notFound } from "../lib/http";
import { loopback, redirectHost } from "../oauth/redirects";
import type { AppEnv } from "../types";

export const oauthGrants = new Hono<AppEnv>();
oauthGrants.use("*", async (c, next) => {
  if (c.var.app.id !== HOSTED_APP && c.var.app.id !== STANDALONE_APP) return notFound(c);
  await next();
});

type Row = { id: string; redirect_uri: string; name: string; scope: string; created_at: number; last_used_at: number | null };
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

/** Live connections that got a token (one never finished isn't an app that works), newest first. */
oauthGrants.get("/", async (c) => {
  const rows = (await c.env.DB.prepare(
    `SELECT g.id, g.redirect_uri, COALESCE(k.name, '') AS name, g.scope, g.created_at, g.last_used_at
     FROM oauth_grants g LEFT JOIN oauth_clients k ON k.id = g.client_id
     WHERE g.app_id = ? AND g.user_id = ? AND g.revoked_at IS NULL AND g.first_token_at IS NOT NULL
     ORDER BY g.created_at DESC, g.id`,
  ).bind(c.var.app.id, c.var.userId).all<Row>()).results;
  return c.json({
    grants: rows.map((g) => ({
      // The site the app sends people back to leads, as on the Allow page: an app's name is whatever it chose.
      id: g.id, site: loopback(g.redirect_uri) ? "local" : redirectHost(g.redirect_uri), name: g.name, scope: g.scope,
      created_at: iso(g.created_at), last_used_at: iso(g.last_used_at),
    })),
  });
});

/** Revokes the connection; its tokens stop working at once. One answer for another sign-in's, unknown and already gone. */
oauthGrants.delete("/:id", async (c) => {
  const done = await c.env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND app_id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(Date.now(), c.req.param("id"), c.var.app.id, c.var.userId).run();
  if (done.meta.changes !== 1) return notFound(c);
  return c.body(null, 204);
});
