import twilio from "twilio";
import Anthropic from "@anthropic-ai/sdk";
import { ClaudeBrain, type Brain } from "./ai.ts";

export interface TwilioCreds {
  accountSid: string;
  authToken: string;
}

/** Webhook-related settings on a Twilio number: saved at setup, restored on disconnect. */
export const WEBHOOK_FIELDS = ["smsUrl", "smsMethod", "voiceUrl", "voiceMethod", "statusCallback", "statusCallbackMethod", "smsApplicationSid", "voiceApplicationSid"] as const;
export type WebhookSettings = Partial<Record<(typeof WEBHOOK_FIELDS)[number], string>>;

export interface NumberInfo {
  sid: string;
  phoneNumber: string;
  current: WebhookSettings;
}

/** A failure that maps to one field of the setup form. */
export class FieldError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

/** Everything that talks to Twilio or Anthropic. Tests swap in a fake. */
export interface Gateways {
  verifyAnthropicKey(apiKey: string): Promise<void>;
  findTwilioNumber(creds: TwilioCreds, phoneNumber: string): Promise<NumberInfo>;
  setWebhooks(creds: TwilioCreds, numberSid: string, settings: WebhookSettings): Promise<void>;
  sendSms(creds: TwilioCreds, msg: { from: string; to: string; body: string; statusCallback: string }): Promise<{ sid: string; status: string }>;
  brain(apiKey: string): Brain;
}

const MODEL = "claude-opus-5-5";

function twilioError(err: unknown, field: string): FieldError {
  const e = err as { status?: number; code?: number; message?: string };
  if (e.status === 401 || e.code === 20003) return new FieldError("twilioAuthToken", "Twilio rejected these credentials. Check the Account SID and Auth Token (Twilio Console → Account info).");
  return new FieldError(field, `Twilio error: ${e.message ?? String(err)}`);
}

export const realGateways: Gateways = {
  async verifyAnthropicKey(apiKey) {
    try {
      await new Anthropic({ apiKey, maxRetries: 0, timeout: 10_000 }).models.retrieve(MODEL);
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) throw new FieldError("anthropicKey", "Anthropic rejected this API key.");
      if (err instanceof Anthropic.PermissionDeniedError) throw new FieldError("anthropicKey", "This API key doesn't have permission to use the Claude API.");
      if (err instanceof Anthropic.NotFoundError) throw new FieldError("anthropicKey", `This key's organization can't access ${MODEL}.`);
      if (err instanceof Anthropic.APIError) throw new FieldError("anthropicKey", `Anthropic API error ${err.status}: ${err.message}`);
      throw new FieldError("anthropicKey", `Couldn't reach the Anthropic API: ${String(err)}`);
    }
  },

  async findTwilioNumber(creds, phoneNumber) {
    let numbers;
    try {
      numbers = await twilio(creds.accountSid, creds.authToken).incomingPhoneNumbers.list({ phoneNumber, limit: 1 });
    } catch (err) {
      throw twilioError(err, "twilioPhoneNumber");
    }
    const n = numbers[0];
    if (!n) throw new FieldError("twilioPhoneNumber", `${phoneNumber} isn't a phone number on this Twilio account.`);
    if (!n.capabilities?.voice && !n.capabilities?.sms) throw new FieldError("twilioPhoneNumber", "This number supports neither voice nor SMS.");
    const current: WebhookSettings = {};
    for (const f of WEBHOOK_FIELDS) current[f] = (n[f] as string | null) ?? "";
    return { sid: n.sid, phoneNumber: n.phoneNumber, current };
  },

  async setWebhooks(creds, numberSid, settings) {
    try {
      await twilio(creds.accountSid, creds.authToken).incomingPhoneNumbers(numberSid).update(settings);
    } catch (err) {
      throw twilioError(err, "twilioPhoneNumber");
    }
  },

  async sendSms(creds, { from, to, body, statusCallback }) {
    const msg = await twilio(creds.accountSid, creds.authToken).messages.create({ from, to, body, statusCallback });
    return { sid: msg.sid, status: msg.status };
  },

  brain: (apiKey) => new ClaudeBrain(apiKey),
};
