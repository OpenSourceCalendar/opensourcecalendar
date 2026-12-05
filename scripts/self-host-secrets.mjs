#!/usr/bin/env node
// Sets the three secrets a self-hosted copy needs, after the first deploy (skills/self-host/SKILL.md, step 7).
// Values are made here and handed to `wrangler secret put` on standard input, so they never appear in a command
// line, the terminal or an AI chat. A secret that already exists is never replaced.
//   node scripts/self-host-secrets.mjs                 set what is missing; save the password to .secrets/
//   node scripts/self-host-secrets.mjs --own-password  leave OWNER_PASSWORD for you to set yourself
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PASSWORD_FILE = ".secrets/owner-password.txt";
const CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"; // 62

/** Random letters and digits (easy to copy and to type on a phone). */
export function randomText(length) {
  let out = "";
  while (out.length < length) for (const b of randomBytes(length)) if (b < 248 && out.length < length) out += CHARS[b % 62]; // 248 = 4 × 62: no bias
  return out;
}

/** `wrangler(args, input?)` runs wrangler and returns its output; `savePassword(value)` stores the new password. */
export function setSecrets({ wrangler, savePassword, ownPassword = false }) {
  const out = wrangler(["secret", "list", "--format", "json"]);
  const have = new Set(JSON.parse(out.slice(out.indexOf("["), out.lastIndexOf("]") + 1)).map((s) => s.name)); // ignore any notice around the JSON
  const set = [], kept = [], skipped = [];
  for (const name of ["MANAGE_SECRET", "SESSION_SECRET", "OWNER_PASSWORD"]) {
    if (have.has(name)) { kept.push(name); continue; }
    const password = name === "OWNER_PASSWORD";
    if (password && ownPassword) { skipped.push(name); continue; }
    const value = randomText(password ? 24 : 48);
    if (password) savePassword(value); // saved first, so a password that reached Cloudflare is never lost
    wrangler(["secret", "put", name], value);
    set.push(name);
  }
  return { set, kept, skipped };
}

function wrangler(args, input) {
  // Windows needs a shell to find npx; the arguments here are fixed words, never a secret.
  const res = spawnSync("npx", ["--no-install", "wrangler", ...args], { input, encoding: "utf8", shell: process.platform === "win32" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${res.stderr || res.stdout}`);
  return res.stdout;
}

function savePassword(value) {
  mkdirSync(".secrets", { recursive: true });
  writeFileSync(PASSWORD_FILE, value, { mode: 0o600 }); // no trailing newline
  try { chmodSync(PASSWORD_FILE, 0o600); } catch { /* Windows */ }
}

/** What to tell the person: names and the file's path, never a value. */
export function report({ set, kept, skipped }) {
  const lines = [];
  if (set.length) lines.push(`Set: ${set.join(", ")}`);
  if (kept.length) lines.push(`Already there, left alone: ${kept.join(", ")}`);
  if (set.includes("OWNER_PASSWORD")) lines.push(`Your sign-in password is saved in ${resolve(PASSWORD_FILE)}`, "Copy it into your password manager, then delete that file.");
  if (skipped.length) lines.push("OWNER_PASSWORD not set. Run this yourself and type a password: npx wrangler secret put OWNER_PASSWORD");
  return lines;
}

// Only when run as a script (not when the tests import it). realpath: the folder may be reached through a link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const result = setSecrets({ wrangler, savePassword, ownPassword: process.argv.includes("--own-password") });
    console.log(report(result).join("\n"));
  } catch (err) {
    console.error(String(err.message ?? err));
    process.exit(1);
  }
}
