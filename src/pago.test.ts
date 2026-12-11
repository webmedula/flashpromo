import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server';
import { contextoDeTeste, type ContaMlFalsa } from './teste/ambiente';
import { definirPlano } from './contas/contas';
import { conexoesAtivasDeTodos } from './ml/conexoes';
import { varrer } from './promocoes/varredura';
import { comLucro, lerValor } from './promocoes/custos';
import { situacaoDoPlano } from './planos';

/** Aderir pelo painel, custo/lucro e planos: o que o cliente paga para ter. */

const anuncio = (id: string, titulo: string, preco: number) => ({
  item: { id, title: titulo, price: preco, status: 'active', permalink: `https://ml/${id}`, listing_type_id: 'gold_special', category_id: 'MLB1', shipping: { mode: 'me2', free_shipping: true }, condition: 'new' },
  promocoes: [{ id: `P-${id}`, type: 'DEAL', status: 'candidate', name: 'Campanha', original_price: preco, max_discounted_price: preco * 0.9, min_discounted_price: preco * 0.5 }],
});
const LOJAS: ContaMlFalsa[] = [
  { userId: '111', apelido: 'LOJA_A', anuncios: { MLB1001: anuncio('MLB1001', 'Produto A', 100) } },
  { userId: '222', apelido: 'LOJA_B', anuncios: { MLB2001: anuncio('MLB2001', 'Produto B', 200) } },
];

let amb: Awaited<ReturnType<typeof contextoDeTeste>>;
let app: FastifyInstance;
beforeEach(async () => {
  amb = await contextoDeTeste(LOJAS);
  app = buildServer(amb.ctx);
});

const cookieDe = (res: { headers: Record<string, any> }): string => String(res.headers['set-cookie']).split(';')[0];
const pedir = (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: any) => app.inject({ method, url, headers: { cookie }, payload });

async function clienteCom(email: string, mlUserId: string): Promise<string> {
  const cookie = cookieDe(await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'Fulano', email, senha: 'senha-bem-grande' } }));
  const login = await pedir(cookie, 'GET', '/oauth/ml/login');
  const state = new URL(String(login.headers.location)).searchParams.get('state');
  await pedir(cookie, 'GET', `/oauth/ml/callback?code=CODE-${mlUserId}&state=${state}`);
  const eu = (await pedir(cookie, 'GET', '/api/eu')).json();
  await varrer(amb.ctx, eu.conta.id, eu.conexoesMl[0].id);
  return cookie;
}

const ligarAdesao = (cookie: string) => pedir(cookie, 'POST', '/api/conta/adesao', { habilitar: true, aceito: true });
const simular = (cookie: string, itemId: string) => pedir(cookie, 'POST', '/api/promocoes/simular', { itemId, promocaoId: `P-${itemId}` });

