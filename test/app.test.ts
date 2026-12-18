import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/server.ts";
import { findDatabaseUrl, loadConfig, type Config } from "../src/config.ts";
import type { Services } from "../src/context.ts";
import { decrypt } from "../src/crypto.ts";
import { signPayload, fakeSid } from "../src/twilio.ts";
import { FieldError, type Gateways, type TwilioCreds, type WebhookSettings } from "../src/gateways.ts";
import { RulesBrain, type Brain } from "../src/ai.ts";

const SID = "AC" + "a1".repeat(16);
const TOKEN = "0123456789abcdef0123456789abcdef";
const ANTHROPIC_KEY = "sk-ant-test-valid-key-1234";
const DENTAL = "+15550100001"; // the tester's "real" Twilio number → Bright Smile Dental
const PLUMBING = "+15550100002"; // simulator-only number → Apex Plumbing
const ORIGINAL: WebhookSettings = { smsUrl: "https://old.example/sms", smsMethod: "POST", voiceUrl: "https://old.example/voice", voiceMethod: "GET", statusCallback: "", statusCallbackMethod: "POST", smsApplicationSid: "", voiceApplicationSid: "AP123" };

/** Stand-in for Twilio + Anthropic: records what the app would have done. */
class FakeGateways implements Gateways {
  numbers = new Map<string, WebhookSettings>([
    [DENTAL, { ...ORIGINAL }],
    ["+15550100003", { ...ORIGINAL }],
  ]);
  sent: { from: string; to: string; body: string; statusCallback: string }[] = [];
  brainImpl: Brain = new RulesBrain();

  async verifyAnthropicKey(key: string) {
    if (key !== ANTHROPIC_KEY) throw new FieldError("anthropicKey", "Anthropic rejected this API key.");
  }
  async findTwilioNumber(creds: TwilioCreds, phone: string) {
    if (creds.authToken !== TOKEN) throw new FieldError("twilioAuthToken", "Twilio rejected these credentials.");
    const current = this.numbers.get(phone);
    if (!current) throw new FieldError("twilioPhoneNumber", `${phone} isn't a phone number on this Twilio account.`);
    return { sid: `PN${phone.slice(-4)}`, phoneNumber: phone, current: { ...current } };
  }
  async setWebhooks(_creds: TwilioCreds, numberSid: string, settings: WebhookSettings) {
    const phone = [...this.numbers.keys()].find((p) => `PN${p.slice(-4)}` === numberSid)!;
    this.numbers.set(phone, { ...this.numbers.get(phone), ...settings });
  }
  async sendSms(_creds: TwilioCreds, msg: { from: string; to: string; body: string; statusCallback: string }) {
    this.sent.push(msg);
    return { sid: fakeSid("SM"), status: "queued" };
  }
  brain() {
    return this.brainImpl;
  }
}

