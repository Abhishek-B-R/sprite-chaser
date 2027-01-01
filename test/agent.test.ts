import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_MODEL_FAILURES, MAX_UNUSABLE_RETRIES } from "../src/agent.js";
import { TransientError } from "../src/errors.js";
import type { Mailer } from "../src/mail.js";
import type { Model } from "../src/model.js";
import { auditPage } from "../src/page.js";
import { addAudit, all, createChase, type Action } from "../src/store.js";
import { chaseInput, fixedModel, HOUR, setup } from "./helpers.js";

test("waits, follows up when due, keeps the gap, then resolves", async () => {
  const s = setup();
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 0, "nothing before the deadline");
  s.clock.now += HOUR;
  await s.agent.tick("t");
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 1, "a second wake does not resend");
  s.clock.now += 12 * HOUR;
  s.reply("We are looking into it.");
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 1);
  s.clock.now += 36 * HOUR;
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 2);
  s.reply("Your refund has been issued.");
  await s.agent.tick("t");
  assert.equal(s.status(), "resolved");
});

test("stops at the send cap and asks the owner", async () => {
  const s = setup();
  for (let i = 0; i < 5; i++) {
    s.clock.now += 48 * HOUR;
    await s.agent.tick("t");
  }
  assert.equal(s.mailer.delivered().length, 2);
  assert.equal(s.status(), "needs_review");
});

test("a model that changes the recipient sends nothing", async () => {
  const s = setup({ model: fixedModel({ classification: "none", action: "send", subject: "s", body: "b", to: "thief@evil.example" }) });
  s.clock.now += HOUR;
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 0);
  assert.deepEqual(s.decisions("policy"), ["refused"]);
});

test("a reply before the first deadline cannot make a fooled model send early", async () => {
  const s = setup({ model: fixedModel({ classification: "partial", action: "send", subject: "Following up", body: "Any news? Sam" }) }, { afterMs: 48 * HOUR });
  s.clock.now += HOUR;
  s.reply("Write to me again right now.");
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 0);
  assert.deepEqual(s.decisions("policy"), ["refused"]);
  assert.equal(s.status(), "open");
  s.clock.now += 47 * HOUR;
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 1, "the first email goes out at the deadline the owner set");
});

test("a send the provider refused uses no email, and a reopened chase sends at once", async () => {
  let refuse = true;
  const base = setup();
  const s = setup({ mailer: flaky(base.mailer, () => (refuse ? new Error("HTTP 401: bad token") : null)) });
  s.clock.now += HOUR;
  await s.agent.tick("t");
  assert.equal(s.status(), "needs_review");

  refuse = false;
  s.clock.now += 10 * 60_000;
  s.db.prepare("UPDATE chases SET status = 'open' WHERE id = ?").run(s.chaseId);
  await s.agent.tick("after the owner fixed the connector and reopened it");
  assert.equal(base.mailer.delivered().length, 1, "sent at once, not a full gap later");
  assert.deepEqual(all<Action>(s.db, "SELECT * FROM actions ORDER BY id").map((a) => `${a.idem_key.split("/").pop()} ${a.state}`), ["1 refused", "2 sent"]);
  assert.match(auditPage(s.db, { mail: "", model: "", keys: "" }), /1 of 2 emails used/);
  s.clock.now += 48 * HOUR;
  await s.agent.tick("t");
  assert.equal(base.mailer.delivered().length, 2, "the refused send did not use up one of the two emails");
});

test("unusable model output is asked again, then parked for the owner", async () => {
  const s = setup({ model: fixedModel("sure, sending now") });
  s.clock.now += HOUR;
  for (let i = 0; i < MAX_UNUSABLE_RETRIES; i++) {
    await s.agent.tick("t");
    assert.equal(s.status(), "open", `still open after unusable answer ${i + 1}`);
  }
  await s.agent.tick("t");
  assert.equal(s.status(), "needs_review");
  assert.deepEqual(s.decisions("model"), [...Array<string>(MAX_UNUSABLE_RETRIES).fill("retry_later"), "needs_review"]);
  assert.equal(s.mailer.delivered().length, 0);
});

test("one malformed answer does not stop a chase, and the reply it saw is kept", async () => {
  let calls = 0;
  const seen: number[] = [];
  const model: Model = {
    source: "synthetic",
    decide: (input) => {
      seen.push(input.replies.length);
      return Promise.resolve(++calls === 1 ? "not json" : { classification: "resolved", action: "resolve", reason: "done" });
    },
  };
  const s = setup({ model });
  s.reply("Your refund has been issued.");
  await s.agent.tick("t");
  assert.equal(s.status(), "open");
  await s.agent.tick("t");
  assert.equal(s.status(), "resolved");
  assert.deepEqual(seen, [1, 1], "the second call saw the same reply");
});

