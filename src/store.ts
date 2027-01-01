import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export type ChaseStatus = "open" | "resolved" | "needs_review" | "closed";

export interface Chase {
  id: string;
  title: string;
  goal: string;
  recipient: string;
  sender_name: string;
  status: ChaseStatus;
  created_at: number;
  next_due_at: number;
  every_ms: number;
  max_sends: number;
}

export interface Action {
  id: number;
  chase_id: string;
  idem_key: string;
  sender: string;
  recipient: string;
  subject: string;
  body: string;
  /** refused: the provider answered no, so nothing went out. needs_review: it may have gone out. */
  state: "pending" | "sent" | "needs_review" | "refused";
  provider_id: string | null;
  created_at: number;
}

export interface InboundEvent {
  id: string;
  chase_id: string;
  sender: string;
  text: string;
  received_at: number;
}

export interface AuditRow {
  id: number;
  at: number;
  chase_id: string | null;
  tool: "chase" | "wake" | "webhook" | "model" | "policy" | "mail";
  source: "synthetic" | "live" | "local";
  input: string;
  decision: string;
  reason: string;
  result: string;
}

const MIGRATIONS = [
  `CREATE TABLE chases (
     id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, recipient TEXT NOT NULL,
     sender_name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
     next_due_at INTEGER NOT NULL, every_ms INTEGER NOT NULL, max_sends INTEGER NOT NULL);
   CREATE TABLE events (
     id TEXT PRIMARY KEY, chase_id TEXT NOT NULL REFERENCES chases(id), sender TEXT NOT NULL,
     text TEXT NOT NULL, received_at INTEGER NOT NULL, processed INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE actions (
     id INTEGER PRIMARY KEY, chase_id TEXT NOT NULL REFERENCES chases(id), idem_key TEXT NOT NULL UNIQUE,
     sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
     state TEXT NOT NULL, provider_id TEXT, created_at INTEGER NOT NULL);
   CREATE TABLE audit (
     id INTEGER PRIMARY KEY, at INTEGER NOT NULL, chase_id TEXT, tool TEXT NOT NULL, source TEXT NOT NULL,
     input TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL, result TEXT NOT NULL);
   CREATE TABLE seen_signatures (sig TEXT PRIMARY KEY, at INTEGER NOT NULL);`,
  // The refused-webhook cap and the wake summary on the audit page filter on tool and time.
  `CREATE INDEX audit_tool_at ON audit(tool, at);`,
];

export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
  const from = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  MIGRATIONS.slice(from).forEach((sql, i) => {
    tx(db, () => {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${from + i + 1}`);
    });
  });
  return db;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function all<T>(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function addAudit(db: DatabaseSync, row: Omit<AuditRow, "id">): void {
  db.prepare(
    "INSERT INTO audit (at, chase_id, tool, source, input, decision, reason, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(row.at, row.chase_id, row.tool, row.source, row.input.slice(0, 2000), row.decision, row.reason, row.result.slice(0, 2000));
}

export interface NewChase {
  title: string;
  goal: string;
  recipient: string;
  senderName: string;
  afterMs: number;
  everyMs: number;
  maxSends: number;
}

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}$/i;

export function createChase(db: DatabaseSync, input: NewChase, now: number): string {
  const title = input.title.trim();
  const goal = input.goal.trim();
  const senderName = input.senderName.trim();
  if (!EMAIL.test(input.recipient)) throw new Error("recipient must be one plain email address");
  if (!title || title.length > 100 || /[\r\n]/.test(title)) throw new Error("title must be one line of 1 to 100 characters");
  if (!goal || goal.length > 1000) throw new Error("goal must be 1 to 1000 characters");
  if (!senderName || senderName.length > 60 || /[\r\n<>"]/.test(senderName)) throw new Error("name must be 1 to 60 plain characters");
  const year = 365 * 86_400_000;
  if (!(input.afterMs >= 0 && input.afterMs <= year)) throw new Error("after must be from 0m to 365d");
  if (!(input.everyMs >= 3_600_000 && input.everyMs <= year)) throw new Error("every must be from 1h to 365d");
  if (!Number.isInteger(input.maxSends) || input.maxSends < 1 || input.maxSends > 10) throw new Error("max must be 1 to 10");
  const id = randomUUID();
  tx(db, () => {
    db.prepare("INSERT INTO chases VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)").run(
      id, title, goal, input.recipient, senderName, now, now + input.afterMs, input.everyMs, input.maxSends,
    );
    addAudit(db, {
      at: now, chase_id: id, tool: "chase", source: "local", input: goal, decision: "created",
      reason: "added by the owner", result: `recipient fixed as ${input.recipient}, up to ${input.maxSends} emails`,
    });
  });
  return id;
}
