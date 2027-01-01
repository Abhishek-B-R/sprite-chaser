import { randomUUID } from "node:crypto";
import { gatewayMailer } from "./mail.js";
import { retryUntilListening, signedPost } from "./sign.js";

const USAGE = `Usage:
  npm run signed -- wake
  npm run signed -- reply <chaseId> "text of the reply" [from]
  npm run signed -- check-mail you@example.com   (on the Sprite; sends one email, asked for twice)`;

async function main([command, a, b, c]: string[]): Promise<void> {
  const env = process.env;
  if (command === "check-mail" && a) {
    const url = env["MAIL_GATEWAY_URL"];
    const from = env["MAIL_FROM"];
    if (!url || !from) throw new Error("set MAIL_GATEWAY_URL and MAIL_FROM in .env first");
    const mailer = gatewayMailer(url.replace(/\/+$/, ""));
    const mail = { from, to: a, subject: "Chaser gateway check", text: "You should receive this exactly once." };
    const key = `check/${randomUUID()}`;
    const first = await mailer.send(mail, key);
    const second = await mailer.send(mail, key);
    console.log(`first id ${first.id}\nsecond id ${second.id}`);
    console.log(first.id === second.id
      ? "Same id: repeated sends are ignored. Keep MAIL_DEDUPE_HOURS=23."
      : "Different ids: the key did not reach the provider. Set MAIL_DEDUPE_HOURS=0.");
    return;
  }
  const secret = env["WEBHOOK_SECRET"];
  if (command !== "wake" && !(command === "reply" && a && b)) throw new Error(USAGE);
  if (!secret) throw new Error("WEBHOOK_SECRET is not set. Run: npm run setup");
  const base = env["CHASER_URL"] || "http://127.0.0.1:8080";
  const eventId = randomUUID();
  const post = (): Promise<Response> => command === "wake"
    ? signedPost(base, "/wake", secret, { at: Date.now() })
    : signedPost(base, "/webhook", secret, { eventId, chaseId: a, from: c || "reply@example.com", text: b });
  const response = await retryUntilListening(post);
  const text = await response.text();
  console.log(response.status, text);
  if (!response.ok) {
    process.exitCode = 1;
  } else if (command === "reply" && a) {
    const status = (JSON.parse(text) as { status?: unknown }).status;
    if (status === "needs_review" || status === "closed") {
      console.log(`The reply is stored, but the chase is ${status.replace("_", " ")}, so it was not read yet.`);
      console.log(`To have it judged: npm run chase -- reopen ${a} && npm run signed -- wake`);
    }
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
