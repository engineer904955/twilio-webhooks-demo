import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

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
  name: string;
  phone_number: string;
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
  opted_out: number;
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
  textback_sent: number;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, phone_number TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL, mode TEXT NOT NULL, owner_phone TEXT NOT NULL DEFAULT '',
  profile TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  phone TEXT NOT NULL, name TEXT, opted_out INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  UNIQUE (tenant_id, phone)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, contact_id INTEGER NOT NULL,
  channel TEXT NOT NULL, direction TEXT NOT NULL, body TEXT NOT NULL,
  call_sid TEXT, twilio_sid TEXT, status TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_contact ON messages (tenant_id, contact_id, id);
CREATE TABLE IF NOT EXISTS calls (
  call_sid TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, contact_id INTEGER NOT NULL,
  from_number TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL,
  ai_turns INTEGER NOT NULL DEFAULT 0, textback_sent INTEGER NOT NULL DEFAULT 0,
  summary TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration INTEGER
);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, contact_id INTEGER NOT NULL,
  slot TEXT NOT NULL, service TEXT, channel TEXT NOT NULL, status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- The database, not application code, guarantees a slot can't be double-booked.
CREATE UNIQUE INDEX IF NOT EXISTS one_booking_per_slot ON appointments (tenant_id, slot) WHERE status = 'booked';
-- Twilio retries webhooks; this table makes every handler idempotent.
CREATE TABLE IF NOT EXISTS processed_webhooks (key TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, tenant_id TEXT, type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();
const parse = <T>(s: unknown): T => JSON.parse(String(s)) as T;

/**
 * Data access. Every query that touches tenant data takes a tenantId,
 * so one business can never read another's contacts, calls or messages.
 */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  // ── idempotency ──────────────────────────────────────────────────────────
  /** Returns true the first time a key is seen, false on a retry/duplicate. */
  claimWebhook(key: string): boolean {
    const r = this.db.prepare("INSERT OR IGNORE INTO processed_webhooks (key, created_at) VALUES (?, ?)").run(key, now());
    return r.changes === 1;
  }

  // ── tenants ──────────────────────────────────────────────────────────────
  upsertTenant(t: Tenant): void {
    this.db
      .prepare(
        `INSERT INTO tenants (id, name, phone_number, timezone, mode, owner_phone, profile) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, phone_number=excluded.phone_number, timezone=excluded.timezone,
           mode=excluded.mode, owner_phone=excluded.owner_phone, profile=excluded.profile`,
      )
      .run(t.id, t.name, t.phone_number, t.timezone, t.mode, t.owner_phone, JSON.stringify(t.profile));
  }

  private rowToTenant(r: Record<string, unknown> | undefined): Tenant | undefined {
    return r ? ({ ...r, profile: parse<BusinessProfile>(r.profile) } as Tenant) : undefined;
  }

  tenantByNumber(phone: string): Tenant | undefined {
    return this.rowToTenant(this.db.prepare("SELECT * FROM tenants WHERE phone_number = ?").get(phone));
  }

  tenant(id: string): Tenant | undefined {
    return this.rowToTenant(this.db.prepare("SELECT * FROM tenants WHERE id = ?").get(id));
  }

  tenants(): Tenant[] {
    return this.db.prepare("SELECT * FROM tenants ORDER BY name").all().map((r) => this.rowToTenant(r)!);
  }

  setTenantMode(id: string, mode: Tenant["mode"]): void {
    this.db.prepare("UPDATE tenants SET mode = ? WHERE id = ?").run(mode, id);
  }

  // ── contacts (CRM) ───────────────────────────────────────────────────────
  upsertContact(tenantId: string, phone: string): Contact {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO contacts (tenant_id, phone, created_at, last_seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(tenant_id, phone) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      )
      .run(tenantId, phone, ts, ts);
    return this.db.prepare("SELECT * FROM contacts WHERE tenant_id = ? AND phone = ?").get(tenantId, phone) as unknown as Contact;
  }

  contact(tenantId: string, id: number): Contact | undefined {
    return this.db.prepare("SELECT * FROM contacts WHERE tenant_id = ? AND id = ?").get(tenantId, id) as unknown as Contact | undefined;
  }

  setContactName(tenantId: string, id: number, name: string): void {
    this.db.prepare("UPDATE contacts SET name = ? WHERE tenant_id = ? AND id = ? AND name IS NULL").run(name, tenantId, id);
  }

  setOptOut(tenantId: string, id: number, optedOut: boolean): void {
    this.db.prepare("UPDATE contacts SET opted_out = ? WHERE tenant_id = ? AND id = ?").run(optedOut ? 1 : 0, tenantId, id);
  }

  contacts(tenantId: string): (Contact & { messages: number; appointments: number })[] {
    return this.db
      .prepare(
        `SELECT c.*,
           (SELECT COUNT(*) FROM messages m WHERE m.tenant_id = c.tenant_id AND m.contact_id = c.id) AS messages,
           (SELECT COUNT(*) FROM appointments a WHERE a.tenant_id = c.tenant_id AND a.contact_id = c.id AND a.status = 'booked') AS appointments
         FROM contacts c WHERE c.tenant_id = ? ORDER BY c.last_seen_at DESC`,
      )
      .all(tenantId) as unknown as (Contact & { messages: number; appointments: number })[];
  }

  // ── messages ─────────────────────────────────────────────────────────────
  addMessage(m: Omit<Message, "id" | "created_at" | "meta"> & { meta?: Record<string, unknown> }): Message {
    const r = this.db
      .prepare(
        `INSERT INTO messages (tenant_id, contact_id, channel, direction, body, call_sid, twilio_sid, status, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.tenant_id, m.contact_id, m.channel, m.direction, m.body, m.call_sid, m.twilio_sid, m.status, JSON.stringify(m.meta ?? {}), now());
    return this.message(Number(r.lastInsertRowid))!;
  }

  private rowToMessage(r: Record<string, unknown>): Message {
    return { ...r, meta: parse<Record<string, unknown>>(r.meta) } as unknown as Message;
  }

  message(id: number): Message | undefined {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    return r ? this.rowToMessage(r) : undefined;
  }

  /** Most recent SMS thread with a contact, oldest first. */
  smsThread(tenantId: string, contactId: number, limit = 20): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE tenant_id = ? AND contact_id = ? AND channel = 'sms' ORDER BY id DESC LIMIT ?")
      .all(tenantId, contactId, limit)
      .map((r) => this.rowToMessage(r))
      .reverse();
  }

  callTranscript(tenantId: string, callSid: string): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE tenant_id = ? AND call_sid = ? ORDER BY id")
      .all(tenantId, callSid)
      .map((r) => this.rowToMessage(r));
  }

  updateMessageStatus(twilioSid: string, status: string): Message | undefined {
    this.db.prepare("UPDATE messages SET status = ? WHERE twilio_sid = ?").run(status, twilioSid);
    const r = this.db.prepare("SELECT * FROM messages WHERE twilio_sid = ?").get(twilioSid);
    return r ? this.rowToMessage(r) : undefined;
  }

  conversations(tenantId: string): { contact: Contact; messages: Message[] }[] {
    return this.contacts(tenantId).map((c) => ({ contact: c, messages: this.smsThread(tenantId, c.id, 50) }));
  }

  // ── calls ────────────────────────────────────────────────────────────────
  startCall(c: { call_sid: string; tenant_id: string; contact_id: number; from_number: string; outcome: string }): Call {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO calls (call_sid, tenant_id, contact_id, from_number, status, outcome, started_at)
         VALUES (?, ?, ?, ?, 'in-progress', ?, ?)`,
      )
      .run(c.call_sid, c.tenant_id, c.contact_id, c.from_number, c.outcome, now());
    return this.call(c.tenant_id, c.call_sid)!;
  }

  call(tenantId: string, callSid: string): Call | undefined {
    const r = this.db.prepare("SELECT * FROM calls WHERE tenant_id = ? AND call_sid = ?").get(tenantId, callSid);
    return r ? ({ ...r, summary: r.summary ? parse<CallSummary>(r.summary) : null } as unknown as Call) : undefined;
  }

  callBySid(callSid: string): Call | undefined {
    const r = this.db.prepare("SELECT tenant_id FROM calls WHERE call_sid = ?").get(callSid);
    return r ? this.call(String(r.tenant_id), callSid) : undefined;
  }

  updateCall(tenantId: string, callSid: string, patch: Partial<Pick<Call, "status" | "outcome" | "ended_at" | "duration" | "textback_sent">>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE calls SET ${sets} WHERE tenant_id = ? AND call_sid = ?`).run(...keys.map((k) => patch[k] ?? null), tenantId, callSid);
  }

  incrementAiTurns(tenantId: string, callSid: string): void {
    this.db.prepare("UPDATE calls SET ai_turns = ai_turns + 1 WHERE tenant_id = ? AND call_sid = ?").run(tenantId, callSid);
  }

  setCallSummary(tenantId: string, callSid: string, summary: CallSummary): void {
    this.db.prepare("UPDATE calls SET summary = ? WHERE tenant_id = ? AND call_sid = ?").run(JSON.stringify(summary), tenantId, callSid);
  }

  calls(tenantId: string): (Call & { contact_name: string | null; transcript: Message[] })[] {
    return this.db
      .prepare(
        `SELECT calls.*, contacts.name AS contact_name FROM calls JOIN contacts ON contacts.id = calls.contact_id
         WHERE calls.tenant_id = ? ORDER BY started_at DESC LIMIT 50`,
      )
      .all(tenantId)
      .map((r) => ({
        ...(r as unknown as Call & { contact_name: string | null }),
        summary: r.summary ? parse<CallSummary>(r.summary) : null,
        transcript: this.callTranscript(tenantId, String(r.call_sid)),
      }));
  }

  // ── appointments ─────────────────────────────────────────────────────────
  bookedSlots(tenantId: string): Set<string> {
    const rows = this.db.prepare("SELECT slot FROM appointments WHERE tenant_id = ? AND status = 'booked'").all(tenantId);
    return new Set(rows.map((r) => String(r.slot)));
  }

  /** Returns the appointment, or null if the slot was taken in the meantime. */
  book(a: { tenant_id: string; contact_id: number; slot: string; service: string | null; channel: string }): Appointment | null {
    try {
      const r = this.db
        .prepare(
          `INSERT INTO appointments (tenant_id, contact_id, slot, service, channel, status, created_at) VALUES (?, ?, ?, ?, ?, 'booked', ?)`,
        )
        .run(a.tenant_id, a.contact_id, a.slot, a.service, a.channel, now());
      return this.db.prepare("SELECT * FROM appointments WHERE id = ?").get(Number(r.lastInsertRowid)) as unknown as Appointment;
    } catch (e) {
      if (String(e).includes("UNIQUE")) return null;
      throw e;
    }
  }

  appointments(tenantId: string): (Appointment & { contact_name: string | null; contact_phone: string })[] {
    return this.db
      .prepare(
        `SELECT a.*, c.name AS contact_name, c.phone AS contact_phone FROM appointments a JOIN contacts c ON c.id = a.contact_id
         WHERE a.tenant_id = ? ORDER BY a.slot`,
      )
      .all(tenantId) as unknown as (Appointment & { contact_name: string | null; contact_phone: string })[];
  }

  // ── event log (webhook feed) ─────────────────────────────────────────────
  addEvent(tenantId: string | null, type: string, data: unknown): { id: number; tenant_id: string | null; type: string; data: unknown; created_at: string } {
    const created_at = now();
    const r = this.db.prepare("INSERT INTO events (tenant_id, type, data, created_at) VALUES (?, ?, ?, ?)").run(tenantId, type, JSON.stringify(data), created_at);
    return { id: Number(r.lastInsertRowid), tenant_id: tenantId, type, data, created_at };
  }

  events(tenantId: string, limit = 100): { id: number; tenant_id: string | null; type: string; data: unknown; created_at: string }[] {
    return this.db
      .prepare("SELECT * FROM events WHERE tenant_id = ? OR tenant_id IS NULL ORDER BY id DESC LIMIT ?")
      .all(tenantId, limit)
      .map((r) => ({ id: Number(r.id), tenant_id: r.tenant_id as string | null, type: String(r.type), data: parse<unknown>(r.data), created_at: String(r.created_at) }));
  }

  stats(tenantId: string) {
    const one = (sql: string) => Number(Object.values(this.db.prepare(sql).get(tenantId) ?? { n: 0 })[0]);
    return {
      contacts: one("SELECT COUNT(*) FROM contacts WHERE tenant_id = ?"),
      calls: one("SELECT COUNT(*) FROM calls WHERE tenant_id = ?"),
      missedRecovered: one("SELECT COUNT(*) FROM calls WHERE tenant_id = ? AND textback_sent = 1"),
      aiHandled: one("SELECT COUNT(*) FROM calls WHERE tenant_id = ? AND ai_turns > 0"),
      sms: one("SELECT COUNT(*) FROM messages WHERE tenant_id = ? AND channel = 'sms'"),
      appointments: one("SELECT COUNT(*) FROM appointments WHERE tenant_id = ? AND status = 'booked'"),
    };
  }
}
