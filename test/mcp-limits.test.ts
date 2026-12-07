import { describe, expect, it } from "vitest";
import { allowKeyCall, allowKeyLookup, allowPublicRead, allowPublicWrite, bump, LIMITS, publicLimits } from "../src/worker/mcp/limits";
import { cleanUpLinks } from "../src/worker/accounts/store";
import { testEnv, uniq } from "./helpers";

const db = () => testEnv.DB;
const HOUR = 3_600_000;

describe("mcp counters", () => {
  it("counts up within an hour and starts again in the next", async () => {
    const b = `t:${uniq()}`;
    const now = 500_000 * HOUR;
    expect(await bump(db(), b, now)).toBe(1);
    expect(await bump(db(), b, now + 1000)).toBe(2);
    expect(await bump(db(), b, now + HOUR)).toBe(1);
  });

  it("a day counter runs across hours", async () => {
    const b = `t:${uniq()}`;
    const day = 480_000 * HOUR; // a day boundary: 480000 / 24 is whole
    expect(await bump(db(), b, day, "day")).toBe(1);
    expect(await bump(db(), b, day + 5 * HOUR, "day")).toBe(2);
    expect(await bump(db(), b, day + 24 * HOUR, "day")).toBe(1);
  });

  it("the public numbers follow the business's hourly setting", () => {
    expect(publicLimits(60)).toEqual({ calendarHour: 60, calendarDay: 100, addressHour: 20 });
    expect(publicLimits(300)).toEqual({ calendarHour: 300, calendarDay: 500, addressHour: 100 });
  });

  it("public writes stop at the per-address number for that business", async () => {
    const cal = `cal_${uniq()}`, ip = `ip_${uniq()}`, now = Date.now();
    for (let i = 0; i < 20; i++) expect(await allowPublicWrite(db(), cal, ip, 60, now)).toBe(true);
    expect(await allowPublicWrite(db(), cal, ip, 60, now)).toBe(false);
    // Another address is still fine for the same business.
    expect(await allowPublicWrite(db(), cal, `ip_${uniq()}`, 60, now)).toBe(true);
  });

  it("one address can't sweep many businesses", async () => {
    const ip = `ip_${uniq()}`, now = Date.now();
    expect(await allowPublicWrite(db(), `cal_${uniq()}`, ip, 60, now)).toBe(true);
    await db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:pw:ip:${ip}x`, Math.floor(now / HOUR), LIMITS.addressAllCalendars).run();
    expect(await allowPublicWrite(db(), `cal_${uniq()}`, `${ip}x`, 60, now)).toBe(false);
  });

  it("public writes stop everywhere at the platform's own number", async () => {
    const now = 600_000 * HOUR; // an hour of its own: this counter is shared by every other test
    expect(await allowPublicWrite(db(), `cal_${uniq()}`, `ip_${uniq()}`, 60, now)).toBe(true);
    await db().prepare("UPDATE mcp_counters SET n = ? WHERE bucket = 'h:pw:all' AND hour = ?").bind(LIMITS.publicWritesEverywhere, 600_000).run();
    const cal = `cal_${uniq()}`;
    expect(await allowPublicWrite(db(), cal, `ip_${uniq()}`, 60, now)).toBe(false);
    // Stopped before the business's own counters.
    expect(await db().prepare("SELECT n FROM mcp_counters WHERE bucket = ?").bind(`h:pw:cal:${cal}`).first()).toBeNull();
  });

  it("reads, key calls and key lookups stop at their limits", async () => {
    const now = Date.now();
    const full = (bucket: string, n: number) =>
      db().prepare("INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, ?)").bind(`h:${bucket}`, Math.floor(now / HOUR), n).run();
    const key = `key_${uniq()}`, ip = `ip_${uniq()}`, cal = `cal_${uniq()}`;
    expect(await allowKeyCall(db(), key, now)).toBe(true);
    await full(`k:${key}x`, LIMITS.keyCalls);
    expect(await allowKeyCall(db(), `${key}x`, now)).toBe(false);
    await full(`kl:${key}`, LIMITS.keyLookups);
    expect(await allowKeyLookup(db(), key, now)).toBe(false);
    expect(await allowPublicRead(db(), cal, ip, now)).toBe(true);
    // An address's reads are counted per business: AI apps share a few addresses.
    await full(`pr:ip:${ip}x:${cal}`, LIMITS.readsPerAddress);
    expect(await allowPublicRead(db(), cal, `${ip}x`, now)).toBe(false);
    expect(await allowPublicRead(db(), `cal_${uniq()}`, `${ip}x`, now)).toBe(true);
    // And once across everything.
    await full(`pr:ip:${ip}y`, LIMITS.readsPerAddressEverywhere);
    expect(await allowPublicRead(db(), `cal_${uniq()}`, `${ip}y`, now)).toBe(false);
  });

  it("an address over its own limit doesn't use up the business's hour", async () => {
    const cal = `cal_${uniq()}`, ip = `ip_${uniq()}`, now = Date.now();
    for (let i = 0; i < 40; i++) await allowPublicWrite(db(), cal, ip, 60, now);
    const row = await db().prepare("SELECT n FROM mcp_counters WHERE bucket = ?").bind(`h:pw:cal:${cal}`).first<{ n: number }>();
    expect(row?.n).toBe(20);
  });

  it("an address over its own limit doesn't count toward the platform's number", async () => {
    const cal = `cal_${uniq()}`, ip = `ip_${uniq()}`, now = 700_000 * HOUR;
    const all = async () => (await db().prepare("SELECT n FROM mcp_counters WHERE bucket = 'h:pw:all' AND hour = ?").bind(700_000).first<{ n: number }>())?.n ?? 0;
    for (let i = 0; i < 20; i++) await allowPublicWrite(db(), cal, ip, 60, now);
    // Other tests share this row, so the difference is compared, not the number.
    const before = await all();
    for (let i = 0; i < 5; i++) expect(await allowPublicWrite(db(), cal, ip, 60, now)).toBe(false);
    expect((await all()) - before).toBe(0);
  });

  it("old counters are cleaned up with the sign-in links", async () => {
    const b = `t:${uniq()}`;
    const now = Date.now();
    await bump(db(), b, now - 3 * 24 * HOUR);
    await bump(db(), b, now);
    await cleanUpLinks(db(), now);
    const { results } = await db().prepare("SELECT hour FROM mcp_counters WHERE bucket = ?").bind(`h:${b}`).all();
    expect(results.length).toBe(1);
  });
});
