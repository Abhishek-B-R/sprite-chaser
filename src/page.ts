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

/** Rows read for one page view, and entries shown after idle wakes are folded together. */
const FETCH_ROWS = 2000;
const SHOWN_ITEMS = 300;

/** The trigger the server logs when its process starts. */
export const SERVICE_START = "service start";
/**
 * When a stopped Sprite is woken by its automation, the service starts and checks, then the scheduled wake
 * checks again a moment later. That is one wake, so a start followed this closely by another tick is not counted.
 */
const SAME_WAKE_MS = 120_000;
const WAKE_SUMMARY = `SELECT COUNT(*) AS n, MIN(at) AS first, MAX(at) AS last FROM (
  SELECT at, input, LEAD(at) OVER (ORDER BY id) AS next_at FROM audit WHERE tool = 'wake'
) WHERE NOT (input = ? AND next_at IS NOT NULL AND next_at - at < ?)`;

export type LogItem = { row: AuditRow } | { idle: { count: number; first: number; last: number } };

/**
 * Folds runs of idle wakes into one entry. Rows come newest first. A wake is idle when the next row written
 * after it is another wake, or when it is the newest row: the tick logged nothing else, so nothing was due.
 * A single idle wake stays a normal row.
 */
export function collapseIdleWakes(newestFirst: AuditRow[]): LogItem[] {
  const out: LogItem[] = [];
  let run: AuditRow[] = [];
  const flush = (): void => {
    if (run.length === 1) out.push({ row: run[0] as AuditRow });
    else if (run.length > 1) out.push({ idle: { count: run.length, first: (run.at(-1) as AuditRow).at, last: (run[0] as AuditRow).at } });
    run = [];
  };
  newestFirst.forEach((row, i) => {
    const newer = i === 0 ? undefined : newestFirst[i - 1];
    if (row.tool === "wake" && (newer === undefined || newer.tool === "wake")) {
      run.push(row);
      return;
    }
    flush();
    out.push({ row });
  });
  flush();
  return out;
}

export function auditPage(db: DatabaseSync, info: { mail: string; model: string; keys: string }): string {
  const chases = all<Chase & { sends: number }>(db, "SELECT c.*, (SELECT COUNT(*) FROM actions a WHERE a.chase_id = c.id AND a.state != 'refused') AS sends FROM chases c ORDER BY created_at DESC");
  const titles = new Map(chases.map((c) => [c.id, c.title]));
  const items = collapseIdleWakes(all<AuditRow>(db, "SELECT * FROM audit ORDER BY id DESC LIMIT ?", FETCH_ROWS)).slice(0, SHOWN_ITEMS);
  const wakes = all<{ n: number; first: number | null; last: number | null }>(db, WAKE_SUMMARY, SERVICE_START, SAME_WAKE_MS)[0];
  const wakeLine = wakes && wakes.n > 0 && wakes.first !== null && wakes.last !== null
    ? `<p>Woken ${wakes.n} ${wakes.n === 1 ? "time" : "times"} since ${when(wakes.first)}. Latest wake ${when(wakes.last)}.</p>`
    : "<p>Not woken yet.</p>";

  const chaseList = chases
    .map((c) => `<li><div class="row"><h3>${esc(c.title)}</h3><span class="tag ${c.status}">${c.status.replace("_", " ")}</span></div>
<div>To ${esc(c.recipient)}. ${c.sends} of ${c.max_sends} emails used.${c.status === "open" ? ` Next deadline ${when(c.next_due_at)}.` : ""}</div>
<div class="muted">${esc(c.goal)}</div></li>`)
    .join("");

  const logList = items
    .map((item) => {
      if ("idle" in item) {
        const { count, first, last } = item.idle;
        return `<li><div class="row"><span class="tag tick">idle</span><strong>wake</strong><span class="muted">${when(first)} to ${when(last)}</span></div>
<div>Woke ${count} times, nothing was due. Each wake checked every open chase and went back to sleep.</div></li>`;
      }
      const r = item.row;
      return `<li><div class="row"><span class="tag ${esc(r.decision.split(":")[0] ?? "")}">${esc(r.decision.replace("_", " "))}</span><strong>${r.tool}</strong><span class="muted">${when(r.at)} · ${r.source}${r.chase_id ? ` · ${esc(titles.get(r.chase_id) ?? r.chase_id)}` : ""}</span></div>
<div>${esc(r.reason)}${r.result ? `. <span class="muted">${esc(r.result)}</span>` : ""}</div>${r.input ? `<details${r.decision === "refused" ? " open" : ""}><summary>What it saw</summary><pre>${esc(r.input)}</pre></details>` : ""}</li>`;
    })
    .join("");

  return layout(`<h1>Chaser audit</h1>
<p>Every wake, decision and email, newest first. Read only.</p>
${wakeLine}
<p class="muted">Email: ${esc(info.mail)}. Model: ${esc(info.model)}. Rows marked synthetic never left this machine.<br>${esc(info.keys)}</p>
<h2>Chases</h2>${chases.length ? `<ul>${chaseList}</ul>` : "<p>No chases yet. Add one with <code>npm run chase -- add</code>.</p>"}
<h2 id="log">Log</h2>${items.length ? `<ul>${logList}</ul>` : "<p>Nothing has happened yet.</p>"}${items.length === SHOWN_ITEMS ? `<p class="muted">Showing the latest ${SHOWN_ITEMS} entries.</p>` : ""}`);
}
