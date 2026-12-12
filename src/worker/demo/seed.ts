// The demo's made-up agency, its team, four client businesses and their bookings. Put back every night.
import { HOSTED_APP, OWNER_EMAIL, OWNER_USER } from "../auth";
import { addDays, localToUtc, utcToLocalDate, weekdayOf } from "../slots/tz";
import type { Bindings } from "../types";
import { demoOn } from "./demo";

const ZONE = "America/Los_Angeles";
const PREFIX = "cal_demo_";

type Service = [name: string, minutes: number, cents: number, color: string];
type Business = { id: string; slug: string; name: string; tagline: string; color: string; style: string; word: string; people: string[]; services: Service[] };
const BUSINESSES: Business[] = [
  { id: "agency", slug: "bright-fox", name: "Bright Fox Agency", tagline: "Websites and bookings for local businesses", color: "#1e40af", style: "classic", word: "", people: ["Sam", "Maya", "Leo"],
    services: [["Intro call", 30, 0, "#4f46e5"], ["Website review", 60, 12000, "#0e7490"], ["Monthly check-in", 30, 0, "#15803d"]] },
  { id: "plumbing", slug: "demo-plumbing", name: "Demo Plumbing", tagline: "Fast, friendly plumbing", color: "#0e7490", style: "classic", word: "plumber", people: ["Nina", "Omar", "Grace"],
    services: [["Free estimate", 30, 0, "#4f46e5"], ["Drain cleaning", 60, 14900, "#0e7490"], ["Leak repair", 90, 19500, "#b45309"], ["Water heater check", 60, 9900, "#be185d"]] },
  { id: "salon", slug: "rose-street-salon", name: "Rose Street Salon", tagline: "Cuts, color and care", color: "#be185d", style: "soft", word: "stylist", people: ["Elena", "Priya"],
    services: [["Haircut", 45, 5500, "#be185d"], ["Color", 120, 14000, "#7c3aed"], ["Blow dry", 30, 3500, "#b45309"]] },
  { id: "physio", slug: "northside-physio", name: "Northside Physio", tagline: "Move better", color: "#15803d", style: "clean", word: "", people: ["Daniel"],
    services: [["First visit", 60, 11000, "#15803d"], ["Follow-up", 30, 7000, "#0e7490"]] },
  { id: "grooming", slug: "harbor-dog-grooming", name: "Harbor Dog Grooming", tagline: "Happy dogs, tidy coats", color: "#b45309", style: "bold", word: "groomer", people: ["Tess", "Ben"],
    services: [["Bath and brush", 60, 6000, "#0e7490"], ["Full groom", 90, 9000, "#b45309"], ["Nail trim", 30, 2000, "#4f46e5"]] },
];
const CUSTOMERS = ["Olivia Hughes", "Marcus Reed", "Hannah Brooks", "James Carter", "Maria Lopez", "Keiko Tanaka", "Tom Becker", "Aisha Okafor", "Sofia Rossi", "Ben Walker", "Luis Martinez", "Emma Schultz",
  "Noah Patel", "Chloe Martin", "Victor Alvarez", "Zoe Campbell", "Isaac Stone", "Ruth Coleman", "Amir Haddad", "Ivy Morgan"];
/** Start times a person's day is filled from, far enough apart for the longest service. */
const TIMES = [510, 660, 810, 930];

/** A number that looks random but is the same every time, so each day is different and every reset is alike. */
const scatter = (...parts: number[]) => parts.reduce((h, p) => Math.imul(h ^ (p + 1), 2654435761) ^ (h >>> 13), 97) >>> 3;

