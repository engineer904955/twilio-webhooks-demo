import pg from "pg";
import { attachDatabasePool } from "@vercel/functions";
import type { Config } from "./config.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** One tester's sandbox: their encrypted keys, their Twilio number, their demo businesses. */
export interface Workspace {
  id: string;
  created_at: string;
  last_seen_at: string;
  access_hash: string;
  /** Public origin the Twilio webhooks were pointed at, e.g. https://demo.vercel.app */
  origin: string;
  twilio_account_sid: string;
  twilio_auth_token_enc: string;
  twilio_phone_number: string;
  twilio_number_sid: string;
  /** The number's webhook settings before setup, restored on disconnect. */
  previous_webhooks: Record<string, string> | null;
  anthropic_key_enc: string;
  owner_phone: string;
}

export interface BusinessProfile {
  industry: string;
  greeting: string;
  hours: { open: number; close: number; days: string };
  services: { name: string; price: string; minutes: number }[];
  faq: { q: string; a: string }[];
  address: string;
}

export interface Tenant {
  id: string;
  workspace_id: string;
  name: string;
  phone_number: string;
  /** true when phone_number is the tester's real Twilio number; false = simulator-only number. */
  is_live: boolean;
  timezone: string;
  /** ai: AI receptionist answers every call. forward: ring the owner first, AI + text-back if missed. */
  mode: "ai" | "forward";
  owner_phone: string;
  profile: BusinessProfile;
}

export interface Contact {
  id: number;
  tenant_id: string;
  phone: string;
  name: string | null;
  opted_out: boolean;
  /** Created by the in-browser simulator: never sent real SMS. */
  simulated: boolean;
  created_at: string;
  last_seen_at: string;
}

export interface Message {
  id: number;
  tenant_id: string;
  contact_id: number;
  channel: "sms" | "voice";
  direction: "inbound" | "outbound";
  body: string;
  call_sid: string | null;
  twilio_sid: string | null;
  status: string;
  meta: Record<string, unknown>;
  created_at: string;
}

export interface CallSummary {
  summary: string;
  caller_intent: string;
  outcome: string;
  follow_up_needed: boolean;
  sentiment: "positive" | "neutral" | "negative";
}

export interface Call {
  call_sid: string;
  tenant_id: string;
  contact_id: number;
  from_number: string;
  status: string;
  outcome: string;
  ai_turns: number;
  textback_sent: boolean;
  summary: CallSummary | null;
  started_at: string;
  ended_at: string | null;
  duration: number | null;
}

export interface Appointment {
  id: number;
  tenant_id: string;
  contact_id: number;
  slot: string;
  service: string | null;
  channel: string;
  status: string;
  created_at: string;
}

export interface FeedEvent {
  id: number;
  workspace_id: string | null;
  tenant_id: string | null;
  type: string;
  data: unknown;
  created_at: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Driver: Postgres (Neon on Vercel) or embedded Postgres (PGlite) locally/tests.
// Same SQL either way.
// ─────────────────────────────────────────────────────────────────────────────

interface Sql {
  query<T>(text: string, params?: unknown[]): Promise<T[]>;
  exec(text: string): Promise<void>;
  close(): Promise<void>;
}

async function connect(config: Config): Promise<Sql> {
  if (config.databaseUrl) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 5, idleTimeoutMillis: 5_000 });
    if (config.onVercel) attachDatabasePool(pool); // closes idle connections before the function suspends
    return {
      query: async <T>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[],
      exec: async (text) => void (await pool.query(text)),
      close: () => pool.end(),
    };
  }
  if (config.onVercel) throw new Error("DATABASE_URL is not set");
  // Loaded only when there's no DATABASE_URL, so the Vercel function never needs it.
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite(config.localDbPath);
  await db.waitReady;
  return {
    query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows,
    exec: async (text) => void (await db.exec(text)),
    close: () => db.close(),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, access_hash TEXT NOT NULL,
  origin TEXT NOT NULL, twilio_account_sid TEXT NOT NULL, twilio_auth_token_enc TEXT NOT NULL,
  twilio_phone_number TEXT NOT NULL, twilio_number_sid TEXT NOT NULL, previous_webhooks JSONB,
  anthropic_key_enc TEXT NOT NULL, owner_phone TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL, phone_number TEXT NOT NULL, is_live BOOLEAN NOT NULL, timezone TEXT NOT NULL,
  mode TEXT NOT NULL, owner_phone TEXT NOT NULL DEFAULT '', profile JSONB NOT NULL,
  UNIQUE (workspace_id, phone_number)
);
CREATE TABLE IF NOT EXISTS contacts (
  id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone TEXT NOT NULL, name TEXT, opted_out BOOLEAN NOT NULL DEFAULT FALSE, simulated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  UNIQUE (tenant_id, phone)
);
CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, contact_id INTEGER NOT NULL,
  channel TEXT NOT NULL, direction TEXT NOT NULL, body TEXT NOT NULL, call_sid TEXT, twilio_sid TEXT,
  status TEXT NOT NULL, meta JSONB NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_contact ON messages (tenant_id, contact_id, id);
