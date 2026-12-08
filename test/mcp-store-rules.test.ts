// What the Claude, ChatGPT and Gemini app directories check on every tool: a title, the four labels, and wording
// with no selling and no orders to the assistant.
import { describe, expect, it } from "vitest";
import { SORRY } from "../src/worker/mcp/tools";
import { WHY } from "../src/worker/mcp/owner-tools";
import { rpc } from "./mcp-helpers";
import { adminCall, billingEnv, hostedAccount, setBilling } from "./stripe-fake";

type Listed = {
  name: string; title?: string; description?: string; inputSchema: unknown;
  annotations?: { title?: string; readOnlyHint?: unknown; destructiveHint?: unknown; idempotentHint?: unknown; openWorldHint?: unknown };
};

// The plan's table: [readOnly, destructive, idempotent, openWorld].
const READ = [true, false, true, false];
const HINTS: Record<string, boolean[]> = {
  ...Object.fromEntries([
    "get_business", "find_open_times", "get_booking", "find_bookings", "list_services", "list_bookings", "get_booking_details", "get_hours",
    "list_blocked_time", "find_customers", "get_customer", "list_team", "get_calendar", "list_clients", "list_reassign_options", "get_setup_links",
  ].map((n) => [n, READ])),
  book: [false, false, false, true], book_for_customer: [false, false, false, true],
  reschedule_booking: [false, true, false, true], update_booking: [false, true, false, true], reassign_booking: [false, true, false, true],
  cancel_booking: [false, true, true, true],
  ...Object.fromEntries(["set_weekly_hours", "set_day_hours", "clear_day_hours", "unblock", "update_service", "update_customer", "update_team_member", "update_calendar"]
    .map((n) => [n, [false, true, true, false]])),
  block_time: [false, false, false, false], block_days: [false, false, false, false], create_service: [false, false, false, false],
  add_customer: [false, false, true, false],
};

const WORDS = [
  /\$\d/, /upgrade/, /subscribe/, /subscription/, /free trial/, /\btrial\b/, /pricing/, /per month/, /\bplan\b/, /Pro plan/, /Teams plan/,
  /Free plan/, /White-label/, /call this/, /use this tool first/, /you must/, /always call/, /first call/, /confirm with/,
].map((w) => new RegExp(w.source, "i"));
const bad = (text: string) => WORDS.filter((w) => w.test(text)).map(String);

async function list(env: ReturnType<typeof billingEnv>, path: string, headers: Record<string, string> = {}): Promise<Listed[]> {
  const res = await rpc(env, path, "tools/list", {}, headers);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { tools: Listed[] } }).result.tools;
}

/** The three doors of one account: the public address, a booking-only key and a full key. */
async function doors() {
  const env = billingEnv();
  const a = await hostedAccount(env);
  // A paid account, so the public door starts open.
  await setBilling(env, a.userId, { plan: "white_label", status: "active" });
  const key = async (scope: string) => {
    const { key } = (await (await adminCall(env, a.token, "/mcp-keys", { method: "POST", json: { name: scope, scope } })).json()) as { key: string };
    return { Authorization: `Bearer ${key}` };
  };
  return {
    public: await list(env, `/mcp/book/${a.slug}`),
    booking: await list(env, "/mcp", await key("booking")),
    full: await list(env, "/mcp", await key("full")),
  };
}

/** Every `description` anywhere in an input schema. */
function descriptions(node: unknown, out: string[] = []): string[] {
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "description" && typeof v === "string") out.push(v);
      else descriptions(v, out);
    }
  }
  return out;
}

/** The string literals of a source file, comments taken out first (a comment is not shown to anyone). */
function literals(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  return code.match(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? [];
}
const SOURCES = import.meta.glob("/src/worker/mcp/{tools,owner-tools}.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("store rules", () => {
  it("every tool on every door has a title, the four labels from the table, and a short unique name", async () => {
    const d = await doors();
    expect(d.public).toHaveLength(6);
    expect(d.booking).toHaveLength(7);
    expect(d.full).toHaveLength(34);
    expect(Object.keys(HINTS).sort()).toEqual(d.full.map((t) => t.name).sort());
    for (const tools of [d.public, d.booking, d.full]) {
      expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
      for (const t of tools) {
        expect(t.name.length, t.name).toBeLessThanOrEqual(64);
        expect(t.title?.trim(), t.name).toBeTruthy();
        expect(t.annotations?.title, t.name).toBe(t.title);
        const a = t.annotations!;
        const hints = [a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint];
        for (const h of hints) expect(typeof h, t.name).toBe("boolean");
        expect(a.readOnlyHint && a.destructiveHint, t.name).toBe(false);
        expect(hints, t.name).toEqual(HINTS[t.name]);
      }
    }
  });

  it("no title, description, input text, canned reply or string in the tool files sells or orders the assistant about", async () => {
    // The list itself works, and leaves field names and "planned" alone.
    expect(bad("Upgrade to the Pro plan for $10 per month")).not.toEqual([]);
    expect(bad("price_cents is planned; the plan_required error")).toEqual([]);

    const d = await doors();
    const texts: [string, string][] = [];
    for (const t of [...d.public, ...d.booking, ...d.full]) {
      texts.push([`${t.name} title`, t.title ?? ""], [`${t.name} annotations.title`, t.annotations?.title ?? ""], [`${t.name} description`, t.description ?? ""]);
      for (const s of descriptions(t.inputSchema)) texts.push([`${t.name} input`, s]);
    }
    for (const [k, v] of Object.entries(SORRY)) texts.push([`SORRY.${k}`, v]);
    for (const [k, v] of Object.entries(WHY)) texts.push([`WHY.${k}`, v]);
    expect(Object.keys(SOURCES)).toHaveLength(2);
    for (const [file, source] of Object.entries(SOURCES)) {
      const found = literals(source);
      expect(found.length, file).toBeGreaterThan(50);
      for (const s of found) texts.push([file, s]);
    }
    expect(texts.filter(([, v]) => bad(v).length).map(([where, v]) => `${where}: ${v}`)).toEqual([]);
  });

  it("a feature the account doesn't include is answered neutrally", () => {
    expect(WHY.plan_required).toBe("This isn't included in this account.");
  });
});
