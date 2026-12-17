// Camada de integração com a API oficial do iFood — ISOLADA do resto do sistema.
//
// Estado: implementada contra a documentação oficial (developer.ifood.com.br),
// mas DESLIGADA por padrão. Só liga quando IFOOD_CLIENT_ID e
// IFOOD_CLIENT_SECRET estiverem no ambiente (.env, nunca no código/git).
// Daniel passa as credenciais do sandbox pelo cofre seguro — nunca pelo chat.
//
// Dois modos de autenticação coexistem:
//  - Centralizado: OAuth client_credentials (credencial do aplicativo).
//    Serve para operação própria e para o teste rápido de conexão.
//  - Distribuído (modelo de produção multi-loja): cada loja autoriza o
//    aplicativo no Portal do Parceiro (userCode -> authorizationCode) e o
//    sistema guarda o refresh token DAQUELA loja (cifrado no banco, ver
//    src/ifood/conexao.ts). As chamadas da loja usam o token dela.
//
// Módulos usados (categoria Logística): Autenticação, Ordem, Eventos, Comerciante.
// A confirmação do pedido no iFood continua como a loja já faz hoje; aqui só
// cuidamos de logística: eventos, detalhes, pronto, despacho e confirmação
// de entrega (verifyDeliveryCode com o código que o cliente informa
// ao motoboy — quem valida é o iFood; o localizador nunca é esse código).

const BASE = "https://merchant-api.ifood.com.br";

export const ifoodLigado = (): boolean =>
  Boolean(process.env.IFOOD_CLIENT_ID && process.env.IFOOD_CLIENT_SECRET);

// Status para a página de Configurações: só presença/ausência, NUNCA valores.
export const statusIntegracaoIfood = () => ({
  ligado: ifoodLigado(),
  credenciaisPresentes: ifoodLigado(),
  webhookConfigurado: Boolean(process.env.IFOOD_WEBHOOK_SECRET),
});

let tokenCache: {
  valor: string;
  expiraEm: number;
  clientId: string;
  clientSecret: string;
} | null = null;

export type OperacaoIfood =
  | "autenticacao_centralizada"
  | "conectar_iniciar"
  | "conectar_concluir"
  | "refresh_token"
  | "listar_lojas"
  | "polling_eventos"
  | "acknowledgment"
  | "detalhes_pedido"
  | "ready_to_pickup"
  | "dispatch"
  | "verify_delivery_code"
  | "logistica_detalhes"
  | "logistica_assign_driver"
  | "logistica_going_to_origin"
  | "logistica_arrived_at_origin"
  | "logistica_dispatch"
  | "logistica_arrived_at_destination"
  | "webhook"
  | "processar_evento";

// Detalhe técnico SANITIZADO de uma falha (diagnóstico): operação, endpoint,
// status e código/mensagem que o iFood devolveu — nunca token, segredo,
// código de autorização, verifier ou dado pessoal do cliente.
export interface DiagnosticoErroIfood {
  operacao: OperacaoIfood;
  endpoint: string | null;
  metodo: string | null;
  statusHttp: number | null;
  codigoErro: string | null;
  mensagemIfood: string | null;
  contexto: Record<string, string | number | boolean>;
}

