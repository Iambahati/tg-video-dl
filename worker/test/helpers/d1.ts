// A small stand-in for D1 and R2 in unit tests: Node's built-in SQLite with the real migrations.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const migrations = join(import.meta.dirname, '..', '..', 'migrations');

export function fakeD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(migrations).sort()) db.exec(readFileSync(join(migrations, f), 'utf8'));
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...p: unknown[]) {
        params = p.map((v) => (typeof v === 'boolean' ? Number(v) : v === undefined ? null : v));
        return stmt;
      },
      async run() {
        if (/\breturning\b/i.test(sql)) {
          const rows = db.prepare(sql).all(...(params as never[]));
          return { results: rows, meta: { changes: rows.length } };
        }
        const r = db.prepare(sql).run(...(params as never[]));
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      async first(col?: string) {
        const row = db.prepare(sql).all(...(params as never[]))[0] as Record<string, unknown> | undefined;
        if (!row) return null;
        return col ? row[col] : { ...row };
      },
      async all() {
        return { results: db.prepare(sql).all(...(params as never[])).map((r) => ({ ...(r as object) })) };
      },
    };
    return stmt;
  };
  return { prepare } as unknown as D1Database;
}

export function fakeR2() {
  const objects = new Map<string, number>();
  const bucket = {
    objects,
    async head(key: string) {
      return objects.has(key) ? { key, size: objects.get(key) } : null;
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
  return bucket;
}

/** Records Telegram calls made with fetch, and answers each one with ok. */
export function fakeTelegram() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const real = globalThis.fetch;
  let id = 100;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = String(input).split('/').pop() || '';
    calls.push({ method, params: JSON.parse(String(init?.body || '{}')) });
    return Response.json({ ok: true, result: { message_id: id++, chat: { id: 1, type: 'private' } } });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}