describe('aderir pelo painel', () => {
  it('nasce desligado; ligar exige aceitar o aviso', async () => {
    const a = await clienteCom('a@a.com', '111');
    const sim = (await simular(a, 'MLB1001')).json();
    expect(sim.escritaHabilitada).toBe(false);
    expect((await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).statusCode).toBe(409);
    expect((await pedir(a, 'POST', '/api/conta/adesao', { habilitar: true })).statusCode).toBe(400);
    expect((await ligarAdesao(a)).json()).toEqual({ adesaoHabilitada: true });
    expect(amb.ml.adesoes).toEqual([]);
  });

  it('simula, adere uma vez, registra quem clicou e marca a linha como programada', async () => {
    const a = await clienteCom('a@a.com', '111');
    await ligarAdesao(a);
    const sim = (await simular(a, 'MLB1001')).json();
    expect(sim).toMatchObject({ itemId: 'MLB1001', precoFinal: 90, descontoPercentual: 10, corpo: { promotion_type: 'DEAL', promotion_id: 'P-MLB1001', deal_price: 90 } });
    expect(sim.conta).toMatchObject({ precoAntes: 100, voceRecebeAntes: 68, voceRecebe: 59.2, diferencaPorVenda: -8.8 });
    expect(amb.ml.adesoes).toEqual([]); // simular nao escreve

    expect((await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token })).statusCode).toBe(400); // sem confirmacao
    expect(amb.ml.adesoes).toEqual([]);
    // a tentativa sem confirmacao nao gasta o token
    const r = (await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).json();
    expect(r).toMatchObject({ ok: true, status: 'sucesso', itemId: 'MLB1001', precoFinal: 90 });
    expect(amb.ml.adesoes).toEqual([{ userId: '111', itemId: 'MLB1001', corpo: { promotion_type: 'DEAL', promotion_id: 'P-MLB1001', deal_price: 90 } }]);

    // clique duplo: o token ja foi gasto
    expect((await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).statusCode).toBe(409);
    expect(amb.ml.adesoes).toHaveLength(1);

    const hist = (await pedir(a, 'GET', '/api/promocoes/adesoes')).json();
    expect(hist.itens).toHaveLength(1);
    expect(hist.itens[0]).toMatchObject({ itemId: 'MLB1001', status: 'sucesso', conta: { diferencaPorVenda: -8.8 } });
    const linha = (await amb.ctx.db.query('SELECT usuario_id, resposta_ml FROM adesoes')).rows[0];
    expect(linha.usuario_id).toBeTruthy();
    expect((await pedir(a, 'GET', '/api/promocoes')).json().resultado.itens[0].situacao).toBe('programada');
    expect((await amb.ctx.db.query("SELECT acao FROM auditoria WHERE acao IN ('adesao_ligada', 'adesao')")).rows).toHaveLength(2);
  });

  it('o token da simulacao de um cliente nao serve para outro', async () => {
    const a = await clienteCom('a@a.com', '111');
    const b = await clienteCom('b@b.com', '222');
    await ligarAdesao(a);
    await ligarAdesao(b);
    const sim = (await simular(a, 'MLB1001')).json();
    expect((await pedir(b, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).statusCode).toBe(409);
    expect(amb.ml.adesoes).toEqual([]);
    // e continua valendo para o dono
    expect((await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).json().ok).toBe(true);
    expect((await pedir(b, 'GET', '/api/promocoes/adesoes')).json().itens).toEqual([]);
  });

  it('nao simula anuncio de outro vendedor, e a simulacao vence em 30 minutos', async () => {
    const a = await clienteCom('a@a.com', '111');
    await ligarAdesao(a);
    expect((await simular(a, 'MLB2001')).statusCode).toBe(404);
    expect((await simular(a, 'nao-e-mlb')).statusCode).toBe(400);
    const sim = (await simular(a, 'MLB1001')).json();
    amb.relogio.agora += 31 * 60 * 1000;
    expect((await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).statusCode).toBe(409);
    expect(amb.ml.adesoes).toEqual([]);
  });

  it('preco fora da faixa e barrado na simulacao; recusa do ML volta com o motivo e fica no historico', async () => {
    const a = await clienteCom('a@a.com', '111');
    await ligarAdesao(a);
    const fora = await pedir(a, 'POST', '/api/promocoes/simular', { itemId: 'MLB1001', promocaoId: 'P-MLB1001', preco: 10 });
    expect(fora.statusCode).toBe(400);
    expect(fora.json().mensagem).toMatch(/no minimo R\$ 50/);

    const sim = (await simular(a, 'MLB1001')).json();
    amb.ml.estado.recusarAdesao = { status: 400, corpo: { message: 'Validation error', cause: [{ message: 'item sem estoque' }] } };
    const r = (await pedir(a, 'POST', '/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' })).json();
    expect(r).toMatchObject({ ok: false, status: 'erro' });
    expect(r.mensagem).toContain('item sem estoque');
    expect((await pedir(a, 'GET', '/api/promocoes/adesoes')).json().itens[0].status).toBe('erro');
    expect((await pedir(a, 'GET', '/api/promocoes')).json().resultado.itens[0].situacao).toBe('proposta');
  });
});

