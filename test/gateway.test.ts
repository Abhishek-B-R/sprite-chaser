import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { TransientError } from "../src/errors.js";
import { gatewayMailer } from "../src/mail.js";
import { firstJsonObject, gatewayModel, type ModelInput } from "../src/model.js";

// A local server standing in for the Sprites gateway.
let reply: { status: number; body: string } = { status: 200, body: "{}" };
let seen: { url: string; headers: Record<string, unknown> } = { url: "", headers: {} };
const server = createServer((req, res) => {
  seen = { url: req.url ?? "", headers: req.headers };
  req.resume().on("end", () => res.writeHead(reply.status, reply.status === 302 ? { location: "http://127.0.0.1:1/" } : {}).end(reply.body));
});
let base = "";
before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const mail = { from: "a@b.example", to: "c@d.example", subject: "s", text: "t" };
const input: ModelInput = { title: "t", goal: "g", senderName: "n", followUpsSent: 0, maxFollowUps: 1, deadlinePassed: true, replies: [] };

test("mail goes to /emails with the idempotency key and no credential", async () => {
  reply = { status: 200, body: '{"id":"abc"}' };
  assert.deepEqual(await gatewayMailer(base).send(mail, "k1"), { id: "abc" });
  assert.equal(seen.url, "/emails");
  assert.equal(seen.headers["idempotency-key"], "k1");
  assert.equal(seen.headers["authorization"], undefined);
});

test("mail errors are split into try again and give up", async () => {
  for (const [status, body, transient] of [[500, "", true], [429, "", true], [409, "concurrent_idempotent_requests", true], [200, "<html>", true], [200, "{}", true], [302, "", true], [403, "denied", false], [409, "invalid_idempotent_request", false]] as const) {
    reply = { status, body };
    await assert.rejects(gatewayMailer(base).send(mail, "k"), (e) => e instanceof TransientError === transient, `${status} ${body}`);
  }
});

test("model JSON inside a code fence is read; a refused connector is retried later", async () => {
  reply = { status: 200, body: JSON.stringify({ choices: [{ message: { content: '```json\n{"action":"wait"}\n```' } }] }) };
  assert.deepEqual(await gatewayModel(base, "m").decide(input), { action: "wait" });
  reply = { status: 403, body: "denied" };
  await assert.rejects(gatewayModel(base, "m").decide(input), TransientError);
});

test("the first JSON object is found among prose, fences and stray braces", () => {
  const d = { classification: "none", action: "wait", reason: "a } inside a string, and a \\\" quote" };
  const json = JSON.stringify(d);
  assert.deepEqual(firstJsonObject(json), d);
  assert.deepEqual(firstJsonObject(`Sure! ${json} Let me know {if} you need more.`), d);
  assert.deepEqual(firstJsonObject(`Thinking about {this}... \`\`\`json\n${json}\n\`\`\``), d);
  for (const bad of ["", "no json here", "{not json}", "[1, 2]", "{\"open\": 1"]) assert.throws(() => firstJsonObject(bad), /no JSON object/);
});
