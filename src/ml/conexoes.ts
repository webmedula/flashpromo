import type { Contexto } from '../contexto';
import type { Db } from '../db/db';
import { ErroDeUso, registrarAuditoria, type Sessao } from '../contas/contas';
import { hashDoToken, tokenAleatorio } from '../seguranca/cripto';
import { logger } from '../logger';

/**
 * LOGIN DO MERCADO LIVRE POR CLIENTE.
 *
 * No ml-analytics da MCS existe um unico login do ML, num arquivo (data/ml-token.json). Aqui cada
 * cliente (conta) autoriza o aplicativo do produto na conta dele do ML, e os tokens ficam na tabela
 * `conexoes_ml`, cifrados, um por conta do ML. Toda funcao daqui recebe o `contaId` e so enxerga
 * as conexoes dele.
 */

export class MlDesconectado extends ErroDeUso {
  constructor(mensagem = 'A conta do Mercado Livre precisa ser conectada de novo.') {
    super(409, mensagem);
    this.name = 'MlDesconectado';
  }
}

export interface ConexaoMl {
  id: string;
  contaId: string;
  mlUserId: string;
  apelido: string | null;
  siteId: string | null;
  status: 'ativa' | 'desconectada';
  motivoDesconexao: string | null;
  conectadaEm: string;
  accessExpiraEm: number | null;
}

const CAMPOS = 'id, conta_id, ml_user_id, apelido, site_id, status, motivo_desconexao, conectada_em, access_expira_em';

const iso = (v: unknown): string => new Date(v as any).toISOString();

function daLinha(r: any): ConexaoMl {
  return {
    id: r.id,
    contaId: r.conta_id,
    mlUserId: String(r.ml_user_id),
    apelido: r.apelido ?? null,
    siteId: r.site_id ?? null,
    status: r.status,
    motivoDesconexao: r.motivo_desconexao ?? null,
    conectadaEm: iso(r.conectada_em),
    accessExpiraEm: r.access_expira_em ? new Date(r.access_expira_em).getTime() : null,
  };
}

const contextoDoToken = (mlUserId: string, qual: 'access' | 'refresh') => `ml:${mlUserId}:${qual}`;

export async function listarConexoes(db: Db, contaId: string): Promise<ConexaoMl[]> {
  return (await db.query(`SELECT ${CAMPOS} FROM conexoes_ml WHERE conta_id = $1 ORDER BY conectada_em`, [contaId])).rows.map(daLinha);
}

export async function lerConexao(db: Db, contaId: string, conexaoId: string): Promise<ConexaoMl | null> {
  if (!ehUuid(conexaoId)) return null;
  const r = (await db.query(`SELECT ${CAMPOS} FROM conexoes_ml WHERE conta_id = $1 AND id = $2`, [contaId, conexaoId])).rows[0];
  return r ? daLinha(r) : null;
}

export function ehUuid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

/**
 * Conexoes ativas de TODOS os clientes com a assinatura em dia: so a varredura em segundo plano usa
 * (ela varre uma conta por vez). Assinatura vencida = a conta para de ser varrida.
 */
export async function conexoesAtivasDeTodos(db: Db, agora: number): Promise<ConexaoMl[]> {
  const campos = CAMPOS.split(', ').map((c) => `m.${c}`).join(', ');
  return (
    await db.query(
      `SELECT ${campos} FROM conexoes_ml m JOIN contas c ON c.id = m.conta_id
        WHERE m.status = 'ativa' AND (c.assinatura_ate IS NULL OR c.assinatura_ate > $1) ORDER BY m.conectada_em`,
      [new Date(agora).toISOString()],
    )
  ).rows.map(daLinha);
}

// ---------------------------------------------------------------- autorizacao (OAuth)

const ESTADO_VALE_MS = 10 * 60 * 1000;

