/**
 * Migracoes do banco, em ordem. Nunca edite uma que ja foi para producao: acrescente outra.
 *
 * REGRA DO MULTI-TENANT: toda tabela com dado de cliente tem `conta_id NOT NULL` apontando para
 * `contas` com ON DELETE CASCADE (apagar a conta apaga tudo dela), e toda consulta filtra por ela.
 * Onde uma tabela aponta para outra do mesmo cliente, a chave estrangeira leva a conta junto
 * (conta_id, id): o proprio banco recusa uma varredura de um cliente presa a conexao de outro.
 */
export const MIGRACOES: Array<{ id: string; sql: string }> = [
  {
    id: '001_base',
    sql: `
      CREATE TABLE contas (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        nome text NOT NULL,
        plano text NOT NULL DEFAULT 'piloto',
        limite_conexoes_ml integer NOT NULL DEFAULT 1,
        limite_anuncios integer NOT NULL DEFAULT 1000,
        -- Aderir pelo painel nasce desligado em toda conta (a trava PROMOCOES_ENABLED da MCS, por cliente).
        adesao_habilitada boolean NOT NULL DEFAULT false,
        criada_em timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE usuarios (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        email text NOT NULL UNIQUE CHECK (email = lower(email)),
        nome text NOT NULL,
        senha_hash text NOT NULL,
        papel text NOT NULL DEFAULT 'dono',
        criado_em timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX usuarios_conta ON usuarios(conta_id);

      -- So o hash do token da sessao fica no banco: quem ler o banco nao consegue entrar como ninguem.
      CREATE TABLE sessoes (
        token_hash text PRIMARY KEY,
        usuario_id uuid NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        criada_em timestamptz NOT NULL DEFAULT now(),
        expira_em timestamptz NOT NULL
      );
      CREATE INDEX sessoes_usuario ON sessoes(usuario_id);

      -- "state" do OAuth do ML: preso a conta e ao usuario que clicou em conectar, uso unico, 10 minutos.
      CREATE TABLE oauth_estados (
        estado_hash text PRIMARY KEY,
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        usuario_id uuid NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        expira_em timestamptz NOT NULL
      );

      CREATE TABLE conexoes_ml (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        -- Uma conta do ML so pode estar ligada a UM cliente: o refresh token do ML e de uso unico,
        -- e dois cadastros renovando o mesmo login se derrubariam.
        ml_user_id text NOT NULL UNIQUE,
        apelido text,
        site_id text,
        access_token_cifrado text,
        refresh_token_cifrado text,
        access_expira_em timestamptz,
        status text NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa', 'desconectada')),
        motivo_desconexao text,
        conectada_em timestamptz NOT NULL DEFAULT now(),
        atualizada_em timestamptz NOT NULL DEFAULT now(),
        UNIQUE (conta_id, id)
      );
      CREATE INDEX conexoes_ml_conta ON conexoes_ml(conta_id);

      -- Resultado de cada varredura de promocoes. Nesta primeira fatia o resultado inteiro fica num jsonb
      -- (o que na MCS e o promocoes-cache.json); com a fila de varredura ele vira tabelas de propostas.
      CREATE TABLE varreduras (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        conexao_id uuid NOT NULL,
        status text NOT NULL CHECK (status IN ('rodando', 'ok', 'erro')),
        iniciada_em timestamptz NOT NULL DEFAULT now(),
        terminada_em timestamptz,
        erro text,
        resultado jsonb,
        FOREIGN KEY (conta_id, conexao_id) REFERENCES conexoes_ml(conta_id, id) ON DELETE CASCADE
      );
      CREATE INDEX varreduras_conexao ON varreduras(conta_id, conexao_id, iniciada_em DESC);

      -- Quem fez o que: cadastro, login, conectar e desconectar o ML. A adesao a promocoes vai gravar aqui.
      CREATE TABLE auditoria (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        usuario_id uuid,
        acao text NOT NULL,
        detalhe jsonb,
        em timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX auditoria_conta ON auditoria(conta_id, em DESC);
    `,
  },
  {
    id: '002_adesao_custos_planos',
    sql: `
      -- Plano pago: ate quando a assinatura vale. NULL = sem vencimento (piloto). Enquanto a cobranca
      -- automatica nao existe, quem recebe o pagamento ajusta isto pelo comando "npm run plano".
      ALTER TABLE contas ADD COLUMN assinatura_ate timestamptz;
      -- % de imposto sobre a venda informado pelo cliente (Simples etc.). NULL = nao informado.
      ALTER TABLE contas ADD COLUMN imposto_pct numeric(5,2) CHECK (imposto_pct >= 0 AND imposto_pct < 100);
      -- Quem ligou o "aderir pelo painel" e quando aceitou o aviso de que isso muda precos no ML.
      ALTER TABLE contas ADD COLUMN adesao_aceita_em timestamptz;
      ALTER TABLE contas ADD COLUMN adesao_aceita_por uuid;

      -- Custo do produto por anuncio, digitado ou colado de planilha pelo cliente.
      CREATE TABLE custos (
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        item_id text NOT NULL,
        custo numeric(12,2) NOT NULL CHECK (custo >= 0),
        atualizado_em timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (conta_id, item_id)
      );

      -- Simulacao de adesao: o pedido exato que sera enviado ao ML, valido por 30 minutos e por um uso.
      CREATE TABLE simulacoes (
        token_hash text PRIMARY KEY,
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        conexao_id uuid NOT NULL,
        usuario_id uuid NOT NULL,
        dados jsonb NOT NULL,
        expira_em timestamptz NOT NULL,
        FOREIGN KEY (conta_id, conexao_id) REFERENCES conexoes_ml(conta_id, id) ON DELETE CASCADE
      );

      -- Toda adesao pedida: quem clicou, o que foi enviado, o que o ML respondeu (aceite ou recusa).
      CREATE TABLE adesoes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        conexao_id uuid NOT NULL,
        usuario_id uuid,
        quando timestamptz NOT NULL DEFAULT now(),
        item_id text NOT NULL,
        titulo text,
        tipo text NOT NULL,
        promocao_id text,
        nome text,
        corpo jsonb NOT NULL,
        preco_final numeric(12,2),
        status text NOT NULL CHECK (status IN ('sucesso', 'erro')),
        resposta_ml jsonb,
        erro text,
        conta jsonb,
        FOREIGN KEY (conta_id, conexao_id) REFERENCES conexoes_ml(conta_id, id) ON DELETE CASCADE
      );
      CREATE INDEX adesoes_conta ON adesoes(conta_id, quando DESC);
    `,
  },
  {
    id: '003_email_diario',
    sql: `
      -- E-mail diario de oportunidades: ligado no cadastro, o dono desliga no painel.
      ALTER TABLE contas ADD COLUMN email_diario boolean NOT NULL DEFAULT true;
      -- Dia (de Brasilia, AAAA-MM-DD) do ultimo resumo tratado: garante um e-mail por dia por conta.
      ALTER TABLE contas ADD COLUMN email_diario_dia text;
    `,
  },
  {
    id: '004_adesao_automatica',
    sql: `
      -- Quem pediu cada adesao: o clique no painel ou a adesao automatica.
      ALTER TABLE adesoes ADD COLUMN origem text NOT NULL DEFAULT 'painel' CHECK (origem IN ('painel', 'automatica'));

      -- Regras da adesao automatica, uma linha por conta. Nasce desligada (sem linha = desligada).
      CREATE TABLE regras_adesao_auto (
        conta_id uuid PRIMARY KEY REFERENCES contas(id) ON DELETE CASCADE,
        -- desligado: nada acontece; simulacao: so registra o que faria; ligado: adere de verdade
        modo text NOT NULL DEFAULT 'desligado' CHECK (modo IN ('desligado', 'simulacao', 'ligado')),
        lucro_minimo numeric(12,2) NOT NULL DEFAULT 0 CHECK (lucro_minimo >= 0),
        margem_minima numeric(5,2) CHECK (margem_minima >= 0 AND margem_minima < 100),
        desconto_maximo numeric(5,2) CHECK (desconto_maximo > 0 AND desconto_maximo <= 100),
        tipos jsonb NOT NULL,
        anuncios_incluidos jsonb NOT NULL DEFAULT '[]',
        anuncios_excluidos jsonb NOT NULL DEFAULT '[]',
        limite_diario integer NOT NULL DEFAULT 10 CHECK (limite_diario BETWEEN 1 AND 200),
        -- quem ligou o modo "ligado" e quando aceitou o aviso
        ligada_em timestamptz,
        ligada_por uuid,
        atualizado_em timestamptz NOT NULL DEFAULT now()
      );

      -- O que a adesao automatica fez (ou faria, no modo simulacao) e o que ela pulou, com o motivo.
      CREATE TABLE adesao_auto_registros (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conta_id uuid NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
        conexao_id uuid NOT NULL,
        quando timestamptz NOT NULL,
        item_id text NOT NULL,
        titulo text,
        tipo text NOT NULL,
        promocao_id text,
        nome text,
        preco_final numeric(12,2),
        lucro numeric(12,2),
        margem numeric(7,2),
        resultado text NOT NULL CHECK (resultado IN ('simulada', 'aderida', 'recusada', 'pulada')),
        motivo text,
        adesao_id uuid,
        FOREIGN KEY (conta_id, conexao_id) REFERENCES conexoes_ml(conta_id, id) ON DELETE CASCADE
      );
      CREATE INDEX adesao_auto_registros_conta ON adesao_auto_registros(conta_id, quando DESC);
    `,
  },
];
