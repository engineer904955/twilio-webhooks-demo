import type { Config } from "./config.ts";
import type { Store, Tenant } from "./db.ts";

/** Two demo businesses on two numbers: shows per-number tenant routing and data isolation. */
export function seedTenants(store: Store, config: Config): Tenant[] {
  const tenants: Tenant[] = [
    {
      id: "bright-smile",
      name: "Bright Smile Dental",
      phone_number: config.twilio.phoneNumber,
      timezone: "America/New_York",
      mode: "ai",
      owner_phone: config.ownerPhone,
      profile: {
        industry: "dental clinic",
        greeting: "Thanks for calling Bright Smile Dental. This is Ava, the virtual receptionist. How can I help you today?",
        hours: { open: 9, close: 17, days: "Monday to Friday" },
        services: [
          { name: "Cleaning & check-up", price: "$120", minutes: 60 },
          { name: "Teeth whitening", price: "$299", minutes: 60 },
          { name: "Emergency visit", price: "$150", minutes: 60 },
        ],
        faq: [
          { q: "Do you take insurance?", a: "Yes, we accept Delta Dental, Cigna, Aetna and MetLife." },
          { q: "Is there parking?", a: "Yes, free parking behind the building." },
          { q: "Do you see children?", a: "Yes, patients aged 4 and up." },
        ],
        address: "120 Main Street, Springfield",
      },
    },
    {
      id: "apex-plumbing",
      name: "Apex Plumbing & Heating",
      phone_number: "+15550100002",
      timezone: "America/Chicago",
      mode: "forward",
      owner_phone: "+15550109999",
      profile: {
        industry: "plumbing and HVAC contractor",
        greeting: "You've reached Apex Plumbing and Heating. Our team is on a job right now, but I can help. What's going on?",
        hours: { open: 8, close: 18, days: "Monday to Friday" },
        services: [
          { name: "Leak / drain repair", price: "from $149", minutes: 60 },
          { name: "Water heater service", price: "from $199", minutes: 60 },
          { name: "Furnace tune-up", price: "$89", minutes: 60 },
        ],
        faq: [
          { q: "Do you do emergencies?", a: "Yes, 24/7 emergency call-outs for an additional $95 fee." },
          { q: "Service area?", a: "Within 30 miles of downtown." },
          { q: "Are you licensed?", a: "Yes, fully licensed and insured, license #PL-48213." },
        ],
        address: "Mobile service, dispatch from 88 Industrial Way",
      },
    },
  ];
  for (const t of tenants) store.upsertTenant(t);
  return tenants;
}
