import type { Contexto } from '../contexto';
import type { Db } from '../db/db';
import { ErroDeUso, exigirRecurso, registrarAuditoria, type Sessao } from '../contas/contas';
import { logger } from '../logger';
import { criarMlApi, MlApiError, parsePrecoDeVenda } from '../ml/api';
import type { ConexaoMl } from '../ml/conexoes';
import { hashDoToken, tokenAleatorio } from '../seguranca/cripto';
import { acharPromocao, AdesaoBloqueada, contaDoCache, lerPromocao, montarPedido, type ContaDaAdesao, type PromocaoDoAnuncio } from './adesaoMotor';
import { ordenarLinhas } from './motor';
import { ultimoResultado } from './varredura';

/**
 * ADERIR A UMA PROMOCAO PELO PAINEL (o `simularAdesao`/`aderir` do ml-analytics, por cliente).
 *
 * E o UNICO ponto do produto que escreve na conta do cliente no ML. As travas, todas obrigatorias:
 * 1. o plano libera "aderir" e a assinatura esta em dia;
 * 2. o dono da conta ligou a adesao (desligada no cadastro) aceitando o aviso;
 * 3. simulacao antes: le tudo de novo no ML e guarda o pedido exato. Aderir so com o token dela,
 *    que vale 30 minutos, uma vez, e so para a conta e a conexao que simularam;
 * 4. confirmacao "ADERIR", e um anuncio por clique.
 * Toda tentativa (aceita ou recusada pelo ML) fica na tabela `adesoes`, com quem clicou.
 */

const TTL_MS = 30 * 60 * 1000;
const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;

export interface SimulacaoAdesao {
  token: string;
  itemId: string;
  titulo: string | null;
  precoCheio: number | null;
  promocao: PromocaoDoAnuncio;
  corpo: Record<string, unknown>;
  alternativas?: Record<string, unknown>[];
  precoFinal: number | null;
  descontoPercentual: number | null;
  mlBanca: number | null;
  avisos: string[];
  simuladoEm: string;
  /** a conta ja ligou a adesao? Se nao, da para simular mas nao para aderir. */
  escritaHabilitada: boolean;
  conta: ContaDaAdesao;
}

export interface RegistroAdesao {
  id: string;
  quando: string;
  itemId: string;
  titulo: string | null;
  tipo: string;
  promocaoId: string | null;
  nome: string | null;
  precoFinal: number | null;
  status: 'sucesso' | 'erro';
  erro: string | null;
  conta: ContaDaAdesao | null;
  /** quem pediu: o clique no painel ou a adesao automatica */
  origem: 'painel' | 'automatica';
}

const comoBloqueio = (err: unknown): never => {
  if (err instanceof AdesaoBloqueada) throw new ErroDeUso(400, err.message);
  if (err instanceof MlApiError) throw new ErroDeUso(err.status === 404 ? 404 : 502, `O Mercado Livre respondeu ${err.status}: ${err.message}`);
  throw err;
};

/** O que a leitura fresca no ML devolve para uma promocao de um anuncio, pronto para enviar. */
export interface AdesaoPreparada {
  itemId: string;
  titulo: string | null;
  statusAnuncio: string | null;
  precoCheio: number | null;
  promocao: PromocaoDoAnuncio;
  corpo: Record<string, unknown>;
  alternativas?: Record<string, unknown>[];
  precoFinal: number | null;
  /** outras promocoes em que o anuncio ja participa (ativa ou programada) */
  outras: PromocaoDoAnuncio[];
}

/**
 * Le de novo no ML o anuncio e as promocoes dele e monta o pedido exato. Nao escreve nada no ML.
 * Usado pela simulacao do painel e pela adesao automatica. Erros: AdesaoBloqueada, MlApiError, ErroDeUso.
 */
