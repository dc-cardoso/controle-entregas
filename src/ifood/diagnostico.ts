// Log de diagnóstico da integração iFood (pedido do Daniel: "nossa
// aplicação gere um log de erros para que você possa consultar o que está
// acontecendo").
//
// Cada falha relevante vira uma linha em ifood_erros_integracao (db.ts,
// retenção de 200 por loja) com operação, endpoint, status HTTP e
// código/mensagem SANITIZADOS que o iFood devolveu. Nunca token, segredo,
// authorizationCode, verifier ou dado pessoal do cliente — a sanitização
// acontece na captura (cliente.ts) e aqui só gravamos o que já veio limpo.
//
// A mensagem simples diz a causa provável quando conhecida, para a tela de
// Configurações não mostrar só "não foi possível consultar agora".
import * as db from "../db.js";
import {
  ErroIfood,
  erroPedeItensCancelamento,
  sanitizarTextoErroIfood,
  type DiagnosticoErroIfood,
  type OperacaoIfood,
} from "./cliente.js";

const ROTULO_OPERACAO: Record<OperacaoIfood, string> = {
  autenticacao_centralizada: "autenticação do aplicativo",
  conectar_iniciar: "gerar código de vínculo",
  conectar_concluir: "concluir autorização da loja",
  refresh_token: "renovação do acesso da loja",
  listar_lojas: "listar lojas autorizadas",
  polling_eventos: "consulta de pedidos novos (polling)",
  acknowledgment: "confirmação de leitura de eventos",
  detalhes_pedido: "consulta dos detalhes do pedido",
  ready_to_pickup: "aviso de pedido pronto",
  dispatch: "aviso de despacho",
  verify_delivery_code: "confirmação de entrega",
  motivos_cancelamento: "consulta dos motivos de cancelamento",
  solicitar_cancelamento: "solicitação de cancelamento do pedido",
  webhook: "webhook",
  processar_evento: "processamento do evento",
};

export const rotuloOperacaoIfood = (operacao: string): string =>
  ROTULO_OPERACAO[operacao as OperacaoIfood] ?? operacao;

// Causa provável em linguagem simples, a partir da operação + status.
export function mensagemSimplesErroIfood(e: unknown): string {
  if (!(e instanceof ErroIfood)) {
    return "Falha interna ao processar a integração com o iFood. Nova tentativa automática.";
  }
  const rotulo = ROTULO_OPERACAO[e.operacao];
  const status = e.status;
  if (e.codigoErro === "credenciais_ausentes")
    return "Credenciais do aplicativo iFood não estão no servidor (Render → Environment).";
  if (e.codigoErro === "rede" || e.codigoErro === "timeout")
    return `Sem resposta do iFood na ${rotulo} (rede/timeout). Nova tentativa automática.`;
  if (status === 429)
    return "O iFood pediu para aguardar (limite de requisições, 429). Nova tentativa automática em instantes.";
  if (e.operacao === "refresh_token" && (status === 400 || status === 401 || status === 403))
    return `O iFood recusou a renovação do acesso da loja (${status}): a autorização venceu ou foi revogada — reconecte a loja em Configurações.`;
  if (status === 401)
    return `O iFood recusou a autenticação na ${rotulo} (401): token vencido/revogado ou credenciais do aplicativo incorretas. Se a loja já conectou, reconecte; senão confira as credenciais no Render.`;
  if (status === 403 && e.operacao === "polling_eventos")
    return "O iFood negou a consulta de pedidos (403): o token não tem permissão para o merchantId vinculado. Confira se a loja autorizou este aplicativo e se o merchantId é o dela; reconectar costuma resolver.";
  if (status === 403)
    return `O iFood negou permissão na ${rotulo} (403): confira se a loja autorizou este aplicativo e se o merchantId vinculado é o dela.`;
  if (status === 404 && e.operacao === "detalhes_pedido")
    return "Pedido ainda não disponível para consulta no iFood (404). Nova tentativa automática.";
  if (status === 404)
    return `O iFood não encontrou o recurso na ${rotulo} (404). Nova tentativa automática; se repetir, o detalhe técnico abaixo ajuda no diagnóstico.`;
  if (status !== undefined && status >= 500)
    return `O iFood está fora do ar ou instável (${status}) na ${rotulo}. Nova tentativa automática.`;
  if (e.codigoErro === "OrderExceededCancellationDeadline")
    return "O iFood recusou o cancelamento: passou do prazo permitido para cancelar este pedido pela API. Se precisar, trate pelo Gestor/suporte do iFood.";
  if (e.codigoErro === "OrderHasACancellationInProgress")
    return "Já existe um cancelamento em andamento para este pedido no iFood. Aguarde o resultado (a tela atualiza sozinha).";
  if (e.codigoErro === "OrderNotFound" || (status === 404 && e.operacao.includes("cancelamento")))
    return "O iFood não encontrou este pedido para cancelar (404). Ele pode já ter sido concluído/cancelado; atualize os pedidos e confira.";
  if (e.operacao === "solicitar_cancelamento" && erroPedeItensCancelamento(e))
    return "O iFood exige selecionar os itens do pedido para este motivo de cancelamento (400). Marque os itens no modal de cancelamento e solicite de novo.";
  if (e.operacao === "verify_delivery_code" && (status === 400 || status === 422))
    return `O iFood recusou o código de entrega informado pelo cliente (${status}): confira o código com o cliente e tente novamente. O pedido continua em rota.`;
  if (e.operacao === "verify_delivery_code" && (status === 404 || status === 409 || status === 412))
    return `O iFood não aceitou confirmar a entrega agora (${status}): o pedido pode já ter sido concluído ou não estar elegível. Atualize os pedidos e confira; se repetir, trate pelo Gestor.`;
  if (status === 400 && e.operacao === "solicitar_cancelamento")
    return `O iFood recusou a solicitação de cancelamento (400)${e.codigoErro ? ` — código ${e.codigoErro}` : ""}. Confira o motivo e os itens selecionados; se repetir, trate pelo Gestor e veja o detalhe técnico no diagnóstico.`;
  if (status === 400)
    return `O iFood recusou a requisição na ${rotulo} (400)${e.codigoErro ? ` — código ${e.codigoErro}` : ""}. Veja o detalhe técnico no diagnóstico.`;
  if (status !== undefined)
    return `O iFood respondeu HTTP ${status} na ${rotulo}. Veja o detalhe técnico no diagnóstico.`;
  return `Não foi possível concluir a ${rotulo} no iFood agora. Nova tentativa automática.`;
}

