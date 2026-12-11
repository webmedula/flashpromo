import { lerConfig } from '../config';
import { abrirPostgres } from './db';
import { migrar } from './migrar';

async function main(): Promise<void> {
  const config = lerConfig();
  if (!config.databaseUrl) throw new Error('DATABASE_URL nao configurada.');
  const db = abrirPostgres(config.databaseUrl);
  try {
    const feitas = await migrar(db);
    console.log(feitas.length ? `Migracoes aplicadas: ${feitas.join(', ')}` : 'Banco ja estava em dia.');
  } finally {
    await db.fechar();
  }
}

main().catch((err) => {
  console.error('Falha ao migrar:', err);
  process.exit(1);
});
