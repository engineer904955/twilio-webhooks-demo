import { readFileSync, existsSync } from "node:fs";

// Minimal .env loader for local runs (Vercel injects env vars itself).
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = (k: string) => (process.env[k] ?? "").trim();

/**
 * Server-level settings only. Tester credentials (Twilio, Anthropic) are NOT configured here:
 * each tester enters their own on the setup screen, and they're stored encrypted per workspace.
 */
export interface Config {
  port: number;
  /** Postgres connection string (Neon via Vercel Storage). Empty = embedded Postgres (local only). */
  databaseUrl: string;
  /** Encrypts testers' API keys at rest. */
  appSecret: string;
  /** Optional: testers must enter this code to create a workspace. */
  accessCode: string;
  /** Optional override for the public origin; normally taken from the request. */
  publicBaseUrl: string;
  onVercel: boolean;
  /** Embedded Postgres location for local runs: a directory, or "memory://" for tests. */
  localDbPath: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const onVercel = Boolean(env("VERCEL"));
  return {
    port: Number(env("PORT") || 3000),
    databaseUrl: env("DATABASE_URL") || env("POSTGRES_URL"),
    appSecret: env("APP_SECRET") || (onVercel ? "" : "local-dev-secret-do-not-use-in-production"),
    accessCode: env("ACCESS_CODE"),
    publicBaseUrl: env("PUBLIC_BASE_URL").replace(/\/$/, ""),
    onVercel,
    localDbPath: env("LOCAL_DB_PATH") || "data/pglite",
    ...overrides,
  };
}

/** Problems that stop the server from accepting testers; shown on the setup screen. */
export function configProblems(c: Config): string[] {
  const problems: string[] = [];
  if (c.onVercel && !c.databaseUrl) problems.push("No database: in Vercel, open Storage → create a Neon Postgres database and connect it to this project (it sets DATABASE_URL), then redeploy.");
  if (!c.appSecret || c.appSecret.length < 32) problems.push("APP_SECRET is missing or shorter than 32 characters: add it in Vercel → Settings → Environment Variables, then redeploy.");
  return problems;
}
