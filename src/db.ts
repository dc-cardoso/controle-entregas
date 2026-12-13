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
import type { Banco, Usuario } from "./tipos.js";
import { agora, hoje, novoId } from "./util.js";
import { cifrar, decifrar, hashToken, novoTokenSessao } from "./seguranca.js";
import { bancoSeed, LOJA_DEMO_ID, tabelaPadrao } from "./banco.js";
import { hashSenha } from "./seguranca.js";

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
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  return pool as unknown as PoolMinimo;
}

// ------------------------------------------------------------- migrations
// Versionadas e idempotentes: cada versão roda uma vez, registrada em
// schema_migracoes. Nunca editar uma migration já aplicada — criar a próxima.
export const MIGRACOES: { versao: number; sql: string }[] = [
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
];

export async function migrar(pool: Consultavel): Promise<void> {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS schema_migracoes (versao INTEGER PRIMARY KEY, aplicada_em TEXT NOT NULL)",
  );
  const { rows } = await pool.query("SELECT versao FROM schema_migracoes");
  const aplicadas = new Set(rows.map((r) => Number(r.versao)));
  for (const m of MIGRACOES) {
    if (aplicadas.has(m.versao)) continue;
    await pool.query(m.sql);
    await pool.query("INSERT INTO schema_migracoes (versao, aplicada_em) VALUES ($1, $2)", [
      m.versao,
      agora(),
    ]);
  }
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

export async function carregarLoja(tx: Consultavel, lojaId: string): Promise<Banco | null> {
  const loja = (await tx.query("SELECT * FROM lojas WHERE id = $1", [lojaId])).rows[0];
  if (!loja) return null;
  const [usuarios, motoboys, pedidos, tabelas, lancamentos, solicitacoes, mensagens, diarias] =
    await Promise.all([
      tx.query("SELECT * FROM usuarios WHERE loja_id = $1 ORDER BY criado_em", [lojaId]),
      tx.query("SELECT * FROM motoboys WHERE loja_id = $1 ORDER BY ordem_fila", [lojaId]),
      tx.query("SELECT * FROM pedidos WHERE loja_id = $1 ORDER BY criado_em", [lojaId]),
      tx.query("SELECT * FROM tabelas_valores WHERE loja_id = $1 ORDER BY versao", [lojaId]),
      tx.query("SELECT * FROM lancamentos WHERE loja_id = $1 ORDER BY criado_em", [lojaId]),
      tx.query("SELECT * FROM solicitacoes WHERE loja_id = $1 ORDER BY criado_em", [lojaId]),
      tx.query("SELECT * FROM mensagens WHERE loja_id = $1 ORDER BY criado_em", [lojaId]),
      tx.query("SELECT motoboy_id, dia FROM diarias_lancadas WHERE loja_id = $1", [lojaId]),
    ]);
  return {
    loja: {
      id: loja.id,
      nome: loja.nome,
      aberta: loja.aberta,
      lat: loja.lat,
      lng: loja.lng,
      ifoodMerchantId: loja.ifood_merchant_id ?? undefined,
      ativa: loja.ativa !== false,
      desativadaEm: loja.desativada_em ?? undefined,
      desativadaPor: loja.desativada_por ?? undefined,
      criadaEm: loja.criada_em ?? undefined,
    },
    usuarios: usuarios.rows.map((u) => ({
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
    })),
    motoboys: motoboys.rows.map((m) => ({
      id: m.id,
      nome: m.nome,
      telefone: m.telefone,
      placa: m.placa,
      cpf: decifrar(m.cpf_cifrado),
      ativoHoje: m.ativo_hoje,
      status: m.status,
      ordemFila: m.ordem_fila,
      diaria: m.diaria,
      diariaAlteradaEm: m.diaria_alterada_em ?? undefined,
      diariaAlteradaPor: m.diaria_alterada_por ?? undefined,
      desativado: m.desativado === true,
      desativadoEm: m.desativado_em ?? undefined,
      desativadoPor: m.desativado_por ?? undefined,
      localizacao: json(m.localizacao) as Banco["motoboys"][number]["localizacao"],
    })),
    pedidos: pedidos.rows.map((p) => ({
      id: p.id,
      codigo: p.codigo,
      localizador: decifrar(p.localizador_cifrado),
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
        ? decifrar(p.codigo_cliente_cifrado)
        : undefined,
      distanciaConfirmacaoM: p.distancia_confirmacao_m ?? undefined,
      tentativasCodigo: p.tentativas_codigo,
      valorRecebido: p.valor_recebido ?? undefined,
      codigoDevolucao: p.codigo_devolucao_cifrado
        ? decifrar(p.codigo_devolucao_cifrado)
        : undefined,
      pagamentoRotaCancelada: json(p.pagamento_rota_cancelada) as Banco["pedidos"][number]["pagamentoRotaCancelada"],
      cancelamentoIfood: json(p.cancelamento_ifood) as Banco["pedidos"][number]["cancelamentoIfood"],
      localizacaoErrada: json(p.localizacao_errada) as Banco["pedidos"][number]["localizacaoErrada"],
    })),
    tabelas: tabelas.rows.map((t) => ({
      versao: t.versao,
      criadaEm: t.criada_em,
      faixas: json(t.faixas) as Banco["tabelas"][number]["faixas"],
      regioes: json(t.regioes) as Banco["tabelas"][number]["regioes"],
    })),
    lancamentos: lancamentos.rows.map((l) => ({
      id: l.id,
      motoboyId: l.motoboy_id,
      tipo: l.tipo,
      valor: l.valor,
      descricao: l.descricao,
      pedidoCodigo: l.pedido_codigo ?? undefined,
      criadoEm: l.criado_em,
      autor: l.autor,
    })),
    solicitacoes: solicitacoes.rows.map((s) => ({
      id: s.id,
      motoboyId: s.motoboy_id,
      tipo: s.tipo,
      valor: s.valor,
      status: s.status,
      criadoEm: s.criado_em,
      resolvidoEm: s.resolvido_em ?? undefined,
    })),
    mensagens: mensagens.rows.map((m) => ({
      id: m.id,
      motoboyId: m.motoboy_id,
      de: m.de,
      autorNome: m.autor_nome,
      texto: m.texto,
      criadoEm: m.criado_em,
    })),
    diariasLancadas: diarias.rows.map((d) => `${d.motoboy_id}:${d.dia}`),
  };
}

