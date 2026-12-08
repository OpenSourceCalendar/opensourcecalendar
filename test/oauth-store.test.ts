import { describe, expect, it } from "vitest";
import {
  CODE_TTL, MAX_GRANTS, PREFIX, REQUEST_TTL, createRequest, findCode, findGrant, findRequest, findToken, getClient, insertClient,
  insertCode, insertGrant, newTokenPair, revokeGrant, revokeSameGrant, useCode, useRequest, type NewGrant,
} from "../src/worker/oauth/store";
import { cleanUpOAuth } from "../src/worker/accounts/store";
import { sha256Hex } from "../src/worker/lib/ids";
import { removeSignIn } from "../src/worker/accounts/client-users";
import { billingEnv, clientCalendar, clientUser, hostedAccount } from "./stripe-fake";
import { testEnv, uniq } from "./helpers";

const db = () => testEnv.DB;
const MIN = 60_000;
const DAY = 86_400_000;

async function client(createdAt = Date.now()) {
  const id = `oc_${uniq()}`;
  await insertClient(db(), { id, kind: "dcr", name: "Test app", redirect_uris: ["https://app.example.test/cb"], fetched_at: null, failed_at: null }, createdAt);
  return id;
}

const grantFor = (clientId: string, userId = `usr_${uniq()}`, resource = "https://book.example.test/mcp"): NewGrant => ({
  clientId, appId: "app_hosted", userId, scope: "calendar", resource, redirectUri: "https://app.example.test/cb",
});

/** A grant with a code, made the way consent will: one batch. Returns the grant id and the code. */
async function grantWithCode(g: NewGrant, now = Date.now()) {
  const id = `og_${uniq()}`;
  const { code, statement } = await insertCode(db(), id, { clientId: g.clientId, redirectUri: g.redirectUri, resource: g.resource, codeChallenge: "c".repeat(43) }, now);
  await db().batch([revokeSameGrant(db(), g, now), insertGrant(db(), id, g, now), statement]);
  return { id, code };
}

/** A grant that has been through the code exchange: a first token pair. */
async function liveGrant(g: NewGrant, now = Date.now()) {
  const { id } = await grantWithCode(g, now);
  const pair = await newTokenPair(db(), id, null, now);
  await db().batch(pair.statements);
  return { id, ...pair };
}

