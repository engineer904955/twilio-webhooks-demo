import { Router } from "express";
import type { Deps } from "../server.ts";
import { MessagingResponse } from "../twilio.ts";

const OPT_OUT = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|optout|revoke)\s*$/i;
const OPT_IN = /^\s*(start|unstop|yes)\s*$/i;
const HELP = /^\s*(help|info)\s*$/i;

export function smsRoutes({ store, bus, jobs, messenger, receptionist, verify }: Deps): Router {
  const router = Router();
  const emptyTwiml = new MessagingResponse().toString();
  const send = { store, bus, messenger };

  /** Inbound SMS. Acknowledge immediately; the AI reply goes out via the REST API. */
  router.post("/webhooks/sms", verify, (req, res) => {
    const { MessageSid, From, To, Body = "" } = req.body as Record<string, string>;
    res.type("text/xml").send(emptyTwiml); // Twilio gets its 200 in milliseconds, whatever the AI does next.

    if (!store.claimWebhook(`sms:${MessageSid}`)) {
      bus.publish(null, "webhook.duplicate", { MessageSid });
      return;
    }
    const tenant = store.tenantByNumber(To);
    if (!tenant) {
      bus.publish(null, "webhook.unknown_number", { To, From });
      return;
    }
    const contact = store.upsertContact(tenant.id, From);
    store.addMessage({ tenant_id: tenant.id, contact_id: contact.id, channel: "sms", direction: "inbound", body: Body, call_sid: null, twilio_sid: MessageSid, status: "received" });
    bus.publish(tenant.id, "sms.received", { from: From, body: Body });

    // Carrier compliance (TCPA / CTIA): honor opt-out keywords. Twilio sends the standard confirmation itself.
    if (OPT_OUT.test(Body)) {
      store.setOptOut(tenant.id, contact.id, true);
      bus.publish(tenant.id, "compliance.opt_out", { phone: From });
      return;
    }
    if (OPT_IN.test(Body)) {
      store.setOptOut(tenant.id, contact.id, false);
      bus.publish(tenant.id, "compliance.opt_in", { phone: From });
      return;
    }
    if (HELP.test(Body) || contact.opted_out) return;

    jobs.run(`${tenant.id}:${contact.id}`, async () => {
      const fresh = store.contact(tenant.id, contact.id)!;
      const thread = store.smsThread(tenant.id, contact.id);
      const { decision, meta } = await receptionist.turn(tenant, fresh, "sms", thread, 20_000);
      await sendSms(send, tenant.id, contact.id, tenant.phone_number, From, decision.reply, meta);
      if (decision.intent === "human_handoff") await notifyOwner(send, tenant.id, `${tenant.name}: ${fresh.name ?? From} asked for a callback by SMS.`);
    });
  });

  /** Delivery receipts for messages we sent. */
  router.post("/webhooks/sms/status", verify, (req, res) => {
    const { MessageSid, MessageStatus, ErrorCode } = req.body as Record<string, string>;
    res.sendStatus(204);
    if (!store.claimWebhook(`sms-status:${MessageSid}:${MessageStatus}`)) return;
    const msg = store.updateMessageStatus(MessageSid, MessageStatus);
    bus.publish(msg?.tenant_id ?? null, "sms.status", { sid: MessageSid, status: MessageStatus, error: ErrorCode ?? null });
  });

  return router;
}

type SendDeps = Pick<Deps, "store" | "bus" | "messenger">;

/** Sends an SMS to a contact (unless they opted out) and records it in the thread. */
export async function sendSms(
  { store, bus, messenger }: SendDeps,
  tenantId: string,
  contactId: number,
  from: string,
  to: string,
  body: string,
  meta: Record<string, unknown> = {},
): Promise<boolean> {
  const contact = store.contact(tenantId, contactId);
  if (!contact || contact.opted_out) {
    bus.publish(tenantId, "compliance.suppressed", { to, reason: "opted out" });
    return false;
  }
  try {
    const result = await messenger.sendSms(from, to, body);
    store.addMessage({ tenant_id: tenantId, contact_id: contactId, channel: "sms", direction: "outbound", body, call_sid: null, twilio_sid: result.sid, status: result.status, meta });
    bus.publish(tenantId, "sms.sent", { to, body, sid: result.sid, status: result.status, simulated: !messenger.live });
    return true;
  } catch (err) {
    store.addMessage({ tenant_id: tenantId, contact_id: contactId, channel: "sms", direction: "outbound", body, call_sid: null, twilio_sid: null, status: "failed", meta: { ...meta, error: String(err) } });
    bus.publish(tenantId, "sms.failed", { to, error: String(err instanceof Error ? err.message : err) });
    return false;
  }
}

export async function notifyOwner({ store, bus, messenger }: SendDeps, tenantId: string, body: string): Promise<void> {
  const tenant = store.tenant(tenantId);
  if (!tenant?.owner_phone) return;
  try {
    await messenger.sendSms(tenant.phone_number, tenant.owner_phone, body);
    bus.publish(tenantId, "owner.notified", { to: tenant.owner_phone, body, simulated: !messenger.live });
  } catch (err) {
    bus.publish(tenantId, "sms.failed", { to: tenant.owner_phone, error: String(err instanceof Error ? err.message : err) });
  }
}
