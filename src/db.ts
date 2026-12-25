// Banco de dados real: PostgreSQL (alvo: Neon gratuito + Render).
//
// Desenho multi-loja: TODA tabela de negócio tem loja_id e TODA consulta
// filtra por ele. O servidor carrega o estado de UMA loja (a do usuário
// logado) dentro de uma transação com trava na linha da loja, roda as
// regras de domínio (src/dominio.ts) e grava de volta na mesma transação.
// IDs de outra loja não existem no estado carregado — forçar ID alheio
// resulta em "não encontrado", nunca em vazamento.
//
// Todas as consultas são parametrizadas ($1, $2...): nenhum valor do usuário
// é concatenado em SQL. Campos sensíveis (CPF, localizador, código do
// cliente, código de devolução) são cifrados (AES-256-GCM, src/seguranca.ts).
import pg from "pg";
import { statusAssinatura, type AssinaturaLoja } from "./assinatura-status.js";
import type { Banco, Usuario } from "./tipos.js";
import { agora, logErroSanitizado, novoId } from "./util.js";
import {
  cifrar, cpfValido, decifrar, decifrarResultado, gerarCodigoMotoboy,
  hashSensivel, hashesSensivel, hashToken,
  novoTokenSessao,
} from "./seguranca.js";
import { hashSenhaAsync, verificarSenhaAsync } from "./seguranca.js";

// Tabela inicial de uma loja nova (ajustável com a loja fechada).
export function tabelaPadrao(criadaEm = agora()): Banco["tabelas"][number] {
  return {
    versao: 1,
    criadaEm,
    faixas: [
      { ateKm: 3, valor: 7 },
      { ateKm: 6, valor: 10 },
      { ateKm: 10, valor: 14 },
      { ateKm: 15, valor: 18 },
    ],
    regioes: [],
  };
}

export interface Consultavel {
  query(texto: string, params?: unknown[]): Promise<{ rows: any[] }>;
}
export interface PoolMinimo extends Consultavel {
  connect(): Promise<Consultavel & { release(): void }>;
  end?(): Promise<void>;
}

export function criarPool(): PoolMinimo {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL não definida. Configure o PostgreSQL (Neon em produção; " +
        "docker-compose local para desenvolvimento — ver README).",
    );
  }
  const pool = new pg.Pool({
    connectionString: url,
    // Neon/Render exigem TLS; verificação completa do certificado.
    ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: true },
    max: 10,
    // Conexão ociosa fica 5 min (era 30s): fechar/reabrir TLS com o Neon a
    // cada pausa custava centenas de ms no primeiro clique. keepAlive
    // evita a conexão morrer em silêncio atrás do proxy do Render/Neon.
    idleTimeoutMillis: 5 * 60_000,
    keepAlive: true,
    connectionTimeoutMillis: 10_000,
    query_timeout: 20_000,
  });
  // P0-2: erro em conexão ociosa do pool (Neon fechando, rede
  // caindo) é evento 'error' no Pool — sem ouvinte, o Node encerra o
  // processo inteiro. Log sanitizado (sem connection string) e segue:
  // a próxima query abre conexão nova.
  pool.on("error", (erro) => {
    logErroSanitizado("erro ocioso no pool do banco (processo segue)", erro);
  });
  return pool as unknown as PoolMinimo;
}

