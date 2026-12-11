import { normalizarPromocao, type LinhaPromocao, type PromocaoAtiva } from './motor';

/*
 * ADERIR A UMA PROMOCAO: a parte PURA, trazida do ml-analytics da MCS (src/core/promocoesAdesao.ts,
 * analytics v111) sem mudanca de regra. Monta o pedido que vai para o ML e confere localmente o que da
 * (promocao aberta, preco na faixa, estoque da relampago). Quem le o ML e grava e o adesao.ts.
 */

export class AdesaoBloqueada extends Error {}

/** Tipos que a adesao suporta e o que cada um precisa. */
type Modo = 'oferta_pronta' | 'preco' | 'preco_e_estoque' | 'so_campanha' | 'relampago_coparticipada';
export const MODO_DO_TIPO: Record<string, Modo> = {
  SMART: 'oferta_pronta',
  PRICE_MATCHING: 'oferta_pronta',
  PRICE_MATCHING_MELI_ALL: 'oferta_pronta',
  // SMART_LIGHTNING (relampago co-participada): a doc do ML nao documenta a adesao. O corpo de SMART
  // (promotion_id + offer_id CANDIDATE-...) voltou 400 sem motivo no MLB5332741758 (2026-11-04). Como
  // e relampago, o ML deve exigir o estoque reservado: tenta formatos com stock, um de cada vez, so
  // enquanto o ML responder 400 (recusa = nada foi gravado). Todas as tentativas vao pro historico.
  SMART_LIGHTNING: 'relampago_coparticipada',
  UNHEALTHY_STOCK: 'oferta_pronta',
  DEAL: 'preco',
  DOD: 'preco',
  LIGHTNING: 'preco_e_estoque',
  MARKETPLACE_CAMPAIGN: 'so_campanha',
  // Campanha criada pelo proprio vendedor (ex.: "OUTUBRO 2026"): entra com um preco na faixa.
  SELLER_CAMPAIGN: 'preco',
};


