import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server';
import { contextoDeTeste, type ContaMlFalsa } from './teste/ambiente';
import { definirPlano } from './contas/contas';
import { varrer } from './promocoes/varredura';
import { avaliar, inicioDoDiaEmBrasilia, REGRAS_PADRAO, rodarAdesaoAutomatica, validarRegras, type LinhaComLucro } from './promocoes/adesaoAutomatica';
import { emailDaConta } from './promocoes/emailDiario';

/**
 * Adesao automatica, com o ML de mentira. Conta de cada anuncio (tarifa 12%, frete gratis R$ 20):
 * preco 100, campanha a 90 -> recebe 90 - 10,80 - 20 = 59,20. Com custo 40 e imposto 6% (R$ 5,40),
 * lucro de R$ 13,80 por venda (margem 15,3%).
 */

const anuncio = (id: string, preco = 100, extra: Partial<{ freteGratis: boolean; status: string }> = {}) => ({
  item: {
    id, title: `Produto ${id}`, price: preco, status: extra.status ?? 'active', permalink: `https://ml/${id}`, listing_type_id: 'gold_special', category_id: 'MLB1',
    shipping: { mode: 'me2', free_shipping: extra.freteGratis ?? true }, condition: 'new',
  },
  promocoes: [{ id: `P-${id}`, type: 'DEAL', status: 'candidate', name: 'Campanha', original_price: preco, max_discounted_price: preco * 0.9, min_discounted_price: preco * 0.5 }],
});

let lojas: ContaMlFalsa[];
let amb: Awaited<ReturnType<typeof contextoDeTeste>>;
let app: FastifyInstance;
beforeEach(async () => {
  lojas = [
    // MLB1 bom, MLB2 da prejuizo (custo 70), MLB3 sem custo, MLB4 e MLB5 bons
    { userId: '111', apelido: 'LOJA_A', anuncios: { MLB1: anuncio('MLB1'), MLB2: anuncio('MLB2'), MLB3: anuncio('MLB3'), MLB4: anuncio('MLB4'), MLB5: anuncio('MLB5') } },
    { userId: '222', apelido: 'LOJA_B', anuncios: { MLB9: anuncio('MLB9') } },
  ];
  amb = await contextoDeTeste(lojas);
  app = buildServer(amb.ctx);
});

const cookieDe = (res: { headers: Record<string, any> }): string => String(res.headers['set-cookie']).split(';')[0];
const pedir = (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: any) => app.inject({ method, url, headers: { cookie }, payload });

/** Cliente com a conta do ML ligada, custos (MLB1/4/5 = 40, MLB2 = 70, MLB3 sem) e imposto de 6%. */
async function cliente(email = 'a@a.com', mlUserId = '111'): Promise<{ cookie: string; contaId: string; conexaoId: string }> {
  const cookie = cookieDe(await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'Fulano', email, senha: 'senha-bem-grande' } }));
  const login = await pedir(cookie, 'GET', '/oauth/ml/login');
  const state = new URL(String(login.headers.location)).searchParams.get('state');
  await pedir(cookie, 'GET', `/oauth/ml/callback?code=CODE-${mlUserId}&state=${state}`);
  const eu = (await pedir(cookie, 'GET', '/api/eu')).json();
  await pedir(cookie, 'PUT', '/api/custos', { itens: [{ itemId: 'MLB1', custo: 40 }, { itemId: 'MLB2', custo: 70 }, { itemId: 'MLB4', custo: 40 }, { itemId: 'MLB5', custo: 40 }, { itemId: 'MLB9', custo: 40 }] });
  await pedir(cookie, 'PUT', '/api/conta/imposto', { impostoPct: 6 });
  return { cookie, contaId: eu.conta.id, conexaoId: eu.conexoesMl[0].id };
}

const regras = (cookie: string, corpo: any) => pedir(cookie, 'PUT', '/api/adesao-automatica', corpo);
const estado = async (cookie: string) => (await pedir(cookie, 'GET', '/api/adesao-automatica')).json();
const ligarPainel = (cookie: string) => pedir(cookie, 'POST', '/api/conta/adesao', { habilitar: true, aceito: true });

