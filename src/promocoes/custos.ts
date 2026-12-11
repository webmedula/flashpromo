import type { Db } from '../db/db';
import { ErroDeUso } from '../contas/contas';
import { lucroDaVenda } from '../planos';
import type { LinhaPromocao } from './motor';

/**
 * CUSTO POR ANUNCIO E LUCRO POR VENDA.
 * Na MCS o custo vem do Tiny e o imposto das notas fiscais. Aqui o cliente digita (ou cola da planilha)
 * o custo de cada anuncio e informa o % de imposto. Sem custo o lucro fica vazio ("nao sei"), nunca zero.
 */

export async function lerCustos(db: Db, contaId: string): Promise<Map<string, number>> {
  const r = await db.query('SELECT item_id, custo FROM custos WHERE conta_id = $1', [contaId]);
  return new Map(r.rows.map((x: any) => [x.item_id as string, Number(x.custo)]));
}

/** Aceita "45,90", "45.90", "R$ 1.234,56" ou numero. null/'' = apagar o custo. */
export function lerValor(v: unknown): number | null | undefined {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : undefined;
  let t = String(v).replace(/[R$\s]/g, '');
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = Number(t);
  return t !== '' && Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 100) / 100 : undefined;
}

/** Grava (ou apaga) custos em lote. Devolve quantos foram gravados, apagados e as linhas recusadas. */
export async function gravarCustos(db: Db, contaId: string, itens: unknown): Promise<{ gravados: number; apagados: number; recusados: string[] }> {
  if (!Array.isArray(itens) || !itens.length) throw new ErroDeUso(400, 'Envie a lista de custos: itens: [{ itemId, custo }].');
  if (itens.length > 5000) throw new ErroDeUso(400, 'No maximo 5.000 custos por vez.');
  let gravados = 0;
  let apagados = 0;
  const recusados: string[] = [];
  await db.tx(async (t) => {
    for (const i of itens as any[]) {
      const id = String(i?.itemId ?? '').trim().toUpperCase().replace(/-/g, '');
      const custo = lerValor(i?.custo);
      if (!/^[A-Z]{3}\d+$/.test(id) || custo === undefined) {
        if (recusados.length < 50) recusados.push(String(i?.itemId ?? '').slice(0, 40));
        continue;
      }
      if (custo === null) {
        apagados += (await t.query('DELETE FROM custos WHERE conta_id = $1 AND item_id = $2', [contaId, id])).rowCount;
      } else {
        await t.query(
          `INSERT INTO custos (conta_id, item_id, custo) VALUES ($1, $2, $3)
           ON CONFLICT (conta_id, item_id) DO UPDATE SET custo = EXCLUDED.custo, atualizado_em = now()`,
          [contaId, id, custo],
        );
        gravados++;
      }
    }
  });
  return { gravados, apagados, recusados };
}

export async function gravarImposto(db: Db, contaId: string, valor: unknown): Promise<number | null> {
  const pct = lerValor(valor);
  if (pct === undefined || (pct != null && pct >= 100)) throw new ErroDeUso(400, 'Informe o imposto em % (ex.: 6 ou 8,5), ou vazio para tirar.');
  await db.query('UPDATE contas SET imposto_pct = $1 WHERE id = $2', [pct, contaId]);
  return pct;
}

export interface LucroDaPromocao {
  custoUnitario: number | null;
  /** recebe na promocao − custo − imposto. null quando falta custo ou imposto. */
  lucroPorVenda: number | null;
  lucroAntesDoImposto: number | null;
  lucroHoje: number | null;
  margemPct: number | null;
  /** true quando o lucro (ou, sem imposto, o lucro antes do imposto) fica abaixo de zero */
  daPrejuizo: boolean | null;
}

/** Acrescenta o lucro a cada linha. PURA. */
export function comLucro<T extends LinhaPromocao>(linhas: T[], custos: Map<string, number>, impostoPct: number | null): Array<T & LucroDaPromocao> {
  return linhas.map((l) => {
    const custo = custos.get(l.itemId) ?? null;
    const promo = lucroDaVenda(l.voceRecebe, l.precoProposto, custo, impostoPct);
    const hoje = lucroDaVenda(l.voceRecebeHoje, l.precoAtual, custo, impostoPct);
    const referencia = promo.lucro ?? promo.lucroAntesDoImposto;
    return {
      ...l,
      custoUnitario: custo,
      lucroPorVenda: promo.lucro,
      lucroAntesDoImposto: promo.lucroAntesDoImposto,
      lucroHoje: hoje.lucro ?? hoje.lucroAntesDoImposto,
      margemPct: promo.margemPct,
      daPrejuizo: referencia == null ? null : referencia < 0,
    };
  });
}
