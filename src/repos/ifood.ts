// Repositório ifood — refatoração etapa 11. Consultas movidas do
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
import type { Consultavel } from "./nucleo.js";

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
