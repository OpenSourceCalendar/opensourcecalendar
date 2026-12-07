import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { serveMcp } from "../src/worker/mcp/serve";

const post = (method: string, params: unknown = {}) =>
  new Request("https://book.example.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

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

  it("refuses a GET (no stream in stateless mode)", async () => {
    expect((await serveMcp(new Request("https://book.example.test/mcp"), hello())).status).toBe(405);
  });

  it("answers a browser's preflight", async () => {
    const res = await serveMcp(new Request("https://book.example.test/mcp", { method: "OPTIONS" }), hello());
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("authorization");
  });
});
