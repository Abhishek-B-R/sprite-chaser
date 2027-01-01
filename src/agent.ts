import type { DatabaseSync } from "node:sqlite";
import { TransientError } from "./errors.js";
import type { Mailer } from "./mail.js";
import type { Model, ModelInput } from "./model.js";
import { checkSend, parseDecision, type Decision } from "./policy.js";
import { addAudit, all, tx, type Action, type AuditRow, type Chase, type InboundEvent } from "./store.js";

export interface AgentOptions {
  db: DatabaseSync;
  mailer: Mailer;
  model: Model;
  mailFrom: string;
  mailDedupeMs: number;
  secrets?: string[];
  now?: () => number;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A connector that fails this many times in a row on one chase (about a day of hourly wakes) needs a person. */
export const MAX_MODEL_FAILURES = 24;
/** An answer that cannot be used is asked again this many times before the chase goes to review. */
export const MAX_UNUSABLE_RETRIES = 2;
const UNUSABLE = "the model answer could not be used";
const FAILED = "the model call did not finish";

/**
 * One tick does all the work that is due and returns, so the Sprite can go back to sleep.
 * Only one process may tick a database: the server (or a demo). The CLI only adds and edits chases.
 */
export class Agent {
  private readonly o: AgentOptions;
  private readonly now: () => number;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: AgentOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  tick(trigger: string): Promise<void> {
    const run = this.queue.then(() => this.run(trigger));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private log(row: Omit<AuditRow, "id" | "at">): void {
    addAudit(this.o.db, { at: this.now(), ...row });
  }

  private async run(trigger: string): Promise<void> {
    this.log({ chase_id: null, tool: "wake", source: "local", input: trigger, decision: "tick", reason: "woken", result: "" });
    await this.reconcile();
    for (const chase of all<Chase>(this.o.db, "SELECT * FROM chases WHERE status = 'open' ORDER BY next_due_at")) {
      await this.step(chase);
    }
  }

  /** Anything still pending was interrupted, or failed in a way that may pass. */
  private async reconcile(): Promise<void> {
    for (const action of all<Action>(this.o.db, "SELECT * FROM actions WHERE state = 'pending' ORDER BY id")) {
      if (!this.isOpen(action.chase_id)) {
        this.hold(action, "unfinished send on a chase that is no longer open");
      } else if (this.now() - action.created_at < this.o.mailDedupeMs) {
        this.log({ chase_id: action.chase_id, tool: "mail", source: this.o.mailer.source, input: action.idem_key, decision: "retry", reason: "unfinished send, still inside the provider's duplicate window", result: "sending again with the same key" });
        await this.deliver(action);
      } else {
        this.hold(action, "unfinished send, too old to repeat safely");
      }
    }
  }

  /**
   * Model calls on this chase that ended in "retry later", counted back to the last usable answer or the last
   * time the owner reopened it. With a reason prefix, only those retries count and any other row ends the run.
   */
  private failedModelCalls(chaseId: string, reasonPrefix: string | null): number {
    const rows = all<{ tool: string; decision: string; reason: string }>(
      this.o.db,
      "SELECT tool, decision, reason FROM audit WHERE chase_id = ? AND tool IN ('model', 'chase') ORDER BY id DESC LIMIT ?",
      chaseId,
      MAX_MODEL_FAILURES + 1,
    );
    let n = 0;
    for (const r of rows) {
      if (r.tool !== "model" || r.decision !== "retry_later") break;
      if (reasonPrefix !== null && !r.reason.startsWith(reasonPrefix)) break;
      n++;
    }
    return n;
  }

  private isOpen(chaseId: string): boolean {
    return all(this.o.db, "SELECT 1 FROM chases WHERE id = ? AND status = 'open'", chaseId).length === 1;
  }

  private hold(action: Action, reason: string): void {
    tx(this.o.db, () => {
      this.o.db.prepare("UPDATE actions SET state = 'needs_review' WHERE id = ?").run(action.id);
      this.o.db.prepare("UPDATE chases SET status = 'needs_review' WHERE id = ? AND status = 'open'").run(action.chase_id);
      this.log({ chase_id: action.chase_id, tool: "mail", source: this.o.mailer.source, input: action.idem_key, decision: "needs_review", reason, result: "not sent again; check your provider's log" });
    });
  }

  /**
   * The provider said no (a wrong token, a bad sender), so nothing went out. It does not use up an email or
   * start the gap, and the deadline is put back, so a reopened chase sends as soon as it is fixed.
   */
  private refused(action: Action, detail: string): void {
    tx(this.o.db, () => {
      this.o.db.prepare("UPDATE actions SET state = 'refused' WHERE id = ?").run(action.id);
      this.o.db.prepare("UPDATE chases SET status = 'needs_review', next_due_at = ? WHERE id = ? AND status = 'open'").run(action.created_at, action.chase_id);
      this.log({ chase_id: action.chase_id, tool: "mail", source: this.o.mailer.source, input: action.idem_key, decision: "needs_review", reason: `the provider refused the send: ${detail}`, result: "nothing was sent; fix the connector, then reopen the chase" });
    });
  }

  private async deliver(action: Action): Promise<void> {
    const source = this.o.mailer.source;
    try {
      const { id } = await this.o.mailer.send({ from: action.sender, to: action.recipient, subject: action.subject, text: action.body }, action.idem_key);
      tx(this.o.db, () => {
        this.o.db.prepare("UPDATE actions SET state = 'sent', provider_id = ? WHERE id = ?").run(id, action.id);
        this.log({ chase_id: action.chase_id, tool: "mail", source, input: `to ${action.recipient}: ${action.subject}\n\n${action.body}`, decision: "sent", reason: "passed every outbound rule", result: `message id ${id}` });
      });
    } catch (error) {
      if (error instanceof TransientError) {
        this.log({ chase_id: action.chase_id, tool: "mail", source, input: action.idem_key, decision: "pending", reason: "the send did not finish", result: message(error) });
      } else {
        this.refused(action, message(error));
      }
    }
  }

  private async step(chase: Chase): Promise<void> {
    const { db, model } = this.o;
    if (all(db, "SELECT 1 FROM actions WHERE chase_id = ? AND state = 'pending'", chase.id).length) return;
    const events = all<InboundEvent>(db, "SELECT * FROM events WHERE chase_id = ? AND processed = 0 ORDER BY received_at", chase.id);
    const due = chase.next_due_at <= this.now();
    if (!due && events.length === 0) return;

    const attempts = all<Action>(db, "SELECT * FROM actions WHERE chase_id = ? ORDER BY id", chase.id);
    // Emails that went out, or may have. A send the provider refused never left.
    const past = attempts.filter((a) => a.state !== "refused");
    const setChase = (status: Chase["status"], nextDue: number): void => {
      db.prepare("UPDATE chases SET status = ?, next_due_at = ? WHERE id = ? AND status = 'open'").run(status, nextDue, chase.id);
    };
    const markRead = (): void => {
      for (const e of events) db.prepare("UPDATE events SET processed = 1 WHERE id = ?").run(e.id);
    };

    if (events.length === 0 && past.length >= chase.max_sends) {
      tx(db, () => {
        setChase("needs_review", chase.next_due_at);
        this.log({ chase_id: chase.id, tool: "policy", source: "local", input: "", decision: "needs_review", reason: `sent all ${chase.max_sends} allowed emails with no result`, result: "waiting for you" });
      });
      return;
    }

    const input: ModelInput = {
      title: chase.title,
      goal: chase.goal,
      senderName: chase.sender_name,
      followUpsSent: past.length,
      maxFollowUps: chase.max_sends,
      deadlinePassed: due,
      // Only the newest few, trimmed: a flood of replies cannot grow the prompt without limit.
      replies: events.slice(-5).map((e) => ({ from: e.sender, text: e.text.slice(0, 2000) })),
    };
    const seen = input.replies.map((r) => `${r.from}: ${r.text}`).join("\n") || "deadline passed, no reply";

    let decision: Decision;
    try {
      decision = parseDecision(await model.decide(input));
    } catch (error) {
      const transient = error instanceof TransientError;
      const streak = this.failedModelCalls(chase.id, transient ? null : UNUSABLE);
      const limit = transient ? MAX_MODEL_FAILURES - 1 : MAX_UNUSABLE_RETRIES;
      if (streak < limit) {
        // Replies stay unread, so the next wake asks again with the same input.
        const reason = transient ? FAILED : `${UNUSABLE}, asking again at the next wake`;
        this.log({ chase_id: chase.id, tool: "model", source: model.source, input: seen, decision: "retry_later", reason, result: message(error) });
        return;
      }
      tx(db, () => {
        setChase("needs_review", chase.next_due_at);
        const reason = transient ? `the model call failed ${streak + 1} times in a row; check the model connector` : `${UNUSABLE} ${streak + 1} times in a row`;
        this.log({ chase_id: chase.id, tool: "model", source: model.source, input: seen, decision: "needs_review", reason, result: `${message(error)}. Replies are kept unread; reopen the chase to try again` });
      });
      return;
    }
    this.log({ chase_id: chase.id, tool: "model", source: model.source, input: seen, decision: `${decision.classification}: ${decision.action}`, reason: decision.reason, result: decision.action === "send" ? decision.subject : "" });

    const nextDue = due ? this.now() + chase.every_ms : chase.next_due_at;
    if (decision.action !== "send") {
      tx(db, () => {
        markRead();
        const status = decision.action === "resolve" ? "resolved" : decision.action === "escalate" ? "needs_review" : "open";
        setChase(status, nextDue);
      });
      return;
    }

    const lastSendAt = past.at(-1)?.created_at ?? null;
    const violations = checkSend(chase, decision, { now: this.now(), sends: past.length, lastSendAt, secrets: this.o.secrets ?? [] });
    if (violations.length) {
      tx(db, () => {
        markRead();
        // A refused draft never moves the deadline earlier.
        setChase("open", Math.max(nextDue, lastSendAt === null ? 0 : lastSendAt + chase.every_ms));
        this.log({ chase_id: chase.id, tool: "policy", source: "local", input: `${decision.subject}\n\n${decision.body}`, decision: "refused", reason: violations.map((v) => v.detail).join("; "), result: "nothing sent" });
      });
      return;
    }

    // Written before the call: after a crash, reconcile() finds it and repeats it with the same key.
    const action = tx(db, () => {
      // You may have closed it while the model was thinking.
      if (!this.isOpen(chase.id)) return null;
      markRead();
      setChase("open", this.now() + chase.every_ms);
      const key = `chase/${chase.id}/send/${attempts.length + 1}`;
      db.prepare("INSERT INTO actions (chase_id, idem_key, sender, recipient, subject, body, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
        .run(chase.id, key, this.o.mailFrom, chase.recipient, decision.subject, decision.body, this.now());
      return all<Action>(db, "SELECT * FROM actions WHERE idem_key = ?", key)[0] as Action;
    });
    if (action) await this.deliver(action);
  }
}