// Remove qualquer coisa que pareça segredo/token/dado pessoal de um texto
// vindo da API antes de guardar ou mostrar. Defesa em profundidade: mesmo
// que o iFood ecoe um valor sensível na mensagem de erro, ele não vaza.
export function sanitizarTextoErroIfood(texto: unknown, max = 300): string | null {
  if (typeof texto !== "string" && typeof texto !== "number") return null;
  let t = String(texto).replace(/\s+/g, " ").trim();
  if (!t) return null;
  t = t
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [removido]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[token removido]")
    .replace(
      /(client_?secret|client_?id|access_?token|refresh_?token|authorization_?code(_?verifier)?|verifier|senha|password|secret|token)\s*[:=]\s*[^\s,;\"']+/gi,
      "$1=[removido]",
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[e-mail removido]")
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[cpf removido]")
    .replace(/\b\d{11,14}\b/g, "[numero removido]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[valor removido]");
  return t.slice(0, max);
}

function extrairDetalheErroIfood(corpoTexto: string): {
  codigoErro: string | null;
  mensagemIfood: string | null;
  contexto: Record<string, string | number | boolean>;
} {
  const contexto: Record<string, string | number | boolean> = {};
  let dados: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(corpoTexto) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      dados = parsed as Record<string, unknown>;
  } catch { /* corpo não-JSON: usa o texto sanitizado abaixo */ }
  if (!dados) {
    return { codigoErro: null, mensagemIfood: sanitizarTextoErroIfood(corpoTexto), contexto };
  }
  // Só campos conhecidos de erro; o resto do corpo é descartado inteiro
  // (pode conter dado do cliente/endereço em erros de detalhes do pedido).
  const primeiroTexto = (campos: string[]): string | null => {
    for (const campo of campos) {
      const v = dados[campo];
      if (typeof v === "string" && v.trim()) return sanitizarTextoErroIfood(v, 120);
      if (typeof v === "number") return String(v);
    }
    return null;
  };
  const codigoErro = primeiroTexto(["code", "errorCode", "error_code", "error", "status"]);
  const mensagemIfood = sanitizarTextoErroIfood(
    ["message", "error_description", "errorDescription", "description", "title", "detail"]
      .map((c) => (typeof dados[c] === "string" ? dados[c] : ""))
      .find((v) => v.trim()) ?? "",
  );
  const naoAutorizados = dados.unauthorizedMerchants;
  if (Array.isArray(naoAutorizados))
    contexto.merchantsNaoAutorizados = naoAutorizados.length;
  return { codigoErro, mensagemIfood, contexto };
}

// Erro tipado para explicar o problema sem vazar detalhes internos nem
// valores de credenciais/token. Carrega o diagnóstico sanitizado para o
// log de erros da integração (src/ifood/diagnostico.ts).
export class ErroIfood extends Error {
  operacao: OperacaoIfood;
  endpoint: string | null;
  metodo: string | null;
  codigoErro: string | null;
  mensagemIfood: string | null;
  contexto: Record<string, string | number | boolean>;
  // Evita gravar o mesmo erro duas vezes quando ele sobe por várias camadas
  // (ex.: refresh -> polling). Quem registra marca aqui.
  registradoDiagnostico = false;
  constructor(
    readonly etapa: "autenticacao" | "api",
    readonly status?: number,
    readonly retryAfterMs?: number,
    diagnostico: Partial<DiagnosticoErroIfood> = {},
  ) {
    super(`iFood ${etapa}${status ? ` HTTP ${status}` : ""}`);
    this.operacao = diagnostico.operacao ??
      (etapa === "autenticacao" ? "autenticacao_centralizada" : "polling_eventos");
    this.endpoint = diagnostico.endpoint ?? null;
    this.metodo = diagnostico.metodo ?? null;
    this.codigoErro = diagnostico.codigoErro ?? null;
    this.mensagemIfood = diagnostico.mensagemIfood ?? null;
    this.contexto = diagnostico.contexto ?? {};
  }
  diagnostico(): DiagnosticoErroIfood {
    return {
      operacao: this.operacao,
      endpoint: this.endpoint,
      metodo: this.metodo,
      statusHttp: this.status ?? null,
      codigoErro: this.codigoErro,
      mensagemIfood: this.mensagemIfood,
      contexto: this.contexto,
    };
  }
}

function retryAfterMs(resp: Response): number | undefined {
  const bruto = resp.headers.get("retry-after");
  if (!bruto) return undefined;
  const segundos = Number(bruto);
  if (Number.isFinite(segundos) && segundos >= 0) return segundos * 1000;
  const quando = Date.parse(bruto);
  return Number.isFinite(quando) ? Math.max(0, quando - Date.now()) : undefined;
}

export interface TokensIfood {
  accessToken: string;
  // A documentação oficial diz que a resposta traz um refresh token, mas a
  // tabela de campos dela não lista o nome do campo. Aceitamos refreshToken
  // (nome usado no parâmetro de renovação) e refresh_token como reserva —
  // confirmar com credenciais reais no sandbox (docs/ifood-sandbox.md).
  refreshToken?: string;
  expiresIn: number; // segundos (documentação: 21600 = 6h)
}

function credenciais(): { clientId: string; clientSecret: string } {
  if (!ifoodLigado())
    throw new ErroIfood("autenticacao", undefined, undefined, {
      codigoErro: "credenciais_ausentes",
      mensagemIfood: "IFOOD_CLIENT_ID/IFOOD_CLIENT_SECRET não estão no servidor.",
    });
  return {
    clientId: process.env.IFOOD_CLIENT_ID!,
    clientSecret: process.env.IFOOD_CLIENT_SECRET!,
  };
}

async function postFormulario(
  caminho: string,
  campos: Record<string, string>,
  operacao: OperacaoIfood,
): Promise<unknown> {
  let resp: Response;
  try {
    resp = await fetch(`${BASE}${caminho}`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(campos),
    });
  } catch (e) {
    throw new ErroIfood("autenticacao", undefined, undefined, {
      operacao, endpoint: caminho, metodo: "POST",
      codigoErro: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "rede",
      mensagemIfood: "Sem resposta do iFood (rede/timeout).",
    });
  }
  if (!resp.ok) {
    const detalhe = extrairDetalheErroIfood(await resp.text().catch(() => ""));
    throw new ErroIfood("autenticacao", resp.status, retryAfterMs(resp), {
      operacao, endpoint: caminho, metodo: "POST", ...detalhe,
    });
  }
  return resp.json().catch(() => null);
}

