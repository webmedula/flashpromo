# FlashPromo

SaaS de promoções do Mercado Livre para vendedores: mostra, anúncio por anúncio, quanto o vendedor
recebe em cada proposta do ML e se vale a pena. É o motor de promoções do `ml-analytics` da MCS
transformado em produto para vários clientes.

É um serviço **independente** do `ml-analytics`, com repositório, banco, Dockerfile e servidor
próprios. Nada dele roda no servidor da MCS. Até 11/12/2026 se chamava `promo-radar` e ficava numa
pasta do `ml-analytics`; o histórico dos commits veio junto na mudança.

## O que já existe (fatia 1)

| Peça | Como ficou |
|---|---|
| Cadastro e login | E-mail e senha (scrypt). Sessão em cookie `HttpOnly`, só o hash do token no banco. |
| Dados por cliente | Postgres. Toda tabela de cliente tem `conta_id` obrigatório com apagar em cascata. |
| Login do ML por cliente | Cada conta autoriza o app do produto (OAuth). Tokens cifrados (AES-256-GCM), renovação automática com trava. |
| Motor de promoções | Regras do `ml-analytics` (situação igual à tela do ML, "você recebe") copiadas sem mudança, com os testes. |
| Varredura | Por conexão, grava em `varreduras`. Roda ao conectar, pelo botão e a cada 6h. |
| Painel | Entrar, conectar o ML, ver as propostas com os filtros. Simples; o painel definitivo vem depois. |
| Aderir pelo painel | Simulação obrigatória, token de uso único (30 min), confirmação, um anúncio por clique. Desligado no cadastro; o dono liga aceitando o aviso. Tudo registrado em `adesoes`. |
| Adesão automática | Plano Escala (e piloto). Depois de cada varredura, entra sozinho nas propostas que passam nas regras do dono: lucro mínimo, margem mínima, desconto máximo, tipos de promoção, "só estes"/"nunca estes" anúncios, limite por dia. Modos: desligado, só simular, ligado (exige "aderir pelo painel" ligado e aceite). Nunca entra sem custo, sem imposto, com frete desconhecido ou com prejuízo; por anúncio entra só na melhor proposta (mais lucro), e uma pior só se o período dela não encontra o da melhor; relê o ML antes de cada envio e, se o preço que o ML vai aplicar for outro, refaz tarifa, frete e lucro nele; não repete a mesma promoção por 7 dias; "Pausar tudo" vale na hora. Registro em `adesao_auto_registros` e no e-mail diário. Código em `src/promocoes/adesaoAutomatica.ts`. |
| Custo e lucro | Custo por anúncio digitado ou colado da planilha, % de imposto da conta, lucro por venda e aviso de prejuízo. |
| Planos | Essencial (R$ 79), Profissional (R$ 149), Escala (R$ 299) e Piloto (grátis). O plano libera aderir e lucro e define os limites. Assinatura vencida para de atualizar e de aderir. |
| E-mail diário | Toda manhã (8h de Brasília): propostas novas que valem a pena, prazos acabando, promoções terminando e as que dariam prejuízo. Não envia em dia sem novidade. Liga/desliga por conta. Precisa de `SMTP_URL` e `EMAIL_REMETENTE`. |
| Sair do produto | `DELETE /api/conta` apaga tudo do cliente (LGPD). |

## Arquitetura

```
navegador ──cookie de sessão──> servidor (Fastify)
                                   │  exigirSessao → { usuario, conta }
                                   │  toda consulta leva conta.id
                                   ├── Postgres: contas, usuarios, sessoes, oauth_estados,
                                   │             conexoes_ml (tokens cifrados), varreduras, auditoria
                                   └── API do ML, sempre por uma conexão: criarMlApi(ctx, conexao)
```

