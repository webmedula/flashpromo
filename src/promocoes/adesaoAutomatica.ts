import type { Contexto } from '../contexto';
import type { Db } from '../db/db';
import { ErroDeUso, exigirRecurso, registrarAuditoria, type Sessao } from '../contas/contas';
import { logger } from '../logger';
import { criarMlApi, MlApiError } from '../ml/api';
import { lerConexao, type ConexaoMl } from '../ml/conexoes';
import { lucroDaVenda, planoDe, situacaoDoPlano } from '../planos';
import { enviarAdesao, prepararAdesao } from './adesao';
import { AdesaoBloqueada, contaDoCache, MODO_DO_TIPO } from './adesaoMotor';
import { comLucro, lerCustos, lerValor, type LucroDaPromocao } from './custos';
import { ROTULO_DO_TIPO, type LinhaPromocao } from './motor';
import { diaEHoraDeBrasilia } from './resumoDiario';
import { ultimoResultado } from './varredura';

/**
 * ADESAO AUTOMATICA: o sistema entra sozinho nas promocoes que passam nas regras do vendedor.
 *
 * Roda logo depois de cada varredura que deu certo (a periodica e a do botao "Atualizar agora").
 * As travas, todas obrigatorias e nesta ordem:
 * 1. o plano libera (Escala ou piloto) e a assinatura esta em dia;
 * 2. o dono escolheu o modo. "simulacao" so registra o que faria. "ligado" adere de verdade e exige
 *    o "aderir pelo painel" ligado (o mesmo aceite de que aderir muda o preco no ML) + um aceite proprio;
 * 3. NUNCA entra sem custo cadastrado, sem imposto informado, com frete desconhecido ou com prejuizo:
 *    o lucro por venda (recebe - custo - imposto) tem de ser >= 0 e >= o lucro minimo da regra;
 * 4. margem minima, desconto maximo, tipos de promocao e lista de anuncios (so estes / nunca estes);
 * 5. limite por dia (dia de Brasilia), contando as tentativas enviadas ao ML;
 * 6. por anuncio, so a MELHOR proposta (mais lucro por venda): o ML aplica o menor preco entre as
 *    promocoes, entao entrar numa pior no mesmo periodo so baixaria o que o vendedor recebe. Uma pior
 *    so entra se o periodo dela nao se encontra com o da melhor (ex.: oferta do dia em outra data);
 * 7. antes de enviar, le tudo de novo no ML (como a simulacao do painel). Se o preco que o ML vai aplicar
 *    e outro, refaz tarifa, frete e lucro nesse preco e reaplica as regras;
 * 8. mesma promocao do mesmo anuncio nao e tentada de novo por 7 dias (recusa do ML nao vira martelo);
 * 9. "Pausar tudo" vale na hora: o modo e relido antes de cada envio.
 * Tudo fica em `adesao_auto_registros` (e cada envio tambem em `adesoes`, com origem "automatica").
 */

export type ModoAuto = 'desligado' | 'simulacao' | 'ligado';

export interface RegrasAuto {
  modo: ModoAuto;
  /** lucro minimo por venda, em reais, ja descontados custo e imposto (0 = so nao pode dar prejuizo) */
  lucroMinimo: number;
  /** margem minima: lucro / preco na promocao, em %. null = sem exigencia */
  margemMinima: number | null;
  /** desconto maximo sobre o preco cheio, em %. null = sem limite */
  descontoMaximo: number | null;
  /** tipos de promocao em que pode entrar */
  tipos: string[];
  /** so estes anuncios (vazio = todos) */
  anunciosIncluidos: string[];
  /** nunca estes anuncios */
  anunciosExcluidos: string[];
  limiteDiario: number;
  ligadaEm: string | null;
}

/** Tipos que a adesao automatica aceita. Relampago fica de fora do padrao: reserva estoque e dura poucas horas. */
export const TIPOS_AUTO = Object.keys(MODO_DO_TIPO);
export const TIPOS_PADRAO = ['SMART', 'PRICE_MATCHING', 'PRICE_MATCHING_MELI_ALL', 'MARKETPLACE_CAMPAIGN', 'DEAL', 'DOD', 'SELLER_CAMPAIGN'];

export const REGRAS_PADRAO: RegrasAuto = {
  modo: 'desligado',
  lucroMinimo: 0,
  margemMinima: null,
  descontoMaximo: null,
  tipos: TIPOS_PADRAO,
  anunciosIncluidos: [],
  anunciosExcluidos: [],
  limiteDiario: 10,
  ligadaEm: null,
};

const DIAS_SEM_REPETIR = 7;
const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

