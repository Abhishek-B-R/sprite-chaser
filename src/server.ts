import { buildAgent } from "./build.js";
import { loadConfig } from "./config.js";
import { chaserServer } from "./http.js";
import { keyScan, SERVICE_START } from "./page.js";
import { openDb } from "./store.js";

const config = loadConfig();
const db = openDb(config.dbPath);
const { agent, info } = buildAgent(config, db);
const server = chaserServer({ db, agent, webhookSecret: config.webhookSecret, auditToken: config.auditToken, info: { ...info, keys: keyScan(process.env) } });

server.listen(config.port, config.host, () => {
  console.log(`listening on http://${config.host}:${config.port} (email ${info.mail}; model ${info.model})`);
  // Finish anything a crash or a long sleep left behind.
  agent.tick(SERVICE_START).catch((error: unknown) => { console.error(error); });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
