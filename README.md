# AI Receptionist on Twilio SMS & Voice Webhooks

A multi-tenant AI receptionist for small businesses, built on Twilio webhooks.
It answers calls, texts back missed callers, holds two-way SMS conversations, books appointments, summarizes calls for the owner, and keeps a lightweight CRM, all behind signature-verified webhooks.

It runs in two modes:
- **Simulator mode** (no accounts needed). A built-in phone simulator sends webhooks signed exactly like Twilio's, through the same code path as real traffic.
- **Live mode.** Add Twilio credentials and a public URL, then call or text a real number.

![SMS booking](docs/1-sms.png)

## What it does

| Capability | How it works |
|---|---|
| **AI receptionist (voice)** | `<Gather input="speech">` loop: Twilio transcribes the caller, the AI picks the next reply, and `<Say>` speaks it with a neural voice. |
| **Missed-call text-back** | When a call ends and nobody talked to the AI (hang-up, silence, owner missed), the call-status webhook sends an SMS that starts a conversation. |
| **Ring owner first, AI as backup** | Per-business mode: `<Dial>` the owner's cell; if they miss it, the AI takes over the same call. |
| **Two-way SMS** | Inbound SMS is acknowledged in milliseconds. The AI reply goes out through the REST API, with delivery receipts tracked. |
| **Appointment booking** | The AI offers only real open slots. The server re-checks every booking, and a unique index makes double-booking impossible. |
| **Call summaries & transcripts** | Generated when the call ends. The owner gets a text if follow-up is needed. |
| **CRM** | Contacts are created from calls and texts, names are captured from the conversation, and each contact is tracked as lead, customer or opted-out. |
| **Multi-tenant** | The dialed number decides which business is answering. Every query is scoped by tenant. |
| **Compliance** | STOP / START / HELP keywords; opted-out numbers are never texted. |

![Voice call with summary](docs/2-call.png)

## Engineering details

- **Webhook security.** Every request's `X-Twilio-Signature` (HMAC-SHA1 over URL and params) is checked. Unsigned or tampered requests get a 403 and are logged.
- **Idempotency.** Twilio retries webhooks, so message and status events are de-duplicated by SID. A retry never sends a second text.
- **Fast acknowledgement.** SMS webhooks return immediately and the work runs in background jobs. Jobs for the same customer run in order, so two quick texts can't produce two overlapping replies.
- **Latency budget on calls.** Twilio waits about 15 s for TwiML. The AI gets 8 s; past that, a deterministic rules engine answers, so the caller never hears silence.
- **AI that can't break the system.** Claude returns schema-validated JSON (`reply`, `intent`, `book_slot_id`, …). The model only *proposes* a booking; the server validates the slot and the database enforces uniqueness. Caller text is treated as data, never as instructions.
- **Model fallback.** Claude (`claude-opus-5-5`, low effort for phone latency) runs with server-side refusal fallback. Any API error falls back to the rules engine.

![Missed call → text-back → booking](docs/3-missed.png)

## Quick start (simulator, about 1 minute)

Requires Node.js 22.18+ (TypeScript runs natively, so there's no build step).

```bash
npm install
npm start            # → http://localhost:3000
npm test             # 13 end-to-end tests over signed webhooks
```

Try these in the dashboard:
1. **Text message**: "Hi, can I book an appointment?", then `2`, then your name.
2. **Phone call** (Bright Smile Dental): "I'd like to book an appointment", then "The second one please, my name is Alex Kim".
3. **Missed call** (Apex Plumbing, *Ring owner first*): call, choose "Owner doesn't pick up", press "Stay silent" twice, then watch the text-back arrive and reply to it.
4. Text `STOP`, then try again: the number is suppressed.

## Connect a real Twilio number

```bash
cp .env.example .env                          # fill in TWILIO_* and DASHBOARD_PASSWORD
cloudflared tunnel --url http://localhost:3000  # or ngrok; copy the https URL into PUBLIC_BASE_URL
npm start
npm run twilio:configure                      # sets the number's SMS, voice and status webhooks
```

Then call or text the number. To use Claude instead of the rules engine, set `ANTHROPIC_API_KEY`.

> Twilio trial accounts can only call and text verified numbers and play a trial notice. Texting US numbers in production requires A2P 10DLC or toll-free verification.

## Layout

```
src/
  server.ts          app wiring, auth, static dashboard
  routes/sms.ts      inbound SMS, opt-out, delivery receipts
  routes/voice.ts    incoming call, dial-to-owner, speech turns, status → text-back / summary
  routes/api.ts      dashboard API, live event stream (SSE), signed-webhook simulator
  receptionist.ts    one AI turn: brain → validation → booking → events
  ai.ts              Claude brain (structured outputs) + rules-engine fallback
  twilio.ts          signature validation, TwiML, REST messenger
  db.ts              SQLite schema + tenant-scoped data access
  scheduling.ts      open slots per tenant timezone
public/              dashboard + phone simulator (vanilla JS)
test/                end-to-end tests over signed webhooks
```

## Demo vs. production

Kept simple on purpose for a demo, with what I'd change for production:

| Demo | Production |
|---|---|
| SQLite | Postgres with row-level security per tenant |
| In-process job queue | Durable queue (SQS / BullMQ) with retries and dead-lettering |
| `<Gather>` turn-by-turn speech | Twilio ConversationRelay or Media Streams for streaming, interruptible voice |
| Fixed hourly slots | Google / Outlook calendar sync |
| One auth token | Twilio subaccount per tenant, secrets in a vault, PII encryption at rest |
| Console logs | OpenTelemetry tracing, alerting on webhook failure rate and AI latency |