export async function lerRegras(db: Db, contaId: string): Promise<RegrasAuto> {
  const r = (await db.query('SELECT * FROM regras_adesao_auto WHERE conta_id = $1', [contaId])).rows[0];
  if (!r) return { ...REGRAS_PADRAO };
  return {
    modo: r.modo,
    lucroMinimo: Number(r.lucro_minimo),
    margemMinima: r.margem_minima == null ? null : Number(r.margem_minima),
    descontoMaximo: r.desconto_maximo == null ? null : Number(r.desconto_maximo),
    tipos: json(r.tipos) ?? [],
    anunciosIncluidos: json(r.anuncios_incluidos) ?? [],
    anunciosExcluidos: json(r.anuncios_excluidos) ?? [],
    limiteDiario: Number(r.limite_diario),
    ligadaEm: r.ligada_em ? new Date(r.ligada_em).toISOString() : null,
  };
}

/** Lista de anuncios digitada ou colada (MLB123, MLB-123, separados por linha, virgula ou espaco). */
function lerListaDeAnuncios(v: unknown, campo: string): string[] {
  const partes = Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[\s,;]+/);
  const ids = new Set<string>();
  for (const p of partes) {
    const id = p.trim().toUpperCase().replace(/-/g, '');
    if (!id) continue;
    if (!/^[A-Z]{3}\d+$/.test(id)) throw new ErroDeUso(400, `${campo}: "${p.trim().slice(0, 30)}" nao e um codigo de anuncio (MLB...).`);
    ids.add(id);
  }
  if (ids.size > 5000) throw new ErroDeUso(400, `${campo}: no maximo 5.000 anuncios.`);
  return [...ids];
}

/** Confere e normaliza as regras vindas do painel. PURA. Lanca ErroDeUso com a mensagem para o cliente. */
export function validarRegras(e: any, atual: RegrasAuto = REGRAS_PADRAO): Omit<RegrasAuto, 'ligadaEm'> {
  const modo = e?.modo ?? atual.modo;
  if (!['desligado', 'simulacao', 'ligado'].includes(modo)) throw new ErroDeUso(400, 'Modo invalido: use desligado, simulacao ou ligado.');
  const lucroMinimo = e?.lucroMinimo === undefined ? atual.lucroMinimo : lerValor(e.lucroMinimo);
  if (lucroMinimo === undefined) throw new ErroDeUso(400, 'Lucro minimo: informe um valor em reais (0 ou mais).');
  const pct = (v: unknown, nome: string, min: number, max: number): number | null => {
    const n = lerValor(v);
    if (n === undefined || (n != null && (n < min || n > max))) throw new ErroDeUso(400, `${nome}: informe um % de ${min} a ${Math.floor(max)}, ou deixe vazio.`);
    return n;
  };
  const margemMinima = e?.margemMinima === undefined ? atual.margemMinima : pct(e.margemMinima, 'Margem minima', 0, 99.99);
  const descontoMaximo = e?.descontoMaximo === undefined ? atual.descontoMaximo : pct(e.descontoMaximo, 'Desconto maximo', 1, 100);
  const tipos: string[] = e?.tipos === undefined ? atual.tipos : Array.isArray(e.tipos) ? [...new Set(e.tipos.map((t: unknown) => String(t).toUpperCase()))] as string[] : [];
  const desconhecido = tipos.find((t) => !TIPOS_AUTO.includes(t));
  if (desconhecido) throw new ErroDeUso(400, `Tipo de promocao que o sistema nao sabe aderir: ${desconhecido.slice(0, 40)}.`);
  if (modo !== 'desligado' && !tipos.length) throw new ErroDeUso(400, 'Escolha ao menos um tipo de promocao.');
  const limite = e?.limiteDiario === undefined ? atual.limiteDiario : Math.trunc(Number(e.limiteDiario));
  if (!Number.isFinite(limite) || limite < 1 || limite > 200) throw new ErroDeUso(400, 'Limite por dia: de 1 a 200 adesoes.');
  return {
    modo,
    lucroMinimo: lucroMinimo ?? 0,
    margemMinima,
    descontoMaximo,
    tipos,
    anunciosIncluidos: e?.anunciosIncluidos === undefined ? atual.anunciosIncluidos : lerListaDeAnuncios(e.anunciosIncluidos, 'So estes anuncios'),
    anunciosExcluidos: e?.anunciosExcluidos === undefined ? atual.anunciosExcluidos : lerListaDeAnuncios(e.anunciosExcluidos, 'Nunca estes anuncios'),
    limiteDiario: limite,
  };
}