const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pos = (...vs: unknown[]): number | null => {
  for (const v of vs) {
    const n = num(v);
    if (n != null && n > 0) return n;
  }
  return null;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

export interface PromocaoDoAnuncio {
  promocaoId: string | null;
  tipo: string;
  rotulo: string;
  nome: string | null;
  status: string;
  /** como a aba mostra: proposta, ativa, programada... */
  situacao: string;
  ofertaId: string | null;
  precoOferta: number | null;
  precoSugerido: number | null;
  precoMinimo: number | null;
  precoMaximo: number | null;
  precoOriginal: number | null;
  mlPercentual: number | null;
  estoqueMinimo: number | null;
  estoqueMaximo: number | null;
  inicio: string | null;
  fim: string | null;
  /** o sistema sabe aderir a este tipo? */
  suportada: boolean;
  /** a promocao ainda aceita adesao? (candidata, ou oferta pronta do ML ainda nao aceita) */
  aberta: boolean;
}

/**
 * Le uma promocao crua do ML para a adesao. `aberta` usa a MESMA regra da aba Promocoes
 * (situacaoDaPromocao): so o que a aba mostra como "nova proposta" pode ser aderido. Isso evita
 * oferecer de novo a oferta que ja esta ATIVA (SMART "started" que define o preco) ou a PROGRAMADA.
 * `precoSugerido` e o preco que a aba propoe (candidata de campanha nao passa do preco de hoje).
 */
export function lerPromocao(raw: any, ativa: PromocaoAtiva | null = null, precoCheio: number | null = null, precoHoje: number | null = null): PromocaoDoAnuncio {
  const n = normalizarPromocao(raw, precoCheio, ativa, precoHoje);
  const modo = MODO_DO_TIPO[n.tipo];
  return {
    promocaoId: n.promocaoId,
    tipo: n.tipo,
    rotulo: n.rotulo,
    nome: n.nome,
    status: n.status.toLowerCase(),
    situacao: n.situacao,
    ofertaId: n.ofertaId,
    precoOferta: pos(raw?.price),
    precoSugerido: n.situacao === 'proposta' ? n.precoProposto : pos(raw?.suggested_discounted_price),
    precoMinimo: n.precoMinimo,
    precoMaximo: n.precoMaximo,
    precoOriginal: n.precoOriginal,
    mlPercentual: n.mlPercentual,
    estoqueMinimo: num(raw?.stock?.min),
    estoqueMaximo: num(raw?.stock?.max),
    inicio: n.inicio,
    fim: n.fim,
    suportada: !!modo,
    aberta: n.situacao === 'proposta',
  };
}

export interface PedidoDeAdesao {
  corpo: Record<string, unknown>;
  /** formatos alternativos, tentados em ordem so se o ML recusar o anterior com 400 */
  alternativas?: Record<string, unknown>[];
  precoFinal: number | null;
}

/**
 * Monta o corpo do POST /seller-promotions/items/{id}. Funcao PURA.
 * - oferta pronta do ML (SMART, PRICE_MATCHING...): aceita a oferta que o ML ja calculou (offer_id).
 * - campanha/oferta do dia: precisa de um preco dentro da faixa.
 * - relampago: preco e quantidade reservada para a oferta.
 */
export function montarPedido(p: PromocaoDoAnuncio, escolha: { preco?: number | null; estoque?: number | null }): PedidoDeAdesao {
  const modo = MODO_DO_TIPO[p.tipo];
  if (!modo) throw new AdesaoBloqueada(`O sistema ainda nao sabe aderir a "${p.rotulo}". Use a tela de promocoes do ML.`);
  if (!p.aberta) throw new AdesaoBloqueada(`Esta promocao nao esta aberta para adesao (status "${p.status}"). A aba mostra como ${p.situacao.toUpperCase()}: voce ja participa.`);

  const base: Record<string, unknown> = { promotion_type: p.tipo };
  if (p.promocaoId) base.promotion_id = p.promocaoId;

  if (modo === 'oferta_pronta') {
    if (!p.ofertaId) throw new AdesaoBloqueada('O ML nao informou o id da oferta (ref_id/offer_id) para aceitar.');
    return { corpo: { ...base, offer_id: p.ofertaId }, precoFinal: p.precoOferta };
  }
  if (modo === 'so_campanha') return { corpo: base, precoFinal: p.precoOferta ?? p.precoSugerido };

  if (modo === 'relampago_coparticipada') {
    const estoque = num(escolha.estoque) ?? p.estoqueMinimo ?? 1;
    if (p.estoqueMinimo != null && estoque < p.estoqueMinimo) throw new AdesaoBloqueada(`A relampago exige ao menos ${p.estoqueMinimo} unidade(s).`);
    if (p.estoqueMaximo != null && estoque > p.estoqueMaximo) throw new AdesaoBloqueada(`A relampago aceita no maximo ${p.estoqueMaximo} unidade(s).`);
    const stock = Math.trunc(estoque);
    const comOferta = p.ofertaId ? { offer_id: p.ofertaId } : {};
    return {
      corpo: { ...base, ...comOferta, stock },
      alternativas: [
        { ...base, stock },
        ...(p.precoOferta ? [{ ...base, deal_price: p.precoOferta, stock }] : []),
        ...(p.precoOferta ? [{ ...base, ...comOferta, deal_price: p.precoOferta, stock }] : []),
      ],
      precoFinal: p.precoOferta,
    };
  }

  const preco = num(escolha.preco) ?? p.precoSugerido ?? p.precoMaximo;
  if (preco == null || preco <= 0) throw new AdesaoBloqueada('Informe o preco da oferta.');
  if (p.precoMinimo != null && preco < p.precoMinimo) throw new AdesaoBloqueada(`O ML aceita no minimo R$ ${p.precoMinimo.toFixed(2)} nesta promocao.`);
  if (p.precoMaximo != null && preco > p.precoMaximo) throw new AdesaoBloqueada(`O ML aceita no maximo R$ ${p.precoMaximo.toFixed(2)} nesta promocao.`);
  const corpo: Record<string, unknown> = { ...base, deal_price: r2(preco) };

  if (modo === 'preco_e_estoque') {
    const estoque = num(escolha.estoque) ?? p.estoqueMinimo;
    if (estoque == null || estoque <= 0) throw new AdesaoBloqueada('Informe quantas unidades reservar para a relampago.');
    if (p.estoqueMinimo != null && estoque < p.estoqueMinimo) throw new AdesaoBloqueada(`A relampago exige ao menos ${p.estoqueMinimo} unidade(s).`);
    if (p.estoqueMaximo != null && estoque > p.estoqueMaximo) throw new AdesaoBloqueada(`A relampago aceita no maximo ${p.estoqueMaximo} unidade(s).`);
    corpo.stock = Math.trunc(estoque);
  }
  return { corpo, precoFinal: r2(preco) };
}

/** v85: o que a aba mostrava para esta promocao na hora da adesao. */
export interface ContaDaAdesao {
  precoAntes: number | null;
  voceRecebeAntes: number | null;
  voceRecebe: number | null;
  /** voceRecebe - voceRecebeAntes. null quando o preco aderido nao e o que a aba calculou. */
  diferencaPorVenda: number | null;
  inicio: string | null;
  fim: string | null;
}

/**
 * v85: acha na varredura a linha da promocao e devolve a conta dela. PURA.
 * Se o preco aderido for diferente do proposto (preco digitado a mao), o "a mais por venda" da aba
 * nao vale para ele: fica null, mas o preco e o "recebia antes" continuam.
 */
export function contaDoCache(
  linhas: LinhaPromocao[],
  itemId: string,
  promo: Pick<PromocaoDoAnuncio, 'tipo' | 'promocaoId' | 'inicio' | 'fim'>,
  precoFinal: number | null,
): ContaDaAdesao {
  const doAnuncio = linhas.filter((l) => l.itemId === itemId && l.tipo === promo.tipo);
  const l = (promo.promocaoId ? doAnuncio.find((x) => x.promocaoId === promo.promocaoId) : null) ?? (doAnuncio.length === 1 ? doAnuncio[0] : null);
  if (!l) return { precoAntes: null, voceRecebeAntes: null, voceRecebe: null, diferencaPorVenda: null, inicio: promo.inicio, fim: promo.fim };
  const mesmoPreco = precoFinal == null || l.precoProposto == null || Math.abs(precoFinal - l.precoProposto) < 0.015;
  return {
    precoAntes: l.precoAtual ?? null,
    voceRecebeAntes: l.voceRecebeHoje ?? null,
    voceRecebe: mesmoPreco ? l.voceRecebe ?? null : null,
    diferencaPorVenda: mesmoPreco ? l.diferencaPorVenda ?? null : null,
    inicio: promo.inicio ?? l.inicio ?? null,
    fim: promo.fim ?? l.fim ?? null,
  };
}

/** Escolhe a promocao pedida na lista fresca do ML: pelo id, ou pelo tipo quando nao ha id. */
export function acharPromocao(lista: PromocaoDoAnuncio[], promocaoId?: string | null, tipo?: string | null): PromocaoDoAnuncio | null {
  if (promocaoId) return lista.find((p) => p.promocaoId === promocaoId) ?? null;
  const t = String(tipo || '').toUpperCase();
  const doTipo = lista.filter((p) => p.tipo === t);
  return doTipo.length === 1 ? doTipo[0] : null;
}
