import type { LinhaPromocao, PromocoesResult } from './motor';
import type { LucroDaPromocao } from './custos';

/**
 * RESUMO DIARIO DE OPORTUNIDADES (o e-mail que traz o cliente de volta todo dia).
 *
 * Sai da ultima varredura da conta, sem chamar o ML. Quatro blocos, nesta ordem:
 * 1. propostas novas (vistas nas ultimas 24h) que valem a pena;
 * 2. propostas que valem a pena com prazo para aderir acabando;
 * 3. promocoes em que o anuncio ja participa e que terminam em breve;
 * 4. propostas que dariam prejuizo (so com custo informado), para o cliente nao aderir por engano na tela do ML.
 * Sem nada nos blocos, nao ha e-mail: mensagem vazia todo dia ensina o cliente a ignorar.
 * Tudo aqui e PURO: recebe o resultado e o relogio, devolve o texto.
 */

type Linha = LinhaPromocao & Partial<LucroDaPromocao>;

export interface ResumoDiario {
  novas: Linha[];
  prazoAcabando: Linha[];
  terminando: Linha[];
  comPrejuizo: Linha[];
  semPromocao: number;
}

const DIA_MS = 86400000;

/** Vale a pena: proposta com efeito, que nao tira dinheiro da venda e (se ha custo) nao da prejuizo. */
export function valeAPena(l: Linha): boolean {
  return l.situacao === 'proposta' && !l.semEfeito && l.diferencaPorVenda != null && l.diferencaPorVenda >= 0 && l.daPrejuizo !== true;
}

const dentroDe = (iso: string | null, agora: number, dias: number): boolean => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) && t > agora && t - agora <= dias * DIA_MS;
};

export function montarResumo(r: Pick<PromocoesResult, 'itens' | 'semPromocao'>, agora: number, opts: { diasAviso?: number; limite?: number } = {}): ResumoDiario {
  const dias = opts.diasAviso ?? 3;
  const limite = opts.limite ?? 15;
  const itens = r.itens as Linha[];
  const melhores = (ls: Linha[]) => [...ls].sort((a, b) => (b.diferencaPorVenda ?? -Infinity) - (a.diferencaPorVenda ?? -Infinity)).slice(0, limite);
  const boas = itens.filter(valeAPena);
  const novas = boas.filter((l) => agora - Date.parse(l.vistaPrimeiroEm) < DIA_MS);
  const idsNovas = new Set(novas.map((l) => `${l.itemId}|${l.tipo}|${l.promocaoId}`));
  return {
    novas: melhores(novas),
    // o prazo e o de aderir; sem ele, vale o fim da promocao
    prazoAcabando: melhores(boas.filter((l) => !idsNovas.has(`${l.itemId}|${l.tipo}|${l.promocaoId}`) && dentroDe(l.prazoParaAderir ?? l.fim, agora, dias))),
    terminando: itens.filter((l) => (l.situacao === 'ativa' || l.situacao === 'programada') && dentroDe(l.fim, agora, dias)).slice(0, limite),
    comPrejuizo: itens.filter((l) => l.situacao === 'proposta' && !l.semEfeito && l.daPrejuizo === true && agora - Date.parse(l.vistaPrimeiroEm) < DIA_MS).slice(0, limite),
    semPromocao: r.semPromocao?.length ?? 0,
  };
}

export const resumoVazio = (r: ResumoDiario): boolean => !r.novas.length && !r.prazoAcabando.length && !r.terminando.length && !r.comPrejuizo.length;

const brl = (v: number | null | undefined): string => (v == null ? '?' : `${v < 0 ? '-' : ''}R$ ${Math.abs(v).toFixed(2).replace('.', ',')}`);
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Dia e mes no horario de Brasilia. */
export function dataCurta(iso: string | null): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(new Date(t));
}

/** Dia de Brasilia (AAAA-MM-DD) e a hora (0-23) de um instante. */
export function diaEHoraDeBrasilia(ms: number): { dia: string; hora: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  );
  return { dia: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour) };
}

function emTexto(l: Linha, comPrazo: boolean): string {
  const ganho = l.diferencaPorVenda != null ? ` (${l.diferencaPorVenda >= 0 ? '+' : ''}${brl(l.diferencaPorVenda)} por venda)` : '';
  const lucro = l.lucroPorVenda ?? l.lucroAntesDoImposto;
  const prazo = comPrazo ? dataCurta(l.prazoParaAderir ?? l.fim) : null;
  return [
    `• ${(l.titulo ?? l.itemId).slice(0, 70)} (${l.itemId})`,
    `  ${l.nome || l.rotulo}: ${brl(l.precoAtual)} → ${brl(l.precoProposto)}${l.mlBanca ? `, ML banca ${brl(l.mlBanca)}` : ''}`,
    `  Você recebe ${brl(l.voceRecebe)}${ganho}${lucro != null ? `, lucro ${brl(lucro)}` : ''}${prazo ? `. Até ${prazo}` : ''}`,
  ].join('\n');
}

