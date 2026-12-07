import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { serveMcp } from "../src/worker/mcp/serve";

const raw = (body: string) =>
  new Request("https://book.example.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body,
  });
const post = (method: string, params: unknown = {}) => raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));

function hello() {
  const server = new McpServer({ name: "Test", version: "1.0.0" });
  server.registerTool("hello", { description: "Says hello", inputSchema: { name: z.string() } },
    async ({ name }) => ({ content: [{ type: "text", text: `Hello, ${name}!` }], structuredContent: { name } }));
  return server;
}

describe("serveMcp", () => {
  it("lists tools without a session (stateless), as plain JSON", async () => {
    const res = await serveMcp(post("tools/list"), hello());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toEqual(["hello"]);
  });

  it("calls a tool", async () => {
    const res = await serveMcp(post("tools/call", { name: "hello", arguments: { name: "Ann" } }), hello());
    const body = (await res.json()) as { result: { content: { text: string }[]; structuredContent: { name: string } } };
    expect(body.result.content[0].text).toBe("Hello, Ann!");
    expect(body.result.structuredContent).toEqual({ name: "Ann" });
  });

  it("refuses a batch: the doors count one request, not up to 100", async () => {
    const one = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    const res = await serveMcp(raw(JSON.stringify([one, { ...one, id: 2 }])), hello());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "batch_not_supported" });
  });

  it("refuses a body that isn't JSON, and one that is too long", async () => {
    const bad = await serveMcp(raw("{nope"), hello());
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_json" });
    const long = await serveMcp(raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(1_000_000) } })), hello());
    expect(long.status).toBe(413);
    expect(await long.json()).toEqual({ error: "too_large" });
  });

  it("refuses a GET (no stream in stateless mode)", async () => {
    expect((await serveMcp(new Request("https://book.example.test/mcp"), hello())).status).toBe(405);
  });

  it("answers a browser's preflight", async () => {
    const res = await serveMcp(new Request("https://book.example.test/mcp", { method: "OPTIONS" }), hello());
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("authorization");
  });
});
