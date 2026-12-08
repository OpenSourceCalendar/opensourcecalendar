// The owner API (the routes the admin screens use), callable in-process as the sign-in a key acts for. Not mounted
// anywhere: the only way in is own(), which the owner tools call with a path they build themselves. The caller is
// attached to the Request object itself, so nothing in a header, a query or a body can claim to be someone.
import { Hono } from "hono";
import type { Caller } from "../auth";
import { mountApi } from "../api";
import { clients } from "../routes/clients";
import type { AppEnv } from "../types";
import type { Door } from "./tools";

const callers = new WeakMap<Request, Caller>();

const ownerApi = new Hono<AppEnv>();
ownerApi.use("*", async (c, next) => {
  const who = callers.get(c.req.raw);
  if (!who) return c.json({ error: "unauthorized" }, 401);
  c.set("app", { id: who.appId, name: "MCP" });
  c.set("userId", who.userId);
  // Read live by the key door on this same request: a client's or member's sign-in opens its own calendar only.
  c.set("clientCalendarId", who.clientCalendarId);
  c.set("sessionIssuedAt", 0);
  c.set("sessionVersion", 0);
  await next();
});
mountApi(ownerApi);
ownerApi.route("/clients", clients);

/** Which calendar a tool call is about. A key made for one client stays in that client. */
export type Target = { member_id?: string; client_id?: string };

export type OwnResult = { status: number; body: Record<string, unknown> };

/**
 * Calls one owner route as the key's sign-in. `member_id` and `client_id` become X-Member and X-Client, so
 * requireCalendar decides what this caller may open, by the same rule as a sign-in. Returns null when the call names
 * a client other than the one the key was made for.
 */
export async function own(door: Door, target: Target, path: string, init: { method?: string; json?: unknown } = {}): Promise<OwnResult | null> {
  if (!door.caller) return { status: 401, body: { error: "unauthorized" } };
  if (door.keyClientId && target.client_id && target.client_id !== door.keyClientId) return null;
  const client = door.keyClientId ?? target.client_id;
  const headers: Record<string, string> = {};
  if (client) headers["X-Client"] = client;
  if (target.member_id) headers["X-Member"] = target.member_id;
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  const request = new Request(`${door.origin}${path}`, {
    method: init.method ?? (init.json !== undefined ? "POST" : "GET"), headers,
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  callers.set(request, door.caller);
  // Marks the call as the MCP's, as the booking tools' copy of the environment does: the routes then say whether the customer was told.
  const res = await ownerApi.fetch(request, { ...door.env, MCP_SOURCE: "mcp_owner" }, door.ctx);
  const body = res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Record<string, unknown>);
  return { status: res.status, body };
}
