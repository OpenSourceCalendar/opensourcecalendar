// Where an app may send a person back to after Allow or Cancel. The code rides on that address, so a loose rule here
// hands a code to whoever owns the address. Rules: https on any host, or http on this computer only (localhost,
// 127.0.0.1, [::1]); no fragment, no user info, no query parameter named code, state, error, error_description or
// iss (the answer adds those), at most 2000 characters; and the string must be exactly how a URL
// parser writes it, so we and the browser can never read one address two ways ("https://a.example\@b.example",
// "http://127.1/", upper case, a default port spelled out: all refused). Matching is exact, except that a loopback
// address matches on any port (Claude Code and other local apps listen on a new port each time).

const MAX_LENGTH = 2000;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const ANSWER_PARAMS = ["code", "state", "error", "error_description", "iss"];

/** The parsed address when it is one we accept, else null. */
function parse(uri: unknown): URL | null {
  if (typeof uri !== "string" || !uri || uri.length > MAX_LENGTH) return null;
  // Visible ASCII only: no spaces, tabs or line breaks (which a parser silently drops) and no non-ASCII.
  if (!/^[\x21-\x7e]+$/.test(uri) || uri.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.href !== uri || url.username || url.password) return null;
  // An "@" in the authority is user info even when empty ("https://@host/"), which the checks above can't see.
  const authority = uri.slice(url.protocol.length + 2).split(/[/?]/, 1)[0];
  if (authority.includes("@")) return null;
  // The answer adds these after the address's own query: one already there would be read twice, the app's or ours.
  if (ANSWER_PARAMS.some((p) => url.searchParams.has(p))) return null;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname)) return url;
  return null;
}

export const validRedirect = (uri: unknown): uri is string => parse(uri) !== null;

/** An http address on this computer: the only kind that matches on any port. https://localhost is not one. */
export function loopback(uri: string): boolean {
  const url = parse(uri);
  return !!url && url.protocol === "http:";
}

/** The site an address sends the person to (host, with a non-default port), or null for one we don't accept. */
export const redirectHost = (uri: string): string | null => parse(uri)?.host ?? null;

/**
 * Is `given` one of the client's registered addresses? Exact string equality; a loopback address also matches a
 * registered loopback address that differs only in its port. Never for a client that registered no loopback address.
 */
export function redirectMatches(registered: string[], given: string): boolean {
  const url = parse(given);
  if (!url) return false;
  if (registered.includes(given)) return true;
  if (url.protocol !== "http:") return false;
  return registered.some((r) => {
    const reg = parse(r);
    return !!reg && reg.protocol === "http:" && reg.hostname === url.hostname && reg.pathname === url.pathname && reg.search === url.search;
  });
}
