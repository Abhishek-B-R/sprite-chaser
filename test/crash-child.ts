// Runs one tick and kills itself at the named point, as a power cut would.
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { fakeMailer, type Mailer } from "../src/mail.js";
import { scriptedModel, type Model } from "../src/model.js";
import { openDb } from "../src/store.js";

const [dir, point, now] = process.argv.slice(2) as [string, string, string];
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
};
const real = fakeMailer(join(dir, "outbox.db"));
const mailer: Mailer = {
  source: "synthetic",
  async send(mail, key) {
    if (point === "before-call") die();
    const out = await real.send(mail, key);
    if (point === "during-call") die();
    return out;
  },
};
const model: Model = { source: "synthetic", decide: (input) => (point === "before-record" ? die() : scriptedModel.decide(input)) };
const agent = new Agent({ db: openDb(join(dir, "c.db")), mailer, model, mailFrom: "me@example.com", mailDedupeMs: 3_600_000, now: () => Number(now) });
await agent.tick("child");
if (point === "after-call") die();
