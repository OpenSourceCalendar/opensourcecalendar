// The owner tools: for a full-access key. Like the booking tools they hold no rules: each calls the owner API route
// the admin screens call (mcp/owner-api.ts), and says the answer in a sentence plus the same facts as data.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { own, type OwnResult, type Target } from "./owner-api";
import { fail, ok, type Door, type Result } from "./tools";

/** Every id argument: it goes into a path or a header, so nothing but the characters our ids are made of. */
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** On every owner tool: act in a team member's calendar, or in one White-label client's. */
const Where = {
  member_id: Id.optional().describe("A team member's id (from list_team): act in that person's calendar."),
  client_id: Id.optional().describe("A client's id (from list_clients): act in that client's calendar."),
};
const where = (a: Target): Target => ({ member_id: a.member_id, client_id: a.client_id });

const WHY: Record<string, string> = {
  not_found: "I couldn't find that.",
  calendar_not_found: "I couldn't find that calendar, person or client.",
  unauthorized: "This key can't do that.",
  forbidden: "This sign-in can't do that.",
  plan_required: "The plan this account is on doesn't include that.",
  team_off: "Team features are off for this account, so that person's calendar takes nothing new.",
  not_a_team: "That is a team member's calendar: it has no team of its own.",
  team_service: "That service belongs to the team: change it on the team's calendar.",
  team_setting: "That is set on the team's calendar.",
  slot_unavailable: "That time isn't open.",
  slot_taken: "That time was just taken.",
  not_active: "That booking is cancelled or finished. Un-cancel it first (set its status to booked).",
  person_busy: "That person already has something then.",
  customer_erased: "That customer's details were erased, so the booking can't be handed over.",
  changed_meanwhile: "That booking just changed. Look it up again.",
  customer_exists: "Another customer already has that phone number or email.",
  invalid_input: "Something in that request isn't valid.",
};

/** The route's answer when it worked; otherwise an error result in words. */
function failed(r: OwnResult | null): Result | null {
  if (r === null) return fail("not_found", "This key is for one client only, and that isn't it.");
  if (r.status >= 200 && r.status < 300) return null;
  const error = String(r.body.error ?? "failed");
  return fail(error, WHY[error] ?? "That didn't work.", r.body.issues ? { issues: r.body.issues } : r.body.message ? { message: r.body.message } : {});
}

export function registerOwnerTools(server: McpServer, door: Door): void {
  server.registerTool("list_services", {
    description: "Every service of the calendar, hidden ones included, with ids.",
    inputSchema: { ...Where },
  }, async (a) => {
    const r = await own(door, where(a), "/services");
    const bad = failed(r);
    if (bad) return bad;
    const services = r!.body.services as { name: string; duration_min: number; hidden: boolean }[];
    return ok(`${services.length} services: ${services.map((s) => `${s.name} (${s.duration_min} min${s.hidden ? ", hidden" : ""})`).join(", ") || "none"}.`, { services });
  });
}