// Grava o estado da loja de volta, sempre filtrando por loja_id. Usuários são
// upsert (nunca apagados aqui, para não derrubar sessões); as coleções de
// negócio são regravadas dentro da transação — atômico com a operação.
export async function salvarLoja(tx: Consultavel, b: Banco): Promise<void> {
  const lojaId = b.loja.id;
  await tx.query(
    `INSERT INTO lojas (id, nome, aberta, lat, lng, ifood_merchant_id, criada_em)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO UPDATE SET nome=$2, aberta=$3, lat=$4, lng=$5, ifood_merchant_id=$6`,
    [lojaId, b.loja.nome, b.loja.aberta, b.loja.lat, b.loja.lng, b.loja.ifoodMerchantId ?? null, agora()],
  );
  for (const u of b.usuarios) {
    await tx.query(
      `INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil, motoboy_id, criado_em,
                             ativo, desativado_em, desativado_por, senha_temporaria)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET nome=$3, senha_hash=$5, perfil=$6, motoboy_id=$7,
         ativo=$9, desativado_em=$10, desativado_por=$11, senha_temporaria=$12`,
      [
        u.id, lojaId, u.nome, u.login, u.senhaHash, u.perfil, u.motoboyId ?? null, agora(),
        u.ativo !== false, u.desativadoEm ?? null, u.desativadoPor ?? null,
        u.senhaTemporaria === true,
      ],
    );
  }
  const regravar = async (tabela: string) =>
    tx.query(`DELETE FROM ${tabela} WHERE loja_id = $1`, [lojaId]);
  await regravar("motoboys");
  for (const m of b.motoboys) {
    await tx.query(
      `INSERT INTO motoboys (id, loja_id, nome, telefone, placa, cpf_cifrado, ativo_hoje, status,
        ordem_fila, diaria, diaria_alterada_em, diaria_alterada_por, localizacao,
        desativado, desativado_em, desativado_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        m.id, lojaId, m.nome, m.telefone, m.placa, cifrar(m.cpf), m.ativoHoje, m.status,
        m.ordemFila, m.diaria, m.diariaAlteradaEm ?? null, m.diariaAlteradaPor ?? null,
        m.localizacao ? JSON.stringify(m.localizacao) : null,
        m.desativado === true, m.desativadoEm ?? null, m.desativadoPor ?? null,
      ],
    );
  }
  await regravar("pedidos");
  for (const p of b.pedidos) {
    await tx.query(
      `INSERT INTO pedidos (id, loja_id, codigo, localizador_cifrado, ifood_order_id, cliente,
        itens_resumo, endereco, bairro, lat, lng, pagamento, troco_para, valor_pedido, tem_bebida,
        bebida_sugerida, observacao_cliente, observacao_loja, observacao_loja_autor, observacao_loja_em,
        status, motoboy_id, ordem_entrega, valor_rota, tabela_versao, criado_em, despachado_em,
        entregue_em, codigo_cliente_cifrado, distancia_confirmacao_m, tentativas_codigo,
        valor_recebido, codigo_devolucao_cifrado, pagamento_rota_cancelada, localizacao_errada,
        cancelamento_ifood)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,
               $24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36)`,
      [
        p.id, lojaId, p.codigo, cifrar(p.localizador), p.ifoodOrderId ?? null, p.cliente,
        p.itensResumo, p.endereco, p.bairro, p.lat, p.lng, p.pagamento, p.trocoPara ?? null,
        p.valorPedido, p.temBebida, p.bebidaSugerida, p.observacaoCliente, p.observacaoLoja,
        p.observacaoLojaAutor ?? null, p.observacaoLojaEm ?? null, p.status, p.motoboyId ?? null,
        p.ordemEntrega ?? null, p.valorRota ?? null, p.tabelaVersao ?? null, p.criadoEm,
        p.despachadoEm ?? null, p.entregueEm ?? null,
        p.codigoClienteDigitado ? cifrar(p.codigoClienteDigitado) : null,
        p.distanciaConfirmacaoM ?? null, p.tentativasCodigo, p.valorRecebido ?? null,
        p.codigoDevolucao ? cifrar(p.codigoDevolucao) : null,
        p.pagamentoRotaCancelada ? JSON.stringify(p.pagamentoRotaCancelada) : null,
        p.localizacaoErrada ? JSON.stringify(p.localizacaoErrada) : null,
        p.cancelamentoIfood ? JSON.stringify(p.cancelamentoIfood) : null,
      ],
    );
  }
  await regravar("tabelas_valores");
  for (const t of b.tabelas) {
    await tx.query(
      "INSERT INTO tabelas_valores (id, loja_id, versao, criada_em, faixas, regioes) VALUES ($1,$2,$3,$4,$5,$6)",
      [novoId(), lojaId, t.versao, t.criadaEm, JSON.stringify(t.faixas), JSON.stringify(t.regioes)],
    );
  }
  await regravar("lancamentos");
  for (const l of b.lancamentos) {
    await tx.query(
      `INSERT INTO lancamentos (id, loja_id, motoboy_id, tipo, valor, descricao, pedido_codigo, criado_em, autor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [l.id, lojaId, l.motoboyId, l.tipo, l.valor, l.descricao, l.pedidoCodigo ?? null, l.criadoEm, l.autor],
    );
  }
  await regravar("solicitacoes");
  for (const s of b.solicitacoes) {
    await tx.query(
      `INSERT INTO solicitacoes (id, loja_id, motoboy_id, tipo, valor, status, criado_em, resolvido_em)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [s.id, lojaId, s.motoboyId, s.tipo, s.valor, s.status, s.criadoEm, s.resolvidoEm ?? null],
    );
  }
  await regravar("mensagens");
  for (const m of b.mensagens) {
    await tx.query(
      `INSERT INTO mensagens (id, loja_id, motoboy_id, de, autor_nome, texto, criado_em)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [m.id, lojaId, m.motoboyId, m.de, m.autorNome, m.texto, m.criadoEm],
    );
  }
  await regravar("diarias_lancadas");
  for (const chave of b.diariasLancadas) {
    const [motoboyId, dia] = chave.split(":");
    await tx.query(
      "INSERT INTO diarias_lancadas (loja_id, motoboy_id, dia) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [lojaId, motoboyId, dia],
    );
  }
}