describe("oauth store", () => {
  it("a pending request is used once, even by two calls at once, and not after it expires", async () => {
    const now = Date.now();
    const cid = await client();
    const fields = { client_id: cid, redirect_uri: "https://app.example.test/cb", state: "s1", code_challenge: "x".repeat(43), scope: "bookings" as const, resource: "https://book.example.test/mcp" };
    const id = await createRequest(db(), fields, now);
    expect(id.startsWith(PREFIX.request)).toBe(true);
    expect(await findRequest(db(), id, now)).toMatchObject({ ...fields, expires_at: now + REQUEST_TTL, used_at: null });

    const both = await Promise.all([useRequest(db(), id, now), useRequest(db(), id, now)]);
    expect(both.filter((r) => r !== null)).toHaveLength(1);
    expect(both.find((r) => r)).toMatchObject(fields);
    expect(await findRequest(db(), id, now)).toBeNull();

    const late = await createRequest(db(), fields, now);
    expect(await findRequest(db(), late, now + REQUEST_TTL + 1)).toBeNull();
    expect(await useRequest(db(), late, now + REQUEST_TTL + 1)).toBeNull();
    expect(await useRequest(db(), "orq_unknown", now)).toBeNull();
  });

  it("a code is used once; the second use says which grant it belonged to", async () => {
    const now = Date.now();
    const g = grantFor(await client());
    const { id, code } = await grantWithCode(g, now);
    expect(code.startsWith(PREFIX.code)).toBe(true);

    const both = await Promise.all([useCode(db(), code, now), useCode(db(), code, now)]);
    const won = both.filter((r) => r && "code" in r);
    expect(won).toHaveLength(1);
    expect(won[0]).toEqual({ code: expect.objectContaining({ grant_id: id, client_id: g.clientId, redirect_uri: g.redirectUri, resource: g.resource }) });
    expect(both.filter((r) => r && "reused" in r)).toEqual([{ reused: id }]);
    expect(await useCode(db(), code, now)).toEqual({ reused: id });
    expect(await useCode(db(), "oac_unknown", now)).toBeNull();

    const late = await grantWithCode(grantFor(g.clientId), now);
    expect(await useCode(db(), late.code, now + CODE_TTL + 1)).toBeNull();
    // A used code is not looked up past its expiry either.
    expect(await useCode(db(), code, now + CODE_TTL + 1)).toBeNull();
  });

  it("findCode reads a code's row, used or not, but never past its expiry", async () => {
    const now = Date.now();
    const g = grantFor(await client());
    const { id, code } = await grantWithCode(g, now);
    expect(await findCode(db(), code, now)).toMatchObject({ grant_id: id, client_id: g.clientId, redirect_uri: g.redirectUri, resource: g.resource, used_at: null });
    // Reading changes nothing: the code is still there to use.
    expect(await useCode(db(), code, now)).toMatchObject({ code: { grant_id: id } });
    expect(await findCode(db(), code, now)).toMatchObject({ grant_id: id, used_at: now });
    expect(await findCode(db(), code, now + CODE_TTL)).toBeNull();
    expect(await findCode(db(), "oac_unknown", now)).toBeNull();
  });

  it("a code is only stored with its grant: none for a grant over the cap", async () => {
    const now = Date.now();
    const cid = await client();
    const userId = `usr_${uniq()}`;
    for (let i = 0; i < MAX_GRANTS; i++) await liveGrant(grantFor(cid, userId, `https://h${i}.example.test/mcp`), now);
    const over = await grantWithCode(grantFor(cid, userId, "https://over.example.test/mcp"), now);
    expect(await findGrant(db(), over.id)).toBeNull();
    expect(await useCode(db(), over.code, now)).toBeNull();
    // Unfinished grants (no token yet) don't count toward the cap.
    const other = `usr_${uniq()}`;
    for (let i = 0; i < MAX_GRANTS + 1; i++) await grantWithCode(grantFor(cid, other, `https://h${i}.example.test/mcp`), now);
    expect((await db().prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?").bind(other).first<{ n: number }>())!.n).toBe(MAX_GRANTS + 1);
  });

  it("one live grant per app, sign-in and resource: a new Allow replaces the old one, other hosts keep theirs", async () => {
    const now = Date.now();
    const cid = await client();
    const userId = `usr_${uniq()}`;
    const first = await liveGrant(grantFor(cid, userId), now);
    const otherHost = await liveGrant(grantFor(cid, userId, "https://opensourcecalendar.example.test/mcp"), now);
    const second = await liveGrant(grantFor(cid, userId), now + 1);
    expect((await findGrant(db(), first.id))?.revoked_at).toBe(now + 1);
    expect((await findGrant(db(), otherHost.id))?.revoked_at).toBeNull();
    expect(await findGrant(db(), second.id)).toMatchObject({ revoked_at: null, scope: "calendar", first_token_at: now + 1 });
    // The table itself refuses a second live grant for the same three...
    await expect(db().prepare(
      "INSERT INTO oauth_grants (id, client_id, app_id, user_id, scope, resource, redirect_uri, created_at) VALUES (?, ?, 'app_hosted', ?, 'calendar', ?, ?, ?)",
    ).bind(`og_${uniq()}`, cid, userId, "https://book.example.test/mcp", "https://app.example.test/cb", now).run()).rejects.toThrow();
    // ...and insertGrant without the revoke before it inserts nothing rather than throw.
    const lone = await insertGrant(db(), `og_${uniq()}`, grantFor(cid, userId), now).run();
    expect(lone.meta.changes).toBe(0);
    expect((await findGrant(db(), second.id))?.revoked_at).toBeNull();
  });

  it("a token pair is stored as hashes only, tied to its grant, and only while the grant is live", async () => {
    const now = Date.now();
    const cid = await client();
    const req = await createRequest(db(), { client_id: cid, redirect_uri: "https://app.example.test/cb", state: null, code_challenge: "y".repeat(43), scope: "calendar", resource: "https://book.example.test/mcp" }, now);
    const g = grantFor(cid);
    const { id, code } = await grantWithCode(g, now);
    expect((await findGrant(db(), id))?.first_token_at).toBeNull();
    const pair = await newTokenPair(db(), id, null, now);
    await db().batch(pair.statements);
    expect(pair.access.startsWith(PREFIX.access)).toBe(true);
    expect(pair.refresh.startsWith(PREFIX.refresh)).toBe(true);
    expect((await findGrant(db(), id))?.first_token_at).toBe(now);
    expect(await findToken(db(), pair.access)).toMatchObject({ grant_id: id, kind: "access", pair: pair.pair, prev_pair: null, expires_at: now + 3_600_000, first_used_at: null });
    expect(await findToken(db(), pair.refresh)).toMatchObject({ grant_id: id, kind: "refresh", pair: pair.pair, expires_at: now + 60 * DAY, superseded_at: null });

    const next = await newTokenPair(db(), id, pair.pair, now + 1);
    await db().batch(next.statements);
    expect((await findToken(db(), next.access))?.prev_pair).toBe(pair.pair);

    const rows = [];
    for (const t of ["oauth_clients", "oauth_requests", "oauth_grants", "oauth_codes", "oauth_tokens"]) rows.push(...(await db().prepare(`SELECT * FROM ${t}`).all()).results);
    const dump = JSON.stringify(rows);
    for (const secret of [req, code, pair.access, pair.refresh, next.access, next.refresh]) expect(dump).not.toContain(secret);

    await revokeGrant(db(), id, now + 2).run();
    expect((await findGrant(db(), id))?.revoked_at).toBe(now + 2);
    const dead = await newTokenPair(db(), id, next.pair, now + 3);
    await db().batch(dead.statements);
    expect(await findToken(db(), dead.access)).toBeNull();
    expect(await findToken(db(), dead.refresh)).toBeNull();
  });

  it("reads a client back with its redirect addresses", async () => {
    const id = await client(123);
    expect(await getClient(db(), id)).toEqual({
      id, kind: "dcr", name: "Test app", redirect_uris: ["https://app.example.test/cb"], created_at: 123, last_used_at: null, fetched_at: null, failed_at: null,
    });
    expect(await getClient(db(), "oc_unknown")).toBeNull();
  });

  it("the hourly cron cleans up old requests, codes, tokens, grants and clients", async () => {
    const now = Date.now();
    const old = now - 2 * DAY;
    const has = async (table: string, col: string, id: string) => !!(await db().prepare(`SELECT 1 AS x FROM ${table} WHERE ${col} = ?`).bind(id).first());
    const reqFields = (cid: string) => ({ client_id: cid, redirect_uri: "https://app.example.test/cb", state: null, code_challenge: "z".repeat(43), scope: "calendar" as const, resource: "https://book.example.test/mcp" });

    const keptClient = await client(old);
    const oldReq = await createRequest(db(), reqFields(keptClient), now - REQUEST_TTL - 1);
    const newReq = await createRequest(db(), reqFields(keptClient), now);

    // A live grant (keeps its client), an unfinished one past 10 minutes, a fresh unfinished one, one revoked 31 days ago,
    // one whose last refresh token has expired.
    const live = await liveGrant(grantFor(keptClient), now);
    const unfinished = await grantWithCode(grantFor(keptClient), now - 11 * MIN);
    const fresh = await grantWithCode(grantFor(keptClient), now);
    const gone = await liveGrant(grantFor(keptClient), now - 31 * DAY);
    await revokeGrant(db(), gone.id, now - 31 * DAY).run();
    const stale = await liveGrant(grantFor(keptClient), now - 61 * DAY);

    // A used access token past its hour stays while the refresh token it replaced is alive: it is how a replay of that
    // refresh token is told from a retry. Its unused twin goes.
    const swapped = await newTokenPair(db(), live.id, live.pair, now - 2 * 3_600_000);
    await db().batch(swapped.statements);
    await db().prepare("UPDATE oauth_tokens SET first_used_at = ? WHERE token_hash = (SELECT token_hash FROM oauth_tokens WHERE pair = ? AND kind = 'access')").bind(now - 2 * 3_600_000, swapped.pair).run();
    const unusedAccess = await newTokenPair(db(), live.id, live.pair, now - 2 * 3_600_000);
    await db().batch(unusedAccess.statements);
    // Refresh tokens killed by a retry are kept until their own expiry, like any other: one still running, one run out.
    const killedLive = await newTokenPair(db(), live.id, live.pair, now - 2 * DAY);
    const killedOld = await newTokenPair(db(), live.id, live.pair, now - 61 * DAY);
    await db().batch([...killedLive.statements, ...killedOld.statements]);
    for (const t of [killedLive.refresh, killedOld.refresh]) {
      await db().prepare("UPDATE oauth_tokens SET killed_at = ? WHERE token_hash = ?").bind(now - DAY, await sha256Hex(t)).run();
    }

    const lonelyOld = await client(old);
    const lonelyNew = await client(now);
    await cleanUpOAuth(db(), now);

    const hashOf = async (t: string) => (await db().prepare("SELECT token_hash FROM oauth_tokens WHERE pair = ? AND kind = 'access'").bind(t).first<{ token_hash: string }>())?.token_hash;
    expect(await findRequest(db(), newReq, now)).not.toBeNull();
    expect(await has("oauth_requests", "id_hash", await sha256Hex(oldReq))).toBe(false);

    expect(await findGrant(db(), live.id)).toMatchObject({ revoked_at: null });
    expect(await findGrant(db(), unfinished.id)).toBeNull();
    expect(await findGrant(db(), fresh.id)).not.toBeNull();
    expect(await useCode(db(), unfinished.code, now - 11 * MIN)).toBeNull(); // its code went with it
    expect(await findGrant(db(), gone.id)).toBeNull();
    expect(await findToken(db(), gone.refresh)).toBeNull();
    expect((await findGrant(db(), stale.id))?.revoked_at).toBe(now);
    expect(await findToken(db(), stale.refresh)).toBeNull();

    expect(await findToken(db(), live.refresh)).not.toBeNull();
    expect(await hashOf(swapped.pair)).toBeDefined();
    expect(await hashOf(unusedAccess.pair)).toBeUndefined();
    expect(await findToken(db(), killedLive.refresh)).toMatchObject({ killed_at: now - DAY });
    expect(await findToken(db(), killedOld.refresh)).toBeNull();

    expect(await has("oauth_clients", "id", keptClient)).toBe(true);
    expect(await has("oauth_clients", "id", lonelyOld)).toBe(false);
    expect(await has("oauth_clients", "id", lonelyNew)).toBe(true);
  });

  it("removing a sign-in deletes its grants and their codes and tokens, and no one else's", async () => {
    const env = billingEnv();
    const a = await hostedAccount(env);
    const c = await clientCalendar(env, a.userId);
    const u = await clientUser(env, c.calendarId);
    const cid = await client();
    const mine = await liveGrant(grantFor(cid, u.userId));
    const myCode = await grantWithCode(grantFor(cid, u.userId, "https://other.example.test/mcp"));
    const theirs = await liveGrant(grantFor(cid, a.userId));

    await removeSignIn(env.DB, c.calendarId, Date.now());
    expect(await findGrant(db(), mine.id)).toBeNull();
    expect(await findGrant(db(), myCode.id)).toBeNull();
    expect(await findToken(db(), mine.access)).toBeNull();
    expect(await findToken(db(), mine.refresh)).toBeNull();
    expect(await useCode(db(), myCode.code, Date.now())).toBeNull();
    expect(await findGrant(db(), theirs.id)).not.toBeNull();
    expect(await findToken(db(), theirs.access)).not.toBeNull();
  });
});
