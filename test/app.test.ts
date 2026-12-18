import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";
import { signPayload, fakeSid } from "../src/twilio.ts";
import { RulesBrain, type Brain } from "../src/ai.ts";

const DENTAL = "+15550100001"; // AI receptionist tenant
const PLUMBING = "+15550100002"; // forward-to-owner tenant

function start(brain?: Brain) {
  const config = loadConfig({ dbPath: ":memory:", publicBaseUrl: "https://demo.example.com", dashboardPassword: "" });
  config.twilio = { ...config.twilio, accountSid: "", authToken: "test-token", phoneNumber: DENTAL, live: false };
  const ctx = createApp({ config, brain });
  let server: Server;
  let base = "";
  return {
    ctx,
    async listen() {
      server = ctx.app.listen(0);
      await new Promise((r) => server.once("listening", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close: () => new Promise((r) => server.close(r)),
    /** POST a webhook signed exactly as Twilio signs it. */
    async hook(path: string, params: Record<string, string>, signature?: string) {
      const res = await fetch(base + path, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature ?? signPayload(config, path, params) },
        body: new URLSearchParams(params),
      });
      return { status: res.status, body: await res.text() };
    },
    async sms(from: string, body: string, to = DENTAL, sid = fakeSid("SM")) {
      const r = await this.hook("/webhooks/sms", { MessageSid: sid, From: from, To: to, Body: body });
      await ctx.jobs.idle();
      return r;
    },
    lastReply(tenantId: string, phone: string) {
      const c = ctx.store.contacts(tenantId).find((x) => x.phone === phone)!;
      return ctx.store.smsThread(tenantId, c.id).filter((m) => m.direction === "outbound").at(-1);
    },
    events: (type: string) => ctx.store.events("bright-smile", 500).filter((e) => e.type === type),
  };
}

describe("Twilio webhooks", () => {
  const t = start();
  before(() => t.listen());
  after(() => t.close());

  test("rejects requests without a valid Twilio signature", async () => {
    const params = { MessageSid: "SMx", From: "+15557770000", To: DENTAL, Body: "hi" };
    assert.equal((await t.hook("/webhooks/sms", params, "")).status, 403);
    assert.equal((await t.hook("/webhooks/sms", params, "bogus")).status, 403);
    // Valid signature for different params = tampered body
    const sig = signPayload(t.ctx.config, "/webhooks/sms", params);
    assert.equal((await t.hook("/webhooks/sms", { ...params, Body: "tampered" }, sig)).status, 403);
    assert.equal((await t.hook("/webhooks/voice", { CallSid: "CAx", From: "+1", To: DENTAL }, "nope")).status, 403);
  });

  test("two-way SMS: offers real slots, asks for a name, books the appointment", async () => {
    const phone = "+15557770001";
    const ack = await t.sms(phone, "Hi, can I book a cleaning?");
    assert.equal(ack.status, 200);
    assert.match(ack.body, /<Response\/>/, "acks with empty TwiML; the reply goes out via REST");
    const offer = t.lastReply("bright-smile", phone)!;
    assert.match(offer.body, /Reply 1, 2 or 3/);
    const offered = offer.meta.offered_slot_ids as string[];
    assert.equal(offered.length, 3);

    await t.sms(phone, "2");
    assert.match(t.lastReply("bright-smile", phone)!.body, /What name/);

    await t.sms(phone, "Jamie Rivera");
    assert.match(t.lastReply("bright-smile", phone)!.body, /You're booked, Jamie/);
    const appts = t.ctx.store.appointments("bright-smile");
    assert.equal(appts.length, 1);
    assert.equal(appts[0].slot, offered[1]);
    assert.equal(appts[0].contact_name, "Jamie Rivera", "name captured into the CRM");
  });

  test("Twilio retries (same MessageSid) are processed once", async () => {
    const phone = "+15557770002";
    const sid = fakeSid("SM");
    await t.sms(phone, "What are your hours?", DENTAL, sid);
    await t.sms(phone, "What are your hours?", DENTAL, sid);
    const c = t.ctx.store.contacts("bright-smile").find((x) => x.phone === phone)!;
    assert.equal(t.ctx.store.smsThread("bright-smile", c.id).length, 2, "one inbound + one reply");
  });

  test("STOP opts out and suppresses all outbound texts; START opts back in", async () => {
    const phone = "+15557770003";
    await t.sms(phone, "STOP");
    await t.sms(phone, "what are your prices?");
    assert.equal(t.lastReply("bright-smile", phone), undefined, "no reply after STOP");
    await t.sms(phone, "START");
    await t.sms(phone, "what are your prices?");
    assert.match(t.lastReply("bright-smile", phone)!.body, /\$120/);
  });

  test("AI receptionist call: books by voice, hangs up, texts confirmation, summarizes", async () => {
    const CallSid = fakeSid("CA");
    const From = "+15557770004";
    const incoming = await t.hook("/webhooks/voice", { CallSid, From, To: DENTAL, CallStatus: "ringing" });
    assert.match(incoming.body, /<Gather input="speech" action="\/webhooks\/voice\/gather"/);
    assert.match(incoming.body, /Bright Smile Dental/);

    const offer = await t.hook("/webhooks/voice/gather", { CallSid, SpeechResult: "Hi, I'd like to book an appointment", Confidence: "0.93" });
    assert.match(offer.body, /first, .*second, .*third/);
    const offered = t.ctx.store.callTranscript("bright-smile", CallSid).at(-1)!.meta.offered_slot_ids as string[];

    const booked = await t.hook("/webhooks/voice/gather", { CallSid, SpeechResult: "The second one please, my name is Alex Kim", Confidence: "0.9" });
    assert.match(booked.body, /You're all set, Alex/);
    assert.match(booked.body, /<Hangup\/>/);
    const appt = t.ctx.store.appointments("bright-smile").find((a) => a.contact_phone === From)!;
    assert.equal(appt.slot, offered[1], '"the second one" books the second offered slot, not the first');
    assert.equal(appt.contact_name, "Alex Kim");

    await t.hook("/webhooks/voice/status", { CallSid, CallStatus: "completed", CallDuration: "48" });
    await t.ctx.jobs.idle();
    const call = t.ctx.store.call("bright-smile", CallSid)!;
    assert.equal(call.ai_turns, 2);
    assert.equal(call.duration, 48);
    assert.match(call.summary!.outcome, /Appointment booked/);
    assert.match(t.lastReply("bright-smile", From)!.body, /^Confirmed: /, "SMS confirmation after the call");
  });

  test("forward mode: rings the owner, AI takes over when missed", async () => {
    const CallSid = fakeSid("CA");
    const incoming = await t.hook("/webhooks/voice", { CallSid, From: "+15557770005", To: PLUMBING });
    assert.match(incoming.body, /<Dial timeout="15" action="\/webhooks\/voice\/dial-result"[^>]*>\+15550109999<\/Dial>/);
    const missed = await t.hook("/webhooks/voice/dial-result", { CallSid, DialCallStatus: "no-answer" });
    assert.match(missed.body, /Sorry we couldn't get to the phone/);
    assert.match(missed.body, /<Gather/);
  });

  test("missed-call text-back when the caller hangs up without talking", async () => {
    const CallSid = fakeSid("CA");
    const From = "+15557770006";
    await t.hook("/webhooks/voice", { CallSid, From, To: PLUMBING });
    await t.hook("/webhooks/voice/dial-result", { CallSid, DialCallStatus: "no-answer" });
    await t.hook("/webhooks/voice/status", { CallSid, CallStatus: "completed", CallDuration: "9" });
    await t.hook("/webhooks/voice/status", { CallSid, CallStatus: "completed", CallDuration: "9" }); // retry
    await t.ctx.jobs.idle();
    const textback = t.lastReply("apex-plumbing", From)!;
    assert.match(textback.body, /Sorry we missed your call/);
    assert.equal(textback.meta.intent, "missed_call_textback");
    const c = t.ctx.store.contacts("apex-plumbing").find((x) => x.phone === From)!;
    assert.equal(t.ctx.store.smsThread("apex-plumbing", c.id).length, 1, "retry did not send a second text");
    assert.equal(t.ctx.store.call("apex-plumbing", CallSid)!.textback_sent, 1);

    // The customer replies to the text-back and the SMS assistant picks up the thread.
    await t.sms(From, "I have a leak under my sink, can someone come out?", PLUMBING);
    assert.match(t.lastReply("apex-plumbing", From)!.body, /Reply 1, 2 or 3/);
    assert.equal(t.ctx.store.contact("apex-plumbing", c.id)!.name, null, '"under my sink" is not a name');
    await t.sms(From, "option 1 please", PLUMBING);
    assert.match(t.lastReply("apex-plumbing", From)!.body, /What name/);
    await t.sms(From, "this is Chris Doe", PLUMBING);
    assert.match(t.lastReply("apex-plumbing", From)!.body, /You're booked, Chris/);
  });

  test("no text-back when the owner answered", async () => {
    const CallSid = fakeSid("CA");
    const From = "+15557770007";
    await t.hook("/webhooks/voice", { CallSid, From, To: PLUMBING });
    await t.hook("/webhooks/voice/dial-result", { CallSid, DialCallStatus: "completed" });
    await t.hook("/webhooks/voice/status", { CallSid, CallStatus: "completed", CallDuration: "120" });
    await t.ctx.jobs.idle();
    assert.equal(t.lastReply("apex-plumbing", From), undefined);
  });

  test("tenants are isolated by the number that was dialed", async () => {
    const phone = "+15557770008";
    await t.sms(phone, "hello", PLUMBING);
    assert.ok(t.ctx.store.contacts("apex-plumbing").some((c) => c.phone === phone));
    assert.ok(!t.ctx.store.contacts("bright-smile").some((c) => c.phone === phone));
    assert.match(t.lastReply("apex-plumbing", phone)!.body, /Apex Plumbing/);
  });

  test("a slot can't be double-booked", async () => {
    const a = "+15557770009";
    const b = "+15557770010";
    await t.sms(a, "My name is Sam Lee, I want to book");
    await t.sms(b, "My name is Pat Ng, I want to book");
    const slotA = (t.lastReply("bright-smile", a)!.meta.offered_slot_ids as string[])[0];
    const slotB = (t.lastReply("bright-smile", b)!.meta.offered_slot_ids as string[])[0];
    assert.equal(slotA, slotB, "both were offered the same first slot");
    await t.sms(a, "1");
    assert.match(t.lastReply("bright-smile", a)!.body, /You're booked, Sam/);
    await t.sms(b, "1");
    assert.match(t.lastReply("bright-smile", b)!.body, /no longer available/);
    assert.equal(t.ctx.store.appointments("bright-smile").filter((x) => x.slot === slotA).length, 1);
  });

  test("unknown numbers are handled without errors", async () => {
    const r = await t.hook("/webhooks/voice", { CallSid: fakeSid("CA"), From: "+15557770011", To: "+15559999999" });
    assert.match(r.body, /not in service/);
    assert.equal((await t.sms("+15557770011", "hi", "+15559999999")).status, 200);
  });
});

test("name extraction ignores everyday phrases", async () => {
  const { RulesBrain } = await import("../src/ai.ts");
  const brain = new RulesBrain();
  const tenant = { id: "x", name: "Biz", phone_number: "+1", timezone: "UTC", mode: "ai" as const, owner_phone: "", profile: { industry: "", greeting: "", hours: { open: 9, close: 17, days: "" }, services: [], faq: [], address: "" } };
  const nameFor = async (text: string) =>
    (await brain.respond({ tenant, contact: { id: 1, tenant_id: "x", phone: "+1", name: null, opted_out: 0, created_at: "", last_seen_at: "" }, channel: "sms", history: [{ role: "caller", text }], slots: [], now: new Date() })).caller_name;
  assert.equal(await nameFor("Hi, I'm Jamie, can I book?"), "Jamie");
  assert.equal(await nameFor("my name is maria lopez"), "Maria Lopez");
  assert.equal(await nameFor("this is urgent, my pipe burst"), null);
  assert.equal(await nameFor("I'm looking for a cleaning"), null);
  assert.equal(await nameFor("I am calling about my bill"), null);
});

describe("AI resilience", () => {
  class FailingBrain extends RulesBrain {
    override async respond(): Promise<never> {
      throw new Error("timeout");
    }
  }
  const t = start(new FailingBrain() as unknown as Brain);
  before(() => t.listen());
  after(() => t.close());

  test("if the model fails mid-call, the rules engine answers and the caller never hears silence", async () => {
    const CallSid = fakeSid("CA");
    await t.hook("/webhooks/voice", { CallSid, From: "+15557770020", To: DENTAL });
    const r = await t.hook("/webhooks/voice/gather", { CallSid, SpeechResult: "What are your hours?" });
    assert.match(r.body, /Monday to Friday/);
    assert.equal(t.events("ai.fallback").length, 1);
  });
});
