// Minimal Durable Object context backed by node:sqlite, for engine tests in Node.
import { DatabaseSync } from "node:sqlite";

export function fakeCtx() {
  const db = new DatabaseSync(":memory:"), kv = new Map();
  return { db, kv, blockConcurrencyWhile: fn => fn(), storage: {
    get: async k => structuredClone(kv.get(k)), put: async (k, v) => { kv.set(k, structuredClone(v)); },
    sql: { exec(sql, ...params) {
      const st = db.prepare(sql);
      if (/^\s*SELECT/i.test(sql)) { const rows = st.all(...params); return { toArray: () => rows, rowsWritten: 0 }; }
      return { toArray: () => [], rowsWritten: Number(st.run(...params).changes) };
    } } } };
}
export const namespace = object => ({ idFromName: n => n, get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }) });