const insert = (db: D1Database, table: string, columns: string[], rows: unknown[][]) =>
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((_, i) => `json_extract(value, '$[${i}]')`).join(", ")} FROM json_each(?)`).bind(JSON.stringify(rows));

/** Children before parents; every table a visitor or the app could have written to. The owner's row stays, so open tabs stay signed in. */
const WIPE = ["consents", "reminders", "jobs", "appointments", "customers", "waitlist", "mcp_counters", "password_attempts", "google_busy", "time_blocks", "blocked_dates", "date_overrides",
  "weekly_breaks", "weekly_hours", "services", "calendars"];

/**
 * Wipes the demo and makes it again around today. Returns false, having touched nothing, unless this is the demo and
 * every account and calendar in the database is one of its own: pointed at a real database by mistake, it does nothing.
 */
export async function resetDemo(env: Bindings, now: number): Promise<boolean> {
  if (!demoOn(env)) return false;
  const db = env.DB;
  const other = await db.prepare("SELECT (SELECT COUNT(*) FROM users WHERE id != ?1) + (SELECT COUNT(*) FROM calendars WHERE substr(id, 1, ?2) != ?3) + (SELECT COUNT(*) FROM apps WHERE id != ?4) AS n")
    .bind(OWNER_USER, PREFIX.length, PREFIX, HOSTED_APP).first<{ n: number }>();
  if (other?.n !== 0) {
    console.error(JSON.stringify({ event: "demo_reset_refused", not_demo_rows: other?.n }));
    return false;
  }

  const calendars: unknown[][] = [], hours: unknown[][] = [], breaks: unknown[][] = [], services: unknown[][] = [], customers: unknown[][] = [], appointments: unknown[][] = [];
  const today = utcToLocalDate(now, ZONE);
  const monday = addDays(today, -((weekdayOf(today) + 6) % 7));
  BUSINESSES.forEach((b, bi) => {
    const home = `${PREFIX}${b.id}`;
    const branding = JSON.stringify({ business_name: b.name, phone: `(503) 555-010${bi}`, tagline: b.tagline, color: b.color, style: b.style });
    const teamed = b.people.length > 1;
    b.people.forEach((person, pi) => {
      const cal = pi ? `${home}_${pi}` : home;
      calendars.push([cal, HOSTED_APP, bi || pi ? `${OWNER_USER}:${cal}` : OWNER_USER, OWNER_USER, pi ? `${b.slug}-${person.toLowerCase()}` : b.slug, ZONE,
        JSON.stringify({ powered_by: false, team_word: b.word, max_days_ahead: 45 }), branding, "{}", now - (BUSINESSES.length - bi) * 1000, pi ? home : null, teamed ? person : ""]);
      for (let day = 1; day <= 6; day++) {
        hours.push([cal, day, 480, 1020]);
        breaks.push([cal, day, 720, 780]);
      }
      b.services.forEach(([name, minutes, cents, color], si) =>
        services.push([`svc_demo_${b.id}_${si}${pi ? `_${pi}` : ""}`, cal, name, minutes, cents, color, "business", `${100 + bi} Example Street`, si, now, teamed ? 1 : 0, teamed ? 1 : 0, pi ? `svc_demo_${b.id}_${si}` : null]));

      const known = new Map<string, string>();
      for (let d = -7; d < 21; d++) {
        const date = addDays(monday, d);
        if (weekdayOf(date) === 0) continue;
        TIMES.forEach((minute, ti) => {
          const n = scatter(d + 7, ti, pi, bi);
          if (n % 10 >= (d < 7 ? 6 : 4)) return; // gaps, more of them later on
          const si = (n >>> 4) % b.services.length;
          const [, minutes] = b.services[si];
          const start = localToUtc(date, minute + ((n >>> 8) % 2) * 30, ZONE), end = start + minutes * 60_000;
          const ci = (n >>> 10) % CUSTOMERS.length, who = CUSTOMERS[ci], [first, last] = who.split(" ");
          const phone = `(503) 555-01${20 + ci}`;
          let customer = known.get(who);
          if (!customer) {
            customer = `cus_demo_${cal.slice(PREFIX.length)}_${known.size}`;
            known.set(who, customer);
            customers.push([customer, cal, first, last, phone, `+1503555${phone.slice(-4).replace("-", "")}`, now - known.size * 60_000]);
          }
          const id = `apt_demo_${cal.slice(PREFIX.length)}_${d + 7}_${ti}`;
          // The hash matches no link, so a visitor can't move or cancel these.
          appointments.push([id, cal, `svc_demo_${b.id}_${si}${pi ? `_${pi}` : ""}`, customer, start, end, end < now ? "done" : "booked", "phone", `none:${id}`, now, now, first, last, phone]);
        });
      }
    });
  });

  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = on"),
    ...WIPE.map((t) => db.prepare(`DELETE FROM ${t}`)),
    db.prepare("INSERT OR IGNORE INTO apps (id, name, api_key_hash, created_at) VALUES (?, 'Hosted', ?, ?)").bind(HOSTED_APP, `none:${HOSTED_APP}`, now),
    db.prepare("INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(OWNER_USER, OWNER_EMAIL, now),
    insert(db, "calendars", ["id", "app_id", "external_user_id", "account_user_id", "slug", "time_zone", "rules", "branding", "notifications", "created_at", "team_calendar_id", "member_name"], calendars),
    insert(db, "weekly_hours", ["calendar_id", "weekday", "start_min", "end_min"], hours),
    insert(db, "weekly_breaks", ["calendar_id", "weekday", "start_min", "end_min"], breaks),
    insert(db, "services", ["id", "calendar_id", "name", "duration_min", "price_cents", "color", "location_type", "location_text", "sort_order", "created_at", "round_robin", "pick_person", "team_service_id"], services),
    insert(db, "customers", ["id", "calendar_id", "first_name", "last_name", "phone", "phone_norm", "created_at"], customers),
    insert(db, "appointments", ["id", "calendar_id", "service_id", "customer_id", "start_at", "end_at", "status", "source", "manage_token_hash", "created_at", "updated_at", "contact_first_name", "contact_last_name", "contact_phone"], appointments),
  ]);
  return true;
}

/** Every minute: make the demo if it's empty, and put it back at 08:00 UTC (midnight or 1 AM Pacific). */
export async function runDemo(env: Bindings, now: number): Promise<void> {
  const at = new Date(now);
  const due = at.getUTCHours() === 8 && at.getUTCMinutes() === 0;
  if (due || !(await env.DB.prepare("SELECT 1 FROM calendars LIMIT 1").first())) await resetDemo(env, now);
}
