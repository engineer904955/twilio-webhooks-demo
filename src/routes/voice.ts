import { Router, type Response } from "express";
import type { Services, WorkspaceContext } from "../context.ts";
import type { Tenant } from "../db.ts";
import type { HookLocals } from "./webhooks.ts";
import { VoiceResponse } from "../twilio.ts";

type Twiml = InstanceType<typeof VoiceResponse>;

const VOICE = { voice: "Polly.Joanna-Neural" } as const;
const TERMINAL = new Set(["completed", "busy", "no-answer", "failed", "canceled"]);
/** Twilio waits up to 15s for TwiML. Leave headroom: past this, the rules engine answers instead. */
const VOICE_AI_TIMEOUT_MS = 8_000;

const sendTwiml = (res: Response, twiml: Twiml) => res.type("text/xml").send(twiml.toString());

/** Speak, then listen for the caller's answer (speech-to-text by Twilio). */
function sayAndListen(ctx: WorkspaceContext, twiml: Twiml, text: string, noInputAttempt = 1): void {
  const gather = twiml.gather({
    input: ["speech"],
    action: `${ctx.hooks}/voice/gather`,
    method: "POST",
    speechTimeout: "auto",
    timeout: 6,
    language: "en-US",
    speechModel: "phone_call",
    actionOnEmptyResult: false,
  });
  gather.say(VOICE, text);
  twiml.redirect({ method: "POST" }, `${ctx.hooks}/voice/no-input?attempt=${noInputAttempt}`);
}

const greet = (ctx: WorkspaceContext, twiml: Twiml, tenant: Tenant, missed = false) =>
  sayAndListen(
    ctx,
    twiml,
    missed ? `Sorry we couldn't get to the phone. This is the virtual assistant for ${tenant.name}. How can I help?` : tenant.profile.greeting,
  );

