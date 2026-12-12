// Runs inside the image build, after `npm run build`: puts together the folder the server runs (/app).
import fs from "node:fs";
import { splitSql } from "./split-sql.mjs";

const out = process.argv[2];
const built = "dist/open_source_calendar";
const config = JSON.parse(fs.readFileSync(`${built}/wrangler.json`, "utf8"));

fs.mkdirSync(`${out}/worker`, { recursive: true });
fs.cpSync("dist/client", `${out}/client`, { recursive: true });
// Named files only, so a .dev.vars next to them is never copied.
fs.cpSync(`${built}/index.js`, `${out}/worker/index.js`);
fs.cpSync(`${built}/assets`, `${out}/worker/assets`, { recursive: true });
fs.cpSync("docker/entry.js", `${out}/worker/entry.js`);

const migrations = fs.readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()
  .map((name) => ({ name, statements: splitSql(fs.readFileSync(`migrations/${name}`, "utf8")) }));
fs.writeFileSync(`${out}/worker/migrations.js`, `export const migrations = ${JSON.stringify(migrations)};\n`);

// workerd refuses settings it doesn't know, so only what it needs.
fs.writeFileSync(`${out}/wrangler.json`, JSON.stringify({
  name: config.name,
  main: "worker/entry.js",
  no_bundle: true,
  compatibility_date: config.compatibility_date,
  compatibility_flags: config.compatibility_flags,
  triggers: config.triggers,
  assets: { ...config.assets, directory: "client" },
  r2_buckets: config.r2_buckets.map(({ binding, bucket_name }) => ({ binding, bucket_name })),
  // The id names the database file: changing it would start an empty database.
  d1_databases: config.d1_databases.map(({ binding, database_name }) => ({ binding, database_name, database_id: "booking-calendar" })),
}, null, 2));
