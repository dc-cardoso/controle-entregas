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
// de entrega (verifyDeliveryCode com o localizador).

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

// Erro tipado para o "Testar conexão" explicar o problema sem vazar detalhes
// internos nem valores de credenciais/token.
export class ErroIfood extends Error {
  constructor(
    readonly etapa: "autenticacao" | "api",
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(`iFood ${etapa}${status ? ` HTTP ${status}` : ""}`);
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
    throw new ErroIfood("autenticacao");
  return {
    clientId: process.env.IFOOD_CLIENT_ID!,
    clientSecret: process.env.IFOOD_CLIENT_SECRET!,
  };
}

async function postFormulario(caminho: string, campos: Record<string, string>): Promise<unknown> {
  let resp: Response;
  try {
    resp = await fetch(`${BASE}${caminho}`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(campos),
    });
  } catch {
    throw new ErroIfood("autenticacao");
  }
  if (!resp.ok) throw new ErroIfood("autenticacao", resp.status, retryAfterMs(resp));
  return resp.json().catch(() => null);
}

function interpretarTokens(dados: unknown): TokensIfood {
  const d = (dados ?? {}) as Record<string, unknown>;
  const accessToken = typeof d.accessToken === "string" ? d.accessToken : "";
  if (!accessToken) throw new ErroIfood("autenticacao");
  const refresh =
    typeof d.refreshToken === "string" && d.refreshToken
      ? d.refreshToken
      : typeof d.refresh_token === "string" && d.refresh_token
        ? d.refresh_token
        : undefined;
  return {
    accessToken,
    refreshToken: refresh,
    expiresIn: typeof d.expiresIn === "number" && d.expiresIn > 0 ? d.expiresIn : 3600,
  };
}

// OAuth 2.0 client_credentials (aplicativo Centralizado). Renova antes de
// vencer (boa prática oficial).
export async function obterToken(): Promise<string> {
  const { clientId, clientSecret } = credenciais();
  if (
    tokenCache &&
    tokenCache.clientId === clientId &&
    tokenCache.clientSecret === clientSecret &&
    tokenCache.expiraEm > Date.now() + 5 * 60_000
  ) return tokenCache.valor;
  const tokens = interpretarTokens(
    await postFormulario("/authentication/v1.0/oauth/token", {
      grantType: "client_credentials",
      clientId,
      clientSecret,
    }),
  );
  tokenCache = {
    valor: tokens.accessToken,
    expiraEm: Date.now() + tokens.expiresIn * 1000,
    clientId,
    clientSecret,
  };
  return tokens.accessToken;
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
  })) as Record<string, unknown> | null;
  const userCode = typeof dados?.userCode === "string" ? dados.userCode : "";
  const verifier =
    typeof dados?.authorizationCodeVerifier === "string" ? dados.authorizationCodeVerifier : "";
  if (!userCode || !verifier) throw new ErroIfood("autenticacao");
  const verificationUrl =
    typeof dados?.verificationUrl === "string" && dados.verificationUrl
      ? dados.verificationUrl
      : "https://portal.ifood.com.br/apps/code";
  return {
    userCode,
    authorizationCodeVerifier: verifier,
    verificationUrl,
    verificationUrlComplete:
      typeof dados?.verificationUrlComplete === "string" && dados.verificationUrlComplete
        ? dados.verificationUrlComplete
        : verificationUrl,
    expiresIn:
      typeof dados?.expiresIn === "number" && dados.expiresIn > 0 ? dados.expiresIn : 600,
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
    }),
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
    }),
  );
}

async function chamar(
  caminho: string,
  metodo: "GET" | "POST",
  corpo?: unknown,
  tokenDaLoja?: string,
  headersExtras?: Record<string, string>,
) {
  const token = tokenDaLoja ?? (await obterToken());
  let resp: Response;
  try {
    resp = await fetch(`${BASE}${caminho}`, {
      method: metodo,
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headersExtras,
      },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
  } catch {
    throw new ErroIfood("api");
  }
  if (!resp.ok) throw new ErroIfood("api", resp.status, retryAfterMs(resp));
  return resp.status === 202 || resp.status === 204 ? null : resp.json();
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
// evento). Com token que alcança várias lojas, o filtro
// x-polling-merchants limita a resposta às lojas pedidas (máx. 100 IDs).
// A resposta oficial já foi documentada como lista direta e como
// { events: [...] }; aceitamos as duas formas.
export async function buscarEventos(
  tokenDaLoja?: string,
  merchantIds?: string[],
): Promise<EventoIfood[]> {
  const filtro = (merchantIds ?? []).filter(Boolean).slice(0, 100);
  const dados = await chamar(
    "/order/v1.0/orders:polling",
    "GET",
    undefined,
    tokenDaLoja,
    filtro.length ? { "x-polling-merchants": filtro.join(",") } : undefined,
  );
  const lista = Array.isArray(dados)
    ? dados
    : Array.isArray((dados as { events?: unknown })?.events)
      ? (dados as { events: unknown[] }).events
      : [];
  return lista.filter(
    (e): e is EventoIfood =>
      Boolean(e) && typeof e === "object" &&
      typeof (e as EventoIfood).id === "string" &&
      typeof (e as EventoIfood).orderId === "string",
  );
}

export const confirmarLeituraEventos = (ids: string[], tokenDaLoja?: string) =>
  chamar("/order/v1.0/orders:acknowledgment", "POST", { acknowledgedEventIds: ids }, tokenDaLoja);

// Detalhes completos: itens, cliente, endereço escrito + coordenadas,
// pagamento e localizador (phone.localizer). Disponíveis por 7 dias.
export const detalhesPedido = (orderId: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}`, "GET", undefined, tokenDaLoja);

// Marcar pronto (antes do despacho, fluxo de entrega própria).
export const marcarProntoIfood = (orderId: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}/readyToPickup`, "POST", {}, tokenDaLoja);

// Despachar entrega própria: avisa o iFood (e o cliente) que saiu para entrega.
export const despacharIfood = (orderId: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}/dispatch`, "POST", { deliveredBy: "MERCHANT" }, tokenDaLoja);

// Confirmar entrega oficialmente: código = localizador do pedido.
// O código do cliente digitado no app do motoboy fica como prova interna.
export const confirmarEntregaIfood = (orderId: string, localizador: string, tokenDaLoja?: string) =>
  chamar(`/order/v1.0/orders/${encodeURIComponent(orderId)}/verifyDeliveryCode`, "POST", { code: localizador }, tokenDaLoja);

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
  const dados = await chamar("/merchant/v1.0/merchants", "GET", undefined, tokenDaLoja);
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
    lojas.push({ id, nome: nomeBruto?.trim() || "Loja sem nome no iFood" });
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
