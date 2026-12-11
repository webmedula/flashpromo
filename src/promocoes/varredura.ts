import type { Contexto } from '../contexto';
import type { Db } from '../db/db';
import { logger } from '../logger';
import { rodarAdesaoAutomatica } from './adesaoAutomatica';
import { criarMlApi, MlApiError, parsePrecoDeVenda, type MlItemAttributes, type PrecoDeVenda } from '../ml/api';
import { conexoesAtivasDeTodos, lerConexao, type ConexaoMl } from '../ml/conexoes';
import {
  anunciosSemPromocao,
  chaveDaPromocao,
  compararComOQueJaParticipa,
  montarLinha,
  normalizarPromocao,
  ordenarLinhas,
  semRelampagoDuplicada,
  type LinhaPromocao,
  type PromocoesResult,
} from './motor';

/**
 * VARREDURA DE PROMOCOES DE UMA CONEXAO (uma conta do ML de um cliente).
 *
 * E o `doScan` do ml-analytics (core/promocoes.ts), com tres diferencas:
 * 1. recebe a conexao: o token, os anuncios e o resultado sao daquele cliente e de mais ninguem;
 * 2. grava o resultado na tabela `varreduras` (com conta_id), nao em arquivo;
 * 3. frete: usa o frete gratis calculado pelo ML em cada preco. O frete medio das vendas dos ultimos
 *    30 dias (usado na MCS quando o anuncio nao tem frete gratis) depende da leitura de pedidos, que
 *    ainda nao veio para ca; nesses anuncios a conta sai sem frete e o campo `estimativa` diz isso.
 */

const num = (v: unknown): number | null => {
  const n = Number(v);
  return v == null || v === '' || !Number.isFinite(n) ? null : n;
};

/** Executa `fn` sobre a lista com no maximo `n` chamadas ao mesmo tempo. */
async function emLotes<T>(lista: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const trabalhadores = Array.from({ length: Math.min(n, lista.length) }, async () => {
    while (i < lista.length) await fn(lista[i++]);
  });
  await Promise.all(trabalhadores);
}

export interface Varredura {
  id: string;
  conexaoId: string;
  status: 'rodando' | 'ok' | 'erro';
  iniciadaEm: string;
  terminadaEm: string | null;
  erro: string | null;
}

const iso = (v: unknown): string => new Date(v as any).toISOString();

function daLinha(r: any): Varredura {
  return { id: r.id, conexaoId: r.conexao_id, status: r.status, iniciadaEm: iso(r.iniciada_em), terminadaEm: r.terminada_em ? iso(r.terminada_em) : null, erro: r.erro ?? null };
}

/** Ultima varredura que deu certo desta conexao deste cliente, com o resultado. */
export async function ultimoResultado(db: Db, contaId: string, conexaoId: string): Promise<{ varredura: Varredura; resultado: PromocoesResult } | null> {
  const r = (
    await db.query(
      `SELECT id, conexao_id, status, iniciada_em, terminada_em, erro, resultado FROM varreduras
        WHERE conta_id = $1 AND conexao_id = $2 AND status = 'ok' ORDER BY iniciada_em DESC LIMIT 1`,
      [contaId, conexaoId],
    )
  ).rows[0];
  if (!r) return null;
  return { varredura: daLinha(r), resultado: typeof r.resultado === 'string' ? JSON.parse(r.resultado) : r.resultado };
}

/** A varredura mais recente (rodando, ok ou erro), para o painel mostrar o andamento. */
export async function ultimaVarredura(db: Db, contaId: string, conexaoId: string): Promise<Varredura | null> {
  const r = (
    await db.query(
      'SELECT id, conexao_id, status, iniciada_em, terminada_em, erro FROM varreduras WHERE conta_id = $1 AND conexao_id = $2 ORDER BY iniciada_em DESC LIMIT 1',
      [contaId, conexaoId],
    )
  ).rows[0];
  return r ? daLinha(r) : null;
}

