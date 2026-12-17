import type { Contexto } from '../contexto';
import type { Db } from '../db/db';
import { hashDoToken, tokenAleatorio } from '../seguranca/cripto';
import { PLANOS, situacaoDoPlano, type SituacaoDoPlano } from '../planos';
import { conferirSenha, gastarTempoDeSenha, gerarHashDaSenha, problemaDaSenha } from '../seguranca/senha';

/** Erro que pode ser mostrado ao usuario como esta, com o status HTTP certo. */
export class ErroDeUso extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ErroDeUso';
  }
}

export interface Conta {
  id: string;
  nome: string;
  plano: string;
  limiteConexoesMl: number;
  limiteAnuncios: number;
  adesaoHabilitada: boolean;
  /** % de imposto sobre a venda informado pelo cliente; null = nao informado */
  impostoPct: number | null;
  emailDiario: boolean;
}

export interface Usuario {
  id: string;
  contaId: string;
  email: string;
  nome: string;
  papel: string;
}

/** Quem esta fazendo a requisicao. Toda leitura e escrita de dado de cliente parte do `contaId` daqui. */
export interface Sessao {
  usuario: Usuario;
  conta: Conta;
  /** o que o plano libera e se a assinatura esta em dia */
  plano: SituacaoDoPlano;
}

const contaDaLinha = (r: any): Conta => ({
  id: r.conta_id ?? r.id,
  nome: r.conta_nome ?? r.nome,
  plano: r.plano,
  limiteConexoesMl: Number(r.limite_conexoes_ml),
  limiteAnuncios: Number(r.limite_anuncios),
  adesaoHabilitada: r.adesao_habilitada === true,
  impostoPct: r.imposto_pct == null ? null : Number(r.imposto_pct),
  emailDiario: r.email_diario !== false,
});

