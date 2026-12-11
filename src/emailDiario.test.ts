import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server';
import { contextoDeTeste, type ContaMlFalsa } from './teste/ambiente';
import { definirPlano } from './contas/contas';
import { rodarEmailDiario } from './promocoes/emailDiario';
import { diaEHoraDeBrasilia, montarEmail, montarResumo, valeAPena } from './promocoes/resumoDiario';
import { varrer } from './promocoes/varredura';

const AGORA = Date.parse('2026-12-10T12:00:00Z'); // 9h em Brasilia
const linha = (o: any): any => ({
  itemId: 'MLB1', titulo: 'Sensor', tipo: 'DEAL', promocaoId: 'P-1', rotulo: 'Campanha do ML', nome: 'Natal', situacao: 'proposta', precoAtual: 100, precoProposto: 95,
  voceRecebe: 71.6, voceRecebeHoje: 68, diferencaPorVenda: 3.6, mlBanca: 8, vistaPrimeiroEm: '2026-12-10T08:00:00Z', fim: null, prazoParaAderir: null, ...o,
});

describe('resumo do dia (puro)', () => {
  it('separa novas, prazo acabando, terminando e prejuizo', () => {
    const r = montarResumo(
      {
        itens: [
          linha({}),
          linha({ itemId: 'MLB2', vistaPrimeiroEm: '2026-12-01T00:00:00Z', prazoParaAderir: '2026-12-12T03:00:00Z' }),
          linha({ itemId: 'MLB3', vistaPrimeiroEm: '2026-12-01T00:00:00Z', prazoParaAderir: '2026-12-30T03:00:00Z' }), // antiga e sem pressa: fora
          linha({ itemId: 'MLB4', situacao: 'ativa', vistaPrimeiroEm: '2026-11-01T00:00:00Z', fim: '2026-12-11T03:00:00Z' }),
          linha({ itemId: 'MLB5', diferencaPorVenda: -9 }), // tira dinheiro da venda: fora
          linha({ itemId: 'MLB6', daPrejuizo: true, lucroPorVenda: -4 }),
          linha({ itemId: 'MLB7', semEfeito: true }),
        ],
        semPromocao: [{}, {}] as any,
      },
      AGORA,
    );
    expect(r.novas.map((l) => l.itemId)).toEqual(['MLB1']);
    expect(r.prazoAcabando.map((l) => l.itemId)).toEqual(['MLB2']);
    expect(r.terminando.map((l) => l.itemId)).toEqual(['MLB4']);
    expect(r.comPrejuizo.map((l) => l.itemId)).toEqual(['MLB6']);
    expect(r.semPromocao).toBe(2);

    const e = montarEmail(r, { nomeDoProduto: 'FlashPromo', nomeDaLoja: 'Loja <A>', painelUrl: 'https://painel' })!;
    expect(e.assunto).toBe('2 promoção(ões) do Mercado Livre valem a pena hoje');
    expect(e.texto).toContain('R$ 100,00 → R$ 95,00, ML banca R$ 8,00');
    expect(e.texto).toContain('Você recebe R$ 71,60 (+R$ 3,60 por venda)');
    expect(e.texto).toContain('Até 12/12');
    expect(e.texto).toContain('2 anúncio(s) seus estão sem promoção nenhuma');
    expect(e.html).toContain('Loja &#60;A&#62;');
    expect(e.html).not.toContain('<A>');
  });

  it('sem novidade nao ha e-mail', () => {
    const r = montarResumo({ itens: [linha({ vistaPrimeiroEm: '2026-12-01T00:00:00Z' }), linha({ itemId: 'MLB5', diferencaPorVenda: -9 })], semPromocao: [] }, AGORA);
    expect(montarEmail(r, { nomeDoProduto: 'x', nomeDaLoja: 'y', painelUrl: 'z' })).toBeNull();
    expect(valeAPena(linha({ diferencaPorVenda: null }))).toBe(false);
  });

  it('dia e hora de Brasilia', () => {
    expect(diaEHoraDeBrasilia(Date.parse('2026-12-11T02:30:00Z'))).toEqual({ dia: '2026-12-10', hora: 23 });
    expect(diaEHoraDeBrasilia(AGORA)).toEqual({ dia: '2026-12-10', hora: 9 });
  });
});

const anuncio = (id: string, titulo: string) => ({
  item: { id, title: titulo, price: 100, status: 'active', permalink: `https://ml/${id}`, listing_type_id: 'gold_special', category_id: 'MLB1', shipping: { mode: 'me2', free_shipping: true }, condition: 'new' },
  promocoes: [{ id: `P-${id}`, type: 'MARKETPLACE_CAMPAIGN', status: 'candidate', name: 'Natal', original_price: 100, max_discounted_price: 95, min_discounted_price: 60, meli_percentage: 8 }],
});
const LOJAS: ContaMlFalsa[] = [
  { userId: '111', apelido: 'LOJA_A', anuncios: { MLB1001: anuncio('MLB1001', 'Produto secreto da A') } },
  { userId: '222', apelido: 'LOJA_B', anuncios: { MLB2001: anuncio('MLB2001', 'Produto secreto da B') } },
];

