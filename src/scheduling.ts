import type { Store, Tenant } from "./db.ts";

export interface Slot {
  /** Local wall-clock time in the tenant's timezone, e.g. "2026-12-21T09:00". Stable id. */
  id: string;
  /** Human label, e.g. "Mon Dec 21, 9:00 AM". */
  label: string;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Today's date in the tenant's timezone, as y/m/d numbers. */
function localToday(timezone: string, at: Date): [number, number, number] {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const [y, m, d] = parts.split("-").map(Number);
  return [y, m, d];
}

export function slotLabel(id: string): string {
  const [date, time] = id.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const hour = Number(time.slice(0, 2));
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const h12 = ((hour + 11) % 12) + 1;
  return `${WEEKDAYS[dow]} ${MONTHS[m - 1]} ${d}, ${h12}:00 ${hour < 12 ? "AM" : "PM"}`;
}

/** Open hourly slots over the next business days, starting tomorrow, minus anything booked. */
export async function openSlots(store: Store, tenant: Tenant, opts: { days?: number; limit?: number; at?: Date } = {}): Promise<Slot[]> {
  const { days = 5, limit = 6, at = new Date() } = opts;
  const booked = await store.bookedSlots(tenant.id);
  const [y, m, d] = localToday(tenant.timezone, at);
  const slots: Slot[] = [];
  let added = 0;
  for (let offset = 1; added < days && offset < 14; offset++) {
    const day = new Date(Date.UTC(y, m - 1, d + offset));
    const dow = day.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    added++;
    const date = day.toISOString().slice(0, 10);
    for (let h = tenant.profile.hours.open; h < tenant.profile.hours.close; h++) {
      const id = `${date}T${String(h).padStart(2, "0")}:00`;
      if (!booked.has(id)) slots.push({ id, label: slotLabel(id) });
    }
  }
  // Offer a mid-morning and an afternoon slot per day rather than one morning's slots back to back.
  const preferred = slots.filter((s) => ["10", "14"].includes(s.id.slice(11, 13)));
  const rest = slots.filter((s) => !preferred.includes(s));
  return [...preferred, ...rest].slice(0, limit).sort((a, b) => a.id.localeCompare(b.id));
}

/** Whether a slot id is a real, currently open slot for this tenant (never trust the AI's choice blindly). */
export async function isOpenSlot(store: Store, tenant: Tenant, slotId: string, at = new Date()): Promise<boolean> {
  return (await openSlots(store, tenant, { limit: 1000, at })).some((s) => s.id === slotId);
}
