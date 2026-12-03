import { createClient, type Client, type InValue, type ResultSet } from '@libsql/client/web';

function normalizeTursoUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/^libsql:\/\//i, 'https://');
}

function normalizeArg(v: unknown): InValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint') return v;
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return String(v);
}

function toPlainRows<T = Record<string, unknown>>(rs: ResultSet): T[] {
  const cols = rs.columns;
  return rs.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < cols.length; i++) {
      const val = row[i];
      obj[cols[i]] = typeof val === 'bigint' ? Number(val) : val;
    }
    return obj as T;
  });
}

function toD1Result<T = Record<string, unknown>>(rs: ResultSet): D1Result<T> {
  const results = toPlainRows<T>(rs);
  return {
    results,
    success: true,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: results.length,
      rows_written: rs.rowsAffected ?? 0,
      last_row_id: rs.lastInsertRowid !== undefined ? Number(rs.lastInsertRowid) : 0,
      changed_db: (rs.rowsAffected ?? 0) > 0,
      changes: rs.rowsAffected ?? 0,
    },
  };
}

class TursoPreparedStatement {
  public readonly sql: string;
  public readonly args: InValue[];
  private readonly client: Client;

  constructor(client: Client, sql: string, args: InValue[] = []) {
    this.client = client;
    this.sql = sql;
    this.args = args;
  }

  bind(...values: unknown[]): TursoPreparedStatement {
    return new TursoPreparedStatement(this.client, this.sql, values.map(normalizeArg));
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const rs = await this.client.execute({ sql: this.sql, args: this.args });
    if (!rs.rows || rs.rows.length === 0) return null;
    const rows = toPlainRows<Record<string, unknown>>(rs);
    if (colName) {
      return (rows[0][colName] as T) ?? null;
    }
    return rows[0] as unknown as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rs = await this.client.execute({ sql: this.sql, args: this.args });
    return toD1Result<T>(rs);
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rs = await this.client.execute({ sql: this.sql, args: this.args });
    return toD1Result<T>(rs);
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const rs = await this.client.execute({ sql: this.sql, args: this.args });
    return rs.rows.map((r) =>
      Array.from(r).map((v) => (typeof v === 'bigint' ? Number(v) : v)),
    ) as unknown as T[];
  }
}

const cachedClients = new Map<string, D1Database>();

/**
 * Envuelve un cliente HTTP de Turso (`@libsql/client/web`) con la misma interfaz `D1Database`
 * que consumen los 14 servicios del backend, permitiendo migrar sin reescribir consultas SQL.
 */
export function getTursoAsD1(url: string, authToken: string): D1Database {
  const httpUrl = normalizeTursoUrl(url);
  const cacheKey = `${httpUrl}::${authToken.slice(-8)}`;
  const existing = cachedClients.get(cacheKey);
  if (existing) return existing;

  const client = createClient({
    url: httpUrl,
    authToken: authToken.trim(),
  });

  const adapter = {
    prepare(query: string) {
      return new TursoPreparedStatement(client, query);
    },
    async batch<T = unknown>(statements: TursoPreparedStatement[]): Promise<D1Result<T>[]> {
      if (statements.length === 0) return [];
      const resList = await client.batch(
        statements.map((s) => ({ sql: s.sql, args: s.args })),
        'write',
      );
      return resList.map((rs) => toD1Result<T>(rs));
    },
    async exec(query: string): Promise<D1ExecResult> {
      const started = Date.now();
      await client.executeMultiple(query);
      return { count: 1, duration: Date.now() - started };
    },
    withSession() {
      return adapter;
    },
  } as unknown as D1Database;

  cachedClients.set(cacheKey, adapter);
  return adapter;
}
