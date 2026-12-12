// The public demo (DEMO = "on"): everyone may look at the owner's screens and book as a customer; nobody can change
// anything else, no real names are kept, and the nightly reset never touches a database that isn't the demo's.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demoOn } from "../src/worker/demo/demo";
import { resetDemo } from "../src/worker/demo/seed";
import { app } from "../src/worker/index";
import type { Bindings } from "../src/worker/types";
import { call, newOwner, testEnv } from "./helpers";
import { tool } from "./mcp-helpers";

const demoEnv = { ...testEnv, DEMO: "on", OWNER_PASSWORD: undefined, SETUP_TOKEN: "test-setup-token" } as Bindings;
const ask = (path: string, init: { method?: string; json?: unknown; token?: string; headers?: Record<string, string> } = {}, env = demoEnv) =>
  app.request(path, {
    method: init.method ?? "GET",
    headers: { ...init.headers, ...(init.token && { Authorization: `Session ${init.token}` }), ...(init.json !== undefined && { "Content-Type": "application/json" }) },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  }, env);
const json = async (res: Response) => (await res.json()) as any;
const count = async (sql: string) => (await testEnv.DB.prepare(sql).first<{ n: number }>())!.n;

let token = "";
beforeAll(async () => {
  expect(await resetDemo(demoEnv, Date.now())).toBe(true);
  token = (await json(await ask("/api/demo/session", { method: "POST" }))).token;
});

describe("the demo switch", () => {
  it("is off without DEMO, and where real email or billing is set up", () => {
    expect(demoOn(testEnv)).toBe(false);
    expect(demoOn(demoEnv)).toBe(true);
    expect(demoOn({ ...demoEnv, EMAIL_FROM: "a@example.com" } as Bindings)).toBe(false);
    expect(demoOn({ ...demoEnv, STRIPE_SECRET_KEY: "sk_test_x" } as Bindings)).toBe(false);
  });

  it("an ordinary copy has no demo sign-in and no demo mark", async () => {
    expect((await ask("/api/demo/session", { method: "POST" }, testEnv)).status).toBe(404);
    expect((await json(await ask("/api/public/demo-plumbing", {}, testEnv))).demo).toBeUndefined();
  });
});

describe("looking around", () => {
  it("shows a busy agency: team, clients, today's bookings", async () => {
    const get = async (path: string, headers = {}) => json(await ask(`/api/admin${path}`, { token, headers }));
    expect((await get("/calendar")).demo).toBe(true);
    expect((await get("/team")).members.length).toBeGreaterThanOrEqual(2);
    const clients = (await get("/clients")).calendars;
    expect(clients.length).toBeGreaterThanOrEqual(4);
    const from = new Date(Date.now() - 7 * 86400_000).toISOString(), to = new Date(Date.now() + 14 * 86400_000).toISOString();
    for (const c of clients) {
      const { appointments } = await get(`/appointments?from=${from}&to=${to}`, { "X-Client": c.id });
      expect(appointments.length, c.business_name).toBeGreaterThan(3);
    }
  });

  it("client booking pages have no powered-by line", async () => {
    const page = await json(await ask("/api/public/demo-plumbing"));
    expect(page.booking.powered_by).toBe(false);
    expect(page.demo).toBe(true);
  });
});

describe("nothing can be changed", () => {
  it("refuses every kind of owner write, and leaves the data as it was", async () => {
    const before = await count("SELECT COUNT(*) AS n FROM services WHERE deleted_at IS NULL");
    const tries: [string, string, unknown?][] = [
      ["PATCH", "/api/admin/calendar", { branding: { business_name: "Rude" } }], ["POST", "/api/admin/services", { name: "Rude" }],
      ["DELETE", "/api/admin/services/x"], ["PUT", "/api/admin/images/logo", {}], ["POST", "/api/admin/mcp-keys", { name: "k", scope: "full" }],
      ["POST", "/api/admin/clients", {}], ["POST", "/api/admin/team/members", { name: "Rude" }], ["POST", "/api/admin/google/connect"],
      ["POST", "/api/admin/appointments", {}], ["POST", "/api/admin/password", { password: "x" }], ["POST", "/api/admin/sign-out-everywhere"],
      ["POST", "/api/admin/login", { password: "x" }], ["POST", "/mcp", {}], ["POST", "/oauth/register", {}], ["POST", "/api/oauth/request", {}],
      ["POST", "/api/v1/services", {}], ["POST", "/api/waitlist", {}], ["POST", "/api/account/login", {}],
    ];
    for (const [method, path, body] of tries) {
      const res = await ask(path, { method, json: body ?? {}, token });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await json(res)).error).toBe("demo");
    }
    const app = await ask("/api/setup/apps", { method: "POST", json: { name: "x" }, headers: { Authorization: "Bearer test-setup-token" } });
    expect(app.status).toBe(403);
    expect(await count("SELECT COUNT(*) AS n FROM services WHERE deleted_at IS NULL")).toBe(before);
  });
});