export async function prepararAdesao(
  ctx: Contexto,
  conexao: ConexaoMl,
  entrada: { itemId?: unknown; promocaoId?: string | null; tipo?: string | null; preco?: number | null; estoque?: number | null },
): Promise<AdesaoPreparada> {
  const id = String(entrada.itemId || '').trim().toUpperCase();
  if (!/^[A-Z]{3}\d+$/.test(id)) throw new ErroDeUso(400, 'Informe um codigo de anuncio valido (MLB...).');
  const ml = criarMlApi(ctx, conexao);
  const item = await ml.itemBasico(id);
  if (item?.seller_id != null && String(item.seller_id) !== conexao.mlUserId) throw new ErroDeUso(404, 'Este anuncio nao e da sua conta do Mercado Livre.');
  const [brutos, venda] = await Promise.all([ml.promocoesDoAnuncio(id), ml.precoDeVenda(id).then(parsePrecoDeVenda).catch(() => null)]);
  const ativa = venda ? { promocaoId: venda.promocaoAtivaId, ofertaId: venda.ofertaAtivaId } : null;
  const precoCheio = num(item?.price);
  const lista = brutos.map((raw) => lerPromocao(raw, ativa, precoCheio ?? venda?.precoCheio ?? null, venda?.preco ?? null));
  const promo = acharPromocao(lista, entrada.promocaoId, entrada.tipo);
  if (!promo) throw new AdesaoBloqueada('Essa promocao nao aparece mais para este anuncio no ML (pode ter encerrado).');
  const { corpo, alternativas, precoFinal } = montarPedido(promo, { preco: entrada.preco, estoque: entrada.estoque });
  return {
    itemId: id,
    titulo: item?.title ?? null,
    statusAnuncio: item?.status ?? null,
    precoCheio,
    promocao: promo,
    corpo,
    alternativas,
    precoFinal,
    outras: lista.filter((p) => p !== promo && (p.situacao === 'ativa' || p.situacao === 'programada')),
  };
}

/** Simula: rele no ML, monta o pedido e devolve a conta + token. Nao escreve nada no ML. */
export async function simularAdesao(
  ctx: Contexto,
  sessao: Sessao,
  conexao: ConexaoMl,
  entrada: { itemId?: unknown; promocaoId?: string | null; tipo?: string | null; preco?: number | null; estoque?: number | null },
): Promise<SimulacaoAdesao> {
  exigirRecurso(sessao, 'aderir');
  try {
    const p = await prepararAdesao(ctx, conexao, entrada);
    const { promocao: promo, precoCheio, precoFinal } = p;
    const avisos: string[] = [];
    if (p.statusAnuncio !== 'active') avisos.push(`O anuncio esta "${p.statusAnuncio}", nao ativo.`);
    if (promo.tipo === 'LIGHTNING' || promo.tipo === 'SMART_LIGHTNING') avisos.push('Relampago tem poucas horas e estoque reservado: confira o estoque antes.');
    if (promo.tipo === 'SMART_LIGHTNING') avisos.push('Relampago co-participada: o ML nao documenta o formato da adesao. O sistema tenta alguns formatos; se o ML recusar todos, nada muda e a adesao fica pela tela do ML.');
    if (p.outras.length) avisos.push(`O anuncio ja esta em: ${p.outras.map((o) => o.nome || o.rotulo).join(', ')}. O ML aplica o menor preco entre elas.`);

    const linhas = (await ultimoResultado(ctx.db, sessao.conta.id, conexao.id))?.resultado.itens ?? [];
    const sim: SimulacaoAdesao = {
      token: tokenAleatorio(),
      itemId: p.itemId,
      titulo: p.titulo,
      precoCheio,
      promocao: promo,
      corpo: p.corpo,
      alternativas: p.alternativas,
      precoFinal,
      descontoPercentual: precoCheio && precoFinal ? r2((1 - precoFinal / precoCheio) * 100) : null,
      mlBanca: promo.mlPercentual && (promo.precoOriginal ?? precoCheio) ? r2(((promo.precoOriginal ?? precoCheio)! * promo.mlPercentual) / 100) : null,
      avisos,
      simuladoEm: new Date(ctx.agora()).toISOString(),
      escritaHabilitada: sessao.conta.adesaoHabilitada,
      conta: contaDoCache(linhas, p.itemId, promo, precoFinal),
    };
    const { token: _t, ...dados } = sim;
    await ctx.db.query('DELETE FROM simulacoes WHERE expira_em <= $1', [new Date(ctx.agora()).toISOString()]);
    await ctx.db.query('INSERT INTO simulacoes (token_hash, conta_id, conexao_id, usuario_id, dados, expira_em) VALUES ($1, $2, $3, $4, $5, $6)', [
      hashDoToken(sim.token),
      sessao.conta.id,
      conexao.id,
      sessao.usuario.id,
      JSON.stringify(dados),
      new Date(ctx.agora() + TTL_MS).toISOString(),
    ]);
    return sim;
  } catch (err) {
    return comoBloqueio(err);
  }
}

