import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { postJson, TransientError } from "./errors.js";

export interface Mail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  source: "synthetic" | "live";
  send(mail: Mail, idempotencyKey: string): Promise<{ id: string }>;
}

/** Resend through a Sprites Custom API connector. No key here: the gateway adds it. */
export function gatewayMailer(baseUrl: string): Mailer {
  return {
    source: "live",
    async send(mail, idempotencyKey) {
      const reply = (await postJson(`${baseUrl}/emails`, mail, { "idempotency-key": idempotencyKey }, 20_000)) as { id?: unknown } | null;
      if (typeof reply?.id !== "string") throw new TransientError("no message id in the response");
      return { id: reply.id };
    },
  };
}

/** A stand-in provider on disk that ignores a repeated key, like the real one does. Nothing leaves the machine. */
export function fakeMailer(path: string): Mailer & { delivered(): Mail[] } {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS outbox (key TEXT PRIMARY KEY, id TEXT NOT NULL, mail TEXT NOT NULL)");
  return {
    source: "synthetic",
    send(mail, idempotencyKey) {
      db.prepare("INSERT OR IGNORE INTO outbox VALUES (?, ?, ?)").run(idempotencyKey, `synthetic-${randomUUID()}`, JSON.stringify(mail));
      const row = db.prepare("SELECT id FROM outbox WHERE key = ?").get(idempotencyKey) as { id: string };
      return Promise.resolve({ id: row.id });
    },
    delivered() {
      return (db.prepare("SELECT mail FROM outbox ORDER BY rowid").all() as { mail: string }[]).map((r) => JSON.parse(r.mail) as Mail);
    },
  };
}
