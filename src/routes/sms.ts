import { Router } from "express";
import type { Services } from "../context.ts";
import type { HookLocals } from "./webhooks.ts";
import { MessagingResponse } from "../twilio.ts";

const OPT_OUT = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|optout|revoke)\s*$/i;
const OPT_IN = /^\s*(start|unstop|yes)\s*$/i;
const HELP = /^\s*(help|info)\s*$/i;

export function smsRoutes({ store, jobs }: Services): Router {
  const router = Router({ mergeParams: true });
  const emptyTwiml = new MessagingResponse().toString();

  /** Inbound SMS: record it, acknowledge Twilio immediately, reply in the background via the REST API. */
  router.post("/sms", async (req, res) => {
    const { ctx, simulated } = res.locals as HookLocals;
    const { MessageSid, From, To, Body = "" } = req.body as Record<string, string>;

    if (!(await store.claimWebhook(`sms:${MessageSid}`))) {
      await ctx.publish(null, "webhook.duplicate", { MessageSid });
      return res.type("text/xml").send(emptyTwiml);
    }
    const tenant = await store.tenantByNumber(ctx.ws.id, To);
    if (!tenant) {
      await ctx.publish(null, "webhook.unknown_number", { To, From });
      return res.type("text/xml").send(emptyTwiml);
    }
    const contact = await store.upsertContact(tenant.id, From, simulated);
    await store.addMessage({ tenant_id: tenant.id, contact_id: contact.id, channel: "sms", direction: "inbound", body: Body, call_sid: null, twilio_sid: MessageSid, status: "received" });
    await ctx.publish(tenant.id, "sms.received", { from: From, body: Body });
    res.type("text/xml").send(emptyTwiml); // Twilio has its 200; the AI works after this.

    // Carrier compliance (TCPA / CTIA): honor opt-out keywords. Twilio sends the standard confirmation itself.
    if (OPT_OUT.test(Body)) {
      await store.setOptOut(tenant.id, contact.id, true);
      return ctx.publish(tenant.id, "compliance.opt_out", { phone: From });
    }
    if (OPT_IN.test(Body)) {
      await store.setOptOut(tenant.id, contact.id, false);
      return ctx.publish(tenant.id, "compliance.opt_in", { phone: From });
    }
    if (HELP.test(Body) || contact.opted_out) return;

    jobs.run(`${tenant.id}:${contact.id}`, async () => {
      const fresh = (await store.contact(tenant.id, contact.id))!;
      const thread = await store.smsThread(tenant.id, contact.id);
      const { decision, meta } = await ctx.receptionist.turn(tenant, fresh, "sms", thread, 20_000);
      await ctx.sendSms(tenant, fresh, decision.reply, meta);
      if (decision.intent === "human_handoff") await ctx.notifyOwner(tenant, fresh, `${tenant.name}: ${fresh.name ?? From} asked for a callback by SMS.`);
    });
  });

  /** Delivery receipts for messages we sent. */
  router.post("/sms/status", async (req, res) => {
    const { ctx } = res.locals as HookLocals;
    const { MessageSid, MessageStatus, ErrorCode } = req.body as Record<string, string>;
    res.sendStatus(204);
    if (!(await store.claimWebhook(`sms-status:${MessageSid}:${MessageStatus}`))) return;
    const tenantIds = (await store.tenants(ctx.ws.id)).map((t) => t.id);
    const msg = await store.updateMessageStatus(tenantIds, MessageSid, MessageStatus);
    await ctx.publish(msg?.tenant_id ?? null, "sms.status", { sid: MessageSid, status: MessageStatus, error: ErrorCode ?? null });
  });

  return router;
}
