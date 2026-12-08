import { describe, expect, it } from "vitest";
import { findKey } from "../src/worker/mcp/keys";
import { removeSignIn } from "../src/worker/accounts/client-users";
import { adminCall, billingEnv, clientCalendar, clientUser, hostedAccount, setBilling } from "./stripe-fake";
import { call, newOwner } from "./helpers";
import { app } from "../src/worker/index";

type Key = { id: string; name: string; scope: string; created_at: string; last_used_at: string | null };
const json = async <T>(res: Response) => (await res.json()) as T;

describe("MCP keys", () => {
  it("is made once, listed without the key, and revoked", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const made = await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "Front desk agent" } });
    expect(made.status).toBe(201);
    const { id, key } = await json<{ id: string; key: string }>(made);
    expect(key).toMatch(/^cal_[A-Za-z0-9_-]{43}$/);

    const list = await json<{ keys: Key[] }>(await adminCall(env, a.token, "/mcp-keys"));
    expect(list.keys).toHaveLength(1);
    expect(list.keys[0]).toMatchObject({ id, name: "Front desk agent", scope: "booking", last_used_at: null });
    expect(JSON.stringify(list)).not.toContain(key);

    expect((await findKey(env.DB, key))?.id).toBe(id);
    expect((await adminCall(env, a.token, `/mcp-keys/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(await findKey(env.DB, key)).toBeNull();
    expect((await json<{ keys: Key[] }>(await adminCall(env, a.token, "/mcp-keys"))).keys).toHaveLength(0);
  });

  it("stores only a hash", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const { key } = await json<{ key: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "x" } }));
    const rows = await env.DB.prepare("SELECT * FROM mcp_keys WHERE user_id = ?").bind(a.userId).all();
    expect(JSON.stringify(rows.results)).not.toContain(key);
  });

  it("stops at 10 keys, and needs a name", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    expect((await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: " " } })).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: `k${i}` } })).status).toBe(201);
    const over = await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "k11" } });
    expect(over.status).toBe(409);
    expect(await json(over)).toEqual({ error: "too_many_keys" });
  });

  it("counts the 10 per calendar: an agency's own keys don't use up a client's", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const client = await clientCalendar(env, a.userId);
    for (let i = 0; i < 10; i++) expect((await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: `k${i}` } })).status).toBe(201);
    expect((await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "client's" }, client: client.calendarId })).status).toBe(201);
    expect((await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "k11" } })).status).toBe(409);
  });

  it("an agency's key made with a client open belongs to that client, and is listed only there", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const client = await clientCalendar(env, a.userId);
    const made = await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "Client agent" }, client: client.calendarId });
    const { key } = await json<{ key: string }>(made);
    expect((await findKey(env.DB, key))?.client_id).toBe(client.calendarId);
    expect((await json<{ keys: Key[] }>(await adminCall(env, a.token, "/mcp-keys", { client: client.calendarId }))).keys).toHaveLength(1);
    expect((await json<{ keys: Key[] }>(await adminCall(env, a.token, "/mcp-keys"))).keys).toHaveLength(0);
  });

  it("one account can't revoke another's key", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const b = await hostedAccount(env);
    const { id, key } = await json<{ id: string; key: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "a" } }));
    expect((await adminCall(env, b.token, `/mcp-keys/${id}`, { method: "DELETE" })).status).toBe(404);
    expect(await findKey(env.DB, key)).not.toBeNull();
  });

  it("a client's own sign-in makes keys for its own calendar, and they go when the sign-in is removed", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const client = await clientCalendar(env, a.userId);
    const u = await clientUser(env, client.calendarId);
    const { key } = await json<{ key: string }>(await adminCall(env, u.token, "/mcp-keys", { method: "POST", json: { name: "mine" } }));
    expect((await findKey(env.DB, key))?.user_id).toBe(u.userId);
    await removeSignIn(env.DB, client.calendarId, Date.now());
    expect(await findKey(env.DB, key)).toBeNull();
  });

  it("is not offered to a host app's sessions, or over the host-app API", async () => {
    const owner = await newOwner();
    expect((await call("/api/v1/mcp-keys", { who: owner })).status).toBe(404);
    const session = await json<{ token: string }>(await call("/api/v1/admin-sessions", { method: "POST", who: owner }));
    const res = await call("/api/admin/mcp-keys", { headers: { Authorization: `Session ${session.token}` } });
    expect(res.status).toBe(404);
  });

  it("is not offered for a team member's calendar", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const memberId = `cal_m${Date.now().toString(36)}`;
    await env.DB.prepare(
      `INSERT INTO calendars (id, app_id, external_user_id, account_user_id, slug, time_zone, rules, branding, notifications, created_at, team_calendar_id, member_name)
       VALUES (?, 'app_hosted', ?, ?, ?, 'America/Los_Angeles', '{}', '{}', '{}', ?, ?, 'Sam')`,
    ).bind(memberId, `${a.userId}:${memberId}`, a.userId, `m-${memberId}`, Date.now(), a.calendarId).run();
    const res = await app_request_member(env, a.token, memberId);
    expect(res.status).toBe(403);
  });

  it("a team member's own sign-in makes keys for their own calendar, seen by that sign-in only", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    await setBilling(env, a.userId, { plan: "teams", status: "active" });
    const sam = await json<{ id: string }>(await adminCall(env, a.token, "/team/members", { method: "POST", json: { name: "Sam", email: "" } }));
    const u = await clientUser(env, sam.id); // a users row whose one calendar is Sam's
    const made = await adminCall(env, u.token, "/mcp-keys", { method: "POST", json: { name: "sam's agent" } });
    expect(made.status).toBe(201);
    const { key } = await json<{ key: string }>(made);
    expect(await findKey(env.DB, key)).toMatchObject({ user_id: u.userId, client_id: null });
    expect((await json<{ keys: Key[] }>(await adminCall(env, u.token, "/mcp-keys"))).keys.map((k) => k.name)).toEqual(["sam's agent"]);
    // The owner sees none of Sam's keys, and with Sam's calendar open still gets no keys page.
    expect((await json<{ keys: Key[] }>(await adminCall(env, a.token, "/mcp-keys"))).keys).toHaveLength(0);
    expect((await adminCall(env, a.token, "/mcp-keys", { member: sam.id })).status).toBe(403);
    // Taking Sam's sign-in away takes the key with it.
    await removeSignIn(env.DB, sam.id, Date.now());
    expect(await findKey(env.DB, key)).toBeNull();
  });

  it("makes a full-access key when asked, a booking-only one otherwise, and refuses any other kind", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const full = await json<{ key: string; scope: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "assistant", scope: "full" } }));
    expect(full.scope).toBe("full");
    expect((await findKey(env.DB, full.key))?.scope).toBe("full");
    const plain = await json<{ scope: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "agent" } }));
    expect(plain.scope).toBe("booking");
    expect((await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "x", scope: "admin" } })).status).toBe(400);
    const list = await json<{ keys: { scope: string }[] }>(await adminCall(env, a.token, "/mcp-keys"));
    expect(list.keys.map((k) => k.scope).sort()).toEqual(["booking", "full"]);
  });
});

// X-Member isn't in adminCall's options, so this one request is built by hand.
function app_request_member(env: ReturnType<typeof billingEnv>, token: string, memberId: string) {
  return app.request("https://book.example.test/api/admin/mcp-keys", {
    method: "POST", headers: { Authorization: `Session ${token}`, "X-Member": memberId, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "m" }),
  }, env);
}
