import type { DatabaseSync } from "node:sqlite";
import { all, type AuditRow, type Chase } from "./store.js";

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const PROVIDER_KEY = /^(re_|sk-|gh[pousr]_)|^(RESEND_API_KEY|OPENROUTER_API_KEY)$/;

/** Looks at this process's environment only. It reports what it checked, nothing more. */
export function keyScan(env: Record<string, string | undefined>): string {
  const hits = Object.entries(env).filter(([name, value]) => PROVIDER_KEY.test(name) || PROVIDER_KEY.test(value ?? "")).map(([name]) => name);
  return hits.length
    ? `Warning: these environment variables look like provider keys: ${hits.join(", ")}`
    : `Checked ${Object.keys(env).length} environment variables of this process: no provider key found.`;
}

const CSS = `
:root{color-scheme:light dark;--bg:#f7f6f2;--card:#fff;--text:#1b1b1b;--muted:#54524d;--line:#d9d6cc;--ok:#14602f;--warn:#8a4b00;--bad:#9b1c1c;--link:#0b4f9c}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--card:#1f1f1f;--text:#ececec;--muted:#b5b2ab;--line:#3a3935;--ok:#7fd49b;--warn:#f0b866;--bad:#ff9b9b;--link:#8cc2ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
main{max-width:56rem;margin:0 auto;padding:1rem}
h1{font-size:1.6rem;margin:.5rem 0}h2{font-size:1.2rem;margin:1.5rem 0 .5rem}h3{font-size:1rem;margin:0}
a{color:var(--link)}a:focus-visible,summary:focus-visible{outline:3px solid var(--link);outline-offset:2px}
.muted{color:var(--muted);font-size:.875rem}
ul{list-style:none;padding:0;margin:0;display:grid;gap:.75rem}
li{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.75rem;overflow-wrap:anywhere}
.row{display:flex;flex-wrap:wrap;gap:.25rem .75rem;align-items:baseline}
.tag{border:1px solid currentColor;border-radius:999px;padding:0 .6rem;font-size:.8rem;font-weight:600}
.open{color:var(--link)}.resolved,.sent{color:var(--ok)}.needs_review,.pending,.retry,.retry_later{color:var(--warn)}.refused{color:var(--bad)}
pre{white-space:pre-wrap;margin:.5rem 0 0;font-size:.85rem}
summary{cursor:pointer;min-height:2rem}
.skip{position:absolute;left:-999px}.skip:focus{left:1rem;top:1rem;background:var(--card);padding:.5rem}`;

const layout = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chaser audit</title><style>${CSS}</style></head><body><a class="skip" href="#log">Skip to the log</a><main>${body}</main></body></html>`;

export const errorPage = (): string => layout("<h1>Audit log unavailable</h1><p>The database could not be read. Check the service logs, then reload.</p>");

export function auditPage(db: DatabaseSync, info: { mail: string; model: string; keys: string }): string {
  const chases = all<Chase & { sends: number }>(db, "SELECT c.*, (SELECT COUNT(*) FROM actions a WHERE a.chase_id = c.id) AS sends FROM chases c ORDER BY created_at DESC");
  const titles = new Map(chases.map((c) => [c.id, c.title]));
  const rows = all<AuditRow>(db, "SELECT * FROM audit ORDER BY id DESC LIMIT 300");

  const chaseList = chases
    .map((c) => `<li><div class="row"><h3>${esc(c.title)}</h3><span class="tag ${c.status}">${c.status.replace("_", " ")}</span></div>
<div>To ${esc(c.recipient)}. ${c.sends} of ${c.max_sends} emails used.${c.status === "open" ? ` Next deadline ${when(c.next_due_at)}.` : ""}</div>
<div class="muted">${esc(c.goal)}</div></li>`)
    .join("");

  const logList = rows
    .map((r) => `<li><div class="row"><span class="tag ${esc(r.decision.split(":")[0] ?? "")}">${esc(r.decision.replace("_", " "))}</span><strong>${r.tool}</strong><span class="muted">${when(r.at)} · ${r.source}${r.chase_id ? ` · ${esc(titles.get(r.chase_id) ?? r.chase_id)}` : ""}</span></div>
<div>${esc(r.reason)}${r.result ? `. <span class="muted">${esc(r.result)}</span>` : ""}</div>${r.input ? `<details${r.decision === "refused" ? " open" : ""}><summary>What it saw</summary><pre>${esc(r.input)}</pre></details>` : ""}</li>`)
    .join("");

  return layout(`<h1>Chaser audit</h1>
<p>Every wake, decision and email, newest first. Read only.</p>
<p class="muted">Email: ${esc(info.mail)}. Model: ${esc(info.model)}. Rows marked synthetic never left this machine.<br>${esc(info.keys)}</p>
<h2>Chases</h2>${chases.length ? `<ul>${chaseList}</ul>` : "<p>No chases yet. Add one with <code>npm run chase -- add</code>.</p>"}
<h2 id="log">Log</h2>${rows.length ? `<ul>${logList}</ul>` : "<p>Nothing has happened yet.</p>"}${rows.length === 300 ? '<p class="muted">Showing the latest 300 rows.</p>' : ""}`);
}
