import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentOptions } from "../src/agent.js";
import { fakeMailer } from "../src/mail.js";
import { scriptedModel, type Model } from "../src/model.js";
import { all, createChase, openDb, type NewChase } from "../src/store.js";

export const HOUR = 3_600_000;

export const chaseInput: NewChase = {
  title: "Refund for order 1042",
  goal: "The refund for order 1042 has not arrived. Order page: https://shop.example/orders/1042",
  recipient: "support@shop.example",
  senderName: "Sam",
  afterMs: HOUR,
  everyMs: 48 * HOUR,
  maxSends: 2,
};

export const tempDir = (): string => mkdtempSync(join(tmpdir(), "chaser-"));

export function setup(options: Partial<AgentOptions> = {}, input: Partial<NewChase> = {}) {
  const dir = tempDir();
  const db = openDb(join(dir, "c.db"));
  const mailer = fakeMailer(join(dir, "outbox.db"));
  const clock = { now: 1_000_000_000_000 };
  const agent = new Agent({ db, mailer, model: scriptedModel, mailFrom: "me@example.com", mailDedupeMs: 23 * HOUR, now: () => clock.now, ...options });
  const chaseId = createChase(db, { ...chaseInput, ...input }, clock.now);
  let event = 0;
  const reply = (text: string): void => {
    db.prepare("INSERT INTO events (id, chase_id, sender, text, received_at) VALUES (?, ?, ?, ?, ?)").run(`e${++event}`, chaseId, "support@shop.example", text, clock.now);
  };
  const status = (): string => (all<{ status: string }>(db, "SELECT status FROM chases WHERE id = ?", chaseId)[0] as { status: string }).status;
  const decisions = (tool: string): string[] => all<{ decision: string }>(db, "SELECT decision FROM audit WHERE tool = ? ORDER BY id", tool).map((r) => r.decision);
  return { dir, db, mailer, clock, agent, chaseId, reply, status, decisions };
}

export const fixedModel = (answer: unknown): Model => ({ source: "synthetic", decide: () => Promise.resolve(answer) });
