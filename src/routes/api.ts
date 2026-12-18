import { Router, type RequestHandler } from "express";
import { timingSafeEqual } from "node:crypto";
import type { Deps } from "../server.ts";
import type { FeedEvent } from "../events.ts";
import { signPayload } from "../twilio.ts";
import { openSlots } from "../scheduling.ts";

/** HTTP Basic auth for the dashboard and simulator when DASHBOARD_PASSWORD is set. */
export function dashboardAuth(password: string): RequestHandler {
  return (req, res, next) => {
    if (!password) return next();
    const [, encoded = ""] = (req.header("authorization") ?? "").split(" ");
    const supplied = Buffer.from(Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":"));
    const expected = Buffer.from(password);
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return next();
    res.set("WWW-Authenticate", 'Basic realm="Twilio demo dashboard"').sendStatus(401);
  };
}

export function apiRoutes({ config, store, bus, messenger, receptionist }: Deps): Router {
  const router = Router();

  router.get("/api/state", (req, res) => {
    const tenants = store.tenants();
    const tenant = store.tenant(String(req.query.tenant ?? "")) ?? tenants[0];
    res.json({
      system: {
        twilio: messenger.live ? "live" : "simulator",
        ai: receptionist.engine,
        publicBaseUrl: config.publicBaseUrl,
        webhooks: {
          sms: `${config.publicBaseUrl}/webhooks/sms`,
          voice: `${config.publicBaseUrl}/webhooks/voice`,
          voiceStatus: `${config.publicBaseUrl}/webhooks/voice/status`,
        },
      },
      tenants: tenants.map(({ id, name, phone_number, mode }) => ({ id, name, phone_number, mode })),
      tenant,
      stats: store.stats(tenant.id),
      slots: openSlots(store, tenant),
      conversations: store.conversations(tenant.id),
      calls: store.calls(tenant.id),
      appointments: store.appointments(tenant.id),
      events: store.events(tenant.id, 150),
    });
  });

  router.post("/api/tenants/:id/mode", (req, res) => {
    const mode = req.body?.mode;
    if (!store.tenant(req.params.id) || (mode !== "ai" && mode !== "forward")) return res.sendStatus(400);
    store.setTenantMode(req.params.id, mode);
    bus.publish(req.params.id, "tenant.mode_changed", { mode });
    res.json({ ok: true });
  });

  /** Live feed for the dashboard (Server-Sent Events). */
  router.get("/api/stream", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const onEvent = (e: FeedEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    bus.on("event", onEvent);
    req.on("close", () => {
      clearInterval(ping);
      bus.off("event", onEvent);
    });
  });

  /**
   * Simulator: sends a webhook to this server exactly as Twilio would, signed with the
   * auth token, so it passes through the same signature check and handlers as real traffic.
   */
  router.post("/api/simulate", async (req, res) => {
    const { path, params } = req.body as { path: string; params: Record<string, string> };
    if (typeof path !== "string" || !path.startsWith("/webhooks/") || typeof params !== "object") return res.sendStatus(400);
    const clean = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const response = await fetch(`http://127.0.0.1:${req.socket.localPort}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signPayload(config, path, clean) },
      body: new URLSearchParams(clean),
    });
    bus.publish(null, "webhook.simulated", { path, status: response.status });
    res.json({ status: response.status, contentType: response.headers.get("content-type"), body: await response.text() });
  });

  return router;
}