describe('a decisao (pura)', () => {
  const base = {
    situacao: 'proposta', tipo: 'DEAL', itemId: 'MLB1', statusAnuncio: 'active', semEfeito: false, freteConhecido: true,
    precoProposto: 90, custoUnitario: 40, lucroPorVenda: 13.8, margemPct: 15.3, descontoPercentual: 10,
  } as unknown as LinhaComLucro;
  const r = { ...REGRAS_PADRAO };
  const motivo = (l: Partial<LinhaComLucro>, rr: Partial<typeof r> = {}, imposto: number | null = 6) => avaliar({ ...base, ...l } as LinhaComLucro, { ...r, ...rr }, imposto).motivo;

  it('entra quando tudo bate', () => expect(avaliar(base, r, 6)).toMatchObject({ entra: true, motivo: null }));
  it('nunca entra sem custo, sem imposto, com frete desconhecido ou com prejuizo', () => {
    expect(motivo({ custoUnitario: null, lucroPorVenda: null })).toBe('falta o custo do anúncio');
    expect(motivo({}, {}, null)).toBe('falta informar o imposto (pode ser 0)');
    expect(motivo({ freteConhecido: false })).toContain('frete');
    expect(motivo({ freteConhecido: undefined })).toContain('frete');
    expect(motivo({ lucroPorVenda: -0.01 })).toContain('prejuízo');
    // mesmo com lucro minimo "zero", prejuizo de 1 centavo nao passa
    expect(motivo({ lucroPorVenda: -0.01 }, { lucroMinimo: 0 })).toContain('prejuízo');
  });
  it('lucro minimo, margem minima e desconto maximo', () => {
    expect(motivo({}, { lucroMinimo: 15 })).toContain('abaixo do mínimo de R$ 15,00');
    expect(motivo({}, { margemMinima: 20 })).toContain('margem de 15,3% abaixo');
    expect(motivo({}, { descontoMaximo: 5 })).toContain('desconto de 10% acima do máximo de 5%');
    expect(motivo({}, { lucroMinimo: 13.8, margemMinima: 15, descontoMaximo: 10 })).toBeNull();
  });
  it('tipo, listas de anuncios e o que nao e proposta ficam fora do alcance (nao aparecem no registro)', () => {
    expect(avaliar(base, { ...r, tipos: ['SMART'] }, 6).foraDoAlcance).toBe(true);
    expect(avaliar(base, { ...r, anunciosExcluidos: ['MLB1'] }, 6).foraDoAlcance).toBe(true);
    expect(avaliar(base, { ...r, anunciosIncluidos: ['MLB7'] }, 6).foraDoAlcance).toBe(true);
    expect(avaliar(base, { ...r, anunciosIncluidos: ['MLB1'] }, 6).entra).toBe(true);
    expect(avaliar({ ...base, situacao: 'ativa' } as LinhaComLucro, r, 6).foraDoAlcance).toBe(true);
    expect(motivo({ semEfeito: true })).toContain('sem efeito');
    expect(motivo({ statusAnuncio: 'paused' })).toContain('paused');
  });
  it('valida as regras vindas do painel', () => {
    expect(validarRegras({ modo: 'simulacao', lucroMinimo: '5,50', margemMinima: '', anunciosExcluidos: 'MLB-1, mlb2\nMLB3' })).toMatchObject({
      lucroMinimo: 5.5, margemMinima: null, anunciosExcluidos: ['MLB1', 'MLB2', 'MLB3'],
    });
    expect(() => validarRegras({ modo: 'turbo' })).toThrow('Modo invalido');
    expect(() => validarRegras({ lucroMinimo: '-3' })).toThrow('Lucro minimo');
    expect(() => validarRegras({ descontoMaximo: 0 })).toThrow('Desconto maximo');
    expect(() => validarRegras({ margemMinima: 100 })).toThrow('Margem minima');
    expect(() => validarRegras({ tipos: ['PRICE_DISCOUNT'] })).toThrow('nao sabe aderir');
    expect(() => validarRegras({ modo: 'ligado', tipos: [] })).toThrow('ao menos um tipo');
    expect(() => validarRegras({ limiteDiario: 0 })).toThrow('Limite por dia');
    expect(() => validarRegras({ anunciosIncluidos: 'abc' })).toThrow('nao e um codigo');
  });
  it('dia de Brasilia', () => {
    expect(new Date(inicioDoDiaEmBrasilia(Date.parse('2026-12-11T02:00:00Z'))).toISOString()).toBe('2026-12-10T03:00:00.000Z');
    expect(new Date(inicioDoDiaEmBrasilia(Date.parse('2026-12-11T04:00:00Z'))).toISOString()).toBe('2026-12-11T03:00:00.000Z');
  });
});

