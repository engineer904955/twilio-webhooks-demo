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
 * The Postgres URL. Vercel Storage integrations may add a custom prefix
 * (e.g. STORAGE_DATABASE_URL), so accept any *_DATABASE_URL / *_POSTGRES_URL too.
 * The pooled URL is preferred; *_UNPOOLED / *_NON_POOLING variants never match.
 */
export function findDatabaseUrl(vars: NodeJS.ProcessEnv = process.env): string {
  const get = (k: string) => (vars[k] ?? "").trim();
  if (get("DATABASE_URL")) return get("DATABASE_URL");
  if (get("POSTGRES_URL")) return get("POSTGRES_URL");
  const keys = Object.keys(vars).filter((k) => /_(DATABASE_URL|POSTGRES_URL)$/.test(k) && get(k)).sort();
  const pick = keys.find((k) => k.endsWith("_DATABASE_URL")) ?? keys[0];
  return pick ? get(pick) : "";
}

/** Names (never values) of database-looking env vars, to diagnose a missing connection. */
const databaseVarNames = () => Object.keys(process.env).filter((k) => /DATABASE|POSTGRES|^PG|NEON/.test(k)).sort();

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
    databaseUrl: findDatabaseUrl(),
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
  if (c.onVercel && !c.databaseUrl) {
    const seen = databaseVarNames();
    const target = env("VERCEL_ENV") || "this";
    problems.push(
      `No database URL in the ${target} environment. In Vercel → Storage, open the Neon database → Connect Project, and make sure “${target}” is ticked; then redeploy. ` +
        (seen.length ? `Database-related variables this deployment can see: ${seen.join(", ")}.` : "This deployment can't see any database-related variables, so the database isn't connected to this environment."),
    );
  }
  if (!c.appSecret || c.appSecret.length < 32) problems.push("APP_SECRET is missing or shorter than 32 characters: add it in Vercel → Settings → Environment Variables, then redeploy.");
  return problems;
}
