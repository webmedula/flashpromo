# Subir o FlashPromo no EasyPanel

O FlashPromo roda como dois serviços num projeto **próprio** do EasyPanel: o app (montado a partir
do `Dockerfile` deste repositório) e um Postgres só dele. Não use o `db` de outro projeto: assim os
dados dos clientes ficam separados do resto da VPS e o backup é só deles.

## 1. Projeto

No painel, **Criar Projeto** → nome `flashpromo`.

## 2. Postgres

Dentro do projeto: **+ Serviço → Postgres**.

- Nome do serviço: `db`
- Banco: `flashpromo`, usuário: `flashpromo`, senha: gere uma forte.
- Depois de criar, copie a **URL de conexão interna** que o painel mostra. Fica parecida com
  `postgres://flashpromo:SENHA@flashpromo_db:5432/flashpromo`.
- Em **Backups**, ligue o backup diário para um destino fora da VPS (S3, Backblaze, etc.).

## 3. App

**+ Serviço → App**, nome `app`.

**Fonte**: GitHub → dono `webmedula`, repositório `flashpromo`, branch `main`, caminho `/`.
**Build**: Dockerfile (o arquivo `Dockerfile` na raiz).
(Se o repositório for privado, o EasyPanel pede um token do GitHub em Configurações → GitHub.)

**Ambiente**: cole o bloco abaixo e preencha.

```
NODE_ENV=production
PORT=3020
BASE_URL=https://flashpromo.SEU-DOMINIO
DATABASE_URL=postgres://flashpromo:SENHA@flashpromo_db:5432/flashpromo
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

- `DATABASE_URL`: a URL interna copiada no passo 2.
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

No serviço `app`, abra o **Console** e rode:

```
node dist/planoCli.js email@cliente.com profissional 30
```

(planos: `essencial`, `profissional`, `escala`, `piloto`; o último número é a quantidade de dias.)
