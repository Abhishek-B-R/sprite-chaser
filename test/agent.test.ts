import assert from "node:assert/strict";
import { test } from "node:test";
import { TransientError } from "../src/errors.js";
import type { Mailer } from "../src/mail.js";
import type { Model } from "../src/model.js";
import { all, createChase, type Action } from "../src/store.js";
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

test("unusable model output is parked for the owner", async () => {
  const s = setup({ model: fixedModel("sure, sending now") });
  s.clock.now += HOUR;
  await s.agent.tick("t");
  assert.equal(s.status(), "needs_review");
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