/** Adere de verdade. Recusa do ML nao e excecao: volta como registro com status "erro" e o motivo. */
export async function aderir(ctx: Contexto, sessao: Sessao, entrada: { token?: unknown; confirmacao?: unknown }, conexoes: (id: string) => Promise<ConexaoMl | null>): Promise<RegistroAdesao> {
  exigirRecurso(sessao, 'aderir');
  if (!sessao.conta.adesaoHabilitada) throw new ErroDeUso(409, 'Aderir pelo painel esta desligado nesta conta. Ligue em "Aderir pelo painel" antes.');
  if (typeof entrada.token !== 'string' || !entrada.token) throw new ErroDeUso(400, 'Informe o token da simulacao.');
  if (entrada.confirmacao !== 'ADERIR') throw new ErroDeUso(400, 'Confirmacao ausente. Envie confirmacao: "ADERIR".');

  // Um token, uma adesao: sai do banco ao ser lido (clique duplo nao vira dois pedidos). So vale na conta que simulou.
  const linha = (
    await ctx.db.query('DELETE FROM simulacoes WHERE token_hash = $1 AND conta_id = $2 RETURNING conexao_id, dados, expira_em', [hashDoToken(entrada.token), sessao.conta.id])
  ).rows[0];
  if (!linha || new Date(linha.expira_em).getTime() <= ctx.agora()) throw new ErroDeUso(409, 'Simulacao expirada ou inexistente. Simule de novo.');
  const sim: Omit<SimulacaoAdesao, 'token'> = typeof linha.dados === 'string' ? JSON.parse(linha.dados) : linha.dados;
  const conexao = await conexoes(linha.conexao_id);
  if (!conexao || conexao.status !== 'ativa') throw new ErroDeUso(409, 'A conta do Mercado Livre precisa ser conectada de novo.');
  return enviarAdesao(ctx, { contaId: sessao.conta.id, conexao, usuarioId: sessao.usuario.id, origem: 'painel' }, sim);
}

/**
 * Envia o pedido ao ML (tentando os formatos alternativos so enquanto o ML responder 400) e grava a
 * tentativa em `adesoes`. Usado pelo "Aderir" do painel e pela adesao automatica.
 */