describe('custo e lucro', () => {
  it('grava custos colados da planilha e mostra o lucro por venda so do dono', async () => {
    const a = await clienteCom('a@a.com', '111');
    const b = await clienteCom('b@b.com', '222');
    const g = (await pedir(a, 'PUT', '/api/custos', { itens: [{ itemId: 'mlb1001', custo: '40,00' }, { itemId: 'lixo', custo: 5 }, { itemId: 'MLB9999999', custo: 'abc' }] })).json();
    expect(g).toMatchObject({ gravados: 1, apagados: 0 });
    expect(g.recusados).toHaveLength(2);
    expect((await pedir(a, 'PUT', '/api/conta/imposto', { impostoPct: '6' })).json()).toEqual({ impostoPct: 6 });

    const deA = (await pedir(a, 'GET', '/api/promocoes')).json();
    // recebe 59,20 na promocao a R$ 90: 59,20 − 40 − 6% de 90 = 13,80. Hoje: 68 − 40 − 6 = 22.
    expect(deA.resultado.itens[0]).toMatchObject({ custoUnitario: 40, lucroPorVenda: 13.8, lucroHoje: 22, daPrejuizo: false });
    expect(deA.lucro).toMatchObject({ disponivel: true, comCusto: 1, impostoPct: 6 });

    const deB = (await pedir(b, 'GET', '/api/promocoes')).json();
    expect(deB.resultado.itens[0]).toMatchObject({ custoUnitario: null, lucroPorVenda: null, daPrejuizo: null });
    expect((await pedir(b, 'GET', '/api/custos')).json().itens).toEqual([{ itemId: 'MLB2001', titulo: 'Produto B', precoAtual: 200, custo: null }]);

    // apagar o custo
    expect((await pedir(a, 'PUT', '/api/custos', { itens: [{ itemId: 'MLB1001', custo: null }] })).json().apagados).toBe(1);
    expect((await pedir(a, 'GET', '/api/promocoes')).json().resultado.itens[0].lucroPorVenda).toBeNull();
  });

  it('sem imposto mostra o lucro antes do imposto; custo alto vira prejuizo', () => {
    const linha: any = { itemId: 'MLB1', voceRecebe: 50, precoProposto: 90, voceRecebeHoje: 60, precoAtual: 100 };
    expect(comLucro([linha], new Map([['MLB1', 55]]), null)[0]).toMatchObject({ lucroPorVenda: null, lucroAntesDoImposto: -5, lucroHoje: 5, daPrejuizo: true });
    expect(comLucro([linha], new Map(), 6)[0]).toMatchObject({ custoUnitario: null, lucroPorVenda: null, daPrejuizo: null });
  });

  it('le valores como o brasileiro digita', () => {
    expect(lerValor('45,90')).toBe(45.9);
    expect(lerValor('R$ 1.234,56')).toBe(1234.56);
    expect(lerValor('45.90')).toBe(45.9);
    expect(lerValor('')).toBeNull();
    expect(lerValor('abc')).toBeUndefined();
    expect(lerValor(-1)).toBeUndefined();
  });
});

