// Helpers for the OAuth tests. Every call sends a random CF-Connecting-IP: the endpoints limit per address, and
// without one every call in a file would share the same address and run into those limits.
import { app } from "../src/worker/index";
import { sha256Hex } from "../src/worker/lib/ids";
import type { Bindings } from "../src/worker/types";
import { testEnv } from "./helpers";

/** A random address in 198.18.0.0/15 (set aside for testing). */
export function randomIp(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
  return `198.${18 + (a & 1)}.${b}.${c}`;
}

type Opts = { env?: Bindings; base?: string; ip?: string; headers?: Record<string, string> };

/** POST /oauth/register with `body` (an object is sent as JSON, a string as is). The raw answer. */
export async function register(body: unknown, opts: Opts = {}): Promise<Response> {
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

/** A fixed PKCE verifier, and its S256 challenge (the default on every startRequest). */
export const VERIFIER = "test-verifier-0123456789-0123456789-0123456789";
export async function challenge(verifier = VERIFIER): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * POST /api/oauth/request, as the Allow page sends it. `fields` go over a good default (code, S256 with VERIFIER's
 * challenge, this install's /mcp); a field set to undefined is left out. A string body is sent as is. The raw answer.
 */
export async function startRequest(env: Bindings, fields: Record<string, unknown> | string, opts: Opts = {}): Promise<Response> {
  const origin = new URL(env.PUBLIC_URL || opts.base || "http://localhost").origin;
  const body = typeof fields === "string" ? fields : JSON.stringify({
    response_type: "code", code_challenge: await challenge(), code_challenge_method: "S256", resource: `${origin}/mcp`, ...fields,
  });
  return app.request(`${opts.base ?? ""}/api/oauth/request`, {
    method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": opts.ip ?? randomIp(), ...opts.headers }, body,
  }, env);
}

/** POST /api/oauth/consent with a session (none when `token` is undefined) and any extra headers. The raw answer. */
export async function consent(env: Bindings, token: string | undefined, body: unknown, headers: Record<string, string> = {}, opts: Opts = {}): Promise<Response> {
  return await app.request(`${opts.base ?? ""}/api/oauth/consent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": opts.ip ?? randomIp(), ...(token && { Authorization: `Session ${token}` }), ...headers },
    body: JSON.stringify(body),
  }, env);
}

/** POST to the token endpoint (or `path`, e.g. /oauth/revoke): `fields` form-encoded (an undefined one is left out), a
 * string sent as is. The raw answer. */
export async function exchange(env: Bindings, fields: Record<string, string | undefined> | string, opts: Opts & { path?: string } = {}): Promise<Response> {
  const form = new URLSearchParams();
  if (typeof fields !== "string") for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, v);
  return await app.request(`${opts.base ?? ""}${opts.path ?? "/oauth/token"}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": opts.ip ?? randomIp(), ...opts.headers },
    body: typeof fields === "string" ? fields : form.toString(),
  }, env);
}

/** This install's /mcp as startRequest's default builds it. */
export const defaultResource = (env: Bindings, base?: string) => `${new URL(env.PUBLIC_URL || base || "http://localhost").origin}/mcp`;

export type Connected = { clientId: string; redirectUri: string; access: string; refresh: string; scope: string; grantId: string; code: string };

/**
 * The whole sign-in as an app and a person do it: registers a client (or uses `opts.client`), starts a request,
 * consents with `session` (a session token), and exchanges the code. Throws unless every step works.
 * `scope` is what the app asks for, `consentScope` what the person picks; `resource` defaults to this install's /mcp.
 */
export async function connect(
  env: Bindings, session: string,
  opts: { client?: { clientId: string; redirectUri: string }; scope?: string; consentScope?: string; resource?: string; base?: string } = {},
): Promise<Connected> {
  const { clientId, redirectUri } = opts.client ?? await registerClient({}, { env, base: opts.base });
  const resource = opts.resource ?? defaultResource(env, opts.base);
  const started = await startRequest(env, { client_id: clientId, redirect_uri: redirectUri, scope: opts.scope, resource }, { base: opts.base });
  if (started.status !== 200) throw new Error(`connect: request ${started.status} ${await started.text()}`);
  const { request } = await started.json<{ request: string }>();
  const allowed = await consent(env, session, { request, allow: true, ...(opts.consentScope && { scope: opts.consentScope }) }, {}, { base: opts.base });
  if (allowed.status !== 200) throw new Error(`connect: consent ${allowed.status} ${await allowed.text()}`);
  const code = new URL((await allowed.json<{ redirect: string }>()).redirect).searchParams.get("code")!;
  const res = await exchange(env, { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: VERIFIER, resource }, { base: opts.base });
  if (res.status !== 200) throw new Error(`connect: token ${res.status} ${await res.text()}`);
  const body = await res.json<{ access_token: string; refresh_token: string; scope: string }>();
  const row = await env.DB.prepare("SELECT grant_id FROM oauth_codes WHERE code_hash = ?").bind(await sha256Hex(code)).first<{ grant_id: string }>();
  return { clientId, redirectUri, access: body.access_token, refresh: body.refresh_token, scope: body.scope, grantId: row!.grant_id, code };
}