function emHtml(l: Linha, comPrazo: boolean): string {
  const d = l.diferencaPorVenda;
  const lucro = l.lucroPorVenda ?? l.lucroAntesDoImposto;
  const prazo = comPrazo ? dataCurta(l.prazoParaAderir ?? l.fim) : null;
  const cor = d != null && d >= 0 && !(lucro != null && lucro < 0) ? '#0f7a43' : '#b3261e';
  return (
    `<tr><td style="padding:10px 0;border-bottom:1px solid #e6eaf0">` +
    `<div style="font-weight:600">${esc((l.titulo ?? l.itemId).slice(0, 70))}</div>` +
    `<div style="color:#5d6b7c;font-size:13px">${esc(l.itemId)} · ${esc(l.nome || l.rotulo)}${prazo ? ` · até ${prazo}` : ''}</div>` +
    `<div style="margin-top:4px">${brl(l.precoAtual)} → <b>${brl(l.precoProposto)}</b>${l.mlBanca ? ` · ML banca ${brl(l.mlBanca)}` : ''}</div>` +
    `<div style="color:${cor};font-weight:600">Você recebe ${brl(l.voceRecebe)}${d != null ? ` (${d >= 0 ? '+' : ''}${brl(d)} por venda)` : ''}${lucro != null ? ` · lucro ${brl(lucro)}` : ''}</div>` +
    `</td></tr>`
  );
}

export interface EmailPronto {
  assunto: string;
  texto: string;
  html: string;
}

/** Monta o e-mail. null quando nao ha nada para dizer hoje. PURA. */
export function montarEmail(r: ResumoDiario, ctx: { nomeDoProduto: string; nomeDaLoja: string; painelUrl: string }): EmailPronto | null {
  if (resumoVazio(r)) return null;
  const blocos: Array<{ titulo: string; linhas: Linha[]; prazo: boolean }> = [
    { titulo: `${r.novas.length} proposta(s) nova(s) que valem a pena`, linhas: r.novas, prazo: true },
    { titulo: `${r.prazoAcabando.length} com prazo para aderir acabando`, linhas: r.prazoAcabando, prazo: true },
    { titulo: `${r.terminando.length} promoção(ões) suas terminando`, linhas: r.terminando, prazo: true },
    { titulo: `${r.comPrejuizo.length} proposta(s) nova(s) que dariam prejuízo: não adira`, linhas: r.comPrejuizo, prazo: false },
  ].filter((b) => b.linhas.length);

  const assunto =
    r.novas.length || r.prazoAcabando.length
      ? `${r.novas.length + r.prazoAcabando.length} promoção(ões) do Mercado Livre valem a pena hoje`
      : r.terminando.length
        ? `${r.terminando.length} promoção(ões) suas terminam nos próximos dias`
        : `${r.comPrejuizo.length} proposta(s) do Mercado Livre dariam prejuízo`;
  const rodape = `Você recebe este e-mail porque ${ctx.nomeDaLoja} usa o ${ctx.nomeDoProduto}. Para parar, desligue o e-mail diário no painel: ${ctx.painelUrl}`;
  const semPromo = r.semPromocao ? `${r.semPromocao} anúncio(s) seus estão sem promoção nenhuma.` : '';

  const texto = [
    `${ctx.nomeDaLoja}, o resumo de hoje:`,
    ...blocos.map((b) => `${b.titulo.toUpperCase()}\n\n${b.linhas.map((l) => emTexto(l, b.prazo)).join('\n\n')}`),
    semPromo,
    `Ver tudo e aderir: ${ctx.painelUrl}`,
    rodape,
  ]
    .filter(Boolean)
    .join('\n\n');

  const html =
    `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c2430;max-width:600px;margin:0 auto;padding:16px">` +
    `<p style="font-size:18px;font-weight:700;margin:0 0 4px">${esc(ctx.nomeDoProduto)}</p>` +
    `<p style="color:#5d6b7c;margin:0 0 16px">${esc(ctx.nomeDaLoja)}, o resumo de hoje</p>` +
    blocos.map((b) => `<h2 style="font-size:16px;margin:20px 0 4px">${esc(b.titulo)}</h2><table role="presentation" width="100%" cellspacing="0" cellpadding="0">${b.linhas.map((l) => emHtml(l, b.prazo)).join('')}</table>`).join('') +
    (semPromo ? `<p style="color:#5d6b7c;margin-top:16px">${esc(semPromo)}</p>` : '') +
    `<p style="margin:24px 0"><a href="${esc(ctx.painelUrl)}" style="background:#2456d6;color:#fff;padding:10px 18px;border-radius:7px;text-decoration:none;font-weight:600">Ver tudo e aderir</a></p>` +
    `<p style="color:#8793a3;font-size:12px">${esc(rodape)}</p></div>`;
  return { assunto, texto, html };
}
