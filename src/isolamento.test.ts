import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server';
import { contextoDeTeste, type ContaMlFalsa } from './teste/ambiente';
import { tokenValido } from './ml/conexoes';
import { varrer } from './promocoes/varredura';

/**
 * O TESTE QUE NAO PODE QUEBRAR: um cliente nunca ve nem mexe em dado de outro.
 * Sobe o servidor inteiro com um Postgres em memoria e um Mercado Livre de mentira com duas lojas.
 */

const anuncio = (id: string, titulo: string, preco: number) => ({
  item: { id, title: titulo, price: preco, status: 'active', permalink: `https://ml/${id}`, listing_type_id: 'gold_special', category_id: 'MLB1', shipping: { mode: 'me2', free_shipping: true }, condition: 'new' },
  promocoes: [{ id: `P-${id}`, type: 'DEAL', status: 'candidate', name: `Campanha de ${titulo}`, original_price: preco, max_discounted_price: preco * 0.9, min_discounted_price: preco * 0.5 }],
});

const LOJAS: ContaMlFalsa[] = [
  { userId: '111', apelido: 'LOJA_A', anuncios: { MLB1001: anuncio('MLB1001', 'Produto da loja A', 100), MLB1002: anuncio('MLB1002', 'Outro da loja A', 50) } },
  { userId: '222', apelido: 'LOJA_B', anuncios: { MLB2001: anuncio('MLB2001', 'Produto da loja B', 200) } },
  { userId: '333', apelido: 'LOJA_C', anuncios: {} },
];

let amb: Awaited<ReturnType<typeof contextoDeTeste>>;
let app: FastifyInstance;

beforeEach(async () => {
  amb = await contextoDeTeste(LOJAS);
  app = buildServer(amb.ctx);
});

const cookieDe = (res: { headers: Record<string, any> }): string => String(res.headers['set-cookie']).split(';')[0];

async function cadastrar(email: string, nome = 'Fulano'): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome, email, senha: 'senha-bem-grande' } });
  expect(res.statusCode).toBe(201);
  return cookieDe(res);
}

async function estadoDoOauth(cookie: string): Promise<string> {
  const res = await app.inject({ method: 'GET', url: '/oauth/ml/login', headers: { cookie } });
  expect(res.statusCode).toBe(302);
  const destino = new URL(String(res.headers.location));
  expect(destino.origin + destino.pathname).toBe('https://auth.mercadolivre.com.br/authorization');
  expect(destino.searchParams.get('client_id')).toBe('app-teste');
  return destino.searchParams.get('state')!;
}

