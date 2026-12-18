# AI Receptionist on Twilio SMS & Voice Webhooks

A multi-tenant AI receptionist for small businesses, built on Twilio webhooks and Claude.
It answers calls, texts back missed callers, holds two-way SMS conversations, books appointments, summarizes calls for the owner, and keeps a lightweight CRM, all behind signature-verified webhooks.

**Testers bring their own keys.** Before anything else, a tester connects their own Twilio number and Anthropic API key. Each key is checked live, then stored encrypted. Their number's webhooks are pointed at their private workspace automatically. When they disconnect, the original settings are restored and their data is deleted.

![Setup](docs/0-setup.png)

## The tester's journey

1. **Open the demo URL** and land on the setup screen.
2. **Enter:**
   - an Anthropic API key
   - a Twilio Account SID and Auth Token
   - a Twilio phone number (voice + SMS)
   - optionally, their own mobile number, which plays the business owner
3. **Keys are verified** against Anthropic and Twilio. Each error is shown on its own field, and nothing is saved until everything checks out.
4. **The number is connected.** Its SMS, voice and call-status webhooks point at the tester's workspace, and the previous settings are saved.
5. **Test** by calling or texting the number from a phone, or using the in-browser simulator. Every webhook, AI decision and booking appears on the dashboard.
6. **Disconnect.** The number's original webhooks are restored and all of the tester's data is deleted.

![Dashboard](docs/2-call.png)

## What it does

| Capability | How it works |
|---|---|
| **AI receptionist (voice)** | `<Gather input="speech">` loop: Twilio transcribes the caller, Claude picks the next reply, and `<Say>` speaks it. |
| **Missed-call text-back** | When a call ends and nobody talked to the AI (hang-up, silence, owner missed), the status webhook texts the caller and starts a conversation. |
| **Ring owner first** | Per-business mode: `<Dial>` the owner's phone; if they don't answer, the AI takes over the same call. |
| **Two-way SMS** | Inbound SMS is acknowledged in milliseconds. Claude's reply goes out through the REST API, with delivery receipts tracked. |
| **Appointment booking** | Claude offers only real open slots. The server re-checks every booking, and a unique index makes double-booking impossible. |
| **Call summaries** | Generated when the call ends. The owner gets a text if follow-up is needed. |
| **CRM** | Contacts are created from calls and texts, with names captured from the conversation and status tracked as lead, customer or opted-out. |
| **Multi-tenant** | Workspaces isolate testers from each other. Inside a workspace, the dialed number selects the business: the tester's real number, plus a simulator-only second business. |
| **Compliance** | STOP / START / HELP; opted-out numbers are never texted. |

## Engineering details

- **Bring-your-own-keys security.** Keys are verified before saving, encrypted with AES-256-GCM, and never returned to the browser (only masked as `sk-ant…1234`). Sessions use an HttpOnly cookie that stores only a hash of the token. An optional access code controls who can create a workspace.
- **Webhook security.** Each workspace's webhooks are checked against *that workspace's* Twilio auth token (`X-Twilio-Signature`). Unsigned, tampered or cross-account requests get a 403.
- **Built for serverless.** State lives in Postgres, not memory. Background work after a webhook response uses Vercel's `waitUntil`. The dashboard polls, and an unchanged poll is nearly free. Every instance is interchangeable.
- **Idempotency.** Twilio retries are de-duplicated by SID, so a retry never sends a second text.
- **Latency budget on calls.** Twilio waits about 15 s for TwiML. Claude gets 8 s; past that, a deterministic rules engine answers, so the caller never hears silence.
- **The AI can't break invariants.** Claude (`claude-opus-5-5`, low effort for latency, server-side refusal fallback) returns schema-validated JSON. It only *proposes* a booking; the server validates the slot and the database enforces uniqueness. Caller text is treated as data, not instructions.
- **The simulator is safe on a real account.** It signs webhooks with the tester's token and runs the same code as real traffic, but simulated customers are flagged and never receive real SMS.

## Deploy to Vercel

1. Import the repo in Vercel. The framework preset is **Express** and the root directory is `./`.
2. **Storage → Create Database → Neon (Postgres)**, then connect it to the project. This sets `DATABASE_URL`.
3. **Settings → Environment Variables:**
   - `APP_SECRET`: 32+ random characters (`openssl rand -base64 32`)
   - `ACCESS_CODE` (optional): a code you give to testers
4. Redeploy, then share the **production domain** (`https://<project>.vercel.app`).
   Preview URLs sit behind Vercel Authentication, which blocks both Twilio and testers.

If the database or `APP_SECRET` is missing, the setup screen says exactly what to fix.

## Run locally

```bash
npm install
npm start      # http://localhost:3000, embedded Postgres in data/pglite, no setup needed
npm test       # 20 end-to-end tests; TEST_DATABASE_URL=postgres://… runs them on real Postgres
```

Locally, setup verifies keys but leaves the Twilio number untouched, because Twilio can't reach `http://localhost`, and the simulator still works. For real calls locally, run `cloudflared tunnel --url http://localhost:3000` and open the https URL it prints.

## What testers need to know about Twilio

- **Trial accounts:** inbound calls play a trial notice first, and texts can only go to verified numbers.
- **Texting US numbers** requires A2P 10DLC registration (or a verified toll-free number). Without it, carriers block replies. Calls work either way.
- **Messaging Services:** if the number belongs to one with its own incoming-message webhook, set the service to *Defer to sender's webhook*.

## Layout

```
src/
  server.ts          Express app (default export = Vercel handler), lazy DB init
  start.ts           local entry point
  routes/setup.ts    setup gate: verify keys, encrypt, connect number, disconnect/restore
  routes/webhooks.ts per-workspace signature check → sms.ts, voice.ts
  routes/api.ts      dashboard state (polling), signed-webhook simulator
  context.ts         per-workspace context: decrypted keys, SMS sender, event feed
  receptionist.ts    one AI turn: brain → validation → booking → events
  ai.ts              Claude brain (structured outputs) + rules-engine fallback
  gateways.ts        everything that calls Twilio / Anthropic (stubbed in tests)
  db.ts              Postgres schema + workspace/tenant-scoped data access (Neon or PGlite)
public/              setup screen, dashboard, phone simulator (vanilla JS, served by the CDN)
test/                end-to-end tests over signed webhooks
```

## Demo vs. production

| Demo | Production |
|---|---|
| Testers paste keys into a form | Twilio Connect / OAuth, secrets in a KMS-backed vault |
| `<Gather>` turn-by-turn speech | Twilio ConversationRelay or Media Streams for streaming, interruptible voice |
| Per-customer ordering within one instance | Durable queue (SQS / Inngest) with per-conversation ordering and retries |
| Fixed hourly slots | Google / Outlook calendar sync |
| Polling dashboard | Realtime channel (Pusher / Ably) |
| Workspaces live until disconnect | Scheduled cleanup that restores webhooks and expires idle workspaces |