export function normalizarEmail(v: unknown): string | null {
  const e = String(v ?? '').trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

export async function registrarAuditoria(db: Db, contaId: string, usuarioId: string | null, acao: string, detalhe: unknown = null): Promise<void> {
  await db.query('INSERT INTO auditoria (conta_id, usuario_id, acao, detalhe) VALUES ($1, $2, $3, $4)', [
    contaId,
    usuarioId,
    acao,
    detalhe == null ? null : JSON.stringify(detalhe),
  ]);
}

/** Cadastro self-service: cria a conta (o cliente) e o primeiro usuario dela, o dono. */
export async function cadastrar(ctx: Contexto, entrada: { nome?: unknown; email?: unknown; senha?: unknown; nomeDaLoja?: unknown }): Promise<Usuario> {
  const email = normalizarEmail(entrada.email);
  if (!email) throw new ErroDeUso(400, 'Informe um e-mail valido.');
  const problema = problemaDaSenha(entrada.senha);
  if (problema) throw new ErroDeUso(400, problema);
  const nome = String(entrada.nome ?? '').trim().slice(0, 120);
  if (!nome) throw new ErroDeUso(400, 'Informe o seu nome.');
  const nomeDaLoja = String(entrada.nomeDaLoja ?? '').trim().slice(0, 120) || nome;
  const senhaHash = await gerarHashDaSenha(entrada.senha as string);

  return ctx.db.tx(async (t) => {
    if ((await t.query('SELECT 1 FROM usuarios WHERE email = $1', [email])).rows.length) {
      throw new ErroDeUso(409, 'Ja existe um cadastro com este e-mail. Entre com a sua senha.');
    }
    const conta = (await t.query<{ id: string }>('INSERT INTO contas (nome) VALUES ($1) RETURNING id', [nomeDaLoja])).rows[0];
    const u = (
      await t.query<{ id: string }>('INSERT INTO usuarios (conta_id, email, nome, senha_hash) VALUES ($1, $2, $3, $4) RETURNING id', [
        conta.id,
        email,
        nome,
        senhaHash,
      ])
    ).rows[0];
    await registrarAuditoria(t, conta.id, u.id, 'cadastro');
    return { id: u.id, contaId: conta.id, email, nome, papel: 'dono' };
  });
}

/** Confere e-mail e senha. A mesma mensagem para e-mail inexistente e senha errada. */
export async function autenticar(ctx: Contexto, entrada: { email?: unknown; senha?: unknown }): Promise<Usuario> {
  const email = normalizarEmail(entrada.email);
  const senha = typeof entrada.senha === 'string' ? entrada.senha.slice(0, 200) : '';
  const r = email ? (await ctx.db.query('SELECT id, conta_id, email, nome, papel, senha_hash FROM usuarios WHERE email = $1', [email])).rows[0] : null;
  const ok = r ? await conferirSenha(senha, r.senha_hash) : await gastarTempoDeSenha(senha);
  if (!r || !ok) throw new ErroDeUso(401, 'E-mail ou senha incorretos.');
  return { id: r.id, contaId: r.conta_id, email: r.email, nome: r.nome, papel: r.papel };
}

/** Abre uma sessao e devolve o token que vai no cookie. No banco fica so o hash. */
export async function abrirSessao(ctx: Contexto, usuario: Usuario): Promise<{ token: string; expiraEm: number }> {
  const token = tokenAleatorio();
  const expiraEm = ctx.agora() + ctx.config.sessaoDias * 86400000;
  await ctx.db.query('INSERT INTO sessoes (token_hash, usuario_id, conta_id, expira_em) VALUES ($1, $2, $3, $4)', [
    hashDoToken(token),
    usuario.id,
    usuario.contaId,
    new Date(expiraEm).toISOString(),
  ]);
  return { token, expiraEm };
}

export async function lerSessao(ctx: Contexto, token: string | null | undefined): Promise<Sessao | null> {
  if (!token) return null;
  const r = (
    await ctx.db.query(
      `SELECT u.id AS usuario_id, u.email, u.nome AS usuario_nome, u.papel,
              c.id AS conta_id, c.nome AS conta_nome, c.plano, c.limite_conexoes_ml, c.limite_anuncios, c.adesao_habilitada, c.imposto_pct, c.assinatura_ate, c.email_diario
         FROM sessoes s
         JOIN usuarios u ON u.id = s.usuario_id
         JOIN contas c ON c.id = u.conta_id
        WHERE s.token_hash = $1 AND s.expira_em > $2`,
      [hashDoToken(token), new Date(ctx.agora()).toISOString()],
    )
  ).rows[0];
  if (!r) return null;
  return {
    usuario: { id: r.usuario_id, contaId: r.conta_id, email: r.email, nome: r.usuario_nome, papel: r.papel },
    conta: contaDaLinha(r),
    plano: situacaoDoPlano(r.plano, r.assinatura_ate ? new Date(r.assinatura_ate).getTime() : null, ctx.agora()),
  };
}

export async function fecharSessao(ctx: Contexto, token: string | null | undefined): Promise<void> {
  if (token) await ctx.db.query('DELETE FROM sessoes WHERE token_hash = $1', [hashDoToken(token)]);
}

/** Sessoes e "states" vencidos nao servem para nada: saem do banco. */
export async function limparVencidos(ctx: Contexto): Promise<void> {
  const agora = new Date(ctx.agora()).toISOString();
  await ctx.db.query('DELETE FROM sessoes WHERE expira_em <= $1', [agora]);
  await ctx.db.query('DELETE FROM oauth_estados WHERE expira_em <= $1', [agora]);
}

/**
 * LGPD: o cliente sai e tudo dele some (usuarios, sessoes, tokens do ML, varreduras, auditoria),
 * pelas chaves estrangeiras com ON DELETE CASCADE. Exige a senha de novo.
 */
export async function apagarConta(ctx: Contexto, sessao: Sessao, senha: unknown): Promise<void> {
  if (sessao.usuario.papel !== 'dono') throw new ErroDeUso(403, 'So o dono da conta pode apaga-la.');
  await autenticar(ctx, { email: sessao.usuario.email, senha }).catch(() => {
    throw new ErroDeUso(401, 'Senha incorreta.');
  });
  await ctx.db.query('DELETE FROM contas WHERE id = $1', [sessao.conta.id]);
}

// ---------------------------------------------------------------- plano: o que esta liberado

/** Recusa com mensagem clara quando a assinatura venceu. Ver o que ja foi lido continua liberado. */
export function exigirAssinaturaEmDia(sessao: Sessao): void {
  if (sessao.plano.vencido) throw new ErroDeUso(402, 'A sua assinatura venceu. Renove para voltar a atualizar e aderir a promocoes.');
}

const SEM_RECURSO = {
  aderir: 'Aderir pelo painel faz parte do plano Profissional.',
  lucro: 'Custo e lucro por venda fazem parte do plano Profissional.',
  aderirAutomatico: 'Entrar automaticamente nas promocoes faz parte do plano Escala.',
};

export function exigirRecurso(sessao: Sessao, recurso: 'aderir' | 'lucro' | 'aderirAutomatico'): void {
  exigirAssinaturaEmDia(sessao);
  if (!sessao.plano.plano[recurso]) throw new ErroDeUso(402, SEM_RECURSO[recurso]);
}

/**
 * Muda o plano de uma conta e ajusta os limites dela. `dias` = por quanto tempo a assinatura vale a
 * partir de agora (null = sem vencimento). Usado pelo comando `npm run plano` enquanto nao ha cobranca automatica.
 */
export async function definirPlano(ctx: Contexto, email: string, planoId: string, dias: number | null): Promise<{ contaId: string; assinaturaAte: string | null }> {
  const plano = PLANOS[planoId];
  if (!plano) throw new ErroDeUso(400, `Plano desconhecido: ${planoId}. Use um destes: ${Object.keys(PLANOS).join(', ')}.`);
  if (dias != null && !(Number.isFinite(dias) && dias > 0)) throw new ErroDeUso(400, 'Informe os dias como um numero maior que zero.');
  const u = (await ctx.db.query('SELECT conta_id FROM usuarios WHERE email = $1', [normalizarEmail(email)])).rows[0];
  if (!u) throw new ErroDeUso(404, `Nenhum cadastro com o e-mail ${email}.`);
  const ate = dias != null ? new Date(ctx.agora() + dias * 86400000).toISOString() : null;
  await ctx.db.query('UPDATE contas SET plano = $1, limite_anuncios = $2, limite_conexoes_ml = $3, assinatura_ate = $4 WHERE id = $5', [
    plano.id,
    plano.anuncios,
    plano.conexoesMl,
    ate,
    u.conta_id,
  ]);
  await registrarAuditoria(ctx.db, u.conta_id, null, 'plano_definido', { plano: plano.id, assinaturaAte: ate });
  return { contaId: u.conta_id, assinaturaAte: ate };
}

/** Liga ou desliga o "aderir pelo painel" da conta. Ligar exige aceitar o aviso; fica registrado quem e quando. */
export async function definirAdesao(ctx: Contexto, sessao: Sessao, entrada: { habilitar?: unknown; aceito?: unknown }): Promise<boolean> {
  if (sessao.usuario.papel !== 'dono') throw new ErroDeUso(403, 'So o dono da conta pode mudar isto.');
  const habilitar = entrada.habilitar === true;
  if (habilitar) {
    exigirRecurso(sessao, 'aderir');
    if (entrada.aceito !== true) throw new ErroDeUso(400, 'Para ligar, confirme que entende que aderir muda o preco do anuncio no Mercado Livre.');
    await ctx.db.query('UPDATE contas SET adesao_habilitada = true, adesao_aceita_em = $1, adesao_aceita_por = $2 WHERE id = $3', [
      new Date(ctx.agora()).toISOString(),
      sessao.usuario.id,
      sessao.conta.id,
    ]);
  } else {
    await ctx.db.query('UPDATE contas SET adesao_habilitada = false WHERE id = $1', [sessao.conta.id]);
    // Sem permissao de aderir, a adesao automatica de verdade para junto (volta desligada, nao em simulacao).
    await ctx.db.query("UPDATE regras_adesao_auto SET modo = 'desligado' WHERE conta_id = $1 AND modo = 'ligado'", [sessao.conta.id]);
  }
  await registrarAuditoria(ctx.db, sessao.conta.id, sessao.usuario.id, habilitar ? 'adesao_ligada' : 'adesao_desligada');
  return habilitar;
}