- `src/contas/` cadastro, login, sessão, apagar conta.
- `src/ml/conexoes.ts` OAuth do ML por cliente e o token válido de cada conexão.
- `src/ml/api.ts` cliente da API do ML preso a uma conexão. Não existe token global.
- `src/promocoes/motor.ts` regras puras trazidas do `ml-analytics`.
- `src/promocoes/varredura.ts` lê o ML de uma conexão e grava o resultado.
- `src/db/migracoes.ts` o esquema do banco. Migrações rodam sozinhas na subida.
- `src/contexto.ts` banco, configuração, rede e relógio passados por parâmetro, para os testes trocarem.

### As regras do multi-tenant

1. Toda tabela com dado de cliente tem `conta_id NOT NULL REFERENCES contas ON DELETE CASCADE`.
2. Toda função que lê ou grava dado de cliente recebe o `contaId`, que sai da sessão e nunca do
   corpo ou da URL da requisição. Id de outro cliente responde 404, igual a id que não existe.
3. Tabela que aponta para outra do mesmo cliente leva a conta na chave estrangeira
   (`(conta_id, conexao_id)`): o banco recusa o cruzamento mesmo se o código errar.
4. Uma conta do ML só pode estar ligada a um cadastro (`ml_user_id` único).
5. Token do ML nunca sai do servidor: nem em resposta de API, nem em log.

`src/isolamento.test.ts` sobe o servidor com dois clientes e um Mercado Livre de mentira e confere
essas regras, inclusive que tabela nova sem `conta_id` faz o teste falhar.

## Rodar

```bash
npm install
docker compose up -d            # Postgres em localhost:5433
cp .env.example .env            # preencha TOKEN_ENC_KEY (openssl rand -base64 32) e o app do ML
npm run dev                     # http://localhost:3020
npm test                        # não precisa de Postgres nem de ML (usa PGlite, um Postgres em memória)
```

Para conectar uma conta de verdade é preciso criar o **aplicativo do produto** no DevCenter do
Mercado Livre (separado do app da MCS), com permissão de leitura e de promoções e a redirect URI
`https://SEU-DOMINIO/oauth/ml/callback`.

## Cobrar antes de ter cobrança automática

Enquanto o gateway (Pix e cartão) não entra, dá para vender: o cliente paga por fora e você libera o plano.

```bash
npm run plano -- cliente@loja.com profissional 30   # vale 30 dias
npm run plano -- cliente@loja.com piloto            # sem vencimento
# em produção:
docker compose -f docker-compose.prod.yml exec app node dist/planoCli.js cliente@loja.com profissional 30
```

## Deploy (servidor próprio, separado da MCS)

**EasyPanel** (a VPS escolhida): siga o [DEPLOY-EASYPANEL.md](DEPLOY-EASYPANEL.md).

Outro servidor com Docker:

1. No repositório próprio, o `.github/workflows/build.yml` testa e publica a imagem em `ghcr.io/<dono>/<repo>` a cada push na `main`.
2. No servidor: copie `docker-compose.prod.yml` e um `.env` (com `BASE_URL`, `TOKEN_ENC_KEY`, `POSTGRES_PASSWORD`, `ML_CLIENT_ID`, `ML_CLIENT_SECRET`, `ML_REDIRECT_URI`) e rode `docker compose -f docker-compose.prod.yml up -d`.
3. Um proxy com HTTPS na frente, apontando para `127.0.0.1:3020`.
4. O banco sobe junto, com backup diário em `./backups`. As migrações rodam sozinhas na subida.

## O que falta para o MVP

- Frete médio das vendas para anúncio sem frete grátis (depende de ler pedidos). Hoje a conta desses
  anúncios sai sem frete.
- Fila de varredura em processo separado, com limite de chamadas por conta.
- Aviso de anúncio que ficou sem promoção (precisa do histórico de fotos por dia).
- Custo vindo do Tiny e do Bling (hoje é digitado ou colado).
- Recuperar senha por e-mail e confirmar e-mail no cadastro.
- Cobrança automática (Pix e cartão recorrente) ligada aos planos, e teste grátis de 14 dias.
- Painel definitivo.
