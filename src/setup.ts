import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (existsSync(".env")) {
  console.log(".env already exists, left unchanged.");
} else {
  const secret = (): string => randomBytes(24).toString("hex");
  const env = readFileSync(".env.example", "utf8")
    .replace(/^WEBHOOK_SECRET=$/m, `WEBHOOK_SECRET=${secret()}`)
    .replace(/^AUDIT_TOKEN=$/m, `AUDIT_TOKEN=${secret()}`);
  writeFileSync(".env", env, { mode: 0o600 });
  console.log("Wrote .env with new random secrets. Start the server with: npm start");
}