// ------------------------------------------------------------- migrations
// Versionadas e idempotentes: cada versão roda uma vez, registrada em
// schema_migracoes, na MESMA transação do registro (ver migrar). Nunca
// editar uma migration já aplicada — criar a próxima. `executar` é o
// passo em código de migrations que precisam consultar o estado antes
// (guardas que SQL puro não expressa sem plpgsql).
export interface Migracao {
  versao: number;
  sql: string;
  executar?: (tx: Consultavel) => Promise<void>;
}
export const MIGRACOES: Migracao[] = [
  {
    versao: 1,
    sql: `
CREATE TABLE IF NOT EXISTS lojas (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  aberta BOOLEAN NOT NULL DEFAULT true,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  ifood_merchant_id TEXT,
  criada_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usuarios (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  nome TEXT NOT NULL,
  login TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL,
  perfil TEXT NOT NULL CHECK (perfil IN ('administrador','despachante','motoboy')),
  motoboy_id TEXT,
  criado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usuarios_loja ON usuarios(loja_id);
CREATE TABLE IF NOT EXISTS motoboys (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL,
  placa TEXT NOT NULL DEFAULT '',
  cpf_cifrado TEXT NOT NULL DEFAULT '',
  ativo_hoje BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'offline',
  ordem_fila INTEGER NOT NULL DEFAULT 0,
  diaria DOUBLE PRECISION NOT NULL DEFAULT 0,
  diaria_alterada_em TEXT,
  diaria_alterada_por TEXT,
  localizacao JSONB
);
CREATE INDEX IF NOT EXISTS idx_motoboys_loja ON motoboys(loja_id);
CREATE TABLE IF NOT EXISTS pedidos (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  codigo TEXT NOT NULL,
  localizador_cifrado TEXT NOT NULL DEFAULT '',
  ifood_order_id TEXT,
  cliente TEXT NOT NULL,
  itens_resumo TEXT NOT NULL DEFAULT '',
  endereco TEXT NOT NULL DEFAULT '',
  bairro TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  pagamento TEXT NOT NULL,
  troco_para DOUBLE PRECISION,
  valor_pedido DOUBLE PRECISION NOT NULL DEFAULT 0,
  tem_bebida BOOLEAN NOT NULL DEFAULT false,
  bebida_sugerida BOOLEAN NOT NULL DEFAULT false,
  observacao_cliente TEXT NOT NULL DEFAULT '',
  observacao_loja TEXT NOT NULL DEFAULT '',
  observacao_loja_autor TEXT,
  observacao_loja_em TEXT,
  status TEXT NOT NULL,
  motoboy_id TEXT,
  ordem_entrega INTEGER,
  valor_rota DOUBLE PRECISION,
  tabela_versao INTEGER,
  criado_em TEXT NOT NULL,
  despachado_em TEXT,
  entregue_em TEXT,
  codigo_cliente_cifrado TEXT,
  distancia_confirmacao_m INTEGER,
  tentativas_codigo INTEGER NOT NULL DEFAULT 0,
  valor_recebido DOUBLE PRECISION,
  codigo_devolucao_cifrado TEXT,
  pagamento_rota_cancelada JSONB,
  localizacao_errada JSONB,
  anonimizado_em TEXT
);
CREATE INDEX IF NOT EXISTS idx_pedidos_loja_status ON pedidos(loja_id, status);
CREATE INDEX IF NOT EXISTS idx_pedidos_loja_motoboy ON pedidos(loja_id, motoboy_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pedidos_ifood ON pedidos(loja_id, ifood_order_id) WHERE ifood_order_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS tabelas_valores (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  versao INTEGER NOT NULL,
  criada_em TEXT NOT NULL,
  faixas JSONB NOT NULL,
  regioes JSONB NOT NULL,
  UNIQUE (loja_id, versao)
);
CREATE TABLE IF NOT EXISTS lancamentos (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  motoboy_id TEXT NOT NULL,
  tipo TEXT NOT NULL,
  valor DOUBLE PRECISION NOT NULL,
  descricao TEXT NOT NULL,
  pedido_codigo TEXT,
  criado_em TEXT NOT NULL,
  autor TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lancamentos_loja_motoboy ON lancamentos(loja_id, motoboy_id, criado_em);
CREATE TABLE IF NOT EXISTS solicitacoes (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  motoboy_id TEXT NOT NULL,
  tipo TEXT NOT NULL,
  valor DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL,
  criado_em TEXT NOT NULL,
  resolvido_em TEXT
);
CREATE INDEX IF NOT EXISTS idx_solicitacoes_loja ON solicitacoes(loja_id, status);
CREATE TABLE IF NOT EXISTS mensagens (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  motoboy_id TEXT NOT NULL,
  de TEXT NOT NULL,
  autor_nome TEXT NOT NULL,
  texto TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mensagens_loja_motoboy ON mensagens(loja_id, motoboy_id, criado_em);
CREATE TABLE IF NOT EXISTS diarias_lancadas (
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  motoboy_id TEXT NOT NULL,
  dia TEXT NOT NULL,
  PRIMARY KEY (loja_id, motoboy_id, dia)
);
CREATE TABLE IF NOT EXISTS sessoes (
  token_hash TEXT PRIMARY KEY,
  usuario_id TEXT NOT NULL REFERENCES usuarios(id),
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  criada_em TEXT NOT NULL,
  expira_em TEXT NOT NULL,
  ultimo_uso_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessoes_usuario ON sessoes(usuario_id);
CREATE TABLE IF NOT EXISTS login_falhas (
  login TEXT NOT NULL,
  ip TEXT NOT NULL,
  tentativas INTEGER NOT NULL DEFAULT 0,
  bloqueado_ate TEXT,
  atualizado_em TEXT NOT NULL,
  PRIMARY KEY (login, ip)
);
CREATE TABLE IF NOT EXISTS auditoria (
  id TEXT PRIMARY KEY,
  loja_id TEXT,
  usuario_id TEXT,
  acao TEXT NOT NULL,
  detalhe JSONB NOT NULL DEFAULT '{}'::jsonb,
  criado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auditoria_loja ON auditoria(loja_id, criado_em);
`,
  },
  {
    // Sessões longas com renovação silenciosa: família de sessão, rotação
    // diária do token, detecção de reuso do token anterior, revogação
    // imediata e conta desativável. Ver docs/seguranca.md ("Sessões").
    versao: 2,
    sql: `
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS ativo BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS desativado_em TEXT;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS desativado_por TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS desativado BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS desativado_em TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS desativado_por TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS id TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS familia_id TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS manter_conectado BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS token_emitido_em TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS token_anterior_hash TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS anterior_valido_ate TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS token_anterior2_hash TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS anterior2_valido_ate TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS revogada_em TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS revogacao_motivo TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS aparelho_id_hash TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS aparelho_nome TEXT;
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS autenticado_em TEXT;
UPDATE sessoes
   SET id = COALESCE(id, token_hash),
       familia_id = COALESCE(familia_id, token_hash),
       token_emitido_em = COALESCE(token_emitido_em, criada_em),
       autenticado_em = COALESCE(autenticado_em, criada_em)
 WHERE id IS NULL OR familia_id IS NULL OR token_emitido_em IS NULL OR autenticado_em IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessoes_id ON sessoes(id);
CREATE INDEX IF NOT EXISTS idx_sessoes_familia ON sessoes(familia_id);
CREATE INDEX IF NOT EXISTS idx_sessoes_anterior ON sessoes(token_anterior_hash);
CREATE INDEX IF NOT EXISTS idx_sessoes_anterior2 ON sessoes(token_anterior2_hash);
CREATE INDEX IF NOT EXISTS idx_sessoes_expira ON sessoes(expira_em);
`,
  },
  {
    // Painel da plataforma (superadministrador): tabelas SEPARADAS das lojas
    // (isolamento total — superadmin não pertence a loja nenhuma), loja
    // ativável/desativável e senha temporária com troca obrigatória.
    versao: 3,
    sql: `
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS ativa BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS desativada_em TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS desativada_por TEXT;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS senha_temporaria BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS plataforma_admins (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  login TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plataforma_sessoes (
  token_hash TEXT PRIMARY KEY,
  id TEXT,
  familia_id TEXT,
  admin_id TEXT NOT NULL REFERENCES plataforma_admins(id),
  criada_em TEXT NOT NULL,
  expira_em TEXT NOT NULL,
  ultimo_uso_em TEXT NOT NULL,
  manter_conectado BOOLEAN NOT NULL DEFAULT true,
  token_emitido_em TEXT,
  token_anterior_hash TEXT,
  anterior_valido_ate TEXT,
  token_anterior2_hash TEXT,
  anterior2_valido_ate TEXT,
  revogada_em TEXT,
  revogacao_motivo TEXT,
  aparelho_id_hash TEXT,
  aparelho_nome TEXT,
  autenticado_em TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plataforma_sessoes_id ON plataforma_sessoes(id);
CREATE INDEX IF NOT EXISTS idx_plataforma_sessoes_admin ON plataforma_sessoes(admin_id);
CREATE INDEX IF NOT EXISTS idx_plataforma_sessoes_anterior ON plataforma_sessoes(token_anterior_hash);
CREATE INDEX IF NOT EXISTS idx_plataforma_sessoes_anterior2 ON plataforma_sessoes(token_anterior2_hash);
`,
  },
  {
    // Autorização iFood distribuída por loja: refresh token CIFRADO
    // (AES-256-GCM, DATA_ENCRYPTION_KEY) e código de vínculo pendente com
    // o authorizationCodeVerifier também cifrado e expiração curta.
    // Tabelas separadas do estado da loja: token nunca entra no Banco
    // carregado para a tela. Ver docs/ifood-sandbox.md e docs/seguranca.md.
    versao: 4,
    sql: `
CREATE TABLE IF NOT EXISTS ifood_conexoes (
  loja_id TEXT PRIMARY KEY REFERENCES lojas(id),
  refresh_token_cifrado TEXT NOT NULL,
  merchant_id TEXT,
  status TEXT NOT NULL DEFAULT 'conectado',
  conectado_em TEXT NOT NULL,
  atualizado_em TEXT NOT NULL,
  falha_em TEXT
);
CREATE TABLE IF NOT EXISTS ifood_autorizacoes_pendentes (
  loja_id TEXT PRIMARY KEY REFERENCES lojas(id),
  user_code TEXT NOT NULL,
  verifier_cifrado TEXT NOT NULL,
  expira_em TEXT NOT NULL,
  criado_em TEXT NOT NULL,
  criado_por TEXT
);
`,
  },
  {
    // Ingestão de pedidos do iFood: status da última sincronização por loja
    // (última verificação do polling/webhook, último pedido recebido e erro
    // recente em linguagem simples) para a página de Configurações.
    // Sem segredos e sem dados do cliente.
    versao: 5,
    sql: `
CREATE TABLE IF NOT EXISTS ifood_sincronizacoes (
  loja_id TEXT PRIMARY KEY REFERENCES lojas(id),
  ultima_verificacao_em TEXT,
  ultimo_pedido_em TEXT,
  ultimo_erro_em TEXT,
  ultimo_erro TEXT,
  atualizado_em TEXT NOT NULL
);
`,
  },
  {
    // Log de diagnóstico da integração iFood: cada falha relevante com
    // operação, endpoint, status HTTP e código/mensagem SANITIZADOS que o
    // iFood devolveu. Nunca token, segredo, código de autorização, verifier
    // ou dado pessoal do cliente. Retenção: últimos 200 por loja (expurgo
    // na gravação); erro idêntico repetido em até 10 min só incrementa
    // "repeticoes" para o polling não inundar a tabela.
    versao: 6,
    sql: `
CREATE TABLE IF NOT EXISTS ifood_erros_integracao (
  id TEXT PRIMARY KEY,
  loja_id TEXT REFERENCES lojas(id),
  criado_em TEXT NOT NULL,
  atualizado_em TEXT NOT NULL,
  operacao TEXT NOT NULL,
  endpoint TEXT,
  metodo TEXT,
  status_http INTEGER,
  codigo_erro TEXT,
  mensagem_ifood TEXT,
  mensagem_simples TEXT NOT NULL,
  contexto TEXT NOT NULL DEFAULT '{}',
  tentativa INTEGER,
  repeticoes INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_ifood_erros_loja
  ON ifood_erros_integracao(loja_id, atualizado_em);
`,
  },
  {
    // Cancelamento iFood: estado da solicitação (solicitado/recusado/
    // negociação com o cliente/confirmado) por pedido. O pedido só muda
    // de status quando o evento CANCELLED chega.
    versao: 7,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cancelamento_ifood JSONB;
`,
  },
  {
    // Conclusão do iFood (CONCLUDED) encerrando o pedido interno, itens
    // estruturados para cancelamento com seleção de itens e último
    // evento informativo registrado (rastreamento etc.).
    versao: 8,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS itens_ifood JSONB;
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS conclusao_ifood JSONB;
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS ultimo_evento_ifood JSONB;
`,
  },
  {
    // Performance (aditiva, só índices): roteamento de evento/webhook por
    // merchantId e por ifood_order_id acontecia sem índice (varredura da
    // tabela inteira a cada evento), e o carregamento do estado ordena
    // por criado_em dentro da loja. IF NOT EXISTS = idempotente.
    versao: 9,
    sql: `
CREATE INDEX IF NOT EXISTS idx_lojas_ifood_merchant
  ON lojas(ifood_merchant_id) WHERE ifood_merchant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pedidos_ifood_order
  ON pedidos(ifood_order_id) WHERE ifood_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pedidos_loja_criado
  ON pedidos(loja_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_lancamentos_loja_criado
  ON lancamentos(loja_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_mensagens_loja_criado
  ON mensagens(loja_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_sessoes_loja ON sessoes(loja_id);
`,
  },
  {
    // Confirmação de entrega: código cadastrado do pedido manual (cifrado,
    // nunca vai para a tela) e bloqueio temporário após tentativas de
    // código recusadas (iFood ou conferência local). tentativas_codigo já
    // existia; agora a tentativa é gravada em transação própria para não
    // se perder no rollback do erro.
    versao: 10,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS codigo_cliente_esperado_cifrado TEXT;
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS codigo_bloqueado_ate TEXT;
`,
  },
  {
    // Saída manual de emergência da loja (pedido despachado preso já
    // concluído/cancelado fora do app): registro auditável do encerramento.
    versao: 11,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS encerramento_manual JSONB;
`,
  },
  {
    // Turnos/diária por turno, retorno de despacho dentro do app e
    // leitura do chat (bolinha de notificação). Tudo aditivo: turnos
    // ausentes = padrão manhã/tarde/noite do domínio; diárias antigas
    // (motoboy+dia) continuam na tabela e valem como já lançadas.
    versao: 12,
    sql: `
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS turnos JSONB;
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS retornos_despacho JSONB;
ALTER TABLE lancamentos ADD COLUMN IF NOT EXISTS turno_id TEXT;
ALTER TABLE lancamentos ADD COLUMN IF NOT EXISTS turno_data TEXT;
ALTER TABLE lancamentos ADD COLUMN IF NOT EXISTS pedido_id TEXT;
ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS lida_loja_em TEXT;
ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS lida_motoboy_em TEXT;
`,
  },
  {
    // Valores recebidos pelo motoboy (dinheiro/notinha da maquininha):
    // saldo a devolver por pedido, confirmado pela loja. Aditivo.
    versao: 13,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS valor_a_cobrar DOUBLE PRECISION;
CREATE TABLE IF NOT EXISTS saldos_a_devolver (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  motoboy_id TEXT NOT NULL,
  pedido_id TEXT NOT NULL,
  pedido_codigo TEXT NOT NULL,
  valor DOUBLE PRECISION NOT NULL,
  forma TEXT NOT NULL,
  status TEXT NOT NULL,
  criado_em TEXT NOT NULL,
  confirmado_por TEXT,
  confirmado_em TEXT
);
CREATE INDEX IF NOT EXISTS idx_saldos_devolver_loja ON saldos_a_devolver(loja_id, status, criado_em);
`,
  },
  {
    // Pedido cancelado despachado e não devolvido: desfecho/decisão.
    versao: 14,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS nao_devolucao JSONB;
`,
  },
  {
    // Motoboy separado da loja (13/12/2026) + eliminação do despachante.
    // Aditiva e reversível: nenhuma tabela operacional muda de chave —
    // `motoboys` vira o VÍNCULO conta↔loja com o MESMO id de hoje, então
    // pedidos/lançamentos/chat/diárias/saldos não se movem. A conta global
    // guarda a identificação completa (D3 alterada): CPF validado e único
    // (hash p/ busca + cifrado), nascimento/endereço/CNH cifrados.
    versao: 15,
    sql: `
CREATE TABLE IF NOT EXISTS contas_motoboy (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL UNIQUE,
  email TEXT,
  senha_hash TEXT NOT NULL,
  senha_temporaria BOOLEAN NOT NULL DEFAULT false,
  cpf_cifrado TEXT NOT NULL DEFAULT '',
  cpf_hash TEXT,
  data_nascimento_cifrada TEXT NOT NULL DEFAULT '',
  endereco_cifrado TEXT NOT NULL DEFAULT '',
  cnh_cifrada TEXT NOT NULL DEFAULT '',
  placa TEXT NOT NULL DEFAULT '',
  codigo_hash TEXT NOT NULL UNIQUE,
  codigo_cifrado TEXT NOT NULL,
  codigo_gerado_em TEXT,
  loja_ativa_id TEXT REFERENCES lojas(id),
  loja_ativa_desde TEXT,
  ativo BOOLEAN NOT NULL DEFAULT true,
  desativado_em TEXT,
  desativado_por TEXT,
  identificacao_pendente BOOLEAN NOT NULL DEFAULT false,
  termos_aceitos_em TEXT,
  termos_versao TEXT,
  criado_em TEXT NOT NULL,
  atualizado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contas_motoboy_cpf
  ON contas_motoboy(cpf_hash) WHERE cpf_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_contas_motoboy_nome ON contas_motoboy(nome);
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS conta_id TEXT REFERENCES contas_motoboy(id);
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS status_vinculo TEXT NOT NULL DEFAULT 'ativo';
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS convidado_por TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS convidado_em TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS convite_expira_em TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS respondido_em TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS ultima_atividade_em TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS desligado_em TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS desligado_por TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS desligamento_motivo TEXT;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS bloqueado_pelo_motoboy BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE motoboys ADD COLUMN IF NOT EXISTS aviso_15_dias_em TEXT;
CREATE INDEX IF NOT EXISTS idx_motoboys_conta ON motoboys(conta_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_motoboys_vinculo_vivo
  ON motoboys(loja_id, conta_id)
  WHERE conta_id IS NOT NULL AND status_vinculo IN ('pendente','ativo','suspenso');
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS conta_motoboy_id TEXT REFERENCES contas_motoboy(id);
ALTER TABLE sessoes ALTER COLUMN usuario_id DROP NOT NULL;
ALTER TABLE sessoes ALTER COLUMN loja_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessoes_conta_motoboy ON sessoes(conta_motoboy_id);
`,
    // A constraint sessoes_um_dono sai do SQL puro e entra guardada por
    // pg_constraint (garantirConstraintSessoesUmDono): se uma subida
    // antiga aplicou a v15 e morreu antes de registrar, a reaplicação
    // não pode derrubar a subida com "constraint already exists".
    executar: garantirConstraintSessoesUmDono,
  },
  {
    // Um merchantId do iFood pertence a UMA loja só: índice único parcial
    // em lojas(ifood_merchant_id). NÃO é SQL puro porque, se produção já
    // tiver merchantId duplicado entre lojas, CREATE UNIQUE INDEX
    // derrubaria a subida — e dado nenhum pode ser apagado/mesclado
    // automaticamente para "resolver". O passo garantidor roda em toda
    // subida (ver migrar/garantirIndiceMerchantUnico): sem duplicados,
    // cria o índice; com duplicados, registra em auditoria + log e segue
    // SEM o índice até a plataforma resolver o vínculo duplicado — na
    // subida seguinte à resolução, o índice nasce sozinho.
    versao: 16,
    sql: "",
  },
  {
    // Módulo Logistics do iFood + botão CHEGUEI: chegada ao
    // cliente e etapas confirmadas por pedido, em JSONB aditivo.
    versao: 17,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS logistica JSONB;
`,
  },
  {
    // Assinatura mensal por loja: período pago, pausa manual/
    // automática do serviço e histórico de pagamentos confirmados pelo
    // administrador (sem dado de cartão). Lojas existentes nascem sem
    // assinatura registrada = funcionam como hoje até o admin ativar.
    versao: 18,
    sql: `
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS assinatura_inicio TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS assinatura_fim TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS assinatura_valor DOUBLE PRECISION;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS assinatura_forma TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS assinatura_pausa_automatica BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS servico_pausado_em TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS servico_pausado_por TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS servico_pausado_motivo TEXT;
ALTER TABLE lojas ADD COLUMN IF NOT EXISTS servico_pausa_tipo TEXT;
CREATE TABLE IF NOT EXISTS pagamentos_assinatura (
  id TEXT PRIMARY KEY,
  loja_id TEXT NOT NULL REFERENCES lojas(id),
  valor DOUBLE PRECISION NOT NULL,
  forma_pagamento TEXT NOT NULL,
  periodo_inicio TEXT NOT NULL,
  periodo_fim TEXT NOT NULL,
  observacao TEXT,
  registrado_por TEXT NOT NULL,
  registrado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pagamentos_assinatura_loja
  ON pagamentos_assinatura(loja_id, registrado_em);
`,
  },
  {
    // idempotência do confirmar pagamento (clique duplo/reenvio
    // não empilha mês em dobro) + índices dos relatórios do admin.
    versao: 19,
    sql: `
ALTER TABLE pagamentos_assinatura ADD COLUMN IF NOT EXISTS chave_idempotencia TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pagamentos_chave_idempotencia
  ON pagamentos_assinatura(chave_idempotencia)
  WHERE chave_idempotencia IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pedidos_entregue_loja
  ON pedidos(loja_id, entregue_em) WHERE status = 'entregue';
CREATE INDEX IF NOT EXISTS idx_pagamentos_registrado_em
  ON pagamentos_assinatura(registrado_em);
`,
  },
  {
    // anti-burla (só sinal): distância do GPS no CHEGUEI.
    versao: 20,
    sql: `
ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS distancia_chegada_m INTEGER;
`,
  },
  {
    // (a) sessão com escopo — o serviço Android de eventos ganha
    // sessão PRÓPRIA (escopo 'eventos', só long-poll), separada da sessão
    // da tela; antes os dois guardavam o MESMO token em lugares
    // diferentes e a rotação de um derrubava o outro por "reuso"
    // (login pedido a toda hora no aparelho). (b) Bloqueio de motoboy
    // pela plataforma: conta bloqueada não entra/opera, sessões caem,
    // extrato/saldo/histórico intactos; mensagem ao suporte registrada.
    versao: 21,
    sql: `
ALTER TABLE sessoes ADD COLUMN IF NOT EXISTS escopo TEXT NOT NULL DEFAULT 'app';
ALTER TABLE contas_motoboy ADD COLUMN IF NOT EXISTS bloqueado_em TEXT;
ALTER TABLE contas_motoboy ADD COLUMN IF NOT EXISTS bloqueado_por TEXT;
ALTER TABLE contas_motoboy ADD COLUMN IF NOT EXISTS bloqueio_motivo TEXT;
ALTER TABLE contas_motoboy ADD COLUMN IF NOT EXISTS suporte_token_hash TEXT;
ALTER TABLE contas_motoboy ADD COLUMN IF NOT EXISTS suporte_token_expira_em TEXT;
CREATE TABLE IF NOT EXISTS mensagens_suporte (
  id TEXT PRIMARY KEY,
  conta_motoboy_id TEXT NOT NULL REFERENCES contas_motoboy(id),
  texto TEXT NOT NULL,
  criada_em TEXT NOT NULL,
  lida_em TEXT,
  lida_por TEXT
);
CREATE INDEX IF NOT EXISTS idx_mensagens_suporte_criada
  ON mensagens_suporte(criada_em DESC);
CREATE INDEX IF NOT EXISTS idx_mensagens_suporte_conta
  ON mensagens_suporte(conta_motoboy_id, criada_em DESC);
`,
  },
  {
    // v1.26 Fases 3-4 (aditiva): índices da leitura enxuta/extrato por
    // período e contador de atraso progressivo por conta (persistido:
    // deploy não zera). Nenhuma coluna/tabela existente muda.
    versao: 22,
    sql: `
CREATE INDEX IF NOT EXISTS idx_pedidos_loja_status_criado
  ON pedidos(loja_id, status, criado_em);
CREATE INDEX IF NOT EXISTS idx_lancamentos_loja_motoboy_criado
  ON lancamentos(loja_id, motoboy_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_mensagens_loja_motoboy_criado
  ON mensagens(loja_id, motoboy_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_solicitacoes_loja_status_criado
  ON solicitacoes(loja_id, status, criado_em);
CREATE TABLE IF NOT EXISTS login_atraso_conta (
  login TEXT PRIMARY KEY,
  falhas INTEGER NOT NULL DEFAULT 0,
  ultimo_erro_em TEXT,
  atualizado_em TEXT NOT NULL
);
`,
  },
  {
    // v1.28 LGPD/Termos (aditiva): registro auditável do aceite dos
    // documentos públicos versionados (/termos, /privacidade) por
    // administrador de loja e por conta de motoboy. Quem não aceitou
    // a versão vigente não opera (despacho/rota nova), mas extrato,
    // saldo, histórico e rota já despachada continuam — mesma
    // filosofia da pausa/bloqueio. IP só como hash, nunca em claro.
    versao: 23,
    sql: `
CREATE TABLE IF NOT EXISTS aceites_documentos (
  id TEXT PRIMARY KEY,
  perfil TEXT NOT NULL,
  usuario_id TEXT,
  loja_id TEXT REFERENCES lojas(id),
  conta_motoboy_id TEXT REFERENCES contas_motoboy(id),
  versao TEXT NOT NULL,
  hash_documentos TEXT NOT NULL,
  ip_hash TEXT,
  aceito_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_aceites_usuario_versao
  ON aceites_documentos(usuario_id, versao) WHERE usuario_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_aceites_conta_versao
  ON aceites_documentos(conta_motoboy_id, versao) WHERE conta_motoboy_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_aceites_loja ON aceites_documentos(loja_id);
`,
  },
  {
    // v1.29 (aditiva): divergência do valor a devolver (D/N2 — esperado
    // x declarado) e aceite por versão+HASH (E: preencher a
    // identificação legal muda o hash e re-consulta quem aceitou o
    // texto com marcador; o índice único passa a incluir o hash para
    // o novo aceite coexistir com o registro antigo íntegro).
    versao: 24,
    sql: `
ALTER TABLE saldos_a_devolver ADD COLUMN IF NOT EXISTS valor_esperado DOUBLE PRECISION;
ALTER TABLE saldos_a_devolver ADD COLUMN IF NOT EXISTS valor_declarado DOUBLE PRECISION;
ALTER TABLE saldos_a_devolver ADD COLUMN IF NOT EXISTS divergencia BOOLEAN NOT NULL DEFAULT false;
DROP INDEX IF EXISTS idx_aceites_usuario_versao;
DROP INDEX IF EXISTS idx_aceites_conta_versao;
CREATE UNIQUE INDEX IF NOT EXISTS idx_aceites_usuario_versao_hash
  ON aceites_documentos(usuario_id, versao, hash_documentos) WHERE usuario_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_aceites_conta_versao_hash
  ON aceites_documentos(conta_motoboy_id, versao, hash_documentos) WHERE conta_motoboy_id IS NOT NULL;
`,
  },
];

// Constraint de dono único da sessão, idempotente: só adiciona se ainda
// não existir em pg_constraint (reaplicação de migration parcial).
async function garantirConstraintSessoesUmDono(tx: Consultavel): Promise<void> {
  const { rows } = await tx.query(
    "SELECT conname FROM pg_constraint WHERE conname = 'sessoes_um_dono'",
  );
  if (rows.length > 0) return;
  try {
    await tx.query(
      `ALTER TABLE sessoes ADD CONSTRAINT sessoes_um_dono
         CHECK ((usuario_id IS NOT NULL) <> (conta_motoboy_id IS NOT NULL))`,
    );
  } catch (e) {
    // Corrida/ambiente onde pg_constraint não reflete a constraint
    // (pg-mem dos testes): já existir não é erro de subida.
    const erro = e as { code?: string; message?: string };
    if (erro.code === "42710" || /already exists/i.test(erro.message ?? "")) return;
    throw e;
  }
}

// Índice único parcial do merchantId, protegido contra duplicados
// pré-existentes (ver migration 16). Devolve true se o índice está
// garantido; false se seguiu sem ele por duplicidade (registrado).
async function garantirIndiceMerchantUnico(
  tx: Consultavel,
  { registrarAuditoria = false }: { registrarAuditoria?: boolean } = {},
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT ifood_merchant_id, COUNT(*) AS total FROM lojas
      WHERE ifood_merchant_id IS NOT NULL
      GROUP BY ifood_merchant_id`,
  );
  const duplicados = rows.filter((r) => Number(r.total) > 1);
  if (duplicados.length > 0) {
    console.error(
      `[migracao] ${duplicados.length} merchantId(s) do iFood vinculados a mais de uma loja: ` +
        "índice único NÃO criado (nenhum vínculo foi apagado). " +
        "Resolva a duplicidade e reinicie: o índice é criado na próxima subida.",
    );
    if (registrarAuditoria) {
      await auditar(tx, null, null, "migracao.merchant_duplicado_sem_indice", {
        totalDuplicados: duplicados.length,
        merchantIdsDuplicados: duplicados
          .map((r) => String(r.ifood_merchant_id))
          .slice(0, 20),
      });
    }
    return false;
  }
  await tx.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_lojas_ifood_merchant_unico
       ON lojas(ifood_merchant_id) WHERE ifood_merchant_id IS NOT NULL`,
  );
  return true;
}

// Chave fixa do advisory lock das migrations (namespace próprio do app).
const LOCK_MIGRACOES = 727_272_727;

// Sobe o schema com segurança para duas instâncias subindo juntas:
// advisory lock transacional serializa quem migra (a outra espera e
// depois vê tudo aplicado), e cada migration + seu registro em
// schema_migracoes vivem na MESMA transação — morrer no meio não deixa
// migration aplicada sem registro (nem registro sem migration), então a
// próxima subida reaplica ou pula, sem estado parcial. DDL do PostgreSQL
// é transacional; CREATE INDEX aqui é o comum (não CONCURRENTLY, que não
// roda em transação) — tabelas do RotaCerta são pequenas.
export async function migrar(pool: Consultavel): Promise<void> {
  const executar = async (tx: Consultavel): Promise<void> => {
    try {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK_MIGRACOES]);
    } catch (e) {
      // pg-mem (testes) não implementa advisory lock. No PostgreSQL real
      // a função sempre existe; qualquer outro erro continua fatal.
      const mensagem = (e as Error)?.message ?? "";
      if (!/pg_advisory_xact_lock/.test(mensagem)) throw e;
      console.warn("[migracao] pg_advisory_xact_lock indisponível neste ambiente; seguindo sem lock");
    }
    // Sob o advisory lock não há corrida pela criação; consultar antes
    // evita depender de CREATE TABLE IF NOT EXISTS repetido.
    const tabelaMigracoes = await tx.query(
      "SELECT table_name FROM information_schema.tables WHERE table_name = 'schema_migracoes'",
    );
    if (tabelaMigracoes.rows.length === 0) {
      await tx.query(
        "CREATE TABLE schema_migracoes (versao INTEGER PRIMARY KEY, aplicada_em TEXT NOT NULL)",
      );
    }
    const { rows } = await tx.query("SELECT versao FROM schema_migracoes");
    const aplicadas = new Set(rows.map((r) => Number(r.versao)));
    let v16AplicadaAgora = false;
    for (const m of MIGRACOES) {
      if (aplicadas.has(m.versao)) continue;
      if (m.sql.trim()) await tx.query(m.sql);
      await m.executar?.(tx);
      await tx.query("INSERT INTO schema_migracoes (versao, aplicada_em) VALUES ($1, $2)", [
        m.versao,
        agora(),
      ]);
      if (m.versao === 16) v16AplicadaAgora = true;
    }
    // Índice único do merchantId: tentado em toda subida (migration 16),
    // para nascer sozinho depois que uma duplicidade for resolvida.
    // Auditoria só na primeira aplicação, para não repetir a cada boot.
    await garantirIndiceMerchantUnico(tx, { registrarAuditoria: v16AplicadaAgora });
    await migrarMotoboysLegados(tx);
    await migrarIndicesHmacV2(tx);
  };
  const comConnect = pool as PoolMinimo;
  if (typeof comConnect.connect === "function") {
    await emTransacao(comConnect, executar);
  } else {
    // Consultável sem connect (transação do chamador): roda nela; lock e
    // atomicidade são os da transação externa.
    await executar(pool);
  }
}

// Migração de dados do desenho novo (idempotente, roda a cada subida e só
// toca o que ainda não migrou):
//  - despachantes existentes: desativados + sessões revogadas (histórico
//    intacto; o nome continua nos recebimentos que confirmaram);
//  - cada motoboy atual vira conta global + vínculo com o MESMO id, mesma
//    senha (hash idêntico), loja ativa = loja atual e sessões vivas
//    migradas — ninguém reloga, nada de histórico/saldo/chat se move.
// Conta migrada nasce com identificação pendente (faltam nascimento,
// endereço e CNH do cadastro novo): ele completa no app, sem perder o
// acesso à loja onde já trabalha. CPF inválido/duplicado não ganha hash
// de unicidade e entra na pendência para conferência manual (sem fundir
// contas automaticamente).
export async function migrarMotoboysLegados(
  pool: Consultavel,
): Promise<{ contasCriadas: number; despachantesDesativados: number }> {
  let contasCriadas = 0;
  const desp = await pool.query(
    `UPDATE usuarios SET ativo = false, desativado_em = $1,
       desativado_por = 'plataforma (perfil despachante eliminado)'
     WHERE perfil = 'despachante' AND ativo = true RETURNING id`,
    [agora()],
  );
  if (desp.rows.length) {
    await pool.query(
      `UPDATE sessoes SET revogada_em = $1, revogacao_motivo = 'perfil_eliminado'
        WHERE revogada_em IS NULL AND usuario_id IN
          (SELECT id FROM usuarios WHERE perfil = 'despachante')`,
      [agora()],
    );
  }
  const { rows: pendentes } = await pool.query(
    `SELECT m.id AS vinculo_id, m.loja_id, m.nome, m.telefone, m.placa,
            m.cpf_cifrado, m.desativado, l.ativa AS loja_ativa,
            u.id AS usuario_id, u.senha_hash, u.senha_temporaria, u.criado_em AS usuario_criado_em
       FROM motoboys m JOIN lojas l ON l.id = m.loja_id
       LEFT JOIN usuarios u ON u.motoboy_id = m.id AND u.perfil = 'motoboy'
      WHERE m.conta_id IS NULL`,
  );
  for (const p of pendentes) {
    const telefone = String(p.telefone ?? "").replace(/\D/g, "");
    if (!telefone) continue;
    const existente = (
      await pool.query("SELECT id FROM contas_motoboy WHERE telefone = $1", [telefone])
    ).rows[0];
    let contaId: string = existente?.id;
    if (!contaId) {
      contaId = novoId();
      const cpf = decifrar(p.cpf_cifrado).replace(/\D/g, "");
      let cpfHash: string | null = null;
      if (cpfValido(cpf)) {
        const candidato = hashSensivel(cpf, "cpf");
        const [candV2, candV1] = hashesSensivel(cpf, "cpf");
        const usado = (
          await pool.query(
            "SELECT id FROM contas_motoboy WHERE cpf_hash IN ($1, $2)",
            [candV2, candV1],
          )
        ).rows[0];
        if (!usado) cpfHash = candidato;
      }
      const codigo = gerarCodigoMotoboy();
      const senhaHash = p.senha_hash ?? (await hashSenhaAsync(novoId() + novoId()));
      await pool.query(
        `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, senha_temporaria,
           cpf_cifrado, cpf_hash, placa, codigo_hash, codigo_cifrado, codigo_gerado_em,
           loja_ativa_id, loja_ativa_desde, ativo, identificacao_pendente, criado_em, atualizado_em)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,true,true,$14,$14)`,
        [
          contaId, p.nome, telefone, senhaHash, p.senha_temporaria === true,
          p.cpf_cifrado ?? "", cpfHash, p.placa ?? "",
          hashSensivel(codigo, "codigo"), cifrar(codigo), agora(),
          !p.desativado && p.loja_ativa !== false ? p.loja_id : null,
          !p.desativado && p.loja_ativa !== false ? agora() : null,
          agora(),
        ],
      );
      contasCriadas += 1;
    }
    const ultima = (
      await pool.query(
        `SELECT MAX(em) AS em FROM (
           SELECT MAX(despachado_em) AS em FROM pedidos WHERE motoboy_id = $1
           UNION ALL SELECT MAX(criado_em) FROM lancamentos WHERE motoboy_id = $1
           UNION ALL SELECT MAX(criado_em) FROM mensagens WHERE motoboy_id = $1
         ) x`,
        [p.vinculo_id],
      )
    ).rows[0]?.em;
    await pool.query(
      `UPDATE motoboys SET conta_id = $2,
         status_vinculo = $3,
         ultima_atividade_em = COALESCE(ultima_atividade_em, $4),
         desligado_em = CASE WHEN $3 = 'desligado' THEN COALESCE(desligado_em, $5) ELSE desligado_em END,
         desligado_por = CASE WHEN $3 = 'desligado' THEN COALESCE(desligado_por, 'loja') ELSE desligado_por END
       WHERE id = $1`,
      [
        p.vinculo_id, contaId, p.desativado ? "desligado" : "ativo",
        ultima ?? p.usuario_criado_em ?? agora(), agora(),
      ],
    );
    if (p.usuario_id) {
      // Sessões vivas migram para a conta: mesmo token, sem relogin.
      await pool.query(
        `UPDATE sessoes SET conta_motoboy_id = $2, usuario_id = NULL, loja_id = NULL
          WHERE usuario_id = $1`,
        [p.usuario_id, contaId],
      );
      await pool.query(
        `UPDATE usuarios SET ativo = false, desativado_em = $2,
           desativado_por = 'plataforma (conta global do motoboy)'
         WHERE id = $1`,
        [p.usuario_id, agora()],
      );
      // Aceite dos documentos registrado como usuário legado acompanha
      // a pessoa para a conta global (v1.28): converter não faz o
      // motoboy aceitar de novo nem perder o registro.
      await pool.query(
        `UPDATE aceites_documentos SET conta_motoboy_id = $2
          WHERE usuario_id = $1 AND conta_motoboy_id IS NULL`,
        [p.usuario_id, contaId],
      );
    }
  }
  return { contasCriadas, despachantesDesativados: desp.rows.length };
}

// ------------------------------------------------------------ transações
export async function emTransacao<T>(
  pool: PoolMinimo,
  fn: (tx: Consultavel) => Promise<T>,
): Promise<T> {
  const cliente = await pool.connect();
  try {
    await cliente.query("BEGIN");
    const resultado = await fn(cliente);
    await cliente.query("COMMIT");
    return resultado;
  } catch (e) {
    try {
      await cliente.query("ROLLBACK");
    } catch {
      /* conexão já quebrada */
    }
    throw e;
  } finally {
    cliente.release();
  }
}

// ------------------------------------------------- estado de uma loja
const json = (v: unknown): unknown =>
  typeof v === "string" ? JSON.parse(v) : (v ?? undefined);

// json_agg devolve array de objetos no PostgreSQL; o pg-mem (testes)
// aninha um nível a mais ([[...]]). Normaliza os dois formatos.
// Linha crua do banco (colunas snake_case): valores desconhecidos até o
// mapeamento de carregarLoja, que converte cada coleção para o tipo do
// domínio na fronteira (cast único por coleção, runtime idêntico).
type LinhaBanco = Record<string, unknown>;
const linhasAgregadas = (v: unknown): LinhaBanco[] => {
  const bruto: unknown = typeof v === "string" ? JSON.parse(v) : v;
  if (!Array.isArray(bruto)) return [];
  if (bruto.length === 1 && Array.isArray(bruto[0])) return bruto[0] as LinhaBanco[];
  return bruto as LinhaBanco[];
};

// Carrega o estado da loja em 2 consultas (loja + coleções agregadas numa
// só ida ao banco): com o PostgreSQL remoto (Neon), cada consulta extra é
// um RTT inteiro — antes eram 9 consultas sequenciais na mesma conexão.
export interface OpcoesCarregarLoja {
  travar?: boolean;
  // Leitura enxuta (Fase 3): só pedidos ativos + janela recente e
  // coleções recentes. Totais do histórico inteiro vêm de SUM no banco
  // (totaisLoja) e o extrato completo continua no endpoint paginado —
  // nada some, muda só o que o refresh carrega. Escrita (comLoja) NÃO
  // usa janela: domínio continua vendo o estado inteiro sob trava.
  janela?: { pedidosDias: number; recenteDias: number };
}
export async function carregarLoja(
  tx: Consultavel,
  lojaId: string,
  { travar = false, janela }: OpcoesCarregarLoja = {},
): Promise<Banco | null> {
  const cortePedidos = janela
    ? new Date(Date.now() - janela.pedidosDias * 24 * 3600_000).toISOString()
    : "";
  const corteRecente = janela
    ? new Date(Date.now() - janela.recenteDias * 24 * 3600_000).toISOString()
    : "";
  const filtroPedidos = janela
    ? ` AND (status NOT IN ('entregue','cancelado','devolvido','nao_devolvido')
              OR pagamento_rota_cancelada->>'status' = 'pendente'
              OR criado_em >= $2)`
    : "";
  const filtroLanc = janela ? " AND criado_em >= $3" : "";
  const filtroMsg = janela ? " AND criado_em >= $3" : "";
  const filtroSolic = janela
    ? " AND (status = 'pendente' OR criado_em >= $3)" : "";
  const filtroSaldos = janela
    ? " AND (status = 'pendente' OR criado_em >= $3)" : "";
  const paramsAgg = janela ? [lojaId, cortePedidos, corteRecente] : [lojaId];
  const buscarLoja = () => tx.query(
    `SELECT * FROM lojas WHERE id = $1${travar ? " FOR UPDATE" : ""}`,
    [lojaId],
  );
  const buscarAgg = () => tx.query(
      `SELECT
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM usuarios
                  WHERE loja_id = $1 AND perfil = 'administrador') x) AS usuarios,
        (SELECT COALESCE(json_agg(x ORDER BY x.ordem_fila), '[]'::json)
           FROM (SELECT m.*, c.nome AS conta_nome, c.telefone AS conta_telefone,
                        c.placa AS conta_placa, c.cpf_cifrado AS conta_cpf_cifrado,
                        c.loja_ativa_id AS conta_loja_ativa_id,
                        c.ativo AS conta_ativa,
                        c.identificacao_pendente AS conta_identificacao_pendente
                   FROM motoboys m
                   LEFT JOIN contas_motoboy c ON c.id = m.conta_id
                  WHERE m.loja_id = $1) x) AS motoboys,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM pedidos WHERE loja_id = $1${filtroPedidos}) x) AS pedidos,
        (SELECT COALESCE(json_agg(x ORDER BY x.versao), '[]'::json)
           FROM (SELECT * FROM tabelas_valores WHERE loja_id = $1) x) AS tabelas,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM lancamentos WHERE loja_id = $1${filtroLanc}) x) AS lancamentos,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM solicitacoes WHERE loja_id = $1${filtroSolic}) x) AS solicitacoes,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM mensagens WHERE loja_id = $1${filtroMsg}) x) AS mensagens,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM saldos_a_devolver WHERE loja_id = $1${filtroSaldos}) x) AS saldos,
        (SELECT COALESCE(json_agg(x), '[]'::json)
           FROM (SELECT motoboy_id, dia FROM diarias_lancadas WHERE loja_id = $1) x) AS diarias`,
      paramsAgg,
    );
  // Sem trava (leitura): loja + coleções em paralelo, sem transação e
  // sem FOR UPDATE — refresh não enfileira atrás de despacho/chat/GPS.
  // Com trava (escrita): sequencial na transação, como sempre.
  let loja: any;
  let agg: any;
  if (travar) {
    loja = (await buscarLoja()).rows[0];
    if (!loja) return null;
    agg = (await buscarAgg()).rows[0];
  } else {
    const [rLoja, rAgg] = await Promise.all([buscarLoja(), buscarAgg()]);
    loja = rLoja.rows[0];
    if (!loja) return null;
    agg = rAgg.rows[0];
  }
  const usuarios = linhasAgregadas(agg?.usuarios);
  const motoboys = linhasAgregadas(agg?.motoboys);
  const pedidos = linhasAgregadas(agg?.pedidos);
  const tabelas = linhasAgregadas(agg?.tabelas);
  const lancamentos = linhasAgregadas(agg?.lancamentos);
  const solicitacoes = linhasAgregadas(agg?.solicitacoes);
  const mensagens = linhasAgregadas(agg?.mensagens);
  const saldos = linhasAgregadas(agg?.saldos);
  const diarias = linhasAgregadas(agg?.diarias);
  return {
    loja: {
      id: loja.id,
      nome: loja.nome,
      aberta: loja.aberta,
      lat: loja.lat,
      lng: loja.lng,
      ifoodMerchantId: loja.ifood_merchant_id ?? undefined,
      turnos: json(loja.turnos) as Banco["loja"]["turnos"],
      ativa: loja.ativa !== false,
      desativadaEm: loja.desativada_em ?? undefined,
      desativadaPor: loja.desativada_por ?? undefined,
      assinaturaInicio: loja.assinatura_inicio ?? undefined,
      assinaturaFim: loja.assinatura_fim ?? undefined,
      assinaturaValor: loja.assinatura_valor ?? undefined,
      assinaturaForma: loja.assinatura_forma ?? undefined,
      assinaturaPausaAutomatica: loja.assinatura_pausa_automatica === true,
      servicoPausadoEm: loja.servico_pausado_em ?? undefined,
      servicoPausadoPor: loja.servico_pausado_por ?? undefined,
      servicoPausadoMotivo: loja.servico_pausado_motivo ?? undefined,
      servicoPausaTipo: loja.servico_pausa_tipo ?? undefined,
      criadaEm: loja.criada_em ?? undefined,
    },
    usuarios: usuarios.map((u) => ({
      id: u.id,
      lojaId: u.loja_id,
      nome: u.nome,
      login: u.login,
      senhaHash: u.senha_hash,
      perfil: u.perfil,
      motoboyId: u.motoboy_id ?? undefined,
      ativo: u.ativo !== false,
      desativadoEm: u.desativado_em ?? undefined,
      desativadoPor: u.desativado_por ?? undefined,
      senhaTemporaria: u.senha_temporaria === true,
    })) as Banco["usuarios"],
    motoboys: motoboys.map((m) => ({
      id: m.id,
      // Identidade vem da conta global (fonte única); colunas antigas do
      // vínculo são só cópia congelada para rollback.
      nome: m.conta_nome ?? m.nome,
      telefone: m.conta_telefone ?? m.telefone,
      placa: m.conta_placa ?? m.placa,
      cpf: decifrar((m.conta_cpf_cifrado ?? m.cpf_cifrado) as string | null | undefined),
      cpfIlegivel: decifrarResultado((m.conta_cpf_cifrado ?? m.cpf_cifrado) as string | null | undefined).ilegivel || undefined,
      ativoHoje: m.ativo_hoje,
      status: m.status,
      ordemFila: m.ordem_fila,
      diaria: m.diaria,
      diariaAlteradaEm: m.diaria_alterada_em ?? undefined,
      diariaAlteradaPor: m.diaria_alterada_por ?? undefined,
      desativado: m.desativado === true || m.status_vinculo === "desligado",
      desativadoEm: m.desativado_em ?? undefined,
      desativadoPor: m.desativado_por ?? undefined,
      // Localização só existe para a loja ativa dele.
      localizacao:
        m.conta_loja_ativa_id === lojaId
          ? (json(m.localizacao) as Banco["motoboys"][number]["localizacao"])
          : undefined,
      contaId: m.conta_id ?? undefined,
      statusVinculo: m.status_vinculo ?? "ativo",
      lojaAtiva: m.conta_id ? m.conta_loja_ativa_id === lojaId : undefined,
      convidadoPor: m.convidado_por ?? undefined,
      convidadoEm: m.convidado_em ?? undefined,
      conviteExpiraEm: m.convite_expira_em ?? undefined,
      respondidoEm: m.respondido_em ?? undefined,
      ultimaAtividadeEm: m.ultima_atividade_em ?? undefined,
      desligadoEm: m.desligado_em ?? undefined,
      desligadoPor: m.desligado_por ?? undefined,
      desligamentoMotivo: m.desligamento_motivo ?? undefined,
      bloqueadoPeloMotoboy: m.bloqueado_pelo_motoboy === true,
      aviso15DiasEm: m.aviso_15_dias_em ?? undefined,
    })) as Banco["motoboys"],
    pedidos: pedidos.map((p) => ({
      id: p.id,
      codigo: p.codigo,
      localizador: decifrar(p.localizador_cifrado as string | null | undefined),
      localizadorIlegivel: decifrarResultado(p.localizador_cifrado as string | null | undefined).ilegivel || undefined,
      ifoodOrderId: p.ifood_order_id ?? undefined,
      cliente: p.cliente,
      itensResumo: p.itens_resumo,
      endereco: p.endereco,
      bairro: p.bairro,
      lat: p.lat,
      lng: p.lng,
      pagamento: p.pagamento,
      trocoPara: p.troco_para ?? undefined,
      valorPedido: p.valor_pedido,
      temBebida: p.tem_bebida,
      bebidaSugerida: p.bebida_sugerida,
      observacaoCliente: p.observacao_cliente,
      observacaoLoja: p.observacao_loja,
      observacaoLojaAutor: p.observacao_loja_autor ?? undefined,
      observacaoLojaEm: p.observacao_loja_em ?? undefined,
      status: p.status,
      motoboyId: p.motoboy_id ?? undefined,
      ordemEntrega: p.ordem_entrega ?? undefined,
      valorRota: p.valor_rota ?? undefined,
      tabelaVersao: p.tabela_versao ?? undefined,
      criadoEm: p.criado_em,
      despachadoEm: p.despachado_em ?? undefined,
      entregueEm: p.entregue_em ?? undefined,
      codigoClienteDigitado: p.codigo_cliente_cifrado
        ? decifrar(p.codigo_cliente_cifrado as string | null | undefined)
        : undefined,
      distanciaConfirmacaoM: p.distancia_confirmacao_m ?? undefined,
      distanciaChegadaM: p.distancia_chegada_m ?? undefined,
      codigoClienteEsperado: p.codigo_cliente_esperado_cifrado
        ? decifrar(p.codigo_cliente_esperado_cifrado as string | null | undefined)
        : undefined,
      tentativasCodigo: p.tentativas_codigo,
      codigoBloqueadoAte: p.codigo_bloqueado_ate ?? undefined,
      valorRecebido: p.valor_recebido ?? undefined,
      valorACobrar: p.valor_a_cobrar ?? undefined,
      codigoDevolucao: p.codigo_devolucao_cifrado
        ? decifrar(p.codigo_devolucao_cifrado as string | null | undefined)
        : undefined,
      pagamentoRotaCancelada: json(p.pagamento_rota_cancelada) as Banco["pedidos"][number]["pagamentoRotaCancelada"],
      cancelamentoIfood: json(p.cancelamento_ifood) as Banco["pedidos"][number]["cancelamentoIfood"],
      itensIfood: json(p.itens_ifood) as Banco["pedidos"][number]["itensIfood"],
      conclusaoIfood: json(p.conclusao_ifood) as Banco["pedidos"][number]["conclusaoIfood"],
      encerramentoManual: json(p.encerramento_manual) as Banco["pedidos"][number]["encerramentoManual"],
      retornosDespacho: json(p.retornos_despacho) as Banco["pedidos"][number]["retornosDespacho"],
      naoDevolucao: json(p.nao_devolucao) as Banco["pedidos"][number]["naoDevolucao"],
      ultimoEventoIfood: json(p.ultimo_evento_ifood) as Banco["pedidos"][number]["ultimoEventoIfood"],
      logistica: json(p.logistica) as Banco["pedidos"][number]["logistica"],
      localizacaoErrada: json(p.localizacao_errada) as Banco["pedidos"][number]["localizacaoErrada"],
    })) as Banco["pedidos"],
    tabelas: tabelas.map((t) => ({
      versao: t.versao,
      criadaEm: t.criada_em,
      faixas: json(t.faixas) as Banco["tabelas"][number]["faixas"],
      regioes: json(t.regioes) as Banco["tabelas"][number]["regioes"],
    })) as Banco["tabelas"],
    lancamentos: lancamentos.map((l) => ({
      id: l.id,
      motoboyId: l.motoboy_id,
      tipo: l.tipo,
      valor: l.valor,
      descricao: l.descricao,
      pedidoCodigo: l.pedido_codigo ?? undefined,
      criadoEm: l.criado_em,
      autor: l.autor,
      turnoId: l.turno_id ?? undefined,
      turnoData: l.turno_data ?? undefined,
      pedidoId: l.pedido_id ?? undefined,
    })) as Banco["lancamentos"],
    solicitacoes: solicitacoes.map((s) => ({
      id: s.id,
      motoboyId: s.motoboy_id,
      tipo: s.tipo,
      valor: s.valor,
      status: s.status,
      criadoEm: s.criado_em,
      resolvidoEm: s.resolvido_em ?? undefined,
    })) as Banco["solicitacoes"],
    mensagens: mensagens.map((m) => ({
      id: m.id,
      motoboyId: m.motoboy_id,
      de: m.de,
      autorNome: m.autor_nome,
      texto: m.texto,
      criadoEm: m.criado_em,
      lidaPelaLojaEm: m.lida_loja_em ?? undefined,
      lidaPeloMotoboyEm: m.lida_motoboy_em ?? undefined,
    })) as Banco["mensagens"],
    saldosADevolver: saldos.map((x) => ({
      id: x.id,
      motoboyId: x.motoboy_id,
      pedidoId: x.pedido_id,
      pedidoCodigo: x.pedido_codigo,
      valor: x.valor,
      valorEsperado: x.valor_esperado ?? undefined,
      valorDeclarado: x.valor_declarado ?? undefined,
      divergencia: x.divergencia === true,
      forma: x.forma,
      status: x.status,
      criadoEm: x.criado_em,
      confirmadoPor: x.confirmado_por ?? undefined,
      confirmadoEm: x.confirmado_em ?? undefined,
    })) as Banco["saldosADevolver"],
    diariasLancadas: diarias.map((d) => `${d.motoboy_id}:${d.dia}`), // dia = "turno:AAAA-MM-DD" ou data (regra antiga)
  };
}

// ------------------------------------------- gravação por diferença
// ANTES: salvarLoja apagava e reinseria TODAS as linhas da loja, uma
// consulta por linha, a cada operação — inclusive no GET /api/estado do
// refresh de 8s. Com histórico (centenas de pedidos/lançamentos/mensagens)
// eram >1.600 consultas sequenciais segurando a trava da loja: painel,
// motoboy e polling iFood enfileiravam atrás disso (medido em
// scripts/bench-performance.ts: estado ~19,6s com 10ms de RTT).
//
// AGORA: comLoja fotografa o estado carregado e salvarLoja grava só o que
// mudou/nasceu (upsert em lote, várias linhas por consulta) e apaga só o
// que sumiu do estado. Refresh sem mudança = zero escritas. Sem fotografia
// (seed/reiniciar), grava tudo em lote, sem apagar nada além do que o
// chamador já apagou explicitamente.
export interface FotografiaLoja {
  loja: string;
  usuarios: Map<string, string>;
  motoboys: Map<string, string>;
  pedidos: Map<string, string>;
  tabelas: Map<number, string>;
  lancamentos: Map<string, string>;
  solicitacoes: Map<string, string>;
  mensagens: Map<string, string>;
  saldosADevolver: Map<string, string>;
  diariasLancadas: Set<string>;
}

const retrato = (valor: unknown): string => JSON.stringify(valor) ?? "";
const mapaRetratos = <T,>(itens: T[], chave: (item: T) => string): Map<string, string> =>
  new Map(itens.map((item) => [chave(item), retrato(item)]));

export function fotografarLoja(b: Banco): FotografiaLoja {
  return {
    loja: retrato(b.loja),
    usuarios: mapaRetratos(b.usuarios, (u) => u.id),
    motoboys: mapaRetratos(b.motoboys, (m) => m.id),
    pedidos: mapaRetratos(b.pedidos, (p) => p.id),
    tabelas: new Map(b.tabelas.map((t) => [t.versao, retrato(t)])),
    lancamentos: mapaRetratos(b.lancamentos, (l) => l.id),
    solicitacoes: mapaRetratos(b.solicitacoes, (s) => s.id),
    mensagens: mapaRetratos(b.mensagens, (m) => m.id),
    saldosADevolver: mapaRetratos(b.saldosADevolver ?? [], (x) => x.id),
    diariasLancadas: new Set(b.diariasLancadas),
  };
}

// Upsert em lote: VALUES com várias linhas por consulta (respeitando o
// teto de parâmetros do PostgreSQL com folga). `atualizar` lista as
// colunas do DO UPDATE SET col=EXCLUDED.col; vazio = DO NOTHING.
async function upsertEmLote(
  tx: Consultavel,
  tabela: string,
  colunas: string[],
  linhas: unknown[][],
  conflito: string,
  atualizar: string[],
): Promise<void> {
  if (!linhas.length) return;
  const porLote = Math.max(1, Math.floor(8000 / colunas.length));
  for (let i = 0; i < linhas.length; i += porLote) {
    const lote = linhas.slice(i, i + porLote);
    const valores = lote
      .map(
        (_, linha) =>
          `(${colunas.map((_, col) => `$${linha * colunas.length + col + 1}`).join(",")})`,
      )
      .join(",");
    const acao = atualizar.length
      ? `DO UPDATE SET ${atualizar.map((c) => `${c}=EXCLUDED.${c}`).join(", ")}`
      : "DO NOTHING";
    await tx.query(
      `INSERT INTO ${tabela} (${colunas.join(", ")}) VALUES ${valores} ON CONFLICT ${conflito} ${acao}`,
      lote.flat(),
    );
  }
}

async function apagarRemovidos(
  tx: Consultavel,
  tabela: string,
  lojaId: string,
  idsRemovidos: string[],
): Promise<void> {
  for (let i = 0; i < idsRemovidos.length; i += 500) {
    const lote = idsRemovidos.slice(i, i + 500);
    const marcadores = lote.map((_, j) => `$${j + 2}`).join(",");
    await tx.query(
      `DELETE FROM ${tabela} WHERE loja_id = $1 AND id IN (${marcadores})`,
      [lojaId, ...lote],
    );
  }
}

// Linhas novas/alteradas em relação à fotografia (sem fotografia = todas).
function alterados<T>(
  itens: T[],
  fotografia: Map<string, string> | undefined,
  chave: (item: T) => string,
): T[] {
  if (!fotografia) return itens;
  return itens.filter((item) => fotografia.get(chave(item)) !== retrato(item));
}
function removidos<T>(
  itens: T[],
  fotografia: Map<string, string> | undefined,
  chave: (item: T) => string,
): string[] {
  if (!fotografia) return [];
  const atuais = new Set(itens.map(chave));
  return [...fotografia.keys()].filter((id) => !atuais.has(id));
}

export async function salvarLoja(
  tx: Consultavel,
  b: Banco,
  antes?: FotografiaLoja,
): Promise<void> {
  const lojaId = b.loja.id;
  if (!antes) {
    // Sem fotografia (loja nova/seed): estado é a fonte, grava inteiro.
    await tx.query(
      `INSERT INTO lojas (id, nome, aberta, lat, lng, ifood_merchant_id, criada_em, turnos)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET nome=EXCLUDED.nome, aberta=EXCLUDED.aberta,
         lat=EXCLUDED.lat, lng=EXCLUDED.lng, ifood_merchant_id=EXCLUDED.ifood_merchant_id,
         turnos=EXCLUDED.turnos`,
      [lojaId, b.loja.nome, b.loja.aberta, b.loja.lat, b.loja.lng, b.loja.ifoodMerchantId ?? null, b.loja.criadaEm ?? agora(),
       b.loja.turnos ? JSON.stringify(b.loja.turnos) : null],
    );
  } else if (antes.loja !== retrato(b.loja)) {
    // Com fotografia: grava SÓ os campos que mudaram nesta operação.
    // ifood_merchant_id fora do upsert cego: vínculo novo gravado por
    // escrita direta (definirMerchantIdLoja) não é sobrescrito por
    // estado velho que só mudou, por exemplo, o nome da loja; ele só é
    // gravado aqui quando a própria operação o alterou (configurações).
    const lojaAntes = JSON.parse(antes.loja) as Record<string, unknown>;
    const camposLoja: [string, string, unknown][] = [
      ["nome", "nome", b.loja.nome],
      ["aberta", "aberta", b.loja.aberta],
      ["lat", "lat", b.loja.lat],
      ["lng", "lng", b.loja.lng],
      ["ifoodMerchantId", "ifood_merchant_id", b.loja.ifoodMerchantId ?? null],
      ["turnos", "turnos", b.loja.turnos ? JSON.stringify(b.loja.turnos) : null],
    ];
    const mudancas = camposLoja.filter(
      ([campo, , valor]) =>
        retrato(lojaAntes[campo] ?? null) !==
        retrato(campo === "turnos" ? (b.loja.turnos ?? null) : valor),
    );
    if (mudancas.length) {
      await tx.query(
        `UPDATE lojas SET ${mudancas.map(([, coluna], i) => `${coluna} = $${i + 2}`).join(", ")}
          WHERE id = $1`,
        [lojaId, ...mudancas.map(([, , valor]) => valor)],
      );
    }
  }
  // Vínculo sem conta (massa antiga/seed): cria ou reaproveita a conta
  // global pelo telefone, com a senha do usuário-motoboy antigo quando
  // houver. É o mesmo caminho da migração de dados, dentro da transação.
  for (const m of b.motoboys) {
    if (m.contaId) continue;
    const telefone = m.telefone.replace(/\D/g, "");
    if (!telefone) continue;
    const existente = (
      await tx.query("SELECT id FROM contas_motoboy WHERE telefone = $1", [telefone])
    ).rows[0];
    if (existente) {
      m.contaId = existente.id;
    } else {
      const usuarioAntigo = b.usuarios.find(
        (u) => u.perfil === "motoboy" && u.motoboyId === m.id,
      );
      const contaId = novoId();
      const cpf = m.cpf.replace(/\D/g, "");
      const codigo = gerarCodigoMotoboy();
      await tx.query(
        `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, senha_temporaria,
           cpf_cifrado, cpf_hash, placa, codigo_hash, codigo_cifrado, codigo_gerado_em,
           loja_ativa_id, loja_ativa_desde, ativo, identificacao_pendente, criado_em, atualizado_em)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,true,true,$14,$14)`,
        [
          contaId, m.nome, telefone,
          usuarioAntigo?.senhaHash ?? (await hashSenhaAsync(novoId() + novoId())),
          usuarioAntigo?.senhaTemporaria === true,
          cifrar(cpf), cpfValido(cpf) ? hashSensivel(cpf, "cpf") : null, m.placa,
          hashSensivel(codigo, "codigo"), cifrar(codigo), agora(),
          m.desativado ? null : lojaId, m.desativado ? null : agora(), agora(),
        ],
      );
      m.contaId = contaId;
      m.lojaAtiva = !m.desativado;
    }
    m.statusVinculo = m.statusVinculo ?? (m.desativado ? "desligado" : "ativo");
    m.ultimaAtividadeEm = m.ultimaAtividadeEm ?? agora();
  }
  // Usuários da loja: só administrador é gravado como acesso. Despachante
  // antigo é gravado desativado (auditoria); motoboy não é usuário da loja
  // — a conta global dele vive fora do estado da loja, para a gravação de
  // uma loja nunca tocar a conta que trabalha em outras.
  await upsertEmLote(
    tx,
    "usuarios",
    ["id", "loja_id", "nome", "login", "senha_hash", "perfil", "motoboy_id", "criado_em",
     "ativo", "desativado_em", "desativado_por", "senha_temporaria"],
    alterados(
      b.usuarios.filter((u) => u.perfil !== "motoboy"),
      antes?.usuarios,
      (u) => u.id,
    ).map((u) => [
      u.id, lojaId, u.nome, u.login, u.senhaHash, u.perfil, u.motoboyId ?? null, agora(),
      u.perfil === "despachante" ? false : u.ativo !== false,
      u.perfil === "despachante" ? (u.desativadoEm ?? agora()) : (u.desativadoEm ?? null),
      u.perfil === "despachante"
        ? "plataforma (perfil despachante eliminado)"
        : (u.desativadoPor ?? null),
      u.senhaTemporaria === true,
    ]),
    "(id)",
    ["nome", "senha_hash", "perfil", "motoboy_id", "ativo", "desativado_em",
     "desativado_por", "senha_temporaria"],
  );
  // Vínculos: novo entra inteiro (upsert); existente grava SÓ os campos
  // que mudaram nesta operação. O upsert cego anterior reescrevia todas
  // as colunas do registro alterado a partir do estado carregado — um
  // aceite de convite gravado por escrita direta (status_vinculo) era
  // revertido se qualquer outro campo do vínculo mudasse na mesma
  // janela, e localizacao virava NULL quando o estado carregado a
  // mascarava (loja não ativa dele) e outro campo mudava. Campo gerido
  // por escrita direta só é gravado aqui se a própria operação o mudou.
  // Identidade (nome/telefone/placa/cpf) nunca é atualizada pelo estado
  // da loja: a fonte é a conta global.
  type MotoboyEstado = Banco["motoboys"][number];
  const camposVinculo = (
    m: MotoboyEstado,
  ): { campo: string; coluna: string; valor: unknown; comparacao: unknown }[] => [
    { campo: "ativoHoje", coluna: "ativo_hoje", valor: m.ativoHoje, comparacao: m.ativoHoje },
    { campo: "status", coluna: "status", valor: m.status, comparacao: m.status },
    { campo: "ordemFila", coluna: "ordem_fila", valor: m.ordemFila, comparacao: m.ordemFila },
    { campo: "diaria", coluna: "diaria", valor: m.diaria, comparacao: m.diaria },
    { campo: "diariaAlteradaEm", coluna: "diaria_alterada_em", valor: m.diariaAlteradaEm ?? null, comparacao: m.diariaAlteradaEm ?? null },
    { campo: "diariaAlteradaPor", coluna: "diaria_alterada_por", valor: m.diariaAlteradaPor ?? null, comparacao: m.diariaAlteradaPor ?? null },
    { campo: "localizacao", coluna: "localizacao", valor: m.localizacao ? JSON.stringify(m.localizacao) : null, comparacao: m.localizacao ?? null },
    { campo: "desativado", coluna: "desativado", valor: m.desativado === true, comparacao: m.desativado === true },
    { campo: "desativadoEm", coluna: "desativado_em", valor: m.desativadoEm ?? null, comparacao: m.desativadoEm ?? null },
    { campo: "desativadoPor", coluna: "desativado_por", valor: m.desativadoPor ?? null, comparacao: m.desativadoPor ?? null },
    { campo: "contaId", coluna: "conta_id", valor: m.contaId ?? null, comparacao: m.contaId ?? null },
    { campo: "statusVinculo", coluna: "status_vinculo", valor: m.statusVinculo ?? (m.desativado ? "desligado" : "ativo"), comparacao: m.statusVinculo ?? (m.desativado ? "desligado" : "ativo") },
    { campo: "convidadoPor", coluna: "convidado_por", valor: m.convidadoPor ?? null, comparacao: m.convidadoPor ?? null },
    { campo: "convidadoEm", coluna: "convidado_em", valor: m.convidadoEm ?? null, comparacao: m.convidadoEm ?? null },
    { campo: "conviteExpiraEm", coluna: "convite_expira_em", valor: m.conviteExpiraEm ?? null, comparacao: m.conviteExpiraEm ?? null },
    { campo: "respondidoEm", coluna: "respondido_em", valor: m.respondidoEm ?? null, comparacao: m.respondidoEm ?? null },
    { campo: "ultimaAtividadeEm", coluna: "ultima_atividade_em", valor: m.ultimaAtividadeEm ?? null, comparacao: m.ultimaAtividadeEm ?? null },
    { campo: "desligadoEm", coluna: "desligado_em", valor: m.desligadoEm ?? null, comparacao: m.desligadoEm ?? null },
    { campo: "desligadoPor", coluna: "desligado_por", valor: m.desligadoPor ?? null, comparacao: m.desligadoPor ?? null },
    { campo: "desligamentoMotivo", coluna: "desligamento_motivo", valor: m.desligamentoMotivo ?? null, comparacao: m.desligamentoMotivo ?? null },
    { campo: "bloqueadoPeloMotoboy", coluna: "bloqueado_pelo_motoboy", valor: m.bloqueadoPeloMotoboy === true, comparacao: m.bloqueadoPeloMotoboy === true },
    { campo: "aviso15DiasEm", coluna: "aviso_15_dias_em", valor: m.aviso15DiasEm ?? null, comparacao: m.aviso15DiasEm ?? null },
  ];
  const motoboysAlterados = alterados(b.motoboys, antes?.motoboys, (m) => m.id);
  const motoboysNovos = antes
    ? motoboysAlterados.filter((m) => !antes.motoboys.has(m.id))
    : motoboysAlterados;
  // DATA-01: campo cifrado ilegível NUNCA é regravado como vazio. Se o
  // valor em memória está vazio porque a leitura falhou, o texto
  // cifrado original guardado é preservado byte a byte; valor novo
  // explícito (não vazio) sobrescreve normalmente, e limpar um campo
  // legível continua limpando.
  const cifrarPreservandoIlegivel = (
    claro: string | undefined, original: unknown, vazio: string | null,
  ): string | null =>
    claro
      ? cifrar(claro)
      : typeof original === "string" && original &&
          decifrarResultado(original).ilegivel
        ? original
        : vazio;
  // Vínculo novo sem CPF em memória (conta com CPF ilegível): copia o
  // cifrado original da conta/vínculo antigo em vez de gravar "".
  const cpfOriginalPorMotoboy = new Map<string, string>();
  for (const m of motoboysNovos) {
    if (m.cpf) continue;
    const conta = m.contaId
      ? (await tx.query(
          "SELECT cpf_cifrado FROM contas_motoboy WHERE id = $1", [m.contaId],
        )).rows[0]
      : undefined;
    const vinculo = conta?.cpf_cifrado
      ? undefined
      : (await tx.query(
          "SELECT cpf_cifrado FROM motoboys WHERE id = $1", [m.id],
        )).rows[0];
    const original = conta?.cpf_cifrado ?? vinculo?.cpf_cifrado;
    if (typeof original === "string" && original) {
      cpfOriginalPorMotoboy.set(m.id, original);
    }
  }
  await upsertEmLote(
    tx,
    "motoboys",
    ["id", "loja_id", "nome", "telefone", "placa", "cpf_cifrado", "ativo_hoje", "status",
     "ordem_fila", "diaria", "diaria_alterada_em", "diaria_alterada_por", "localizacao",
     "desativado", "desativado_em", "desativado_por", "conta_id", "status_vinculo",
     "convidado_por", "convidado_em", "convite_expira_em", "respondido_em",
     "ultima_atividade_em", "desligado_em", "desligado_por", "desligamento_motivo",
     "bloqueado_pelo_motoboy", "aviso_15_dias_em"],
    motoboysNovos.map((m) => [
      m.id, lojaId, m.nome, m.telefone, m.placa,
      cifrarPreservandoIlegivel(m.cpf, cpfOriginalPorMotoboy.get(m.id), "") ?? "",
      m.ativoHoje, m.status,
      m.ordemFila, m.diaria, m.diariaAlteradaEm ?? null, m.diariaAlteradaPor ?? null,
      m.localizacao ? JSON.stringify(m.localizacao) : null,
      m.desativado === true, m.desativadoEm ?? null, m.desativadoPor ?? null,
      m.contaId ?? null, m.statusVinculo ?? (m.desativado ? "desligado" : "ativo"),
      m.convidadoPor ?? null, m.convidadoEm ?? null, m.conviteExpiraEm ?? null,
      m.respondidoEm ?? null, m.ultimaAtividadeEm ?? null, m.desligadoEm ?? null,
      m.desligadoPor ?? null, m.desligamentoMotivo ?? null,
      m.bloqueadoPeloMotoboy === true, m.aviso15DiasEm ?? null,
    ]),
    "(id)",
    ["ativo_hoje", "status", "ordem_fila",
     "diaria", "diaria_alterada_em", "diaria_alterada_por", "localizacao", "desativado",
     "desativado_em", "desativado_por", "conta_id", "status_vinculo", "convidado_por",
     "convidado_em", "convite_expira_em", "respondido_em", "ultima_atividade_em",
     "desligado_em", "desligado_por", "desligamento_motivo", "bloqueado_pelo_motoboy",
     "aviso_15_dias_em"],
  );
  if (antes) {
    for (const m of motoboysAlterados) {
      const retratoAntes = antes.motoboys.get(m.id);
      if (!retratoAntes) continue; // novo: já entrou inteiro acima
      const vinculoAntes = JSON.parse(retratoAntes) as Record<string, unknown>;
      const mudancas = camposVinculo(m).filter(
        ({ campo, comparacao }) =>
          retrato(vinculoAntes[campo] ?? null) !== retrato(comparacao ?? null),
      );
      if (!mudancas.length) continue;
      await tx.query(
        `UPDATE motoboys SET ${mudancas.map(({ coluna }, i) => `${coluna} = $${i + 3}`).join(", ")}
          WHERE id = $1 AND loja_id = $2`,
        [m.id, lojaId, ...mudancas.map(({ valor }) => valor)],
      );
    }
  }
  await apagarRemovidos(tx, "motoboys", lojaId, removidos(b.motoboys, antes?.motoboys, (m) => m.id));
  // DATA-01 (pedidos): o upsert regrava todas as colunas do pedido
  // alterado a partir da memória; sem isto, localizador/códigos
  // ilegíveis (carregados como "") seriam sobrescritos com vazio/null
  // na primeira escrita qualquer. Busca os cifrados atuais dos
  // alterados e preserva os ilegíveis.
  const pedidosAlterados = alterados(b.pedidos, antes?.pedidos, (p) => p.id);
  const cifradosOriginaisPedido = new Map<string, {
    localizador_cifrado?: string | null;
    codigo_cliente_cifrado?: string | null;
    codigo_devolucao_cifrado?: string | null;
    codigo_cliente_esperado_cifrado?: string | null;
  }>();
  if (pedidosAlterados.length) {
    const marcadores = pedidosAlterados.map((_, i) => `$${i + 2}`).join(",");
    const { rows } = await tx.query(
      `SELECT id, localizador_cifrado, codigo_cliente_cifrado,
              codigo_devolucao_cifrado, codigo_cliente_esperado_cifrado
         FROM pedidos WHERE loja_id = $1 AND id IN (${marcadores})`,
      [lojaId, ...pedidosAlterados.map((p) => p.id)],
    );
    for (const r of rows) cifradosOriginaisPedido.set(r.id, r);
  }
  await upsertEmLote(
    tx,
    "pedidos",
    ["id", "loja_id", "codigo", "localizador_cifrado", "ifood_order_id", "cliente",
     "itens_resumo", "endereco", "bairro", "lat", "lng", "pagamento", "troco_para",
     "valor_pedido", "tem_bebida", "bebida_sugerida", "observacao_cliente",
     "observacao_loja", "observacao_loja_autor", "observacao_loja_em", "status",
     "motoboy_id", "ordem_entrega", "valor_rota", "tabela_versao", "criado_em",
     "despachado_em", "entregue_em", "codigo_cliente_cifrado",
     "distancia_confirmacao_m", "distancia_chegada_m", "tentativas_codigo", "valor_recebido",
     "codigo_devolucao_cifrado", "pagamento_rota_cancelada", "localizacao_errada",
     "cancelamento_ifood", "itens_ifood", "conclusao_ifood", "ultimo_evento_ifood",
     "codigo_cliente_esperado_cifrado", "codigo_bloqueado_ate", "encerramento_manual", "retornos_despacho", "valor_a_cobrar", "nao_devolucao", "logistica"],
    pedidosAlterados.map((p) => [
      p.id, lojaId, p.codigo,
      cifrarPreservandoIlegivel(
        p.localizador, cifradosOriginaisPedido.get(p.id)?.localizador_cifrado, "") ?? "",
      p.ifoodOrderId ?? null, p.cliente,
      p.itensResumo, p.endereco, p.bairro, p.lat, p.lng, p.pagamento, p.trocoPara ?? null,
      p.valorPedido, p.temBebida, p.bebidaSugerida, p.observacaoCliente, p.observacaoLoja,
      p.observacaoLojaAutor ?? null, p.observacaoLojaEm ?? null, p.status, p.motoboyId ?? null,
      p.ordemEntrega ?? null, p.valorRota ?? null, p.tabelaVersao ?? null, p.criadoEm,
      p.despachadoEm ?? null, p.entregueEm ?? null,
      cifrarPreservandoIlegivel(p.codigoClienteDigitado,
        cifradosOriginaisPedido.get(p.id)?.codigo_cliente_cifrado, null),
      p.distanciaConfirmacaoM ?? null, p.distanciaChegadaM ?? null, p.tentativasCodigo, p.valorRecebido ?? null,
      cifrarPreservandoIlegivel(p.codigoDevolucao,
        cifradosOriginaisPedido.get(p.id)?.codigo_devolucao_cifrado, null),
      p.pagamentoRotaCancelada ? JSON.stringify(p.pagamentoRotaCancelada) : null,
      p.localizacaoErrada ? JSON.stringify(p.localizacaoErrada) : null,
      p.cancelamentoIfood ? JSON.stringify(p.cancelamentoIfood) : null,
      p.itensIfood ? JSON.stringify(p.itensIfood) : null,
      p.conclusaoIfood ? JSON.stringify(p.conclusaoIfood) : null,
      p.ultimoEventoIfood ? JSON.stringify(p.ultimoEventoIfood) : null,
      cifrarPreservandoIlegivel(p.codigoClienteEsperado,
        cifradosOriginaisPedido.get(p.id)?.codigo_cliente_esperado_cifrado, null),
      p.codigoBloqueadoAte ?? null,
      p.encerramentoManual ? JSON.stringify(p.encerramentoManual) : null,
      p.retornosDespacho ? JSON.stringify(p.retornosDespacho) : null,
      p.valorACobrar ?? null,
      p.naoDevolucao ? JSON.stringify(p.naoDevolucao) : null,
      p.logistica ? JSON.stringify(p.logistica) : null,
    ]),
    "(id)",
    ["codigo", "localizador_cifrado", "ifood_order_id", "cliente", "itens_resumo",
     "endereco", "bairro", "lat", "lng", "pagamento", "troco_para", "valor_pedido",
     "tem_bebida", "bebida_sugerida", "observacao_cliente", "observacao_loja",
     "observacao_loja_autor", "observacao_loja_em", "status", "motoboy_id",
     "ordem_entrega", "valor_rota", "tabela_versao", "criado_em", "despachado_em",
     "entregue_em", "codigo_cliente_cifrado", "distancia_confirmacao_m", "distancia_chegada_m",
     "tentativas_codigo", "valor_recebido", "codigo_devolucao_cifrado",
     "pagamento_rota_cancelada", "localizacao_errada", "cancelamento_ifood",
     "itens_ifood", "conclusao_ifood", "ultimo_evento_ifood",
     "codigo_cliente_esperado_cifrado", "codigo_bloqueado_ate", "encerramento_manual", "retornos_despacho", "valor_a_cobrar", "nao_devolucao", "logistica"],
  );
  await apagarRemovidos(tx, "pedidos", lojaId, removidos(b.pedidos, antes?.pedidos, (p) => p.id));
  // Tabelas de valores são versionadas: chave natural (loja_id, versao).
  const tabelasAlteradas = antes
    ? b.tabelas.filter((t) => antes.tabelas.get(t.versao) !== retrato(t))
    : b.tabelas;
  await upsertEmLote(
    tx,
    "tabelas_valores",
    ["id", "loja_id", "versao", "criada_em", "faixas", "regioes"],
    tabelasAlteradas.map((t) => [
      novoId(), lojaId, t.versao, t.criadaEm,
      JSON.stringify(t.faixas), JSON.stringify(t.regioes),
    ]),
    "(loja_id, versao)",
    ["criada_em", "faixas", "regioes"],
  );
  if (antes) {
    const versoesAtuais = new Set(b.tabelas.map((t) => t.versao));
    for (const versao of antes.tabelas.keys()) {
      if (!versoesAtuais.has(versao)) {
        await tx.query(
          "DELETE FROM tabelas_valores WHERE loja_id = $1 AND versao = $2",
          [lojaId, versao],
        );
      }
    }
  }
  await upsertEmLote(
    tx,
    "lancamentos",
    ["id", "loja_id", "motoboy_id", "tipo", "valor", "descricao", "pedido_codigo",
     "criado_em", "autor", "turno_id", "turno_data", "pedido_id"],
    alterados(b.lancamentos, antes?.lancamentos, (l) => l.id).map((l) => [
      l.id, lojaId, l.motoboyId, l.tipo, l.valor, l.descricao, l.pedidoCodigo ?? null,
      l.criadoEm, l.autor, l.turnoId ?? null, l.turnoData ?? null, l.pedidoId ?? null,
    ]),
    "(id)",
    ["motoboy_id", "tipo", "valor", "descricao", "pedido_codigo", "criado_em", "autor",
     "turno_id", "turno_data", "pedido_id"],
  );
  await apagarRemovidos(tx, "lancamentos", lojaId, removidos(b.lancamentos, antes?.lancamentos, (l) => l.id));
  await upsertEmLote(
    tx,
    "solicitacoes",
    ["id", "loja_id", "motoboy_id", "tipo", "valor", "status", "criado_em", "resolvido_em"],
    alterados(b.solicitacoes, antes?.solicitacoes, (s) => s.id).map((s) => [
      s.id, lojaId, s.motoboyId, s.tipo, s.valor, s.status, s.criadoEm, s.resolvidoEm ?? null,
    ]),
    "(id)",
    ["motoboy_id", "tipo", "valor", "status", "criado_em", "resolvido_em"],
  );
  await apagarRemovidos(tx, "solicitacoes", lojaId, removidos(b.solicitacoes, antes?.solicitacoes, (s) => s.id));
  await upsertEmLote(
    tx,
    "mensagens",
    ["id", "loja_id", "motoboy_id", "de", "autor_nome", "texto", "criado_em",
     "lida_loja_em", "lida_motoboy_em"],
    alterados(b.mensagens, antes?.mensagens, (m) => m.id).map((m) => [
      m.id, lojaId, m.motoboyId, m.de, m.autorNome, m.texto, m.criadoEm,
      m.lidaPelaLojaEm ?? null, m.lidaPeloMotoboyEm ?? null,
    ]),
    "(id)",
    ["motoboy_id", "de", "autor_nome", "texto", "criado_em", "lida_loja_em", "lida_motoboy_em"],
  );
  await apagarRemovidos(tx, "mensagens", lojaId, removidos(b.mensagens, antes?.mensagens, (m) => m.id));
  await upsertEmLote(
    tx,
    "saldos_a_devolver",
    ["id", "loja_id", "motoboy_id", "pedido_id", "pedido_codigo", "valor",
     "valor_esperado", "valor_declarado", "divergencia", "forma",
     "status", "criado_em", "confirmado_por", "confirmado_em"],
    alterados(b.saldosADevolver ?? [], antes?.saldosADevolver, (x) => x.id).map((x) => [
      x.id, lojaId, x.motoboyId, x.pedidoId, x.pedidoCodigo, x.valor,
      x.valorEsperado ?? null, x.valorDeclarado ?? null, x.divergencia === true,
      x.forma, x.status, x.criadoEm, x.confirmadoPor ?? null, x.confirmadoEm ?? null,
    ]),
    "(id)",
    ["motoboy_id", "pedido_id", "pedido_codigo", "valor", "valor_esperado",
     "valor_declarado", "divergencia", "forma", "status",
     "criado_em", "confirmado_por", "confirmado_em"],
  );
  await apagarRemovidos(tx, "saldos_a_devolver", lojaId, removidos(b.saldosADevolver ?? [], antes?.saldosADevolver, (x) => x.id));
  const diariasNovas = antes
    ? b.diariasLancadas.filter((chave) => !antes.diariasLancadas.has(chave))
    : b.diariasLancadas;
  await upsertEmLote(
    tx,
    "diarias_lancadas",
    ["loja_id", "motoboy_id", "dia"],
    diariasNovas.map((chave) => {
      const i = chave.indexOf(":");
      return [lojaId, chave.slice(0, i), chave.slice(i + 1)];
    }),
    "(loja_id, motoboy_id, dia)",
    [],
  );
  if (antes) {
    const atuais = new Set(b.diariasLancadas);
    for (const chave of antes.diariasLancadas) {
      if (!atuais.has(chave)) {
        const i = chave.indexOf(":");
        await tx.query(
          "DELETE FROM diarias_lancadas WHERE loja_id = $1 AND motoboy_id = $2 AND dia = $3",
          [lojaId, chave.slice(0, i), chave.slice(i + 1)],
        );
      }
    }
  }
}

// Executa uma operação no estado da loja com trava + transação: duas
// requisições simultâneas da mesma loja não se atropelam (despacho,
// confirmação e faturamento ficam consistentes). A gravação é por
// diferença (ver salvarLoja): leitura/refresh sem mudança não escreve nada.
export async function comLoja<T>(
  pool: PoolMinimo,
  lojaId: string,
  fn: (b: Banco, tx: Consultavel) => Promise<T> | T,
  { gravar = true }: { gravar?: boolean } = {},
): Promise<T> {
  return emTransacao(pool, async (tx) => {
    const b = await carregarLoja(tx, lojaId, { travar: true });
    if (!b) throw new Error("Loja não encontrada");
    const antes = gravar ? fotografarLoja(b) : undefined;
    const resultado = await fn(b, tx);
    if (gravar) await salvarLoja(tx, b, antes);
    return resultado;
  });
}

// Leitura sem trava (Fase 3 P1-3a): /api/estado, /api/meu e extrato
// geral leem direto do pool — sem transação, sem FOR UPDATE. Quem
// escreve continua em comLoja (trava + estado inteiro).
export async function lerLoja(
  pool: Consultavel,
  lojaId: string,
  opcoes: { janela?: OpcoesCarregarLoja["janela"] } = {},
): Promise<Banco> {
  const b = await carregarLoja(pool, lojaId, { janela: opcoes.janela });
  if (!b) throw new Error("Loja não encontrada");
  return b;
}

const arredondaCentavos = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

export interface TotaisMotoboyLoja {
  saldoBruto: number;
  rotas: number;
  totalADevolver: number;
  saldo: number;
}
// Totais do histórico INTEIRO por SUM no banco (Fase 3 P1-3b): o
// refresh enxuto não carrega lançamento antigo, mas saldo/rotas/caixa
// são exatamente os mesmos da soma em memória de antes.
export async function totaisLoja(
  pool: Consultavel, lojaId: string,
): Promise<Map<string, TotaisMotoboyLoja>> {
  const [lanc, saldos] = await Promise.all([
    pool.query(
      `SELECT motoboy_id, COALESCE(SUM(valor),0) AS bruto,
              SUM(CASE WHEN tipo = 'taxa_entrega' THEN 1 ELSE 0 END) AS rotas
         FROM lancamentos WHERE loja_id = $1 GROUP BY motoboy_id`,
      [lojaId],
    ),
    pool.query(
      `SELECT motoboy_id, COALESCE(SUM(valor),0) AS devolver
         FROM saldos_a_devolver
        WHERE loja_id = $1 AND status = 'pendente' GROUP BY motoboy_id`,
      [lojaId],
    ),
  ]);
  const mapa = new Map<string, TotaisMotoboyLoja>();
  const pegar = (id: string) => {
    let t = mapa.get(id);
    if (!t) {
      t = { saldoBruto: 0, rotas: 0, totalADevolver: 0, saldo: 0 };
      mapa.set(id, t);
    }
    return t;
  };
  for (const r of lanc.rows) {
    const t = pegar(r.motoboy_id);
    t.saldoBruto = arredondaCentavos(r.bruto);
    t.rotas = Number(r.rotas) || 0;
  }
  for (const r of saldos.rows) {
    pegar(r.motoboy_id).totalADevolver = arredondaCentavos(r.devolver);
  }
  for (const t of mapa.values()) {
    t.saldo = arredondaCentavos(t.saldoBruto - t.totalADevolver);
  }
  return mapa;
}

// Não-lidas do chat por conversa, contadas no banco (a janela de
// mensagens do refresh não pode esconder bolinha antiga não lida).
export async function chatNaoLidasLoja(
  pool: Consultavel, lojaId: string,
): Promise<Record<string, number>> {
  const { rows } = await pool.query(
    `SELECT motoboy_id, COUNT(*) AS n FROM mensagens
      WHERE loja_id = $1 AND de = 'motoboy' AND lida_loja_em IS NULL
      GROUP BY motoboy_id`,
    [lojaId],
  );
  const saida: Record<string, number> = {};
  for (const r of rows) saida[r.motoboy_id] = Number(r.n) || 0;
  return saida;
}

// Lojas com devolução pendente VENCIDA (prazo = canceladoEm + 24h,
// mesma regra de dominio.prazoDevolucaoPedido). O job e as telas só
// entram em comLoja nas lojas daqui — loja sem pendência vencida não
// carrega histórico nem trava nada (Fase 3 P1-3c).
export async function lojasComDevolucaoVencida(
  pool: Consultavel, agoraMs = Date.now(),
): Promise<string[]> {
  const limite = new Date(agoraMs - 24 * 3600_000).toISOString();
  const { rows } = await pool.query(
    `SELECT DISTINCT loja_id FROM pedidos
      WHERE status = 'devolucao_pendente' AND nao_devolucao IS NULL
        AND pagamento_rota_cancelada->>'canceladoEm' IS NOT NULL
        AND pagamento_rota_cancelada->>'canceladoEm' <= $1`,
    [limite],
  );
  return rows.map((r) => r.loja_id);
}
export async function lojaTemDevolucaoVencida(
  pool: Consultavel, lojaId: string, agoraMs = Date.now(),
): Promise<boolean> {
  const limite = new Date(agoraMs - 24 * 3600_000).toISOString();
  const { rows } = await pool.query(
    `SELECT id FROM pedidos
      WHERE loja_id = $1 AND status = 'devolucao_pendente'
        AND nao_devolucao IS NULL
        AND pagamento_rota_cancelada->>'canceladoEm' IS NOT NULL
        AND pagamento_rota_cancelada->>'canceladoEm' <= $2
      LIMIT 1`,
    [lojaId, limite],
  );
  return rows.length > 0;
}

// Migração dos índices HMAC v1 -> v2 (HKDF, Fase 4 P2-3): idempotente,
// roda na subida. Decifra CPF/código guardados (v1 ou v2) e regrava o
// índice no formato v2. Linha ilegível fica como está (busca dual
// continua achando pelo v1) e é contada no log, sem dado sensível.
export async function migrarIndicesHmacV2(
  pool: Consultavel,
): Promise<{ migrados: number; ilegíveis: number }> {
  const { rows } = await pool.query(
    `SELECT id, cpf_cifrado, cpf_hash, codigo_cifrado, codigo_hash
       FROM contas_motoboy
      WHERE (cpf_hash IS NOT NULL AND cpf_hash NOT LIKE 'v2:%')
         OR codigo_hash NOT LIKE 'v2:%'`,
  );
  let migrados = 0;
  let ilegiveis = 0;
  for (const r of rows) {
    let cpfHash = r.cpf_hash;
    let codigoHash = r.codigo_hash;
    let mudou = false;
    if (cpfHash && !String(cpfHash).startsWith("v2:")) {
      const cpf = decifrar(r.cpf_cifrado).replace(/\D/g, "");
      if (cpfValido(cpf)) { cpfHash = hashSensivel(cpf, "cpf"); mudou = true; }
      else ilegiveis += 1;
    }
    if (codigoHash && !String(codigoHash).startsWith("v2:")) {
      const codigo = decifrar(r.codigo_cifrado);
      if (codigo) { codigoHash = hashSensivel(codigo, "codigo"); mudou = true; }
      else ilegiveis += 1;
    }
    if (mudou) {
      // DATA-02: UPDATE condicional (equivalente a IS NOT DISTINCT
      // FROM, forma que o pg-mem da suíte rápida também aceita) — só
      // grava se os hashes antigos
      // continuarem os que foram lidos. Se outra instância alterou a
      // conta no meio (CPF/código novos), a linha fica intacta e a
      // próxima subida migra a partir do valor novo; busca dual
      // v1+v2 cobre o intervalo. Sem lotes/SKIP LOCKED: a migração
      // roda na transação de migrar() sob advisory lock, antes do listen.
      const atualizado = await pool.query(
        `UPDATE contas_motoboy SET cpf_hash = $2, codigo_hash = $3
          WHERE id = $1
            AND (cpf_hash = $4 OR (cpf_hash IS NULL AND $4 IS NULL))
            AND (codigo_hash = $5 OR (codigo_hash IS NULL AND $5 IS NULL))
          RETURNING id`,
        [r.id, cpfHash, codigoHash, r.cpf_hash ?? null, r.codigo_hash ?? null],
      );
      if (atualizado.rows.length) migrados += 1;
    }
  }
  if (migrados || ilegiveis) {
    console.log(
      `[migracao] índices HMAC v2: ${migrados} conta(s) migrada(s), ` +
        `${ilegiveis} campo(s) ilegível(is) mantido(s) no formato antigo`,
    );
  }
  return { migrados, ilegíveis: ilegiveis };
}

// ------------------------------------------------------- usuários/sessões
export async function buscarUsuarioPorLogin(
  pool: Consultavel,
  login: string,
): Promise<(Usuario & { lojaAtiva: boolean }) | null> {
  // JOIN com a loja: o login confere "loja desativada" sem uma segunda
  // ida ao banco remoto.
  const { rows } = await pool.query(
    `SELECT u.*, l.ativa AS loja_ativa
       FROM usuarios u JOIN lojas l ON l.id = u.loja_id
      WHERE u.login = $1`,
    [login],
  );
  const u = rows[0];
  if (!u) return null;
  return {
    id: u.id,
    lojaId: u.loja_id,
    nome: u.nome,
    login: u.login,
    senhaHash: u.senha_hash,
    perfil: u.perfil,
    motoboyId: u.motoboy_id ?? undefined,
    ativo: u.ativo !== false,
    desativadoEm: u.desativado_em ?? undefined,
    desativadoPor: u.desativado_por ?? undefined,
    senhaTemporaria: u.senha_temporaria === true,
    lojaAtiva: u.loja_ativa !== false,
  };
}

// Vínculo loja <-> iFood: cada loja guarda só o seu merchantId (os segredos
// da aplicação ficam no ambiente do servidor). Usado para rotear eventos/
// pedidos do iFood para a loja certa e impedir o mesmo merchantId em duas lojas.
export async function buscarLojaIdPorMerchantId(
  pool: Consultavel,
  merchantId: string,
): Promise<string | null> {
  const { rows } = await pool.query(
    "SELECT id FROM lojas WHERE ifood_merchant_id = $1",
    [merchantId],
  );
  return rows[0]?.id ?? null;
}

export async function buscarLojaPorMerchantId(
  pool: Consultavel,
  merchantId: string,
): Promise<{ id: string; ativa: boolean; servicoPausado: boolean } | null> {
  const { rows } = await pool.query(
    "SELECT id, ativa, servico_pausado_em FROM lojas WHERE ifood_merchant_id = $1",
    [merchantId],
  );
  return rows[0]
    ? { id: rows[0].id, ativa: rows[0].ativa !== false,
        servicoPausado: Boolean(rows[0].servico_pausado_em) }
    : null;
}


// ------------------------------------------- autorização iFood por loja
// Aplicativo Distribuído: cada loja autoriza no Portal do Parceiro e o
// sistema guarda SÓ o refresh token dela, cifrado (AES-256-GCM com
// DATA_ENCRYPTION_KEY, mesmo mecanismo de CPF/localizador). O access token
// vive só em cache de memória do servidor (src/ifood/conexao.ts). Nada
// disso entra no estado da loja nem em qualquer resposta para a tela.
export interface ConexaoIfoodLoja {
  refreshToken: string; // decifrado — uso interno do servidor, nunca expor
  merchantId: string | null;
  status: "conectado" | "falha";
  conectadoEm: string;
  atualizadoEm: string;
}

export async function buscarConexaoIfood(
  pool: Consultavel,
  lojaId: string,
): Promise<ConexaoIfoodLoja | null> {
  const { rows } = await pool.query(
    "SELECT * FROM ifood_conexoes WHERE loja_id = $1",
    [lojaId],
  );
  const r = rows[0];
  if (!r) return null;
  let refreshToken = "";
  try {
    refreshToken = decifrar(r.refresh_token_cifrado);
  } catch {
    refreshToken = ""; // chave trocada/corrompido: tratar como desconectado
  }
  if (!refreshToken) return null;
  return {
    refreshToken,
    merchantId: r.merchant_id ?? null,
    status: r.status === "falha" ? "falha" : "conectado",
    conectadoEm: r.conectado_em,
    atualizadoEm: r.atualizado_em,
  };
}

// Status seguro para a tela: sem token, sem verifier, só o fato de estar
// conectado (e desde quando / se precisa reconectar).
export async function statusConexaoIfoodLoja(
  pool: Consultavel,
  lojaId: string,
): Promise<{ conectado: boolean; precisaReconectar: boolean; conectadoEm: string | null }> {
  const { rows } = await pool.query(
    "SELECT status, conectado_em, refresh_token_cifrado FROM ifood_conexoes WHERE loja_id = $1",
    [lojaId],
  );
  const r = rows[0];
  if (!r) return { conectado: false, precisaReconectar: false, conectadoEm: null };
  // DATA-01: token guardado ilegível não é "conectado" — a tela pede
  // reconexão; o cifrado continua preservado até a reautorização gravar
  // um token novo explícito.
  const tokenIlegivel = decifrarResultado(r.refresh_token_cifrado).ilegivel;
  return {
    conectado: r.status !== "falha" && !tokenIlegivel,
    precisaReconectar: r.status === "falha" || tokenIlegivel,
    conectadoEm: r.conectado_em ?? null,
  };
}

export async function salvarConexaoIfood(
  pool: Consultavel,
  lojaId: string,
  dados: { refreshToken: string; merchantId?: string | null },
): Promise<void> {
  await pool.query(
    `INSERT INTO ifood_conexoes (loja_id, refresh_token_cifrado, merchant_id, status,
        conectado_em, atualizado_em, falha_em)
     VALUES ($1,$2,$3,'conectado',$4,$4,NULL)
     ON CONFLICT (loja_id) DO UPDATE SET refresh_token_cifrado=$2,
        merchant_id=COALESCE($3, ifood_conexoes.merchant_id),
        status='conectado', conectado_em=$4, atualizado_em=$4, falha_em=NULL`,
    [lojaId, cifrar(dados.refreshToken), dados.merchantId ?? null, agora()],
  );
}

// Refresh token pode girar a cada renovação (a documentação não confirma);
// se vier um novo, guardamos o novo cifrado. Sem novo, mantém o atual.
export async function atualizarRefreshTokenIfood(
  pool: Consultavel,
  lojaId: string,
  refreshToken: string,
): Promise<void> {
  await pool.query(
    `UPDATE ifood_conexoes SET refresh_token_cifrado=$2, status='conectado',
        atualizado_em=$3, falha_em=NULL WHERE loja_id=$1`,
    [lojaId, cifrar(refreshToken), agora()],
  );
}

export async function marcarFalhaConexaoIfood(
  pool: Consultavel,
  lojaId: string,
): Promise<void> {
  await pool.query(
    "UPDATE ifood_conexoes SET status='falha', falha_em=$2, atualizado_em=$2 WHERE loja_id=$1",
    [lojaId, agora()],
  );
}

// Desconectar apaga os tokens e qualquer vínculo pendente. O merchantId da
// loja é MANTIDO de propósito: ele identifica a loja para rotear webhooks e
// reconectar depois não deve exigir redescobrir o ID (documentado).
export async function apagarConexaoIfood(
  pool: Consultavel,
  lojaId: string,
): Promise<boolean> {
  const antes = await pool.query(
    "SELECT loja_id FROM ifood_conexoes WHERE loja_id = $1",
    [lojaId],
  );
  await pool.query("DELETE FROM ifood_conexoes WHERE loja_id = $1", [lojaId]);
  await pool.query(
    "DELETE FROM ifood_autorizacoes_pendentes WHERE loja_id = $1",
    [lojaId],
  );
  return antes.rows.length > 0;
}

// Código de vínculo pendente: um por loja (iniciar de novo substitui o
// anterior). O authorizationCodeVerifier fica cifrado e expira junto com o
// userCode (documentação: 10 minutos).
export async function salvarAutorizacaoPendenteIfood(
  pool: Consultavel,
  lojaId: string,
  dados: { userCode: string; verifier: string; expiraEm: string; criadoPor: string },
): Promise<void> {
  await pool.query(
    `INSERT INTO ifood_autorizacoes_pendentes (loja_id, user_code, verifier_cifrado,
        expira_em, criado_em, criado_por)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (loja_id) DO UPDATE SET user_code=$2, verifier_cifrado=$3,
        expira_em=$4, criado_em=$5, criado_por=$6`,
    [lojaId, dados.userCode, cifrar(dados.verifier), dados.expiraEm, agora(), dados.criadoPor],
  );
}

export async function buscarAutorizacaoPendenteIfood(
  pool: Consultavel,
  lojaId: string,
): Promise<{ userCode: string; verifier: string; expiraEm: string } | null> {
  const { rows } = await pool.query(
    "SELECT * FROM ifood_autorizacoes_pendentes WHERE loja_id = $1",
    [lojaId],
  );
  const r = rows[0];
  if (!r) return null;
  let verifier = "";
  try {
    verifier = decifrar(r.verifier_cifrado);
  } catch {
    verifier = "";
  }
  if (!verifier) return null;
  return { userCode: r.user_code, verifier, expiraEm: r.expira_em };
}

export async function apagarAutorizacaoPendenteIfood(
  pool: Consultavel,
  lojaId: string,
): Promise<void> {
  await pool.query(
    "DELETE FROM ifood_autorizacoes_pendentes WHERE loja_id = $1",
    [lojaId],
  );
}

// Vincula o merchantId descoberto na autorização à loja (roteamento de
// webhook/pedidos). Quem chama confere antes se outra loja já é dona dele.
export async function definirMerchantIdLoja(
  pool: Consultavel,
  lojaId: string,
  merchantId: string,
): Promise<void> {
  await pool.query("UPDATE lojas SET ifood_merchant_id = $2 WHERE id = $1", [
    lojaId,
    merchantId,
  ]);
  await pool.query(
    "UPDATE ifood_conexoes SET merchant_id = $2, atualizado_em = $3 WHERE loja_id = $1",
    [lojaId, merchantId, agora()],
  );
}

// -------------------------------------- ingestão de pedidos (polling)
// Lojas que o polling deve consultar: conectadas pelo fluxo distribuído
// (token da loja) ou com merchantId vinculado sem conexão distribuída
// (modo centralizado, token do aplicativo). Loja desativada continua na
// lista só para o evento ser auditado e confirmado (ack) sem criar pedido
// — assim ele não volta depois da reativação como pedido velho.
export interface LojaPollingIfood {
  id: string;
  ativa: boolean;
  merchantId: string | null;
  distribuidoConectado: boolean;
  temConexaoDistribuida: boolean;
}

export async function listarLojasPollingIfood(
  pool: Consultavel,
): Promise<LojaPollingIfood[]> {
  const { rows } = await pool.query(
    `SELECT l.id, l.ativa, l.ifood_merchant_id,
            c.loja_id AS conexao_loja_id, c.status AS conexao_status,
            c.merchant_id AS conexao_merchant_id
       FROM lojas l
       LEFT JOIN ifood_conexoes c ON c.loja_id = l.id
      WHERE c.loja_id IS NOT NULL OR l.ifood_merchant_id IS NOT NULL
      ORDER BY l.criada_em`,
  );
  return rows.map((r) => ({
    id: r.id,
    ativa: r.ativa !== false,
    merchantId: r.ifood_merchant_id ?? r.conexao_merchant_id ?? null,
    distribuidoConectado: r.conexao_status === "conectado",
    temConexaoDistribuida: Boolean(r.conexao_loja_id),
  }));
}

// Pedidos do iFood ainda ativos numa loja (reconciliação: se o evento
// terminal se perdeu — ex.: concluído no Gestor — a consulta aos detalhes
// encerra o pedido e ele sai da fila de logística).
export async function listarPedidosIfoodAtivos(
  pool: Consultavel,
  lojaId: string,
  limite = 10,
): Promise<{ id: string; ifoodOrderId: string; status: string }[]> {
  // Despachado entra sempre (concluído preso na tela do motoboy destrava
  // na próxima sincronização); os demais, ativos há mais de 2 min —
  // recém-chegados ainda estão no fluxo normal de eventos.
  const corte = new Date(Date.now() - 120_000).toISOString();
  const { rows } = await pool.query(
    `SELECT id, ifood_order_id, status FROM pedidos
      WHERE loja_id = $1 AND ifood_order_id IS NOT NULL
        AND status IN ('aguardando_confirmacao','confirmado','pronto','despachado')
        AND (status = 'despachado' OR criado_em < $3)
      ORDER BY criado_em ASC
      LIMIT $2`,
    [lojaId, limite, corte],
  );
  return rows.map((r) => ({ id: r.id, ifoodOrderId: r.ifood_order_id, status: r.status }));
}

// Loja dona de um pedido já ingerido (webhook sem merchantId, por exemplo).
export async function buscarLojaPorPedidoIfood(
  pool: Consultavel,
  ifoodOrderId: string,
): Promise<{ id: string; ativa: boolean; merchantId: string | null; servicoPausado: boolean } | null> {
  const { rows } = await pool.query(
    `SELECT l.id, l.ativa, l.ifood_merchant_id, l.servico_pausado_em
       FROM pedidos p JOIN lojas l ON l.id = p.loja_id
      WHERE p.ifood_order_id = $1
      LIMIT 2`,
    [ifoodOrderId],
  );
  // Mesmo orderId em duas lojas (não deveria, mas o índice único é por
  // loja): sem merchantId não dá para saber a dona — não chutar.
  if (rows.length !== 1) return null;
  const r = rows[0];
  return r
    ? { id: r.id, ativa: r.ativa !== false, merchantId: r.ifood_merchant_id ?? null, servicoPausado: Boolean(r.servico_pausado_em) }
    : null;
}

// O pedido do iFood já existe nesta loja? Consulta pontual com índice —
// a ingestão usava comLoja (carregar o estado inteiro com trava) só para
// responder isso a cada evento.
export async function existePedidoIfood(
  pool: Consultavel,
  lojaId: string,
  ifoodOrderId: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT 1 AS ok FROM pedidos WHERE loja_id = $1 AND ifood_order_id = $2 LIMIT 1",
    [lojaId, ifoodOrderId],
  );
  return rows.length > 0;
}

export interface StatusSincronizacaoIfood {
  ultimaVerificacaoEm: string | null;
  ultimoPedidoEm: string | null;
  ultimoErroEm: string | null;
  ultimoErro: string | null;
}

export async function statusSincronizacaoIfood(
  pool: Consultavel,
  lojaId: string,
): Promise<StatusSincronizacaoIfood> {
  const { rows } = await pool.query(
    "SELECT * FROM ifood_sincronizacoes WHERE loja_id = $1",
    [lojaId],
  );
  const r = rows[0];
  return {
    ultimaVerificacaoEm: r?.ultima_verificacao_em ?? null,
    ultimoPedidoEm: r?.ultimo_pedido_em ?? null,
    ultimoErroEm: r?.ultimo_erro_em ?? null,
    ultimoErro: r?.ultimo_erro ?? null,
  };
}

// Registra o andamento da sincronização. Sucesso limpa o erro recente;
// erro guarda só a mensagem simples (nunca token/segredo/dado do cliente).
export async function registrarSincronizacaoIfood(
  pool: Consultavel,
  lojaId: string,
  dados: { verificou?: boolean; pedidoRecebido?: boolean; erro?: string | null },
): Promise<void> {
  const em = agora();
  await pool.query(
    `INSERT INTO ifood_sincronizacoes
       (loja_id, ultima_verificacao_em, ultimo_pedido_em, ultimo_erro_em, ultimo_erro, atualizado_em)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (loja_id) DO UPDATE SET
       ultima_verificacao_em = COALESCE($2, ifood_sincronizacoes.ultima_verificacao_em),
       ultimo_pedido_em = COALESCE($3, ifood_sincronizacoes.ultimo_pedido_em),
       ultimo_erro_em = CASE WHEN $7 THEN $4 ELSE ifood_sincronizacoes.ultimo_erro_em END,
       ultimo_erro = CASE WHEN $7 THEN $5 ELSE ifood_sincronizacoes.ultimo_erro END,
       atualizado_em = $6`,
    [
      lojaId,
      dados.verificou ? em : null,
      dados.pedidoRecebido ? em : null,
      dados.erro ? em : null,
      dados.erro ? dados.erro.slice(0, 300) : null,
      em,
      dados.erro !== undefined,
    ],
  );
}

// ------------------------------------------- log de diagnóstico iFood
export interface ErroIntegracaoIfood {
  id: string;
  lojaId: string | null;
  criadoEm: string;
  atualizadoEm: string;
  operacao: string;
  endpoint: string | null;
  metodo: string | null;
  statusHttp: number | null;
  codigoErro: string | null;
  mensagemIfood: string | null;
  mensagemSimples: string;
  contexto: Record<string, string | number | boolean>;
  tentativa: number | null;
  repeticoes: number;
}

export const RETENCAO_ERROS_IFOOD_POR_LOJA = 200;
const JANELA_COALESCENCIA_ERRO_MS = 10 * 60_000;

function mapearErroIntegracao(r: Record<string, unknown>): ErroIntegracaoIfood {
  let contexto: Record<string, string | number | boolean> = {};
  try {
    const bruto = typeof r.contexto === "string" ? JSON.parse(r.contexto) : r.contexto;
    if (bruto && typeof bruto === "object" && !Array.isArray(bruto)) contexto = bruto as Record<string, string | number | boolean>;
  } catch { /* contexto ilegível vira {} */ }
  return {
    id: r.id as string,
    lojaId: (r.loja_id as string | null | undefined) ?? null,
    criadoEm: r.criado_em as string,
    atualizadoEm: r.atualizado_em as string,
    operacao: r.operacao as string,
    endpoint: (r.endpoint as string | null | undefined) ?? null,
    metodo: (r.metodo as string | null | undefined) ?? null,
    statusHttp: r.status_http === null || r.status_http === undefined ? null : Number(r.status_http),
    codigoErro: (r.codigo_erro as string | null | undefined) ?? null,
    mensagemIfood: (r.mensagem_ifood as string | null | undefined) ?? null,
    mensagemSimples: r.mensagem_simples as string,
    contexto,
    tentativa: r.tentativa === null || r.tentativa === undefined ? null : Number(r.tentativa),
    repeticoes: Number(r.repeticoes ?? 1),
  };
}

// Grava uma falha da integração. Erro idêntico (mesma loja, operação,
// status e código) repetido em até 10 min não cria linha nova: incrementa
// repeticoes e atualiza o horário — o polling de 30s não inunda o log.
// Depois da gravação, expurga além dos últimos 200 daquela loja.
export async function registrarErroIntegracaoIfood(
  pool: Consultavel,
  dados: {
    lojaId: string | null;
    operacao: string;
    endpoint?: string | null;
    metodo?: string | null;
    statusHttp?: number | null;
    codigoErro?: string | null;
    mensagemIfood?: string | null;
    mensagemSimples: string;
    contexto?: Record<string, string | number | boolean>;
    tentativa?: number | null;
  },
): Promise<ErroIntegracaoIfood> {
  const em = agora();
  const desde = new Date(Date.now() - JANELA_COALESCENCIA_ERRO_MS).toISOString();
  const igualOuNulo = (coluna: string, posicao: number) =>
    `(${coluna} = $${posicao} OR (${coluna} IS NULL AND $${posicao} IS NULL))`;
  const { rows: recentes } = await pool.query(
    `SELECT * FROM ifood_erros_integracao
      WHERE ${igualOuNulo("loja_id", 1)} AND operacao = $2
        AND ${igualOuNulo("status_http", 3)}
        AND ${igualOuNulo("codigo_erro", 4)}
        AND atualizado_em >= $5
      ORDER BY atualizado_em DESC LIMIT 1`,
    [dados.lojaId, dados.operacao, dados.statusHttp ?? null, dados.codigoErro ?? null, desde],
  );
  if (recentes.length) {
    const { rows } = await pool.query(
      `UPDATE ifood_erros_integracao
          SET atualizado_em = $2, repeticoes = repeticoes + 1,
              mensagem_ifood = COALESCE($3, mensagem_ifood),
              mensagem_simples = $4, tentativa = COALESCE($5, tentativa)
        WHERE id = $1 RETURNING *`,
      [
        recentes[0].id, em,
        dados.mensagemIfood?.slice(0, 300) ?? null,
        dados.mensagemSimples.slice(0, 300),
        dados.tentativa ?? null,
      ],
    );
    return mapearErroIntegracao(rows[0]);
  }
  const id = novoId();
  const { rows } = await pool.query(
    `INSERT INTO ifood_erros_integracao
       (id, loja_id, criado_em, atualizado_em, operacao, endpoint, metodo,
        status_http, codigo_erro, mensagem_ifood, mensagem_simples,
        contexto, tentativa, repeticoes)
     VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1)
     RETURNING *`,
    [
      id, dados.lojaId, em, dados.operacao,
      dados.endpoint?.slice(0, 200) ?? null,
      dados.metodo?.slice(0, 10) ?? null,
      dados.statusHttp ?? null,
      dados.codigoErro?.slice(0, 120) ?? null,
      dados.mensagemIfood?.slice(0, 300) ?? null,
      dados.mensagemSimples.slice(0, 300),
      JSON.stringify(dados.contexto ?? {}).slice(0, 1000),
      dados.tentativa ?? null,
    ],
  );
  // Expurgo: mantém só os últimos N da loja (ou do grupo sem loja).
  // Só roda quando passou do limite, para não varrer a tabela à toa.
  const { rows: contagem } = await pool.query(
    `SELECT COUNT(*) AS n FROM ifood_erros_integracao
      WHERE (loja_id = $1 OR (loja_id IS NULL AND $1 IS NULL))`,
    [dados.lojaId],
  ).catch(() => ({ rows: [{ n: 0 }] }));
  if (Number(contagem[0]?.n ?? 0) > RETENCAO_ERROS_IFOOD_POR_LOJA) await pool.query(
    `DELETE FROM ifood_erros_integracao
      WHERE (loja_id = $1 OR (loja_id IS NULL AND $1 IS NULL))
        AND id NOT IN (
          SELECT id FROM ifood_erros_integracao
           WHERE (loja_id = $1 OR (loja_id IS NULL AND $1 IS NULL))
           ORDER BY atualizado_em DESC, criado_em DESC
           LIMIT $2
        )`,
    [dados.lojaId, RETENCAO_ERROS_IFOOD_POR_LOJA],
  ).catch(() => undefined);
  return mapearErroIntegracao(rows[0]);
}

export async function listarErrosIntegracaoIfood(
  pool: Consultavel,
  lojaId: string,
  limite = 20,
): Promise<ErroIntegracaoIfood[]> {
  const { rows } = await pool.query(
    `SELECT * FROM ifood_erros_integracao WHERE loja_id = $1
      ORDER BY atualizado_em DESC, criado_em DESC LIMIT $2`,
    [lojaId, Math.max(1, Math.min(100, limite))],
  );
  return rows.map(mapearErroIntegracao);
}

// ------------------------------------------------- política de sessões
// Objetivo (pedido do Daniel): ninguém reloga no uso normal. A sessão só
// expira após um longo período SEM uso; usando o sistema, ela se renova
// sozinha (sliding expiration) e o token gira silenciosamente 1x/dia.
//   - "Manter conectado" (padrão no APK e marcado no painel): expira só
//     após 30 dias de inatividade. Usando todo dia/semana, nunca reloga.
//   - Sem "manter conectado": cookie só da sessão do navegador e expiração
//     após 12h de inatividade (computador compartilhado).
// Segurança mantida: token opaco com hash no banco, rotação diária com
// detecção de reuso do token anterior, revogação imediata (logout, sair de
// todos os aparelhos, troca de senha, desativação pelo administrador).
export const POLITICA_SESSAO = {
  inatividadeManterConectadoMs: 30 * 24 * 3600_000,
  inatividadeSemManterMs: 12 * 3600_000,
  rotacaoTokenMs: 24 * 3600_000,
  // Janela em que o token anterior ainda é aceito SEM girar de novo
  //: cobre requisições simultâneas, resposta de rotação perdida
  // (rede caiu depois de o servidor girar) e o APK antigo, em que tela e
  // serviço de eventos guardavam o mesmo token em lugares diferentes —
  // girar a cada uso do anterior criava uma cascata que terminava em
  // revogação por "reuso" e login pedido a toda hora no aparelho
  // (reproduzido em teste). 24h = um ciclo de rotação: quem ficou com o
  // token anterior se recupera no uso seguinte dentro do dia; depois
  // disso, apresentar o token antigo = reuso suspeito e a família
  // inteira da sessão é revogada na hora. Tradeoff declarado: token
  // anterior roubado vale até 24h (como o atual vale 30 dias); logout,
  // troca de senha, bloqueio e desativação revogam tudo na hora.
  gracaTokenAnteriorMs: 24 * 3600_000,
  // ultimo_uso/expira só são regravados a cada 5 min (polling é de 8s).
  atualizarUsoMs: 5 * 60_000,
} as const;

export interface OpcoesNovaSessao {
  manterConectado?: boolean;
  aparelhoId?: string; // identificador estável do aparelho (guardado com hash)
  aparelhoNome?: string; // ex.: "APK do motoboy", "Painel da loja"
  // 'app' = sessão normal da tela; 'eventos' = sessão do serviço Android
  // de notificações, que SÓ pode aguardar eventos — separada da
  // tela para a rotação de um não derrubar o outro.
  escopo?: "app" | "eventos";
}

export interface SessaoCriada {
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
}

export interface SessaoAutenticada {
  usuario: Usuario;
  contaMotoboyId?: string; // quando a sessão é da conta global do motoboy
  lojaAtivaId?: string; // loja ativa resolvida no servidor (motoboy)
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
  ultimoUsoEm: string;
  autenticadoEm: string; // último login com senha nesta sessão
  escopo: "app" | "eventos";
  novoToken?: string; // presente quando houve rotação silenciosa
}

const prazoInatividade = (manterConectado: boolean): number =>
  manterConectado
    ? POLITICA_SESSAO.inatividadeManterConectadoMs
    : POLITICA_SESSAO.inatividadeSemManterMs;

const iso = (ms: number): string => new Date(ms).toISOString();
export async function criarSessao(
  pool: Consultavel,
  token: string,
  usuario: Usuario,
  opcoes: OpcoesNovaSessao = {},
): Promise<SessaoCriada> {
  if (usuario.perfil === "motoboy" && usuario.contaMotoboyId) {
    return criarSessaoContaMotoboy(pool, token, usuario.contaMotoboyId, opcoes);
  }
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO sessoes (token_hash, usuario_id, loja_id, criada_em, expira_em, ultimo_uso_em,
       id, familia_id, manter_conectado, token_emitido_em, autenticado_em,
       aparelho_id_hash, aparelho_nome, escopo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      hashToken(token), usuario.id, usuario.lojaId, iso(agoraMs), expiraEm, iso(agoraMs),
      sessaoId, sessaoId, manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
      opcoes.escopo ?? "app",
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

// Sessão da conta global do motoboy: sem loja fixa — o contexto (loja
// ativa + vínculo) é resolvido no servidor a cada requisição. Loja
// desativada não desloga o motoboy: ele fica sem loja ativa e escolhe outra.
export async function criarSessaoContaMotoboy(
  pool: Consultavel,
  token: string,
  contaMotoboyId: string,
  opcoes: OpcoesNovaSessao = {},
): Promise<SessaoCriada> {
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO sessoes (token_hash, usuario_id, loja_id, conta_motoboy_id,
       criada_em, expira_em, ultimo_uso_em, id, familia_id, manter_conectado,
       token_emitido_em, autenticado_em, aparelho_id_hash, aparelho_nome, escopo)
     VALUES ($1,NULL,NULL,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      hashToken(token), contaMotoboyId, iso(agoraMs), expiraEm, iso(agoraMs),
      sessaoId, sessaoId, manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
      opcoes.escopo ?? "app",
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

interface LinhaSessao {
  id: string;
  familia_id: string;
  manter_conectado: boolean;
  expira_em: string;
  ultimo_uso_em: string;
  token_emitido_em: string;
  autenticado_em: string;
  revogada_em: string | null;
  token_hash: string;
  token_anterior_hash: string | null;
  anterior_valido_ate: string | null;
  token_anterior2_hash: string | null;
  anterior2_valido_ate: string | null;
  usuario_id: string | null;
  loja_id: string | null;
  conta_motoboy_id: string | null;
  escopo?: string | null;
}

// Resolve o principal da sessão: usuário da loja (só administrador —
// despachante/motoboy antigos em `usuarios` não autenticam) ou conta
// global do motoboy (com loja ativa e vínculo resolvidos no servidor;
// nenhum endpoint aceita lojaId vindo do aplicativo como verdade).
async function resolverPrincipalSessao(
  tx: Consultavel,
  r: LinhaSessao,
): Promise<{ usuario: Usuario; contaMotoboyId?: string; lojaAtivaId?: string } | "revogar"> {
  if (r.conta_motoboy_id) {
    const conta = (
      await tx.query("SELECT * FROM contas_motoboy WHERE id = $1", [r.conta_motoboy_id])
    ).rows[0];
    if (!conta || conta.ativo === false || conta.bloqueado_em) return "revogar";
    let lojaAtivaId: string | undefined;
    let vinculoId: string | undefined;
    if (conta.loja_ativa_id) {
      const vinculo = (
        await tx.query(
          `SELECT m.id, m.status_vinculo, l.ativa AS loja_ativa
             FROM motoboys m JOIN lojas l ON l.id = m.loja_id
            WHERE m.conta_id = $1 AND m.loja_id = $2`,
          [conta.id, conta.loja_ativa_id],
        )
      ).rows[0];
      if (vinculo && vinculo.loja_ativa !== false &&
          ["ativo", "suspenso"].includes(vinculo.status_vinculo)) {
        lojaAtivaId = conta.loja_ativa_id;
        vinculoId = vinculo.id;
      }
    }
    return {
      contaMotoboyId: conta.id,
      lojaAtivaId,
      usuario: {
        id: conta.id,
        lojaId: lojaAtivaId ?? "",
        nome: conta.nome,
        login: conta.telefone,
        senhaHash: conta.senha_hash,
        perfil: "motoboy",
        motoboyId: vinculoId,
        contaMotoboyId: conta.id,
        ativo: true,
        senhaTemporaria: conta.senha_temporaria === true,
      },
    };
  }
  const u = (
    await tx.query(
      `SELECT u.*, l.ativa AS loja_ativa FROM usuarios u
         JOIN lojas l ON l.id = u.loja_id WHERE u.id = $1`,
      [r.usuario_id],
    )
  ).rows[0];
  if (!u || u.ativo === false || u.loja_ativa === false || u.perfil !== "administrador") {
    return "revogar";
  }
  return {
    usuario: {
      id: u.id,
      lojaId: u.loja_id,
      nome: u.nome,
      login: u.login,
      senhaHash: u.senha_hash,
      perfil: u.perfil,
      ativo: true,
      senhaTemporaria: u.senha_temporaria === true,
    },
  };
}

// Autentica e, de quebra, renova: desliza a expiração por inatividade e
// gira o token 1x/dia (devolvendo o novo para o cliente guardar). Token
// anterior só vale na janela de graça; depois dela, reuso derruba a sessão.
export async function autenticarSessao(
  pool: PoolMinimo,
  token: string,
  agoraMs: number = Date.now(),
  opcoes: { forcarRotacaoSemGraca?: boolean } = {},
): Promise<SessaoAutenticada | null> {
  if (!token) return null;
  const hash = hashToken(token);
  const buscar = async (tx: Consultavel): Promise<LinhaSessao | undefined> =>
    (
      await tx.query(
        `SELECT * FROM sessoes
          WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1`,
        [hash],
      )
    ).rows[0] as LinhaSessao | undefined;
  // Caminho rápido (refresh de 8s): sessão válida, token atual, sem
  // rotação/deslize devidos = leitura simples, sem transação. Qualquer
  // ação cai no caminho transacional, que relê com trava e decide de novo.
  if (!opcoes.forcarRotacaoSemGraca) {
    const r = await buscar(pool);
    if (!r || r.revogada_em) return null;
    const emitidoMs = Date.parse(r.token_emitido_em || r.ultimo_uso_em);
    const semAcao =
      Date.parse(r.expira_em) > agoraMs &&
      r.token_hash === hash &&
      agoraMs - emitidoMs < POLITICA_SESSAO.rotacaoTokenMs &&
      agoraMs - Date.parse(r.ultimo_uso_em) < POLITICA_SESSAO.atualizarUsoMs;
    if (semAcao) {
      const principal = await resolverPrincipalSessao(pool, r);
      if (principal === "revogar") {
        // Principal inválido (desativado/perfil eliminado): revoga já.
        await pool.query(
          "UPDATE sessoes SET revogada_em = $2, revogacao_motivo = 'principal_invalido' WHERE id = $1 AND revogada_em IS NULL",
          [r.id, iso(agoraMs)],
        );
        return null;
      }
      return {
        ...principal,
        sessaoId: r.id,
        familiaId: r.familia_id,
        manterConectado: r.manter_conectado !== false,
        expiraEm: r.expira_em,
        ultimoUsoEm: iso(agoraMs),
        autenticadoEm: r.autenticado_em,
        escopo: r.escopo === "eventos" ? "eventos" : "app",
      };
    }
  }
  return emTransacao(pool, async (tx) => {
    await tx.query(
      `SELECT id FROM sessoes
        WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1
        FOR UPDATE`,
      [hash],
    );
    const r = await buscar(tx);
    if (!r || r.revogada_em) return null;
    const revogar = async (motivo: string) => {
      await tx.query(
        "UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3 WHERE id = $1 AND revogada_em IS NULL",
        [r.id, iso(agoraMs), motivo],
      );
    };
    const principal = await resolverPrincipalSessao(tx, r);
    if (principal === "revogar") {
      await revogar("principal_invalido");
      return null;
    }
    if (Date.parse(r.expira_em) <= agoraMs) {
      await revogar("expirada_inatividade");
      return null;
    }
    const ehAtual = r.token_hash === hash;
    const ehAnterior = !ehAtual && r.token_anterior_hash === hash;
    const ehAnterior2 = !ehAtual && !ehAnterior && r.token_anterior2_hash === hash;
    const gracaAte = ehAnterior
      ? r.anterior_valido_ate
      : ehAnterior2
        ? r.anterior2_valido_ate
        : null;
    if (!ehAtual && !gracaAte) return null;
    if (!ehAtual && Date.parse(gracaAte!) <= agoraMs) {
      await revogar("reuso_token_anterior");
      await auditar(tx, r.loja_id, r.usuario_id ?? r.conta_motoboy_id, "sessao.reuso_token", {
        familiaId: r.familia_id,
      });
      return null;
    }
    const manterConectado = r.manter_conectado !== false;
    const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
    const emitidoMs = Date.parse(r.token_emitido_em || r.ultimo_uso_em);
    // sem cascata: token anterior dentro da graça autentica sem
    // girar de novo (girar a cada uso do anterior fazia tela e serviço
    // alternarem tokens até um cair fora da graça e revogar a família).
    const deveRotacionar =
      opcoes.forcarRotacaoSemGraca === true ||
      (ehAtual && agoraMs - emitidoMs >= POLITICA_SESSAO.rotacaoTokenMs);
    let novoToken: string | undefined;
    if (deveRotacionar) {
      novoToken = novoTokenSessao();
      const graca = opcoes.forcarRotacaoSemGraca
        ? null
        : iso(agoraMs + POLITICA_SESSAO.gracaTokenAnteriorMs);
      const gracaAnterior2 = graca;
      await tx.query(
        `UPDATE sessoes
            SET token_anterior2_hash = token_anterior_hash,
                anterior2_valido_ate = $6,
                token_anterior_hash = token_hash,
                anterior_valido_ate = $2,
                token_hash = $3,
                token_emitido_em = $4,
                ultimo_uso_em = $4,
                expira_em = $5
          WHERE id = $1`,
        [r.id, graca, hashToken(novoToken), iso(agoraMs), expiraEm, gracaAnterior2],
      );
    } else if (agoraMs - Date.parse(r.ultimo_uso_em) >= POLITICA_SESSAO.atualizarUsoMs) {
      await tx.query(
        "UPDATE sessoes SET ultimo_uso_em = $2, expira_em = $3 WHERE id = $1",
        [r.id, iso(agoraMs), expiraEm],
      );
    }
    return {
      ...principal,
      sessaoId: r.id,
      familiaId: r.familia_id,
      manterConectado,
      expiraEm,
      ultimoUsoEm: iso(agoraMs),
      autenticadoEm: r.autenticado_em,
      escopo: r.escopo === "eventos" ? "eventos" : "app",
      novoToken,
    };
  });
}

export async function revogarSessaoPorToken(
  pool: Consultavel,
  token: string,
  motivo = "logout",
): Promise<number> {
  if (!token) return 0;
  const hash = hashToken(token);
  const { rows } = await pool.query(
    `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
      WHERE revogada_em IS NULL
        AND (token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1)
      RETURNING id`,
    [hash, agora(), motivo],
  );
  return rows.length;
}

export async function revogarSessoesDoUsuario(
  pool: Consultavel,
  usuarioId: string,
  opcoes: { excetoFamiliaId?: string; motivo?: string } = {},
): Promise<number> {
  const { rows } = opcoes.excetoFamiliaId
    ? await pool.query(
        `UPDATE sessoes SET revogada_em = $3, revogacao_motivo = $4
          WHERE (usuario_id = $1 OR conta_motoboy_id = $1) AND familia_id <> $2 AND revogada_em IS NULL
          RETURNING id`,
        [usuarioId, opcoes.excetoFamiliaId, agora(), opcoes.motivo ?? "revogada"],
      )
    : await pool.query(
        `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
          WHERE (usuario_id = $1 OR conta_motoboy_id = $1) AND revogada_em IS NULL
          RETURNING id`,
        [usuarioId, agora(), opcoes.motivo ?? "revogada"],
      );
  return rows.length;
}

// Revoga só as sessões do serviço de eventos (escopo 'eventos') do
// usuário/conta: ao emitir uma nova para o aparelho e no logout da tela
// (o serviço não pode continuar notificando depois do sair).
export async function revogarSessoesEventosDoUsuario(
  pool: Consultavel,
  usuarioId: string,
  motivo = "servico_eventos_revogado",
): Promise<number> {
  const { rows } = await pool.query(
    `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
      WHERE (usuario_id = $1 OR conta_motoboy_id = $1)
        AND escopo = 'eventos' AND revogada_em IS NULL
      RETURNING id`,
    [usuarioId, agora(), motivo],
  );
  return rows.length;
}

// ------------------------------------------------- mensagens ao suporte
// Motoboy bloqueado pela plataforma escreve ao suporte sem sessão: o
// login com senha correta devolve um token de suporte de vida curta
// (hash guardado na conta) e a mensagem fica registrada para o
// administrador ver no painel (quem enviou e quando).
export interface MensagemSuporte {
  id: string;
  contaMotoboyId: string;
  nome: string;
  telefone: string;
  texto: string;
  criadaEm: string;
  lidaEm?: string;
  lidaPor?: string;
  contaBloqueada: boolean;
}

export async function registrarMensagemSuporte(
  pool: Consultavel,
  contaMotoboyId: string,
  texto: string,
): Promise<string> {
  const id = novoId();
  await pool.query(
    `INSERT INTO mensagens_suporte (id, conta_motoboy_id, texto, criada_em)
     VALUES ($1,$2,$3,$4)`,
    [id, contaMotoboyId, texto, agora()],
  );
  return id;
}

export async function listarMensagensSuporte(
  pool: Consultavel,
  limite = 100,
): Promise<MensagemSuporte[]> {
  const { rows } = await pool.query(
    `SELECT ms.id, ms.conta_motoboy_id, ms.texto, ms.criada_em,
            ms.lida_em, ms.lida_por, c.nome, c.telefone, c.bloqueado_em
       FROM mensagens_suporte ms
       JOIN contas_motoboy c ON c.id = ms.conta_motoboy_id
      ORDER BY ms.criada_em DESC LIMIT $1`,
    [Math.max(1, Math.min(500, limite))],
  );
  return rows.map((r) => ({
    id: r.id,
    contaMotoboyId: r.conta_motoboy_id,
    nome: r.nome,
    telefone: r.telefone,
    texto: r.texto,
    criadaEm: r.criada_em,
    lidaEm: r.lida_em ?? undefined,
    lidaPor: r.lida_por ?? undefined,
    contaBloqueada: Boolean(r.bloqueado_em),
  }));
}

export interface SessaoPublica {
  id: string;
  familiaId: string;
  usuarioId: string;
  manterConectado: boolean;
  aparelhoNome: string | null;
  criadaEm: string;
  ultimoUsoEm: string;
  expiraEm: string;
  autenticadoEm: string;
}

// Sessões ativas da loja (para o administrador ver/encerrar). Nunca expõe
// token nem hash.
export async function listarSessoesDaLoja(
  pool: Consultavel,
  lojaId: string,
): Promise<SessaoPublica[]> {
  const { rows } = await pool.query(
    `SELECT id, familia_id, usuario_id, manter_conectado, aparelho_nome,
            criada_em, ultimo_uso_em, expira_em, autenticado_em
       FROM sessoes
      WHERE loja_id = $1 AND revogada_em IS NULL AND expira_em > $2
      ORDER BY ultimo_uso_em DESC`,
    [lojaId, agora()],
  );
  return rows.map((r) => ({
    id: r.id,
    familiaId: r.familia_id,
    usuarioId: r.usuario_id,
    manterConectado: r.manter_conectado !== false,
    aparelhoNome: r.aparelho_nome ?? null,
    criadaEm: r.criada_em,
    ultimoUsoEm: r.ultimo_uso_em,
    expiraEm: r.expira_em,
    autenticadoEm: r.autenticado_em,
  }));
}


// ------------------------------------------------- bloqueio de login
const MAX_FALHAS = 5;
const BLOQUEIO_MS = 15 * 60_000;

export async function loginBloqueado(
  pool: Consultavel,
  login: string,
  ip: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT bloqueado_ate FROM login_falhas WHERE login = $1 AND ip = $2",
    [login, ip],
  );
  const ate = rows[0]?.bloqueado_ate;
  if (ate && ate <= agora()) {
    // Bloqueio vencido: zera o contador. Sem isto, a primeira falha
    // depois do vencimento somava nas tentativas antigas e rebloqueava
    // na hora, sem as novas tentativas a que o usuário tem direito.
    await pool.query(
      `UPDATE login_falhas SET tentativas = 0, bloqueado_ate = NULL
        WHERE login = $1 AND ip = $2 AND bloqueado_ate IS NOT NULL AND bloqueado_ate <= $3`,
      [login, ip, agora()],
    );
    return false;
  }
  return Boolean(ate && ate > agora());
}

export async function registrarFalhaLogin(
  pool: Consultavel,
  login: string,
  ip: string,
): Promise<void> {
  // Incremento atômico no banco: falhas simultâneas não se perdem numa
  // leitura-e-escrita (que subcontava e adiava o bloqueio). Bloqueio já
  // vencido recomeça a contagem do 1 (mesma regra de loginBloqueado,
  // para o caminho que registra falha sem consultar o bloqueio antes).
  const bloqueadoAte = new Date(Date.now() + BLOQUEIO_MS).toISOString();
  await pool.query(
    `INSERT INTO login_falhas (login, ip, tentativas, bloqueado_ate, atualizado_em)
     VALUES ($1,$2,1,NULL,$3)
     ON CONFLICT (login, ip) DO UPDATE SET
       tentativas = CASE
         WHEN login_falhas.bloqueado_ate IS NOT NULL AND login_falhas.bloqueado_ate <= $3
         THEN 1 ELSE login_falhas.tentativas + 1 END,
       bloqueado_ate = CASE
         WHEN login_falhas.bloqueado_ate IS NOT NULL AND login_falhas.bloqueado_ate <= $3
         THEN NULL ELSE login_falhas.bloqueado_ate END,
       atualizado_em = $3`,
    [login, ip, agora()],
  );
  await pool.query(
    `UPDATE login_falhas SET bloqueado_ate = $3
      WHERE login = $1 AND ip = $2 AND tentativas >= $4`,
    [login, ip, bloqueadoAte, MAX_FALHAS],
  );
}

export const limparFalhasLogin = (pool: Consultavel, login: string, ip: string) =>
  pool.query("DELETE FROM login_falhas WHERE login = $1 AND ip = $2", [login, ip]);

// Atraso progressivo POR CONTA (Fase 4 P1-2): falhas de qualquer IP
// somam na conta; a próxima tentativa espera um atraso crescente
// (teto curto), mas NUNCA há lockout permanente por conta — o dono
// com a senha certa entra depois do atraso. Contador persistido
// (login_atraso_conta): deploy não zera. O bloqueio login+IP de 15min
// acima continua valendo em paralelo.
export function atrasoLoginContaMs(falhas: number): number {
  const base = Number(process.env.ROTACERTA_LOGIN_ATRASO_BASE_MS ?? 1000);
  const baseValida = Number.isFinite(base) && base >= 0 ? base : 1000;
  if (falhas < 3) return 0;
  // 3 falhas: 1x base; dobra a cada falha, teto de 30x base (30s no
  // padrão). Terceiro atrasando o dono é minutos no pior caso somado
  // ao bloqueio por IP, nunca trava definitiva.
  return Math.min(30 * baseValida, baseValida * 2 ** (falhas - 3));
}
export async function falhasContaLogin(
  pool: Consultavel, login: string,
): Promise<number> {
  const { rows } = await pool.query(
    "SELECT falhas, ultimo_erro_em FROM login_atraso_conta WHERE login = $1",
    [login],
  );
  const r = rows[0];
  if (!r) return 0;
  // Falha velha (>1h sem novo erro) não atrasa mais ninguém.
  if (r.ultimo_erro_em && Date.parse(r.ultimo_erro_em) < Date.now() - 3600_000) {
    await pool.query("DELETE FROM login_atraso_conta WHERE login = $1", [login]);
    return 0;
  }
  return Number(r.falhas) || 0;
}
export async function registrarFalhaContaLogin(
  pool: Consultavel, login: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO login_atraso_conta (login, falhas, ultimo_erro_em, atualizado_em)
     VALUES ($1, 1, $2, $2)
     ON CONFLICT (login) DO UPDATE SET
       falhas = CASE
         WHEN login_atraso_conta.ultimo_erro_em IS NOT NULL
          AND login_atraso_conta.ultimo_erro_em < $3 THEN 1
         ELSE login_atraso_conta.falhas + 1 END,
       ultimo_erro_em = $2, atualizado_em = $2`,
    [login, agora(), new Date(Date.now() - 3600_000).toISOString()],
  );
}
export const limparFalhasContaLogin = (pool: Consultavel, login: string) =>
  pool.query("DELETE FROM login_atraso_conta WHERE login = $1", [login]);

