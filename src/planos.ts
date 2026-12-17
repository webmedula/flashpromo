/**
 * PLANOS: o que cada um libera. Os precos sao o ponto de partida do plano de negocio (a testar no piloto).
 * A cobranca automatica (Pix/cartao) ainda nao existe: o plano e o vencimento de cada conta sao ajustados
 * por quem recebe o pagamento, com `npm run plano -- <email> <plano> [dias]`.
 */
export interface Plano {
  id: string;
  nome: string;
  precoMensal: number;
  anuncios: number;
  conexoesMl: number;
  /** aderir a promocao pelo painel */
  aderir: boolean;
  /** custo por anuncio e lucro por venda */
  lucro: boolean;
  /** entrar sozinho nas promocoes que passam nas regras do vendedor */
  aderirAutomatico: boolean;
}

export const PLANOS: Record<string, Plano> = {
  piloto: { id: 'piloto', nome: 'Piloto', precoMensal: 0, anuncios: 1000, conexoesMl: 1, aderir: true, lucro: true, aderirAutomatico: true },
  essencial: { id: 'essencial', nome: 'Essencial', precoMensal: 79, anuncios: 200, conexoesMl: 1, aderir: false, lucro: false, aderirAutomatico: false },
  profissional: { id: 'profissional', nome: 'Profissional', precoMensal: 149, anuncios: 1000, conexoesMl: 1, aderir: true, lucro: true, aderirAutomatico: false },
  escala: { id: 'escala', nome: 'Escala', precoMensal: 299, anuncios: 5000, conexoesMl: 5, aderir: true, lucro: true, aderirAutomatico: true },
};

export const planoDe = (id: string | null | undefined): Plano => PLANOS[String(id)] ?? PLANOS.essencial;

export interface SituacaoDoPlano {
  plano: Plano;
  /** assinatura vencida: o cliente continua vendo o que ja foi lido, mas nada novo e lido nem aderido */
  vencido: boolean;
  assinaturaAte: string | null;
  diasRestantes: number | null;
}

export function situacaoDoPlano(planoId: string, assinaturaAte: number | null, agora: number): SituacaoDoPlano {
  return {
    plano: planoDe(planoId),
    vencido: assinaturaAte != null && assinaturaAte <= agora,
    assinaturaAte: assinaturaAte != null ? new Date(assinaturaAte).toISOString() : null,
    diasRestantes: assinaturaAte != null ? Math.max(0, Math.ceil((assinaturaAte - agora) / 86400000)) : null,
  };
}

/** Lucro de UMA unidade. Mesma conta do ml-analytics (core/lucro.ts, lucroDaVenda). PURA. */
export function lucroDaVenda(recebe: number | null | undefined, preco: number | null | undefined, custo: number | null | undefined, impostoPct: number | null | undefined) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const imposto = impostoPct != null && preco != null ? r2((preco * impostoPct) / 100) : null;
  const antes = recebe != null && custo != null ? r2(recebe - custo) : null;
  const lucro = antes != null && imposto != null ? r2(antes - imposto) : null;
  return { custo: custo ?? null, imposto, lucroAntesDoImposto: antes, lucro, margemPct: lucro != null && preco ? Math.round((lucro / preco) * 1000) / 10 : null };
}
