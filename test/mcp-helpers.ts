import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { app } from "../src/worker/index";
import { testEnv, uniq } from "./helpers";

export const MCP_BASE = "https://book.example.test";
export type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

/** One JSON-RPC call to an MCP address of the app. */
export async function rpc(env: typeof testEnv, path: string, method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await app.request(`${MCP_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "CF-Connecting-IP": `198.51.100.${uniq()}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function tool(env: typeof testEnv, path: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<ToolResult> {
  const res = await rpc(env, path, "tools/call", { name, arguments: args }, headers);
  if (res.status !== 200) throw new Error(`tool ${name}: HTTP ${res.status} ${await res.text()}`);
  return ((await res.json()) as { result: ToolResult }).result;
}

export async function toolNames(env: typeof testEnv, path: string, headers: Record<string, string> = {}): Promise<string[]> {
  const res = await rpc(env, path, "tools/list", {}, headers);
  return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
}