/** Grava as regras. So o dono. Ligar de verdade exige o "aderir pelo painel" ligado e o aceite. */
export async function gravarRegras(ctx: Contexto, sessao: Sessao, entrada: any): Promise<RegrasAuto> {
  if (sessao.usuario.papel !== 'dono') throw new ErroDeUso(403, 'So o dono da conta pode mudar as regras da adesao automatica.');
  const atual = await lerRegras(ctx.db, sessao.conta.id);
  const r = validarRegras(entrada, atual);
  if (r.modo !== 'desligado') exigirRecurso(sessao, 'aderirAutomatico');
  const ligando = r.modo === 'ligado' && atual.modo !== 'ligado';
  if (r.modo === 'ligado') {
    if (!sessao.conta.adesaoHabilitada) throw new ErroDeUso(409, 'Ligue antes o "Aderir pelo painel": a adesao automatica usa a mesma permissao de mudar precos no ML.');
    if (ligando && entrada?.aceito !== true) {
      throw new ErroDeUso(400, 'Para ligar, confirme que entende que o sistema vai entrar em promocoes sozinho, mudando o preco dos anuncios no Mercado Livre.');
    }
  }
  const agora = new Date(ctx.agora()).toISOString();
  await ctx.db.query(
    `INSERT INTO regras_adesao_auto (conta_id, modo, lucro_minimo, margem_minima, desconto_maximo, tipos, anuncios_incluidos, anuncios_excluidos, limite_diario, ligada_em, ligada_por, atualizado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (conta_id) DO UPDATE SET modo = EXCLUDED.modo, lucro_minimo = EXCLUDED.lucro_minimo, margem_minima = EXCLUDED.margem_minima,
       desconto_maximo = EXCLUDED.desconto_maximo, tipos = EXCLUDED.tipos, anuncios_incluidos = EXCLUDED.anuncios_incluidos,
       anuncios_excluidos = EXCLUDED.anuncios_excluidos, limite_diario = EXCLUDED.limite_diario,
       ligada_em = CASE WHEN $13 THEN EXCLUDED.ligada_em ELSE regras_adesao_auto.ligada_em END,
       ligada_por = CASE WHEN $13 THEN EXCLUDED.ligada_por ELSE regras_adesao_auto.ligada_por END,
       atualizado_em = EXCLUDED.atualizado_em`,
    [
      sessao.conta.id, r.modo, r.lucroMinimo, r.margemMinima, r.descontoMaximo, JSON.stringify(r.tipos), JSON.stringify(r.anunciosIncluidos),
      JSON.stringify(r.anunciosExcluidos), r.limiteDiario, ligando ? agora : null, ligando ? sessao.usuario.id : null, agora, ligando,
    ],
  );
  await registrarAuditoria(ctx.db, sessao.conta.id, sessao.usuario.id, 'adesao_auto_regras', { ...r, anunciosIncluidos: r.anunciosIncluidos.length, anunciosExcluidos: r.anunciosExcluidos.length });
  return lerRegras(ctx.db, sessao.conta.id);
}

/** "Pausar tudo": qualquer usuario da conta pode (parar e sempre seguro). Vale ate para o envio em andamento. */
export async function pausar(ctx: Contexto, sessao: Sessao): Promise<void> {
  await ctx.db.query("UPDATE regras_adesao_auto SET modo = 'desligado', atualizado_em = $1 WHERE conta_id = $2", [new Date(ctx.agora()).toISOString(), sessao.conta.id]);
  await registrarAuditoria(ctx.db, sessao.conta.id, sessao.usuario.id, 'adesao_auto_pausada');
}

// ---------------------------------------------------------------- a decisao (pura)

export type LinhaComLucro = LinhaPromocao & LucroDaPromocao;

export interface Avaliacao {
  linha: LinhaComLucro;
  /** passa em todas as regras? */
  entra: boolean;
  /** por que nao entra (para o cliente ler). null quando entra. */
  motivo: string | null;
  /** fora do alcance das regras (outro tipo, anuncio fora da lista): nao aparece no registro */
  foraDoAlcance: boolean;
}

const brl = (v: number) => `${v < 0 ? '−' : ''}R$ ${Math.abs(v).toFixed(2).replace('.', ',')}`;
const pctTxt = (v: number | null) => (v == null ? '?' : `${String(Math.round(v * 10) / 10).replace('.', ',')}%`);

/**
 * Decide, linha a linha, se a adesao automatica entraria. PURA. So olha propostas abertas (as que a aba
 * mostra como "Nova proposta"). A ordem das checagens e a ordem do motivo que o cliente ve.
 */