function interpretarTokens(dados: unknown, operacao: OperacaoIfood): TokensIfood {
  const d = (dados ?? {}) as Record<string, unknown>;
  const accessToken = typeof d.accessToken === "string" ? d.accessToken : "";
  if (!accessToken)
    throw new ErroIfood("autenticacao", undefined, undefined, {
      operacao,
      endpoint: "/authentication/v1.0/oauth/token",
      metodo: "POST",
      codigoErro: "resposta_sem_access_token",
      mensagemIfood: "O iFood respondeu sem accessToken.",
    });
  const refresh =
    typeof d.refreshToken === "string" && d.refreshToken
      ? d.refreshToken
      : typeof d.refresh_token === "string" && d.refresh_token
        ? d.refresh_token
        : undefined;
  return {
    accessToken,
    refreshToken: refresh,
    expiresIn: typeof d.expiresIn === "number" && d.expiresIn > 0 ? Math.min(d.expiresIn, 86_400) : 3600,
  };
}

// OAuth 2.0 client_credentials (aplicativo Centralizado). Renova antes de
// vencer (boa prática oficial).
let tokenRenovando: Promise<string> | null = null;

export async function obterToken(): Promise<string> {
  const { clientId, clientSecret } = credenciais();
  if (
    tokenCache &&
    tokenCache.clientId === clientId &&
    tokenCache.clientSecret === clientSecret &&
    tokenCache.expiraEm > Date.now() + 5 * 60_000
  ) return tokenCache.valor;
  // Chamadas simultâneas (polling + despacho + pronto) compartilham UMA
  // renovação em vez de disparar várias autenticações em paralelo.
  tokenRenovando ??= (async () => {
    const tokens = interpretarTokens(
      await postFormulario("/authentication/v1.0/oauth/token", {
        grantType: "client_credentials",
        clientId,
        clientSecret,
      }, "autenticacao_centralizada"),
      "autenticacao_centralizada",
    );
    tokenCache = {
      valor: tokens.accessToken,
      expiraEm: Date.now() + tokens.expiresIn * 1000,
      clientId,
      clientSecret,
    };
    return tokens.accessToken;
  })().finally(() => {
    tokenRenovando = null;
  });
  return tokenRenovando;
}

// ------------------------------------------------ aplicativo Distribuído
// Fluxo oficial (developer.ifood.com.br, "Fluxo para aplicativos
// distribuídos"): 1) POST /oauth/userCode (só clientId) devolve userCode,
// authorizationCodeVerifier, verificationUrl(Complete) e expiresIn (600s);
// 2) o dono da loja autoriza no Portal do Parceiro e recebe um
// authorizationCode, que ele cola aqui no RotaCerta; 3) POST /oauth/token
// com grantType=authorization_code + authorizationCodeVerifier troca o
// código por accessToken + refreshToken daquela loja; 4) renovação com
// grantType=refresh_token. O verifier e os tokens nunca vão para a tela.
export interface CodigoVinculoIfood {
  userCode: string;
  authorizationCodeVerifier: string; // SÓ servidor — nunca expor
  verificationUrl: string;
  verificationUrlComplete: string;
  expiresIn: number; // segundos (documentação: 600 = 10 min)
}

