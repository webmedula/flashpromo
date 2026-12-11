import crypto from 'node:crypto';

/**
 * Senha guardada com scrypt (do proprio Node, sem dependencia nativa). Formato:
 * scrypt$N$r$p$sal$hash. Os parametros vao junto para poderem subir depois sem invalidar as antigas.
 */
const N = 32768;
const R = 8;
const P = 1;
const TAMANHO = 32;

function derivar(senha: string, sal: Buffer, n: number, r: number, p: number, tamanho: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(senha.normalize('NFKC'), sal, tamanho, { N: n, r, p, maxmem: 256 * n * r }, (err, chave) => (err ? reject(err) : resolve(chave)));
  });
}

export async function gerarHashDaSenha(senha: string): Promise<string> {
  const sal = crypto.randomBytes(16);
  const hash = await derivar(senha, sal, N, R, P, TAMANHO);
  return ['scrypt', N, R, P, sal.toString('base64url'), hash.toString('base64url')].join('$');
}

export async function conferirSenha(senha: string, guardado: string): Promise<boolean> {
  const [alg, n, r, p, sal, hash] = String(guardado).split('$');
  if (alg !== 'scrypt' || !sal || !hash) return false;
  const esperado = Buffer.from(hash, 'base64url');
  const obtido = await derivar(senha, Buffer.from(sal, 'base64url'), Number(n), Number(r), Number(p), esperado.length);
  return obtido.length === esperado.length && crypto.timingSafeEqual(obtido, esperado);
}

/** Hash de mentira: login com e-mail que nao existe gasta o mesmo tempo que um que existe. */
let hashFalso: Promise<string> | null = null;
export function gastarTempoDeSenha(senha: string): Promise<boolean> {
  hashFalso ??= gerarHashDaSenha('senha-que-ninguem-tem');
  return hashFalso.then((h) => conferirSenha(senha, h)).then(() => false);
}

export function problemaDaSenha(senha: unknown): string | null {
  if (typeof senha !== 'string' || senha.length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
  if (senha.length > 200) return 'A senha pode ter no maximo 200 caracteres.';
  return null;
}
