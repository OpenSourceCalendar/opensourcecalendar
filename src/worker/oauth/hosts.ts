// Which hosts the OAuth sign-in serves. The sign-in server (the issuer) is PUBLIC_URL, where a person's sign-in is
// kept; /mcp may be reached on it and, with the website on, on the website's own domain too. Every address handed
// out is absolute: a relative one sent claude.ai into a silent loop.
import { signupOn } from "../accounts/config";
import { SITE_ORIGIN } from "../site/layout";
import type { Bindings } from "../types";

/** OAuth is on where someone can sign in to allow an app: hosted sign-up, or a self-hosted owner password. */
export const oauthOn = (env: Bindings) => signupOn(env) || !!env.OWNER_PASSWORD;

/** The sign-in server's own address: PUBLIC_URL's origin, or the request's on an install without one. */
export const issuer = (env: Bindings, req: Request) => new URL(env.PUBLIC_URL || req.url).origin;

/** Every `resource` (an /mcp address) this install accepts, compared exactly. */
export function resources(env: Bindings, req: Request): string[] {
  const list = [`${issuer(env, req)}/mcp`];
  if (env.PUBLIC_URL && env.MARKETING_SITE === "on") list.push(`${SITE_ORIGIN}/mcp`);
  return list;
}

/** This request's host's own /mcp when OAuth is on and the host is one of the resources; null anywhere else
 * (the old booking domain, workers.dev beside a custom domain), where /mcp stays key-only. */
export function resourceHere(env: Bindings, req: Request): string | null {
  if (!oauthOn(env)) return null;
  const here = `${new URL(req.url).origin}/mcp`;
  return resources(env, req).includes(here) ? here : null;
}
