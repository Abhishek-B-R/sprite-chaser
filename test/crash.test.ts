import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { all, type Action } from "../src/store.js";
import { HOUR, setup } from "./helpers.js";

const child = fileURLToPath(new URL("./crash-child.js", import.meta.url));

for (const point of ["before-record", "before-call", "during-call", "after-call"]) {
  test(`SIGKILL ${point}: exactly one email`, async () => {
    const s = setup();
    s.clock.now += HOUR;
    const run = spawnSync(process.execPath, [child, s.dir, point, String(s.clock.now)]);
    assert.equal(run.signal, "SIGKILL", run.stderr.toString());
    await s.agent.tick("after restart");
    await s.agent.tick("again");
    assert.equal(s.mailer.delivered().length, 1);
    const actions = all<Action>(s.db, "SELECT * FROM actions");
    assert.deepEqual(actions.map((a) => a.state), ["sent"]);
  });
}

test("with no duplicate window, an interrupted send is held and never repeated", async () => {
  const s = setup({ mailDedupeMs: 0 });
  s.clock.now += HOUR;
  spawnSync(process.execPath, [child, s.dir, "during-call", String(s.clock.now)]);
  await s.agent.tick("after restart");
  assert.equal(s.mailer.delivered().length, 1);
  assert.equal(s.status(), "needs_review");
});