/** Faz o caminho inteiro de conectar o ML e espera a primeira varredura. Devolve o id da conexao. */
async function conectarMl(cookie: string, mlUserId: string): Promise<string> {
  const state = await estadoDoOauth(cookie);
  const res = await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-${mlUserId}&state=${state}`, headers: { cookie } });
  expect(res.statusCode).toBe(302);
  expect(res.headers.location).toBe('/painel?ml=conectado');
  const eu = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie } })).json();
  const conexao = eu.conexoesMl.find((c: any) => c.mlUserId === mlUserId);
  await varrer(amb.ctx, eu.conta.id, conexao.id); // a mesma que o callback disparou em segundo plano
  return conexao.id;
}

describe('isolamento entre clientes', () => {
  it('cada cliente ve so as proprias propostas, lidas com o proprio token', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');
    await conectarMl(a, '111');
    await conectarMl(b, '222');

    const deA = (await app.inject({ method: 'GET', url: '/api/promocoes', headers: { cookie: a } })).json();
    const deB = (await app.inject({ method: 'GET', url: '/api/promocoes', headers: { cookie: b } })).json();

    expect(deA.conexao.apelido).toBe('LOJA_A');
    expect(deA.resultado.itens.map((i: any) => i.itemId).sort()).toEqual(['MLB1001', 'MLB1002']);
    expect(deB.conexao.apelido).toBe('LOJA_B');
    expect(deB.resultado.itens.map((i: any) => i.itemId)).toEqual(['MLB2001']);
    expect(JSON.stringify(deA)).not.toContain('loja B');
    expect(JSON.stringify(deB)).not.toContain('loja A');

    // A conta veio do motor: 10% de desconto num anuncio de R$ 100, tarifa de 12%, frete gratis de R$ 20.
    const linha = deA.resultado.itens.find((i: any) => i.itemId === 'MLB1001');
    expect(linha).toMatchObject({ situacao: 'proposta', precoProposto: 90, voceRecebeHoje: 68, voceRecebe: 59.2, diferencaPorVenda: -8.8 });

    // No ML de mentira, nenhum anuncio foi lido com o token do outro cliente.
    for (const c of amb.ml.chamadas) {
      if (c.url.includes('MLB100')) expect(c.userId).toBe('111');
      if (c.url.includes('MLB2001')) expect(c.userId).toBe('222');
    }
  });

  it('cliente A nao le, nao varre e nao desconecta a conexao do cliente B', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');
    await conectarMl(a, '111');
    const conexaoDeB = await conectarMl(b, '222');

    expect((await app.inject({ method: 'GET', url: `/api/promocoes?conexao=${conexaoDeB}`, headers: { cookie: a } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/promocoes/varrer', headers: { cookie: a }, payload: { conexao: conexaoDeB } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/ml/conexoes/${conexaoDeB}`, headers: { cookie: a } })).statusCode).toBe(404);
    const contaDeA = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json().conta.id;
    await expect(tokenValido(amb.ctx, contaDeA, conexaoDeB)).rejects.toThrow(/nao encontrada/);

    // A conexao de B continua inteira.
    const deB = (await app.inject({ method: 'GET', url: '/api/promocoes', headers: { cookie: b } })).json();
    expect(deB.resultado.itens).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/api/ml/conexoes', headers: { cookie: a } })).json().conexoes).toHaveLength(1);
  });

  it('a mesma conta do ML nao pode ser ligada a dois cadastros', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');
    await conectarMl(a, '111');
    const state = await estadoDoOauth(b);
    const res = await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-111&state=${state}`, headers: { cookie: b } });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('ja esta ligada a outro cadastro');
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: b } })).json().conexoesMl).toEqual([]);
  });

  it('o "state" do OAuth e de quem pediu, vale uma vez e vence', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');

    // state pedido por A, usado na sessao de B: recusado, e nada e conectado em lugar nenhum
    const deA = await estadoDoOauth(a);
    expect((await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-222&state=${deA}`, headers: { cookie: b } })).statusCode).toBe(403);
    // ...e o state ja foi gasto: nem A consegue reusar
    expect((await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-111&state=${deA}`, headers: { cookie: a } })).statusCode).toBe(400);

    // state inventado
    expect((await app.inject({ method: 'GET', url: '/oauth/ml/callback?code=CODE-111&state=inventado', headers: { cookie: a } })).statusCode).toBe(400);

    // state vencido (11 minutos depois)
    const velho = await estadoDoOauth(a);
    amb.relogio.agora += 11 * 60 * 1000;
    expect((await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-111&state=${velho}`, headers: { cookie: a } })).statusCode).toBe(400);

    expect((await amb.ctx.db.query('SELECT count(*)::int AS n FROM conexoes_ml')).rows[0].n).toBe(0);
    // sem estar logado, o callback so manda para a tela de entrar
    const semLogin = await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-111&state=x` });
    expect(semLogin.headers.location).toBe('/painel?entrar=1');
  });

  it('o plano de 1 conta do ML recusa a segunda; reconectar a mesma e permitido', async () => {
    const a = await cadastrar('a@lojaa.com');
    const id = await conectarMl(a, '111');
    const state = await estadoDoOauth(a);
    const res = await app.inject({ method: 'GET', url: `/oauth/ml/callback?code=CODE-333&state=${state}`, headers: { cookie: a } });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('permite 1 conta');
    expect(await conectarMl(a, '111')).toBe(id);
  });

  it('apagar a conta apaga tudo dela e nada do vizinho', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');
    await conectarMl(a, '111');
    await conectarMl(b, '222');

    expect((await app.inject({ method: 'DELETE', url: '/api/conta', headers: { cookie: a }, payload: { senha: 'errada-errada' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: '/api/conta', headers: { cookie: a }, payload: { senha: 'senha-bem-grande' } })).statusCode).toBe(200);

    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).statusCode).toBe(401);
    const contaDeB = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: b } })).json().conta.id;
    expect((await amb.ctx.db.query('SELECT id FROM contas')).rows).toEqual([{ id: contaDeB }]);
    for (const tabela of ['usuarios', 'sessoes', 'conexoes_ml', 'varreduras', 'auditoria']) {
      const donos = (await amb.ctx.db.query(`SELECT DISTINCT conta_id FROM ${tabela}`)).rows;
      expect(donos, tabela).toEqual([{ conta_id: contaDeB }]);
    }
    expect((await app.inject({ method: 'GET', url: '/api/promocoes', headers: { cookie: b } })).json().resultado.itens).toHaveLength(1);
    // A conta do ML de A ficou livre para um novo cadastro.
    const c = await cadastrar('novo@lojaa.com');
    await conectarMl(c, '111');
  });

  it('toda tabela com dado de cliente tem conta_id obrigatorio, com apagar em cascata', async () => {
    const tabelas = (await amb.ctx.db.query<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'")).rows.map((r) => r.t);
    const deCliente = tabelas.filter((t) => t !== 'contas' && t !== 'migracoes');
    expect(deCliente.length).toBeGreaterThanOrEqual(6);
    for (const t of deCliente) {
      const col = (await amb.ctx.db.query("SELECT is_nullable FROM information_schema.columns WHERE table_name = $1 AND column_name = 'conta_id'", [t])).rows[0];
      expect(col?.is_nullable, `${t}.conta_id`).toBe('NO');
      const fk = (
        await amb.ctx.db.query(
          `SELECT count(*)::int AS n FROM pg_constraint c
            WHERE c.conrelid = $1::regclass AND c.contype = 'f' AND c.confdeltype = 'c'
              AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) AND a.attname = 'conta_id')`,
          [t],
        )
      ).rows[0];
      expect(fk.n, `${t}: chave estrangeira de conta_id com ON DELETE CASCADE`).toBeGreaterThan(0);
    }
  });

  it('o banco recusa uma varredura de um cliente presa a conexao de outro', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');
    await conectarMl(a, '111');
    const conexaoDeB = await conectarMl(b, '222');
    const contaDeA = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json().conta.id;
    await expect(amb.ctx.db.query("INSERT INTO varreduras (conta_id, conexao_id, status) VALUES ($1, $2, 'ok')", [contaDeA, conexaoDeB])).rejects.toThrow();
  });
});

describe('tokens do ML', () => {
  it('ficam cifrados no banco e nunca saem pela API', async () => {
    const a = await cadastrar('a@lojaa.com');
    await conectarMl(a, '111');
    const linha = (await amb.ctx.db.query('SELECT * FROM conexoes_ml')).rows[0];
    expect(JSON.stringify(linha)).not.toMatch(/APP_USR|TG-111/);
    expect(linha.access_token_cifrado).toMatch(/^v1\./);
    for (const url of ['/api/eu', '/api/ml/conexoes', '/api/promocoes']) {
      const corpo = (await app.inject({ method: 'GET', url, headers: { cookie: a } })).body;
      expect(corpo, url).not.toMatch(/APP_USR|TG-111|cifrado/);
    }
  });

  it('token cifrado copiado para a linha de outro cliente nao funciona', async () => {
    const a = await cadastrar('a@lojaa.com');
    const b = await cadastrar('b@lojab.com');
    await conectarMl(a, '111');
    const conexaoDeB = await conectarMl(b, '222');
    await amb.ctx.db.query(
      `UPDATE conexoes_ml SET access_token_cifrado = (SELECT access_token_cifrado FROM conexoes_ml WHERE ml_user_id = '111') WHERE ml_user_id = '222'`,
    );
    const contaDeB = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: b } })).json().conta.id;
    await expect(tokenValido(amb.ctx, contaDeB, conexaoDeB)).rejects.toThrow();
  });

  it('renova uma vez so quando vence, mesmo com chamadas ao mesmo tempo', async () => {
    const a = await cadastrar('a@lojaa.com');
    const id = await conectarMl(a, '111');
    const conta = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json().conta.id;
    const antes = await tokenValido(amb.ctx, conta, id);
    expect(amb.ml.estado.refreshFeitos).toBe(0);

    amb.relogio.agora += 7 * 3600 * 1000; // o token do ML vale 6h
    const novos = await Promise.all([tokenValido(amb.ctx, conta, id), tokenValido(amb.ctx, conta, id), tokenValido(amb.ctx, conta, id)]);
    expect(amb.ml.estado.refreshFeitos).toBe(1);
    expect(new Set(novos).size).toBe(1);
    expect(novos[0]).not.toBe(antes);
    expect(await tokenValido(amb.ctx, conta, id)).toBe(novos[0]);
    expect(amb.ml.estado.refreshFeitos).toBe(1);
  });

  it('refresh recusado pelo ML marca a conexao como desconectada, sem apagar o resto', async () => {
    const a = await cadastrar('a@lojaa.com');
    const id = await conectarMl(a, '111');
    const conta = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json().conta.id;
    amb.relogio.agora += 7 * 3600 * 1000;
    amb.ml.estado.recusarRefresh = true;
    await expect(tokenValido(amb.ctx, conta, id)).rejects.toThrow(/conectada de novo/);

    const eu = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json();
    expect(eu.conexoesMl[0]).toMatchObject({ status: 'desconectada', motivoDesconexao: 'invalid_grant' });
    expect((await app.inject({ method: 'POST', url: '/api/promocoes/varrer', headers: { cookie: a } })).statusCode).toBe(409);
    // As propostas da ultima varredura continuam visiveis, e reconectar devolve a mesma conexao.
    expect((await app.inject({ method: 'GET', url: '/api/promocoes', headers: { cookie: a } })).json().resultado.itens).toHaveLength(2);
    amb.ml.estado.recusarRefresh = false;
    expect(await conectarMl(a, '111')).toBe(id);
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a } })).json().conexoesMl[0].status).toBe('ativa');
  });
});

describe('cadastro, login e sessao', () => {
  it('sem sessao, toda rota de dado responde 401', async () => {
    const rotas: Array<['GET' | 'POST' | 'DELETE', string]> = [
      ['GET', '/api/eu'], ['GET', '/api/ml/conexoes'], ['GET', '/api/promocoes'], ['POST', '/api/promocoes/varrer'],
      ['DELETE', '/api/ml/conexoes/00000000-0000-0000-0000-000000000000'], ['DELETE', '/api/conta'],
    ];
    for (const [method, url] of rotas) {
      expect((await app.inject({ method, url })).statusCode, `${method} ${url}`).toBe(401);
      expect((await app.inject({ method, url, headers: { cookie: 'pr_sessao=inventado' } })).statusCode, `${method} ${url}`).toBe(401);
    }
    expect((await app.inject({ method: 'GET', url: '/oauth/ml/login' })).headers.location).toBe('/painel?entrar=1');
  });

  it('cookie de sessao e HttpOnly e SameSite; login, logout e sessao vencida', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'Ana', email: 'Ana@Loja.com ', senha: 'senha-bem-grande', nomeDaLoja: 'Loja da Ana' } });
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    const token = cookieDe(res).split('=')[1];
    expect(JSON.stringify((await amb.ctx.db.query('SELECT * FROM sessoes')).rows)).not.toContain(token);

    const eu = (await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: cookieDe(res) } })).json();
    expect(eu.usuario.email).toBe('ana@loja.com');
    expect(eu.conta).toMatchObject({ nome: 'Loja da Ana', adesaoHabilitada: false });

    expect((await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'Outra', email: 'ana@loja.com', senha: 'senha-bem-grande' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { email: 'ana@loja.com', senha: 'senha-errada' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { email: 'ninguem@loja.com', senha: 'senha-errada' } })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { email: 'ANA@loja.com', senha: 'senha-bem-grande' } });
    expect(login.statusCode).toBe(200);

    const c = cookieDe(login);
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: c } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: c } })).statusCode).toBe(401);

    // a primeira sessao (do cadastro) vence em 30 dias
    amb.relogio.agora += 31 * 86400000;
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: cookieDe(res) } })).statusCode).toBe(401);
  });

  it('valida o cadastro e nao devolve hash de senha', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'X', email: 'sem-arroba', senha: 'senha-bem-grande' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'X', email: 'x@x.com', senha: 'curta' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/cadastro', payload: { email: 'x@x.com', senha: 'senha-bem-grande' } })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/cadastro', payload: { nome: 'X', email: 'x@x.com', senha: 'senha-bem-grande' } });
    expect(ok.body).not.toMatch(/scrypt|senha/i);
  });

  it('escrita vinda de outro site e recusada (CSRF)', async () => {
    const a = await cadastrar('a@lojaa.com');
    const res = await app.inject({ method: 'POST', url: '/api/promocoes/varrer', headers: { cookie: a, origin: 'https://site-malicioso.com' } });
    expect(res.statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: a, origin: 'http://localhost:3020' } });
    expect(ok.statusCode).toBe(200);
  });

  it('muitas tentativas de senha no mesmo e-mail sao travadas', async () => {
    await cadastrar('a@lojaa.com');
    let ultimo = 0;
    for (let i = 0; i < 11; i++) {
      ultimo = (await app.inject({ method: 'POST', url: '/api/login', payload: { email: 'a@lojaa.com', senha: 'x' } })).statusCode;
    }
    expect(ultimo).toBe(429);
  });
});
