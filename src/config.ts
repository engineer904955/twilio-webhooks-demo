import { readFileSync, existsSync } from "node:fs";

// Minimal .env loader so the demo has zero config tooling.
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = (k: string, d = "") => (process.env[k] ?? d).trim();

export type AiMode = "claude" | "rules";

export interface Config {
  port: number;
  publicBaseUrl: string;
  dashboardPassword: string;
  twilio: {
    accountSid: string;
    /** Used to validate X-Twilio-Signature. Falls back to a local secret in simulator mode. */
    authToken: string;
    phoneNumber: string;
    /** true when real credentials exist: outbound SMS goes through Twilio's REST API. */
    live: boolean;
  };
  ownerPhone: string;
  aiMode: AiMode;
  dbPath: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const accountSid = env("TWILIO_ACCOUNT_SID");
  const authToken = env("TWILIO_AUTH_TOKEN");
  const aiSetting = env("AI_MODE", "auto");
  const port = Number(env("PORT", "3000"));
  return {
    port,
    publicBaseUrl: env("PUBLIC_BASE_URL", `http://localhost:${port}`).replace(/\/$/, ""),
    dashboardPassword: env("DASHBOARD_PASSWORD"),
    twilio: {
      accountSid,
      authToken: authToken || "simulator-local-secret",
      phoneNumber: env("TWILIO_PHONE_NUMBER", "+15550100001"),
      live: Boolean(accountSid && authToken),
    },
    ownerPhone: env("OWNER_PHONE"),
    aiMode: aiSetting === "auto" ? (env("ANTHROPIC_API_KEY") ? "claude" : "rules") : (aiSetting as AiMode),
    dbPath: env("DB_PATH", "data/demo.db"),
    ...overrides,
  };
}