describe('envio do e-mail diario', () => {
  let amb: Awaited<ReturnType<typeof contextoDeTeste>>;
  let app: FastifyInstance;
  beforeEach(async () => {
    amb = await contextoDeTeste(LOJAS);
    app = buildServer(amb.ctx);
  });
  const cookieDe = (res: { headers: Record<string, any> }): string => String(res.headers['set-cookie']).split(';')[0];
  async function clienteCom(email: string, mlUserId: string): Promise<string> {
    const cookie = cookieDe(await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'Fulano', email, senha: 'senha-bem-grande', nomeDaLoja: `Loja ${mlUserId}` } }));
    const login = await app.inject({ method: 'GET', url: '/oauth/ml/login', headers: { cookie } });
    const state = new URL(String(login.headers.location)).searchParams.get('state');
    await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-${mlUserId}&state=${state}`, headers: { cookie } });
    const eu = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie } })).json();
    await varrer(amb.ctx, eu.conta.id, eu.conexoesMl[0].id);
    return cookie;
  }

  it('cada cliente recebe so o proprio resumo, uma vez por dia, depois das 8h', async () => {
    await clienteCom('a@a.com', '111');
    await clienteCom('b@b.com', '222');

    amb.relogio.agora = Date.parse('2026-12-10T10:30:00Z'); // 7h30 em Brasilia: cedo
    expect(await rodarEmailDiario(amb.ctx)).toMatchObject({ enviados: 0 });
    amb.relogio.agora = Date.parse('2026-12-10T12:30:00Z');
    expect(await rodarEmailDiario(amb.ctx)).toEqual({ enviados: 2, semNovidade: 0, falhas: 0 });

    const deA = amb.emails.find((e) => e.para[0] === 'a@a.com')!;
    const deB = amb.emails.find((e) => e.para[0] === 'b@b.com')!;
    expect(deA.para).toEqual(['a@a.com']);
    expect(deA.texto).toContain('Produto secreto da A');
    expect(deA.texto + deA.html).not.toContain('secreto da B');
    expect(deB.texto + deB.html).not.toContain('secreto da A');
    expect(deA.assunto).toBe('1 promoção(ões) do Mercado Livre valem a pena hoje');
    expect(deA.texto).toContain('Loja 111');

    // de novo no mesmo dia: nada
    expect(await rodarEmailDiario(amb.ctx)).toMatchObject({ enviados: 0 });
    expect(amb.emails).toHaveLength(2);

    // dia seguinte, sem proposta nova (a mesma ja foi avisada): nao manda e-mail vazio
    amb.relogio.agora += 86400000;
    expect(await rodarEmailDiario(amb.ctx)).toEqual({ enviados: 0, semNovidade: 2, falhas: 0 });
    expect(amb.emails).toHaveLength(2);
  });

  it('desligado no painel ou com a assinatura vencida, nao recebe', async () => {
    const a = await clienteCom('a@a.com', '111');
    await clienteCom('b@b.com', '222');
    expect((await app.inject({ method: 'POST', url: '/api/conta/email-diario', headers: { cookie: a }, payload: { ligar: false } })).json()).toEqual({ emailDiario: false });
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json().conta.emailDiario).toBe(false);
    await definirPlano(amb.ctx, 'b@b.com', 'essencial', 1);
    amb.relogio.agora += 2 * 3600 * 1000;
    expect(await rodarEmailDiario(amb.ctx)).toMatchObject({ enviados: 1 }); // B ainda em dia
    amb.relogio.agora += 2 * 86400000;
    await app.inject({ method: 'POST', url: '/api/conta/email-diario', headers: { cookie: a }, payload: { ligar: false } });
    expect(await rodarEmailDiario(amb.ctx)).toEqual({ enviados: 0, semNovidade: 0, falhas: 0 });
    expect(amb.emails.map((e) => e.para[0])).toEqual(['b@b.com']);
  });

  it('previa e envio de teste sao so da propria conta; falha de envio nao repete o e-mail', async () => {
    const a = await clienteCom('a@a.com', '111');
    await clienteCom('b@b.com', '222');
    const previa = (await app.inject({ method: 'GET', url: '/api/email-diario/previa', headers: { cookie: a } })).json();
    expect(previa.email.texto).toContain('secreto da A');
    expect(previa.email.texto).not.toContain('secreto da B');
    expect((await app.inject({ method: 'GET', url: '/api/email-diario/previa' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/email-diario/enviar-teste', headers: { cookie: a } })).json()).toEqual({ enviado: true });
    expect(amb.emails).toHaveLength(1);
    expect(amb.emails[0].para).toEqual(['a@a.com']);

    amb.ctx.enviarEmail = async () => { throw new Error('SMTP fora do ar'); };
    expect(await rodarEmailDiario(amb.ctx)).toEqual({ enviados: 0, semNovidade: 0, falhas: 2 });
    amb.ctx.enviarEmail = async (m) => void amb.emails.push(m);
    expect(await rodarEmailDiario(amb.ctx)).toMatchObject({ enviados: 0 });
  });
});