CREATE INDEX IF NOT EXISTS messages_by_sid ON messages (twilio_sid);
CREATE TABLE IF NOT EXISTS calls (
  call_sid TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, contact_id INTEGER NOT NULL,
  from_number TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL, ai_turns INTEGER NOT NULL DEFAULT 0,
  textback_sent BOOLEAN NOT NULL DEFAULT FALSE, summary JSONB, started_at TEXT NOT NULL, ended_at TEXT, duration INTEGER
);
CREATE TABLE IF NOT EXISTS appointments (
  id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, contact_id INTEGER NOT NULL,
  slot TEXT NOT NULL, service TEXT, channel TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
);
-- The database, not application code, guarantees a slot can't be double-booked.
CREATE UNIQUE INDEX IF NOT EXISTS one_booking_per_slot ON appointments (tenant_id, slot) WHERE status = 'booked';
-- Twilio retries webhooks; this table makes every handler idempotent.
CREATE TABLE IF NOT EXISTS processed_webhooks (key TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE, tenant_id TEXT,
  type TEXT NOT NULL, data JSONB NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_workspace ON events (workspace_id, id);
`;

const now = () => new Date().toISOString();
const json = (v: unknown) => JSON.stringify(v ?? null);

// ─────────────────────────────────────────────────────────────────────────────
// Store. Every query touching business data is scoped by workspace or tenant.
// ─────────────────────────────────────────────────────────────────────────────

export class Store {
  private sql: Sql;
  private constructor(sql: Sql) {
    this.sql = sql;
  }

  static async open(config: Config): Promise<Store> {
    const sql = await connect(config);
    // Several cold-starting instances may race to create tables; retry the loser.
    for (let attempt = 0; ; attempt++) {
      try {
        await sql.exec(SCHEMA);
        break;
      } catch (err) {
        if (attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    return new Store(sql);
  }

  close(): Promise<void> {
    return this.sql.close();
  }

  private async one<T>(text: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.sql.query<T>(text, params))[0];
  }

  // ── idempotency ──────────────────────────────────────────────────────────
  /** True the first time a key is seen, false on a retry/duplicate. */
  async claimWebhook(key: string): Promise<boolean> {
    const rows = await this.sql.query("INSERT INTO processed_webhooks (key, created_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [key, now()]);
    return rows.length === 1;
  }

  // ── workspaces ───────────────────────────────────────────────────────────
  async createWorkspace(w: Omit<Workspace, "created_at" | "last_seen_at">): Promise<Workspace> {
    const ts = now();
    return (await this.one<Workspace>(
      `INSERT INTO workspaces (id, created_at, last_seen_at, access_hash, origin, twilio_account_sid, twilio_auth_token_enc,
         twilio_phone_number, twilio_number_sid, previous_webhooks, anthropic_key_enc, owner_phone)
       VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11) RETURNING *`,
      [w.id, ts, w.access_hash, w.origin, w.twilio_account_sid, w.twilio_auth_token_enc, w.twilio_phone_number, w.twilio_number_sid, json(w.previous_webhooks), w.anthropic_key_enc, w.owner_phone],
    ))!;
  }

  workspace(id: string): Promise<Workspace | undefined> {
    return this.one<Workspace>("SELECT * FROM workspaces WHERE id = $1", [id]);
  }

  workspacesByNumber(phone: string): Promise<Workspace[]> {
    return this.sql.query<Workspace>("SELECT * FROM workspaces WHERE twilio_phone_number = $1", [phone]);
  }

  async touchWorkspace(id: string): Promise<void> {
    await this.sql.query("UPDATE workspaces SET last_seen_at = $2 WHERE id = $1", [id, now()]);
  }

  /** Deletes the workspace and, by cascade, all of its tenants, contacts, messages, calls and events. */
  async deleteWorkspace(id: string): Promise<void> {
    await this.sql.query("DELETE FROM workspaces WHERE id = $1", [id]);
  }

  // ── tenants ──────────────────────────────────────────────────────────────
  async upsertTenant(t: Tenant): Promise<void> {
    await this.sql.query(
      `INSERT INTO tenants (id, workspace_id, name, phone_number, is_live, timezone, mode, owner_phone, profile)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, phone_number = excluded.phone_number, is_live = excluded.is_live,
         timezone = excluded.timezone, mode = excluded.mode, owner_phone = excluded.owner_phone, profile = excluded.profile`,
      [t.id, t.workspace_id, t.name, t.phone_number, t.is_live, t.timezone, t.mode, t.owner_phone, json(t.profile)],
    );
  }

  tenantByNumber(workspaceId: string, phone: string): Promise<Tenant | undefined> {
    return this.one<Tenant>("SELECT * FROM tenants WHERE workspace_id = $1 AND phone_number = $2", [workspaceId, phone]);
  }

  tenant(workspaceId: string, id: string): Promise<Tenant | undefined> {
    return this.one<Tenant>("SELECT * FROM tenants WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
  }

  tenants(workspaceId: string): Promise<Tenant[]> {
    return this.sql.query<Tenant>("SELECT * FROM tenants WHERE workspace_id = $1 ORDER BY is_live DESC, name", [workspaceId]);
  }

  async setTenantMode(workspaceId: string, id: string, mode: Tenant["mode"]): Promise<void> {
    await this.sql.query("UPDATE tenants SET mode = $3 WHERE workspace_id = $1 AND id = $2", [workspaceId, id, mode]);
  }

  // ── contacts (CRM) ───────────────────────────────────────────────────────
  async upsertContact(tenantId: string, phone: string, simulated: boolean): Promise<Contact> {
    const ts = now();
    return (await this.one<Contact>(
      `INSERT INTO contacts (tenant_id, phone, simulated, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (tenant_id, phone) DO UPDATE SET last_seen_at = excluded.last_seen_at RETURNING *`,
      [tenantId, phone, simulated, ts],
    ))!;
  }

  contact(tenantId: string, id: number): Promise<Contact | undefined> {
    return this.one<Contact>("SELECT * FROM contacts WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
  }

  async setContactName(tenantId: string, id: number, name: string): Promise<void> {
    await this.sql.query("UPDATE contacts SET name = $3 WHERE tenant_id = $1 AND id = $2 AND name IS NULL", [tenantId, id, name]);
  }

  async setOptOut(tenantId: string, id: number, optedOut: boolean): Promise<void> {
    await this.sql.query("UPDATE contacts SET opted_out = $3 WHERE tenant_id = $1 AND id = $2", [tenantId, id, optedOut]);
  }

  contacts(tenantId: string): Promise<(Contact & { messages: number; appointments: number })[]> {
    return this.sql.query(
      `SELECT c.*,
         (SELECT COUNT(*)::int FROM messages m WHERE m.tenant_id = c.tenant_id AND m.contact_id = c.id) AS messages,
         (SELECT COUNT(*)::int FROM appointments a WHERE a.tenant_id = c.tenant_id AND a.contact_id = c.id AND a.status = 'booked') AS appointments
       FROM contacts c WHERE c.tenant_id = $1 ORDER BY c.last_seen_at DESC`,
      [tenantId],
    );
  }

  // ── messages ─────────────────────────────────────────────────────────────
  async addMessage(m: Omit<Message, "id" | "created_at" | "meta"> & { meta?: Record<string, unknown> }): Promise<Message> {
    return (await this.one<Message>(
      `INSERT INTO messages (tenant_id, contact_id, channel, direction, body, call_sid, twilio_sid, status, meta, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) RETURNING *`,
      [m.tenant_id, m.contact_id, m.channel, m.direction, m.body, m.call_sid, m.twilio_sid, m.status, json(m.meta ?? {}), now()],
    ))!;
  }

  /** Most recent SMS thread with a contact, oldest first. */
  async smsThread(tenantId: string, contactId: number, limit = 20): Promise<Message[]> {
    const rows = await this.sql.query<Message>(
      "SELECT * FROM messages WHERE tenant_id = $1 AND contact_id = $2 AND channel = 'sms' ORDER BY id DESC LIMIT $3",
      [tenantId, contactId, limit],
    );
    return rows.reverse();
  }

  callTranscript(tenantId: string, callSid: string): Promise<Message[]> {
    return this.sql.query<Message>("SELECT * FROM messages WHERE tenant_id = $1 AND call_sid = $2 ORDER BY id", [tenantId, callSid]);
  }

  updateMessageStatus(tenantIds: string[], twilioSid: string, status: string): Promise<Message | undefined> {
    return this.one<Message>("UPDATE messages SET status = $3 WHERE tenant_id = ANY($1) AND twilio_sid = $2 RETURNING *", [tenantIds, twilioSid, status]);
  }

  async conversations(tenantId: string): Promise<{ contact: Contact & { messages: number; appointments: number }; messages: Message[] }[]> {
    const contacts = await this.contacts(tenantId);
    return Promise.all(contacts.map(async (c) => ({ contact: c, messages: await this.smsThread(tenantId, c.id, 50) })));
  }

  // ── calls ────────────────────────────────────────────────────────────────
  async startCall(c: { call_sid: string; tenant_id: string; contact_id: number; from_number: string; outcome: string }): Promise<void> {
    await this.sql.query(
      `INSERT INTO calls (call_sid, tenant_id, contact_id, from_number, status, outcome, started_at)
       VALUES ($1, $2, $3, $4, 'in-progress', $5, $6) ON CONFLICT DO NOTHING`,
      [c.call_sid, c.tenant_id, c.contact_id, c.from_number, c.outcome, now()],
    );
  }

  call(tenantId: string, callSid: string): Promise<Call | undefined> {
    return this.one<Call>("SELECT * FROM calls WHERE tenant_id = $1 AND call_sid = $2", [tenantId, callSid]);
  }

  /** Look up a call within one workspace (webhooks only know the CallSid). */
  callInWorkspace(workspaceId: string, callSid: string): Promise<Call | undefined> {
    return this.one<Call>(
      "SELECT calls.* FROM calls JOIN tenants ON tenants.id = calls.tenant_id WHERE tenants.workspace_id = $1 AND calls.call_sid = $2",
      [workspaceId, callSid],
    );
  }

  async updateCall(tenantId: string, callSid: string, patch: Partial<Pick<Call, "status" | "outcome" | "ended_at" | "duration" | "textback_sent">>): Promise<void> {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(", ");
    await this.sql.query(`UPDATE calls SET ${sets} WHERE tenant_id = $1 AND call_sid = $2`, [tenantId, callSid, ...keys.map((k) => patch[k] ?? null)]);
  }

  async incrementAiTurns(tenantId: string, callSid: string): Promise<void> {
    await this.sql.query("UPDATE calls SET ai_turns = ai_turns + 1 WHERE tenant_id = $1 AND call_sid = $2", [tenantId, callSid]);
  }

  async setCallSummary(tenantId: string, callSid: string, summary: CallSummary): Promise<void> {
    await this.sql.query("UPDATE calls SET summary = $3::jsonb WHERE tenant_id = $1 AND call_sid = $2", [tenantId, callSid, json(summary)]);
  }

  async calls(tenantId: string): Promise<(Call & { contact_name: string | null; transcript: Message[] })[]> {
    const rows = await this.sql.query<Call & { contact_name: string | null }>(
      `SELECT calls.*, contacts.name AS contact_name FROM calls JOIN contacts ON contacts.id = calls.contact_id
       WHERE calls.tenant_id = $1 ORDER BY started_at DESC LIMIT 50`,
      [tenantId],
    );
    return Promise.all(rows.map(async (r) => ({ ...r, transcript: await this.callTranscript(tenantId, r.call_sid) })));
  }

  // ── appointments ─────────────────────────────────────────────────────────
  async bookedSlots(tenantId: string): Promise<Set<string>> {
    const rows = await this.sql.query<{ slot: string }>("SELECT slot FROM appointments WHERE tenant_id = $1 AND status = 'booked'", [tenantId]);
    return new Set(rows.map((r) => r.slot));
  }

  /** Returns the appointment, or null if the slot was taken in the meantime. */
  async book(a: { tenant_id: string; contact_id: number; slot: string; service: string | null; channel: string }): Promise<Appointment | null> {
    try {
      return (await this.one<Appointment>(
        `INSERT INTO appointments (tenant_id, contact_id, slot, service, channel, status, created_at) VALUES ($1, $2, $3, $4, $5, 'booked', $6) RETURNING *`,
        [a.tenant_id, a.contact_id, a.slot, a.service, a.channel, now()],
      ))!;
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return null; // unique_violation: slot already booked
      throw err;
    }
  }

  appointments(tenantId: string): Promise<(Appointment & { contact_name: string | null; contact_phone: string })[]> {
    return this.sql.query(
      `SELECT a.*, c.name AS contact_name, c.phone AS contact_phone FROM appointments a JOIN contacts c ON c.id = a.contact_id
       WHERE a.tenant_id = $1 ORDER BY a.slot`,
      [tenantId],
    );
  }

  // ── event feed ───────────────────────────────────────────────────────────
  async addEvent(workspaceId: string | null, tenantId: string | null, type: string, data: unknown): Promise<FeedEvent> {
    return (await this.one<FeedEvent>(
      "INSERT INTO events (workspace_id, tenant_id, type, data, created_at) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING *",
      [workspaceId, tenantId, type, json(data), now()],
    ))!;
  }

  events(workspaceId: string, tenantId: string, limit = 100): Promise<FeedEvent[]> {
    return this.sql.query<FeedEvent>(
      "SELECT * FROM events WHERE workspace_id = $1 AND (tenant_id = $2 OR tenant_id IS NULL) ORDER BY id DESC LIMIT $3",
      [workspaceId, tenantId, limit],
    );
  }

  async latestEventId(workspaceId: string): Promise<number> {
    const r = await this.one<{ id: number | null }>("SELECT MAX(id) AS id FROM events WHERE workspace_id = $1", [workspaceId]);
    return r?.id ?? 0;
  }

  async stats(tenantId: string) {
    const r = await this.one<Record<string, number>>(
      `SELECT
        (SELECT COUNT(*)::int FROM contacts WHERE tenant_id = $1) AS contacts,
        (SELECT COUNT(*)::int FROM calls WHERE tenant_id = $1) AS calls,
        (SELECT COUNT(*)::int FROM calls WHERE tenant_id = $1 AND textback_sent) AS "missedRecovered",
        (SELECT COUNT(*)::int FROM calls WHERE tenant_id = $1 AND ai_turns > 0) AS "aiHandled",
        (SELECT COUNT(*)::int FROM messages WHERE tenant_id = $1 AND channel = 'sms') AS sms,
        (SELECT COUNT(*)::int FROM appointments WHERE tenant_id = $1 AND status = 'booked') AS appointments`,
      [tenantId],
    );
    return r!;
  }
}
