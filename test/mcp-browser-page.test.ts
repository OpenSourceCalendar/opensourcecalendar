// An MCP address opened in a browser shows a short page; AI apps get exactly what they got before.
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "../src/worker/index";
import { call, newOwner, testEnv } from "./helpers";

const open = (path: string, headers: Record<string, string>) => app.request(`https://book.example.test${path}`, { headers }, testEnv, createExecutionContext());
const BROWSER = { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

describe("an MCP address in a browser", () => {
  it("names the business (escaped), shows the address and links its booking page, without naming us", async () => {
    const who = await newOwner();
    await call("/api/v1/calendar", { method: "PATCH", who, json: { branding: { business_name: "Tom & <b>Sons</b>", color: "#123456" } } });
    const res = await open(`/mcp/book/${who.slug}`, BROWSER);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`https://book.example.test/mcp/book/${who.slug}`);
    expect(html).toContain(`href="/book/${who.slug}"`);
    expect(html).toContain("#123456");
    expect(html).not.toContain("<b>Sons");
    expect(html).not.toMatch(/open source calendar/i);
    // Closed by the business, or no such business: nothing to show.
    await call("/api/v1/calendar", { method: "PATCH", who, json: { rules: { mcp_public: false } } });
    expect((await open(`/mcp/book/${who.slug}`, BROWSER)).status).toBe(404);
    expect((await open("/mcp/book/no-such-business", BROWSER)).status).toBe(404);
  });

  it("the owner's address says to sign in", async () => {
    const res = await open("/mcp", BROWSER);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("sign in and click Allow");
  });

  it("changes nothing for AI apps", async () => {
    const who = await newOwner();
    for (const Accept of ["text/event-stream", "application/json, text/event-stream", "*/*"]) {
      expect((await open(`/mcp/book/${who.slug}`, { Accept })).status).toBe(405);
      expect((await open("/mcp", { Accept })).status).toBe(401);
    }
    expect((await open("/mcp", { ...BROWSER, Authorization: "Bearer cal_nope" })).status).toBe(401);
  });
});
