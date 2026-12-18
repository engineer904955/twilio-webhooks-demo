import { Router, type Request, type RequestHandler, type Response } from "express";
import type { Services } from "../context.ts";
import type { Workspace } from "../db.ts";
import { configProblems } from "../config.ts";
import { decrypt, encrypt, randomToken, safeEqual, sha256 } from "../crypto.ts";
import { FieldError, WEBHOOK_FIELDS, type TwilioCreds, type WebhookSettings } from "../gateways.ts";
import { seedTenants } from "../seed.ts";
import { originOf } from "../twilio.ts";

const COOKIE = "demo_session";
const MAX_AGE_S = 14 * 24 * 3600;
const E164 = /^\+[1-9]\d{6,14}$/;

const normalizePhone = (s: unknown) => String(s ?? "").replace(/[\s().-]/g, "");

function readSession(req: Request): { wsId: string; token: string } | null {
  const raw = (req.header("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  const [wsId, token] = decodeURIComponent(raw?.slice(COOKIE.length + 1) ?? "").split(".");
  return wsId && token ? { wsId, token } : null;
}

function setSessionCookie(req: Request, res: Response, value: string, maxAge: number) {
  const secure = req.protocol === "https" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

/** Dashboard and simulator APIs: only for a tester who completed setup (their session cookie). */
export function requireSession(s: Services): RequestHandler {
  return async (req, res, next) => {
    const session = readSession(req);
    const ws = session && (await s.store.workspace(session.wsId));
    if (!ws || !safeEqual(sha256(session.token), ws.access_hash)) {
      res.status(401).json({ error: "setup_required" });
      return;
    }
    res.locals.ws = ws;
    next();
  };
}

/** Webhook settings that point a number at this workspace. Application SIDs would override URLs, so clear them. */
function demoWebhooks(origin: string, wsId: string): WebhookSettings {
  const base = `${origin}/w/${wsId}/webhooks`;
  return {
    smsUrl: `${base}/sms`,
    smsMethod: "POST",
    voiceUrl: `${base}/voice`,
    voiceMethod: "POST",
    statusCallback: `${base}/voice/status`,
    statusCallbackMethod: "POST",
    smsApplicationSid: "",
    voiceApplicationSid: "",
  };
}

/** The number's original settings, in a form Twilio accepts (empty methods are left alone). */
function restorable(previous: Record<string, string>): WebhookSettings {
  const out: WebhookSettings = {};
  for (const f of WEBHOOK_FIELDS) {
    const v = previous[f] ?? "";
    if (v || !f.endsWith("Method")) out[f] = v;
  }
  return out;
}

export function setupRoutes(s: Services): Router {
  const router = Router();

  /** Creates a workspace from the tester's keys. Nothing is stored until every key checks out. */
  router.post("/api/setup", async (req, res) => {
    const problems = configProblems(s.config);
    if (problems.length) return res.status(503).json({ error: "server_not_configured", problems });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = {
      accessCode: String(body.accessCode ?? "").trim(),
      anthropicKey: String(body.anthropicKey ?? "").trim(),
      twilioAccountSid: String(body.twilioAccountSid ?? "").trim(),
      twilioAuthToken: String(body.twilioAuthToken ?? "").trim(),
      twilioPhoneNumber: normalizePhone(body.twilioPhoneNumber),
      ownerPhone: normalizePhone(body.ownerPhone),
      consent: body.consent === true,
    };

    // 1. Format checks: instant feedback, no network calls.
    const errors: Record<string, string> = {};
    if (s.config.accessCode && !safeEqual(input.accessCode, s.config.accessCode)) errors.accessCode = "Wrong access code. Ask the person who shared this demo.";
    if (!input.anthropicKey) errors.anthropicKey = "Required.";
    if (!/^AC[0-9a-f]{32}$/i.test(input.twilioAccountSid)) errors.twilioAccountSid = "Should look like AC followed by 32 characters (Twilio Console → Account info).";
    if (!/^[0-9a-f]{32}$/i.test(input.twilioAuthToken)) errors.twilioAuthToken = "Should be 32 characters (Twilio Console → Account info → Auth Token).";
    if (!E164.test(input.twilioPhoneNumber)) errors.twilioPhoneNumber = "Use international format, e.g. +15551234567.";
    if (input.ownerPhone && !E164.test(input.ownerPhone)) errors.ownerPhone = "Use international format, e.g. +15559876543, or leave empty.";
    if (!input.consent) errors.consent = "Required to connect your number.";
    if (Object.keys(errors).length) return res.status(400).json({ errors });

    // 2. Live checks against Anthropic and Twilio, in parallel.
    const creds: TwilioCreds = { accountSid: input.twilioAccountSid, authToken: input.twilioAuthToken };
    const [anthropic, number] = await Promise.allSettled([s.gateways.verifyAnthropicKey(input.anthropicKey), s.gateways.findTwilioNumber(creds, input.twilioPhoneNumber)]);
    for (const r of [anthropic, number]) {
      if (r.status === "rejected") {
        const e = r.reason;
        if (e instanceof FieldError) errors[e.field] = e.message;
        else errors.form = String(e instanceof Error ? e.message : e);
      }
    }
    if (number.status !== "fulfilled" || Object.keys(errors).length) return res.status(400).json({ errors });

    // 3. Create the workspace. If this number was connected before, keep ITS original settings, not our URLs.
    const origin = originOf(req, s.config);
    const reachable = origin.startsWith("https://");
    const earlier = await s.store.workspacesByNumber(number.value.phoneNumber);
    const previous = earlier.find((w) => w.previous_webhooks)?.previous_webhooks ?? (reachable ? number.value.current : null);
    for (const w of earlier) await s.store.deleteWorkspace(w.id);

    const token = randomToken();
    const ws = await s.store.createWorkspace({
      id: randomToken(12),
      access_hash: sha256(token),
      origin,
      twilio_account_sid: creds.accountSid,
      twilio_auth_token_enc: encrypt(s.config.appSecret, creds.authToken),
      twilio_phone_number: number.value.phoneNumber,
      twilio_number_sid: number.value.sid,
      previous_webhooks: previous as Record<string, string> | null,
      anthropic_key_enc: encrypt(s.config.appSecret, input.anthropicKey),
      owner_phone: input.ownerPhone,
    });
    await seedTenants(s.store, ws);

    // 4. Point the tester's number at this workspace (only if Twilio can reach us).
    if (reachable) {
      try {
        await s.gateways.setWebhooks(creds, ws.twilio_number_sid, demoWebhooks(origin, ws.id));
      } catch (err) {
        await s.store.deleteWorkspace(ws.id);
        const e = err instanceof FieldError ? err : new FieldError("form", String(err));
        return res.status(400).json({ errors: { [e.field]: e.message } });
      }
    }
    await s.store.addEvent(ws.id, null, "workspace.created", { number: ws.twilio_phone_number, liveCalls: reachable });

    setSessionCookie(req, res, `${ws.id}.${token}`, MAX_AGE_S);
    res.json({ ok: true, liveCalls: reachable });
  });

  /** Restores the number's original webhooks and deletes everything stored for this tester. */
  router.post("/api/disconnect", requireSession(s), async (req, res) => {
    const ws = res.locals.ws as Workspace;
    let restored = ws.previous_webhooks === null;
    if (ws.previous_webhooks) {
      try {
        const creds = { accountSid: ws.twilio_account_sid, authToken: decrypt(s.config.appSecret, ws.twilio_auth_token_enc) };
        await s.gateways.setWebhooks(creds, ws.twilio_number_sid, restorable(ws.previous_webhooks));
        restored = true;
      } catch {
        restored = false;
      }
    }
    await s.store.deleteWorkspace(ws.id);
    setSessionCookie(req, res, "", 0);
    res.json({ ok: true, restored, number: ws.twilio_phone_number });
  });

  return router;
}