describe("booking as a customer", () => {
  it("books with a made-up name, and can move or cancel without leaving any typed text behind", async () => {
    const page = await json(await ask("/api/public/demo-plumbing"));
    const service = page.services[0];
    let start = "";
    for (let d = 2; d < 12 && !start; d++) {
      const date = new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);
      start = (await json(await ask(`/api/public/demo-plumbing/slots?date=${date}&service_id=${service.id}`))).slots[0] ?? "";
    }
    const res = await ask("/api/public/demo-plumbing/book", { method: "POST", json: {
      service_id: service.id, start, first_name: "Realname", last_name: "Secretson", phone: "+1 212 867 5309", email: "real@person.example", note: "private words",
      text_consent: { wording: page.consent_wording },
    } });
    expect(res.status).toBe(201);
    const booked = await json(res);
    expect(JSON.stringify(booked)).not.toMatch(/Realname|Secretson|8675309|867 5309|real@person/);
    const cancel = await ask(`/api/public/manage/${booked.manage_token}/cancel`, { method: "POST", json: { reason: "more private words" } });
    expect(cancel.status).toBe(200);
    for (const table of ["appointments", "customers", "consents", "jobs"]) {
      const { results } = await testEnv.DB.prepare(`SELECT * FROM ${table}`).all();
      expect(JSON.stringify(results), table).not.toMatch(/Realname|Secretson|8675309|real@person|private words/);
    }
  });
});

describe("booking from an AI chat", () => {
  it("works without a sign-in, and keeps no typed name either", async () => {
    const path = "/mcp/book/rose-street-salon";
    const { services } = (await tool(demoEnv, path, "get_business")).structuredContent as any;
    const day = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
    const open = JSON.stringify((await tool(demoEnv, path, "find_open_times", { service_id: services[0].id, from: day(8), to: day(11) })).structuredContent);
    const start = /\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/.exec(open)![0];
    const booked = await tool(demoEnv, path, "book", { service_id: services[0].id, start, first_name: "Realname", phone: "+1 212 867 5309" });
    expect(booked.isError, JSON.stringify(booked)).toBeFalsy();
    const { results } = await testEnv.DB.prepare("SELECT * FROM appointments").all();
    expect(JSON.stringify([booked, results])).not.toMatch(/Realname|8675309/);
  });
});

describe("the nightly reset", () => {
  it("puts everything back and keeps visitors signed in", async () => {
    expect(await count("SELECT COUNT(*) AS n FROM appointments WHERE source != 'phone'")).toBeGreaterThan(0); // visitors' bookings
    const fresh = await count("SELECT COUNT(*) AS n FROM appointments WHERE source = 'phone'");
    await testEnv.DB.prepare("UPDATE calendars SET slug = 'broken' WHERE slug = 'demo-plumbing'").run();
    expect(await resetDemo(demoEnv, Date.now())).toBe(true);
    expect((await ask("/api/public/demo-plumbing")).status).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM appointments")).toBe(fresh);
    expect((await ask("/api/admin/calendar", { token })).status).toBe(200);
  });

  it("refuses when the switch is off, or when anything in the database isn't the demo's", async () => {
    expect(await resetDemo(testEnv, Date.now())).toBe(false);
    const real = await newOwner();
    expect(await resetDemo(demoEnv, Date.now())).toBe(false);
    expect((await call(`/api/public/${real.slug}`)).status).toBe(200);
  });
});
