/**
 * Minimal in-memory KVNamespace: enough of the surface for the store and the
 * poll loop, including the metadata that `list()` returns. Keeps the suite
 * offline and fast — `wrangler dev` covers the real binding. §11
 */
export class MemoryKV {
  readonly data = new Map<string, { value: string; metadata: unknown }>();

  async get(key: string, type?: "text" | "json"): Promise<unknown> {
    const entry = this.data.get(key);
    if (!entry) return null;
    return type === "json" ? JSON.parse(entry.value) : entry.value;
  }

  async put(key: string, value: string, options?: { metadata?: unknown }): Promise<void> {
    this.data.set(key, { value, metadata: options?.metadata ?? null });
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(options?: { prefix?: string; cursor?: string; limit?: number }) {
    const prefix = options?.prefix ?? "";
    const all = [...this.data.entries()]
      .filter(([name]) => name.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({ name, metadata: entry.metadata }));

    // Paginate so the store's cursor loop is actually exercised.
    const limit = options?.limit ?? 2;
    const start = options?.cursor ? Number(options.cursor) : 0;
    const page = all.slice(start, start + limit);
    const next = start + limit;
    return {
      keys: page,
      list_complete: next >= all.length,
      cursor: String(next),
    };
  }

  asNamespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}