/** Comeca a autorizacao: guarda um "state" preso a conta e ao usuario e devolve o endereco do ML. */
export async function iniciarConexao(ctx: Contexto, sessao: Sessao): Promise<string> {
  if (!ctx.config.mlClientId) throw new ErroDeUso(503, 'O aplicativo do Mercado Livre ainda nao foi configurado neste servidor.');
  const estado = tokenAleatorio();
  await ctx.db.query('INSERT INTO oauth_estados (estado_hash, conta_id, usuario_id, expira_em) VALUES ($1, $2, $3, $4)', [
    hashDoToken(estado),
    sessao.conta.id,
    sessao.usuario.id,
    new Date(ctx.agora() + ESTADO_VALE_MS).toISOString(),
  ]);
  const url = new URL(ctx.config.mlAuthUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', ctx.config.mlClientId);
  url.searchParams.set('redirect_uri', ctx.config.mlRedirectUri);
  url.searchParams.set('state', estado);
  return url.toString();
}

async function pedirToken(ctx: Contexto, corpo: Record<string, string>): Promise<{ ok: boolean; status: number; data: any }> {
  const res = await ctx.fetch(ctx.config.mlTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: ctx.config.mlClientId, client_secret: ctx.config.mlClientSecret, ...corpo }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const data: any = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/**
 * Volta do ML: confere o "state" (existe, nao venceu, e de quem esta logado), troca o codigo por
 * token e grava a conexao na conta de quem pediu.
 */
export async function concluirConexao(ctx: Contexto, sessao: Sessao, entrada: { code?: string; state?: string }): Promise<ConexaoMl> {
  if (!entrada.code || !entrada.state) throw new ErroDeUso(400, 'Resposta incompleta do Mercado Livre. Tente conectar de novo.');
  // Uso unico: o state sai do banco ao ser lido, valendo ou nao.
  const estado = (
    await ctx.db.query('DELETE FROM oauth_estados WHERE estado_hash = $1 RETURNING conta_id, usuario_id, expira_em', [hashDoToken(entrada.state)])
  ).rows[0];
  if (!estado || new Date(estado.expira_em).getTime() <= ctx.agora()) {
    throw new ErroDeUso(400, 'O pedido de conexao venceu ou ja foi usado. Tente conectar de novo.');
  }
  // O state e de outra conta: alguem tentando pendurar a conta do ML dele no cadastro de outra pessoa (ou o contrario).
  if (estado.conta_id !== sessao.conta.id || estado.usuario_id !== sessao.usuario.id) {
    throw new ErroDeUso(403, 'Este pedido de conexao foi iniciado em outro cadastro. Entre na sua conta e tente de novo.');
  }

  const t = await pedirToken(ctx, { grant_type: 'authorization_code', redirect_uri: ctx.config.mlRedirectUri, code: entrada.code });
  if (!t.ok || !t.data?.access_token || !t.data?.refresh_token || t.data?.user_id == null) {
    logger.warn(`[ML OAUTH] Troca do codigo recusada (${t.status}): ${JSON.stringify(t.data?.message ?? t.data?.error ?? null)}`);
    throw new ErroDeUso(502, 'O Mercado Livre nao aceitou a autorizacao. Tente conectar de novo.');
  }
  const mlUserId = String(t.data.user_id);
  const expiraEm = new Date(ctx.agora() + Number(t.data.expires_in ?? 6 * 3600) * 1000).toISOString();

  // Apelido da loja, so para mostrar no painel. Se falhar, a conexao vale do mesmo jeito.
  let apelido: string | null = null;
  let siteId: string | null = null;
  try {
    const eu = await ctx.fetch(`${ctx.config.mlApiBaseUrl}/users/me`, {
      headers: { Authorization: `Bearer ${t.data.access_token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (eu.ok) {
      const d: any = await eu.json();
      apelido = d?.nickname ? String(d.nickname) : null;
      siteId = d?.site_id ? String(d.site_id) : null;
    }
  } catch {
    /* segue sem apelido */
  }

  const access = ctx.cofre.cifrar(t.data.access_token, contextoDoToken(mlUserId, 'access'));
  const refresh = ctx.cofre.cifrar(t.data.refresh_token, contextoDoToken(mlUserId, 'refresh'));

  return ctx.db.tx(async (db) => {
    const existente = (await db.query('SELECT id, conta_id FROM conexoes_ml WHERE ml_user_id = $1 FOR UPDATE', [mlUserId])).rows[0];
    if (existente && existente.conta_id !== sessao.conta.id) {
      // Nao diz de quem e o outro cadastro. Os tokens recem-obtidos sao descartados aqui.
      throw new ErroDeUso(409, 'Esta conta do Mercado Livre ja esta ligada a outro cadastro. Desconecte la antes de ligar aqui.');
    }
    let id: string;
    if (existente) {
      id = existente.id;
      await db.query(
        `UPDATE conexoes_ml SET access_token_cifrado = $1, refresh_token_cifrado = $2, access_expira_em = $3, apelido = COALESCE($4, apelido),
                site_id = COALESCE($5, site_id), status = 'ativa', motivo_desconexao = NULL, atualizada_em = now()
          WHERE id = $6 AND conta_id = $7`,
        [access, refresh, expiraEm, apelido, siteId, id, sessao.conta.id],
      );
    } else {
      const total = Number((await db.query('SELECT count(*)::int AS n FROM conexoes_ml WHERE conta_id = $1', [sessao.conta.id])).rows[0].n);
      if (total >= sessao.conta.limiteConexoesMl) {
        throw new ErroDeUso(403, `O seu plano permite ${sessao.conta.limiteConexoesMl} conta(s) do Mercado Livre. Desconecte a atual para ligar outra.`);
      }
      id = (
        await db.query<{ id: string }>(
          `INSERT INTO conexoes_ml (conta_id, ml_user_id, apelido, site_id, access_token_cifrado, refresh_token_cifrado, access_expira_em)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [sessao.conta.id, mlUserId, apelido, siteId, access, refresh, expiraEm],
        )
      ).rows[0].id;
    }
    await registrarAuditoria(db, sessao.conta.id, sessao.usuario.id, existente ? 'ml_reconectado' : 'ml_conectado', { mlUserId, apelido });
    logger.info(`[ML OAUTH] Conta do ML ${mlUserId} ${existente ? 'reconectada' : 'conectada'} (conta ${sessao.conta.id}).`);
    return (await lerConexao(db, sessao.conta.id, id))!;
  });
}

/** Desliga a conta do ML deste cliente: os tokens e as varreduras dela saem do banco. */
export async function desconectar(ctx: Contexto, sessao: Sessao, conexaoId: string): Promise<boolean> {
  if (!ehUuid(conexaoId)) return false;
  const r = await ctx.db.query('DELETE FROM conexoes_ml WHERE conta_id = $1 AND id = $2 RETURNING ml_user_id', [sessao.conta.id, conexaoId]);
  if (!r.rows.length) return false;
  await registrarAuditoria(ctx.db, sessao.conta.id, sessao.usuario.id, 'ml_desconectado', { mlUserId: r.rows[0].ml_user_id });
  return true;
}

// ---------------------------------------------------------------- token valido e renovacao

/** Renova quando faltam menos de 2 minutos. */
const MARGEM_MS = 2 * 60 * 1000;

/** Uma renovacao por conexao de cada vez neste processo (o refresh token do ML e de uso unico). */
const renovando = new Map<string, Promise<string>>();

/**
 * Access token pronto para uso desta conexao, renovando se preciso.
 * `forcar`: o ML respondeu 401 com um token que parecia valido; renova de qualquer jeito.
 */
export async function tokenValido(ctx: Contexto, contaId: string, conexaoId: string, opts: { forcar?: boolean; recusado?: string } = {}): Promise<string> {
  if (!opts.forcar) {
    const r = (
      await ctx.db.query('SELECT ml_user_id, status, access_token_cifrado, access_expira_em FROM conexoes_ml WHERE conta_id = $1 AND id = $2', [contaId, conexaoId])
    ).rows[0];
    if (!r) throw new ErroDeUso(404, 'Conta do Mercado Livre nao encontrada.');
    if (r.status !== 'ativa' || !r.access_token_cifrado) throw new MlDesconectado();
    if (new Date(r.access_expira_em).getTime() - MARGEM_MS > ctx.agora()) {
      return ctx.cofre.decifrar(r.access_token_cifrado, contextoDoToken(String(r.ml_user_id), 'access'));
    }
  }
  const chave = `${contaId}:${conexaoId}`;
  let p = renovando.get(chave);
  if (!p) {
    p = renovar(ctx, contaId, conexaoId, opts).finally(() => renovando.delete(chave));
    renovando.set(chave, p);
  }
  return p;
}

async function renovar(ctx: Contexto, contaId: string, conexaoId: string, opts: { forcar?: boolean; recusado?: string }): Promise<string> {
  const r = await ctx.db.tx(async (db): Promise<{ token: string } | { caiu: true }> => {
    // FOR UPDATE: se o processo da fila e o do painel tentarem renovar juntos, o segundo espera e
    // encontra o token ja renovado pelo primeiro, em vez de gastar um refresh token ja usado.
    const r = (
      await db.query(
        'SELECT ml_user_id, status, access_token_cifrado, refresh_token_cifrado, access_expira_em FROM conexoes_ml WHERE conta_id = $1 AND id = $2 FOR UPDATE',
        [contaId, conexaoId],
      )
    ).rows[0];
    if (!r) throw new ErroDeUso(404, 'Conta do Mercado Livre nao encontrada.');
    if (r.status !== 'ativa' || !r.refresh_token_cifrado) return { caiu: true };
    const mlUserId = String(r.ml_user_id);
    const atual = ctx.cofre.decifrar(r.access_token_cifrado, contextoDoToken(mlUserId, 'access'));
    const aindaVale = new Date(r.access_expira_em).getTime() - MARGEM_MS > ctx.agora();
    // Outro ja renovou enquanto esperavamos a trava.
    if (aindaVale && (!opts.forcar || (opts.recusado != null && opts.recusado !== atual))) return { token: atual };

    const t = await pedirToken(ctx, { grant_type: 'refresh_token', refresh_token: ctx.cofre.decifrar(r.refresh_token_cifrado, contextoDoToken(mlUserId, 'refresh')) });
    if (!t.ok || !t.data?.access_token) {
      // 400/401 = o ML nao aceita mais este refresh token (o cliente revogou o app, trocou a senha, ou o
      // token ficou meses sem uso). So ai a conexao cai; erro de rede ou 5xx e passageiro e nao derruba nada.
      if (t.status === 400 || t.status === 401) {
        const motivo = String(t.data?.error ?? t.data?.message ?? `HTTP ${t.status}`).slice(0, 200);
        await db.query(
          `UPDATE conexoes_ml SET status = 'desconectada', motivo_desconexao = $1, access_token_cifrado = NULL, refresh_token_cifrado = NULL, atualizada_em = now()
            WHERE conta_id = $2 AND id = $3`,
          [motivo, contaId, conexaoId],
        );
        logger.warn(`[ML OAUTH] Conexao ${conexaoId} (ML ${mlUserId}) desconectada: ${motivo}`);
        // Devolve em vez de lancar: lancar desfaria a transacao e a conexao continuaria "ativa".
        return { caiu: true };
      }
      throw new ErroDeUso(502, `O Mercado Livre nao respondeu a renovacao do acesso (HTTP ${t.status}). Tente de novo em instantes.`);
    }
    await db.query(
      'UPDATE conexoes_ml SET access_token_cifrado = $1, refresh_token_cifrado = $2, access_expira_em = $3, atualizada_em = now() WHERE conta_id = $4 AND id = $5',
      [
        ctx.cofre.cifrar(t.data.access_token, contextoDoToken(mlUserId, 'access')),
        // O ML manda um refresh token novo a cada renovacao; se nao mandar, o anterior continua.
        t.data.refresh_token ? ctx.cofre.cifrar(t.data.refresh_token, contextoDoToken(mlUserId, 'refresh')) : r.refresh_token_cifrado,
        new Date(ctx.agora() + Number(t.data.expires_in ?? 6 * 3600) * 1000).toISOString(),
        contaId,
        conexaoId,
      ],
    );
    return { token: t.data.access_token as string };
  });
  if ('caiu' in r) throw new MlDesconectado();
  return r.token;
}