async function startServer(over: Partial<Config> = {}) {
  const gw = new FakeGateways();
  // TEST_DATABASE_URL=postgres://… runs the suite against real Postgres (the driver Vercel uses).
  const config = loadConfig({ databaseUrl: process.env.TEST_DATABASE_URL ?? "", localDbPath: "memory://", appSecret: "test-secret-".padEnd(40, "x"), accessCode: "", publicBaseUrl: "", onVercel: false, ...over });
  const { app, services } = createApp({ config, gateways: gw });
  const server = app.listen(0);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const s: Services = await services();
  const base = `http://127.0.0.1:${port}`;

  const setup = async (fields: Record<string, unknown> = {}, opts: { https?: boolean } = {}) => {
    const https = opts.https ?? true;
    const res = await fetch(`${base}/api/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(https ? { "X-Forwarded-Proto": "https" } : {}) },
      body: JSON.stringify({ anthropicKey: ANTHROPIC_KEY, twilioAccountSid: SID, twilioAuthToken: TOKEN, twilioPhoneNumber: DENTAL, ownerPhone: "+15550109000", consent: true, ...fields }),
    });
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const wsId = decodeURIComponent(cookie.split("=")[1] ?? "").split(".")[0];
    return { res, json: (await res.json()) as Record<string, any>, tester: cookie ? tester(cookie, wsId, https) : null };
  };

  /** A connected tester: their dashboard session and their workspace's webhooks. */
  const tester = (cookie: string, wsId: string, https: boolean) => {
    const origin = https ? `https://127.0.0.1:${port}` : base;
    const proto: Record<string, string> = https ? { "X-Forwarded-Proto": "https" } : {};
    const t = {
      wsId,
      cookie,
      tid: (slug: "bright-smile" | "apex-plumbing") => `${wsId}.${slug}`,
      /** POST a webhook signed exactly as Twilio signs it (with this tester's auth token). */
      async hook(path: string, params: Record<string, string>, opts: { signature?: string; token?: string } = {}) {
        const full = `/w/${wsId}/webhooks${path}`;
        const res = await fetch(base + full, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", ...proto, "X-Twilio-Signature": opts.signature ?? signPayload(opts.token ?? TOKEN, origin + full, params) },
          body: new URLSearchParams(params),
        });
        return { status: res.status, body: await res.text() };
      },
      async sms(from: string, body: string, to = DENTAL, sid = fakeSid("SM")) {
        const r = await t.hook("/sms", { MessageSid: sid, From: from, To: to, Body: body });
        await s.jobs.idle();
        return r;
      },
      async api(path: string, body?: unknown) {
        const res = await fetch(base + path, {
          method: body ? "POST" : "GET",
          headers: { Cookie: cookie, ...proto, ...(body ? { "Content-Type": "application/json" } : {}) } as Record<string, string>,
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, text: await res.text() };
      },
      async lastReply(slug: "bright-smile" | "apex-plumbing", phone: string) {
        const c = (await s.store.contacts(t.tid(slug))).find((x) => x.phone === phone)!;
        return (await s.store.smsThread(t.tid(slug), c.id)).filter((m) => m.direction === "outbound").at(-1);
      },
    };
    return t;
  };

  return { base, s, gw, config, setup, close: async () => { await s.jobs.idle(); server.close(); await s.store.close(); } };
}

// ─────────────────────────────────────────────────────────────────────────────

describe("setup gate: testers bring their own keys", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  before(async () => (srv = await startServer()));
  after(() => srv.close());

  test("dashboard API requires a completed setup", async () => {
    const res = await fetch(`${srv.base}/api/state`);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "setup_required" });
  });

  test("rejects badly formatted fields before calling any service", async () => {
    const { res, json } = await srv.setup({ twilioAccountSid: "nope", twilioAuthToken: "short", twilioPhoneNumber: "555", anthropicKey: "", consent: false });
    assert.equal(res.status, 400);
    assert.deepEqual(Object.keys(json.errors).sort(), ["anthropicKey", "consent", "twilioAccountSid", "twilioAuthToken", "twilioPhoneNumber"]);
  });

  test("checks keys against the real services and reports each failure on its field", async () => {
    assert.match((await srv.setup({ anthropicKey: "sk-ant-wrong" })).json.errors.anthropicKey, /rejected/);
    assert.match((await srv.setup({ twilioAuthToken: "f".repeat(32) })).json.errors.twilioAuthToken, /rejected/);
    assert.match((await srv.setup({ twilioPhoneNumber: "+15559998888" })).json.errors.twilioPhoneNumber, /isn't a phone number/);
    assert.equal((await srv.s.store.workspacesByNumber(DENTAL)).length, 0, "nothing stored on failure");
  });

  test("enforces the optional access code", async () => {
    srv.config.accessCode = "letmein";
    assert.match((await srv.setup({ accessCode: "guess" })).json.errors.accessCode, /Wrong access code/);
    const ok = await srv.setup({ accessCode: "letmein" });
    assert.equal(ok.res.status, 200);
    srv.config.accessCode = "";
    await ok.tester!.api("/api/disconnect", {});
  });

  test("connects: encrypts keys, points the number at the workspace, never returns secrets", async () => {
    const { res, json, tester } = await srv.setup();
    assert.equal(res.status, 200);
    assert.equal(json.liveCalls, true);
    assert.match(res.headers.get("set-cookie")!, /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);

    const ws = (await srv.s.store.workspace(tester!.wsId))!;
    assert.notEqual(ws.twilio_auth_token_enc, TOKEN);
    assert.notEqual(ws.anthropic_key_enc, ANTHROPIC_KEY);
    assert.equal(decrypt(srv.config.appSecret, ws.anthropic_key_enc), ANTHROPIC_KEY);

    const numberNow = srv.gw.numbers.get(DENTAL)!;
    assert.equal(numberNow.smsUrl, `https://127.0.0.1:${new URL(srv.base).port}/w/${tester!.wsId}/webhooks/sms`);
    assert.equal(numberNow.voiceApplicationSid, "", "application SID cleared so the voice URL takes effect");
    assert.deepEqual(ws.previous_webhooks, ORIGINAL);

    const state = await tester!.api("/api/state");
    assert.equal(state.status, 200);
    assert.ok(!state.text.includes(ANTHROPIC_KEY) && !state.text.includes(TOKEN), "secrets never leave the server");
    assert.match(JSON.parse(state.text).system.anthropicKey, /^sk-ant…1234$/);
  });

  test("reconnecting the same number keeps the ORIGINAL webhooks for restore", async () => {
    const second = await srv.setup();
    const ws = (await srv.s.store.workspace(second.tester!.wsId))!;
    assert.deepEqual(ws.previous_webhooks, ORIGINAL);
    assert.equal((await srv.s.store.workspacesByNumber(DENTAL)).length, 1, "the older workspace was replaced");
  });

  test("disconnect restores the number and deletes the tester's data", async () => {
    const { tester } = await srv.setup();
    await tester!.sms("+15557770001", "What are your hours?");
    const res = await tester!.api("/api/disconnect", {});
    assert.deepEqual(JSON.parse(res.text), { ok: true, restored: true, number: DENTAL });
    assert.deepEqual(srv.gw.numbers.get(DENTAL), ORIGINAL);
    assert.equal(await srv.s.store.workspace(tester!.wsId), undefined);
    assert.equal((await srv.s.store.contacts(tester!.tid("bright-smile"))).length, 0);
    assert.equal((await tester!.api("/api/state")).status, 401, "session no longer valid");
    assert.equal((await tester!.sms("+15557770001", "hello?")).status, 404, "old webhook URL is dead");
  });

  test("on a non-https origin (local), setup works but leaves the Twilio number untouched", async () => {
    srv.gw.numbers.set("+15550100003", { ...ORIGINAL });
    const { json } = await srv.setup({ twilioPhoneNumber: "+15550100003" }, { https: false });
    assert.equal(json.liveCalls, false);
    assert.deepEqual(srv.gw.numbers.get("+15550100003"), ORIGINAL);
  });
});