// Reserva atômica da tentativa ANTES de verificar a senha (v1.29 N6):
// incrementa e devolve a contagem numa operação só — N tentativas
// paralelas (vários IPs) recebem contagens distintas e o atraso
// progressivo cresce para cada uma, em vez de todas lerem o mesmo
// contador e verificarem sem atraso. Sucesso limpa o contador
// (limparFalhasContaLogin); falha NÃO incrementa de novo (a reserva
// já contou). Sem lockout permanente: só atraso com teto.
export async function reservarTentativaContaLogin(
  pool: Consultavel, login: string,
): Promise<number> {
  const { rows } = await pool.query(
    `INSERT INTO login_atraso_conta (login, falhas, ultimo_erro_em, atualizado_em)
     VALUES ($1, 1, $2, $2)
     ON CONFLICT (login) DO UPDATE SET
       falhas = CASE
         WHEN login_atraso_conta.ultimo_erro_em IS NOT NULL
          AND login_atraso_conta.ultimo_erro_em < $3 THEN 1
         ELSE login_atraso_conta.falhas + 1 END,
       ultimo_erro_em = $2, atualizado_em = $2
     RETURNING falhas`,
    [login, agora(), new Date(Date.now() - 3600_000).toISOString()],
  );
  return Number(rows[0]?.falhas) || 1;
}

