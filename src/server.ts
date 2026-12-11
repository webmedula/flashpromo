import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Contexto } from './contexto';
import { logger } from './logger';
import { abrirSessao, apagarConta, autenticar, cadastrar, definirAdesao, ErroDeUso, exigirAssinaturaEmDia, exigirRecurso, fecharSessao, lerSessao, registrarAuditoria, type Sessao } from './contas/contas';
import { PLANOS } from './planos';
import { emailDaConta, enviarTeste } from './promocoes/emailDiario';
import { aderir, historicoDeAdesoes, simularAdesao } from './promocoes/adesao';
import { gravarRegras, lerRegras, pausar, previa, registrosAuto, TIPOS_PARA_O_PAINEL, usadasHoje } from './promocoes/adesaoAutomatica';
import { comLucro, gravarCustos, gravarImposto, lerCustos } from './promocoes/custos';
import { concluirConexao, desconectar, ehUuid, iniciarConexao, lerConexao, listarConexoes, type ConexaoMl } from './ml/conexoes';
import { ultimaVarredura, ultimoResultado, varrer } from './promocoes/varredura';

const COOKIE = 'pr_sessao';

function cookieDaRequisicao(req: FastifyRequest): string | null {
  const bruto = req.headers.cookie;
  if (!bruto) return null;
  for (const parte of bruto.split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === COOKIE) return decodeURIComponent(parte.slice(i + 1).trim());
  }
  return null;
}

/** Trava simples contra tentativa de senha em massa: N tentativas por chave numa janela. Em memoria (1 processo). */
export function criarLimitador(max: number, janelaMs: number, agora: () => number) {
  const usos = new Map<string, number[]>();
  return (chave: string): boolean => {
    const t = agora();
    const lista = (usos.get(chave) ?? []).filter((x) => t - x < janelaMs);
    if (lista.length >= max) {
      usos.set(chave, lista);
      return false;
    }
    lista.push(t);
    usos.set(chave, lista);
    if (usos.size > 10000) for (const [k, v] of usos) if (!v.some((x) => t - x < janelaMs)) usos.delete(k);
    return true;
  };
}

/** O que o painel pode saber de uma conexao. Token nenhum sai daqui, nem cifrado. */
const conexaoParaPainel = (c: ConexaoMl) => ({
  id: c.id,
  mlUserId: c.mlUserId,
  apelido: c.apelido,
  status: c.status,
  motivoDesconexao: c.motivoDesconexao,
  conectadaEm: c.conectadaEm,
});

const html = (titulo: string, texto: string) =>
  `<!doctype html><meta charset="utf-8"><title>${titulo}</title><body style="font-family:system-ui;max-width:520px;margin:80px auto;padding:0 20px"><h1 style="font-size:20px">${titulo}</h1><p>${texto}</p><p><a href="/painel">Voltar ao painel</a></p>`;

