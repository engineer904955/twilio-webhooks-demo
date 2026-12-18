import express, { type RequestHandler } from "express";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadConfig, type Config } from "./config.ts";
import { Store } from "./db.ts";
import { EventBus } from "./events.ts";
import { Jobs } from "./jobs.ts";
import { Messenger, verifyTwilioSignature } from "./twilio.ts";
import { ClaudeBrain, RulesBrain, type Brain } from "./ai.ts";
import { Receptionist } from "./receptionist.ts";
import { seedTenants } from "./seed.ts";
import { smsRoutes } from "./routes/sms.ts";
import { voiceRoutes } from "./routes/voice.ts";
import { apiRoutes, dashboardAuth } from "./routes/api.ts";

export interface Deps {
  config: Config;
  store: Store;
  bus: EventBus;
  jobs: Jobs;
  messenger: Messenger;
  receptionist: Receptionist;
  verify: RequestHandler;
}

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp(opts: { config?: Config; brain?: Brain } = {}) {
  const config = opts.config ?? loadConfig();
  const store = new Store(config.dbPath);
  seedTenants(store, config);
  const bus = new EventBus(store);
  const jobs = new Jobs((key, err) => bus.publish(null, "job.error", { key, error: String(err instanceof Error ? err.stack : err) }));
  const brain = opts.brain ?? (config.aiMode === "claude" ? new ClaudeBrain() : new RulesBrain());
  const deps: Deps = {
    config,
    store,
    bus,
    jobs,
    messenger: new Messenger(config),
    receptionist: new Receptionist(store, bus, brain),
    verify: verifyTwilioSignature(config, bus),
  };

  const app = express();
  app.set("trust proxy", true);
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  // Twilio posts form-encoded bodies. Webhooks are protected by signature, not by the dashboard password.
  app.use("/webhooks", express.urlencoded({ extended: false, limit: "64kb" }));
  app.use(smsRoutes(deps), voiceRoutes(deps));

  const auth = dashboardAuth(config.dashboardPassword);
  app.use("/api", auth, express.json({ limit: "64kb" }));
  app.use(apiRoutes(deps));
  app.use(auth, express.static(path.join(here, "..", "public")));

  return { app, ...deps };
}

if (import.meta.main) {
  const { app, config, messenger, receptionist, jobs } = createApp();
  const server = app.listen(config.port, () => {
    console.log(`\n  Twilio webhooks demo → http://localhost:${config.port}`);
    console.log(`  Twilio: ${messenger.live ? "LIVE (real SMS will be sent)" : "simulator (outbound SMS logged, not sent)"}`);
    console.log(`  AI:     ${receptionist.engine === "claude" ? "Claude (claude-opus-5-5)" : "rules engine (set ANTHROPIC_API_KEY for Claude)"}`);
    console.log(`  Public: ${config.publicBaseUrl}\n`);
  });
  const shutdown = () => server.close(() => jobs.idle().then(() => process.exit(0)));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