describe('adesao automatica com o ML de mentira', () => {
  it('nasce desligada: a varredura nao faz nada', async () => {
    const a = await cliente();
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    const e = await estado(a.cookie);
    expect(e).toMatchObject({ disponivel: true, regras: { modo: 'desligado', limiteDiario: 10 }, registros: [] });
    expect(amb.ml.adesoes).toEqual([]);
  });

  it('modo simulacao: registra o que faria e o que pulou, sem tocar no ML, e nao repete no mesmo dia', async () => {
    const a = await cliente();
    expect((await regras(a.cookie, { modo: 'simulacao' })).statusCode).toBe(200);
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toEqual([]);
    const e = await estado(a.cookie);
    const por = (item: string) => e.registros.filter((r: any) => r.itemId === item).map((r: any) => [r.resultado, r.motivo]);
    expect(por('MLB1')).toEqual([['simulada', null]]);
    expect(por('MLB2')[0][0]).toBe('pulada');
    expect(por('MLB2')[0][1]).toContain('prejuízo');
    expect(por('MLB3')).toEqual([['pulada', 'falta o custo do anúncio']]);
    expect(e.registros.find((r: any) => r.itemId === 'MLB1')).toMatchObject({ precoFinal: 90, lucro: 13.8 });
    expect(e.usadasHoje).toBe(3);
    const total = e.registros.length;

    amb.relogio.agora += 3600 * 1000;
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect((await estado(a.cookie)).registros).toHaveLength(total);
  });

  it('ligar de verdade exige o "aderir pelo painel" ligado e o aceite', async () => {
    const a = await cliente();
    expect((await regras(a.cookie, { modo: 'ligado' })).statusCode).toBe(409);
    await ligarPainel(a.cookie);
    expect((await regras(a.cookie, { modo: 'ligado' })).statusCode).toBe(400);
    const ok = (await regras(a.cookie, { modo: 'ligado', aceito: true })).json();
    expect(ok.regras.modo).toBe('ligado');
    expect(ok.regras.ligadaEm).toBeTruthy();
    // desligar o "aderir pelo painel" para a automatica junto
    await pedir(a.cookie, 'POST', '/api/conta/adesao', { habilitar: false });
    expect((await estado(a.cookie)).regras.modo).toBe('desligado');
  });

  it('ligada: adere no ML so no que passa nas regras, registra tudo e nao tenta de novo', async () => {
    const a = await cliente();
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true, anunciosExcluidos: 'MLB5' });
    await varrer(amb.ctx, a.contaId, a.conexaoId);

    expect(amb.ml.adesoes.map((x) => x.itemId).sort()).toEqual(['MLB1', 'MLB4']);
    expect(amb.ml.adesoes[0]).toMatchObject({ userId: '111', corpo: { promotion_type: 'DEAL', deal_price: 90 } });
    const hist = (await pedir(a.cookie, 'GET', '/api/promocoes/adesoes')).json().itens;
    expect(hist.map((h: any) => [h.itemId, h.origem, h.status]).sort()).toEqual([['MLB1', 'automatica', 'sucesso'], ['MLB4', 'automatica', 'sucesso']]);
    const e = await estado(a.cookie);
    expect(e.registros.filter((r: any) => r.resultado === 'aderida').map((r: any) => r.itemId).sort()).toEqual(['MLB1', 'MLB4']);
    expect(e.registros.some((r: any) => r.itemId === 'MLB5')).toBe(false); // lista "nunca estes"
    expect(e.usadasHoje).toBe(2);

    // O ML de mentira continua mostrando as candidatas: a proxima varredura nao tenta de novo.
    amb.relogio.agora += 6 * 3600 * 1000;
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toHaveLength(2);

    // e o e-mail do dia conta o que foi feito
    const email = await emailDaConta(amb.ctx, { id: a.contaId, nome: 'Loja A', plano: 'piloto', impostoPct: 6 });
    expect(email?.assunto).toBe('Entrei em 2 promoção(ões) por você no Mercado Livre');
    expect(email?.texto).toContain('ENTREI SOZINHO EM 2 PROMOÇÃO(ÕES)');
    expect(email?.texto).toContain('lucro R$ 13,80 por venda');
  });

  it('respeita o limite por dia e volta a contar no dia seguinte (Brasilia)', async () => {
    const a = await cliente();
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true, limiteDiario: 2 });
    await varrer(amb.ctx, a.contaId, a.conexaoId); // 10/12 9h de Brasilia
    expect(amb.ml.adesoes).toHaveLength(2);
    amb.relogio.agora += 3 * 3600 * 1000;
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toHaveLength(2);
    amb.relogio.agora = Date.parse('2026-12-11T03:30:00Z'); // 11/12 0h30 de Brasilia
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toHaveLength(3); // MLB1, MLB4, MLB5: as tres boas
  });

  it('recusa do ML fica registrada e nao vira tentativa repetida', async () => {
    const a = await cliente();
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true, anunciosIncluidos: ['MLB1'] });
    amb.ml.estado.recusarAdesao = { status: 400, corpo: { message: 'item sem estoque', cause: [] } };
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    const e = await estado(a.cookie);
    expect(e.registros.map((r: any) => [r.itemId, r.resultado])).toEqual([['MLB1', 'recusada']]);
    expect(e.registros[0].motivo).toContain('item sem estoque');
    amb.ml.estado.recusarAdesao = null;
    amb.relogio.agora += 6 * 3600 * 1000;
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toEqual([]);
  });

  it('se o preco mudou no ML desde a leitura, nao entra', async () => {
    const a = await cliente();
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true, anunciosIncluidos: ['MLB1'] });
    lojas[0].anuncios.MLB1.promocoes[0].max_discounted_price = 60; // a campanha agora pede R$ 60
    const r = await rodarAdesaoAutomatica(amb.ctx, a.contaId, a.conexaoId);
    expect(r).toMatchObject({ aderidas: 0, puladas: 1 });
    expect(amb.ml.adesoes).toEqual([]);
    expect((await estado(a.cookie)).registros[0].motivo).toBe('no preço que o ML vai aplicar (R$ 60,00): daria prejuízo (−R$ 10,80 por venda)');
  });

  it('o ML vai aplicar outro preco: refaz a conta nele e entra se continuar passando', async () => {
    // oferta pronta (SMART): a faixa vai ate 90, mas o preco da oferta e 95 (desconto menor, mais lucro)
    lojas[0].anuncios.MLB1.promocoes = [{ id: 'P-S', type: 'SMART', status: 'candidate', offer_id: 'OFF-1', price: 95, max_discounted_price: 90, original_price: 100, meli_percentage: 2 }];
    const a = await cliente();
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true, anunciosIncluidos: ['MLB1'] });
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toEqual([{ userId: '111', itemId: 'MLB1', corpo: { promotion_type: 'SMART', promotion_id: 'P-S', offer_id: 'OFF-1' } }]);
    // 95 + 2 (ML banca 2% de 100) - 11,40 - 20 = 65,60; - 40 - 5,70 = 19,90
    expect((await estado(a.cookie)).registros[0]).toMatchObject({ resultado: 'aderida', precoFinal: 95, lucro: 19.9 });
  });

  it('anuncio com frete gratis cujo frete o ML nao informou: nao entra', async () => {
    const fetchOriginal = amb.ctx.fetch;
    amb.ctx.fetch = async (u, init) => (String(u).includes('shipping_options/free') ? new Response('{}', { status: 500 }) : fetchOriginal(u, init));
    const a = await cliente();
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true, anunciosIncluidos: ['MLB1'] });
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toEqual([]);
    expect((await estado(a.cookie)).registros[0].motivo).toContain('frete');
  });

  it('pausar tudo: qualquer usuario, na hora; a proxima varredura nao adere', async () => {
    const a = await cliente();
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true });
    expect((await pedir(a.cookie, 'POST', '/api/adesao-automatica/pausar')).json().regras.modo).toBe('desligado');
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(amb.ml.adesoes).toEqual([]);
  });

  it('plano sem o recurso: nao liga; plano vencido: a rodada para', async () => {
    const a = await cliente();
    await definirPlano(amb.ctx, 'a@a.com', 'profissional', 30);
    const r = await regras(a.cookie, { modo: 'simulacao' });
    expect(r.statusCode).toBe(402);
    expect(r.json().mensagem).toContain('plano Escala');
    expect((await estado(a.cookie)).disponivel).toBe(false);
    // desligar e pausar continuam liberados
    expect((await regras(a.cookie, { modo: 'desligado' })).statusCode).toBe(200);

    await definirPlano(amb.ctx, 'a@a.com', 'escala', 1);
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true });
    amb.relogio.agora += 2 * 86400000;
    expect(await rodarAdesaoAutomatica(amb.ctx, a.contaId, a.conexaoId)).toMatchObject({ parada: 'plano nao inclui ou assinatura vencida' });
    expect(amb.ml.adesoes).toEqual([]);
  });

  it('cada conta so mexe na propria: regras e registros separados', async () => {
    const a = await cliente('a@a.com', '111');
    const b = await cliente('b@b.com', '222');
    await ligarPainel(a.cookie);
    await regras(a.cookie, { modo: 'ligado', aceito: true });
    await varrer(amb.ctx, b.contaId, b.conexaoId);
    expect(amb.ml.adesoes).toEqual([]); // B nao ligou nada
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    expect(new Set(amb.ml.adesoes.map((x) => x.userId))).toEqual(new Set(['111']));
    expect((await estado(b.cookie)).registros).toEqual([]);
  });

  it('previa: mostra o que entraria com a regra digitada, sem chamar o ML nem gravar', async () => {
    const a = await cliente();
    await varrer(amb.ctx, a.contaId, a.conexaoId);
    const chamadasAntes = amb.ml.chamadas.length;
    const p = (await pedir(a.cookie, 'POST', '/api/adesao-automatica/previa', { lucroMinimo: 10, anunciosExcluidos: ['MLB4'] })).json();
    expect(p.entram.map((x: any) => x.itemId).sort()).toEqual(['MLB1', 'MLB5']);
    expect(p.deFora.map((x: any) => [x.itemId, x.motivo]).sort()).toEqual([
      ['MLB2', 'daria prejuízo (−R$ 16,20 por venda)'],
      ['MLB3', 'falta o custo do anúncio'],
    ]);
    expect(amb.ml.chamadas.length).toBe(chamadasAntes);
    expect((await estado(a.cookie)).regras.modo).toBe('desligado');
  });

  it('so o dono muda as regras', async () => {
    const a = await cliente();
    const u = (await amb.ctx.db.query("SELECT id FROM usuarios WHERE email = 'a@a.com'")).rows[0];
    await amb.ctx.db.query("UPDATE usuarios SET papel = 'membro' WHERE id = $1", [u.id]);
    expect((await regras(a.cookie, { modo: 'simulacao' })).statusCode).toBe(403);
    expect((await pedir(a.cookie, 'POST', '/api/adesao-automatica/pausar')).statusCode).toBe(200);
  });

  describe('varias propostas no mesmo anuncio (o caso da tela do ML)', () => {
    const dezembro = { start_date: '2026-12-01T03:00:00Z', finish_date: '2027-01-04T03:00:00Z' };
    const ofertas = (doDia: { start_date: string; finish_date: string }) => [
      { id: 'P-DEAL', type: 'DEAL', status: 'candidate', name: 'O melhor de todos os dias', original_price: 229.99, max_discounted_price: 218.49, min_discounted_price: 150, ...dezembro },
      { id: 'P-COPART', type: 'MARKETPLACE_CAMPAIGN', status: 'candidate', name: 'Com reducao de tarifas', original_price: 229.99, max_discounted_price: 217.11, price: 217.11, meli_percentage: 3, ...dezembro },
      { id: 'P-DOD', type: 'DOD', status: 'candidate', name: 'Oferta do dia', original_price: 229.99, max_discounted_price: 207, min_discounted_price: 150, ...doDia },
    ];
    const lanterna = (doDia: { start_date: string; finish_date: string }) => {
      lojas[0].anuncios = { MLB7: { ...anuncio('MLB7', 229.99), promocoes: ofertas(doDia) } };
    };
    const custo100 = async (cookie: string) => pedir(cookie, 'PUT', '/api/custos', { itens: [{ itemId: 'MLB7', custo: 100 }] });

    it('entra so na melhor; as piores no mesmo periodo ficam de fora com o motivo', async () => {
      lanterna({ start_date: '2026-12-24T03:00:00Z', finish_date: '2026-12-25T03:00:00Z' });
      const a = await cliente();
      await custo100(a.cookie);
      await ligarPainel(a.cookie);
      await regras(a.cookie, { modo: 'ligado', aceito: true });
      await varrer(amb.ctx, a.contaId, a.conexaoId);
      expect(amb.ml.adesoes.map((x) => x.corpo.promotion_id)).toEqual(['P-COPART']);
      const regs = (await estado(a.cookie)).registros.filter((r: any) => r.itemId === 'MLB7');
      expect(regs.find((r: any) => r.promocaoId === 'P-COPART').resultado).toBe('aderida');
      for (const id of ['P-DEAL', 'P-DOD']) {
        const r = regs.find((x: any) => x.promocaoId === id);
        expect(r.resultado).toBe('pulada');
        expect(r.motivo).toContain('já tem uma opção melhor no mesmo período (Com reducao de tarifas');
      }
      // na proxima leitura a melhor aparece como programada: as piores continuam de fora
      lojas[0].anuncios.MLB7.promocoes[1].status = 'pending';
      amb.relogio.agora += 6 * 3600 * 1000;
      await varrer(amb.ctx, a.contaId, a.conexaoId);
      expect(amb.ml.adesoes).toHaveLength(1);
    });

    it('uma pior com periodo que nao encontra o da melhor tambem entra', async () => {
      lanterna({ start_date: '2027-01-10T03:00:00Z', finish_date: '2027-01-11T03:00:00Z' });
      const a = await cliente();
      await custo100(a.cookie);
      await ligarPainel(a.cookie);
      await regras(a.cookie, { modo: 'ligado', aceito: true });
      await varrer(amb.ctx, a.contaId, a.conexaoId);
      expect(amb.ml.adesoes.map((x) => x.corpo.promotion_id)).toEqual(['P-COPART', 'P-DOD']);
    });

    it('previa: mostra a melhor, as piores e os tipos que a regra deixou de fora', async () => {
      lanterna({ start_date: '2026-12-24T03:00:00Z', finish_date: '2026-12-25T03:00:00Z' });
      const a = await cliente();
      await custo100(a.cookie);
      await varrer(amb.ctx, a.contaId, a.conexaoId);
      const p = (await pedir(a.cookie, 'POST', '/api/adesao-automatica/previa', { tipos: ['DEAL', 'DOD'] })).json();
      expect(p.entram.map((x: any) => x.nome)).toEqual(['O melhor de todos os dias']);
      expect(p.deFora.map((x: any) => [x.nome, x.motivo])).toEqual([
        ['Oferta do dia', expect.stringContaining('já tem uma opção melhor no mesmo período (O melhor de todos os dias')],
        ['Com reducao de tarifas', 'tipo "Campanha co-participada (ML banca parte)" não está marcado nas regras'],
      ]);
    });
  });
});