// Executa uma operação no estado da loja com trava + transação: duas
// requisições simultâneas da mesma loja não se atropelam (despacho,
// confirmação e faturamento ficam consistentes).
export async function comLoja<T>(
  pool: PoolMinimo,
  lojaId: string,
  fn: (b: Banco, tx: Consultavel) => Promise<T> | T,
  { gravar = true }: { gravar?: boolean } = {},
): Promise<T> {
  return emTransacao(pool, async (tx) => {
    await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [lojaId]);
    const b = await carregarLoja(tx, lojaId);
    if (!b) throw new Error("Loja não encontrada");
    const resultado = await fn(b, tx);
    if (gravar) await salvarLoja(tx, b);
    return resultado;
  });
}

// Diária de quem está ativo hoje, 1x por dia (mesma regra do protótipo).
export function garantirDiarias(b: Banco): boolean {
  const dia = hoje();
  let mudou = false;
  for (const m of b.motoboys) {
    const chave = `${m.id}:${dia}`;
    if (m.ativoHoje && !m.desativado && !b.diariasLancadas.includes(chave)) {
      b.diariasLancadas.push(chave);
      b.lancamentos.push({
        id: novoId(),
        motoboyId: m.id,
        tipo: "diaria",
        valor: m.diaria,
        descricao: `Diária ${dia}`,
        criadoEm: agora(),
        autor: "sistema",
      });
      mudou = true;
    }
  }
  return mudou;
}

