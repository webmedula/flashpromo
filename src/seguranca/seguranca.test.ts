import { describe, expect, it } from 'vitest';
import { criarCofre, hashDoToken, lerChave, tokenAleatorio } from './cripto';
import { conferirSenha, gerarHashDaSenha, problemaDaSenha } from './senha';

const CHAVE = Buffer.alloc(32, 1).toString('base64');

describe('cofre dos tokens do ML', () => {
  it('cifra e decifra, e o texto cifrado nao contem o token', () => {
    const cofre = criarCofre(CHAVE);
    const c = cofre.cifrar('APP_USR-123-segredo', 'ml:123:access');
    expect(c).not.toContain('APP_USR');
    expect(c.startsWith('v1.')).toBe(true);
    expect(cofre.decifrar(c, 'ml:123:access')).toBe('APP_USR-123-segredo');
  });

  it('o mesmo token cifrado duas vezes da textos diferentes', () => {
    const cofre = criarCofre(CHAVE);
    expect(cofre.cifrar('x', 'a')).not.toBe(cofre.cifrar('x', 'a'));
  });

  it('token cifrado de um dono nao abre no contexto de outro', () => {
    const cofre = criarCofre(CHAVE);
    const c = cofre.cifrar('token-do-cliente-A', 'ml:111:refresh');
    expect(() => cofre.decifrar(c, 'ml:222:refresh')).toThrow();
  });

  it('outra chave, ou texto adulterado, nao abre', () => {
    const c = criarCofre(CHAVE).cifrar('segredo', 'ctx');
    expect(() => criarCofre(Buffer.alloc(32, 2).toString('base64')).decifrar(c, 'ctx')).toThrow();
    const partes = c.split('.');
    partes[3] = Buffer.from('outro').toString('base64url');
    expect(() => criarCofre(CHAVE).decifrar(partes.join('.'), 'ctx')).toThrow();
  });

  it('aceita chave em base64 ou hex e recusa tamanho errado', () => {
    expect(lerChave(CHAVE)).toHaveLength(32);
    expect(lerChave('ab'.repeat(32))).toHaveLength(32);
    expect(() => lerChave('curta')).toThrow(/32 bytes/);
  });

  it('token aleatorio e hash', () => {
    expect(tokenAleatorio()).not.toBe(tokenAleatorio());
    expect(hashDoToken('a')).toHaveLength(64);
  });
});

describe('senha', () => {
  it('confere a certa e recusa a errada', async () => {
    const h = await gerarHashDaSenha('minha senha boa');
    expect(h).not.toContain('minha senha boa');
    expect(await conferirSenha('minha senha boa', h)).toBe(true);
    expect(await conferirSenha('minha senha ruim', h)).toBe(false);
    expect(await conferirSenha('x', 'lixo')).toBe(false);
  });

  it('exige 8 caracteres', () => {
    expect(problemaDaSenha('1234567')).toMatch(/8 caracteres/);
    expect(problemaDaSenha('12345678')).toBeNull();
    expect(problemaDaSenha(undefined)).not.toBeNull();
  });
});