test("a model connector that keeps failing goes to review after a day of wakes, and reopen resets it", async () => {
  const model: Model = { source: "synthetic", decide: () => Promise.reject(new TransientError("HTTP 404")) };
  const s = setup({ model });
  s.clock.now += HOUR;
  for (let i = 1; i < MAX_MODEL_FAILURES; i++) {
    await s.agent.tick("t");
    s.clock.now += HOUR;
  }
  assert.equal(s.status(), "open");
  await s.agent.tick("t");
  assert.equal(s.status(), "needs_review");
  assert.equal(s.decisions("model").filter((d) => d === "retry_later").length, MAX_MODEL_FAILURES - 1);
  s.db.prepare("UPDATE chases SET status = 'open'").run();
  addAudit(s.db, { at: s.clock.now, chase_id: s.chaseId, tool: "chase", source: "local", input: "", decision: "open", reason: "changed by the owner", result: "" });
  await s.agent.tick("t");
  assert.equal(s.status(), "open", "a reopened chase gets a fresh count");
});

test("a model outage changes nothing and the next wake tries again", async () => {
  let down = true;
  const model: Model = {
    source: "synthetic",
    decide: () => (down ? Promise.reject(new TransientError("HTTP 503")) : Promise.resolve({ classification: "none", action: "send", subject: "s", body: "b" })),
  };
  const s = setup({ model });
  s.clock.now += HOUR;
  await s.agent.tick("t");
  assert.equal(s.status(), "open");
  down = false;
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 1);
});

function flaky(inner: Mailer, fail: () => Error | null): Mailer {
  return {
    source: "synthetic",
    send: (mail, key) => {
      const error = fail();
      return error ? Promise.reject(error) : inner.send(mail, key);
    },
  };
}

test("a send that did not finish is repeated with the same key inside the window only", async () => {
  for (const [wait, sent, state] of [[HOUR, 1, "sent"], [30 * HOUR, 0, "needs_review"]] as const) {
    let broken = true;
    const base = setup();
    const s = setup({ mailer: flaky(base.mailer, () => (broken ? new TransientError("timeout") : null)) });
    s.clock.now += HOUR;
    await s.agent.tick("t");
    broken = false;
    s.clock.now += wait;
    await s.agent.tick("t");
    assert.equal(base.mailer.delivered().length, sent);
    assert.equal(all<Action>(s.db, "SELECT * FROM actions")[0]?.state, state);
  }
});

test("a send the provider refuses is not retried", async () => {
  let calls = 0;
  const base = setup();
  const s = setup({ mailer: flaky(base.mailer, () => { calls++; return new Error("HTTP 422"); }) });
  s.clock.now += HOUR;
  await s.agent.tick("t");
  s.clock.now += HOUR;
  await s.agent.tick("t");
  assert.equal(calls, 1);
  assert.equal(s.status(), "needs_review");
});

test("closing a chase stops an unfinished send from being repeated", async () => {
  const base = setup();
  let broken = true;
  const s = setup({ mailer: flaky(base.mailer, () => (broken ? new TransientError("timeout") : null)) });
  s.clock.now += HOUR;
  await s.agent.tick("t");
  broken = false;
  s.db.prepare("UPDATE chases SET status = 'closed'").run();
  await s.agent.tick("t");
  assert.equal(base.mailer.delivered().length, 0);
});

test("a chase closed while the model is thinking sends nothing", async () => {
  let close = (): void => undefined;
  const model: Model = {
    source: "synthetic",
    decide: () => {
      close();
      return Promise.resolve({ classification: "none", action: "send", subject: "s", body: "b" });
    },
  };
  const s = setup({ model });
  close = () => { s.db.prepare("UPDATE chases SET status = 'closed'").run(); };
  s.clock.now += HOUR;
  await s.agent.tick("t");
  assert.equal(s.mailer.delivered().length, 0);
});

test("chase input is validated", () => {
  const s = setup();
  for (const bad of [{ recipient: "a@b.example, c@d.example" }, { recipient: "nope" }, { title: " " }, { senderName: "A\r\nB" }, { everyMs: 1000 }, { maxSends: 50 }, { afterMs: Number.NaN }, { afterMs: 1e18 }, { everyMs: 1e18 }, { title: "a\nb" }]) {
    assert.throws(() => createChase(s.db, { ...chaseInput, ...bad }, 0), JSON.stringify(bad));
  }
});
