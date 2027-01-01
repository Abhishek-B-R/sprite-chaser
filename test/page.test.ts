import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { auditPage, collapseIdleWakes, SERVICE_START } from "../src/page.js";
import { all, openDb, type AuditRow } from "../src/store.js";
import { HOUR, setup, tempDir } from "./helpers.js";

const info = { mail: "synthetic", model: "synthetic", keys: "checked" };
const rowsNewestFirst = (db: DatabaseSync): AuditRow[] => all<AuditRow>(db, "SELECT * FROM audit ORDER BY id DESC");

test("idle wakes fold into one entry and active wakes stay visible", async () => {
  const s = setup();
  for (let i = 0; i < 5; i++) { s.clock.now += 10 * 60_000; await s.agent.tick("cron"); }
  s.clock.now += 2 * HOUR;
  await s.agent.tick("cron");
  for (let i = 0; i < 3; i++) { s.clock.now += HOUR; await s.agent.tick("cron"); }

  const items = collapseIdleWakes(rowsNewestFirst(s.db));
  const idle = items.flatMap((item) => ("idle" in item ? [item.idle.count] : []));
  assert.deepEqual(idle, [3, 5], "the three wakes after the send and the five before it");
  const shown = items.flatMap((item) => ("row" in item ? [item.row.tool] : []));
  assert.ok(shown.includes("mail") && shown.includes("model") && shown.includes("chase"));
  assert.equal(shown.filter((t) => t === "wake").length, 1, "only the wake that did work is its own row");
});

test("a single idle wake is not folded", () => {
  const row = (id: number, tool: AuditRow["tool"]): AuditRow => ({ id, at: id, chase_id: null, tool, source: "local", input: "", decision: "tick", reason: "", result: "" });
  const items = collapseIdleWakes([row(3, "wake"), row(2, "chase"), row(1, "wake")]);
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => "row" in item));
});

test("the page states the wake count and folds idle wakes", async () => {
  const s = setup();
  for (let i = 0; i < 4; i++) { s.clock.now += 5 * 60_000; await s.agent.tick("cron"); }
  const html = auditPage(s.db, info);
  assert.ok(html.includes("Woken 4 times since"));
  assert.ok(html.includes("Woke 4 times, nothing was due"));
});

test("a service start right before a scheduled wake counts as one wake", async () => {
  const s = setup();
  for (let i = 0; i < 3; i++) {
    s.clock.now += HOUR;
    await s.agent.tick(SERVICE_START);
    s.clock.now += 3_000;
    await s.agent.tick("signed /wake");
  }
  s.clock.now += HOUR;
  await s.agent.tick(SERVICE_START);
  assert.ok(auditPage(s.db, info).includes("Woken 4 times since"), "three cold wakes and one restart on its own");
});

test("an empty database says it has not been woken", () => {
  const html = auditPage(openDb(":memory:"), info);
  assert.ok(html.includes("Not woken yet.") && html.includes("No chases yet"));
});

test("a version 1 database gets the audit index on open and keeps its rows", () => {
  const path = join(tempDir(), "old.db");
  const old = openDb(path);
  old.exec("DROP INDEX audit_tool_at; PRAGMA user_version = 1;");
  old.prepare("INSERT INTO audit (at, chase_id, tool, source, input, decision, reason, result) VALUES (1, NULL, 'wake', 'local', '', 'tick', 'woken', '')").run();
  old.close();
  const db = openDb(path);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
  assert.equal(all(db, "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'audit_tool_at'").length, 1);
  assert.equal(all(db, "SELECT 1 FROM audit").length, 1);
});
