import { EventEmitter } from "node:events";
import type { Store } from "./db.ts";

export interface FeedEvent {
  id: number;
  tenant_id: string | null;
  type: string;
  data: unknown;
  created_at: string;
}

/** Persists every event and fans it out to dashboard listeners (Server-Sent Events). */
export class EventBus extends EventEmitter {
  private store: Store;
  constructor(store: Store) {
    super();
    this.store = store;
    this.setMaxListeners(100);
  }
  publish(tenantId: string | null, type: string, data: unknown): FeedEvent {
    const event = this.store.addEvent(tenantId, type, data);
    this.emit("event", event);
    return event;
  }
}