export async function enviarAdesao(
  ctx: Contexto,
  quem: { contaId: string; conexao: ConexaoMl; usuarioId: string | null; origem: 'painel' | 'automatica' },
  sim: Pick<SimulacaoAdesao, 'itemId' | 'titulo' | 'promocao' | 'corpo' | 'alternativas' | 'precoFinal' | 'conta'>,
): Promise<RegistroAdesao> {
  const { contaId, conexao } = quem;
  const ml = criarMlApi(ctx, conexao);
  const corpos = [sim.corpo, ...(sim.alternativas ?? [])];
  const tentativas: { corpo: Record<string, unknown>; resposta: unknown }[] = [];
  let enviado = sim.corpo;
  let resposta: unknown = null;
  let erro: string | null = null;
  for (const corpo of corpos) {
    enviado = corpo;
    try {
      const r = await ml.aderirAPromocao(sim.itemId, corpo);
      resposta = tentativas.length ? { resposta: r, recusadasAntes: tentativas } : r;
      erro = null;
      break;
    } catch (err: any) {
      tentativas.push({ corpo, resposta: err instanceof MlApiError ? err.corpo ?? { status: err.status, message: err.message } : String(err?.message || err) });
      erro =
        err instanceof MlApiError
          ? `${err.status}: ${err.message}${err.causas.length ? ' — ' + err.causas.join('; ') : ''}`
          : String(err?.message || err);
      resposta = tentativas.length > 1 ? { tentativas } : tentativas[0].resposta;
      // So segue pro proximo formato quando o ML recusou o pedido (400). Qualquer outra coisa (timeout, 5xx) pode ter gravado: para aqui.
      if (!(err instanceof MlApiError && err.status === 400)) break;
    }
  }
  if (erro && tentativas.length > 1) erro += ` (${tentativas.length} formatos tentados)`;

  const status = erro ? 'erro' : 'sucesso';
  const id = (
    await ctx.db.query<{ id: string }>(
      `INSERT INTO adesoes (conta_id, conexao_id, usuario_id, quando, item_id, titulo, tipo, promocao_id, nome, corpo, preco_final, status, resposta_ml, erro, conta, origem)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
      [
        contaId, conexao.id, quem.usuarioId, new Date(ctx.agora()).toISOString(), sim.itemId, sim.titulo, sim.promocao.tipo, sim.promocao.promocaoId,
        sim.promocao.nome, JSON.stringify(enviado), sim.precoFinal, status, JSON.stringify(resposta ?? null), erro, JSON.stringify(sim.conta), quem.origem,
      ],
    )
  ).rows[0].id;
  const acao = status === 'sucesso' ? 'adesao' : 'adesao_recusada';
  await registrarAuditoria(ctx.db, contaId, quem.usuarioId, quem.origem === 'automatica' ? `${acao}_automatica` : acao, { itemId: sim.itemId, tipo: sim.promocao.tipo, adesaoId: id });
  if (status === 'sucesso') {
    await marcarAderida(ctx.db, contaId, conexao.id, sim.itemId, sim.promocao.tipo, sim.promocao.promocaoId).catch(() => {});
    logger.info(`[ADESAO] conta ${contaId}: ${sim.itemId} aderiu a ${sim.promocao.tipo} ${sim.promocao.promocaoId ?? ''} (${quem.origem}).`);
  } else {
    logger.warn(`[ADESAO] conta ${contaId}: ML recusou ${sim.itemId} (${quem.origem}): ${erro}`);
  }
  return {
    id, quando: new Date(ctx.agora()).toISOString(), itemId: sim.itemId, titulo: sim.titulo, tipo: sim.promocao.tipo, promocaoId: sim.promocao.promocaoId,
    nome: sim.promocao.nome, precoFinal: sim.precoFinal, status, erro, conta: sim.conta, origem: quem.origem,
  };
}

/**
 * Depois de aderir, a linha passa a PROGRAMADA no ultimo resultado na hora, sem esperar a proxima
 * varredura (o ML leva alguns minutos para refletir). A varredura seguinte confirma.
 */
async function marcarAderida(db: Db, contaId: string, conexaoId: string, itemId: string, tipo: string, promocaoId: string | null): Promise<void> {
  const u = await ultimoResultado(db, contaId, conexaoId);
  if (!u) return;
  const l = u.resultado.itens.find((x) => x.itemId === itemId && x.tipo === tipo && (promocaoId ? x.promocaoId === promocaoId : true) && x.situacao === 'proposta');
  if (!l) return;
  l.situacao = 'programada';
  await db.query('UPDATE varreduras SET resultado = $1 WHERE conta_id = $2 AND id = $3', [JSON.stringify({ ...u.resultado, itens: ordenarLinhas(u.resultado.itens) }), contaId, u.varredura.id]);
}

export async function historicoDeAdesoes(db: Db, contaId: string, limite = 200): Promise<RegistroAdesao[]> {
  const r = await db.query(
    'SELECT id, quando, item_id, titulo, tipo, promocao_id, nome, preco_final, status, erro, conta, origem FROM adesoes WHERE conta_id = $1 ORDER BY quando DESC LIMIT $2',
    [contaId, limite],
  );
  return r.rows.map((x: any) => ({
    id: x.id,
    quando: new Date(x.quando).toISOString(),
    itemId: x.item_id,
    titulo: x.titulo,
    tipo: x.tipo,
    promocaoId: x.promocao_id,
    nome: x.nome,
    precoFinal: x.preco_final == null ? null : Number(x.preco_final),
    status: x.status,
    erro: x.erro,
    conta: typeof x.conta === 'string' ? JSON.parse(x.conta) : x.conta,
    origem: x.origem ?? 'painel',
  }));
}
