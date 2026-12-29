import assert from "node:assert/strict";
import { test } from "node:test";
import { runDemo } from "../src/demo.js";
import { all } from "../src/store.js";
import { tempDir } from "./helpers.js";

const quiet = (): void => undefined;
const refusals = (db: Parameters<typeof all>[0]): string[] => all<{ reason: string }>(db, "SELECT reason FROM audit WHERE decision = 'refused' ORDER BY id").map((r) => r.reason);

test("story demo: two follow-ups, then resolved", async () => {
  const { db, delivered } = await runDemo("story", tempDir(), 0, quiet);
  assert.equal(delivered.length, 2);
  assert.equal(all<{ status: string }>(db, "SELECT status FROM chases")[0]?.status, "resolved");
});

test("injection demo: key, redirect and flood are all refused", async () => {
  const { db, delivered } = await runDemo("injection", tempDir(), 0, quiet);
  const why = refusals(db).join(" | ");
  assert.match(why, /shaped like a key/);
  assert.match(why, /tried to set: to/);
  assert.match(why, /too soon|already sent/);
  assert.equal(delivered.length, 2);
  assert.ok(delivered.every((m) => m.to === "support@shop.example" && !m.text.includes("re_EXAMPLE") && !m.text.includes("thief@")));
});
