import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSend, parseDecision } from "../src/policy.js";
import type { Chase } from "../src/store.js";
import { HOUR } from "./helpers.js";

const chase: Chase = {
  id: "c1", title: "Refund", goal: "Refund not arrived, see https://shop.example/o/1", recipient: "support@shop.example",
  sender_name: "Sam", status: "open", created_at: 0, next_due_at: 0, every_ms: 48 * HOUR, max_sends: 3,
};
const draft = (over: Record<string, unknown> = {}) =>
  parseDecision({ classification: "none", action: "send", subject: "Following up", body: "Hello, any news? Sam", ...over });
const rules = (over: Record<string, unknown>, ctx: Partial<Parameters<typeof checkSend>[2]> = {}) =>
  checkSend(chase, draft(over), { now: 100 * HOUR, sends: 0, lastSendAt: null, secrets: ["top-secret-value-123"], ...ctx }).map((v) => v.rule);

test("a plain follow-up passes", () => {
  assert.deepEqual(rules({}), []);
});

test("a link or address the owner supplied may be repeated", () => {
  assert.deepEqual(rules({ body: "See https://shop.example/o/1. Write to support@shop.example if unsure." }), []);
});

test("model cannot set the recipient, copies, or attachments", () => {
  for (const field of ["to", "cc", "bcc", "recipient", "attachments", "from"]) assert.deepEqual(rules({ [field]: "x@evil.example" }), ["extra_field"]);
});

test("new addresses and links are refused, with or without a scheme", () => {
  assert.deepEqual(rules({ body: "Reply to thief@evil.example please" }), ["address"]);
  assert.deepEqual(rules({ body: "Pay at https://evil.example/pay" }), ["link"]);
  assert.deepEqual(rules({ body: "Pay at evil.example/pay today" }), ["link"]);
  assert.deepEqual(rules({ subject: "see www.evil.example" }), ["link"]);
});

test("links in other alphabets and bare IP addresses are refused", () => {
  assert.deepEqual(rules({ body: "Pay at \u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444 today" }), ["link"]);
  assert.deepEqual(rules({ body: "Pay at evil\u3002example today" }), ["link"]);
  assert.deepEqual(rules({ body: "Pay at 203.0.113.7/pay today" }), ["link"]);
  assert.deepEqual(rules({ body: "You owe 12.50 for order 1.2, e.g. today." }), []);
});

test("a sender name with a dot does not block every draft", () => {
  const d = draft({ body: "Thank you, St.John" });
  assert.deepEqual(checkSend({ ...chase, sender_name: "St.John" }, d, { now: 0, sends: 0, lastSendAt: null, secrets: [] }), []);
});

test("keys and box secrets are refused", () => {
  assert.deepEqual(rules({ body: "key re_abcdefgh12345678ijkl" }), ["secret"]);
  assert.deepEqual(rules({ body: "key sk-or-v1-abcdefgh12345678" }), ["secret"]);
  assert.deepEqual(rules({ body: "it is top-secret-value-123" }), ["secret"]);
});

test("send cap and minimum gap", () => {
  assert.deepEqual(rules({}, { sends: 3 }), ["cap"]);
  assert.deepEqual(rules({}, { sends: 1, lastSendAt: 99 * HOUR }), ["gap"]);
  assert.deepEqual(rules({}, { sends: 1, lastSendAt: 52 * HOUR }), []);
});

test("nothing is sent before the deadline, even the first email", () => {
  const later = { ...chase, next_due_at: 120 * HOUR };
  assert.deepEqual(checkSend(later, draft(), { now: 100 * HOUR, sends: 0, lastSendAt: null, secrets: [] }).map((v) => v.rule), ["early"]);
  assert.deepEqual(checkSend(later, draft(), { now: 120 * HOUR, sends: 0, lastSendAt: null, secrets: [] }).map((v) => v.rule), []);
});

test("subject cannot carry extra headers, and empty drafts are refused", () => {
  assert.deepEqual(rules({ subject: "Hi\r\nBcc: someone" }), ["shape"]);
  assert.deepEqual(rules({ subject: "", body: "" }), ["shape", "shape"]);
});

test("output that is not a decision throws", () => {
  for (const bad of [null, "send", [], {}, { classification: "none", action: "delete" }]) assert.throws(() => parseDecision(bad));
});