// ------------------------------------------------------------- auditoria
// Trilha de ações sensíveis, SEM dados sensíveis no detalhe (nada de senha,
// token, CPF, localizador ou código do cliente).
// anti-burla (só sinal): mesma conta ativa em 2+ aparelhos ou
// mesmo aparelho com 2+ contas de motoboy (sessões vivas, uso em 7 dias).
export async function sinalAparelhosConta(
  pool: Consultavel, contaMotoboyId: string,
): Promise<{ aparelhos: number; contasNoAparelho: number }> {
  const desde = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const { rows } = await pool.query(
    `SELECT COUNT(DISTINCT aparelho_id_hash) AS aparelhos FROM sessoes
      WHERE conta_motoboy_id = $1 AND aparelho_id_hash IS NOT NULL
        AND ultimo_uso_em >= $2 AND expira_em > $3`,
    [contaMotoboyId, desde, agora()],
  );
  const { rows: rows2 } = await pool.query(
    `SELECT COUNT(DISTINCT s2.conta_motoboy_id) AS contas FROM sessoes s1
       JOIN sessoes s2 ON s2.aparelho_id_hash = s1.aparelho_id_hash
      WHERE s1.conta_motoboy_id = $1 AND s1.aparelho_id_hash IS NOT NULL
        AND s2.conta_motoboy_id IS NOT NULL AND s2.ultimo_uso_em >= $2
        AND s2.expira_em > $3`,
    [contaMotoboyId, desde, agora()],
  );
  return { aparelhos: Number(rows[0]?.aparelhos ?? 0), contasNoAparelho: Number(rows2[0]?.contas ?? 0) };
}

