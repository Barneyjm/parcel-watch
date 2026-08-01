import type { ParcelMeta, ParcelRecord } from "./types.js";

export const PARCEL_PREFIX = "parcel:";
export const ORDER_PREFIX = "order:";

export function parcelKey(trackingNumber: string): string {
  return `${PARCEL_PREFIX}${trackingNumber}`;
}

export function orderKey(printifyOrderId: string): string {
  return `${ORDER_PREFIX}${printifyOrderId}`;
}

export class ParcelStore {
  constructor(private readonly kv: KVNamespace) {}

  async get(trackingNumber: string): Promise<ParcelRecord | null> {
    return this.kv.get<ParcelRecord>(parcelKey(trackingNumber), "json");
  }

  /** Writes the record and mirrors `state`/`delete_after` into KV metadata so
   *  the poll loop can filter from `list()` without reading every body. */
  async put(record: ParcelRecord): Promise<void> {
    const metadata: ParcelMeta = { state: record.state, delete_after: record.delete_after };
    await this.kv.put(parcelKey(record.tracking_number), JSON.stringify(record), { metadata });
  }

  async delete(trackingNumber: string): Promise<void> {
    await this.kv.delete(parcelKey(trackingNumber));
  }

  /** All parcel keys with their metadata, following pagination cursors. */
  async listParcels(): Promise<{ trackingNumber: string; meta: ParcelMeta | null }[]> {
    const out: { trackingNumber: string; meta: ParcelMeta | null }[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.kv.list<ParcelMeta>({ prefix: PARCEL_PREFIX, cursor });
      for (const key of page.keys) {
        out.push({
          trackingNumber: key.name.slice(PARCEL_PREFIX.length),
          meta: key.metadata ?? null,
        });
      }
      if (page.list_complete) break;
      cursor = page.cursor;
    }
    return out;
  }

  /**
   * A Printify order can ship in several parcels, so `order:{id}` holds an
   * array. Idempotent: redelivered webhooks must not duplicate entries. §5
   */
  async linkOrder(printifyOrderId: string, trackingNumber: string): Promise<void> {
    const key = orderKey(printifyOrderId);
    const existing = (await this.kv.get<string[]>(key, "json")) ?? [];
    if (existing.includes(trackingNumber)) return;
    existing.push(trackingNumber);
    await this.kv.put(key, JSON.stringify(existing));
  }

  async trackingNumbersForOrder(printifyOrderId: string): Promise<string[]> {
    return (await this.kv.get<string[]>(orderKey(printifyOrderId), "json")) ?? [];
  }

  async unlinkOrder(printifyOrderId: string, trackingNumber: string): Promise<void> {
    const key = orderKey(printifyOrderId);
    const existing = (await this.kv.get<string[]>(key, "json")) ?? [];
    const next = existing.filter((t) => t !== trackingNumber);
    if (next.length === existing.length) return;
    if (next.length === 0) await this.kv.delete(key);
    else await this.kv.put(key, JSON.stringify(next));
  }
}
