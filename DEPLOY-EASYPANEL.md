# Subir o FlashPromo no EasyPanel

O FlashPromo roda como um serviço **app** dentro do projeto `n8n` do EasyPanel (montado a partir do
`Dockerfile` deste repositório) e usa o serviço `postgres` que já existe nesse projeto, com **banco e
usuário próprios**. Ele não enxerga as tabelas do n8n nem dos outros serviços, e eles não enxergam as
dele.

## 1. Banco e usuário no Postgres existente

No projeto `n8n`, abra o serviço `postgres` → **Console** (ou qualquer cliente SQL conectado como o
usuário administrador do serviço) e rode `psql -U postgres` (troque pelo usuário administrador, se for
outro). Depois:

```sql
CREATE ROLE flashpromo WITH LOGIN PASSWORD 'TROQUE-POR-UMA-SENHA-FORTE';
CREATE DATABASE flashpromo OWNER flashpromo;
REVOKE CONNECT ON DATABASE flashpromo FROM PUBLIC;
GRANT CONNECT ON DATABASE flashpromo TO flashpromo;
```

Com isso o usuário `flashpromo` é dono só do banco `flashpromo` e cria as tabelas sozinho na primeira
subida. Ele não tem acesso aos bancos dos outros serviços (a não ser que algum deles tenha dado acesso a
`PUBLIC`; confira com `\l` no psql).

A URL interna fica assim (no EasyPanel o host é `<projeto>_<serviço>`):

```
postgres://flashpromo:SENHA@n8n_postgres:5432/flashpromo
```

## 2. Backup

O banco `flashpromo` guarda os clientes e os tokens do Mercado Livre deles: precisa de backup fora da
VPS.

- No serviço `postgres` → **Backups**, veja qual banco ele copia. Se o backup cobre só o banco do n8n,
  crie outro backup para o banco `flashpromo`, com destino fora da VPS (S3, Backblaze, etc.).
- Teste uma restauração uma vez antes de ter clientes pagando.

## 3. App

No projeto `n8n`: **+ Serviço → App**, nome `flashpromo`.

**Fonte**: GitHub → dono `webmedula`, repositório `flashpromo`, branch `main`, caminho `/`.
**Build**: Dockerfile (o arquivo `Dockerfile` na raiz).
(Se o repositório for privado, o EasyPanel pede um token do GitHub em Configurações → GitHub.)

**Ambiente**: cole o bloco abaixo e preencha.

```
NODE_ENV=production
PORT=3020
BASE_URL=https://flashpromo.SEU-DOMINIO
DATABASE_URL=postgres://flashpromo:SENHA@n8n_postgres:5432/flashpromo
TOKEN_ENC_KEY=
ML_CLIENT_ID=
ML_CLIENT_SECRET=
ML_REDIRECT_URI=https://flashpromo.SEU-DOMINIO/oauth/ml/callback
VARREDURA_INTERVALO_HORAS=6
VARREDURA_PARALELAS=4
SESSAO_DIAS=30
NOME_DO_PRODUTO=FlashPromo
SMTP_URL=
EMAIL_REMETENTE=FlashPromo <avisos@SEU-DOMINIO>
EMAIL_DIARIO_HORA=8
```

- `DATABASE_URL`: a URL do passo 1, com a senha que você criou.
- `TOKEN_ENC_KEY`: gere com `openssl rand -base64 32`. Guarde uma cópia fora da VPS (gerenciador de
  senhas). Se perder, todos os clientes precisam reconectar o Mercado Livre.
- `ML_CLIENT_ID` / `ML_CLIENT_SECRET`: do aplicativo do FlashPromo no DevCenter do ML (passo 5).
  Sem eles o painel sobe, mas ninguém conecta a conta do ML.
- `SMTP_URL`: deixe vazio até ter o serviço de e-mail. Sem ele o e-mail diário fica desligado e o
  resto funciona.

**Domínios**: adicione `flashpromo.SEU-DOMINIO`, HTTPS ligado, **porta 3020**. No DNS do domínio,
crie um registro A apontando esse nome para o IP da VPS.

**Deploy**: clique em Deploy. As tabelas do banco são criadas sozinhas na subida.
Para atualizar a cada merge na `main`, ligue o **Auto Deploy** do serviço.

## 4. Conferir

Abra `https://flashpromo.SEU-DOMINIO/health`. Deve responder com `"banco": true`. Se
`mlAppConfigurado` vier `false`, faltam as variáveis do ML.

## 5. Aplicativo do Mercado Livre

No DevCenter do ML (https://developers.mercadolivre.com.br/devcenter), crie um aplicativo **novo**,
separado do da MCS:

- Redirect URI: `https://flashpromo.SEU-DOMINIO/oauth/ml/callback` (igual à `ML_REDIRECT_URI`).
- Permissões: leitura e promoções.
- Copie Client ID e Client Secret para o ambiente do app e faça Deploy de novo.

## 6. Liberar plano de um cliente (pagamento por Pix)

No serviço `flashpromo`, abra o **Console** e rode:

```
node dist/planoCli.js email@cliente.com profissional 30
```

(planos: `essencial`, `profissional`, `escala`, `piloto`; o último número é a quantidade de dias.)