export function avaliar(l: LinhaComLucro, regras: Pick<RegrasAuto, 'lucroMinimo' | 'margemMinima' | 'descontoMaximo' | 'tipos' | 'anunciosIncluidos' | 'anunciosExcluidos'>, impostoPct: number | null): Avaliacao {
  const fora = (motivo: string): Avaliacao => ({ linha: l, entra: false, motivo, foraDoAlcance: true });
  const nao = (motivo: string): Avaliacao => ({ linha: l, entra: false, motivo, foraDoAlcance: false });
  if (l.situacao !== 'proposta') return fora('ja participa ou nao esta aberta');
  if (!MODO_DO_TIPO[l.tipo]) return fora('o sistema ainda nao sabe aderir a este tipo');
  if (!regras.tipos.includes(l.tipo)) return fora('tipo de promocao fora da regra');
  if (regras.anunciosExcluidos.includes(l.itemId)) return fora('anuncio na lista "nunca estes"');
  if (regras.anunciosIncluidos.length && !regras.anunciosIncluidos.includes(l.itemId)) return fora('anuncio fora da lista "so estes"');
  if (l.semEfeito) return nao('sem efeito: o preço da proposta é maior que o de hoje');
  if (l.statusAnuncio && l.statusAnuncio !== 'active') return nao(`anúncio ${l.statusAnuncio}, não está ativo`);
  if (l.custoUnitario == null) return nao('falta o custo do anúncio');
  if (impostoPct == null) return nao('falta informar o imposto (pode ser 0)');
  if (l.freteConhecido !== true) return nao('o ML não informou o frete: não dá para ter certeza do lucro');
  if (l.precoProposto == null || l.lucroPorVenda == null) return nao('não deu para calcular o lucro desta proposta');
  if (l.lucroPorVenda < 0) return nao(`daria prejuízo (${brl(l.lucroPorVenda)} por venda)`);
  if (l.lucroPorVenda < regras.lucroMinimo) return nao(`lucro de ${brl(l.lucroPorVenda)} abaixo do mínimo de ${brl(regras.lucroMinimo)}`);
  if (regras.margemMinima != null && (l.margemPct == null || l.margemPct < regras.margemMinima)) return nao(`margem de ${pctTxt(l.margemPct)} abaixo da mínima de ${pctTxt(regras.margemMinima)}`);
  if (regras.descontoMaximo != null && (l.descontoPercentual == null || l.descontoPercentual > regras.descontoMaximo)) {
    return nao(`desconto de ${pctTxt(l.descontoPercentual)} acima do máximo de ${pctTxt(regras.descontoMaximo)}`);
  }
  return { linha: l, entra: true, motivo: null, foraDoAlcance: false };
}

/** Avalia todas e devolve as que entram (maior lucro primeiro) e as que ficaram de fora com motivo. PURA. */
export function escolher(linhas: LinhaComLucro[], regras: Parameters<typeof avaliar>[1], impostoPct: number | null): { entram: Avaliacao[]; deFora: Avaliacao[] } {
  const todas = linhas.map((l) => avaliar(l, regras, impostoPct)).filter((a) => !a.foraDoAlcance);
  return {
    entram: todas.filter((a) => a.entra).sort((a, b) => (b.linha.lucroPorVenda ?? 0) - (a.linha.lucroPorVenda ?? 0)),
    deFora: todas.filter((a) => !a.entra),
  };
}

/**
 * O plano sem tocar no ML (a previa do painel): por anuncio, a melhor proposta entra; as piores que caem
 * no mesmo periodo de uma melhor (ou do que o anuncio ja tem) ficam de fora com o motivo. Mostra tambem
 * as propostas de tipos que a regra nao marcou, para o cliente ver o que esta deixando de fora. PURA.
 */
export function planejar(linhas: LinhaComLucro[], regras: Parameters<typeof avaliar>[1], impostoPct: number | null): { entram: Avaliacao[]; deFora: Avaliacao[] } {
  const todas = linhas.map((l) => avaliar(l, regras, impostoPct));
  const deTipo = todas.filter((a) => a.foraDoAlcance && a.linha.situacao === 'proposta' && !a.linha.semEfeito && /tipo/.test(a.motivo ?? ''));
  const { entram: candidatas, deFora } = escolher(linhas, regras, impostoPct);
  const garantidas = new Map<string, Garantida[]>();
  for (const l of linhas) {
    if ((l.situacao === 'ativa' || l.situacao === 'programada') && l.lucroPorVenda != null) {
      garantidas.set(l.itemId, [...(garantidas.get(l.itemId) ?? []), { nome: l.nome || l.rotulo, lucro: l.lucroPorVenda, inicio: l.inicio, fim: l.fim }]);
    }
  }
  const entram: Avaliacao[] = [];
  const piores: Avaliacao[] = [];
  for (const a of [...candidatas].sort((x, y) => melhorPrimeiro(x.linha, y.linha))) {
    const l = a.linha;
    const melhor = (garantidas.get(l.itemId) ?? []).find((g) => g.lucro >= l.lucroPorVenda! + 0.005 && sobrepoe(g, l));
    if (melhor) {
      piores.push({ ...a, entra: false, motivo: `o anúncio já tem uma opção melhor no mesmo período (${melhor.nome}, lucro ${brl(melhor.lucro)})` });
      continue;
    }
    entram.push(a);
    garantidas.set(l.itemId, [...(garantidas.get(l.itemId) ?? []), { nome: l.nome || l.rotulo, lucro: l.lucroPorVenda!, inicio: l.inicio, fim: l.fim }]);
  }
  return { entram, deFora: [...piores, ...deFora, ...deTipo.map((a) => ({
    ...a,
    motivo: /sabe/.test(a.motivo ?? '') ? `o sistema ainda não sabe entrar em "${a.linha.rotulo}"` : `tipo "${a.linha.rotulo}" não está marcado nas regras`,
  }))] };
}

// ---------------------------------------------------------------- execucao

export interface RegistroAuto {
  id: string;
  quando: string;
  itemId: string;
  titulo: string | null;
  tipo: string;
  promocaoId: string | null;
  nome: string | null;
  precoFinal: number | null;
  lucro: number | null;
  margem: number | null;
  resultado: 'simulada' | 'aderida' | 'recusada' | 'pulada';
  motivo: string | null;
}