/** Le tudo no ML e monta o resultado. Nao grava nada. */
export async function lerPromocoesNoMl(ctx: Contexto, conexao: ConexaoMl, opts: { maxAnuncios: number; vistasAnteriores: Record<string, string> }): Promise<PromocoesResult> {
  const ml = criarMlApi(ctx, conexao);
  const ids = await ml.idsDosAnuncios(opts.maxAnuncios);
  const attrs = await ml.anuncios(ids);

  const anteriores = opts.vistasAnteriores;
  const vistas: Record<string, string> = {};
  const agora = new Date(ctx.agora()).toISOString();
  const precoDeVenda = new Map<string, number | null>();

  // A mesma (preco, tipo de anuncio, categoria) se repete muito: busca a tarifa uma vez so.
  const tarifas = new Map<string, Promise<number | null>>();
  const tarifa = (item: MlItemAttributes, preco: number | null): Promise<number | null> => {
    if (preco == null || !item.listing_type_id) return Promise.resolve(null);
    const site = item.id.slice(0, 3);
    const k = `${site}|${preco}|${item.listing_type_id}|${item.category_id ?? ''}`;
    if (!tarifas.has(k)) tarifas.set(k, ml.tarifa(site, preco, item.listing_type_id, item.category_id).catch(() => null));
    return tarifas.get(k)!;
  };
  const fretes = new Map<string, Promise<number | null>>();
  const freteGratis = (item: MlItemAttributes, preco: number | null): Promise<number | null> => {
    if (preco == null || !item.shipping?.free_shipping) return Promise.resolve(null);
    const k = `${item.id}|${preco}`;
    if (!fretes.has(k)) fretes.set(k, ml.freteGratis(item, preco).catch(() => null));
    return fretes.get(k)!;
  };

  const itens: LinhaPromocao[] = [];
  const idsOk = new Set<string>();
  let erros = 0;
  let recusas = 0;
  let avisoDaApi: string | null = null;

  await emLotes(attrs, ctx.config.varreduraParalelas, async (item) => {
    // Se a API recusou os primeiros anuncios por permissao, nao adianta martelar os outros.
    if (recusas >= 3 && itens.length === 0) return;
    let brutos: any[];
    try {
      brutos = await ml.promocoesDoAnuncio(item.id);
    } catch (err: any) {
      erros++;
      // Mantem a data de "vista" das propostas deste anuncio: senao, na proxima varredura que
      // funcionar, elas voltariam como novas e o aviso diario repetiria tudo.
      for (const [k, v] of Object.entries(anteriores)) if (k.startsWith(`${item.id}|`)) vistas[k] = v;
      if (err instanceof MlApiError && (err.status === 401 || err.status === 403)) {
        recusas++;
        avisoDaApi = `O ML recusou a leitura de promocoes (${err.status}: ${err.message}).`;
      }
      return;
    }
    idsOk.add(item.id);
    // Preco de venda de agora e qual promocao o define. Se falhar, segue com o preco cheio.
    const venda: PrecoDeVenda | null = await ml.precoDeVenda(item.id).then(parsePrecoDeVenda).catch(() => null);
    const precoCheio = num(item.price);
    const precoAtual = venda?.preco ?? precoCheio;
    precoDeVenda.set(item.id, precoAtual);
    const tarifaAtual = await tarifa(item, precoAtual);
    const freteAtual = await freteGratis(item, precoAtual);
    for (const raw of brutos) {
      const promo = normalizarPromocao(raw, precoCheio, venda ? { promocaoId: venda.promocaoAtivaId, ofertaId: venda.ofertaAtivaId } : null, venda?.preco ?? null);
      if (promo.situacao === 'encerrada') continue;
      // So o convite generico de "desconto proprio" (sem id nem nome) fica de fora: a tela do ML nao o mostra.
      if (promo.situacao === 'proposta' && promo.tipo === 'PRICE_DISCOUNT' && !promo.promocaoId && !promo.nome) continue;
      const chave = chaveDaPromocao(item.id, promo);
      vistas[chave] = anteriores[chave] ?? agora;
      const tarifaProposta = await tarifa(item, promo.precoProposto);
      const freteProposto = await freteGratis(item, promo.precoProposto);
      const freteDoMl = freteAtual != null && freteProposto != null;
      itens.push({
        ...montarLinha(
          item,
          promo,
          { atual: tarifaAtual, proposta: tarifaProposta },
          freteDoMl ? { media: null, atual: freteAtual, proposta: freteProposto } : null,
          vistas[chave],
          precoAtual,
        ),
        freteConhecido: !item.shipping?.free_shipping || freteDoMl,
      });
    }
  });

  const apiDisponivel = !(recusas > 0 && itens.length === 0);
  const linhasFinais = ordenarLinhas(compararComOQueJaParticipa(semRelampagoDuplicada(itens)));
  return {
    atualizadoEm: agora,
    apiDisponivel,
    avisoDaApi: apiDisponivel ? (erros ? `${erros} anuncio(s) nao responderam; ficaram de fora desta varredura.` : null) : avisoDaApi,
    anunciosAnalisados: attrs.length,
    anunciosComErro: erros,
    truncado: ids.length >= opts.maxAnuncios,
    itens: linhasFinais,
    semPromocao: anunciosSemPromocao(attrs, idsOk, linhasFinais, new Map(), precoDeVenda),
    vistas,
  };
}

/** Varreduras em andamento neste processo, por conexao: um clique repetido nao dispara duas. */
const emAndamento = new Map<string, Promise<Varredura>>();