describe('planos', () => {
  it('o Essencial ve as propostas, mas nao adere nem tem lucro', async () => {
    const a = await clienteCom('a@a.com', '111');
    await pedir(a, 'PUT', '/api/custos', { itens: [{ itemId: 'MLB1001', custo: 40 }] });
    await definirPlano(amb.ctx, 'a@a.com', 'essencial', 30);

    const eu = (await pedir(a, 'GET', '/api/eu')).json();
    expect(eu.plano).toMatchObject({ id: 'essencial', precoMensal: 79, aderir: false, lucro: false, vencido: false, diasRestantes: 30 });
    expect(eu.conta.limiteAnuncios).toBe(200);

    const promos = (await pedir(a, 'GET', '/api/promocoes')).json();
    expect(promos.resultado.itens).toHaveLength(1);
    expect(promos.resultado.itens[0].custoUnitario).toBeUndefined();
    for (const [m, url, corpo] of [['POST', '/api/promocoes/simular', { itemId: 'MLB1001' }], ['PUT', '/api/custos', { itens: [] }], ['GET', '/api/custos', undefined], ['POST', '/api/conta/adesao', { habilitar: true, aceito: true }]] as const) {
      const res = await pedir(a, m, url, corpo);
      expect(res.statusCode, url).toBe(402);
      expect(res.json().mensagem).toMatch(/plano Profissional/);
    }
    expect((await pedir(a, 'POST', '/api/promocoes/varrer')).statusCode).toBe(202);
  });

  it('assinatura vencida: continua vendo, mas nao atualiza, nao adere e sai da varredura automatica', async () => {
    const a = await clienteCom('a@a.com', '111');
    await clienteCom('b@b.com', '222');
    await ligarAdesao(a);
    await definirPlano(amb.ctx, 'a@a.com', 'profissional', 30);
    const sim = (await simular(a, 'MLB1001')).json();
    expect((await conexoesAtivasDeTodos(amb.ctx.db, amb.ctx.agora())).map((c) => c.mlUserId)).toEqual(['111', '222']);

    amb.relogio.agora += 31 * 86400000;
    // a sessao tambem vence em 30 dias: entra de novo
    const de = cookieDe(await app.inject({ method: 'POST', url: '/api/login', payload: { email: 'a@a.com', senha: 'senha-bem-grande' } }));
    expect((await pedir(de, 'GET', '/api/eu')).json().plano).toMatchObject({ vencido: true, diasRestantes: 0 });
    expect((await pedir(de, 'GET', '/api/promocoes')).json().resultado.itens).toHaveLength(1);
    for (const [url, corpo] of [['/api/promocoes/varrer', {}], ['/api/promocoes/simular', { itemId: 'MLB1001' }], ['/api/promocoes/aderir', { token: sim.token, confirmacao: 'ADERIR' }]] as const) {
      const res = await pedir(de, 'POST', url, corpo);
      expect(res.statusCode, url).toBe(402);
      expect(res.json().mensagem).toMatch(/assinatura venceu/);
    }
    expect(amb.ml.adesoes).toEqual([]);
    expect((await conexoesAtivasDeTodos(amb.ctx.db, amb.ctx.agora())).map((c) => c.mlUserId)).toEqual(['222']);

    // pagou de novo: volta
    await definirPlano(amb.ctx, 'a@a.com', 'profissional', 30);
    expect((await pedir(de, 'POST', '/api/promocoes/varrer')).statusCode).toBe(202);
  });

  it('raiz mostra a pagina de venda; login e cadastro ficam em /painel', async () => {
    const raiz = await app.inject({ method: 'GET', url: '/' });
    expect(raiz.statusCode).toBe(200);
    expect(raiz.body).toContain('href="/painel?cadastro=1"');
    expect(raiz.body).not.toContain('id="form-entrar"');
    const painel = await app.inject({ method: 'GET', url: '/painel' });
    expect(painel.statusCode).toBe(200);
    expect(painel.headers['cache-control']).toContain('no-store');
    expect(painel.body).toContain('id="form-entrar"');
  });

  it('tabela publica de planos e validacao do comando', async () => {
    const planos = (await app.inject({ method: 'GET', url: '/api/planos' })).json().planos;
    expect(planos.map((p: any) => [p.id, p.precoMensal])).toEqual([['essencial', 79], ['profissional', 149], ['escala', 299]]);
    await expect(definirPlano(amb.ctx, 'ninguem@x.com', 'profissional', 30)).rejects.toThrow(/Nenhum cadastro/);
    await clienteCom('a@a.com', '111');
    await expect(definirPlano(amb.ctx, 'a@a.com', 'ouro', 30)).rejects.toThrow(/Plano desconhecido/);
    expect(situacaoDoPlano('piloto', null, 0)).toMatchObject({ vencido: false, diasRestantes: null });
  });
});
