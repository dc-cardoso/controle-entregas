// Repositório nucleo — refatoração etapa 11. Consultas movidas do
// db.ts sem mudar texto SQL, ordem nem regra. db.ts reexporta tudo
// (barrel): quem importava db.* continua igual.
import pg from "pg";
import { statusAssinatura, type AssinaturaLoja } from "../assinatura-status.js";
import type { Banco, Usuario } from "../tipos.js";
import { agora, logErroSanitizado, novoId } from "../util.js";
import {
  cifrar, cpfValido, decifrar, decifrarResultado, gerarCodigoMotoboy,
  hashSensivel, hashesSensivel, hashToken, novoTokenSessao,
  hashSenhaAsync, verificarSenhaAsync,
} from "../seguranca.js";
import { auditar } from "./login-auditoria.js";
import { migrarIndicesHmacV2 } from "./estado-loja.js";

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
