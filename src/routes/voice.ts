import { Router, type Response } from "express";
import type { Deps } from "../server.ts";
import type { Tenant } from "../db.ts";
import { VoiceResponse } from "../twilio.ts";
import { notifyOwner, sendSms } from "./sms.ts";

const VOICE = { voice: "Polly.Joanna-Neural" } as const;
const TERMINAL = new Set(["completed", "busy", "no-answer", "failed", "canceled"]);
/** Twilio waits up to 15s for TwiML. Leave headroom: past this, the rules engine answers instead. */
const VOICE_AI_TIMEOUT_MS = 8_000;

const sendTwiml = (res: Response, twiml: InstanceType<typeof VoiceResponse>) => res.type("text/xml").send(twiml.toString());

/** Speak, then listen for the caller's answer (speech-to-text by Twilio). */
function sayAndListen(twiml: InstanceType<typeof VoiceResponse>, text: string, noInputAttempt = 1): void {
  const gather = twiml.gather({
    input: ["speech"],
    action: "/webhooks/voice/gather",
    method: "POST",
    speechTimeout: "auto",
    timeout: 6,
    language: "en-US",
    speechModel: "phone_call",
    actionOnEmptyResult: false,
  });
  gather.say(VOICE, text);
  twiml.redirect({ method: "POST" }, `/webhooks/voice/no-input?attempt=${noInputAttempt}`);
}

