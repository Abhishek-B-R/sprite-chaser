import { parseArgs } from "node:util";
import { addAudit, all, createChase, openDb, type Chase } from "./store.js";

const USAGE = `Usage:
  npm run chase -- add --to them@example.com --title "Refund for order" --goal "The refund you promised has not arrived." --name "Your Name" [--after 48h] [--every 48h] [--max 3]
  npm run chase -- list
  npm run chase -- close <id>
  npm run chase -- reopen <id>`;

export function duration(text: string): number {
  const match = /^(\d+)(m|h|d)$/.exec(text);
  if (!match) throw new Error(`bad duration "${text}": use 30m, 48h or 3d`);
  return Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
}

function main(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      to: { type: "string" }, title: { type: "string" }, goal: { type: "string" }, name: { type: "string" },
      after: { type: "string", default: "48h" }, every: { type: "string", default: "48h" }, max: { type: "string", default: "3" },
    },
  });
  const [command, id] = positionals;
  const db = openDb(process.env["DB_PATH"] || "data/chaser.db");
  if (command === "add") {
    const created = createChase(db, {
      recipient: values.to ?? "", title: values.title ?? "", goal: values.goal ?? "", senderName: values.name ?? "",
      afterMs: duration(values.after), everyMs: duration(values.every), maxSends: Number(values.max),
    }, Date.now());
    console.log(`Added chase ${created}. It is picked up at the next wake: npm run signed -- wake`);
  } else if (command === "list") {
    const chases = all<Chase>(db, "SELECT * FROM chases ORDER BY created_at");
    if (!chases.length) console.log("No chases.");
    for (const c of chases) console.log(`${c.id}  ${c.status.padEnd(12)}  next ${new Date(c.next_due_at).toISOString()}  ${c.title} -> ${c.recipient}`);
  } else if ((command === "close" || command === "reopen") && id) {
    const status = command === "close" ? "closed" : "open";
    const changed = db.prepare("UPDATE chases SET status = ? WHERE id = ?").run(status, id).changes;
    if (!changed) throw new Error("no such chase");
    addAudit(db, { at: Date.now(), chase_id: id, tool: "chase", source: "local", input: "", decision: status, reason: "changed by the owner", result: "" });
    console.log(`Chase ${id} is now ${status}.`);
  } else {
    console.log(USAGE);
    process.exitCode = 1;
  }
}

if (import.meta.filename === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
