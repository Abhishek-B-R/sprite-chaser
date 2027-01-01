import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { chaserServer } from "../src/http.js";
import { keyScan } from "../src/page.js";
import { retryUntilListening, sign, signedPost } from "../src/sign.js";
import { all } from "../src/store.js";
import { HOUR, setup } from "./helpers.js";

const SECRET = "test-webhook-secret-0000";
const s = setup({}, { title: "<script>alert(1)</script>" });
const server = chaserServer({ db: s.db, agent: s.agent, webhookSecret: SECRET, auditToken: "audit-token-000000", info: { mail: "synthetic", model: "synthetic", keys: keyScan({}) } });
let base = "";

before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const events = (): number => all(s.db, "SELECT 1 FROM events").length;
const payload = (eventId: string, text = "We are checking.") => ({ eventId, chaseId: s.chaseId, from: "support@shop.example", text });

async function raw(path: string, body: string, timestamp: number, signature: string): Promise<number> {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "x-chaser-timestamp": String(timestamp), "x-chaser-signature": signature }, body });
  return response.status;
}

test("only a correctly signed, fresh, first-time webhook changes state", async () => {
  const body = JSON.stringify(payload("a"));
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await raw("/webhook", body, now, "0".repeat(64)), 401);
  assert.equal(await raw("/webhook", body, now - 3600, await sign(SECRET, now - 3600, "/webhook", body)), 401);
  assert.equal(await raw("/webhook", body, now, await sign(SECRET, now, "/wake", body)), 401, "a wake signature is not a webhook signature");
  assert.equal((await fetch(`${base}/webhook`, { method: "POST", body })).status, 401);
  assert.equal(events(), 0);

  const signature = await sign(SECRET, now, "/webhook", body);
  assert.equal(await raw("/webhook", body, now, signature), 200);
  assert.equal(await raw("/webhook", body, now, signature), 409);
  assert.equal(events(), 1);
});

test("a redelivered event is stored once", async () => {
  const again = await signedPost(base, "/webhook", SECRET, payload("a", "redelivered"));
  assert.deepEqual(await again.json(), { ok: true, duplicate: true, status: "open" });
  assert.equal(events(), 1);
});

test("bad input is rejected", async () => {
  assert.equal((await signedPost(base, "/webhook", SECRET, { ...payload("b"), chaseId: "nope" })).status, 404);
  assert.equal((await signedPost(base, "/webhook", SECRET, { ...payload("b"), text: "" })).status, 400);
  assert.equal((await signedPost(base, "/webhook", SECRET, { ...payload("b"), text: 7 })).status, 400);
  assert.equal((await signedPost(base, "/webhook", SECRET, "a string")).status, 400);
  assert.equal((await signedPost(base, "/webhook", SECRET, payload("b", "x".repeat(20_000)))).status, 413);
  assert.equal((await fetch(`${base}/nothing`)).status, 404);
});

test("a signed wake runs the due work", async () => {
  s.clock.now += 2 * HOUR;
  assert.equal((await signedPost(base, "/wake", SECRET, {})).status, 200);
  assert.equal(s.mailer.delivered().length, 1);
});

test("the audit page needs the token and escapes what strangers wrote", async () => {
  assert.equal((await fetch(`${base}/audit`)).status, 401);
  const wrong = await fetch(`${base}/audit`, { headers: { authorization: `Basic ${Buffer.from("x:wrong").toString("base64")}` } });
  assert.equal(wrong.status, 401);
  await signedPost(base, "/webhook", SECRET, payload("c", "<img src=x onerror=alert(2)>"));
  const page = await fetch(`${base}/audit`, { headers: { authorization: `Basic ${Buffer.from("x:audit-token-000000").toString("base64")}` } });
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x"));
  assert.ok(!html.includes(SECRET));
});

test("the key scan names a leaked variable without printing its value", () => {
  const report = keyScan({ HOME: "/home/x", OOPS: "re_abcdefgh12345678" });
  assert.ok(report.includes("OOPS") && !report.includes("abcdefgh"));
});

test("the sender retries a refused connection but never a request that timed out", async () => {
  let calls = 0;
  const refusedTwice = (): Promise<Response> => (++calls <= 2 ? Promise.reject(new TypeError("fetch failed")) : Promise.resolve(new Response("ok")));
  assert.equal(await (await retryUntilListening(refusedTwice, 10, 1)).text(), "ok");
  assert.equal(calls, 3);

  calls = 0;
  const timesOut = (): Promise<Response> => { calls++; return Promise.reject(new DOMException("timed out", "TimeoutError")); };
  await assert.rejects(retryUntilListening(timesOut, 10, 1), { name: "TimeoutError" });
  assert.equal(calls, 1, "a busy server already has the request; asking again would queue a second wake");

  calls = 0;
  const alwaysRefused = (): Promise<Response> => { calls++; return Promise.reject(new TypeError("fetch failed")); };
  await assert.rejects(retryUntilListening(alwaysRefused, 3, 1), TypeError);
  assert.equal(calls, 3);
});

test("a reply to a chase in review is stored, and the answer says it was not read", async () => {
  s.db.prepare("UPDATE chases SET status = 'needs_review' WHERE id = ?").run(s.chaseId);
  const response = await signedPost(base, "/webhook", SECRET, payload("d", "It arrived, thanks."));
  assert.deepEqual(await response.json(), { ok: true, duplicate: false, status: "needs_review" });
  assert.equal(all(s.db, "SELECT 1 FROM events WHERE id = 'd' AND processed = 0").length, 1);
  s.db.prepare("UPDATE chases SET status = 'open' WHERE id = ?").run(s.chaseId);
});
