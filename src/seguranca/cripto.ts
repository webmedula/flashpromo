import crypto from 'node:crypto';

/**
 * Cifra os tokens do Mercado Livre antes de irem para o banco (AES-256-GCM).
 *
 * Um backup do banco, ou alguem com acesso de leitura a ele, nao consegue operar a conta de nenhum
 * cliente no ML sem a TOKEN_ENC_KEY, que fica so no ambiente do servico.
 *
 * `contexto` amarra o texto cifrado ao dono (ex.: "ml:123456:refresh"): copiar o token cifrado de
 * uma linha para outra faz a leitura falhar, em vez de entregar o login de um cliente a outro.
 *
 * Formato guardado: v1.<iv>.<tag>.<dados>, tudo em base64url. O "v1" permite trocar a chave depois.
 */
export interface Cofre {
  cifrar(texto: string, contexto: string): string;
  decifrar(cifrado: string, contexto: string): string;
}

export function lerChave(valor: string): Buffer {
  const v = valor.trim();
  const chave = /^[0-9a-fA-F]{64}$/.test(v) ? Buffer.from(v, 'hex') : Buffer.from(v, 'base64');
  if (chave.length !== 32) {
    throw new Error('TOKEN_ENC_KEY precisa ter 32 bytes (gere com: openssl rand -base64 32).');
  }
  return chave;
}

export function criarCofre(chaveEmTexto: string): Cofre {
  const chave = lerChave(chaveEmTexto);
  return {
    cifrar(texto, contexto) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', chave, iv);
      c.setAAD(Buffer.from(contexto, 'utf8'));
      const dados = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
      return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), dados.toString('base64url')].join('.');
    },
    decifrar(cifrado, contexto) {
      const [versao, iv, tag, dados] = String(cifrado).split('.');
      if (versao !== 'v1' || !iv || !tag || dados == null) throw new Error('Token cifrado em formato desconhecido.');
      const d = crypto.createDecipheriv('aes-256-gcm', chave, Buffer.from(iv, 'base64url'));
      d.setAAD(Buffer.from(contexto, 'utf8'));
      d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(dados, 'base64url')), d.final()]).toString('utf8');
    },
  };
}

/** Token aleatorio para sessao e "state" do OAuth. So o hash dele vai para o banco. */
export function tokenAleatorio(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashDoToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
