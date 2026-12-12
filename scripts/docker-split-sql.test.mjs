import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { splitSql } from "../docker/split-sql.mjs";

test("a semicolon in a comment or in quotes doesn't end a statement", () => {
  assert.deepEqual(splitSql("CREATE TABLE a (b TEXT); -- one; two\nINSERT INTO a VALUES ('x;y -- it''s');\n"), [
    "CREATE TABLE a (b TEXT)", "INSERT INTO a VALUES ('x;y -- it''s')",
  ]);
});

test("the real migrations make the same tables one statement at a time as they do whole", () => {
  const files = fs.readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort().map((f) => fs.readFileSync(`migrations/${f}`, "utf8"));
  const whole = new DatabaseSync(":memory:"), split = new DatabaseSync(":memory:");
  for (const sql of files) {
    whole.exec(sql);
    for (const s of splitSql(sql)) split.prepare(s).run();
  }
  const shape = (db) => db.prepare("SELECT m.name AS t, c.name, c.type, c.\"notnull\", c.dflt_value, c.pk FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' ORDER BY 1, c.cid").all();
  const indexes = (db) => db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' ORDER BY 1").all();
  assert.ok(shape(whole).length > 100);
  assert.deepEqual(shape(split), shape(whole));
  assert.deepEqual(indexes(split), indexes(whole));
});
