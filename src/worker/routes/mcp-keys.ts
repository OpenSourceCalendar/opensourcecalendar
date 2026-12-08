// Owner screens: make, list and revoke MCP keys. A key is one of two kinds: booking only, or full access (the owner
// tools too). Hosted sign-ins and self-hosted installs only: a host app already has the API, and its users' sessions
// never reach this (404).
import { Hono } from "hono";
import { z } from "zod";
import { HOSTED_APP, requireCalendar, STANDALONE_APP } from "../auth";
import { notFound, parseBody } from "../lib/http";
import { countKeys, createKey, keyJson, listKeys, MAX_KEYS, revokeKey } from "../mcp/keys";
import type { AppEnv } from "../types";

export const mcpKeys = new Hono<AppEnv>();
mcpKeys.use("*", async (c, next) => {
  if (c.var.app.id !== HOSTED_APP && c.var.app.id !== STANDALONE_APP) return notFound(c);
  await next();
});
mcpKeys.use("*", requireCalendar);
// A team member's calendar: the member's own sign-in may make keys for it. The owner looking in (X-Member) may not:
// the owner's own key reaches every member with member_id.
mcpKeys.use("*", async (c, next) => {
  if (c.var.teamCalendar) return c.json({ error: "not_for_members" }, 403);
  await next();
});

type Ctx = { var: AppEnv["Variables"]; req: { header: (name: string) => string | undefined } };
const owner = (c: Ctx) => ({ appId: c.var.app.id, userId: c.var.userId });
/** The client this request has open: when requireCalendar read X-Client, the calendar it opened, not the header's own text. */
const clientOf = (c: Ctx) => (c.var.app.id === HOSTED_APP && !c.var.clientCalendarId && c.req.header("X-Client") ? c.var.calendar.id : null);

mcpKeys.get("/", async (c) => c.json({ keys: (await listKeys(c.env.DB, owner(c), clientOf(c))).map(keyJson) }));

mcpKeys.post("/", async (c) => {
  const body = await parseBody(c, z.object({ name: z.string().trim().min(1).max(60), scope: z.enum(["booking", "full"]).default("booking") }));
  if (!body.ok) return body.response;
  if ((await countKeys(c.env.DB, owner(c), clientOf(c))) >= MAX_KEYS) return c.json({ error: "too_many_keys" }, 409);
  const made = await createKey(c.env.DB, owner(c), clientOf(c), body.data.name, body.data.scope, Date.now());
  return c.json({ id: made.id, key: made.key, name: body.data.name, scope: body.data.scope }, 201);
});

mcpKeys.delete("/:id", async (c) => {
  if (!(await revokeKey(c.env.DB, owner(c), c.req.param("id"), Date.now()))) return notFound(c);
  return c.body(null, 204);
});