/** Meia-noite de Brasilia do dia de `ms` (Brasilia nao tem horario de verao desde 2019: UTC-3). */
export function inicioDoDiaEmBrasilia(ms: number): number {
  return Date.parse(`${diaEHoraDeBrasilia(ms).dia}T00:00:00-03:00`);
}

/** Uma promocao que o anuncio ja tem (ou acabou de ganhar nesta rodada). */
interface Garantida {
  nome: string;
  lucro: number;
  inicio: string | null;
  fim: string | null;
}

/** Os periodos se encontram? Sem data, conta como se encontrassem (o lado seguro). PURA. */
export function sobrepoe(a: { inicio: string | null; fim: string | null }, b: { inicio: string | null; fim: string | null }): boolean {
  const t = (v: string | null, padrao: number) => (v && Number.isFinite(Date.parse(v)) ? Date.parse(v) : padrao);
  return t(a.inicio, -Infinity) < t(b.fim, Infinity) && t(b.inicio, -Infinity) < t(a.fim, Infinity);
}

/** Mais lucro por venda primeiro; empate: a que recebe mais, depois a que dura mais. PURA. */
export function melhorPrimeiro(a: LinhaComLucro, b: LinhaComLucro): number {
  const fim = (l: LinhaComLucro) => (l.fim && Number.isFinite(Date.parse(l.fim)) ? Date.parse(l.fim) : 0);
  return (b.lucroPorVenda ?? -Infinity) - (a.lucroPorVenda ?? -Infinity) || (b.voceRecebe ?? -Infinity) - (a.voceRecebe ?? -Infinity) || fim(b) - fim(a);
}

/**
 * O ML vai aplicar um preco diferente do que a leitura usou (ex.: oferta pronta cujo preco final nao e o
 * teto da faixa): refaz o "voce recebe" e o lucro nesse preco, com a tarifa e o frete do ML nele.
 * null quando nao da para refazer com certeza (tarifa ou frete sem resposta).
 */