describe("Twilio webhooks (per workspace)", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  let t: NonNullable<Awaited<ReturnType<typeof srv.setup>>["tester"]>;
  before(async () => {
    srv = await startServer();
    t = (await srv.setup()).tester!;
  });
  after(() => srv.close());

  test("rejects requests without this workspace's valid Twilio signature", async () => {
    const params = { MessageSid: "SMx", From: "+15557770000", To: DENTAL, Body: "hi" };
    assert.equal((await t.hook("/sms", params, { signature: "" })).status, 403);
    assert.equal((await t.hook("/sms", params, { signature: "bogus" })).status, 403);
    assert.equal((await t.hook("/sms", params, { token: "f".repeat(32) })).status, 403, "another account's token");
    const res = await fetch(`${srv.base}/w/${t.wsId}/webhooks/sms`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-Proto": "https", "X-Twilio-Signature": signPayload(TOKEN, `https://127.0.0.1:${new URL(srv.base).port}/w/${t.wsId}/webhooks/sms`, params) },
      body: new URLSearchParams({ ...params, Body: "tampered" }),
    });
    assert.equal(res.status, 403, "tampered body");
  });

  test("two-way SMS on the live number: real send with delivery receipts, books the appointment", async () => {
    const phone = "+15557770001";
    const ack = await t.sms(phone, "Hi, can I book a cleaning?");
    assert.match(ack.body, /<Response\/>/, "acks with empty TwiML; the reply goes out via REST");
    const offer = (await t.lastReply("bright-smile", phone))!;
    assert.match(offer.body, /Reply 1, 2 or 3/);
    assert.equal(srv.gw.sent.at(-1)!.to, phone, "sent through Twilio");
    assert.match(srv.gw.sent.at(-1)!.statusCallback, new RegExp(`^https://.*/w/${t.wsId}/webhooks/sms/status$`));
    const offered = offer.meta.offered_slot_ids as string[];

    await t.sms(phone, "2");
    assert.match((await t.lastReply("bright-smile", phone))!.body, /What name/);
    await t.sms(phone, "Jamie Rivera");
    assert.match((await t.lastReply("bright-smile", phone))!.body, /You're booked, Jamie/);
    const appts = await srv.s.store.appointments(t.tid("bright-smile"));
    assert.equal(appts[0].slot, offered[1]);
    assert.equal(appts[0].contact_name, "Jamie Rivera");

    const last = (await t.lastReply("bright-smile", phone))!;
    await t.hook("/sms/status", { MessageSid: last.twilio_sid!, MessageStatus: "delivered" });
    assert.equal((await t.lastReply("bright-smile", phone))!.status, "delivered");
  });

  test("Twilio retries (same MessageSid) are processed once", async () => {
    const phone = "+15557770002";
    const sid = fakeSid("SM");
    await t.sms(phone, "What are your hours?", DENTAL, sid);
    await t.sms(phone, "What are your hours?", DENTAL, sid);
    const c = (await srv.s.store.contacts(t.tid("bright-smile"))).find((x) => x.phone === phone)!;
    assert.equal((await srv.s.store.smsThread(t.tid("bright-smile"), c.id)).length, 2);
  });

  test("STOP opts out and suppresses all outbound texts; START opts back in", async () => {
    const phone = "+15557770003";
    await t.sms(phone, "STOP");
    await t.sms(phone, "what are your prices?");
    assert.equal(await t.lastReply("bright-smile", phone), undefined);
    await t.sms(phone, "START");
    await t.sms(phone, "what are your prices?");
    assert.match((await t.lastReply("bright-smile", phone))!.body, /\$120/);
  });

  test("AI receptionist call: books by voice, hangs up, texts confirmation, summarizes", async () => {
    const CallSid = fakeSid("CA");
    const From = "+15557770004";
    const incoming = await t.hook("/voice", { CallSid, From, To: DENTAL, CallStatus: "ringing" });
    assert.match(incoming.body, new RegExp(`<Gather input="speech" action="/w/${t.wsId}/webhooks/voice/gather"`));
    await t.hook("/voice/gather", { CallSid, SpeechResult: "Hi, I'd like to book an appointment", Confidence: "0.93" });
    const offered = (await srv.s.store.callTranscript(t.tid("bright-smile"), CallSid)).at(-1)!.meta.offered_slot_ids as string[];
    const booked = await t.hook("/voice/gather", { CallSid, SpeechResult: "The second one please, my name is Alex Kim", Confidence: "0.9" });
    assert.match(booked.body, /You're all set, Alex.*<Hangup\/>/);
    const appt = (await srv.s.store.appointments(t.tid("bright-smile"))).find((a) => a.contact_phone === From)!;
    assert.equal(appt.slot, offered[1], '"the second one" books the second offered slot');

    await t.hook("/voice/status", { CallSid, CallStatus: "completed", CallDuration: "48" });
    await srv.s.jobs.idle();
    const call = (await srv.s.store.call(t.tid("bright-smile"), CallSid))!;
    assert.equal(call.ai_turns, 2);
    assert.match(call.summary!.outcome, /Appointment booked/);
    assert.match((await t.lastReply("bright-smile", From))!.body, /^Confirmed: /);
  });

  test("real missed call on the live number: rings the owner, then texts the caller back", async () => {
    await t.api(`/api/tenants/${encodeURIComponent(t.tid("bright-smile"))}/mode`, { mode: "forward" });
    const CallSid = fakeSid("CA");
    const From = "+15557770005";
    const incoming = await t.hook("/voice", { CallSid, From, To: DENTAL });
    assert.match(incoming.body, /<Dial timeout="15"[^>]*>\+15550109000<\/Dial>/, "rings the tester's own phone");
    const missed = await t.hook("/voice/dial-result", { CallSid, DialCallStatus: "no-answer" });
    assert.match(missed.body, /Sorry we couldn't get to the phone/);
    await t.hook("/voice/status", { CallSid, CallStatus: "completed", CallDuration: "9" });
    await t.hook("/voice/status", { CallSid, CallStatus: "completed", CallDuration: "9" }); // retry
    await srv.s.jobs.idle();
    assert.equal(srv.gw.sent.filter((m) => m.to === From).length, 1, "one real text-back, retry ignored");
    assert.match(srv.gw.sent.at(-1)!.body, /Sorry we missed your call/);
    assert.equal((await srv.s.store.call(t.tid("bright-smile"), CallSid))!.textback_sent, true);
    await t.api(`/api/tenants/${encodeURIComponent(t.tid("bright-smile"))}/mode`, { mode: "ai" });
  });

  test("simulator-only business never sends real SMS", async () => {
    const before = srv.gw.sent.length;
    const From = "+15557770006";
    const CallSid = fakeSid("CA");
    await t.hook("/voice", { CallSid, From, To: PLUMBING });
    await t.hook("/voice/dial-result", { CallSid, DialCallStatus: "no-answer" });
    await t.hook("/voice/status", { CallSid, CallStatus: "completed", CallDuration: "5" });
    await srv.s.jobs.idle();
    const textback = (await t.lastReply("apex-plumbing", From))!;
    assert.match(textback.body, /Sorry we missed your call/);
    assert.equal(textback.status, "simulated");
    assert.equal(srv.gw.sent.length, before);

    await t.sms(From, "I have a leak under my sink, can someone come out?", PLUMBING);
    const c = (await srv.s.store.contacts(t.tid("apex-plumbing"))).find((x) => x.phone === From)!;
    assert.equal(c.name, null, '"under my sink" is not a name');
    await t.sms(From, "option 1 please", PLUMBING);
    await t.sms(From, "this is Chris Doe", PLUMBING);
    assert.match((await t.lastReply("apex-plumbing", From))!.body, /You're booked, Chris/);
  });

  test("a slot can't be double-booked", async () => {
    const a = "+15557770009";
    const b = "+15557770010";
    await t.sms(a, "My name is Sam Lee, I want to book");
    await t.sms(b, "My name is Pat Ng, I want to book");
    const slotA = ((await t.lastReply("bright-smile", a))!.meta.offered_slot_ids as string[])[0];
    assert.equal(slotA, ((await t.lastReply("bright-smile", b))!.meta.offered_slot_ids as string[])[0]);
    await t.sms(a, "1");
    assert.match((await t.lastReply("bright-smile", a))!.body, /You're booked, Sam/);
    await t.sms(b, "1");
    assert.match((await t.lastReply("bright-smile", b))!.body, /no longer available/);
  });

  test("workspaces are isolated from each other", async () => {
    srv.gw.numbers.set("+15550100003", { ...ORIGINAL });
    const other = (await srv.setup({ twilioPhoneNumber: "+15550100003" })).tester!;
    const state = JSON.parse((await other.api("/api/state")).text);
    assert.equal(state.stats.contacts, 0, "sees none of the first tester's contacts");
    assert.equal((await other.api(`/api/tenants/${encodeURIComponent(t.tid("bright-smile"))}/mode`, { mode: "forward" })).status, 400, "can't touch another workspace's business");
    assert.equal((await t.sms("+15557770011", "hi", "+15550100003")).status, 200);
    assert.equal((await srv.s.store.contacts(other.tid("bright-smile"))).length, 0, "number routing stays inside the workspace");
  });
});

describe("simulator and AI resilience", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  before(async () => (srv = await startServer()));
  after(() => srv.close());

  test("simulated webhooks go through the signed path but never send real SMS", async () => {
    const t = (await srv.setup({}, { https: false })).tester!;
    const r = JSON.parse((await t.api("/api/simulate", { path: "/webhooks/sms", params: { MessageSid: fakeSid("SM"), From: "+15557770020", To: DENTAL, Body: "What are your hours?" } })).text);
    assert.equal(r.status, 200);
    await srv.s.jobs.idle();
    const reply = (await t.lastReply("bright-smile", "+15557770020"))!;
    assert.match(reply.body, /Monday to Friday/);
    assert.equal(reply.status, "simulated");
    assert.equal(srv.gw.sent.length, 0);
    assert.equal((await t.api("/api/simulate", { path: "/api/state", params: {} })).status, 400, "only webhook paths");
  });

  test("if the model fails mid-call, the rules engine answers and the caller never hears silence", async () => {
    srv.gw.brainImpl = new (class extends RulesBrain {
      override async respond(): Promise<never> {
        throw new Error("timeout");
      }
    })();
    const t = (await srv.setup()).tester!;
    const CallSid = fakeSid("CA");
    await t.hook("/voice", { CallSid, From: "+15557770021", To: DENTAL });
    const r = await t.hook("/voice/gather", { CallSid, SpeechResult: "What are your hours?" });
    assert.match(r.body, /Monday to Friday/);
    const events = await srv.s.store.events(t.wsId, t.tid("bright-smile"));
    assert.ok(events.some((e) => e.type === "ai.fallback"));
  });
});

test("name extraction ignores everyday phrases", async () => {
  const brain = new RulesBrain();
  const tenant = { id: "x", workspace_id: "w", name: "Biz", phone_number: "+1", is_live: false, timezone: "UTC", mode: "ai" as const, owner_phone: "", profile: { industry: "", greeting: "", hours: { open: 9, close: 17, days: "" }, services: [], faq: [], address: "" } };
  const contact = { id: 1, tenant_id: "x", phone: "+1", name: null, opted_out: false, simulated: false, created_at: "", last_seen_at: "" };
  const nameFor = async (text: string) => (await brain.respond({ tenant, contact, channel: "sms", history: [{ role: "caller", text }], slots: [], now: new Date() })).caller_name;
  assert.equal(await nameFor("Hi, I'm Jamie, can I book?"), "Jamie");
  assert.equal(await nameFor("my name is maria lopez"), "Maria Lopez");
  assert.equal(await nameFor("this is urgent, my pipe burst"), null);
  assert.equal(await nameFor("I'm looking for a cleaning"), null);
});

test("finds the database URL even when Vercel adds a prefix", () => {
  assert.equal(findDatabaseUrl({ DATABASE_URL: "a", POSTGRES_URL: "b" }), "a");
  assert.equal(findDatabaseUrl({ POSTGRES_URL: "b" }), "b");
  assert.equal(findDatabaseUrl({ STORAGE_DATABASE_URL_UNPOOLED: "direct", STORAGE_DATABASE_URL: "pooled", STORAGE_POSTGRES_URL: "pg" }), "pooled");
  assert.equal(findDatabaseUrl({ NEON_POSTGRES_URL: "pg", NEON_POSTGRES_URL_NON_POOLING: "direct" }), "pg");
  assert.equal(findDatabaseUrl({ DATABASE_URL_UNPOOLED: "direct" }), "");
});
