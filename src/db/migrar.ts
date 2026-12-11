import type { Db } from './db';
import { MIGRACOES } from './migracoes';

/** Aplica as migracoes que faltam, cada uma na sua transacao. Devolve os ids aplicados agora. */
export async function migrar(db: Db): Promise<string[]> {
  await db.exec('CREATE TABLE IF NOT EXISTS migracoes (id text PRIMARY KEY, aplicada_em timestamptz NOT NULL DEFAULT now())');
  const feitas = new Set((await db.query<{ id: string }>('SELECT id FROM migracoes')).rows.map((r) => r.id));
  const aplicadas: string[] = [];
  for (const m of MIGRACOES) {
    if (feitas.has(m.id)) continue;
    await db.tx(async (t) => {
      await t.exec(m.sql);
      await t.query('INSERT INTO migracoes (id) VALUES ($1)', [m.id]);
    });
    aplicadas.push(m.id);
  }
  return aplicadas;
}
