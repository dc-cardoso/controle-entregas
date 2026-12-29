// Repositório lojas — refatoração etapa 11. Consultas movidas do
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
import { emTransacao, tabelaPadrao, type Consultavel, type PoolMinimo } from "./nucleo.js";
import { salvarLoja } from "./estado-loja.js";
import { auditar } from "./login-auditoria.js";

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