const escapar = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function buildServer(ctx: Contexto): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 1024 * 1024 });
  const origemEsperada = new URL(ctx.config.baseUrl).origin;
  const podeTentar = criarLimitador(10, 15 * 60 * 1000, ctx.agora);

  // Corpo JSON vazio = ausente (POST sem corpo para disparar acao).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const texto = (body as string).trim();
    if (!texto) return done(null, undefined);
    try {
      done(null, JSON.parse(texto));
    } catch (err) {
      (err as any).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  app.register(fastifyStatic, {
    root: path.join(__dirname, '..', 'public'),
    prefix: '/',
    setHeaders: (res, caminho) => {
      if (caminho.endsWith('.html')) res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    },
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    // Escrita so vinda da propria pagina: o cookie ja e SameSite=Lax, e o navegador manda Origin em todo
    // POST/DELETE. Origin de outro site e recusada (CSRF). Sem Origin (curl, testes) passa: nao ha cookie de vitima.
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.url.startsWith('/api/')) {
      const origem = req.headers.origin;
      if (origem && origem !== origemEsperada) {
        return reply.code(403).send({ mensagem: 'Origem nao permitida.' });
      }
    }
  });

  function porCookie(reply: FastifyReply, token: string, expiraEm: number): void {
    const partes = [`${COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Expires=${new Date(expiraEm).toUTCString()}`];
    if (ctx.config.producao || origemEsperada.startsWith('https://')) partes.push('Secure');
    reply.header('Set-Cookie', partes.join('; '));
  }

  /** Quem esta logado, ou responde 401. TODA rota com dado de cliente comeca por aqui. */
  async function exigirSessao(req: FastifyRequest, reply: FastifyReply): Promise<Sessao | null> {
    const sessao = await lerSessao(ctx, cookieDaRequisicao(req));
    if (!sessao) reply.code(401).send({ mensagem: 'Entre na sua conta para continuar.' });
    return sessao;
  }

  /** A conexao pedida (ou a unica da conta), sempre dentro da conta de quem esta logado. */
  async function conexaoDaSessao(sessao: Sessao, pedida: unknown): Promise<ConexaoMl> {
    if (pedida != null && pedida !== '') {
      const c = ehUuid(pedida) ? await lerConexao(ctx.db, sessao.conta.id, pedida) : null;
      if (!c) throw new ErroDeUso(404, 'Conta do Mercado Livre nao encontrada.');
      return c;
    }
    const todas = await listarConexoes(ctx.db, sessao.conta.id);
    if (!todas.length) throw new ErroDeUso(409, 'Conecte a sua conta do Mercado Livre para ver as promocoes.');
    return todas[0];
  }

  // Raiz = pagina de venda (public/index.html). O painel (login, cadastro e app) fica em /painel.
  app.get('/painel', async (_req, reply) => {
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    return reply.sendFile('painel.html');
  });

  app.get('/health', async () => {
    let banco = true;
    try {
      await ctx.db.query('SELECT 1');
    } catch {
      banco = false;
    }
    return { status: banco ? 'ok' : 'degradado', service: 'flashpromo', version: ctx.config.appVersion, banco, mlAppConfigurado: !!ctx.config.mlClientId, node: process.version };
  });

  // ---------------------------------------------------------------- cadastro e login

  app.post('/api/cadastro', async (req, reply) => {
    if (!podeTentar(`cadastro:${req.ip}`)) throw new ErroDeUso(429, 'Muitas tentativas. Espere alguns minutos e tente de novo.');
    const usuario = await cadastrar(ctx, (req.body as any) || {});
    const s = await abrirSessao(ctx, usuario);
    porCookie(reply, s.token, s.expiraEm);
    reply.code(201);
    return { usuario: { id: usuario.id, email: usuario.email, nome: usuario.nome } };
  });

  app.post('/api/login', async (req, reply) => {
    const b = (req.body as any) || {};
    if (!podeTentar(`login:${req.ip}`) || !podeTentar(`login:${String(b.email ?? '').toLowerCase().slice(0, 254)}`)) {
      throw new ErroDeUso(429, 'Muitas tentativas. Espere alguns minutos e tente de novo.');
    }
    const usuario = await autenticar(ctx, b);
    const s = await abrirSessao(ctx, usuario);
    await registrarAuditoria(ctx.db, usuario.contaId, usuario.id, 'login');
    porCookie(reply, s.token, s.expiraEm);
    return { usuario: { id: usuario.id, email: usuario.email, nome: usuario.nome } };
  });

  app.post('/api/logout', async (req, reply) => {
    await fecharSessao(ctx, cookieDaRequisicao(req));
    porCookie(reply, '', 0);
    return { ok: true };
  });

  app.get('/api/eu', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    const conexoes = await listarConexoes(ctx.db, sessao.conta.id);
    return {
      usuario: { id: sessao.usuario.id, email: sessao.usuario.email, nome: sessao.usuario.nome, papel: sessao.usuario.papel },
      conta: { id: sessao.conta.id, nome: sessao.conta.nome, limiteAnuncios: sessao.conta.limiteAnuncios, adesaoHabilitada: sessao.conta.adesaoHabilitada, impostoPct: sessao.conta.impostoPct, emailDiario: sessao.conta.emailDiario },
      emailConfigurado: !!ctx.enviarEmail,
      plano: {
        id: sessao.plano.plano.id,
        nome: sessao.plano.plano.nome,
        precoMensal: sessao.plano.plano.precoMensal,
        aderir: sessao.plano.plano.aderir,
        lucro: sessao.plano.plano.lucro,
        aderirAutomatico: sessao.plano.plano.aderirAutomatico,
        vencido: sessao.plano.vencido,
        assinaturaAte: sessao.plano.assinaturaAte,
        diasRestantes: sessao.plano.diasRestantes,
      },
      conexoesMl: conexoes.map(conexaoParaPainel),
      mlAppConfigurado: !!ctx.config.mlClientId,
    };
  });

  app.delete('/api/conta', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    await apagarConta(ctx, sessao, (req.body as any)?.senha);
    porCookie(reply, '', 0);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Mercado Livre (por cliente)

  app.get('/oauth/ml/login', async (req, reply) => {
    const sessao = await lerSessao(ctx, cookieDaRequisicao(req));
    if (!sessao) return reply.redirect('/painel?entrar=1');
    try {
      return reply.redirect(await iniciarConexao(ctx, sessao));
    } catch (err: any) {
      return reply.code(err instanceof ErroDeUso ? err.status : 500).type('text/html').send(html('Nao foi possivel conectar', escapar(err?.message || 'Erro interno')));
    }
  });

  app.get('/oauth/ml/callback', async (req, reply) => {
    const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
    const sessao = await lerSessao(ctx, cookieDaRequisicao(req));
    if (!sessao) return reply.redirect('/painel?entrar=1');
    if (error) return reply.redirect('/painel?ml=recusado');
    try {
      const conexao = await concluirConexao(ctx, sessao, { code, state });
      // Primeira varredura ja em segundo plano: o painel acompanha pelo andamento.
      varrer(ctx, sessao.conta.id, conexao.id).catch((err) => logger.warn('[VARREDURA] Falha na primeira varredura:', err?.message || err));
      return reply.redirect('/painel?ml=conectado');
    } catch (err: any) {
      if (!(err instanceof ErroDeUso)) logger.error('[ML OAUTH] Falha no callback:', err?.message || err);
      return reply
        .code(err instanceof ErroDeUso ? err.status : 500)
        .type('text/html')
        .send(html('Nao foi possivel conectar o Mercado Livre', escapar(err instanceof ErroDeUso ? err.message : 'Erro interno. Tente de novo.')));
    }
  });

  app.get('/api/ml/conexoes', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    return { conexoes: (await listarConexoes(ctx.db, sessao.conta.id)).map(conexaoParaPainel) };
  });

  app.delete('/api/ml/conexoes/:id', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    if (!(await desconectar(ctx, sessao, (req.params as { id: string }).id))) throw new ErroDeUso(404, 'Conta do Mercado Livre nao encontrada.');
    return { ok: true };
  });

  // ---------------------------------------------------------------- promocoes (por cliente)

  app.get('/api/promocoes', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    const conexao = await conexaoDaSessao(sessao, (req.query as { conexao?: string }).conexao);
    const [ultimo, andamento] = await Promise.all([ultimoResultado(ctx.db, sessao.conta.id, conexao.id), ultimaVarredura(ctx.db, sessao.conta.id, conexao.id)]);
    if (!ultimo) return { conexao: conexaoParaPainel(conexao), varredura: andamento, resultado: null, lucro: { disponivel: false } };
    const { vistas: _v, ...resultado } = ultimo.resultado;
    // Lucro por venda: so no plano que inclui, e so para linha com custo informado.
    const comLucroLiberado = sessao.plano.plano.lucro;
    const custos = comLucroLiberado ? await lerCustos(ctx.db, sessao.conta.id) : new Map<string, number>();
    return {
      conexao: conexaoParaPainel(conexao),
      varredura: andamento,
      resultado: comLucroLiberado ? { ...resultado, itens: comLucro(resultado.itens, custos, sessao.conta.impostoPct) } : resultado,
      lucro: { disponivel: comLucroLiberado, comCusto: custos.size, impostoPct: comLucroLiberado ? sessao.conta.impostoPct : null },
    };
  });

  app.post('/api/promocoes/varrer', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    exigirAssinaturaEmDia(sessao);
    const conexao = await conexaoDaSessao(sessao, (req.body as any)?.conexao);
    if (conexao.status !== 'ativa') throw new ErroDeUso(409, 'A conta do Mercado Livre precisa ser conectada de novo.');
    varrer(ctx, sessao.conta.id, conexao.id).catch((err) => logger.warn('[VARREDURA] Falha:', err?.message || err));
    reply.code(202);
    return { mensagem: 'Varredura iniciada.' };
  });

  // ---------------------------------------------------------------- aderir (unica escrita no ML)

  app.post('/api/conta/adesao', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    return { adesaoHabilitada: await definirAdesao(ctx, sessao, (req.body as any) || {}) };
  });

  /** Simula: rele no ML, monta o pedido e devolve a conta + token. Nao escreve nada no ML. */
  app.post('/api/promocoes/simular', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    const b = (req.body as any) || {};
    const conexao = await conexaoDaSessao(sessao, b.conexao);
    if (conexao.status !== 'ativa') throw new ErroDeUso(409, 'A conta do Mercado Livre precisa ser conectada de novo.');
    return simularAdesao(ctx, sessao, conexao, { itemId: b.itemId, promocaoId: b.promocaoId, tipo: b.tipo, preco: b.preco, estoque: b.estoque });
  });

  /** Adere de verdade: token da simulacao + confirmacao "ADERIR" + adesao ligada na conta. */
  app.post('/api/promocoes/aderir', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    // Recusa do ML volta com 200 + ok:false e o motivo, para o painel mostrar.
    const r = await aderir(ctx, sessao, (req.body as any) || {}, (id) => lerConexao(ctx.db, sessao.conta.id, id));
    return { ok: r.status === 'sucesso', ...r, mensagem: r.erro };
  });

  app.get('/api/promocoes/adesoes', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    return { adesaoHabilitada: sessao.conta.adesaoHabilitada, itens: await historicoDeAdesoes(ctx.db, sessao.conta.id) };
  });

  // ---------------------------------------------------------------- adesao automatica (plano Escala)

  /** Regras, o que foi usado do limite hoje e o registro do que o sistema fez sozinho. */
  app.get('/api/adesao-automatica', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    const regras = await lerRegras(ctx.db, sessao.conta.id);
    const comCusto = (await ctx.db.query('SELECT count(*)::int AS n FROM custos WHERE conta_id = $1', [sessao.conta.id])).rows[0]?.n ?? 0;
    return {
      disponivel: sessao.plano.plano.aderirAutomatico && !sessao.plano.vencido,
      regras,
      adesaoHabilitada: sessao.conta.adesaoHabilitada,
      impostoPct: sessao.conta.impostoPct,
      comCusto: Number(comCusto),
      usadasHoje: await usadasHoje(ctx.db, sessao.conta.id, regras.modo, ctx.agora()),
      tipos: TIPOS_PARA_O_PAINEL,
      registros: await registrosAuto(ctx.db, sessao.conta.id, { limite: 200 }),
    };
  });

  app.put('/api/adesao-automatica', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    return { regras: await gravarRegras(ctx, sessao, (req.body as any) || {}) };
  });

  /** Pausar tudo: qualquer usuario da conta, a qualquer momento (inclusive com o plano vencido). */
  app.post('/api/adesao-automatica/pausar', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    await pausar(ctx, sessao);
    return { regras: await lerRegras(ctx.db, sessao.conta.id) };
  });

  /** Com estas regras, o que da ultima leitura entraria. Nao chama o ML nem grava nada. */
  app.post('/api/adesao-automatica/previa', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    exigirRecurso(sessao, 'aderirAutomatico');
    return previa(ctx, sessao, (req.body as any) || {});
  });

  // ---------------------------------------------------------------- custo e lucro

  app.get('/api/custos', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    exigirRecurso(sessao, 'lucro');
    const custos = await lerCustos(ctx.db, sessao.conta.id);
    // Lista os anuncios da ultima leitura (com e sem promocao) para o cliente preencher o custo de cada um.
    const anuncios = new Map<string, { itemId: string; titulo: string | null; precoAtual: number | null }>();
    for (const c of await listarConexoes(ctx.db, sessao.conta.id)) {
      const r = (await ultimoResultado(ctx.db, sessao.conta.id, c.id))?.resultado;
      for (const l of [...(r?.itens ?? []), ...(r?.semPromocao ?? [])]) if (!anuncios.has(l.itemId)) anuncios.set(l.itemId, { itemId: l.itemId, titulo: l.titulo, precoAtual: l.precoAtual });
    }
    for (const id of custos.keys()) if (!anuncios.has(id)) anuncios.set(id, { itemId: id, titulo: null, precoAtual: null });
    return { impostoPct: sessao.conta.impostoPct, itens: [...anuncios.values()].map((a) => ({ ...a, custo: custos.get(a.itemId) ?? null })) };
  });

  app.put('/api/custos', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    exigirRecurso(sessao, 'lucro');
    return gravarCustos(ctx.db, sessao.conta.id, (req.body as any)?.itens);
  });

  app.put('/api/conta/imposto', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    exigirRecurso(sessao, 'lucro');
    return { impostoPct: await gravarImposto(ctx.db, sessao.conta.id, (req.body as any)?.impostoPct) };
  });

  // ---------------------------------------------------------------- e-mail diario

  app.post('/api/conta/email-diario', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    const ligar = (req.body as any)?.ligar === true;
    await ctx.db.query('UPDATE contas SET email_diario = $1 WHERE id = $2', [ligar, sessao.conta.id]);
    await registrarAuditoria(ctx.db, sessao.conta.id, sessao.usuario.id, ligar ? 'email_diario_ligado' : 'email_diario_desligado');
    return { emailDiario: ligar };
  });

  /** Como ficaria o e-mail de hoje desta conta (ou null, se nao ha novidade). */
  app.get('/api/email-diario/previa', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    return { email: await emailDaConta(ctx, { id: sessao.conta.id, nome: sessao.conta.nome, plano: sessao.plano.plano.id, impostoPct: sessao.conta.impostoPct }) };
  });

  app.post('/api/email-diario/enviar-teste', async (req, reply) => {
    const sessao = await exigirSessao(req, reply);
    if (!sessao) return;
    if (!podeTentar(`email-teste:${sessao.conta.id}`)) throw new ErroDeUso(429, 'Muitos testes seguidos. Espere alguns minutos.');
    return enviarTeste(ctx, sessao);
  });

  /** Tabela de planos (publica): o painel e a pagina de precos leem daqui. */
  app.get('/api/planos', async () => ({ planos: Object.values(PLANOS).filter((p) => p.id !== 'piloto') }));

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ mensagem: 'Nao encontrado.' });
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ErroDeUso) return reply.code(err.status).send({ mensagem: err.message });
    const status = Number(err?.statusCode) || 500;
    if (status >= 500) logger.error('Erro nao tratado:', err?.message, err?.stack);
    // Erro interno nunca devolve o texto cru: pode ter SQL ou dado de outro cliente.
    reply.code(status).send({ mensagem: status >= 500 ? 'Erro interno.' : err?.message || 'Requisicao invalida.' });
  });

  return app;
}
