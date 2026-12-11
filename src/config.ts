import 'dotenv/config';

/** Inteiro > 0 vindo do ambiente; vazio, texto ou zero/negativo caem no padrao. */
function inteiroPositivo(v: string | undefined, padrao: number): number {
  const n = Math.trunc(Number(v));
  return v && Number.isFinite(n) && n > 0 ? n : padrao;
}

const limpo = (v: string | undefined): string => (v ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();

export interface Config {
  appVersion: string;
  port: number;
  producao: boolean;
  /** Endereco publico do servico (https://...), sem barra no fim. Usado no cookie e na conferencia de origem. */
  baseUrl: string;
  databaseUrl: string;
  /** Chave (32 bytes, em base64 ou hex) que cifra os tokens do ML guardados no banco. */
  tokenEncKey: string;
  sessaoDias: number;

  // Aplicativo do Mercado Livre PROPRIO do produto (nao e o app da MCS). Cada cliente autoriza este app.
  mlClientId: string;
  mlClientSecret: string;
  mlRedirectUri: string;
  mlAuthUrl: string;
  mlTokenUrl: string;
  mlApiBaseUrl: string;

  /** Nome que aparece no assunto e no corpo dos e-mails. */
  nomeDoProduto: string;
  /** Servidor de envio: smtp://usuario:senha@host:587 (ou smtps://...:465). Vazio = e-mail desligado. */
  smtpUrl: string;
  /** Remetente dos e-mails, ex.: "FlashPromo <avisos@seudominio.com.br>". */
  emailRemetente: string;
  /** Hora (de Brasilia, 0 a 23) a partir da qual o resumo do dia e enviado. */
  emailDiarioHora: number;

  varreduraIntervaloHoras: number;
  /** Quantas chamadas ao ML ao mesmo tempo dentro de uma varredura. */
  varreduraParalelas: number;
}

export function lerConfig(env: Record<string, string | undefined> = process.env): Config {
  const port = Number(env.PORT || 3020);
  return {
    appVersion: 'flashpromo 0.1.0 (2026-12-10)',
    port,
    producao: limpo(env.NODE_ENV) === 'production',
    baseUrl: (limpo(env.BASE_URL) || `http://localhost:${port}`).replace(/\/+$/, ''),
    databaseUrl: limpo(env.DATABASE_URL),
    tokenEncKey: limpo(env.TOKEN_ENC_KEY),
    sessaoDias: inteiroPositivo(env.SESSAO_DIAS, 30),

    mlClientId: limpo(env.ML_CLIENT_ID),
    mlClientSecret: limpo(env.ML_CLIENT_SECRET),
    mlRedirectUri: limpo(env.ML_REDIRECT_URI) || `http://localhost:${port}/oauth/ml/callback`,
    mlAuthUrl: limpo(env.ML_AUTH_URL) || 'https://auth.mercadolivre.com.br/authorization',
    mlTokenUrl: limpo(env.ML_TOKEN_URL) || 'https://api.mercadolibre.com/oauth/token',
    mlApiBaseUrl: (limpo(env.ML_API_BASE_URL) || 'https://api.mercadolibre.com').replace(/\/+$/, ''),

    nomeDoProduto: limpo(env.NOME_DO_PRODUTO) || 'FlashPromo',
    smtpUrl: limpo(env.SMTP_URL),
    emailRemetente: limpo(env.EMAIL_REMETENTE),
    emailDiarioHora: Math.min(23, inteiroPositivo(env.EMAIL_DIARIO_HORA, 8)),

    varreduraIntervaloHoras: inteiroPositivo(env.VARREDURA_INTERVALO_HORAS, 6),
    varreduraParalelas: inteiroPositivo(env.VARREDURA_PARALELAS, 4),
  };
}

/** O que falta para subir em producao. Vazio = pode subir. */
export function faltasDaConfig(c: Config): string[] {
  const f: string[] = [];
  if (!c.databaseUrl) f.push('DATABASE_URL');
  if (!c.tokenEncKey) f.push('TOKEN_ENC_KEY');
  if (!c.mlClientId) f.push('ML_CLIENT_ID');
  if (!c.mlClientSecret) f.push('ML_CLIENT_SECRET');
  return f;
}
