// Finding the app behind a client_id. A registered app (DCR) has an `oc_` id and a row. Otherwise the id may be the
// https address of the app's Client ID Metadata Document (CIMD), which we fetch: a server-side fetch that anyone can
// trigger without signing in, so the address is checked strictly before any fetch, only that one address is ever
// fetched (never a logo or anything else the document names), and the fetch is small, short, never follows a redirect
// and is rate limited. Literal IPs, local names and our own hosts are refused here. The Workers flag
// `global_fetch_strictly_public` (wrangler.toml) sends a fetch to our own zone through the public front door rather
// than straight to the origin; it does not filter names that resolve to private addresses. A deployed worker can't
// reach private addresses anyway; local `wrangler dev` can.
import { readUpTo } from "../lib/http";
import { bump } from "../mcp/limits";
import { SITE_ORIGIN } from "../site/layout";
import type { Bindings } from "../types";
import { issuer } from "./hosts";
import { validRedirect } from "./redirects";
import { getClient, markCimdFailed, saveCimdClient, type ClientRow } from "./store";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A copy this fresh is used without fetching. */
const FRESH = DAY;
/** A failed fetch isn't tried again for this long (ChatGPT's document was down for half an hour in October). */
const FAILURE_MEMORY = 5 * MINUTE;
/** The last good copy stands in for a failed fetch for at most this long. */
const KEEP_GOOD_COPY = 7 * DAY;
const MAX_ADDRESS = 500;
const MAX_DOCUMENT = 10 * 1024;
const TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 10;

/** Document fetches an hour. */
export const CIMD_LIMITS = { perAddress: 60, everywhere: 1000 };

export type FoundClient = Pick<ClientRow, "id" | "kind" | "name" | "redirect_uris">;
export type ClientError = "unknown_client" | "bad_address" | "fetch_failed" | "rate_limited";

/** An app's name is typed by whoever registers it and shown on the Allow page: one line, nothing invisible (no
 * direction marks that reverse the text, no lone surrogates, no blank "filler" letters), at most 2 combining marks in
 * a row (no text stacked over the lines around it), no angle brackets, 80 characters. */
export const cleanName = (name: string) =>
  [...name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Cf}\p{Cs}<>ᅟᅠ⠀ㅤﾠ]/gu, "")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .replace(/\s+/g, " ").trim()].slice(0, 80).join("").trim();

// A DNS name of two or more labels whose last label starts with a letter: never an IP literal (the URL parser reads a
// name ending in a number as IPv4, and IPv6 is in brackets), never a single label, never a trailing dot.
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Names that mean this machine or a private network wherever they resolve.
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "arpa"];

const within = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);

/** The id as an address we may fetch, else null. Exactly how a URL parser writes it, so nothing reads it two ways. */
function documentAddress(env: Bindings, req: Request, id: string): URL | null {
  if (id.length > MAX_ADDRESS || !/^[\x21-\x7e]+$/.test(id) || id.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(id);
  } catch {
    return null;
  }
  if (url.href !== id || url.protocol !== "https:" || url.username || url.password || url.port) return null;
  // An "@" in the authority is user info even when empty ("https://@host/"), which the checks above can't see.
  if (id.slice("https://".length).split(/[/?]/, 1)[0].includes("@")) return null;
  if (url.pathname === "/") return null;
  const host = url.hostname;
  if (!DNS_NAME.test(host) || LOCAL_SUFFIXES.some((s) => within(host, s))) return null;
  // Never one of our own hosts or a name under them: the fetch would come back to this worker.
  const ours = [new URL(issuer(env, req)).hostname, new URL(SITE_ORIGIN).hostname, new URL(req.url).hostname];
  if (ours.some((h) => within(host, h))) return null;
  return url;
}

