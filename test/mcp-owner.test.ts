import { describe, expect, it } from "vitest";
import { adminCall, billingEnv, clientCalendar, clientUser, hostedAccount, setBilling } from "./stripe-fake";
import { tool, toolNames } from "./mcp-helpers";

export const json = async <T>(res: Response) => (await res.json()) as T;
export type Env = ReturnType<typeof billingEnv>;
const BOOKING = ["book", "cancel_booking", "find_bookings", "find_open_times", "get_booking", "get_business", "reschedule_booking"];
const OWNER = [
  "add_customer", "block_days", "block_time", "book_for_customer", "clear_day_hours", "create_service", "find_customers", "get_booking_details",
  "get_calendar", "get_customer", "get_hours", "list_blocked_time", "list_bookings", "list_clients", "list_services", "list_team",
  "reassign_booking", "set_day_hours", "set_weekly_hours", "unblock", "update_booking", "update_customer", "update_service", "update_team_member",
];

/** A hosted account on White-label with a bookable calendar (or client), a service, and a key of the given kind. */
export async function account(env: Env, scope: "booking" | "full" = "full", client?: string, existing?: { userId: string; token: string; calendarId: string }) {
  const a = existing ?? (await hostedAccount(env));
  await setBilling(env, a.userId, { plan: "white_label", status: "active" });
  const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, open: true, start_min: 540, end_min: 1020, breaks: [] }));
  await adminCall(env, a.token, "/availability/weekly", { method: "PUT", json: { days }, client });
  await adminCall(env, a.token, "/calendar", { method: "PATCH", json: { rules: { min_notice_min: 0, max_days_ahead: 730 } }, client });
  const service = await json<{ id: string }>(await adminCall(env, a.token, "/services", { method: "POST", json: { name: "Call", duration_min: 30 }, client }));
  const date = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const slots = (await json<{ slots: string[] }>(await adminCall(env, a.token, `/slots?service_id=${service.id}&date=${date}`, { client }))).slots;
  const { key } = await json<{ key: string }>(await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: "k", scope }, client }));
  return { ...a, serviceId: service.id, date, slots, auth: { Authorization: `Bearer ${key}` } };
}

describe("full-access keys", () => {
  // Passes once Tasks 3 and 4 add the tools.
  it.skip("a full key gets the booking tools and the owner tools; a booking-only key only the booking tools", async () => {
    const env = billingEnv();
    const full = await account(env, "full");
    const plain = await account(env, "booking");
    expect(await toolNames(env, "/mcp", full.auth)).toEqual([...BOOKING, ...OWNER].sort());
    expect(await toolNames(env, "/mcp", plain.auth)).toEqual(BOOKING);
    // Not listed and not callable: the SDK answers an unknown tool with an error result.
    expect((await tool(env, "/mcp", "list_services", {}, plain.auth)).isError).toBe(true);
  });

  it("offers nothing that deletes a customer, a service, a person or a client", async () => {
    const env = billingEnv();
    const a = await account(env);
    const names = await toolNames(env, "/mcp", a.auth);
    expect(names.filter((n) => /delete|remove|invite|billing|password/.test(n))).toEqual([]);
  });

  it("list_services reads the key's own calendar through the owner API", async () => {
    const env = billingEnv();
    const a = await account(env);
    const r = await tool(env, "/mcp", "list_services", {}, a.auth);
    expect((r.structuredContent!.services as { id: string; name: string }[]).map((s) => s.id)).toEqual([a.serviceId]);
  });
});
