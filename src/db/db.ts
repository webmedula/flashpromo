import { Pool, type PoolClient } from 'pg';

export interface Resultado<T> {
  rows: T[];
  rowCount: number;
}

/**
 * O minimo de banco que o sistema usa. Em producao e o Postgres (pg); nos testes, um Postgres em
 * memoria (PGlite) com a mesma interface, para os testes rodarem sem servidor.
 */
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<Resultado<T>>;
  /** Varios comandos de uma vez, sem parametros (migracoes). */
  exec(sql: string): Promise<void>;
  /** Roda `fn` numa transacao: confirma se terminar, desfaz se lancar erro. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  fechar(): Promise<void>;
}

function deCliente(c: PoolClient): Db {
  return {
    async query(sql, params) {
      const r = await c.query(sql, params as any[]);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    },
    async exec(sql) {
      await c.query(sql);
    },
    // Ja dentro de uma transacao: reaproveita.
    tx: (fn) => fn(deCliente(c)),
    async fechar() {},
  };
}

export function abrirPostgres(databaseUrl: string): Db {
  const pool = new Pool({ connectionString: databaseUrl, max: 10 });
  return {
    async query(sql, params) {
      const r = await pool.query(sql, params as any[]);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn(deCliente(c));
        await c.query('COMMIT');
        return r;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    },
    async fechar() {
      await pool.end();
    },
  };
}