/** The checked document, or null for anything wrong with the answer or the document. */
async function fetchDocument(id: string): Promise<{ name: string; redirect_uris: string[] } | null> {
  let res: Response;
  try {
    // The global fetch, looked up at call time (tests replace it). No redirects: a 3xx is the answer, and refused.
    res = await fetch(id, {
      method: "GET", redirect: "manual", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  const type = (res.headers.get("Content-Type") ?? "").split(";", 1)[0].trim().toLowerCase();
  const isJson = type === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(type);
  if (res.status !== 200 || !isJson || Number(res.headers.get("Content-Length") ?? 0) > MAX_DOCUMENT) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  let doc: unknown;
  try {
    // At most 10 KB is read, whatever Content-Length said; the time limit covers the read too.
    const bytes = await readUpTo(res.body, MAX_DOCUMENT);
    if (!bytes) return null;
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const { client_id, client_name, redirect_uris, token_endpoint_auth_method } = doc as Record<string, unknown>;
  if (client_id !== id) return null;
  if (!Array.isArray(redirect_uris) || redirect_uris.length < 1 || redirect_uris.length > MAX_REDIRECTS) return null;
  if (!redirect_uris.every(validRedirect)) return null;
  if (client_name !== undefined && typeof client_name !== "string") return null;
  // We serve public clients only; a document that says it signs in some other way is not one of them.
  if (token_endpoint_auth_method !== undefined && token_endpoint_auth_method !== "none") return null;
  return { name: cleanName(client_name ?? ""), redirect_uris };
}

const found = (c: FoundClient) => ({ client: { id: c.id, kind: c.kind, name: c.name, redirect_uris: c.redirect_uris } });

/**
 * The app behind `clientId`, or why there is none. `ipKey` is the caller's hashed address (accounts/attempts `ipKey`),
 * for the per-address fetch limit. A metadata document is fetched only when there is no copy from the last day, no
 * failure in the last 5 minutes and the limits allow; when it can't be, the last good copy stands in for up to 7 days.
 */
export async function findClient(
  env: Bindings, req: Request, clientId: string, ipKey: string, now: number,
): Promise<{ client: FoundClient } | { error: ClientError }> {
  if (clientId.startsWith("oc_")) {
    const row = await getClient(env.DB, clientId);
    return row && row.kind === "dcr" ? found(row) : { error: "unknown_client" };
  }
  if (!/^https?:\/\//i.test(clientId)) return { error: "unknown_client" };
  if (!documentAddress(env, req, clientId)) return { error: "bad_address" };

  const row = await getClient(env.DB, clientId);
  const copy = row?.kind === "cimd" && row.fetched_at !== null ? row : null;
  if (copy && now - copy.fetched_at! < FRESH) return found(copy);
  const fallback = (error: ClientError) => (copy && now - copy.fetched_at! <= KEEP_GOOD_COPY ? found(copy) : { error });
  if (copy?.failed_at != null && now - copy.failed_at < FAILURE_MEMORY) return fallback("fetch_failed");

  // The address first: one that is over its own limit must not use up the hour for everyone. The count for everyone
  // is for ids we have no copy of: a known one is already held to a fetch a day and one try in 5 minutes.
  if ((await bump(env.DB, `cf:ip:${ipKey}`, now)) > CIMD_LIMITS.perAddress) return fallback("rate_limited");
  if (!copy) {
    const all = await bump(env.DB, "cf:all", now);
    if (all > CIMD_LIMITS.everywhere) {
      if (all === CIMD_LIMITS.everywhere + 1) console.warn(JSON.stringify({ event: "oauth_cimd_breaker" }));
      return fallback("rate_limited");
    }
  }

  const doc = await fetchDocument(clientId);
  if (!doc) {
    // Only an address that once gave a good document has a row; a junk address leaves nothing behind.
    if (copy) await markCimdFailed(env.DB, clientId, now);
    return fallback("fetch_failed");
  }
  const client = { id: clientId, kind: "cimd" as const, ...doc };
  await saveCimdClient(env.DB, client, now);
  return found(client);
}
