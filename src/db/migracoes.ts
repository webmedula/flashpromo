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
];
