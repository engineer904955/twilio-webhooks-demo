import type { Brain, Decision, Turn } from "./ai.ts";
import { RulesBrain } from "./ai.ts";
import type { Appointment, CallSummary, Contact, Message, Store, Tenant } from "./db.ts";
import { isOpenSlot, openSlots, slotLabel } from "./scheduling.ts";

export const toTurns = (messages: Message[]): Turn[] =>
  messages.map((m) => ({ role: m.direction === "inbound" ? "caller" : "assistant", text: m.body, meta: m.meta }));

export type Publish = (tenantId: string | null, type: string, data: unknown) => Promise<void>;

export interface TurnResult {
  decision: Decision;
  engine: "claude" | "rules";
  appointment: Appointment | null;
  /** Stored on the outbound message (drives the rules engine's state and the dashboard). */
  meta: Record<string, unknown>;
}

/**
 * One receptionist turn, shared by SMS and voice: ask the brain, then apply its decision
 * with server-side checks (the AI proposes a booking, the database decides).
 */
export class Receptionist {
  private rules = new RulesBrain();
  private store: Store;
  private publish: Publish;
  private brain: Brain;
  constructor(store: Store, publish: Publish, brain: Brain) {
    this.store = store;
    this.publish = publish;
    this.brain = brain;
  }

  get engine(): "claude" | "rules" {
    return this.brain.name;
  }

  async turn(tenant: Tenant, contact: Contact, channel: "sms" | "voice", history: Message[], timeoutMs: number): Promise<TurnResult> {
    const ctx = { tenant, contact, channel, history: toTurns(history), slots: await openSlots(this.store, tenant), now: new Date() };
    let decision: Decision;
    let engine: "claude" | "rules" = this.brain.name;
    const started = Date.now();
    try {
      decision = await this.brain.respond(ctx, { timeoutMs });
    } catch (err) {
      // A slow or failed model call must never leave a caller in silence.
      await this.publish(tenant.id, "ai.fallback", { reason: String(err instanceof Error ? err.message : err), channel });
      decision = await this.rules.respond(ctx);
      engine = "rules";
    }

    if (decision.caller_name && !contact.name) {
      await this.store.setContactName(tenant.id, contact.id, decision.caller_name);
      await this.publish(tenant.id, "crm.contact_updated", { phone: contact.phone, name: decision.caller_name });
    }

    let appointment: Appointment | null = null;
    const meta: Record<string, unknown> = {
      intent: decision.intent,
      engine,
      latency_ms: Date.now() - started,
      offered_slot_ids: decision.offered_slot_ids,
      pending_slot_id: decision.pending_slot_id ?? null,
    };

    if (decision.book_slot_id) {
      const slot = decision.book_slot_id;
      appointment = (await isOpenSlot(this.store, tenant, slot))
        ? await this.store.book({ tenant_id: tenant.id, contact_id: contact.id, slot, service: decision.service, channel })
        : null;
      if (appointment) {
        meta.booked_slot_label = slotLabel(slot);
        await this.publish(tenant.id, "appointment.booked", { phone: contact.phone, name: decision.caller_name ?? contact.name, slot: slotLabel(slot), service: decision.service, channel });
      } else {
        // The model picked a slot that is invalid or was just taken: correct it instead of confirming.
        const alternatives = (await openSlots(this.store, tenant)).slice(0, 3);
        decision = {
          ...decision,
          end_conversation: false,
          offered_slot_ids: alternatives.map((s) => s.id),
          reply: `Sorry, that time is no longer available. I can do ${alternatives.map((s) => s.label).join(", or ")}. Which works?`,
        };
        meta.offered_slot_ids = decision.offered_slot_ids;
        await this.publish(tenant.id, "appointment.rejected", { slot, reason: "slot not open" });
      }
    }

    await this.publish(tenant.id, "ai.decision", { channel, engine, intent: decision.intent, reply: decision.reply, latency_ms: meta.latency_ms });
    return { decision, engine, appointment, meta };
  }

  async summarize(tenant: Tenant, transcript: Message[]): Promise<CallSummary> {
    const turns = toTurns(transcript);
    try {
      return await this.brain.summarize(tenant, turns, { timeoutMs: 30_000 });
    } catch (err) {
      await this.publish(tenant.id, "ai.fallback", { reason: String(err instanceof Error ? err.message : err), channel: "summary" });
      return this.rules.summarize(tenant, turns);
    }
  }
}
