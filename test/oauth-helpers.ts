// Helpers for the OAuth tests. Every call sends a random CF-Connecting-IP: the endpoints limit per address, and
// without one every call in a file would share the same address and run into those limits.
import { app } from "../src/worker/index";
import type { Bindings } from "../src/worker/types";
import { testEnv } from "./helpers";

/** A random address in 198.18.0.0/15 (set aside for testing). */
export function randomIp(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
  return `198.${18 + (a & 1)}.${b}.${c}`;
}

type Opts = { env?: Bindings; base?: string; ip?: string; headers?: Record<string, string> };

/** POST /oauth/register with `body` (an object is sent as JSON, a string as is). The raw answer. */
export function register(body: unknown, opts: Opts = {}): Promise<Response> {
  return app.request(`${opts.base ?? ""}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": opts.ip ?? randomIp(), ...opts.headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }, opts.env ?? testEnv);
}

export const REDIRECT = "https://app.example/callback";

/** Registers a client and returns its id and first redirect address; throws unless it was a 201. */
export async function registerClient(
  meta: { redirect_uris?: string[]; client_name?: string } = {}, opts: Opts = {},
): Promise<{ clientId: string; redirectUri: string; body: Record<string, unknown> }> {
  const redirectUris = meta.redirect_uris ?? [REDIRECT];
  const res = await register({ client_name: "Test app", ...meta, redirect_uris: redirectUris }, opts);
  if (res.status !== 201) throw new Error(`registerClient failed: ${res.status} ${await res.text()}`);
  const body = await res.json<Record<string, unknown>>();
  return { clientId: body.client_id as string, redirectUri: redirectUris[0], body };
}
