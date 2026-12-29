export interface Config {
  webhookSecret: string;
  auditToken: string;
  port: number;
  host: string;
  dbPath: string;
  mailUrl: string | null;
  mailFrom: string;
  mailDedupeMs: number;
  modelUrl: string | null;
  modelName: string;
}

type Env = Record<string, string | undefined>;

function url(env: Env, name: string): string | null {
  const value = env[name];
  if (!value) return null;
  if (!/^https?:\/\//.test(value) || !URL.canParse(value)) throw new Error(`${name} must be an http or https URL`);
  return value.replace(/\/+$/, "");
}

function secret(env: Env, name: string): string {
  const value = env[name];
  if (!value || value.length < 16) throw new Error(`${name} must be at least 16 characters. Run: npm run setup`);
  return value;
}

function int(env: Env, name: string, fallback: number, max: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isInteger(value) || value < 0 || value > max) throw new Error(`${name} must be a whole number from 0 to ${max}`);
  return value;
}

export function loadConfig(env: Env = process.env): Config {
  const mailUrl = url(env, "MAIL_GATEWAY_URL");
  const mailFrom = env["MAIL_FROM"] || "chaser@example.com";
  if (mailUrl && !env["MAIL_FROM"]) throw new Error("MAIL_FROM is required when MAIL_GATEWAY_URL is set");
  return {
    webhookSecret: secret(env, "WEBHOOK_SECRET"),
    auditToken: secret(env, "AUDIT_TOKEN"),
    port: int(env, "PORT", 8080, 65535),
    host: env["HOST"] || "0.0.0.0",
    dbPath: env["DB_PATH"] || "data/chaser.db",
    mailUrl,
    mailFrom,
    // The provider keeps keys for 24 hours; never go past that.
    mailDedupeMs: int(env, "MAIL_DEDUPE_HOURS", 23, 23) * 3_600_000,
    modelUrl: url(env, "MODEL_CHAT_URL"),
    modelName: env["MODEL_NAME"] || "openrouter/auto",
  };
}
