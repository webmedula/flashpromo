import { faltasDaConfig, lerConfig } from './config';
import type { Contexto } from './contexto';
import { limparVencidos } from './contas/contas';
import { abrirPostgres } from './db/db';
import { migrar } from './db/migrar';
import { logger } from './logger';
import { criarEnvioDeEmail, ligarEmailDiario } from './promocoes/emailDiario';
import { ligarVarreduraPeriodica } from './promocoes/varredura';
import { criarCofre } from './seguranca/cripto';
import { buildServer } from './server';

async function main(): Promise<void> {
  const config = lerConfig();
  // Sem o app do ML o servico sobe (com aviso abaixo): da para publicar antes de ter ML_CLIENT_ID/SECRET.
  const faltas = faltasDaConfig(config).filter((f) => f === 'DATABASE_URL' || f === 'TOKEN_ENC_KEY');
  if (faltas.length) throw new Error(`Configuracao incompleta: defina ${faltas.join(', ')} (veja .env.example).`);

  const db = abrirPostgres(config.databaseUrl);
  const feitas = await migrar(db);
  if (feitas.length) logger.info(`[BANCO] Migracoes aplicadas: ${feitas.join(', ')}`);

  const ctx: Contexto = { config, db, cofre: criarCofre(config.tokenEncKey), fetch: (...a) => fetch(...a), agora: () => Date.now(), enviarEmail: criarEnvioDeEmail(config) };
  const app = buildServer(ctx);
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info(`${config.appVersion} rodando em ${config.baseUrl}`);
  if (!config.mlClientId) logger.warn('[ML] ML_CLIENT_ID vazio: o cadastro funciona, mas ninguem consegue conectar o Mercado Livre.');

  ligarVarreduraPeriodica(ctx);
  ligarEmailDiario(ctx);
  setInterval(() => limparVencidos(ctx).catch(() => {}), 6 * 3600 * 1000).unref();

  const encerrar = async () => {
    await app.close().catch(() => {});
    await db.fechar().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', encerrar);
  process.on('SIGINT', encerrar);
}

main().catch((err) => {
  logger.error('Falha ao iniciar:', err?.message || err);
  process.exit(1);
});