// A auditoria nunca grava segredo — e isso é garantia DESTE ponto de
// escrita, não convenção de cada chamador: chave que nomeia segredo
// (senha/token/CPF/localizador/código do cliente ou de devolução...)
// sai redigida, recursivamente, e texto livre perde padrões óbvios
// (URL do banco, "senha=...", Bearer ..., CPF formatado). Código do
// PEDIDO (pedidoCodigo/code) não é segredo e continua registrado.
const CHAVES_SEGREDO_AUDITORIA =
  /(senha|password|token|segredo|secret|cpf|localizador|authorization|cookie|apikey|privatekey|chaveprivada|codigocliente|codigodevolucao|codigovinculo|codigoidentificador|codigosuporte|credencial)/;

function sanitizarTextoAuditoria(texto: string): string {
  return texto
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[url-do-banco-redigida]")
    .replace(/\b(password|senha|token|secret|authorization)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redigido]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redigido]")
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[cpf-redigido]");
}

export function sanitizarDetalheAuditoria(valor: unknown): unknown {
  if (typeof valor === "string") return sanitizarTextoAuditoria(valor);
  if (Array.isArray(valor)) return valor.map(sanitizarDetalheAuditoria);
  if (valor && typeof valor === "object") {
    const saida: Record<string, unknown> = {};
    for (const [chave, v] of Object.entries(valor as Record<string, unknown>)) {
      const normalizada = chave.toLowerCase().replace(/[^a-z0-9]/g, "");
      saida[chave] = CHAVES_SEGREDO_AUDITORIA.test(normalizada)
        ? "[redigido]"
        : sanitizarDetalheAuditoria(v);
    }
    return saida;
  }
  return valor;
}