export function voiceRoutes({ store, jobs }: Services): Router {
  const router = Router({ mergeParams: true });

  const lookup = async (ctx: WorkspaceContext, callSid: string) => {
    const call = await store.callInWorkspace(ctx.ws.id, callSid);
    const tenant = call && (await store.tenant(ctx.ws.id, call.tenant_id));
    const contact = call && tenant && (await store.contact(tenant.id, call.contact_id));
    return call && tenant && contact ? { call, tenant, contact } : null;
  };

  /** Incoming call. Route by the dialed number to the right business. */
  router.post("/voice", async (req, res) => {
    const { ctx, simulated } = res.locals as HookLocals;
    const { CallSid, From, To } = req.body as Record<string, string>;
    const twiml = new VoiceResponse();
    const tenant = await store.tenantByNumber(ctx.ws.id, To);
    if (!tenant) {
      await ctx.publish(null, "webhook.unknown_number", { To, From });
      twiml.say(VOICE, "Sorry, this number is not in service.");
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    const contact = await store.upsertContact(tenant.id, From, simulated);
    const forward = tenant.mode === "forward" && Boolean(tenant.owner_phone);
    await store.startCall({ call_sid: CallSid, tenant_id: tenant.id, contact_id: contact.id, from_number: From, outcome: forward ? "ringing owner" : "AI receptionist" });
    await ctx.publish(tenant.id, "call.incoming", { from: From, mode: tenant.mode, callSid: CallSid, simulated });

    if (forward) {
      // Ring the owner first; if they don't pick up, /dial-result hands the call to the AI.
      twiml.dial({ timeout: 15, action: `${ctx.hooks}/voice/dial-result`, method: "POST", answerOnBridge: true }, tenant.owner_phone);
    } else {
      greet(ctx, twiml, tenant);
    }
    sendTwiml(res, twiml);
  });

  /** Result of ringing the owner. */
  router.post("/voice/dial-result", async (req, res) => {
    const { ctx } = res.locals as HookLocals;
    const { CallSid, DialCallStatus } = req.body as Record<string, string>;
    const twiml = new VoiceResponse();
    const found = await lookup(ctx, CallSid);
    if (!found) {
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    if (DialCallStatus === "completed" || DialCallStatus === "answered") {
      await store.updateCall(found.tenant.id, CallSid, { outcome: "answered by owner" });
      twiml.hangup();
    } else {
      await store.updateCall(found.tenant.id, CallSid, { outcome: "missed by owner → AI" });
      await ctx.publish(found.tenant.id, "call.missed", { from: found.call.from_number, dialStatus: DialCallStatus, next: "AI receptionist" });
      greet(ctx, twiml, found.tenant, true);
    }
    sendTwiml(res, twiml);
  });

  /** The caller said something. One AI turn per request. */
  router.post("/voice/gather", async (req, res) => {
    const { ctx } = res.locals as HookLocals;
    const { CallSid, SpeechResult = "", Confidence } = req.body as Record<string, string>;
    const twiml = new VoiceResponse();
    const found = await lookup(ctx, CallSid);
    if (!found) {
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    const { tenant, contact } = found;
    if (!SpeechResult.trim()) {
      twiml.redirect({ method: "POST" }, `${ctx.hooks}/voice/no-input?attempt=1`);
      return sendTwiml(res, twiml);
    }

    await store.addMessage({ tenant_id: tenant.id, contact_id: contact.id, channel: "voice", direction: "inbound", body: SpeechResult, call_sid: CallSid, twilio_sid: null, status: "transcribed", meta: { confidence: Number(Confidence ?? 0) } });
    await store.incrementAiTurns(tenant.id, CallSid);
    await ctx.publish(tenant.id, "call.speech", { from: contact.phone, text: SpeechResult, confidence: Number(Confidence ?? 0) });

    const transcript = await store.callTranscript(tenant.id, CallSid);
    const { decision, meta, appointment } = await ctx.receptionist.turn(tenant, contact, "voice", transcript, VOICE_AI_TIMEOUT_MS);
    await store.addMessage({ tenant_id: tenant.id, contact_id: contact.id, channel: "voice", direction: "outbound", body: decision.reply, call_sid: CallSid, twilio_sid: null, status: "spoken", meta });

    if (decision.end_conversation) {
      twiml.say(VOICE, decision.reply);
      twiml.hangup();
    } else {
      sayAndListen(ctx, twiml, decision.reply);
    }
    sendTwiml(res, twiml);

    // Side effects after the caller already has their answer.
    jobs.run(`${tenant.id}:${contact.id}`, async () => {
      if (appointment) {
        const label = String(meta.booked_slot_label);
        await ctx.sendSms(tenant, contact, `Confirmed: ${label} at ${tenant.name}, ${tenant.profile.address}. Reply to this text to make changes.`, { intent: "booking_confirmation" });
        const name = (await store.contact(tenant.id, contact.id))?.name ?? contact.phone;
        await ctx.notifyOwner(tenant, contact, `New booking by phone: ${name}, ${label}.`);
      }
      if (decision.intent === "human_handoff") {
        await ctx.notifyOwner(tenant, contact, `${tenant.name}: ${contact.name ?? contact.phone} asked for a callback during a call.`);
      }
    });
  });

  /** Caller stayed silent. Prompt once more, then end politely (the status callback sends the text-back). */
  router.post("/voice/no-input", (req, res) => {
    const { ctx } = res.locals as HookLocals;
    const attempt = Number(req.query.attempt ?? 1);
    const twiml = new VoiceResponse();
    if (attempt < 2) {
      sayAndListen(ctx, twiml, "Sorry, I didn't catch that. How can I help you today?", attempt + 1);
    } else {
      twiml.say(VOICE, "I'll send you a text message so we can continue there. Goodbye!");
      twiml.hangup();
    }
    sendTwiml(res, twiml);
  });

  /**
   * Call status callback (set on the phone number). When the call ends:
   * - nobody talked to the AI (hang-up, silence, missed): send the missed-call text-back
   * - the AI handled the call: summarize it for the owner
   */
  router.post("/voice/status", async (req, res) => {
    const { ctx } = res.locals as HookLocals;
    const { CallSid, CallStatus, CallDuration } = req.body as Record<string, string>;
    if (!TERMINAL.has(CallStatus) || !(await store.claimWebhook(`call-status:${CallSid}:${CallStatus}`))) {
      res.sendStatus(204);
      return;
    }
    const found = await lookup(ctx, CallSid);
    if (!found) {
      res.sendStatus(204);
      return;
    }
    const { tenant, contact } = found;
    await store.updateCall(tenant.id, CallSid, { status: CallStatus, ended_at: new Date().toISOString(), duration: Number(CallDuration ?? 0) });
    await ctx.publish(tenant.id, "call.ended", { from: contact.phone, status: CallStatus, duration: Number(CallDuration ?? 0) });
    res.sendStatus(204);

    jobs.run(`${tenant.id}:${contact.id}`, async () => {
      const call = (await store.call(tenant.id, CallSid))!;
      if (call.outcome === "answered by owner") return;

      if (call.ai_turns === 0) {
        const sent = await ctx.sendSms(
          tenant,
          contact,
          `Hi, this is ${tenant.name}. Sorry we missed your call! I'm the virtual assistant: I can book an appointment or answer questions right here. How can I help?`,
          { intent: "missed_call_textback" },
        );
        if (sent) {
          await store.updateCall(tenant.id, CallSid, { textback_sent: true, outcome: "missed → text-back sent" });
          await ctx.publish(tenant.id, "call.textback_sent", { to: contact.phone });
        }
        return;
      }

      const summary = await ctx.receptionist.summarize(tenant, await store.callTranscript(tenant.id, CallSid));
      await store.setCallSummary(tenant.id, CallSid, summary);
      await ctx.publish(tenant.id, "call.summarized", { from: contact.phone, ...summary });
      if (summary.follow_up_needed) {
        const name = (await store.contact(tenant.id, contact.id))?.name ?? contact.phone;
        await ctx.notifyOwner(tenant, contact, `Call from ${name}: ${summary.summary} Outcome: ${summary.outcome}`);
      }
    });
  });

  return router;
}
