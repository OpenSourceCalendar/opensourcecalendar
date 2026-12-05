import { test } from "node:test";
import assert from "node:assert/strict";
import { randomText, report, setSecrets } from "./self-host-secrets.mjs";

/** A fake wrangler: remembers what was put, answers `secret list` with `existing`. */
function fake(existing = []) {
  const puts = [];
  const wrangler = (args, input) => {
    if (args.join(" ") === "secret list --format json") return JSON.stringify(existing.map((name) => ({ name, type: "secret_text" })));
    if (args[0] === "secret" && args[1] === "put") { puts.push({ name: args[2], value: input, argv: args }); return ""; }
    throw new Error(`unexpected: ${args.join(" ")}`);
  };
  return { wrangler, puts };
}

test("randomText: right length, letters and digits only, different each time", () => {
  const a = randomText(24), b = randomText(24);
  assert.match(a, /^[A-Za-z0-9]{24}$/);
  assert.notEqual(a, b);
});

test("sets all three on a fresh worker and saves the password before sending it", () => {
  const { wrangler, puts } = fake();
  const order = [];
  let saved;
  const res = setSecrets({ wrangler: (a, i) => { order.push(a.join(" ")); return wrangler(a, i); }, savePassword: (v) => { saved = v; order.push("save"); } });
  assert.deepEqual(res, { set: ["MANAGE_SECRET", "SESSION_SECRET", "OWNER_PASSWORD"], kept: [], skipped: [] });
  assert.deepEqual(puts.map((p) => p.name), ["MANAGE_SECRET", "SESSION_SECRET", "OWNER_PASSWORD"]);
  assert.equal(puts[2].value, saved);
  assert.match(saved, /^[A-Za-z0-9]{24}$/);
  assert.ok(order.indexOf("save") < order.indexOf("secret put OWNER_PASSWORD"));
  for (const p of puts) assert.ok(!p.argv.includes(p.value), "value must go on stdin, never in the arguments");
});

test("never replaces a secret that already exists", () => {
  const { wrangler, puts } = fake(["SESSION_SECRET", "OWNER_PASSWORD"]);
  let saved = false;
  const res = setSecrets({ wrangler, savePassword: () => { saved = true; } });
  assert.deepEqual(res, { set: ["MANAGE_SECRET"], kept: ["SESSION_SECRET", "OWNER_PASSWORD"], skipped: [] });
  assert.deepEqual(puts.map((p) => p.name), ["MANAGE_SECRET"]);
  assert.equal(saved, false);
});

test("--own-password leaves OWNER_PASSWORD for the person", () => {
  const { wrangler, puts } = fake();
  const res = setSecrets({ wrangler, savePassword: () => assert.fail("must not save"), ownPassword: true });
  assert.deepEqual(res.skipped, ["OWNER_PASSWORD"]);
  assert.deepEqual(puts.map((p) => p.name), ["MANAGE_SECRET", "SESSION_SECRET"]);
});

test("the report names what was set and where the password is, and never shows a value", () => {
  const { wrangler, puts } = fake(["MANAGE_SECRET"]);
  const text = report(setSecrets({ wrangler, savePassword: () => {} })).join("\n");
  assert.match(text, /Set: SESSION_SECRET, OWNER_PASSWORD/);
  assert.match(text, /left alone: MANAGE_SECRET/);
  assert.match(text, /owner-password\.txt/);
  for (const p of puts) assert.ok(!text.includes(p.value));
});

test("reads the secret list even with a notice printed around it", () => {
  const { wrangler, puts } = fake(["MANAGE_SECRET", "SESSION_SECRET", "OWNER_PASSWORD"]);
  const noisy = (args, input) => (args[1] === "list" ? `A new wrangler is available\n${wrangler(args, input)}\n` : wrangler(args, input));
  assert.deepEqual(setSecrets({ wrangler: noisy, savePassword: () => {} }).set, []);
  assert.equal(puts.length, 0);
});