export async function auditar(
  tx: Consultavel,
  lojaId: string | null,
  usuarioId: string | null,
  acao: string,
  detalhe: Record<string, unknown> = {},
): Promise<void> {
  await tx.query(
    "INSERT INTO auditoria (id, loja_id, usuario_id, acao, detalhe, criado_em) VALUES ($1,$2,$3,$4,$5,$6)",
    [novoId(), lojaId, usuarioId, acao, JSON.stringify(sanitizarDetalheAuditoria(detalhe)), agora()],
  );
}

// ------------------------------------------- aceite de documentos (LGPD)
// Registro imutável por pessoa+versão: repetir o aceite da mesma
// versão não duplica nem muda o horário original (ON CONFLICT DO
// NOTHING nos índices únicos parciais da migração 23).
export interface AceiteDocumentos {
  perfil: "loja" | "motoboy";
  usuarioId?: string | null;
  lojaId?: string | null;
  contaMotoboyId?: string | null;
  versao: string;
  hashDocumentos: string;
  ipHash?: string | null;
}
export async function registrarAceiteDocumentos(
  tx: Consultavel, aceite: AceiteDocumentos,
): Promise<void> {
  await tx.query(
    `INSERT INTO aceites_documentos
       (id, perfil, usuario_id, loja_id, conta_motoboy_id, versao,
        hash_documentos, ip_hash, aceito_em)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT DO NOTHING`,
    [novoId(), aceite.perfil, aceite.usuarioId ?? null,
     aceite.lojaId ?? null, aceite.contaMotoboyId ?? null,
     aceite.versao, aceite.hashDocumentos, aceite.ipHash ?? null, agora()],
  );
}
export async function aceitouDocumentos(
  pool: Consultavel,
  quem: { usuarioId?: string | null; contaMotoboyId?: string | null },
  versao: string,
  // v1.29 E: conferência por versão+HASH. Preencher a identificação
  // legal muda o texto e o hash — quem aceitou o texto com marcador
  // é consultado de novo automaticamente, sem bump manual de versão.
  hashDocumentos?: string,
): Promise<boolean> {
  const filtroHash = hashDocumentos ? " AND hash_documentos = $3" : "";
  const paramsHash = hashDocumentos ? [hashDocumentos] : [];
  if (quem.contaMotoboyId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM aceites_documentos WHERE conta_motoboy_id = $1 AND versao = $2${filtroHash} LIMIT 1`,
      [quem.contaMotoboyId, versao, ...paramsHash],
    );
    if (rows.length) return true;
  }
  if (quem.usuarioId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM aceites_documentos WHERE usuario_id = $1 AND versao = $2${filtroHash} LIMIT 1`,
      [quem.usuarioId, versao, ...paramsHash],
    );
    if (rows.length) return true;
  }
  return false;
}

