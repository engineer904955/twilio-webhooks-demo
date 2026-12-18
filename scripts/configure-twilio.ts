/**
 * Points your Twilio number's webhooks at this app:
 *   npm run twilio:configure
 * Needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER and an https PUBLIC_BASE_URL in .env.
 */
import twilio from "twilio";
import { loadConfig } from "../src/config.ts";

const config = loadConfig();
if (!config.twilio.live) throw new Error("Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env first.");
if (!config.publicBaseUrl.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must be the public https URL (tunnel or deploy).");

const client = twilio(config.twilio.accountSid, config.twilio.authToken);
const [number] = await client.incomingPhoneNumbers.list({ phoneNumber: config.twilio.phoneNumber, limit: 1 });
if (!number) throw new Error(`${config.twilio.phoneNumber} is not a number on this Twilio account.`);

const urls = {
  smsUrl: `${config.publicBaseUrl}/webhooks/sms`,
  voiceUrl: `${config.publicBaseUrl}/webhooks/voice`,
  statusCallback: `${config.publicBaseUrl}/webhooks/voice/status`,
};
await client.incomingPhoneNumbers(number.sid).update({ ...urls, smsMethod: "POST", voiceMethod: "POST", statusCallbackMethod: "POST" });

console.log(`Configured ${number.phoneNumber} (${number.friendlyName}):`);
for (const [k, v] of Object.entries(urls)) console.log(`  ${k.padEnd(15)} ${v}`);
