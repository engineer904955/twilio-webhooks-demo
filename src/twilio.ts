import twilio from "twilio";
import { randomBytes } from "node:crypto";
import type { RequestHandler } from "express";
import type { Config } from "./config.ts";
import type { EventBus } from "./events.ts";

export const { VoiceResponse, MessagingResponse } = twilio.twiml;

/** Full URL Twilio signed: the public base URL plus the path and query Twilio requested. */
export const signedUrl = (config: Config, originalUrl: string) => config.publicBaseUrl + originalUrl;

/**
 * Rejects any request not signed by Twilio (X-Twilio-Signature, HMAC-SHA1 over URL + sorted POST params).
 * Without this, anyone who finds the webhook URL could inject fake calls and texts.
 */
export function verifyTwilioSignature(config: Config, bus: EventBus): RequestHandler {
  return (req, res, next) => {
    const signature = req.header("X-Twilio-Signature") ?? "";
    const url = signedUrl(config, req.originalUrl);
    if (signature && twilio.validateRequest(config.twilio.authToken, signature, url, req.body ?? {})) return next();
    bus.publish(null, "security.rejected", { path: req.originalUrl, reason: signature ? "bad signature" : "missing signature", ip: req.ip });
    res.status(403).type("text/plain").send("Invalid Twilio signature");
  };
}

/** Signs a payload exactly like Twilio does. Used by the simulator and the tests. */
export function signPayload(config: Config, path: string, params: Record<string, string>): string {
  return twilio.getExpectedTwilioSignature(config.twilio.authToken, signedUrl(config, path), params);
}

export const fakeSid = (prefix: "SM" | "CA") => prefix + randomBytes(16).toString("hex");

export interface SendResult {
  sid: string;
  status: string;
}

/** Sends SMS through Twilio's REST API, or records it locally in simulator mode. */
export class Messenger {
  private client: ReturnType<typeof twilio> | null;
  private config: Config;
  constructor(config: Config) {
    this.config = config;
    this.client = config.twilio.live ? twilio(config.twilio.accountSid, config.twilio.authToken) : null;
  }

  get live(): boolean {
    return this.client !== null;
  }

  async sendSms(from: string, to: string, body: string): Promise<SendResult> {
    if (!this.client) return { sid: fakeSid("SM"), status: "simulated" };
    const msg = await this.client.messages.create({
      from,
      to,
      body,
      // Delivery receipts (queued → sent → delivered / failed) come back to us.
      statusCallback: `${this.config.publicBaseUrl}/webhooks/sms/status`,
    });
    return { sid: msg.sid, status: msg.status };
  }
}