// ------------------------------------------------------- usuários/sessões
export async function buscarUsuarioPorLogin(
  pool: Consultavel,
  login: string,
): Promise<Usuario | null> {
  const { rows } = await pool.query("SELECT * FROM usuarios WHERE login = $1", [login]);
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
  };
}

// Loja do usuário está ativa na plataforma? (loja desativada = ninguém entra)
export async function lojaEstaAtiva(pool: Consultavel, lojaId: string): Promise<boolean> {
  const { rows } = await pool.query("SELECT ativa FROM lojas WHERE id = $1", [lojaId]);
  return rows.length > 0 && rows[0].ativa !== false;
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
): Promise<{ id: string; ativa: boolean } | null> {
  const { rows } = await pool.query(
    "SELECT id, ativa FROM lojas WHERE ifood_merchant_id = $1",
    [merchantId],
  );
  return rows[0] ? { id: rows[0].id, ativa: rows[0].ativa !== false } : null;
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
    "SELECT status, conectado_em FROM ifood_conexoes WHERE loja_id = $1",
    [lojaId],
  );
  const r = rows[0];
  if (!r) return { conectado: false, precisaReconectar: false, conectadoEm: null };
  return {
    conectado: r.status !== "falha",
    precisaReconectar: r.status === "falha",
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

// Loja dona de um pedido já ingerido (webhook sem merchantId, por exemplo).
export async function buscarLojaPorPedidoIfood(
  pool: Consultavel,
  ifoodOrderId: string,
): Promise<{ id: string; ativa: boolean; merchantId: string | null } | null> {
  const { rows } = await pool.query(
    `SELECT l.id, l.ativa, l.ifood_merchant_id
       FROM pedidos p JOIN lojas l ON l.id = p.loja_id
      WHERE p.ifood_order_id = $1
      LIMIT 1`,
    [ifoodOrderId],
  );
  const r = rows[0];
  return r
    ? { id: r.id, ativa: r.ativa !== false, merchantId: r.ifood_merchant_id ?? null }
    : null;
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

function mapearErroIntegracao(r: any): ErroIntegracaoIfood {
  let contexto: Record<string, string | number | boolean> = {};
  try {
    const bruto = typeof r.contexto === "string" ? JSON.parse(r.contexto) : r.contexto;
    if (bruto && typeof bruto === "object" && !Array.isArray(bruto)) contexto = bruto;
  } catch { /* contexto ilegível vira {} */ }
  return {
    id: r.id,
    lojaId: r.loja_id ?? null,
    criadoEm: r.criado_em,
    atualizadoEm: r.atualizado_em,
    operacao: r.operacao,
    endpoint: r.endpoint ?? null,
    metodo: r.metodo ?? null,
    statusHttp: r.status_http === null || r.status_http === undefined ? null : Number(r.status_http),
    codigoErro: r.codigo_erro ?? null,
    mensagemIfood: r.mensagem_ifood ?? null,
    mensagemSimples: r.mensagem_simples,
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
  // Janela curta em que o token anterior ainda é aceito: cobre requisições
  // simultâneas (polling + ação) e resposta de rotação perdida. Depois
  // dela, apresentar o token antigo = reuso suspeito e a família inteira
  // da sessão é revogada na hora.
  gracaTokenAnteriorMs: 60_000,
  // ultimo_uso/expira só são regravados a cada 5 min (polling é de 8s).
  atualizarUsoMs: 5 * 60_000,
} as const;

export interface OpcoesNovaSessao {
  manterConectado?: boolean;
  aparelhoId?: string; // identificador estável do aparelho (guardado com hash)
  aparelhoNome?: string; // ex.: "APK do motoboy", "Painel da loja"
}

export interface SessaoCriada {
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
}

export interface SessaoAutenticada {
  usuario: Usuario;
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
  ultimoUsoEm: string;
  autenticadoEm: string; // último login com senha nesta sessão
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
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO sessoes (token_hash, usuario_id, loja_id, criada_em, expira_em, ultimo_uso_em,
       id, familia_id, manter_conectado, token_emitido_em, autenticado_em,
       aparelho_id_hash, aparelho_nome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      hashToken(token), usuario.id, usuario.lojaId, iso(agoraMs), expiraEm, iso(agoraMs),
      sessaoId, sessaoId, manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

interface LinhaSessao {
  sessao_id: string;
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
  usuario_id: string;
  loja_id: string;
  nome: string;
  login: string;
  senha_hash: string;
  perfil: Usuario["perfil"];
  motoboy_id: string | null;
  ativo: boolean;
  desativado_em: string | null;
  desativado_por: string | null;
  senha_temporaria: boolean;
  loja_ativa: boolean;
}

const usuarioDaLinha = (r: LinhaSessao): Usuario => ({
  id: r.usuario_id,
  lojaId: r.loja_id,
  nome: r.nome,
  login: r.login,
  senhaHash: r.senha_hash,
  perfil: r.perfil,
  motoboyId: r.motoboy_id ?? undefined,
  ativo: r.ativo !== false,
  desativadoEm: r.desativado_em ?? undefined,
  desativadoPor: r.desativado_por ?? undefined,
  senhaTemporaria: r.senha_temporaria === true,
});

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
  return emTransacao(pool, async (tx) => {
    const { rows } = await tx.query(
      `SELECT s.id AS sessao_id, s.familia_id, s.manter_conectado, s.expira_em,
              s.ultimo_uso_em, s.token_emitido_em, s.autenticado_em, s.revogada_em,
              s.token_hash, s.token_anterior_hash, s.anterior_valido_ate,
              s.token_anterior2_hash, s.anterior2_valido_ate,
              u.id AS usuario_id, u.loja_id, u.nome, u.login, u.senha_hash,
              u.perfil, u.motoboy_id, u.ativo, u.desativado_em, u.desativado_por,
              u.senha_temporaria, l.ativa AS loja_ativa
         FROM sessoes s JOIN usuarios u ON u.id = s.usuario_id
         JOIN lojas l ON l.id = s.loja_id
        WHERE s.token_hash = $1 OR s.token_anterior_hash = $1 OR s.token_anterior2_hash = $1
        FOR UPDATE`,
      [hash],
    );
    const r = rows[0] as LinhaSessao | undefined;
    if (!r || r.revogada_em) return null;

    const revogar = async (motivo: string) => {
      await tx.query(
        "UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3 WHERE id = $1 AND revogada_em IS NULL",
        [r.sessao_id, iso(agoraMs), motivo],
      );
    };

    if (r.ativo === false) {
      await revogar("usuario_desativado");
      return null;
    }
    if (r.loja_ativa === false) {
      // Loja desativada pela plataforma: sessão morre na hora.
      await revogar("loja_desativada");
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
    if (!ehAtual && !gracaAte) {
      // Token invalidado de propósito (troca de senha): só recusa, sem
      // derrubar a sessão nova de quem acabou de provar a senha.
      return null;
    }
    if (!ehAtual && Date.parse(gracaAte!) <= agoraMs) {
      // Token antigo reutilizado fora da janela de graça: possível roubo.
      // Derruba a família inteira — nem o token atual continua valendo.
      await revogar("reuso_token_anterior");
      await auditar(tx, r.loja_id, r.usuario_id, "sessao.reuso_token", {
        familiaId: r.familia_id,
      });
      return null;
    }

    const manterConectado = r.manter_conectado !== false;
    const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
    const emitidoMs = Date.parse(r.token_emitido_em || r.ultimo_uso_em);
    const deveRotacionar =
      opcoes.forcarRotacaoSemGraca === true ||
      !ehAtual || // cliente ficou com token anterior: entrega um novo
      agoraMs - emitidoMs >= POLITICA_SESSAO.rotacaoTokenMs;

    let novoToken: string | undefined;
    if (deveRotacionar) {
      novoToken = novoTokenSessao();
      // Troca de senha: graça nula = token antigo morre na hora (recusado,
      // sem derrubar a sessão nova). Rotação normal: graça de 60s.
      const graca = opcoes.forcarRotacaoSemGraca
        ? null
        : iso(agoraMs + POLITICA_SESSAO.gracaTokenAnteriorMs);
      const gracaAnterior2 = opcoes.forcarRotacaoSemGraca
        ? null
        : r.anterior_valido_ate;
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
        [r.sessao_id, graca, hashToken(novoToken), iso(agoraMs), expiraEm, gracaAnterior2],
      );
    } else if (agoraMs - Date.parse(r.ultimo_uso_em) >= POLITICA_SESSAO.atualizarUsoMs) {
      // Sliding expiration: usar empurra a expiração para frente.
      await tx.query(
        "UPDATE sessoes SET ultimo_uso_em = $2, expira_em = $3 WHERE id = $1",
        [r.sessao_id, iso(agoraMs), expiraEm],
      );
    }

    return {
      usuario: usuarioDaLinha(r),
      sessaoId: r.sessao_id,
      familiaId: r.familia_id,
      manterConectado,
      expiraEm,
      ultimoUsoEm: iso(agoraMs),
      autenticadoEm: r.autenticado_em,
      novoToken,
    };
  });
}

export async function usuarioDaSessao(
  pool: PoolMinimo,
  token: string,
): Promise<Usuario | null> {
  return (await autenticarSessao(pool, token))?.usuario ?? null;
}

// Revogação é imediata e registrada (a linha fica para auditoria/reuso;
// o expurgo apaga depois do prazo de retenção).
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
          WHERE usuario_id = $1 AND familia_id <> $2 AND revogada_em IS NULL
          RETURNING id`,
        [usuarioId, opcoes.excetoFamiliaId, agora(), opcoes.motivo ?? "revogada"],
      )
    : await pool.query(
        `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
          WHERE usuario_id = $1 AND revogada_em IS NULL
          RETURNING id`,
        [usuarioId, agora(), opcoes.motivo ?? "revogada"],
      );
  return rows.length;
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

export const apagarSessao = (pool: Consultavel, token: string) =>
  revogarSessaoPorToken(pool, token, "logout");

export async function apagarSessoesDoUsuario(
  pool: Consultavel,
  usuarioId: string,
  excetoToken?: string,
): Promise<number> {
  if (!excetoToken) return revogarSessoesDoUsuario(pool, usuarioId);
  const hash = hashToken(excetoToken);
  const { rows } = await pool.query(
    `SELECT familia_id FROM sessoes
      WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1`,
    [hash],
  );
  return revogarSessoesDoUsuario(pool, usuarioId, {
    excetoFamiliaId: rows[0]?.familia_id,
  });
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
  return Boolean(ate && ate > agora());
}

export async function registrarFalhaLogin(
  pool: Consultavel,
  login: string,
  ip: string,
): Promise<void> {
  const { rows } = await pool.query(
    "SELECT tentativas FROM login_falhas WHERE login = $1 AND ip = $2",
    [login, ip],
  );
  const tentativas = (rows[0]?.tentativas ?? 0) + 1;
  const bloqueadoAte =
    tentativas >= MAX_FALHAS ? new Date(Date.now() + BLOQUEIO_MS).toISOString() : null;
  await pool.query(
    `INSERT INTO login_falhas (login, ip, tentativas, bloqueado_ate, atualizado_em)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (login, ip) DO UPDATE SET tentativas=$3, bloqueado_ate=$4, atualizado_em=$5`,
    [login, ip, tentativas, bloqueadoAte, agora()],
  );
}

export const limparFalhasLogin = (pool: Consultavel, login: string, ip: string) =>
  pool.query("DELETE FROM login_falhas WHERE login = $1 AND ip = $2", [login, ip]);

// ------------------------------------------------------------- auditoria
// Trilha de ações sensíveis, SEM dados sensíveis no detalhe (nada de senha,
// token, CPF, localizador ou código do cliente).
export async function auditar(
  tx: Consultavel,
  lojaId: string | null,
  usuarioId: string | null,
  acao: string,
  detalhe: Record<string, unknown> = {},
): Promise<void> {
  await tx.query(
    "INSERT INTO auditoria (id, loja_id, usuario_id, acao, detalhe, criado_em) VALUES ($1,$2,$3,$4,$5,$6)",
    [novoId(), lojaId, usuarioId, acao, JSON.stringify(detalhe), agora()],
  );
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
    senhaHash: hashSenha(dados.senhaAdmin),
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
    mensagens: [],
    diariasLancadas: [],
  };
  await emTransacao(pool, async (tx) => {
    await salvarLoja(tx, estado);
    await auditar(tx, lojaId, admin.id, "loja.criada", { nomeLoja: dados.nomeLoja });
  });
  return { lojaId, admin };
}

// Seed demo: só com SEED_DEMO=1 e se a loja demo ainda não existir.
export async function semearDemoSePedido(pool: PoolMinimo): Promise<boolean> {
  if (process.env.SEED_DEMO !== "1") return false;
  const { rows } = await pool.query("SELECT id FROM lojas WHERE id = $1", [LOJA_DEMO_ID]);
  if (rows.length > 0) return false;
  await emTransacao(pool, async (tx) => {
    await salvarLoja(tx, bancoSeed());
    await auditar(tx, LOJA_DEMO_ID, null, "loja.seed_demo", {});
  });
  return true;
}

// ------------------------------------------- retenção/exclusão (LGPD)
// Pedidos encerrados há mais de N dias: anonimiza dados do cliente.
// Mensagens antigas e sessões expiradas: apaga. Roda na subida, 1x/dia e
// sob demanda pelo administrador.
export async function expurgarDadosAntigos(
  pool: Consultavel,
  diasPedidos = 90,
  diasMensagens = 180,
): Promise<{ pedidosAnonimizados: number; mensagensApagadas: number }> {
  const cortePedidos = new Date(Date.now() - diasPedidos * 24 * 3600_000).toISOString();
  const corteMensagens = new Date(Date.now() - diasMensagens * 24 * 3600_000).toISOString();
  const anon = await pool.query(
    `UPDATE pedidos SET cliente = '(removido)', endereco = '', observacao_cliente = '',
       observacao_loja = '', codigo_cliente_cifrado = NULL, localizador_cifrado = '',
       anonimizado_em = $2
     WHERE status IN ('entregue','cancelado','devolvido') AND criado_em < $1
       AND anonimizado_em IS NULL RETURNING id`,
    [cortePedidos, agora()],
  );
  const msgs = await pool.query("DELETE FROM mensagens WHERE criado_em < $1 RETURNING id", [
    corteMensagens,
  ]);
  // Sessões expiradas saem; revogadas ficam 30 dias para auditoria/reuso.
  await pool.query("DELETE FROM sessoes WHERE expira_em < $1", [agora()]);
  const corteRevogadas = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
  await pool.query(
    "DELETE FROM sessoes WHERE revogada_em IS NOT NULL AND revogada_em < $1",
    [corteRevogadas],
  );
  await pool.query("DELETE FROM plataforma_sessoes WHERE expira_em < $1", [agora()]);
  await pool.query(
    "DELETE FROM plataforma_sessoes WHERE revogada_em IS NOT NULL AND revogada_em < $1",
    [corteRevogadas],
  );
  await pool.query("DELETE FROM login_falhas WHERE atualizado_em < $1", [corteMensagens]);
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

// Bootstrap do superadmin pelas variáveis de ambiente (Render). Regras:
//  - sem as variáveis: nada é criado e /plataforma fica indisponível;
//  - com as variáveis e nenhum admin com esse login: cria (só hash no banco);
//  - admin já existe: NÃO sobrescreve a senha (troca feita no painel vale);
//    recuperação só com PLATAFORMA_ADMIN_REDEFINIR=1 (remover depois do uso).
export async function garantirAdminPlataforma(
  pool: PoolMinimo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"criado" | "existente" | "redefinido" | "sem-variaveis"> {
  const login = (env.PLATAFORMA_ADMIN_USUARIO ?? "").trim().toLowerCase();
  const senha = env.PLATAFORMA_ADMIN_SENHA ?? "";
  if (!login || !senha) return "sem-variaveis";
  const nome = (env.PLATAFORMA_ADMIN_NOME ?? "Administrador da plataforma").trim().slice(0, 120);
  const existente = await buscarAdminPlataformaPorLogin(pool, login);
  if (existente) {
    if (env.PLATAFORMA_ADMIN_REDEFINIR !== "1") return "existente";
    await emTransacao(pool, async (tx) => {
      await tx.query("UPDATE plataforma_admins SET senha_hash = $2, nome = $3 WHERE id = $1", [
        existente.id, hashSenha(senha), nome,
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
  await emTransacao(pool, async (tx) => {
    await tx.query(
      "INSERT INTO plataforma_admins (id, nome, login, senha_hash, criado_em) VALUES ($1,$2,$3,$4,$5)",
      [id, nome, login, hashSenha(senha), agora()],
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
    const { rows } = await tx.query(
      `SELECT s.id AS sessao_id, s.familia_id, s.manter_conectado, s.expira_em,
              s.ultimo_uso_em, s.token_emitido_em, s.revogada_em, s.token_hash,
              s.token_anterior_hash, s.anterior_valido_ate,
              s.token_anterior2_hash, s.anterior2_valido_ate,
              a.id AS admin_id, a.nome, a.login, a.senha_hash
         FROM plataforma_sessoes s JOIN plataforma_admins a ON a.id = s.admin_id
        WHERE s.token_hash = $1 OR s.token_anterior_hash = $1 OR s.token_anterior2_hash = $1
        FOR UPDATE`,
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
    const deveRotacionar =
      opcoes.forcarRotacaoSemGraca === true ||
      !ehAtual ||
      agoraMs - emitidoMs >= POLITICA_SESSAO.rotacaoTokenMs;
    let novoToken: string | undefined;
    if (deveRotacionar) {
      novoToken = novoTokenSessao();
      const graca = opcoes.forcarRotacaoSemGraca
        ? null
        : iso(agoraMs + POLITICA_SESSAO.gracaTokenAnteriorMs);
      const gracaAnterior2 = opcoes.forcarRotacaoSemGraca ? null : r.anterior_valido_ate;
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
    await pool.query("SELECT loja_id, COUNT(*) AS total FROM motoboys GROUP BY loja_id")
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
    administradores: admins
      .filter((a) => a.loja_id === l.id)
      .map((a) => ({
        id: a.id, nome: a.nome, login: a.login,
        ativo: a.ativo !== false, senhaTemporaria: a.senha_temporaria === true,
      })),
  }));
}

// Ativar/desativar loja. Desativar derruba TODAS as sessões da loja na hora
// (administradores, despachantes e motoboys); dados ficam preservados.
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
    }
    await auditar(tx, lojaId, autor.id, ativa ? "plataforma.loja_reativada" : "plataforma.loja_desativada", {
      nomeLoja: rows[0].nome,
      sessoesRevogadas,
    });
    return { encontrada: true, sessoesRevogadas };
  });
}