async function refazerConta(ctx: Contexto, conexao: ConexaoMl, l: LinhaComLucro, preco: number | null, impostoPct: number | null): Promise<LinhaComLucro | null> {
  if (preco == null || preco <= 0 || l.custoUnitario == null) return null;
  const ml = criarMlApi(ctx, conexao);
  const [item] = await ml.anuncios([l.itemId]).catch(() => []);
  if (!item?.listing_type_id) return null;
  const tarifa = await ml.tarifa(l.itemId.slice(0, 3), preco, item.listing_type_id, item.category_id).catch(() => null);
  if (tarifa == null) return null;
  let frete = 0;
  if (item.shipping?.free_shipping) {
    const f = await ml.freteGratis(item, preco).catch(() => null);
    if (f == null) return null;
    frete = f;
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const voceRecebe = r2(preco + (l.mlBanca ?? 0) - tarifa - frete);
  const conta = lucroDaVenda(voceRecebe, preco, l.custoUnitario, impostoPct);
  const base = l.precoOriginal ?? l.precoAtual;
  return {
    ...l,
    precoProposto: preco,
    voceRecebe,
    diferencaPorVenda: l.voceRecebeHoje != null ? r2(voceRecebe - l.voceRecebeHoje) : null,
    descontoPercentual: base ? r2((1 - preco / base) * 100) : null,
    lucroPorVenda: conta.lucro,
    lucroAntesDoImposto: conta.lucroAntesDoImposto,
    margemPct: conta.margemPct,
    daPrejuizo: conta.lucro == null ? null : conta.lucro < 0,
  };
}

/** Uma rodada por conta de cada vez neste processo (duas conexoes da mesma conta nao estouram o limite do dia). */
const filaPorConta = new Map<string, Promise<unknown>>();

export function rodarAdesaoAutomatica(ctx: Contexto, contaId: string, conexaoId: string): Promise<ResultadoDaRodada> {
  const antes = filaPorConta.get(contaId) ?? Promise.resolve();
  const p = antes.catch(() => {}).then(() => rodada(ctx, contaId, conexaoId));
  filaPorConta.set(contaId, p);
  p.finally(() => {
    if (filaPorConta.get(contaId) === p) filaPorConta.delete(contaId);
  }).catch(() => {});
  return p;
}

export interface ResultadoDaRodada {
  modo: ModoAuto;
  aderidas: number;
  simuladas: number;
  recusadas: number;
  puladas: number;
  /** por que a rodada nem comecou, quando nao comecou */
  parada: string | null;
}

async function rodada(ctx: Contexto, contaId: string, conexaoId: string): Promise<ResultadoDaRodada> {
  const saida: ResultadoDaRodada = { modo: 'desligado', aderidas: 0, simuladas: 0, recusadas: 0, puladas: 0, parada: null };
  const regras = await lerRegras(ctx.db, contaId);
  saida.modo = regras.modo;
  if (regras.modo === 'desligado') return { ...saida, parada: 'desligada' };

  const c = (await ctx.db.query('SELECT plano, assinatura_ate, adesao_habilitada, imposto_pct FROM contas WHERE id = $1', [contaId])).rows[0];
  if (!c) return { ...saida, parada: 'conta inexistente' };
  const plano = situacaoDoPlano(c.plano, c.assinatura_ate ? new Date(c.assinatura_ate).getTime() : null, ctx.agora());
  if (plano.vencido || !planoDe(c.plano).aderirAutomatico) return { ...saida, parada: 'plano nao inclui ou assinatura vencida' };
  if (regras.modo === 'ligado' && c.adesao_habilitada !== true) return { ...saida, parada: 'aderir pelo painel desligado' };
  const impostoPct = c.imposto_pct == null ? null : Number(c.imposto_pct);

  const conexao = await lerConexao(ctx.db, contaId, conexaoId);
  if (!conexao || conexao.status !== 'ativa') return { ...saida, parada: 'conta do ML desconectada' };
  const u = await ultimoResultado(ctx.db, contaId, conexaoId);
  // So decide em cima de leitura nova e completa: a rodada vem logo depois da varredura.
  if (!u || !u.resultado.apiDisponivel || ctx.agora() - Date.parse(u.resultado.atualizadoEm) > 2 * 3600 * 1000) return { ...saida, parada: 'sem leitura recente' };

  const linhas = comLucro(u.resultado.itens, await lerCustos(ctx.db, contaId), impostoPct);
  const { entram, deFora } = escolher(linhas, regras, impostoPct);
  const agoraIso = new Date(ctx.agora()).toISOString();
  const chave = (x: { itemId: string; tipo: string; promocaoId: string | null }) => `${x.itemId}|${x.tipo}|${x.promocaoId ?? ''}`;

  // Ja tentadas (painel ou automatica) nos ultimos 7 dias, e ja registradas hoje (simulada/pulada): nao repete.
  const tentadas = new Set(
    (
      await ctx.db.query('SELECT item_id, tipo, promocao_id FROM adesoes WHERE conta_id = $1 AND quando > $2', [
        contaId,
        new Date(ctx.agora() - DIAS_SEM_REPETIR * 86400000).toISOString(),
      ])
    ).rows.map((r: any) => chave({ itemId: r.item_id, tipo: r.tipo, promocaoId: r.promocao_id })),
  );
  const inicioDoDia = new Date(inicioDoDiaEmBrasilia(ctx.agora())).toISOString();
  const deHoje = (
    await ctx.db.query('SELECT item_id, tipo, promocao_id, resultado, motivo FROM adesao_auto_registros WHERE conta_id = $1 AND quando >= $2', [contaId, inicioDoDia])
  ).rows as any[];
  const jaRegistradaHoje = new Set(deHoje.map((r) => `${chave({ itemId: r.item_id, tipo: r.tipo, promocaoId: r.promocao_id })}|${r.resultado}|${r.motivo ?? ''}`));
  const contaNoLimite = regras.modo === 'ligado' ? ['aderida', 'recusada'] : ['simulada'];
  let usadas = deHoje.filter((r) => contaNoLimite.includes(r.resultado)).length;

  const registrar = async (l: LinhaComLucro, resultado: RegistroAuto['resultado'], motivo: string | null, extra: { precoFinal?: number | null; adesaoId?: string } = {}) => {
    const k = `${chave(l)}|${resultado}|${motivo ?? ''}`;
    if ((resultado === 'pulada' || resultado === 'simulada') && jaRegistradaHoje.has(k)) return false;
    jaRegistradaHoje.add(k);
    await ctx.db.query(
      `INSERT INTO adesao_auto_registros (conta_id, conexao_id, quando, item_id, titulo, tipo, promocao_id, nome, preco_final, lucro, margem, resultado, motivo, adesao_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        contaId, conexaoId, agoraIso, l.itemId, l.titulo, l.tipo, l.promocaoId, l.nome || l.rotulo || ROTULO_DO_TIPO[l.tipo] || l.tipo,
        extra.precoFinal ?? l.precoProposto, l.lucroPorVenda, l.margemPct, resultado, motivo, extra.adesaoId ?? null,
      ],
    );
    return true;
  };

  // Registra o que ficou de fora por falta de dado ou por prejuizo (uma vez por dia por motivo), para o cliente saber o que falta.
  let registradasDeFora = 0;
  for (const a of deFora) {
    if (registradasDeFora >= 50) break;
    if (tentadas.has(chave(a.linha))) continue;
    if (await registrar(a.linha, 'pulada', a.motivo)) registradasDeFora++;
  }

  // O que o anuncio ja tem (ativa/programada, e no modo simulacao o que foi simulado hoje): nao entra numa
  // proposta pior que se sobreponha a uma dessas, porque o ML aplica o menor preco e o vendedor receberia menos.
  const garantidas = new Map<string, Garantida[]>();
  const garantir = (g: Garantida & { itemId: string }) => garantidas.set(g.itemId, [...(garantidas.get(g.itemId) ?? []), g]);
  for (const l of linhas) {
    if ((l.situacao === 'ativa' || l.situacao === 'programada') && l.lucroPorVenda != null) garantir({ itemId: l.itemId, nome: l.nome || l.rotulo, lucro: l.lucroPorVenda, inicio: l.inicio, fim: l.fim });
  }
  if (regras.modo === 'simulacao') {
    const porChave = new Map(linhas.map((l) => [chave(l), l]));
    for (const r of deHoje.filter((x) => x.resultado === 'simulada')) {
      const l = porChave.get(chave({ itemId: r.item_id, tipo: r.tipo, promocaoId: r.promocao_id }));
      if (l?.lucroPorVenda != null) garantir({ itemId: l.itemId, nome: l.nome || l.rotulo, lucro: l.lucroPorVenda, inicio: l.inicio, fim: l.fim });
    }
  }

  // Por anuncio, da melhor proposta para a pior; os anuncios cuja melhor proposta da mais lucro vem primeiro.
  const porAnuncio = new Map<string, LinhaComLucro[]>();
  for (const a of entram) porAnuncio.set(a.linha.itemId, [...(porAnuncio.get(a.linha.itemId) ?? []), a.linha]);
  const grupos = [...porAnuncio.values()].map((g) => g.sort(melhorPrimeiro));
  grupos.sort((a, b) => melhorPrimeiro(a[0], b[0]));

  let pausada = false;
  rodada: for (const grupo of grupos) {
    for (const l0 of grupo) {
      if (usadas >= regras.limiteDiario || pausada) break rodada;
      if (tentadas.has(chave(l0))) continue;
      if (regras.modo === 'simulacao' && jaRegistradaHoje.has(`${chave(l0)}|simulada|`)) continue;
      const melhor = (garantidas.get(l0.itemId) ?? []).find((g) => g.lucro >= l0.lucroPorVenda! + 0.005 && sobrepoe(g, l0));
      if (melhor) {
        if (await registrar(l0, 'pulada', `o anúncio já tem uma opção melhor no mesmo período (${melhor.nome}, lucro ${brl(melhor.lucro)})`)) saida.puladas++;
        continue;
      }
      // "Pausar tudo" vale na hora: rele o modo antes de cada uma.
      if ((await lerRegras(ctx.db, contaId)).modo !== regras.modo) {
        pausada = true;
        break rodada;
      }

      // Le de novo no ML: a promocao ainda esta aberta? E refaz a conta no preco exato que vai ser enviado.
      let prep;
      try {
        prep = await prepararAdesao(ctx, conexao, { itemId: l0.itemId, promocaoId: l0.promocaoId, tipo: l0.tipo });
      } catch (err: any) {
        const motivo = err instanceof AdesaoBloqueada || err instanceof ErroDeUso ? err.message : err instanceof MlApiError ? `o ML respondeu ${err.status} na leitura` : 'falha ao ler o ML';
        if (await registrar(l0, 'pulada', motivo)) saida.puladas++;
        continue;
      }
      if (prep.statusAnuncio !== 'active') {
        if (await registrar(l0, 'pulada', `anúncio ${prep.statusAnuncio}, não está ativo`)) saida.puladas++;
        continue;
      }
      let l = l0;
      if (prep.precoFinal == null || Math.abs(prep.precoFinal - l0.precoProposto!) >= 0.015) {
        const refeita = await refazerConta(ctx, conexao, l0, prep.precoFinal, impostoPct);
        const a = refeita ? avaliar(refeita, regras, impostoPct) : null;
        if (!refeita || !a?.entra) {
          const motivo = !refeita ? `o preço no ML é ${prep.precoFinal == null ? '?' : brl(prep.precoFinal)} e não deu para refazer a conta nele` : `no preço que o ML vai aplicar (${brl(prep.precoFinal!)}): ${a!.motivo}`;
          if (await registrar(refeita ?? l0, 'pulada', motivo, { precoFinal: prep.precoFinal })) saida.puladas++;
          continue;
        }
        l = refeita;
        const melhorAgora = (garantidas.get(l.itemId) ?? []).find((g) => g.lucro >= l.lucroPorVenda! + 0.005 && sobrepoe(g, l));
        if (melhorAgora) {
          if (await registrar(l, 'pulada', `o anúncio já tem uma opção melhor no mesmo período (${melhorAgora.nome}, lucro ${brl(melhorAgora.lucro)})`)) saida.puladas++;
          continue;
        }
      }

      usadas++;
      if (regras.modo === 'simulacao') {
        if (await registrar(l, 'simulada', null, { precoFinal: prep.precoFinal })) saida.simuladas++;
        garantir({ itemId: l.itemId, nome: l.nome || l.rotulo, lucro: l.lucroPorVenda!, inicio: l.inicio, fim: l.fim });
        continue;
      }
      const r = await enviarAdesao(
        ctx,
        { contaId, conexao, usuarioId: null, origem: 'automatica' },
        { itemId: prep.itemId, titulo: prep.titulo, promocao: prep.promocao, corpo: prep.corpo, alternativas: prep.alternativas, precoFinal: prep.precoFinal, conta: contaDoCache(linhas, prep.itemId, prep.promocao, prep.precoFinal) },
      );
      tentadas.add(chave(l));
      if (r.status === 'sucesso') {
        await registrar(l, 'aderida', null, { precoFinal: prep.precoFinal, adesaoId: r.id });
        saida.aderidas++;
        garantir({ itemId: l.itemId, nome: l.nome || l.rotulo, lucro: l.lucroPorVenda!, inicio: l.inicio, fim: l.fim });
      } else {
        // Recusou: a proxima opcao deste anuncio (se houver) e tentada em seguida.
        await registrar(l, 'recusada', r.erro, { precoFinal: prep.precoFinal, adesaoId: r.id });
        saida.recusadas++;
      }
    }
  }

  if (saida.aderidas || saida.recusadas || saida.simuladas) {
    logger.info(`[AUTO] conta ${contaId} (${regras.modo}): ${saida.aderidas} aderida(s), ${saida.recusadas} recusada(s), ${saida.simuladas} simulada(s), ${saida.puladas} pulada(s).`);
    await registrarAuditoria(ctx.db, contaId, null, 'adesao_auto_rodada', saida);
  }
  return saida;
}

// ---------------------------------------------------------------- leitura para o painel e o e-mail

export async function registrosAuto(db: Db, contaId: string, opts: { desde?: string; limite?: number; resultados?: RegistroAuto['resultado'][] } = {}): Promise<RegistroAuto[]> {
  const r = await db.query(
    `SELECT id, quando, item_id, titulo, tipo, promocao_id, nome, preco_final, lucro, margem, resultado, motivo FROM adesao_auto_registros
      WHERE conta_id = $1 AND ($2::timestamptz IS NULL OR quando >= $2) AND ($3::text[] IS NULL OR resultado = ANY($3))
      ORDER BY quando DESC LIMIT $4`,
    [contaId, opts.desde ?? null, opts.resultados ?? null, opts.limite ?? 200],
  );
  const n = (v: unknown) => (v == null ? null : Number(v));
  return r.rows.map((x: any) => ({
    id: x.id,
    quando: new Date(x.quando).toISOString(),
    itemId: x.item_id,
    titulo: x.titulo,
    tipo: x.tipo,
    promocaoId: x.promocao_id,
    nome: x.nome,
    precoFinal: n(x.preco_final),
    lucro: n(x.lucro),
    margem: n(x.margem),
    resultado: x.resultado,
    motivo: x.motivo,
  }));
}

/** Quantas tentativas (ou simulacoes) a conta ja usou hoje do limite. */
export async function usadasHoje(db: Db, contaId: string, modo: ModoAuto, agora: number): Promise<number> {
  const conta = modo === 'simulacao' ? ['simulada'] : ['aderida', 'recusada'];
  const r = await db.query('SELECT count(*)::int AS n FROM adesao_auto_registros WHERE conta_id = $1 AND quando >= $2 AND resultado = ANY($3)', [
    contaId,
    new Date(inicioDoDiaEmBrasilia(agora)).toISOString(),
    conta,
  ]);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Previa sem tocar no ML nem no banco: com estas regras, o que da ultima leitura entraria e por que o
 * resto fica de fora. O painel usa para o cliente testar a regra antes de salvar.
 */
export async function previa(ctx: Contexto, sessao: Sessao, entrada: any): Promise<{ entram: object[]; deFora: object[]; semLeitura: boolean }> {
  const regras = validarRegras({ ...entrada, modo: 'simulacao' }, await lerRegras(ctx.db, sessao.conta.id));
  const custos = await lerCustos(ctx.db, sessao.conta.id);
  const itens: LinhaPromocao[] = [];
  let semLeitura = true;
  for (const c of (await ctx.db.query('SELECT id FROM conexoes_ml WHERE conta_id = $1', [sessao.conta.id])).rows) {
    const u = await ultimoResultado(ctx.db, sessao.conta.id, c.id);
    if (u) {
      semLeitura = false;
      itens.push(...u.resultado.itens);
    }
  }
  const { entram, deFora } = planejar(comLucro(itens, custos, sessao.conta.impostoPct), regras, sessao.conta.impostoPct);
  const resumo = (a: Avaliacao) => ({
    itemId: a.linha.itemId,
    titulo: a.linha.titulo,
    nome: a.linha.nome || a.linha.rotulo,
    tipo: a.linha.tipo,
    precoAtual: a.linha.precoAtual,
    precoProposto: a.linha.precoProposto,
    descontoPercentual: a.linha.descontoPercentual,
    lucroPorVenda: a.linha.lucroPorVenda,
    margemPct: a.linha.margemPct,
    motivo: a.motivo,
  });
  return { entram: entram.map(resumo), deFora: deFora.map(resumo), semLeitura };
}

export const TIPOS_PARA_O_PAINEL = TIPOS_AUTO.map((t) => ({ tipo: t, rotulo: ROTULO_DO_TIPO[t] ?? t, padrao: TIPOS_PADRAO.includes(t) }));
