import { PGlite } from '@electric-sql/pglite';
import { lerConfig } from '../config';
import type { Contexto } from '../contexto';
import type { Db } from '../db/db';
import { migrar } from '../db/migrar';
import { criarCofre } from '../seguranca/cripto';

/** Postgres de verdade, em memoria (PGlite), com a mesma interface do banco de producao. */
export async function bancoDeTeste(): Promise<Db> {
  const pg = new PGlite();
  const de = (q: { query: PGlite['query']; exec: PGlite['exec'] }, raiz: boolean): Db => ({
    async query(sql, params) {
      const r = await q.query(sql, params as any[]);
      return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
    },
    async exec(sql) {
      await q.exec(sql);
    },
    tx(fn) {
      if (!raiz) return fn(de(q, false));
      return pg.transaction((t) => fn(de(t as any, false))) as any;
    },
    async fechar() {
      if (raiz) await pg.close();
    },
  });
  const db = de(pg, true);
  await migrar(db);
  return db;
}

export interface ContaMlFalsa {
  userId: string;
  apelido: string;
  /** anuncios desta conta: id -> { item, promocoes } */
  anuncios: Record<string, { item: any; promocoes: any[]; precoDeVenda?: any }>;
}

/**
 * Mercado Livre de mentira: troca codigo por token, renova, e responde as rotas que a varredura usa,
 * sempre de acordo com o DONO do token. Assim o teste prova que cada cliente so le a propria conta.
 */
export function mlFalso(contas: ContaMlFalsa[]) {
  const porUser = new Map(contas.map((c) => [c.userId, c]));
  const tokens = new Map<string, string>(); // access token -> userId
  const refreshes = new Map<string, string>(); // refresh token -> userId
  let serie = 0;
  const chamadas: Array<{ url: string; userId: string | null }> = [];
  const estado = { recusarRefresh: false, refreshFeitos: 0, recusarAdesao: null as null | { status: number; corpo: any } };
  /** adesoes que chegaram ao ML: quem pediu, para qual anuncio, com qual corpo */
  const adesoes: Array<{ userId: string; itemId: string; corpo: any }> = [];

  const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });

  function emitir(userId: string) {
    serie++;
    const access = `APP_USR-${userId}-a${serie}`;
    const refresh = `TG-${userId}-r${serie}`;
    tokens.set(access, userId);
    refreshes.set(refresh, userId);
    return { access_token: access, refresh_token: refresh, expires_in: 21600, user_id: Number(userId), token_type: 'Bearer' };
  }

  const fetchFalso: typeof fetch = async (entrada, init) => {
    const url = new URL(String(entrada));
    if (url.pathname === '/oauth/token') {
      const corpo = new URLSearchParams(String(init?.body ?? ''));
      if (corpo.get('grant_type') === 'authorization_code') {
        // O "codigo" de teste e CODE-<userId>.
        const userId = String(corpo.get('code')).replace('CODE-', '');
        if (!porUser.has(userId)) return json(400, { error: 'invalid_grant' });
        return json(200, emitir(userId));
      }
      const antigo = String(corpo.get('refresh_token'));
      const userId = refreshes.get(antigo);
      if (!userId || estado.recusarRefresh) return json(400, { error: 'invalid_grant', message: 'refresh token invalido' });
      refreshes.delete(antigo); // uso unico, como no ML
      estado.refreshFeitos++;
      return json(200, emitir(userId));
    }
    const auth = String((init?.headers as any)?.Authorization ?? '').replace('Bearer ', '');
    const userId = tokens.get(auth) ?? null;
    chamadas.push({ url: url.pathname + url.search, userId });
    if (!userId) return json(401, { message: 'invalid access token' });
    const conta = porUser.get(userId)!;
    if (url.pathname === '/users/me') return json(200, { id: Number(userId), nickname: conta.apelido, site_id: 'MLB' });
    let m: RegExpMatchArray | null;
    if ((m = url.pathname.match(/^\/users\/(\d+)\/items\/search$/))) {
      if (m[1] !== userId) return json(403, { message: 'forbidden' });
      const ids = Object.keys(conta.anuncios);
      return json(200, { results: Number(url.searchParams.get('offset')) ? [] : ids, paging: { total: ids.length } });
    }
    if (url.pathname === '/items/bulk') {
      const ids = String(url.searchParams.get('ids')).split(',');
      return json(200, ids.map((id) => (conta.anuncios[id] ? { status_code: 200, body: conta.anuncios[id].item } : { status_code: 403, body: {} })));
    }
    if ((m = url.pathname.match(/^\/seller-promotions\/items\/(\w+)$/)) && init?.method === 'POST') {
      if (!conta.anuncios[m[1]]) return json(403, { message: 'item de outro vendedor' });
      if (estado.recusarAdesao) return json(estado.recusarAdesao.status, estado.recusarAdesao.corpo);
      adesoes.push({ userId, itemId: m[1], corpo: JSON.parse(String(init.body)) });
      return json(201, { price: 90, status: 'pending' });
    }
    if ((m = url.pathname.match(/^\/items\/(\w+)$/))) {
      // dado publico do anuncio: qualquer token le, e o seller_id diz de quem e
      for (const c of porUser.values()) if (c.anuncios[m[1]]) return json(200, { ...c.anuncios[m[1]].item, seller_id: Number(c.userId) });
      return json(404, { message: 'item not found' });
    }
    if ((m = url.pathname.match(/^\/seller-promotions\/items\/(\w+)$/))) {
      return conta.anuncios[m[1]] ? json(200, conta.anuncios[m[1]].promocoes) : json(403, { message: 'item de outro vendedor' });
    }
    if ((m = url.pathname.match(/^\/items\/(\w+)\/sale_price$/))) {
      const a = conta.anuncios[m[1]];
      return a ? json(200, a.precoDeVenda ?? { amount: a.item.price, regular_amount: a.item.price }) : json(403, { message: 'forbidden' });
    }
    if (/^\/sites\/\w+\/listing_prices$/.test(url.pathname)) {
      return json(200, [{ listing_type_id: url.searchParams.get('listing_type_id'), sale_fee_amount: Math.round(Number(url.searchParams.get('price')) * 12) / 100 }]);
    }
    if (/^\/users\/\d+\/shipping_options\/free$/.test(url.pathname)) return json(200, { coverage: { all_country: { list_cost: 20 } } });
    return json(404, { message: 'rota nao simulada' });
  };

  return { fetch: fetchFalso, chamadas, estado, tokens, adesoes };
}

export const CHAVE_DE_TESTE = Buffer.alloc(32, 7).toString('base64');

export async function contextoDeTeste(contas: ContaMlFalsa[] = []) {
  const db = await bancoDeTeste();
  const ml = mlFalso(contas);
  const relogio = { agora: Date.parse('2026-12-10T12:00:00Z') };
  const config = lerConfig({ BASE_URL: 'http://localhost:3020', ML_CLIENT_ID: 'app-teste', ML_CLIENT_SECRET: 'segredo', TOKEN_ENC_KEY: CHAVE_DE_TESTE, DATABASE_URL: 'pglite' });
  /** e-mails que o sistema mandou */
  const emails: Array<{ para: string[]; assunto: string; texto: string; html: string }> = [];
  const ctx: Contexto = { config, db, cofre: criarCofre(CHAVE_DE_TESTE), fetch: ml.fetch, agora: () => relogio.agora, enviarEmail: async (m) => void emails.push(m) };
  return { ctx, ml, relogio, emails };
}