export function voiceRoutes({ store, bus, jobs, messenger, receptionist, verify }: Deps): Router {
  const router = Router();
  const send = { store, bus, messenger };

  const lookup = (callSid: string) => {
    const call = store.callBySid(callSid);
    const tenant = call && store.tenant(call.tenant_id);
    const contact = call && tenant && store.contact(tenant.id, call.contact_id);
    return call && tenant && contact ? { call, tenant, contact } : null;
  };

  const greet = (twiml: InstanceType<typeof VoiceResponse>, tenant: Tenant, missed = false) =>
    sayAndListen(
      twiml,
      missed ? `Sorry we couldn't get to the phone. This is the virtual assistant for ${tenant.name}. How can I help?` : tenant.profile.greeting,
    );

  /** Incoming call. Route by the dialed number to the right business. */
  router.post("/webhooks/voice", verify, (req, res) => {
    const { CallSid, From, To } = req.body as Record<string, string>;
    const twiml = new VoiceResponse();
    const tenant = store.tenantByNumber(To);
    if (!tenant) {
      bus.publish(null, "webhook.unknown_number", { To, From });
      twiml.say(VOICE, "Sorry, this number is not in service.");
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    const contact = store.upsertContact(tenant.id, From);
    const forward = tenant.mode === "forward" && Boolean(tenant.owner_phone);
    store.startCall({ call_sid: CallSid, tenant_id: tenant.id, contact_id: contact.id, from_number: From, outcome: forward ? "ringing owner" : "AI receptionist" });
    bus.publish(tenant.id, "call.incoming", { from: From, mode: tenant.mode, callSid: CallSid });

    if (forward) {
      // Ring the owner first; if they don't pick up, /dial-result hands the call to the AI.
      twiml.dial({ timeout: 15, action: "/webhooks/voice/dial-result", method: "POST", answerOnBridge: true }, tenant.owner_phone);
    } else {
      greet(twiml, tenant);
    }
    sendTwiml(res, twiml);
  });

  /** Result of ringing the owner. */
  router.post("/webhooks/voice/dial-result", verify, (req, res) => {
    const { CallSid, DialCallStatus } = req.body as Record<string, string>;
    const twiml = new VoiceResponse();
    const found = lookup(CallSid);
    if (!found) {
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    if (DialCallStatus === "completed" || DialCallStatus === "answered") {
      store.updateCall(found.tenant.id, CallSid, { outcome: "answered by owner" });
      twiml.hangup();
    } else {
      store.updateCall(found.tenant.id, CallSid, { outcome: "missed by owner → AI" });
      bus.publish(found.tenant.id, "call.missed", { from: found.call.from_number, dialStatus: DialCallStatus, next: "AI receptionist" });
      greet(twiml, found.tenant, true);
    }
    sendTwiml(res, twiml);
  });

  /** The caller said something. One AI turn per request. */
  router.post("/webhooks/voice/gather", verify, async (req, res) => {
    const { CallSid, SpeechResult = "", Confidence } = req.body as Record<string, string>;
    const twiml = new VoiceResponse();
    const found = lookup(CallSid);
    if (!found) {
      twiml.hangup();
      return sendTwiml(res, twiml);
    }
    const { tenant, contact } = found;
    if (!SpeechResult.trim()) {
      twiml.redirect({ method: "POST" }, "/webhooks/voice/no-input?attempt=1");
      return sendTwiml(res, twiml);
    }

    store.addMessage({ tenant_id: tenant.id, contact_id: contact.id, channel: "voice", direction: "inbound", body: SpeechResult, call_sid: CallSid, twilio_sid: null, status: "transcribed", meta: { confidence: Number(Confidence ?? 0) } });
    store.incrementAiTurns(tenant.id, CallSid);
    bus.publish(tenant.id, "call.speech", { from: contact.phone, text: SpeechResult, confidence: Number(Confidence ?? 0) });

    const transcript = store.callTranscript(tenant.id, CallSid);
    const { decision, meta, appointment } = await receptionist.turn(tenant, contact, "voice", transcript, VOICE_AI_TIMEOUT_MS);
    store.addMessage({ tenant_id: tenant.id, contact_id: contact.id, channel: "voice", direction: "outbound", body: decision.reply, call_sid: CallSid, twilio_sid: null, status: "spoken", meta });

    if (decision.end_conversation) {
      twiml.say(VOICE, decision.reply);
      twiml.hangup();
    } else {
      sayAndListen(twiml, decision.reply);
    }
    sendTwiml(res, twiml);

    // Side effects after the caller already has their answer.
    jobs.run(`${tenant.id}:${contact.id}`, async () => {
      if (appointment) {
        const label = String(meta.booked_slot_label);
        await sendSms(send, tenant.id, contact.id, tenant.phone_number, contact.phone, `Confirmed: ${label} at ${tenant.name}, ${tenant.profile.address}. Reply to this text to make changes.`, { intent: "booking_confirmation" });
        await notifyOwner(send, tenant.id, `New booking by phone: ${store.contact(tenant.id, contact.id)?.name ?? contact.phone}, ${label}.`);
      }
      if (decision.intent === "human_handoff") {
        await notifyOwner(send, tenant.id, `${tenant.name}: ${contact.name ?? contact.phone} asked for a callback during a call.`);
      }
    });
  });

  /** Caller stayed silent. Prompt once more, then end politely (status callback sends the text-back). */
  router.post("/webhooks/voice/no-input", verify, (req, res) => {
    const attempt = Number(req.query.attempt ?? 1);
    const twiml = new VoiceResponse();
    if (attempt < 2) {
      sayAndListen(twiml, "Sorry, I didn't catch that. How can I help you today?", attempt + 1);
    } else {
      twiml.say(VOICE, "I'll send you a text message so we can continue there. Goodbye!");
      twiml.hangup();
    }
    sendTwiml(res, twiml);
  });

  /**
   * Call status callback (configured on the phone number). When the call ends:
   * - nobody talked to the AI (hang-up, silence, missed): send the missed-call text-back
   * - the AI handled the call: summarize it for the owner
   */
  router.post("/webhooks/voice/status", verify, (req, res) => {
    const { CallSid, CallStatus, CallDuration } = req.body as Record<string, string>;
    res.sendStatus(204);
    if (!TERMINAL.has(CallStatus) || !store.claimWebhook(`call-status:${CallSid}:${CallStatus}`)) return;
    const found = lookup(CallSid);
    if (!found) return;
    const { tenant, contact } = found;
    store.updateCall(tenant.id, CallSid, { status: CallStatus, ended_at: new Date().toISOString(), duration: Number(CallDuration ?? 0) });
    bus.publish(tenant.id, "call.ended", { from: contact.phone, status: CallStatus, duration: Number(CallDuration ?? 0) });

    jobs.run(`${tenant.id}:${contact.id}`, async () => {
      const call = store.call(tenant.id, CallSid)!;
      if (call.outcome === "answered by owner") return;

      if (call.ai_turns === 0) {
        const sent = await sendSms(
          send,
          tenant.id,
          contact.id,
          tenant.phone_number,
          contact.phone,
          `Hi, this is ${tenant.name}. Sorry we missed your call! I'm the virtual assistant: I can book an appointment or answer questions right here. How can I help?`,
          { intent: "missed_call_textback" },
        );
        if (sent) {
          store.updateCall(tenant.id, CallSid, { textback_sent: 1, outcome: "missed → text-back sent" });
          bus.publish(tenant.id, "call.textback_sent", { to: contact.phone });
        }
        return;
      }

      const summary = await receptionist.summarize(tenant, store.callTranscript(tenant.id, CallSid));
      store.setCallSummary(tenant.id, CallSid, summary);
      bus.publish(tenant.id, "call.summarized", { from: contact.phone, ...summary });
      if (summary.follow_up_needed) await notifyOwner(send, tenant.id, `Call from ${store.contact(tenant.id, contact.id)?.name ?? contact.phone}: ${summary.summary} Outcome: ${summary.outcome}`);
    });
  });

  return router;
}
