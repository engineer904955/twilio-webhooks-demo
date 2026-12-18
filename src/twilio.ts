import twilio from "twilio";
import { randomBytes } from "node:crypto";
import type { Request } from "express";
import type { Config } from "./config.ts";

export const { VoiceResponse, MessagingResponse } = twilio.twiml;

/** Public origin of this deployment as the caller sees it (Vercel and tunnels set X-Forwarded-*). */
export function originOf(req: Request, config: Config): string {
  return config.publicBaseUrl || `${req.protocol}://${req.get("host")}`;
}

/** X-Twilio-Signature check: HMAC-SHA1 over the full URL plus the sorted POST params. */
export function isValidSignature(authToken: string, signature: string, url: string, params: Record<string, string>): boolean {
  return Boolean(signature) && twilio.validateRequest(authToken, signature, url, params);
}

/** Signs a payload exactly like Twilio does. Used by the simulator and the tests. */
export function signPayload(authToken: string, url: string, params: Record<string, string>): string {
  return twilio.getExpectedTwilioSignature(authToken, url, params);
}

export const fakeSid = (prefix: "SM" | "CA") => prefix + randomBytes(16).toString("hex");
