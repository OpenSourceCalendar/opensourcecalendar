// Rate limits for the MCP doors. One row per thing counted per hour (or day), bumped before the work is done, so
// requests sent at the same moment all count.
const HOUR = 3_600_000;

export const LIMITS = {
  /** One network address, across every business, bookings and changes an hour (the public door). Roomy: many
   * customers' AIs come from the same few addresses. */
  addressAllCalendars: 600,
  /** Every address and every business together, bookings and changes an hour (the public door): a circuit breaker. */
  publicWritesEverywhere: 3000,
  /** One network address at one business, any requests an hour (the public door). */
  readsPerAddress: 300,
  /** One network address, across every business, any requests an hour (the public door). */
  readsPerAddressEverywhere: 3000,
  /** One business, any requests an hour (the public door). */
  readsPerCalendar: 2000,
  /** One key, requests an hour. */
  keyCalls: 600,
  /** One key, caller lookups an hour. */
  keyLookups: 60,
};

/** The public door's write limits, from the business's own hourly setting (default 60). */
export const publicLimits = (hourly: number) => ({
  calendarHour: hourly,
  // Well under the 200 emails a calendar may send a day at the default, so a flood can't hold up real confirmations.
  calendarDay: Math.ceil((hourly * 5) / 3),
  // Many customers' AIs come from the same few addresses, so this is a share of the business's number, not a small fixed one.
  addressHour: Math.ceil(hourly / 3),
});

/** Adds one to a counter and returns the new count. */
export async function bump(db: D1Database, bucket: string, now: number, per: "hour" | "day" = "hour"): Promise<number> {
  const slot = per === "hour" ? Math.floor(now / HOUR) : Math.floor(now / (24 * HOUR)) * 24;
  const row = await db.prepare(
    "INSERT INTO mcp_counters (bucket, hour, n) VALUES (?, ?, 1) ON CONFLICT (bucket, hour) DO UPDATE SET n = n + 1 RETURNING n",
  ).bind(`${per[0]}:${bucket}`, slot).first<{ n: number }>();
  return row?.n ?? 1;
}

/** A booking, a move or a cancel through the public door. `calendarId` is the team's calendar for a team. */
export async function allowPublicWrite(db: D1Database, calendarId: string, ipKeyHex: string, hourly: number, now: number): Promise<boolean> {
  const max = publicLimits(hourly);
  // The address first: one that is already over its own limit must not use up the business's hour or day.
  const [everywhere, here] = await Promise.all([bump(db, `pw:ip:${ipKeyHex}`, now), bump(db, `pw:ip:${ipKeyHex}:${calendarId}`, now)]);
  if (everywhere > LIMITS.addressAllCalendars || here > max.addressHour) return false;
  // The platform's breaker counts only what got past the address: refused calls from a few addresses must not close it for everyone.
  if ((await bump(db, "pw:all", now)) > LIMITS.publicWritesEverywhere) return false;
  const [cal, day] = await Promise.all([bump(db, `pw:cal:${calendarId}`, now), bump(db, `pw:cal:${calendarId}`, now, "day")]);
  return cal <= max.calendarHour && day <= max.calendarDay;
}

/** Any request to the public door. */
export async function allowPublicRead(db: D1Database, calendarId: string, ipKeyHex: string, now: number): Promise<boolean> {
  // The address is counted per business: AI apps share a few addresses, and one busy business must not close the rest.
  const [everywhere, here, cal] = await Promise.all([
    bump(db, `pr:ip:${ipKeyHex}`, now), bump(db, `pr:ip:${ipKeyHex}:${calendarId}`, now), bump(db, `pr:cal:${calendarId}`, now),
  ]);
  return everywhere <= LIMITS.readsPerAddressEverywhere && here <= LIMITS.readsPerAddress && cal <= LIMITS.readsPerCalendar;
}

export const allowKeyCall = async (db: D1Database, keyId: string, now: number) => (await bump(db, `k:${keyId}`, now)) <= LIMITS.keyCalls;
export const allowKeyLookup = async (db: D1Database, keyId: string, now: number) => (await bump(db, `kl:${keyId}`, now)) <= LIMITS.keyLookups;