// Usuários da loja por consulta pontual (v1.29 N10 barato): /api/usuarios
// não carrega o histórico inteiro da loja só para listar usuários.
export async function listarUsuariosLoja(
  pool: Consultavel, lojaId: string,
): Promise<Usuario[]> {
  const { rows } = await pool.query(
    `SELECT id, loja_id, nome, login, senha_hash, perfil, motoboy_id,
            ativo, senha_temporaria
       FROM usuarios WHERE loja_id = $1 AND perfil = 'administrador' ORDER BY nome`,
    [lojaId],
  );
  return (rows as Record<string, unknown>[]).map((r) => ({
    id: String(r.id), lojaId: String(r.loja_id), nome: String(r.nome),
    login: String(r.login), senhaHash: String(r.senha_hash),
    perfil: r.perfil as Usuario["perfil"],
    motoboyId: r.motoboy_id ? String(r.motoboy_id) : undefined,
    ativo: r.ativo !== false, senhaTemporaria: r.senha_temporaria === true,
  }));
}

// ------------------------------------------------- cadastro de loja nova
export interface NovaLoja {
  nomeLoja: string;
  nomeAdmin: string;
  emailAdmin: string;
  senhaAdmin: string;
  lat: number;
  lng: number;
  ifoodMerchantId?: string;
  senhaAdminTemporaria?: boolean; // provisionada pela plataforma: troca no 1º login
}