export async function solicitarCodigoVinculoIfood(): Promise<CodigoVinculoIfood> {
  const { clientId } = credenciais();
  const dados = (await postFormulario("/authentication/v1.0/oauth/userCode", {
    clientId,
  }, "conectar_iniciar")) as Record<string, unknown> | null;
  const userCode = typeof dados?.userCode === "string" ? dados.userCode : "";
  const verifier =
    typeof dados?.authorizationCodeVerifier === "string" ? dados.authorizationCodeVerifier : "";
  if (!userCode || !verifier)
    throw new ErroIfood("autenticacao", undefined, undefined, {
      operacao: "conectar_iniciar",
      endpoint: "/authentication/v1.0/oauth/userCode",
      metodo: "POST",
      codigoErro: "resposta_incompleta_user_code",
      mensagemIfood: "O iFood respondeu sem userCode/verifier.",
    });
  // URL que a tela abre em nova aba: só https de domínio iFood. Resposta
  // adulterada com javascript:/site falso nunca vira link clicável.
  const urlSegura = (v: unknown): string | null => {
    if (typeof v !== "string" || v.length > 500) return null;
    try {
      const u = new URL(v);
      return u.protocol === "https:" &&
        (u.hostname === "ifood.com.br" || u.hostname.endsWith(".ifood.com.br"))
        ? u.toString()
        : null;
    } catch { return null; }
  };
  const verificationUrl =
    urlSegura(dados?.verificationUrl) ?? "https://portal.ifood.com.br/apps/code";
  return {
    userCode: userCode.slice(0, 64),
    authorizationCodeVerifier: verifier,
    verificationUrl,
    verificationUrlComplete: urlSegura(dados?.verificationUrlComplete) ?? verificationUrl,
    expiresIn:
      typeof dados?.expiresIn === "number" && dados.expiresIn > 0
        ? Math.min(dados.expiresIn, 3600)
        : 600,
  };
}

export async function trocarCodigoAutorizacaoIfood(
  authorizationCode: string,
  authorizationCodeVerifier: string,
): Promise<TokensIfood> {
  const { clientId, clientSecret } = credenciais();
  return interpretarTokens(
    await postFormulario("/authentication/v1.0/oauth/token", {
      grantType: "authorization_code",
      clientId,
      clientSecret,
      authorizationCode,
      authorizationCodeVerifier,
    }, "conectar_concluir"),
    "conectar_concluir",
  );
}

export async function renovarTokenLojaIfood(refreshToken: string): Promise<TokensIfood> {
  const { clientId, clientSecret } = credenciais();
  return interpretarTokens(
    await postFormulario("/authentication/v1.0/oauth/token", {
      grantType: "refresh_token",
      clientId,
      clientSecret,
      refreshToken,
    }, "refresh_token"),
    "refresh_token",
  );
}

async function chamar(
  caminho: string,
  metodo: "GET" | "POST",
  corpo: unknown,
  tokenDaLoja: string | undefined,
  headersExtras: Record<string, string> | undefined,
  operacao: OperacaoIfood,
): Promise<unknown> {
  return (await chamarComStatus(caminho, metodo, corpo, tokenDaLoja, headersExtras, operacao)).dados;
}

