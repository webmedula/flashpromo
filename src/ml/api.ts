import type { Contexto } from '../contexto';
import { tokenValido, type ConexaoMl } from './conexoes';

export class MlApiError extends Error {
  status: number;
  corpo?: unknown;
  /** Motivos que o ML costuma mandar em `cause` (lista de {message} ou strings). */
  get causas(): string[] {
    const c = (this.corpo as any)?.cause;
    if (!Array.isArray(c)) return [];
    return c.map((x: any) => (typeof x === 'string' ? x : x?.message || x?.code || JSON.stringify(x))).filter(Boolean);
  }
  constructor(status: number, message: string, corpo?: unknown) {
    super(message);
    this.name = 'MlApiError';
    this.status = status;
    this.corpo = corpo;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TEMPO_LIMITE_MS = 15000;
const MAX_429 = 2;

export interface MlItemAttributes {
  id: string;
  title?: string;
  price?: number | null;
  status?: string;
  permalink?: string;
  /** gold_special (Classico), gold_pro (Premium)... — define a tarifa de venda. */
  listing_type_id?: string;
  category_id?: string;
  /** modo/logistica/frete gratis — entra na conta do frete que o vendedor paga. */
  shipping?: { mode?: string; logistic_type?: string; free_shipping?: boolean } | null;
  condition?: string;
}

export interface PrecoDeVenda {
  /** preco que o comprador paga agora (ja com a promocao ativa, se houver) */
  preco: number | null;
  /** preco "cheio" do anuncio */
  precoCheio: number | null;
  /** id da campanha que define o preco (P-MLB..., C-MLB...): metadata.campaign_id */
  promocaoAtivaId: string | null;
  /** id da oferta (OFFER-MLB...): metadata.promotion_id; bate com o ref_id da promocao */
  ofertaAtivaId: string | null;
  promocaoAtivaTipo: string | null;
}

/** PURA. Trazida do ml-analytics (mlClient.ts) sem mudanca de regra. */
export function parsePrecoDeVenda(d: any): PrecoDeVenda | null {
  if (!d || typeof d !== 'object') return null;
  const n = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const meta = d.metadata ?? {};
  return {
    preco: n(d.amount),
    precoCheio: n(d.regular_amount),
    // Conferido em 2026-11-04 (MLB3752079801): campaign_id = "P-MLB18193008" (o id da promocao) e
    // promotion_id = "OFFER-MLB3752079801-..." (o ref_id). Sem campaign_id (campanha propria),
    // o promotion_id pode ser o proprio C-MLB...
    promocaoAtivaId: meta.campaign_id ?? (meta.promotion_id && !String(meta.promotion_id).startsWith('OFFER-') ? meta.promotion_id : null),
    ofertaAtivaId: meta.promotion_id ?? null,
    promocaoAtivaTipo: meta.promotion_type ? String(meta.promotion_type).toUpperCase() : null,
  };
}

/** PURA: parametros do `GET /items/bulk` (ate 20 ids), que substituiu o multiget `GET /items?ids=`. */
export function parametrosDoLote(ids: string[], campos: string[]): string {
  return `ids=${ids.join(',')}&attributes=${['status_code', ...campos.map((c) => `body.${c}`)].join(',')}`;
}

/** PURA: corpos dos itens que vieram com 200. */
export function lerRespostaDoLote(data: unknown): any[] {
  if (!Array.isArray(data)) throw new Error(`leitura em lote: formato inesperado (${typeof data})`);
  const out: any[] = [];
  for (const e of data as any[]) {
    const status = Number(e?.status_code ?? e?.code);
    if (status === 200 && e?.body && typeof e.body === 'object') out.push({ ...e.body, id: e.body.id ?? e.id });
  }
  return out;
}

const CAMPOS_DO_ANUNCIO = ['id', 'title', 'price', 'status', 'permalink', 'listing_type_id', 'category_id', 'shipping', 'condition'];

export type MlApi = ReturnType<typeof criarMlApi>;

/**
 * Cliente da API do Mercado Livre PRESO A UMA CONEXAO de um cliente. Nao existe "o token do ML"
 * global: quem quer chamar o ML precisa dizer de qual conta e de qual conexao.
 */
export function criarMlApi(ctx: Contexto, conexao: Pick<ConexaoMl, 'id' | 'contaId' | 'mlUserId'>) {
  async function get<T = any>(caminho: string): Promise<T> {
    let renovou401 = false;
    let tentativas429 = 0;
    let token = await tokenValido(ctx, conexao.contaId, conexao.id);
    for (;;) {
      let res: Response;
      try {
        res = await ctx.fetch(`${ctx.config.mlApiBaseUrl}${caminho}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
        });
      } catch (err: any) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new MlApiError(504, `Chamada a API do Mercado Livre excedeu ${TEMPO_LIMITE_MS / 1000}s sem resposta`);
        }
        throw err;
      }
      if (res.status === 401 && !renovou401) {
        renovou401 = true;
        token = await tokenValido(ctx, conexao.contaId, conexao.id, { forcar: true, recusado: token });
        continue;
      }
      if (res.status === 429 && tentativas429 < MAX_429) {
        tentativas429++;
        await sleep(1500 * tentativas429);
        continue;
      }
      const texto = await res.text();
      let data: any;
      try {
        data = texto ? JSON.parse(texto) : undefined;
      } catch {
        data = { message: texto.slice(0, 300) };
      }
      if (!res.ok) throw new MlApiError(res.status, data?.message || `Erro HTTP ${res.status}`, data);
      return data as T;
    }
  }

  /** POST que ALTERA a conta do cliente no ML. Sem repeticao em 429: repetir poderia aderir duas vezes. */
  async function post<T = any>(caminho: string, corpo: unknown): Promise<T> {
    let renovou401 = false;
    let token = await tokenValido(ctx, conexao.contaId, conexao.id);
    for (;;) {
      const res = await ctx.fetch(`${ctx.config.mlApiBaseUrl}${caminho}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(corpo),
        signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
      });
      // 401 = token vencido: o ML recusou antes de gravar, entao repetir uma vez e seguro.
      if (res.status === 401 && !renovou401) {
        renovou401 = true;
        token = await tokenValido(ctx, conexao.contaId, conexao.id, { forcar: true, recusado: token });
        continue;
      }
      const texto = await res.text();
      let data: any;
      try {
        data = texto ? JSON.parse(texto) : undefined;
      } catch {
        data = { message: texto.slice(0, 300) };
      }
      if (!res.ok) throw new MlApiError(res.status, data?.message || data?.error || `Erro HTTP ${res.status}`, data);
      return data as T;
    }
  }

  return {
    get,

    /** Dados basicos do anuncio para a simulacao, com o dono (para recusar anuncio de outro vendedor). */
    itemBasico(itemId: string): Promise<{ id: string; title?: string; price?: number; status?: string; seller_id?: number }> {
      return get<any>(`/items/${encodeURIComponent(itemId)}?attributes=id,title,price,status,seller_id`);
    },

    /** ESCRITA: adere o anuncio a uma promocao. So o adesao.ts chama, atras da simulacao e das travas da conta. */
    aderirAPromocao(itemId: string, corpo: Record<string, unknown>): Promise<any> {
      return post<any>(`/seller-promotions/items/${encodeURIComponent(itemId)}?app_version=v2`, corpo);
    },

    /** Ids dos anuncios ativos da conta (o ML limita offset+limit a 1000 neste modo). */
    async idsDosAnuncios(max: number): Promise<string[]> {
      const limit = 100;
      let offset = 0;
      const ids: string[] = [];
      for (;;) {
        const data = await get<{ results: string[]; paging?: { total?: number } }>(
          `/users/${conexao.mlUserId}/items/search?status=active&limit=${limit}&offset=${offset}`,
        );
        const results = data.results || [];
        ids.push(...results);
        offset += limit;
        const total = data.paging?.total ?? ids.length;
        if (results.length === 0 || ids.length >= max || offset >= total || offset >= 1000) break;
      }
      return ids.slice(0, max);
    },

    async anuncios(ids: string[]): Promise<MlItemAttributes[]> {
      const out: MlItemAttributes[] = [];
      for (let i = 0; i < ids.length; i += 20) {
        const lote = ids.slice(i, i + 20);
        out.push(...lerRespostaDoLote(await get(`/items/bulk?${parametrosDoLote(lote, CAMPOS_DO_ANUNCIO)}`)).filter((b) => b?.id));
      }
      return out;
    },

    async promocoesDoAnuncio(itemId: string): Promise<any[]> {
      const data = await get<any>(`/seller-promotions/items/${encodeURIComponent(itemId)}?app_version=v2`);
      if (Array.isArray(data)) return data;
      if (Array.isArray(data?.results)) return data.results;
      return [];
    },

    precoDeVenda(itemId: string): Promise<any> {
      return get<any>(`/items/${encodeURIComponent(itemId)}/sale_price?context=channel_marketplace`);
    },

    /** Tarifa de venda pela tabela do ML naquele preco. */
    async tarifa(siteId: string, preco: number, listingTypeId: string, categoryId?: string): Promise<number | null> {
      const qs = new URLSearchParams({ price: String(preco), listing_type_id: listingTypeId });
      if (categoryId) qs.set('category_id', categoryId);
      const data = await get<any>(`/sites/${siteId}/listing_prices?${qs.toString()}`);
      const linha = Array.isArray(data) ? data.find((d: any) => d?.listing_type_id === listingTypeId) ?? data[0] : data;
      const fee = Number(linha?.sale_fee_amount);
      return Number.isFinite(fee) ? fee : null;
    },

    /** Frete gratis que o vendedor paga naquele preco, pelo calculo do ML (o mesmo da tela de promocoes). */
    async freteGratis(item: Pick<MlItemAttributes, 'id' | 'listing_type_id' | 'shipping' | 'condition'>, preco: number): Promise<number | null> {
      const qs = new URLSearchParams({
        item_id: item.id,
        item_price: String(preco),
        listing_type_id: item.listing_type_id ?? '',
        mode: item.shipping?.mode ?? 'me2',
        condition: item.condition ?? 'new',
        logistic_type: item.shipping?.logistic_type ?? '',
        verbose: 'true',
      });
      const d = await get<any>(`/users/${conexao.mlUserId}/shipping_options/free?${qs.toString()}`);
      const custo = Number(d?.coverage?.all_country?.list_cost);
      return Number.isFinite(custo) ? custo : null;
    },
  };
}
