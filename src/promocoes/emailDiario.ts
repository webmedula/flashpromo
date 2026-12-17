import nodemailer from 'nodemailer';
import type { Config } from '../config';
import type { Contexto } from '../contexto';
import { ErroDeUso, type Sessao } from '../contas/contas';
import { logger } from '../logger';
import { listarConexoes } from '../ml/conexoes';
import { planoDe } from '../planos';
import { comLucro, lerCustos } from './custos';
import type { LinhaPromocao } from './motor';
import { diaEHoraDeBrasilia, montarEmail, montarResumo, type AutoDoDia, type EmailPronto } from './resumoDiario';
import { registrosAuto } from './adesaoAutomatica';
import { ultimoResultado } from './varredura';

/** Envio por SMTP. Devolve undefined sem SMTP_URL/EMAIL_REMETENTE: o resto do sistema funciona sem e-mail. */
export function criarEnvioDeEmail(config: Config): Contexto['enviarEmail'] {
  if (!config.smtpUrl || !config.emailRemetente) return undefined;
  const transporte = nodemailer.createTransport(config.smtpUrl);
  return async (m) => {
    await transporte.sendMail({ from: config.emailRemetente, to: m.para, subject: m.assunto, text: m.texto, html: m.html });
  };
}

/** O e-mail de hoje de UMA conta (todas as conexoes dela juntas). null = nada para dizer. */
export async function emailDaConta(ctx: Contexto, conta: { id: string; nome: string; plano: string; impostoPct: number | null }): Promise<EmailPronto | null> {
  const itens: LinhaPromocao[] = [];
  let semPromocao = 0;
  for (const c of await listarConexoes(ctx.db, conta.id)) {
    const u = await ultimoResultado(ctx.db, conta.id, c.id);
    // Leitura velha (mais de 2 dias) nao entra: avisaria de promocao que pode nem existir mais.
    if (!u || !u.resultado.apiDisponivel || ctx.agora() - Date.parse(u.resultado.atualizadoEm) > 2 * 86400000) continue;
    itens.push(...u.resultado.itens);
    semPromocao += u.resultado.semPromocao?.length ?? 0;
  }
  const automaticas = planoDe(conta.plano).aderirAutomatico ? await autoDoDia(ctx, conta.id) : undefined;
  if (!itens.length && !automaticas) return null;
  const comLucroLiberado = planoDe(conta.plano).lucro;
  const linhas = comLucroLiberado ? comLucro(itens, await lerCustos(ctx.db, conta.id), conta.impostoPct) : itens;
  const resumo = montarResumo({ itens: linhas, semPromocao: Array.from({ length: semPromocao }) as any }, ctx.agora(), { automaticas });
  return montarEmail(resumo, { nomeDoProduto: ctx.config.nomeDoProduto, nomeDaLoja: conta.nome, painelUrl: ctx.config.baseUrl });
}

/** O que a adesao automatica fez nas ultimas 24h. undefined = nada. */
async function autoDoDia(ctx: Contexto, contaId: string): Promise<AutoDoDia | undefined> {
  const regs = await registrosAuto(ctx.db, contaId, { desde: new Date(ctx.agora() - 86400000).toISOString(), resultados: ['aderida', 'simulada', 'recusada'], limite: 500 });
  if (!regs.length) return undefined;
  const curto = (r: (typeof regs)[number]) => ({ itemId: r.itemId, titulo: r.titulo, nome: r.nome, precoFinal: r.precoFinal, lucro: r.lucro });
  return {
    aderidas: regs.filter((r) => r.resultado === 'aderida').map(curto),
    simuladas: regs.filter((r) => r.resultado === 'simulada').map(curto),
    recusadas: regs.filter((r) => r.resultado === 'recusada').length,
  };
}

/**
 * Uma rodada: para cada conta com o e-mail ligado, assinatura em dia e que ainda nao foi tratada hoje,
 * monta e envia o resumo. Marca o dia ANTES de enviar: se o envio falhar, a conta fica sem o e-mail de
 * hoje, o que e melhor do que receber o mesmo e-mail a cada tentativa.
 */
export async function rodarEmailDiario(ctx: Contexto): Promise<{ enviados: number; semNovidade: number; falhas: number }> {
  const saida = { enviados: 0, semNovidade: 0, falhas: 0 };
  if (!ctx.enviarEmail) return saida;
  const { dia, hora } = diaEHoraDeBrasilia(ctx.agora());
  if (hora < ctx.config.emailDiarioHora) return saida;
  const contas = (
    await ctx.db.query(
      `SELECT id, nome, plano, imposto_pct FROM contas
        WHERE email_diario AND (email_diario_dia IS NULL OR email_diario_dia <> $1) AND (assinatura_ate IS NULL OR assinatura_ate > $2)`,
      [dia, new Date(ctx.agora()).toISOString()],
    )
  ).rows;
  for (const c of contas) {
    // So segue quem conseguir marcar o dia: dois processos rodando juntos nao mandam o mesmo e-mail duas vezes.
    const marcou = await ctx.db.query('UPDATE contas SET email_diario_dia = $1 WHERE id = $2 AND (email_diario_dia IS NULL OR email_diario_dia <> $1)', [dia, c.id]);
    if (!marcou.rowCount) continue;
    try {
      const email = await emailDaConta(ctx, { id: c.id, nome: c.nome, plano: c.plano, impostoPct: c.imposto_pct == null ? null : Number(c.imposto_pct) });
      if (!email) {
        saida.semNovidade++;
        continue;
      }
      const para = (await ctx.db.query<{ email: string }>('SELECT email FROM usuarios WHERE conta_id = $1', [c.id])).rows.map((u) => u.email);
      if (!para.length) continue;
      await ctx.enviarEmail({ para, ...email });
      saida.enviados++;
    } catch (err: any) {
      saida.falhas++;
      logger.warn(`[EMAIL] conta ${c.id}: falha no resumo diario: ${err?.message || err}`);
    }
  }
  if (saida.enviados || saida.falhas) logger.info(`[EMAIL] Resumo diario: ${saida.enviados} enviado(s), ${saida.semNovidade} sem novidade, ${saida.falhas} falha(s).`);
  return saida;
}

export function ligarEmailDiario(ctx: Contexto): void {
  if (!ctx.enviarEmail) {
    logger.warn('[EMAIL] SMTP_URL ou EMAIL_REMETENTE vazio: o e-mail diario esta desligado.');
    return;
  }
  setInterval(() => rodarEmailDiario(ctx).catch((err) => logger.warn('[EMAIL] Falha na rodada:', err?.message || err)), 15 * 60 * 1000).unref();
}

/** Manda agora, para quem esta logado, o e-mail de hoje da conta dele (para ver como chega). */
export async function enviarTeste(ctx: Contexto, sessao: Sessao): Promise<{ enviado: boolean; motivo?: string }> {
  if (!ctx.enviarEmail) throw new ErroDeUso(503, 'O envio de e-mail ainda nao foi configurado neste servidor.');
  const email = await emailDaConta(ctx, { id: sessao.conta.id, nome: sessao.conta.nome, plano: sessao.plano.plano.id, impostoPct: sessao.conta.impostoPct });
  if (!email) return { enviado: false, motivo: 'Hoje nao ha novidade para avisar: nenhum e-mail seria enviado.' };
  await ctx.enviarEmail({ para: [sessao.usuario.email], ...email });
  return { enviado: true };
}
