import { Router } from "express";
import type { Services } from "../context.ts";
import { workspaceContext } from "../context.ts";
import type { Workspace } from "../db.ts";
import { decrypt, mask } from "../crypto.ts";
import { openSlots } from "../scheduling.ts";
import { originOf, signPayload } from "../twilio.ts";
import { requireSession } from "./setup.ts";

/** Dashboard + simulator API. Everything here is scoped to the tester's own workspace. */
export function apiRoutes(s: Services): Router {
  const router = Router();
  router.use("/api/state", requireSession(s));
  router.use("/api/tenants", requireSession(s));
  router.use("/api/simulate", requireSession(s));

  /** Dashboard state. With ?since=<event id>, answers {unchanged: true} when nothing happened (cheap polling). */
  router.get("/api/state", async (req, res) => {
    const ws = res.locals.ws as Workspace;
    const latest = await s.store.latestEventId(ws.id);
    if (req.query.since !== undefined && Number(req.query.since) === latest) return res.json({ unchanged: true, version: latest });
    await s.store.touchWorkspace(ws.id);

    const tenants = await s.store.tenants(ws.id);
    const tenant = tenants.find((t) => t.id === req.query.tenant) ?? tenants[0];
    const hooks = `${ws.origin}/w/${ws.id}/webhooks`;
    const [stats, slots, conversations, calls, appointments, events] = await Promise.all([
      s.store.stats(tenant.id),
      openSlots(s.store, tenant),
      s.store.conversations(tenant.id),
      s.store.calls(tenant.id),
      s.store.appointments(tenant.id),
      s.store.events(ws.id, tenant.id, 150),
    ]);
    res.json({
      version: latest,
      system: {
        ai: "claude",
        anthropicKey: mask(decrypt(s.config.appSecret, ws.anthropic_key_enc)),
        twilioAccount: mask(ws.twilio_account_sid),
        twilioNumber: ws.twilio_phone_number,
        ownerPhone: ws.owner_phone,
        liveCalls: ws.origin.startsWith("https://"),
        webhooks: { sms: `${hooks}/sms`, voice: `${hooks}/voice`, voiceStatus: `${hooks}/voice/status` },
      },
      tenants: tenants.map(({ id, name, phone_number, mode, is_live }) => ({ id, name, phone_number, mode, is_live })),
      tenant,
      stats,
      slots,
      conversations,
      calls,
      appointments,
      events,
    });
  });

  router.post("/api/tenants/:id/mode", async (req, res) => {
    const ws = res.locals.ws as Workspace;
    const mode = req.body?.mode;
    const tenant = await s.store.tenant(ws.id, req.params.id);
    if (!tenant || (mode !== "ai" && mode !== "forward")) return res.sendStatus(400);
    await s.store.setTenantMode(ws.id, tenant.id, mode);
    await s.store.addEvent(ws.id, tenant.id, "tenant.mode_changed", { mode });
    res.json({ ok: true });
  });

  /**
   * Simulator: delivers a webhook to this deployment exactly as Twilio would, signed with the
   * tester's own auth token, so it runs through the same signature check and handlers as real traffic.
   */
  router.post("/api/simulate", async (req, res) => {
    const ws = res.locals.ws as Workspace;
    const { path, params } = (req.body ?? {}) as { path?: unknown; params?: unknown };
    const prefix = `/w/${ws.id}`;
    if (typeof path !== "string" || typeof params !== "object" || params === null) return res.sendStatus(400);
    const full = path.startsWith(`${prefix}/webhooks/`) ? path : path.startsWith("/webhooks/") ? prefix + path : null;
    if (!full) return res.sendStatus(400);

    const clean = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const url = originOf(req, s.config) + full;
    const ctx = workspaceContext(s, ws);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signPayload(ctx.creds.authToken, url, clean), "X-Demo-Simulated": "1" },
      body: new URLSearchParams(clean),
    });
    res.json({ status: response.status, contentType: response.headers.get("content-type"), body: await response.text() });
  });

  return router;
}