export interface ContextoRegistroErro {
  lojaId: string | null;
  tentativa?: number | null;
  contexto?: Record<string, string | number | boolean>;
}

// Registra a falha no log (banco + console estruturado sem segredos).
// Nunca lança: diagnóstico não pode derrubar a operação. O mesmo objeto de
// erro só é gravado uma vez, mesmo subindo por várias camadas.
export async function registrarErroIfood(
  pool: db.PoolMinimo,
  erro: unknown,
  { lojaId, tentativa, contexto }: ContextoRegistroErro,
): Promise<void> {
  try {
    if (erro instanceof ErroIfood && erro.registradoDiagnostico) return;
    const mensagemSimples = mensagemSimplesErroIfood(erro);
    const diag: DiagnosticoErroIfood =
      erro instanceof ErroIfood
        ? erro.diagnostico()
        : {
            operacao: "processar_evento",
            endpoint: null,
            metodo: null,
            statusHttp: null,
            codigoErro: "erro_interno",
            // Mensagem interna NÃO é gravada crua (pode conter dado do
            // cliente vindo do banco/domínio); só o tipo do erro.
            mensagemIfood: sanitizarTextoErroIfood(
              erro instanceof Error ? erro.name : "erro desconhecido",
              80,
            ),
            contexto: {},
          };
    const gravado = await db.registrarErroIntegracaoIfood(pool, {
      lojaId,
      operacao: diag.operacao,
      endpoint: diag.endpoint,
      metodo: diag.metodo,
      statusHttp: diag.statusHttp,
      codigoErro: diag.codigoErro,
      mensagemIfood: diag.mensagemIfood,
      mensagemSimples,
      contexto: { ...diag.contexto, ...(contexto ?? {}) },
      tentativa: tentativa ?? null,
    });
    if (erro instanceof ErroIfood) erro.registradoDiagnostico = true;
    console.error(
      "[iFood] erro de integração",
      JSON.stringify({
        lojaId,
        operacao: gravado.operacao,
        endpoint: gravado.endpoint,
        statusHttp: gravado.statusHttp,
        codigoErro: gravado.codigoErro,
        repeticoes: gravado.repeticoes,
      }),
    );
  } catch {
    // Diagnóstico é melhor-esforço: nunca quebra polling/operação.
  }
}

// Registro manual (webhook com assinatura inválida, teste de conexão etc.),
// onde não há um ErroIfood vindo da API.
export async function registrarErroManualIfood(
  pool: db.PoolMinimo,
  dados: {
    lojaId: string | null;
    operacao: OperacaoIfood;
    endpoint?: string | null;
    metodo?: string | null;
    statusHttp?: number | null;
    codigoErro?: string | null;
    mensagemIfood?: string | null;
    mensagemSimples: string;
    contexto?: Record<string, string | number | boolean>;
    tentativa?: number | null;
  },
): Promise<void> {
  try {
    await db.registrarErroIntegracaoIfood(pool, {
      ...dados,
      mensagemIfood: sanitizarTextoErroIfood(dados.mensagemIfood),
      codigoErro: sanitizarTextoErroIfood(dados.codigoErro, 120),
    });
  } catch {
    // melhor-esforço, como acima
  }
}
