import type { Config } from "./config.ts";
import type { Contact, Store, Tenant, Workspace } from "./db.ts";
import type { Gateways, TwilioCreds } from "./gateways.ts";
import type { Jobs } from "./jobs.ts";
import { decrypt } from "./crypto.ts";
import { fakeSid } from "./twilio.ts";
import { Receptionist, type Publish } from "./receptionist.ts";

/** Process-wide services, created once per server instance. */
export interface Services {
  config: Config;
  store: Store;
  jobs: Jobs;
  gateways: Gateways;
}

/** Everything a request needs to act for one tester's workspace, with their keys decrypted. */
export interface WorkspaceContext {
  ws: Workspace;
  creds: TwilioCreds;
  /** Path prefix for this workspace's webhooks, e.g. /w/abc123/webhooks */
  hooks: string;
  publish: Publish;
  receptionist: Receptionist;
  /** Texts a contact (never for simulator contacts or opted-out numbers) and records it in the thread. */
  sendSms(tenant: Tenant, contact: Contact, body: string, meta?: Record<string, unknown>): Promise<boolean>;
  /** Texts the business owner, for real activity on the live number only. */
  notifyOwner(tenant: Tenant, contact: Contact, body: string): Promise<void>;
}

export function workspaceContext(s: Services, ws: Workspace): WorkspaceContext {
  const creds = { accountSid: ws.twilio_account_sid, authToken: decrypt(s.config.appSecret, ws.twilio_auth_token_enc) };
  const publish: Publish = async (tenantId, type, data) => void (await s.store.addEvent(ws.id, tenantId, type, data));
  const receptionist = new Receptionist(s.store, publish, s.gateways.brain(decrypt(s.config.appSecret, ws.anthropic_key_enc)));
  const hooks = `/w/${ws.id}/webhooks`;
  // Delivery receipts need a URL Twilio can reach.
  const statusCallback = ws.origin.startsWith("https://") ? `${ws.origin}${hooks}/sms/status` : "";

  const deliver = async (from: string, to: string, body: string, simulated: boolean) =>
    simulated ? { sid: fakeSid("SM"), status: "simulated" } : s.gateways.sendSms(creds, { from, to, body, statusCallback });

  return {
    ws,
    creds,
    hooks,
    publish,
    receptionist,

    async sendSms(tenant, contact, body, meta = {}) {
      const fresh = await s.store.contact(tenant.id, contact.id);
      if (!fresh || fresh.opted_out) {
        await publish(tenant.id, "compliance.suppressed", { to: contact.phone, reason: "opted out" });
        return false;
      }
      const simulated = fresh.simulated || !tenant.is_live;
      try {
        const result = await deliver(tenant.phone_number, fresh.phone, body, simulated);
        await s.store.addMessage({ tenant_id: tenant.id, contact_id: fresh.id, channel: "sms", direction: "outbound", body, call_sid: null, twilio_sid: result.sid, status: result.status, meta });
        await publish(tenant.id, "sms.sent", { to: fresh.phone, body, sid: result.sid, status: result.status, simulated });
        return true;
      } catch (err) {
        const error = String(err instanceof Error ? err.message : err);
        await s.store.addMessage({ tenant_id: tenant.id, contact_id: fresh.id, channel: "sms", direction: "outbound", body, call_sid: null, twilio_sid: null, status: "failed", meta: { ...meta, error } });
        await publish(tenant.id, "sms.failed", { to: fresh.phone, error });
        return false;
      }
    },

    async notifyOwner(tenant, contact, body) {
      if (!tenant.owner_phone) return;
      const simulated = contact.simulated || !tenant.is_live;
      try {
        await deliver(tenant.phone_number, tenant.owner_phone, body, simulated);
        await publish(tenant.id, "owner.notified", { to: tenant.owner_phone, body, simulated });
      } catch (err) {
        await publish(tenant.id, "sms.failed", { to: tenant.owner_phone, error: String(err instanceof Error ? err.message : err) });
      }
    },
  };
}
