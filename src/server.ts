import express from "express";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { configProblems, loadConfig, type Config } from "./config.ts";
import { Store } from "./db.ts";
import { Jobs } from "./jobs.ts";
import { realGateways, type Gateways } from "./gateways.ts";
import type { Services } from "./context.ts";
import { webhookRoutes } from "./routes/webhooks.ts";
import { setupRoutes } from "./routes/setup.ts";
import { apiRoutes } from "./routes/api.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Builds the app. The database connects lazily on the first request, so importing this
 * module has no side effects (Vercel imports it to get the default export).
 */
export function createApp(opts: { config?: Config; gateways?: Gateways } = {}) {
  const config = opts.config ?? loadConfig();
  let ready: Promise<Services> | null = null;
  const services = (): Promise<Services> => {
    ready ??= Store.open(config)
      .then((store) => {
        const jobs: Jobs = new Jobs((key, err) => console.error(`[job ${key}]`, err));
        return { config, store, jobs, gateways: opts.gateways ?? realGateways };
      })
      .catch((err) => {
        ready = null; // let the next request retry (e.g. database was still provisioning)
        throw err;
      });
    return ready;
  };

  const app = express();
  app.set("trust proxy", true); // Vercel / tunnels: real protocol + host come from X-Forwarded-*
  app.disable("x-powered-by");
  app.use("/api", express.json({ limit: "64kb" }));

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/api/setup/status", (_req, res) => {
    res.json({ problems: configProblems(config), accessCodeRequired: Boolean(config.accessCode) });
  });

  // Routes are built once services exist; until then requests wait for the database.
  let routes: express.Router | null = null;
  app.use(async (req, res, next) => {
    try {
      const s = await services();
      routes ??= express.Router().use(setupRoutes(s), apiRoutes(s)).use("/w/:ws/webhooks", webhookRoutes(s));
    } catch (err) {
      console.error(err);
      res.status(503).json({ error: "server_not_ready", problems: configProblems(config), detail: String(err instanceof Error ? err.message : err) });
      return;
    }
    routes(req, res, next);
  });

  // Local runs serve the dashboard; on Vercel, public/ is served by the CDN instead.
  app.use(express.static(path.join(here, "..", "public")));

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: "internal_error" });
  });

  return { app, config, services };
}

export default createApp().app;