async function chamarComStatus(
  caminho: string,
  metodo: "GET" | "POST",
  corpo: unknown,
  tokenDaLoja: string | undefined,
  headersExtras: Record<string, string> | undefined,
  operacao: OperacaoIfood,
): Promise<{ statusHttp: number; dados: unknown }> {
  const token = tokenDaLoja ?? (await obterToken());
  let resp: Response;
  try {
    resp = await fetch(`${BASE}${caminho}`, {
      method: metodo,
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        // GET sem corpo não leva Content-Type (alguns gateways recusam).
        ...(corpo === undefined ? {} : { "Content-Type": "application/json" }),
        ...headersExtras,
      },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
  } catch (e) {
    throw new ErroIfood("api", undefined, undefined, {
      operacao, endpoint: caminho, metodo,
      codigoErro: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "rede",
      mensagemIfood: "Sem resposta do iFood (rede/timeout).",
    });
  }
  if (!resp.ok) {
    const detalhe = extrairDetalheErroIfood(await resp.text().catch(() => ""));
    throw new ErroIfood("api", resp.status, retryAfterMs(resp), {
      operacao, endpoint: caminho, metodo, ...detalhe,
    });
  }
  return {
    statusHttp: resp.status,
    dados: resp.status === 202 || resp.status === 204 ? null : await resp.json().catch(() => null),
  };
}

export interface EventoIfood {
  id: string;
  code: string; // código curto oficial (PLC, CFM, RTP, CAN...)
  fullCode?: string; // código completo oficial (PLACED, CONFIRMED...)
  orderId: string;
  merchantId?: string;
  category?: string;
  salesChannel?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

// Polling de eventos (intervalo oficial recomendado: 30s; 204 = nenhum
// evento). Endpoint oficial atual do módulo Events:
// GET /events/v1.0/events:polling, com filtro x-polling-merchants
// (opcional até 500 merchants no token; máx. 100 IDs por header; 403 se o
// token não tiver permissão para algum merchant do header).
// A página de endpoints do módulo Order ainda documenta o caminho legado
// /order/v1.0/orders:polling — se o oficial responder 404/405 (conta/app
// ainda no caminho antigo), tentamos o legado uma vez e registramos os
// dois status no diagnóstico se ambos falharem. Fontes em
// docs/ifood-sandbox.md.
export async function buscarEventos(
  tokenDaLoja?: string,
  merchantIds?: string[],
): Promise<EventoIfood[]> {
  const filtro = (merchantIds ?? []).filter(Boolean).slice(0, 100);
  const headers = filtro.length
    ? { "x-polling-merchants": filtro.join(",") }
    : undefined;
  let dados: unknown;
  try {
    dados = await chamar(
      // excludeHeartbeat=true: exigido pelo checklist de homologação
      // Logistics (sem ele a loja pode parecer aberta indevidamente).
      "/events/v1.0/events:polling?excludeHeartbeat=true", "GET", undefined, tokenDaLoja, headers,
      "polling_eventos",
    );
  } catch (e) {
    if (!(e instanceof ErroIfood) || (e.status !== 404 && e.status !== 405)) throw e;
    try {
      dados = await chamar(
        "/order/v1.0/orders:polling", "GET", undefined, tokenDaLoja, headers,
        "polling_eventos",
      );
    } catch (e2) {
      if (e2 instanceof ErroIfood)
        e2.contexto = {
          ...e2.contexto,
          endpointOficialStatus: e.status ?? 0,
          fallbackLegado: "/order/v1.0/orders:polling",
        };
      throw e2;
    }
  }
  const lista = Array.isArray(dados)
    ? dados
    : Array.isArray((dados as { events?: unknown })?.events)
      ? (dados as { events: unknown[] }).events
      : [];
  return lista.slice(0, 500).filter(
    (e): e is EventoIfood =>
      Boolean(e) && typeof e === "object" &&
      typeof (e as EventoIfood).id === "string" &&
      typeof (e as EventoIfood).orderId === "string",
  );
}

// Acknowledgment oficial: POST /events/v1.0/events/acknowledgment com
// array [{id}] (a API usa só o id). Fallback legado em 404/405:
// /order/v1.0/orders:acknowledgment com {acknowledgedEventIds}.
export async function confirmarLeituraEventos(
  ids: string[],
  tokenDaLoja?: string,
): Promise<unknown> {
  try {
    return await chamar(
      "/events/v1.0/events/acknowledgment", "POST",
      ids.map((id) => ({ id })), tokenDaLoja, undefined, "acknowledgment",
    );
  } catch (e) {
    if (!(e instanceof ErroIfood) || (e.status !== 404 && e.status !== 405)) throw e;
    try {
      return await chamar(
        "/order/v1.0/orders:acknowledgment", "POST",
        { acknowledgedEventIds: ids }, tokenDaLoja, undefined, "acknowledgment",
      );
    } catch (e2) {
      if (e2 instanceof ErroIfood)
        e2.contexto = {
          ...e2.contexto,
          endpointOficialStatus: e.status ?? 0,
          fallbackLegado: "/order/v1.0/orders:acknowledgment",
        };
      throw e2;
    }
  }
}

// Detalhes completos: itens, cliente, endereço escrito + coordenadas,
// pagamento e localizador (phone.localizer). Disponíveis por 7 dias.
export const detalhesPedido = (orderId: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}`, "GET", undefined, tokenDaLoja, undefined, "detalhes_pedido");

// Marcar pronto (antes do despacho, fluxo de entrega própria).
export const marcarProntoIfood = (orderId: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}/readyToPickup`, "POST", {}, tokenDaLoja, undefined, "ready_to_pickup");

// Despachar entrega própria: avisa o iFood (e o cliente) que saiu para entrega.
export const despacharIfood = (orderId: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}/dispatch`, "POST", { deliveredBy: "MERCHANT" }, tokenDaLoja, undefined, "dispatch");

// Confirmar entrega oficialmente: envia EXATAMENTE o código que o
// motoboy digitou (o código que o cliente informa na entrega). Quem
// valida é o iFood: código certo -> 200 {valid:true} e o pedido é
// concluído; código errado -> erro (400/422) e nada é concluído.
// O localizador (phone.localizer) é só referência/0800 e NUNCA vai aqui.
// Fontes oficiais em docs/ifood-sandbox.md ("Confirmação de entrega").
//
// v1.18 (17/12/2026): pedido que entrou no fluxo Logistics (v1.17:
// assignDriver → … → arrivedAtDestination) verifica o código no
// endpoint do módulo Logistics — é a última etapa da sequência oficial
// de homologação (POST /logistics/v1.0/orders/{id}/verifyDeliveryCode).
// Antes da v1.17 o verify ia só pelo módulo Order e o código de
// sandbox era aceito; depois que o pedido passou a andar pelo
// Logistics, o 9999 deixou de ser aceito no teste do Daniel.
// Se o Logistics responder inelegível/estado inválido (404/409/412 —
// NÃO código errado), cai uma vez para o endpoint Order, preservando
// o comportamento anterior para pedido fora do fluxo Logistics.
// Código errado (400/422) NUNCA tenta de novo no outro endpoint:
// não conta tentativa em dobro nem mascara código incorreto.
export async function confirmarEntregaIfood(
  orderId: string,
  codigoCliente: string,
  tokenDaLoja?: string,
  opcoes: { viaLogistica?: boolean } = {},
): Promise<unknown> {
  const tentar = async (modulo: "logistics" | "order"): Promise<unknown> => {
    const caminho = modulo === "logistics"
      ? `/logistics/v1.0/orders/${encodeURIComponent(orderId)}/verifyDeliveryCode`
      : `/order/v1.0/orders/${encodeURIComponent(orderId)}/verifyDeliveryCode`;
    const dados = await chamar(
      caminho,
      "POST", { code: codigoCliente }, tokenDaLoja, undefined, "verify_delivery_code",
    );
    // Defesa: 200 com {valid:false} também é código recusado.
    if (dados && typeof dados === "object" && (dados as { valid?: unknown }).valid === false) {
      throw new ErroIfood("api", 422, undefined, {
        operacao: "verify_delivery_code",
        endpoint: modulo === "logistics"
          ? "/logistics/v1.0/orders/{id}/verifyDeliveryCode"
          : "/order/v1.0/orders/{id}/verifyDeliveryCode",
        metodo: "POST",
        codigoErro: "confirmation_code_invalid",
        mensagemIfood: "Confirmation code is invalid",
      });
    }
    return dados;
  };
  try {
    if (!opcoes.viaLogistica) return await tentar("order");
    try {
      return await tentar("logistics");
    } catch (e) {
      const inelegivel = e instanceof ErroIfood &&
        [404, 409, 412].includes(e.status ?? 0);
      if (!inelegivel) throw e;
      return await tentar("order");
    }
  } catch (e) {
    // O código digitado nunca pode vazar para diagnóstico/log, mesmo se
    // a API ecoar o valor na mensagem de erro.
    if (e instanceof ErroIfood && codigoCliente) {
      const apagar = (t: string | null) =>
        t ? t.split(codigoCliente).join("[código removido]") : t;
      e.mensagemIfood = apagar(e.mensagemIfood);
      e.codigoErro = apagar(e.codigoErro);
      for (const [k, v] of Object.entries(e.contexto)) {
        if (typeof v === "string") e.contexto[k] = apagar(v) ?? v;
      }
    }
    throw e;
  }
}

// O erro do verifyDeliveryCode é "código recusado" (conta tentativa) ou
// outra coisa (API fora, token, estado do pedido — não conta)?
// Documentação oficial: código inválido = 400, código que não confere =
// 422. 404/409/412 = pedido inelegível/estado inválido (ex.: já
// concluído por outro caminho), tratado à parte pelo servidor.
export function erroCodigoEntregaRecusado(e: unknown): boolean {
  if (!(e instanceof ErroIfood) || e.operacao !== "verify_delivery_code") return false;
  if (e.status === 422) return true;
  if (e.status !== 400) return false;
  const texto = `${e.codigoErro ?? ""} ${e.mensagemIfood ?? ""}`.toLowerCase();
  // 400 genérico de payload não é culpa do código; só conta quando a
  // resposta fala do código de confirmação/entrega.
  return /code|código|codigo|confirmation|delivery/.test(texto);
}

// ------------------------------------------------ módulo Logistics
// Checklist de homologação (developer.ifood.com.br, Logistics workflow/
// endpoints/homologation): sequência assignDriver → goingToOrigin →
// arrivedAtOrigin → dispatch → arrivedAtDestination → verifyDeliveryCode,
// respostas 200/202 (assíncrono, confirmação também via evento), 409 =
// operação inválida para o estado atual (ex.: atribuir duas vezes).
// Base oficial: https://merchant-api.ifood.com.br/logistics/v1.0/orders/{id}/...
// O motoboy sempre está na loja: as etapas de coleta são automatizadas
// no despacho (src/ifood/logistica.ts), sem toques extras.
import type { EtapaLogisticaIfood } from "../tipos.js";

export const OPERACAO_ETAPA_LOGISTICA: Record<EtapaLogisticaIfood, OperacaoIfood> = {
  assignDriver: "logistica_assign_driver",
  goingToOrigin: "logistica_going_to_origin",
  arrivedAtOrigin: "logistica_arrived_at_origin",
  dispatch: "logistica_dispatch",
  arrivedAtDestination: "logistica_arrived_at_destination",
};

// Detalhes pela visão de logística (checklist: cliente/endereço/
// pagamento/itens, com tratamento de 404 por quem chama).
export const detalhesPedidoLogistica = (orderId: string, tokenDaLoja?: string) =>
  chamar(
    `/logistics/v1.0/orders/${encodeURIComponent(orderId)}`,
    "GET", undefined, tokenDaLoja, undefined, "logistica_detalhes",
  );

// Atribui o motoboy da loja ao pedido: nome/telefone/veículo são
// enviados ao iFood para identificação na entrega (finalidade no
// cadastro do motoboy). Telefone só dígitos, sem código do país.
// Valores oficiais de workerVehicleType: BICYCLE, ONFOOT, PATINETE,
// EBIKE, SUPERBIKE, CAR, MOTORCYCLE, MOTORBIKE — frota é moto.
export async function atribuirMotoboyIfood(
  orderId: string,
  motoboy: { nome: string; telefone: string },
  tokenDaLoja?: string,
): Promise<{ statusHttp: number }> {
  const telefone = motoboy.telefone.replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
  const { statusHttp } = await chamarComStatus(
    `/logistics/v1.0/orders/${encodeURIComponent(orderId)}/assignDriver`,
    "POST",
    {
      workerName: motoboy.nome.trim().slice(0, 120),
      workerPhone: telefone,
      workerVehicleType: "MOTORCYCLE",
    },
    tokenDaLoja, undefined, "logistica_assign_driver",
  );
  return { statusHttp };
}

// Etapa de deslocamento sem payload (goingToOrigin, arrivedAtOrigin,
// dispatch, arrivedAtDestination). Devolve o status (200/202) para o
// registro da etapa; erro sobe como ErroIfood sanitizado.
export async function etapaLogisticaIfood(
  orderId: string,
  etapa: Exclude<EtapaLogisticaIfood, "assignDriver">,
  tokenDaLoja?: string,
): Promise<{ statusHttp: number }> {
  const { statusHttp } = await chamarComStatus(
    `/logistics/v1.0/orders/${encodeURIComponent(orderId)}/${etapa}`,
    "POST", {}, tokenDaLoja, undefined, OPERACAO_ETAPA_LOGISTICA[etapa],
  );
  return { statusHttp };
}

// Cancelamento NÃO é solicitado pelo RotaCerta (logística): a loja cancela
// direto no painel do iFood e o resultado chega por evento (CANCELLED /
// negociação), tratado na ingestão. Sem despacho o pedido some das telas;
// despachado, vira devolução pendente com código de devolução da loja.

export interface LojaAutorizadaIfood {
  id: string;
  nome: string;
}

// Lojas (merchants) que autorizaram este aplicativo. Para o app Distribuído,
// é assim que o Daniel descobre o merchantId de teste direto no painel, sem
// caçar o ID no portal. Devolvemos SÓ id + nome, mesmo que a API mande mais.
export async function listarLojasAutorizadasIfood(
  tokenDaLoja?: string,
): Promise<LojaAutorizadaIfood[]> {
  const dados = await chamar("/merchant/v1.0/merchants", "GET", undefined, tokenDaLoja, undefined, "listar_lojas");
  const lista = Array.isArray(dados)
    ? dados
    : Array.isArray((dados as { merchants?: unknown })?.merchants)
      ? (dados as { merchants: unknown[] }).merchants
      : Array.isArray((dados as { items?: unknown })?.items)
        ? (dados as { items: unknown[] }).items
        : [];
  const lojas: LojaAutorizadaIfood[] = [];
  for (const item of lista) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const id = typeof m.id === "string" ? m.id.trim() : "";
    if (!id) continue;
    const nomeBruto = [m.name, m.corporateName, m.tradeName].find(
      (v) => typeof v === "string" && v.trim(),
    ) as string | undefined;
    lojas.push({ id: id.slice(0, 80), nome: (nomeBruto?.trim() || "Loja sem nome no iFood").slice(0, 120) });
  }
  return lojas;
}

// Botão "Testar conexão" das Configurações: autentica com as credenciais do
// ambiente e lista as lojas autorizadas para vincular o merchantId certo.
// Nunca expõe token, client_id ou client_secret ao cliente.
export async function testarConexaoIfood(): Promise<{
  ligado: boolean;
  ok: boolean;
  mensagem: string;
  lojasAutorizadas: LojaAutorizadaIfood[];
  diagnostico?: DiagnosticoErroIfood;
}> {
  if (!ifoodLigado()) {
    return {
      ligado: false,
      ok: false,
      lojasAutorizadas: [],
      mensagem:
        "Credenciais ainda não configuradas no servidor (IFOOD_CLIENT_ID e " +
        "IFOOD_CLIENT_SECRET no Environment do Render).",
    };
  }
  try {
    await obterToken();
  } catch (e) {
    const recusada = e instanceof ErroIfood && (e.status === 400 || e.status === 401 || e.status === 403);
    return {
      ligado: true,
      ok: false,
      lojasAutorizadas: [],
      diagnostico: e instanceof ErroIfood ? e.diagnostico() : undefined,
      mensagem: recusada
        ? "O iFood recusou as credenciais neste teste. Confira se o " +
          "client_id e o client_secret foram colados corretamente no " +
          "Environment do Render. Se o aplicativo for do tipo Distribuído, " +
          "este teste direto não vale para ele: use o botão “Conectar loja " +
          "ao iFood” abaixo, em que a loja autoriza no Portal do Parceiro."
        : "As credenciais estão no servidor, mas o iFood não respondeu à " +
          "autenticação. Tente de novo em alguns instantes.",
    };
  }
  let lojas: LojaAutorizadaIfood[];
  try {
    lojas = await listarLojasAutorizadasIfood();
  } catch (e) {
    const semPermissao = e instanceof ErroIfood && (e.status === 401 || e.status === 403);
    return {
      ligado: true,
      ok: false,
      lojasAutorizadas: [],
      diagnostico: e instanceof ErroIfood ? e.diagnostico() : undefined,
      mensagem: semPermissao
        ? "Autenticou no iFood, mas o aplicativo não conseguiu listar as " +
          "lojas autorizadas. Confira se o app de teste é do tipo " +
          "Distribuído e se a loja de teste foi autorizada para ele no portal."
        : "Autenticou no iFood, mas a API não respondeu ao listar as lojas " +
          "autorizadas. Tente de novo em alguns instantes.",
    };
  }
  if (!lojas.length) {
    return {
      ligado: true,
      ok: true,
      lojasAutorizadas: [],
      mensagem:
        "Conexão com o iFood funcionando, mas nenhuma loja autorizou este " +
        "aplicativo ainda. No Portal do Desenvolvedor, autorize a loja de " +
        "teste para o aplicativo Distribuído e teste de novo aqui.",
    };
  }
  return {
    ligado: true,
    ok: true,
    lojasAutorizadas: lojas,
    mensagem:
      `Conexão com o iFood funcionando. ${lojas.length} ` +
      `${lojas.length === 1 ? "loja autorizada encontrada" : "lojas autorizadas encontradas"}: ` +
      "escolha a loja abaixo, toque em “Usar este ID” e depois em Salvar.",
  };
}
