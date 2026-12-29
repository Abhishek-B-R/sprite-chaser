import type { DatabaseSync } from "node:sqlite";
import { Agent } from "./agent.js";
import type { Config } from "./config.js";
import { fakeMailer, gatewayMailer } from "./mail.js";
import { gatewayModel, scriptedModel } from "./model.js";

export function buildAgent(config: Config, db: DatabaseSync): { agent: Agent; info: { mail: string; model: string } } {
  const mailer = config.mailUrl ? gatewayMailer(config.mailUrl) : fakeMailer(`${config.dbPath}.outbox`);
  const model = config.modelUrl ? gatewayModel(config.modelUrl, config.modelName) : scriptedModel;
  const agent = new Agent({ db, mailer, model, mailFrom: config.mailFrom, mailDedupeMs: config.mailDedupeMs, secrets: [config.webhookSecret, config.auditToken] });
  return {
    agent,
    info: {
      mail: config.mailUrl ? "live, through a Sprites connector" : "synthetic (no connector configured)",
      model: config.modelUrl ? "live, through a Sprites connector" : "synthetic (keyword rules)",
    },
  };
}
