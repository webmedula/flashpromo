import type { Config } from './config';
import type { Db } from './db/db';
import type { Cofre } from './seguranca/cripto';

/**
 * Tudo de que as partes do sistema dependem do "lado de fora": banco, configuracao, rede e relogio.
 * Passado por parametro (e nao importado como global) para os testes trocarem o banco por um em
 * memoria e o Mercado Livre por um de mentira.
 */
export interface Contexto {
  config: Config;
  db: Db;
  cofre: Cofre;
  fetch: typeof fetch;
  /** Envia um e-mail. Ausente = envio desligado (sem SMTP configurado). */
  enviarEmail?: (m: { para: string[]; assunto: string; texto: string; html: string }) => Promise<void>;
  agora: () => number;
}
