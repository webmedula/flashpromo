import { lerConfig } from './config';
import type { Contexto } from './contexto';
import { definirPlano } from './contas/contas';
import { abrirPostgres } from './db/db';
import { migrar } from './db/migrar';
import { PLANOS } from './planos';
import { criarCofre } from './seguranca/cripto';

/**
 * Define o plano de um cliente, enquanto a cobranca automatica nao existe:
 *   npm run plano -- cliente@loja.com profissional 30    (vale 30 dias a partir de agora)
 *   npm run plano -- cliente@loja.com piloto             (sem vencimento)
 * Em producao: docker compose -f docker-compose.prod.yml exec app node dist/planoCli.js <email> <plano> [dias]
 */
async function main(): Promise<void> {
  const [email, plano, dias] = process.argv.slice(2);
  if (!email || !plano) {
    console.log(`Uso: plano <email> <${Object.keys(PLANOS).join('|')}> [dias]`);
    process.exit(1);
  }
  const config = lerConfig();
  const db = abrirPostgres(config.databaseUrl);
  try {
    await migrar(db);
    const ctx: Contexto = { config, db, cofre: criarCofre(config.tokenEncKey), fetch, agora: () => Date.now() };
    const r = await definirPlano(ctx, email, plano, dias ? Number(dias) : null);
    console.log(`Conta ${r.contaId}: plano ${plano}${r.assinaturaAte ? `, vale ate ${r.assinaturaAte}` : ', sem vencimento'}.`);
  } finally {
    await db.fechar();
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
