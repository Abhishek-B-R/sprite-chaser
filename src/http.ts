import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Agent } from "./agent.js";
import { auditPage, errorPage } from "./page.js";
import { sign } from "./sign.js";
import { addAudit, all, tx } from "./store.js";

export interface ServerOptions {
  db: DatabaseSync;
  agent: Agent;
  webhookSecret: string;
  auditToken: string;
  info: { mail: string; model: string; keys: string };
}

const MAX_BODY = 16 * 1024;
const WINDOW_S = 300;

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();
const same = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

function send(res: ServerResponse, status: number, body: string, type = "application/json", headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    ...headers,
  });
  res.end(body);
}
const json = (res: ServerResponse, status: number, value: object): void => { send(res, status, JSON.stringify(value)); };

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  return size > MAX_BODY ? null : Buffer.concat(chunks).toString("utf8");
}

export function chaserServer(o: ServerOptions): Server {
  const reject = (res: ServerResponse, status: number, reason: string, path: string): void => {
    // Only signature failures are logged, and capped, so strangers cannot fill the disk.
    const recent = all(o.db, "SELECT 1 FROM audit WHERE decision = 'refused' AND tool = 'webhook' AND at > ?", Date.now() - 3_600_000);
    if (recent.length < 20) addAudit(o.db, { at: Date.now(), chase_id: null, tool: "webhook", source: "local", input: path, decision: "refused", reason, result: `HTTP ${status}` });
    json(res, status, { error: reason });
  };

  async function signed(req: IncomingMessage, res: ServerResponse, path: string): Promise<Record<string, unknown> | null> {
    const body = await readBody(req);
    if (body === null) { json(res, 413, { error: "body too large" }); return null; }
    const timestamp = Number(req.headers["x-chaser-timestamp"]);
    const signature = String(req.headers["x-chaser-signature"] ?? "");
    const nowS = Math.floor(Date.now() / 1000);
    if (!Number.isInteger(timestamp) || Math.abs(nowS - timestamp) > WINDOW_S) { reject(res, 401, "missing or old timestamp", path); return null; }
    if (!same(signature, await sign(o.webhookSecret, timestamp, path, body))) { reject(res, 401, "bad signature", path); return null; }
    const fresh = tx(o.db, () => {
      o.db.prepare("DELETE FROM seen_signatures WHERE at < ?").run(nowS - WINDOW_S * 2);
      return o.db.prepare("INSERT OR IGNORE INTO seen_signatures VALUES (?, ?)").run(signature, nowS).changes === 1;
    });
    if (!fresh) { reject(res, 409, "replayed request", path); return null; }
    try {
      const value: unknown = JSON.parse(body);
      if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
    } catch { /* handled below */ }
    json(res, 400, { error: "body must be a JSON object" });
    return null;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const route = `${req.method ?? ""} ${path}`;

    if (route === "GET /healthz") { json(res, 200, { ok: true }); return; }
    if (route === "GET /") { send(res, 302, "", "text/plain", { location: "/audit" }); return; }

    if (route === "GET /audit") {
      const [scheme, value] = (req.headers.authorization ?? "").split(" ");
      const password = scheme === "Basic" ? Buffer.from(value ?? "", "base64").toString().split(":").slice(1).join(":") : "";
      if (!same(password, o.auditToken)) {
        send(res, 401, "Sign in with any user name and your AUDIT_TOKEN as the password.", "text/plain", { "www-authenticate": 'Basic realm="audit", charset="UTF-8"' });
        return;
      }
      let html: string;
      try {
        html = auditPage(o.db, o.info);
      } catch (error) {
        console.error(error);
        send(res, 500, errorPage(), "text/html");
        return;
      }
      send(res, 200, html, "text/html");
      return;
    }

    if (route === "POST /wake") {
      if (!(await signed(req, res, path))) return;
      await o.agent.tick("signed /wake");
      json(res, 200, { ok: true });
      return;
    }

    if (route === "POST /webhook") {
      const payload = await signed(req, res, path);
      if (!payload) return;
      const { eventId, chaseId, from, text } = payload;
      const ok = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
      if (!ok(eventId, 200) || !ok(chaseId, 64) || !ok(from, 200) || !ok(text, 8000)) { json(res, 400, { error: "need eventId, chaseId, from and text" }); return; }
      if (!all(o.db, "SELECT 1 FROM chases WHERE id = ?", chaseId).length) { json(res, 404, { error: "no such chase" }); return; }
      const added = o.db.prepare("INSERT OR IGNORE INTO events (id, chase_id, sender, text, received_at) VALUES (?, ?, ?, ?, ?)").run(eventId, chaseId, from, text, Date.now()).changes === 1;
      if (added) addAudit(o.db, { at: Date.now(), chase_id: chaseId, tool: "webhook", source: "local", input: `${from}: ${text}`, decision: "received", reason: "signed reply", result: "stored" });
      // Held open until the work is done, so the Sprite stays awake for it.
      await o.agent.tick("signed /webhook");
      // Only open chases read replies. Saying where the chase stands tells the sender whether it was judged.
      const chase = all<{ status: string }>(o.db, "SELECT status FROM chases WHERE id = ?", chaseId)[0];
      json(res, 200, { ok: true, duplicate: !added, status: chase?.status ?? "unknown" });
      return;
    }

    json(res, 404, { error: "not found" });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    });
  });
}