/** Roda a varredura de uma conexao do cliente e grava o resultado. */
export function varrer(ctx: Contexto, contaId: string, conexaoId: string): Promise<Varredura> {
  const chave = `${contaId}:${conexaoId}`;
  let p = emAndamento.get(chave);
  if (!p) {
    p = executar(ctx, contaId, conexaoId).finally(() => emAndamento.delete(chave));
    emAndamento.set(chave, p);
  }
  return p;
}

async function executar(ctx: Contexto, contaId: string, conexaoId: string): Promise<Varredura> {
  const conexao = await lerConexao(ctx.db, contaId, conexaoId);
  if (!conexao) throw new Error('Conta do Mercado Livre nao encontrada.');
  const limite = Number((await ctx.db.query('SELECT limite_anuncios FROM contas WHERE id = $1', [contaId])).rows[0]?.limite_anuncios ?? 1000);
  const anterior = await ultimoResultado(ctx.db, contaId, conexaoId);
  const id = (
    await ctx.db.query<{ id: string }>("INSERT INTO varreduras (conta_id, conexao_id, status, iniciada_em) VALUES ($1, $2, 'rodando', $3) RETURNING id", [
      contaId,
      conexaoId,
      new Date(ctx.agora()).toISOString(),
    ])
  ).rows[0].id;
  try {
    const resultado = await lerPromocoesNoMl(ctx, conexao, { maxAnuncios: limite, vistasAnteriores: anterior?.resultado.vistas ?? {} });
    await ctx.db.query("UPDATE varreduras SET status = 'ok', terminada_em = $1, resultado = $2 WHERE conta_id = $3 AND id = $4", [
      new Date(ctx.agora()).toISOString(),
      JSON.stringify(resultado),
      contaId,
      id,
    ]);
    // Guarda as 5 ultimas de cada conexao; o historico de verdade (fotos por dia) entra com o acompanhamento.
    await ctx.db.query(
      `DELETE FROM varreduras WHERE conta_id = $1 AND conexao_id = $2 AND id NOT IN (
         SELECT id FROM varreduras WHERE conta_id = $1 AND conexao_id = $2 ORDER BY iniciada_em DESC LIMIT 5)`,
      [contaId, conexaoId],
    );
    logger.info(`[VARREDURA] conta ${contaId}: ${resultado.anunciosAnalisados} anuncio(s), ${resultado.itens.filter((i) => i.situacao === 'proposta').length} proposta(s) abertas.`);
    // Leitura nova: a adesao automatica (se a conta ligou) olha as propostas agora. Falha dela nao derruba a varredura.
    await rodarAdesaoAutomatica(ctx, contaId, conexaoId).catch((err) => logger.warn(`[AUTO] conta ${contaId}: falhou: ${err?.message || err}`));
  } catch (err: any) {
    await ctx.db
      .query("UPDATE varreduras SET status = 'erro', terminada_em = $1, erro = $2 WHERE conta_id = $3 AND id = $4", [
        new Date(ctx.agora()).toISOString(),
        String(err?.message || err).slice(0, 500),
        contaId,
        id,
      ])
      .catch(() => {});
    logger.warn(`[VARREDURA] conta ${contaId}: falhou: ${err?.message || err}`);
  }
  return (await ultimaVarredura(ctx.db, contaId, conexaoId))!;
}

/**
 * Laco simples em segundo plano: de tempos em tempos varre, uma por vez, cada conexao ativa cuja
 * ultima varredura ja passou do intervalo. Serve para o piloto; com dezenas de clientes vira a fila
 * em processo separado, com limite de chamadas por conta (proxima fatia).
 */
export function ligarVarreduraPeriodica(ctx: Contexto): NodeJS.Timeout {
  const intervaloMs = ctx.config.varreduraIntervaloHoras * 3600 * 1000;
  let rodando = false;
  const rodada = async () => {
    if (rodando) return;
    rodando = true;
    try {
      // Varredura que ficou "rodando" porque o processo caiu no meio: marca como erro.
      await ctx.db.query("UPDATE varreduras SET status = 'erro', erro = 'interrompida', terminada_em = now() WHERE status = 'rodando' AND iniciada_em < $1", [
        new Date(ctx.agora() - 2 * 3600 * 1000).toISOString(),
      ]);
      for (const c of await conexoesAtivasDeTodos(ctx.db, ctx.agora())) {
        const ultima = await ultimaVarredura(ctx.db, c.contaId, c.id);
        if (ultima && ctx.agora() - Date.parse(ultima.iniciadaEm) < intervaloMs) continue;
        await varrer(ctx, c.contaId, c.id).catch((err) => logger.warn(`[VARREDURA] conta ${c.contaId}: ${err?.message || err}`));
      }
    } catch (err: any) {
      logger.warn('[VARREDURA] Falha na rodada periodica:', err?.message || err);
    } finally {
      rodando = false;
    }
  };
  const t = setInterval(rodada, 10 * 60 * 1000);
  t.unref();
  setTimeout(rodada, 30 * 1000).unref();
  return t;
}