export async function criarLoja(pool: PoolMinimo, dados: NovaLoja): Promise<{ lojaId: string; admin: Usuario }> {
  const lojaId = novoId();
  const admin: Usuario = {
    id: novoId(),
    lojaId,
    nome: dados.nomeAdmin,
    login: dados.emailAdmin,
    senhaHash: await hashSenhaAsync(dados.senhaAdmin),
    perfil: "administrador",
    ativo: true,
    senhaTemporaria: dados.senhaAdminTemporaria === true,
  };
  const estado: Banco = {
    loja: {
      id: lojaId,
      nome: dados.nomeLoja,
      aberta: false,
      lat: dados.lat,
      lng: dados.lng,
      ifoodMerchantId: dados.ifoodMerchantId,
    },
    usuarios: [admin],
    motoboys: [],
    pedidos: [],
    tabelas: [tabelaPadrao()],
    lancamentos: [],
    solicitacoes: [],
    saldosADevolver: [],
    mensagens: [],
    diariasLancadas: [],
  };
  await emTransacao(pool, async (tx) => {
    await salvarLoja(tx, estado);
    await auditar(tx, lojaId, admin.id, "loja.criada", { nomeLoja: dados.nomeLoja });
  });
  return { lojaId, admin };
}

// ------------------------------------------- retenção/exclusão (LGPD)
// Pedidos encerrados há mais de N dias: anonimiza dados do cliente.
// Mensagens antigas e sessões expiradas: apaga. Roda na subida, 1x/dia e
// sob demanda pelo administrador.
export async function expurgarDadosAntigos(
  pool: Consultavel,
  diasPedidos = 90,
  diasMensagens = 180,
  // Com lojaId (botão do administrador da loja), o expurgo é SÓ daquela
  // loja — nunca apaga/anonimiza dados de outras lojas. Sem lojaId é a
  // rotina do servidor (subida/1x ao dia), que cobre a plataforma toda.
  lojaId?: string,
): Promise<{ pedidosAnonimizados: number; mensagensApagadas: number }> {
  const cortePedidos = new Date(Date.now() - diasPedidos * 24 * 3600_000).toISOString();
  const corteMensagens = new Date(Date.now() - diasMensagens * 24 * 3600_000).toISOString();
  const filtroLoja = lojaId ? " AND loja_id = $3" : "";
  const paramsLoja = lojaId ? [lojaId] : [];
  const anon = await pool.query(
    `UPDATE pedidos SET cliente = '(removido)', endereco = '', bairro = '',
       itens_resumo = '', observacao_cliente = '', observacao_loja = '',
       lat = 0, lng = 0, codigo_cliente_cifrado = NULL, codigo_cliente_esperado_cifrado = NULL,
       codigo_bloqueado_ate = NULL, localizador_cifrado = '',
       codigo_devolucao_cifrado = NULL, cancelamento_ifood = NULL,
       itens_ifood = NULL, localizacao_errada = NULL,
       anonimizado_em = $2
     WHERE status IN ('entregue','cancelado','devolvido','nao_devolvido') AND criado_em < $1
       AND anonimizado_em IS NULL${filtroLoja} RETURNING id`,
    [cortePedidos, agora(), ...paramsLoja],
  );
  // Mensagem antiga só apaga se o vínculo NÃO tiver pendência financeira
  // aberta (saldo a devolver pendente, solicitação de pagamento/vale
  // pendente ou devolução aguardando decisão): o chat é a prova da
  // conversa do acerto e não pode sumir com dinheiro em aberto — saldo/
  // histórico nunca somem. nao_devolucao/valores financeiros do pedido
  // anonimizado ficam (são o histórico do desconto, sem dado do cliente).
  const msgs = await pool.query(
    `DELETE FROM mensagens WHERE criado_em < $1${lojaId ? " AND loja_id = $2" : ""}
       AND id NOT IN (
         SELECT m.id FROM mensagens m
           JOIN saldos_a_devolver s
             ON s.loja_id = m.loja_id AND s.motoboy_id = m.motoboy_id AND s.status = 'pendente'
         UNION
         SELECT m.id FROM mensagens m
           JOIN solicitacoes so
             ON so.loja_id = m.loja_id AND so.motoboy_id = m.motoboy_id AND so.status = 'pendente'
         UNION
         SELECT m.id FROM mensagens m
           JOIN pedidos p
             ON p.loja_id = m.loja_id AND p.motoboy_id = m.motoboy_id
            AND p.status = 'devolucao_pendente'
       ) RETURNING id`,
    [corteMensagens, ...paramsLoja],
  );
  // Sessões expiradas saem; revogadas ficam 30 dias para auditoria/reuso.
  const filtroSessao = lojaId ? " AND loja_id = $2" : "";
  await pool.query(`DELETE FROM sessoes WHERE expira_em < $1${filtroSessao}`, [agora(), ...paramsLoja]);
  const corteRevogadas = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
  await pool.query(
    `DELETE FROM sessoes WHERE revogada_em IS NOT NULL AND revogada_em < $1${filtroSessao}`,
    [corteRevogadas, ...paramsLoja],
  );
  if (!lojaId) {
    // Tabelas da plataforma/login só na rotina global do servidor.
    await pool.query("DELETE FROM plataforma_sessoes WHERE expira_em < $1", [agora()]);
    await pool.query(
      "DELETE FROM plataforma_sessoes WHERE revogada_em IS NOT NULL AND revogada_em < $1",
      [corteRevogadas],
    );
    await pool.query("DELETE FROM login_falhas WHERE atualizado_em < $1", [corteMensagens]);
    // Convites recusados/expirados: apaga a linha do vínculo após 90 dias
    // SOMENTE se nunca teve operação — vínculo com lançamento, pedido,
    // saldo a devolver, solicitação ou mensagem NUNCA é apagado
    // (saldo/histórico não somem; bug 17/12/2026).
    const corteConvites = new Date(Date.now() - 90 * 24 * 3600_000).toISOString();
    await pool.query(
      `DELETE FROM motoboys
        WHERE ((status_vinculo = 'recusado' AND respondido_em < $1)
           OR (status_vinculo = 'pendente' AND convite_expira_em < $1))
          AND id NOT IN (SELECT motoboy_id FROM lancamentos)
          AND id NOT IN (SELECT motoboy_id FROM pedidos)
          AND id NOT IN (SELECT motoboy_id FROM saldos_a_devolver)
          AND id NOT IN (SELECT motoboy_id FROM solicitacoes)
          AND id NOT IN (SELECT motoboy_id FROM mensagens)`,
      [corteConvites],
    );
  }
  return { pedidosAnonimizados: anon.rows.length, mensagensApagadas: msgs.rows.length };
}

// ------------------------------------------- painel da plataforma
// Superadministrador (o dono do RotaCerta): tabelas separadas, sem vínculo
// com loja nenhuma. Ele gere as lojas (ativar/desativar, administradores,
// provisionamento), mas NÃO enxerga pedidos/faturamento das lojas.
export interface AdminPlataforma {
  id: string;
  nome: string;
  login: string;
  senhaHash: string;
}

export async function existeAdminPlataforma(pool: Consultavel): Promise<boolean> {
  const { rows } = await pool.query("SELECT id FROM plataforma_admins LIMIT 1");
  return rows.length > 0;
}

export async function buscarAdminPlataformaPorLogin(
  pool: Consultavel,
  login: string,
): Promise<AdminPlataforma | null> {
  const { rows } = await pool.query("SELECT * FROM plataforma_admins WHERE login = $1", [login]);
  const a = rows[0];
  return a ? { id: a.id, nome: a.nome, login: a.login, senhaHash: a.senha_hash } : null;
}

// Valor colado no painel do Render costuma vir com espaços/quebras nas
// pontas ou aspas envolventes ("senha" / 'senha') — sem normalizar, o
// hash gravado é de outra senha e o login nunca entra. Só as
// pontas são mexidas: o miolo da senha fica intacto.
export function normalizarValorAmbiente(valor: string): string {
  let v = valor.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

// PLATAFORMA_ADMIN_REDEFINIR aceita 1/true/sim (maiúsculas e espaços
// nas pontas não importam).
export function redefinicaoSolicitada(env: NodeJS.ProcessEnv): boolean {
  const v = (env.PLATAFORMA_ADMIN_REDEFINIR ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "sim";
}

// Bootstrap do superadmin pelas variáveis de ambiente (Render). Regras:
//  - sem as variáveis: nada é criado e /plataforma fica indisponível;
//  - com as variáveis e nenhum admin com esse login: cria (só hash no banco);
//  - admin já existe: NÃO sobrescreve a senha (troca feita no painel vale);
//    recuperação só com PLATAFORMA_ADMIN_REDEFINIR=1 (remover depois do uso).
//    Se a senha da variável difere da gravada, avisa no log da subida
//    (sem registrar a senha) — trocar a variável sozinha não muda nada,
// e era isso que travava o acesso sem explicação.
export async function garantirAdminPlataforma(
  pool: PoolMinimo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"criado" | "existente" | "redefinido" | "sem-variaveis"> {
  const login = normalizarValorAmbiente(env.PLATAFORMA_ADMIN_USUARIO ?? "").toLowerCase();
  const senha = normalizarValorAmbiente(env.PLATAFORMA_ADMIN_SENHA ?? "");
  if (!login || !senha) return "sem-variaveis";
  const nome = (env.PLATAFORMA_ADMIN_NOME ?? "Administrador da plataforma").trim().slice(0, 120);
  const existente = await buscarAdminPlataformaPorLogin(pool, login);
  if (existente) {
    if (!redefinicaoSolicitada(env)) {
      if (!(await verificarSenhaAsync(senha, existente.senhaHash))) {
        console.warn(
          "AVISO: a senha de PLATAFORMA_ADMIN_SENHA difere da senha gravada do " +
            "administrador da plataforma — trocar a variável sozinha NÃO troca a senha. " +
            "Para redefinir: defina PLATAFORMA_ADMIN_REDEFINIR=1 no Render e reinicie o " +
            "serviço; depois de entrar, remova PLATAFORMA_ADMIN_REDEFINIR e reinicie de novo.",
        );
      }
      return "existente";
    }
    const senhaHash = await hashSenhaAsync(senha);
    await emTransacao(pool, async (tx) => {
      await tx.query("UPDATE plataforma_admins SET senha_hash = $2, nome = $3 WHERE id = $1", [
        existente.id, senhaHash, nome,
      ]);
      await tx.query(
        `UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = 'redefinida_pelo_ambiente'
          WHERE admin_id = $1 AND revogada_em IS NULL`,
        [existente.id, agora()],
      );
      await auditar(tx, null, existente.id, "plataforma.senha_redefinida_ambiente", {});
    });
    return "redefinido";
  }
  if (await buscarUsuarioPorLogin(pool, login)) {
    throw new Error(
      "PLATAFORMA_ADMIN_USUARIO já é login de uma loja/motoboy. Escolha outro usuário para a plataforma.",
    );
  }
  const id = novoId();
  const senhaHash = await hashSenhaAsync(senha);
  await emTransacao(pool, async (tx) => {
    await tx.query(
      "INSERT INTO plataforma_admins (id, nome, login, senha_hash, criado_em) VALUES ($1,$2,$3,$4,$5)",
      [id, nome, login, senhaHash, agora()],
    );
    await auditar(tx, null, id, "plataforma.admin_criado", {});
  });
  return "criado";
}

// Sessões da plataforma: MESMA política das lojas (30 dias de inatividade
// com "manter conectado", rotação diária, detecção de reuso, revogação).
export async function criarSessaoPlataforma(
  pool: Consultavel,
  token: string,
  admin: AdminPlataforma,
  opcoes: OpcoesNovaSessao = {},
): Promise<SessaoCriada> {
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO plataforma_sessoes (token_hash, id, familia_id, admin_id, criada_em, expira_em,
       ultimo_uso_em, manter_conectado, token_emitido_em, autenticado_em,
       aparelho_id_hash, aparelho_nome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      hashToken(token), sessaoId, sessaoId, admin.id, iso(agoraMs), expiraEm, iso(agoraMs),
      manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

export interface SessaoPlataformaAutenticada {
  admin: AdminPlataforma;
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
  novoToken?: string;
}

export async function autenticarSessaoPlataforma(
  pool: PoolMinimo,
  token: string,
  agoraMs: number = Date.now(),
  opcoes: { forcarRotacaoSemGraca?: boolean } = {},
): Promise<SessaoPlataformaAutenticada | null> {
  if (!token) return null;
  const hash = hashToken(token);
  return emTransacao(pool, async (tx) => {
    await tx.query(
      `SELECT id FROM plataforma_sessoes
        WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1
        FOR UPDATE`,
      [hash],
    );
    const { rows } = await tx.query(
      `SELECT s.id AS sessao_id, s.familia_id, s.manter_conectado, s.expira_em,
              s.ultimo_uso_em, s.token_emitido_em, s.revogada_em, s.token_hash,
              s.token_anterior_hash, s.anterior_valido_ate,
              s.token_anterior2_hash, s.anterior2_valido_ate,
              a.id AS admin_id, a.nome, a.login, a.senha_hash
         FROM plataforma_sessoes s JOIN plataforma_admins a ON a.id = s.admin_id
        WHERE s.token_hash = $1 OR s.token_anterior_hash = $1 OR s.token_anterior2_hash = $1`,
      [hash],
    );
    const r = rows[0];
    if (!r || r.revogada_em) return null;
    const revogar = async (motivo: string) => {
      await tx.query(
        "UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = $3 WHERE id = $1 AND revogada_em IS NULL",
        [r.sessao_id, iso(agoraMs), motivo],
      );
    };
    if (Date.parse(r.expira_em) <= agoraMs) {
      await revogar("expirada_inatividade");
      return null;
    }
    const ehAtual = r.token_hash === hash;
    const ehAnterior = !ehAtual && r.token_anterior_hash === hash;
    const ehAnterior2 = !ehAtual && !ehAnterior && r.token_anterior2_hash === hash;
    const gracaAte = ehAnterior ? r.anterior_valido_ate : ehAnterior2 ? r.anterior2_valido_ate : null;
    if (!ehAtual && !gracaAte) return null;
    if (!ehAtual && Date.parse(gracaAte) <= agoraMs) {
      await revogar("reuso_token_anterior");
      await auditar(tx, null, r.admin_id, "plataforma.sessao_reuso_token", { familiaId: r.familia_id });
      return null;
    }
    const manterConectado = r.manter_conectado !== false;
    const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
    const emitidoMs = Date.parse(r.token_emitido_em || r.ultimo_uso_em);
    // sem cascata: token anterior dentro da graça autentica sem
    // girar de novo (girar a cada uso do anterior fazia tela e serviço
    // alternarem tokens até um cair fora da graça e revogar a família).
    const deveRotacionar =
      opcoes.forcarRotacaoSemGraca === true ||
      (ehAtual && agoraMs - emitidoMs >= POLITICA_SESSAO.rotacaoTokenMs);
    let novoToken: string | undefined;
    if (deveRotacionar) {
      novoToken = novoTokenSessao();
      const graca = opcoes.forcarRotacaoSemGraca
        ? null
        : iso(agoraMs + POLITICA_SESSAO.gracaTokenAnteriorMs);
      const gracaAnterior2 = graca;
      await tx.query(
        `UPDATE plataforma_sessoes
            SET token_anterior2_hash = token_anterior_hash, anterior2_valido_ate = $6,
                token_anterior_hash = token_hash, anterior_valido_ate = $2,
                token_hash = $3, token_emitido_em = $4, ultimo_uso_em = $4, expira_em = $5
          WHERE id = $1`,
        [r.sessao_id, graca, hashToken(novoToken), iso(agoraMs), expiraEm, gracaAnterior2],
      );
    } else if (agoraMs - Date.parse(r.ultimo_uso_em) >= POLITICA_SESSAO.atualizarUsoMs) {
      await tx.query(
        "UPDATE plataforma_sessoes SET ultimo_uso_em = $2, expira_em = $3 WHERE id = $1",
        [r.sessao_id, iso(agoraMs), expiraEm],
      );
    }
    return {
      admin: { id: r.admin_id, nome: r.nome, login: r.login, senhaHash: r.senha_hash },
      sessaoId: r.sessao_id,
      familiaId: r.familia_id,
      manterConectado,
      expiraEm,
      novoToken,
    };
  });
}

export async function revogarSessaoPlataformaPorToken(
  pool: Consultavel,
  token: string,
  motivo = "logout",
): Promise<number> {
  if (!token) return 0;
  const { rows } = await pool.query(
    `UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = $3
      WHERE revogada_em IS NULL
        AND (token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1)
      RETURNING id`,
    [hashToken(token), agora(), motivo],
  );
  return rows.length;
}

export async function revogarSessoesPlataforma(
  pool: Consultavel,
  adminId: string,
  opcoes: { excetoFamiliaId?: string; motivo?: string } = {},
): Promise<number> {
  const { rows } = opcoes.excetoFamiliaId
    ? await pool.query(
        `UPDATE plataforma_sessoes SET revogada_em = $3, revogacao_motivo = $4
          WHERE admin_id = $1 AND familia_id <> $2 AND revogada_em IS NULL RETURNING id`,
        [adminId, opcoes.excetoFamiliaId, agora(), opcoes.motivo ?? "revogada"],
      )
    : await pool.query(
        `UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = $3
          WHERE admin_id = $1 AND revogada_em IS NULL RETURNING id`,
        [adminId, agora(), opcoes.motivo ?? "revogada"],
      );
  return rows.length;
}

// ------------------------------------------------ gestão de lojas (plataforma)
export interface LojaPlataforma {
  id: string;
  nome: string;
  ativa: boolean;
  desativadaEm: string | null;
  desativadaPor: string | null;
  criadaEm: string;
  lat: number;
  lng: number;
  ifoodMerchantId: string | null;
  // Último erro da integração iFood (diagnóstico resumido, sem segredos).
  ifoodErroRecente: {
    em: string; operacao: string; statusHttp: number | null; mensagemSimples: string;
  } | null;
  totalMotoboys: number;
  assinatura: AssinaturaLoja;
  administradores: {
    id: string; nome: string; login: string; ativo: boolean; senhaTemporaria: boolean;
  }[];
}

// Só dados de gestão — nada de pedidos/faturamento das lojas.
export async function listarLojasPlataforma(pool: Consultavel): Promise<LojaPlataforma[]> {
  const lojas = (await pool.query("SELECT * FROM lojas ORDER BY criada_em")).rows;
  const admins = (
    await pool.query(
      "SELECT id, loja_id, nome, login, ativo, senha_temporaria FROM usuarios WHERE perfil = 'administrador' ORDER BY criado_em",
    )
  ).rows;
  const motoboys = (
    await pool.query("SELECT loja_id, COUNT(*) AS total FROM motoboys WHERE status_vinculo IN ('pendente','ativo','suspenso') GROUP BY loja_id")
  ).rows;
  const totalPorLoja = new Map(motoboys.map((m) => [m.loja_id, Number(m.total)]));
  // Erro mais recente de cada loja (indicador no painel da plataforma).
  const errosRecentes = new Map<string, LojaPlataforma["ifoodErroRecente"]>();
  try {
    const { rows: erros } = await pool.query(
      `SELECT loja_id, atualizado_em, operacao, status_http, mensagem_simples
         FROM ifood_erros_integracao
        WHERE loja_id IS NOT NULL
        ORDER BY atualizado_em DESC, criado_em DESC
        LIMIT 500`,
    );
    for (const e of erros) {
      if (errosRecentes.has(e.loja_id)) continue; // já é o mais recente dela
      errosRecentes.set(e.loja_id, {
        em: e.atualizado_em,
        operacao: e.operacao,
        statusHttp: e.status_http === null || e.status_http === undefined
          ? null : Number(e.status_http),
        mensagemSimples: e.mensagem_simples,
      });
    }
  } catch { /* tabela ainda não migrada em algum teste antigo: sem indicador */ }
  return lojas.map((l) => ({
    id: l.id,
    nome: l.nome,
    ativa: l.ativa !== false,
    desativadaEm: l.desativada_em ?? null,
    desativadaPor: l.desativada_por ?? null,
    criadaEm: l.criada_em,
    lat: l.lat,
    lng: l.lng,
    ifoodMerchantId: l.ifood_merchant_id ?? null,
    ifoodErroRecente: errosRecentes.get(l.id) ?? null,
    totalMotoboys: totalPorLoja.get(l.id) ?? 0,
    assinatura: statusAssinatura(l),
    administradores: admins
      .filter((a) => a.loja_id === l.id)
      .map((a) => ({
        id: a.id, nome: a.nome, login: a.login,
        ativo: a.ativo !== false, senhaTemporaria: a.senha_temporaria === true,
      })),
  }));
}

// Ativar/desativar loja. Desativar derruba as sessões da LOJA na hora;
// motoboy NÃO desloga (conta global): quem estava com ela ativa fica sem
// loja ativa, escolhe outra e segue; extrato dela continua consultável.
export async function definirLojaAtiva(
  pool: PoolMinimo,
  lojaId: string,
  ativa: boolean,
  autor: AdminPlataforma,
): Promise<{ encontrada: boolean; sessoesRevogadas: number }> {
  return emTransacao(pool, async (tx) => {
    const { rows } = await tx.query("SELECT id, nome FROM lojas WHERE id = $1 FOR UPDATE", [lojaId]);
    if (!rows.length) return { encontrada: false, sessoesRevogadas: 0 };
    await tx.query(
      "UPDATE lojas SET ativa = $2, desativada_em = $3, desativada_por = $4 WHERE id = $1",
      [lojaId, ativa, ativa ? null : agora(), ativa ? null : autor.nome],
    );
    let sessoesRevogadas = 0;
    if (!ativa) {
      const rev = await tx.query(
        `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = 'loja_desativada'
          WHERE loja_id = $1 AND revogada_em IS NULL RETURNING id`,
        [lojaId, agora()],
      );
      sessoesRevogadas = rev.rows.length;
      await tx.query(
        `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
           atualizado_em = $2 WHERE loja_ativa_id = $1`,
        [lojaId, agora()],
      );
      await tx.query(
        `UPDATE motoboys SET ativo_hoje = false, status = 'offline', localizacao = NULL
          WHERE loja_id = $1`,
        [lojaId],
      );
    }
    await auditar(tx, lojaId, autor.id, ativa ? "plataforma.loja_reativada" : "plataforma.loja_desativada", {
      nomeLoja: rows[0].nome,
      sessoesRevogadas,
    });
    return { encontrada: true, sessoesRevogadas };
  });
}
